import * as vscode from 'vscode';
import { getDiscoveredSshHosts, readSettings } from '../config/settings.js';
import type { LineageStore } from '../sessions/lineageStore.js';
import type { SessionManager } from '../sessions/sessionManager.js';
import type { HostConfig, SessionNode } from '../types.js';

/**
 * Interactive picker to enable/disable SSH hosts from ~/.ssh/config or add a custom user@host target.
 */
export async function runManageHostsFlow(): Promise<boolean> {
  const settings = readSettings();
  const discovered = getDiscoveredSshHosts();
  const enabledSet = new Set(settings.enabledSshHosts);

  interface HostPickItem extends vscode.QuickPickItem {
    alias?: string;
    isAddCustom?: boolean;
    isToggleLocal?: boolean;
  }

  const items: HostPickItem[] = [
    {
      label: '$(device-desktop) Local Machine',
      description: settings.includeLocal ? 'Currently included' : 'Currently hidden',
      picked: settings.includeLocal,
      isToggleLocal: true,
    },
  ];

  // Add discovered ~/.ssh/config hosts
  const seen = new Set<string>();
  for (const entry of discovered) {
    seen.add(entry.alias);
    const detailParts: string[] = [];
    if (entry.user) detailParts.push(`user: ${entry.user}`);
    if (entry.hostName) detailParts.push(`host: ${entry.hostName}`);
    if (entry.port) detailParts.push(`port: ${entry.port}`);
    items.push({
      label: `$(remote) ${entry.alias}`,
      description: detailParts.join(' · ') || '~/.ssh/config',
      picked: enabledSet.has(entry.alias),
      alias: entry.alias,
    });
  }

  // Include any already-enabled hosts not in ~/.ssh/config
  for (const alias of settings.enabledSshHosts) {
    if (!seen.has(alias)) {
      items.push({
        label: `$(remote) ${alias}`,
        description: 'Custom SSH target',
        picked: true,
        alias,
      });
    }
  }

  items.push({
    label: '$(add) Add manual SSH target (user@hostname)...',
    description: 'Type an SSH target not listed in ~/.ssh/config',
    picked: false,
    isAddCustom: true,
  });

  const selected = await vscode.window.showQuickPick(items, {
    canPickMany: true,
    title: 'Copilot Deck: Select Hosts to Monitor (Local + SSH PCs)',
    placeHolder: 'Check the PCs you want to connect over SSH',
  });

  if (!selected) {
    return false;
  }

  const includeLocal = selected.some((i) => i.isToggleLocal);
  const newAliases = selected.map((i) => i.alias).filter((a): a is string => Boolean(a));

  if (selected.some((i) => i.isAddCustom)) {
    const manual = await vscode.window.showInputBox({
      title: 'Add SSH Target',
      prompt: 'Enter SSH host alias or user@hostname (e.g. dev-pc-2 or alice@192.168.1.20)',
      placeHolder: 'user@hostname',
    });
    if (manual && manual.trim() && !newAliases.includes(manual.trim())) {
      newAliases.push(manual.trim());
    }
  }

  const cfg = vscode.workspace.getConfiguration('copilotDeck');
  await cfg.update('includeLocal', includeLocal, vscode.ConfigurationTarget.Global);
  await cfg.update('enabledSshHosts', newAliases, vscode.ConfigurationTarget.Global);
  return true;
}

/**
 * Fast fuzzy Quick Switch across all sessions on all connected PCs.
 */
export async function pickSessionAcrossAllHosts(
  sessionManager: SessionManager,
  title = 'Copilot Deck: Quick Switch Session',
): Promise<{ host: HostConfig; session: SessionNode } | undefined> {
  const all = sessionManager.getAllSessions();
  if (all.length === 0) {
    vscode.window.showInformationMessage('No Copilot CLI sessions loaded yet. Try refreshing hosts.');
    return undefined;
  }

  const items = all.map((s) => {
    const lineage = s.parentId ? '⑂ Fork' : s.children.length > 0 ? `🌿 ${s.children.length} forks` : '';
    const live = s.hasOpenTerminal ? '● LIVE' : '';
    return {
      label: `${s.pinned ? '★ ' : ''}[${s.hostLabel}] ${s.displayName}`,
      description: [live, lineage, s.branch, s.model, `${s.turnCount}t`].filter(Boolean).join(' · '),
      detail: [s.cwd, s.note ? `Note: ${s.note}` : s.firstPrompt].filter(Boolean).join('  —  '),
      session: s,
    };
  });

  const picked = await vscode.window.showQuickPick(items, {
    title,
    matchOnDescription: true,
    matchOnDetail: true,
    placeHolder: 'Search by host, session name, branch, repo, note, or first prompt...',
  });

  if (!picked) {
    return undefined;
  }
  const host = sessionManager.getHostConfig(picked.session.hostId);
  if (!host) {
    return undefined;
  }
  return { host, session: picked.session };
}

/**
 * Interactive picker to link a session as a fork child of another session on the same host (or detach to root).
 */
export async function runSetParentFlow(
  sessionManager: SessionManager,
  lineageStore: LineageStore,
  hostId: string,
  sessionId: string,
): Promise<boolean> {
  const hostState = sessionManager.getHostStates().find((s) => s.host.id === hostId);
  if (!hostState) {
    return false;
  }
  const current = hostState.sessionMap.get(sessionId);
  if (!current) {
    return false;
  }

  const items: Array<vscode.QuickPickItem & { targetParentId: string | null }> = [
    {
      label: '$(debug-disconnect) None (Make Root Session)',
      description: 'Detach from any parent',
      targetParentId: null,
    },
    ...hostState.allSessions
      .filter((s) => s.id !== sessionId)
      .map((s) => ({
        label: `$(git-branch) ${s.displayName}`,
        description: [s.branch, `${s.turnCount}t`, s.id.slice(0, 8)].filter(Boolean).join(' · '),
        detail: s.cwd || s.firstPrompt,
        targetParentId: s.id,
      })),
  ];

  const picked = await vscode.window.showQuickPick(items, {
    title: `Set Parent Session for "${current.displayName}"`,
    matchOnDescription: true,
    matchOnDetail: true,
    placeHolder: 'Select the parent session this session was forked from',
  });

  if (!picked) {
    return false;
  }

  await lineageStore.setParent(hostId, sessionId, picked.targetParentId);
  sessionManager.rebuildAllTrees();
  return true;
}

/**
 * Interactive prompt to edit custom label, note, and tags for a session.
 */
export async function runEditNoteFlow(
  sessionManager: SessionManager,
  lineageStore: LineageStore,
  hostId: string,
  sessionId: string,
): Promise<boolean> {
  const session = sessionManager.findSession(hostId, sessionId);
  if (!session) {
    return false;
  }
  const existing = lineageStore.getOverride(hostId, sessionId);

  const customLabel = await vscode.window.showInputBox({
    title: 'Custom Session Label (leave empty to use Copilot name)',
    value: existing?.customLabel ?? '',
    placeHolder: session.rawName || session.displayName,
  });
  if (customLabel === undefined) {
    return false;
  }

  const note = await vscode.window.showInputBox({
    title: 'Session Note / Purpose (why this branch exists)',
    value: existing?.note ?? '',
    placeHolder: 'e.g. Trying Redis cache approach vs DB index in parent',
  });
  if (note === undefined) {
    return false;
  }

  const tagsRaw = await vscode.window.showInputBox({
    title: 'Tags (comma-separated, optional)',
    value: (existing?.tags ?? []).join(', '),
    placeHolder: 'e.g. experiment, perf, backend',
  });
  if (tagsRaw === undefined) {
    return false;
  }

  const tags = tagsRaw
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);

  await lineageStore.updateOverride(hostId, sessionId, {
    customLabel: customLabel.trim() || undefined,
    note: note.trim() || undefined,
    tags,
  });
  sessionManager.rebuildAllTrees();
  return true;
}

/**
 * Interactive dialog for Forking a Copilot CLI session into a new parallel terminal.
 */
export async function runForkOptionsFlow(
  parent: SessionNode,
): Promise<{ name?: string; worktree: boolean; split: boolean } | undefined> {
  const mode = await vscode.window.showQuickPick(
    [
      {
        label: '$(repo-forked) Fork Conversation (/fork <name>)',
        description: 'Open parallel terminal resuming parent and run /fork',
        worktree: false,
        split: true,
      },
      {
        label: '$(git-branch) Fork into New Git Worktree (/fork worktree)',
        description: 'Isolate file edits in a new Git worktree branched off HEAD',
        worktree: true,
        split: true,
      },
      {
        label: '$(terminal) Fork in New Terminal Tab (no split)',
        description: 'Same as /fork <name>, opened in a full terminal tab',
        worktree: false,
        split: false,
      },
    ],
    {
      title: `Fork "${parent.displayName}" on ${parent.hostLabel}`,
      placeHolder: 'Choose how to fork this Copilot CLI session',
    },
  );

  if (!mode) {
    return undefined;
  }

  if (mode.worktree) {
    return { worktree: true, split: mode.split };
  }

  const name = await vscode.window.showInputBox({
    title: 'Fork Session Name (optional)',
    prompt: 'Single-word slug works best with `/fork <name>` (leave empty to auto-generate)',
    placeHolder: 'e.g. try-alt-parser',
  });

  if (name === undefined) {
    return undefined;
  }

  return { name: name.trim() || undefined, worktree: false, split: mode.split };
}
