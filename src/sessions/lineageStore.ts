import * as vscode from 'vscode';
import type { LineageOverride, PendingForkRecord } from '../types.js';

const OVERRIDES_KEY = 'copilotDeck.lineageOverrides.v1';
const PENDING_FORKS_KEY = 'copilotDeck.pendingForks.v1';
const PENDING_TTL_MS = 1000 * 60 * 60 * 24; // 24 hours

/**
 * Persistent local metadata store for fork parent overrides, custom labels, notes, tags, pins,
 * and pending forks triggered through the extension.
 */
export class LineageStore {
  constructor(private readonly state: vscode.Memento) {}

  public getAllOverrides(): Record<string, LineageOverride> {
    return { ...(this.state.get<Record<string, LineageOverride>>(OVERRIDES_KEY) ?? {}) };
  }

  public getOverride(hostId: string, sessionId: string): LineageOverride | undefined {
    return this.getAllOverrides()[`${hostId}::${sessionId}`];
  }

  public async updateOverride(
    hostId: string,
    sessionId: string,
    patch: Partial<LineageOverride>,
  ): Promise<void> {
    const all = this.getAllOverrides();
    const key = `${hostId}::${sessionId}`;
    const existing = all[key] ?? {};
    all[key] = { ...existing, ...patch };
    await this.state.update(OVERRIDES_KEY, all);
  }

  public async setParent(hostId: string, sessionId: string, parentId: string | null): Promise<void> {
    await this.updateOverride(hostId, sessionId, { parentId });
  }

  public async clearParentOverride(hostId: string, sessionId: string): Promise<void> {
    const all = this.getAllOverrides();
    const key = `${hostId}::${sessionId}`;
    if (all[key]) {
      delete all[key].parentId;
      await this.state.update(OVERRIDES_KEY, all);
    }
  }

  public getPendingForks(): PendingForkRecord[] {
    const now = Date.now();
    const list = this.state.get<PendingForkRecord[]>(PENDING_FORKS_KEY) ?? [];
    return list.filter((p) => now - p.createdAtMs < PENDING_TTL_MS);
  }

  public async addPendingFork(record: PendingForkRecord): Promise<void> {
    const list = this.getPendingForks();
    list.push(record);
    await this.state.update(PENDING_FORKS_KEY, list);
  }

  public async resolvePendingFork(pending: PendingForkRecord, childSessionId: string): Promise<void> {
    await this.updateOverride(pending.hostId, childSessionId, {
      parentId: pending.parentSessionId,
      forkMarker: pending.markerName,
    });
    const remaining = this.getPendingForks().filter(
      (p) =>
        !(
          p.hostId === pending.hostId &&
          p.parentSessionId === pending.parentSessionId &&
          p.markerName === pending.markerName
        ),
    );
    await this.state.update(PENDING_FORKS_KEY, remaining);
  }
}
