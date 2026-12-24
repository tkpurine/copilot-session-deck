import type { HostConfig, RawSessionData, SessionTranscript } from '../types.js';
import {
  buildRemoteScanScript,
  buildRemoteTranscriptScript,
  readLocalSessionTranscript,
  scanLocalCopilotSessions,
} from '../ssh/remoteScannerScript.js';
import type { HostTransport } from '../ssh/transport.js';

/**
 * Generic SessionProvider interface so additional CLI agents (e.g. Claude Code, Codex, custom tools)
 * can be plugged into Copilot Session Deck cleanly in the future.
 */
export interface SessionProvider {
  readonly id: string;
  readonly displayName: string;
  scanHost(host: HostConfig, maxSessions: number): Promise<RawSessionData[]>;
  readTranscript(host: HostConfig, sessionId: string, maxEntries?: number): Promise<SessionTranscript>;
}

/**
 * Built-in provider for GitHub Copilot CLI (`~/.copilot/session-state/`).
 */
export class CopilotCliProvider implements SessionProvider {
  public readonly id = 'github-copilot-cli';
  public readonly displayName = 'GitHub Copilot CLI';

  constructor(private readonly transport: HostTransport) {}

  public async scanHost(host: HostConfig, maxSessions: number): Promise<RawSessionData[]> {
    const copilotHome = host.copilotHome || '~/.copilot';
    if (host.kind === 'local') {
      return scanLocalCopilotSessions(copilotHome, maxSessions);
    }

    const script = buildRemoteScanScript(copilotHome, maxSessions);
    const res = await this.transport.execRemoteScript(host, script);
    if (res.exitCode !== 0) {
      const detail = res.stderr.trim() || `SSH exited with code ${res.exitCode}`;
      throw new Error(detail);
    }

    const trimmed = res.stdout.trim();
    if (!trimmed) {
      return [];
    }

    try {
      const parsed = JSON.parse(trimmed);
      return Array.isArray(parsed) ? (parsed as RawSessionData[]) : [];
    } catch (err) {
      throw new Error(`Failed to parse session scan JSON from ${host.label}: ${(err as Error).message}`);
    }
  }

  public async readTranscript(host: HostConfig, sessionId: string, maxEntries = 300): Promise<SessionTranscript> {
    const copilotHome = host.copilotHome || '~/.copilot';
    if (host.kind === 'local') {
      return readLocalSessionTranscript(copilotHome, host.id, sessionId, maxEntries);
    }

    const script = buildRemoteTranscriptScript(copilotHome, sessionId, maxEntries);
    const res = await this.transport.execRemoteScript(host, script, { timeoutMs: 20_000 });
    if (res.exitCode !== 0) {
      throw new Error(res.stderr.trim() || `Failed to read transcript (exit ${res.exitCode})`);
    }

    const parsed = JSON.parse(res.stdout.trim() || '{}') as {
      planMd?: string;
      entries?: SessionTranscript['entries'];
      truncated?: boolean;
    };

    return {
      hostId: host.id,
      sessionId,
      planMd: parsed.planMd,
      entries: Array.isArray(parsed.entries) ? parsed.entries : [],
      truncated: Boolean(parsed.truncated),
    };
  }
}
