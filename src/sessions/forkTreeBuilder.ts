import type {
  ForkRelationSource,
  HostConfig,
  LineageOverride,
  PendingForkRecord,
  RawSessionData,
  SessionNode,
} from '../types.js';

export interface ForkTreeBuildOptions {
  host: HostConfig;
  rawSessions: RawSessionData[];
  overrides: Record<string, LineageOverride>;
  pendingForks: PendingForkRecord[];
  openTerminalSessionIds: Set<string>;
  /** Callback invoked when a pending fork marker matches a newly discovered session */
  onMatchedPendingFork?: (pending: PendingForkRecord, matchedSessionId: string) => void;
}

export interface ForkTreeResult {
  roots: SessionNode[];
  allSessions: SessionNode[];
  sessionMap: Map<string, SessionNode>;
}

/**
 * Count common prefix length between two string arrays.
 */
function commonPrefixLength(a: string[], b: string[]): number {
  const len = Math.min(a.length, b.length);
  let i = 0;
  while (i < len && a[i] === b[i]) {
    i++;
  }
  return i;
}

/**
 * Parse ISO timestamp safely to epoch ms.
 */
function toTimeMs(iso?: string): number {
  if (!iso) {
    return 0;
  }
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? 0 : ms;
}

/**
 * Derive a clean human-friendly display name for a Copilot CLI session.
 */
function computeDisplayName(raw: RawSessionData, override?: LineageOverride): string {
  if (override?.customLabel && override.customLabel.trim()) {
    return override.customLabel.trim();
  }
  if (raw.name && raw.name.trim()) {
    return raw.name.trim();
  }
  if (raw.summary && raw.summary.trim()) {
    return raw.summary.trim().slice(0, 72);
  }
  if (raw.firstPrompt && raw.firstPrompt.trim()) {
    return raw.firstPrompt.trim().slice(0, 64);
  }
  return raw.id.slice(0, 12);
}

/**
 * Check if setting `childId -> parentId` would create a cycle in the parent map.
 */
function wouldCreateCycle(childId: string, parentId: string, parentMap: Map<string, string | null>): boolean {
  let cursor: string | null | undefined = parentId;
  const visited = new Set<string>([childId]);
  while (cursor) {
    if (visited.has(cursor)) {
      return true;
    }
    visited.add(cursor);
    cursor = parentMap.get(cursor);
  }
  return false;
}

/**
 * Build a clean forest of SessionNodes with automatic + tracked + manual Fork Tree reconstruction.
 *
 * Parent resolution priority:
 *  1. Manual override (`override.parentId`: explicit string ID, or `null` to force root)
 *  2. Tracked pending fork marker (created via extension's Fork action)
 *  3. Explicit Copilot CLI metadata (`explicitParentId` from workspace.yaml / events.jsonl)
 *  4. Automatic longest-common-prefix inference on `eventIds` (exact event copy) or `turnHashes` (regenerated IDs)
 */
export function buildForkTree(options: ForkTreeBuildOptions): ForkTreeResult {
  const { host, rawSessions, overrides, pendingForks, openTerminalSessionIds, onMatchedPendingFork } = options;

  const rawById = new Map<string, RawSessionData>();
  for (const r of rawSessions) {
    rawById.set(r.id, r);
  }

  // Match any pending forks created via the extension's `/fork <marker>` flow
  const hostPending = pendingForks.filter((p) => p.hostId === host.id);
  const trackedParentByChildId = new Map<string, string>();
  for (const pending of hostPending) {
    if (!rawById.has(pending.parentSessionId)) {
      continue;
    }
    const markerLower = pending.markerName.toLowerCase();
    for (const r of rawSessions) {
      if (r.id === pending.parentSessionId) {
        continue;
      }
      const nameMatch = r.name?.toLowerCase() === markerLower;
      if (nameMatch) {
        trackedParentByChildId.set(r.id, pending.parentSessionId);
        onMatchedPendingFork?.(pending, r.id);
        break;
      }
    }
  }

  const parentIdMap = new Map<string, string | null>();
  const sourceMap = new Map<string, ForkRelationSource | undefined>();
  const forkTurnMap = new Map<string, number | undefined>();

  // Sort oldest-first so ancestor candidates are processed deterministically
  const chronoSessions = [...rawSessions].sort((a, b) => toTimeMs(a.createdAt) - toTimeMs(b.createdAt));

  for (const session of chronoSessions) {
    const key = `${host.id}::${session.id}`;
    const override = overrides[key];

    // 1. Manual override (including explicit `null` to detach into root)
    if (override && override.parentId !== undefined) {
      if (override.parentId === null) {
        parentIdMap.set(session.id, null);
        sourceMap.set(session.id, 'manual');
        continue;
      }
      if (rawById.has(override.parentId) && !wouldCreateCycle(session.id, override.parentId, parentIdMap)) {
        parentIdMap.set(session.id, override.parentId);
        sourceMap.set(session.id, override.forkMarker ? 'tracked' : 'manual');
        const pRaw = rawById.get(override.parentId)!;
        const turnPrefix = commonPrefixLength(pRaw.turnHashes, session.turnHashes);
        if (turnPrefix > 0) {
          forkTurnMap.set(session.id, turnPrefix);
        }
        continue;
      }
    }

    // 2. Newly matched tracked fork from pending records
    const trackedParent = trackedParentByChildId.get(session.id);
    if (trackedParent && !wouldCreateCycle(session.id, trackedParent, parentIdMap)) {
      parentIdMap.set(session.id, trackedParent);
      sourceMap.set(session.id, 'tracked');
      const pRaw = rawById.get(trackedParent)!;
      const turnPrefix = commonPrefixLength(pRaw.turnHashes, session.turnHashes);
      if (turnPrefix > 0) {
        forkTurnMap.set(session.id, turnPrefix);
      }
      continue;
    }

    // 3. Explicit Copilot CLI metadata
    if (
      session.explicitParentId &&
      rawById.has(session.explicitParentId) &&
      !wouldCreateCycle(session.id, session.explicitParentId, parentIdMap)
    ) {
      parentIdMap.set(session.id, session.explicitParentId);
      sourceMap.set(session.id, 'explicit');
      const pRaw = rawById.get(session.explicitParentId)!;
      const turnPrefix = commonPrefixLength(pRaw.turnHashes, session.turnHashes);
      if (turnPrefix > 0) {
        forkTurnMap.set(session.id, turnPrefix);
      }
      continue;
    }

    // 4. Automatic prefix inference (shared eventIds or shared turnHashes)
    let bestParentId: string | null = null;
    let bestScore = 0;
    let bestTurnPrefix = 0;
    let bestParentCreated = Infinity;

    const myCreated = toTimeMs(session.createdAt);

    for (const cand of chronoSessions) {
      if (cand.id === session.id) {
        continue;
      }
      const candCreated = toTimeMs(cand.createdAt);
      // Candidate parent must be older (or same second with shorter/tie-broken ID)
      if (candCreated > myCreated) {
        continue;
      }
      if (candCreated === myCreated && cand.id > session.id) {
        continue;
      }

      const evPrefix = commonPrefixLength(cand.eventIds, session.eventIds);
      const turnPrefix = commonPrefixLength(cand.turnHashes, session.turnHashes);

      // Strong match: >= 2 shared event IDs, OR >= 1 shared non-trivial turn hash in same cwd/repo
      let score = 0;
      if (evPrefix >= 2) {
        score = 1000 + evPrefix * 10 + turnPrefix;
      } else if (turnPrefix >= 2) {
        score = 500 + turnPrefix * 20;
      } else if (turnPrefix === 1 && session.cwd && cand.cwd && session.cwd === cand.cwd) {
        // Single shared initial prompt in exact same working directory — only if session has > 1 turns or cand has > 1 turns
        // to avoid falsely grouping unrelated sessions that both started with "hi"
        if ((session.firstPrompt?.length ?? 0) >= 24) {
          score = 200;
        }
      }

      if (score > 0 && !wouldCreateCycle(session.id, cand.id, parentIdMap)) {
        // Prefer highest score (most specific ancestor, e.g. B over A in A -> B -> C),
        // tie-breaking by older candidate (earlier root).
        if (score > bestScore || (score === bestScore && candCreated < bestParentCreated)) {
          bestScore = score;
          bestParentId = cand.id;
          bestTurnPrefix = turnPrefix;
          bestParentCreated = candCreated;
        }
      }
    }

    if (bestParentId) {
      parentIdMap.set(session.id, bestParentId);
      sourceMap.set(session.id, 'inferred');
      if (bestTurnPrefix > 0) {
        forkTurnMap.set(session.id, bestTurnPrefix);
      }
    } else {
      parentIdMap.set(session.id, null);
    }
  }

  // Construct SessionNode objects
  const nodeMap = new Map<string, SessionNode>();
  for (const r of rawSessions) {
    const key = `${host.id}::${r.id}`;
    const override = overrides[key];
    const node: SessionNode = {
      key,
      hostId: host.id,
      hostLabel: host.label,
      id: r.id,
      displayName: computeDisplayName(r, override),
      rawName: r.name,
      summary: r.summary,
      cwd: r.cwd,
      gitRoot: r.gitRoot,
      repository: r.repository,
      branch: r.branch,
      model: r.model,
      copilotVersion: r.copilotVersion,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
      turnCount: r.turnCount,
      toolCallCount: r.toolCallCount,
      firstPrompt: r.firstPrompt,
      lastPrompt: r.lastPrompt,
      hasPlan: Boolean(r.hasPlan),
      isRecentlyActive: Boolean(r.isRecentlyActive),
      hasOpenTerminal: openTerminalSessionIds.has(r.id),
      parentId: parentIdMap.get(r.id) ?? null,
      forkSource: sourceMap.get(r.id),
      forkPointTurn: forkTurnMap.get(r.id),
      children: [],
      customLabel: override?.customLabel,
      note: override?.note,
      tags: override?.tags ?? [],
      pinned: Boolean(override?.pinned),
      layout: r.layout,
    };
    nodeMap.set(r.id, node);
  }

  // Wire tree edges
  const roots: SessionNode[] = [];
  for (const node of nodeMap.values()) {
    if (node.parentId && nodeMap.has(node.parentId)) {
      nodeMap.get(node.parentId)!.children.push(node);
    } else {
      node.parentId = null;
      roots.push(node);
    }
  }

  // Compute max updatedAt within each subtree so active fork branches bubble to top!
  const subtreeActivityMs = new Map<string, number>();
  const subtreeHasTerminal = new Map<string, boolean>();
  const subtreeHasPin = new Map<string, boolean>();

  function computeSubtreeMetrics(node: SessionNode): { ms: number; open: boolean; pin: boolean } {
    let ms = toTimeMs(node.updatedAt || node.createdAt);
    let open = node.hasOpenTerminal;
    let pin = node.pinned;
    for (const child of node.children) {
      const m = computeSubtreeMetrics(child);
      if (m.ms > ms) ms = m.ms;
      if (m.open) open = true;
      if (m.pin) pin = true;
    }
    subtreeActivityMs.set(node.id, ms);
    subtreeHasTerminal.set(node.id, open);
    subtreeHasPin.set(node.id, pin);
    return { ms, open, pin };
  }

  for (const root of roots) {
    computeSubtreeMetrics(root);
  }

  function sortNodes(list: SessionNode[]): void {
    list.sort((a, b) => {
      const pinDiff = Number(subtreeHasPin.get(b.id) ?? false) - Number(subtreeHasPin.get(a.id) ?? false);
      if (pinDiff !== 0) return pinDiff;
      const openDiff = Number(subtreeHasTerminal.get(b.id) ?? false) - Number(subtreeHasTerminal.get(a.id) ?? false);
      if (openDiff !== 0) return openDiff;
      return (subtreeActivityMs.get(b.id) ?? 0) - (subtreeActivityMs.get(a.id) ?? 0);
    });
    for (const node of list) {
      if (node.children.length > 0) {
        sortNodes(node.children);
      }
    }
  }

  sortNodes(roots);

  const allSessions = Array.from(nodeMap.values()).sort(
    (a, b) => toTimeMs(b.updatedAt || b.createdAt) - toTimeMs(a.updatedAt || a.createdAt),
  );

  return {
    roots,
    allSessions,
    sessionMap: nodeMap,
  };
}
