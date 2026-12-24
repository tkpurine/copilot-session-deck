import * as vscode from 'vscode';
import { readSettings, resolveActiveHosts } from '../config/settings.js';
import type { HostConfig, HostScanState, RawSessionData, SessionNode, SessionTranscript } from '../types.js';
import { buildForkTree } from './forkTreeBuilder.js';
import type { LineageStore } from './lineageStore.js';
import type { SessionProvider } from './provider.js';

/**
 * Coordinates parallel multi-host scanning, fork tree rebuilding, caching, and live terminal tracking.
 */
export class SessionManager implements vscode.Disposable {
  private readonly hostStates = new Map<string, HostScanState>();
  private readonly rawCache = new Map<string, RawSessionData[]>();
  private readonly onDidChangeEmitter = new vscode.EventEmitter<void>();
  public readonly onDidChange = this.onDidChangeEmitter.event;

  private refreshTimer: ReturnType<typeof setInterval> | undefined;
  private getOpenTerminalIds: (hostId: string) => Set<string> = () => new Set();

  constructor(
    private readonly provider: SessionProvider,
    private readonly lineageStore: LineageStore,
  ) {
    this.syncHostList();
    this.resetAutoRefreshTimer();
  }

  public setOpenTerminalLookup(fn: (hostId: string) => Set<string>): void {
    this.getOpenTerminalIds = fn;
  }

  public syncHostList(): HostConfig[] {
    const hosts = resolveActiveHosts();
    const activeIds = new Set(hosts.map((h) => h.id));

    for (const existingId of Array.from(this.hostStates.keys())) {
      if (!activeIds.has(existingId)) {
        this.hostStates.delete(existingId);
        this.rawCache.delete(existingId);
      }
    }

    for (const host of hosts) {
      const existing = this.hostStates.get(host.id);
      if (existing) {
        existing.host = host;
      } else {
        this.hostStates.set(host.id, {
          host,
          status: 'idle',
          roots: [],
          allSessions: [],
          sessionMap: new Map(),
        });
      }
    }

    return hosts;
  }

  public getHostStates(): HostScanState[] {
    const hosts = resolveActiveHosts();
    return hosts
      .map((h) => this.hostStates.get(h.id))
      .filter((s): s is HostScanState => Boolean(s));
  }

  public getHostConfig(hostId: string): HostConfig | undefined {
    return this.hostStates.get(hostId)?.host ?? resolveActiveHosts().find((h) => h.id === hostId);
  }

  public findSession(hostId: string, sessionId: string): SessionNode | undefined {
    return this.hostStates.get(hostId)?.sessionMap.get(sessionId);
  }

  public getAllSessions(): SessionNode[] {
    const out: SessionNode[] = [];
    for (const state of this.getHostStates()) {
      out.push(...state.allSessions);
    }
    return out;
  }

  /**
   * Scan all configured hosts concurrently!
   */
  public async refreshAll(): Promise<void> {
    const hosts = this.syncHostList();
    await Promise.allSettled(hosts.map((h) => this.refreshHost(h.id)));
  }

  /**
   * Scan a single host and rebuild its fork tree.
   */
  public async refreshHost(hostId: string): Promise<void> {
    this.syncHostList();
    const state = this.hostStates.get(hostId);
    if (!state) {
      return;
    }

    const settings = readSettings();
    state.status = 'loading';
    state.errorMessage = undefined;
    this.onDidChangeEmitter.fire();

    try {
      const raw = await this.provider.scanHost(state.host, settings.maxSessionsPerHost);
      this.rawCache.set(hostId, raw);
      this.rebuildHostTree(hostId);
      state.status = 'connected';
      state.lastScannedAt = new Date().toISOString();
    } catch (err) {
      state.status = 'error';
      state.errorMessage = err instanceof Error ? err.message : String(err);
    }

    this.onDidChangeEmitter.fire();
  }

  /**
   * Rebuild trees locally from cached raw session data (instant when editing notes, reparenting, or opening/closing terminals!).
   */
  public rebuildAllTrees(): void {
    for (const hostId of this.hostStates.keys()) {
      this.rebuildHostTree(hostId);
    }
    this.onDidChangeEmitter.fire();
  }

  public rebuildHostTree(hostId: string): void {
    const state = this.hostStates.get(hostId);
    if (!state) {
      return;
    }
    const raw = this.rawCache.get(hostId) ?? [];
    const overrides = this.lineageStore.getAllOverrides();
    const pendingForks = this.lineageStore.getPendingForks();
    const openIds = this.getOpenTerminalIds(hostId);

    const matchedPending: Array<{ pending: (typeof pendingForks)[number]; childId: string }> = [];

    const built = buildForkTree({
      host: state.host,
      rawSessions: raw,
      overrides,
      pendingForks,
      openTerminalSessionIds: openIds,
      onMatchedPendingFork: (pending, childId) => {
        matchedPending.push({ pending, childId });
      },
    });

    state.roots = built.roots;
    state.allSessions = built.allSessions;
    state.sessionMap = built.sessionMap;

    for (const match of matchedPending) {
      void this.lineageStore.resolvePendingFork(match.pending, match.childId);
    }
  }

  public async readTranscript(hostId: string, sessionId: string): Promise<SessionTranscript> {
    const host = this.getHostConfig(hostId);
    if (!host) {
      throw new Error(`Unknown host: ${hostId}`);
    }
    return this.provider.readTranscript(host, sessionId);
  }

  public resetAutoRefreshTimer(): void {
    if (this.refreshTimer) {
      clearInterval(this.refreshTimer);
      this.refreshTimer = undefined;
    }
    const seconds = readSettings().autoRefreshSeconds;
    if (seconds > 0) {
      this.refreshTimer = setInterval(() => {
        void this.refreshAll();
      }, seconds * 1000);
    }
  }

  public dispose(): void {
    if (this.refreshTimer) {
      clearInterval(this.refreshTimer);
    }
    this.onDidChangeEmitter.dispose();
  }
}
