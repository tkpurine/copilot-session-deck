import * as crypto from 'node:crypto';
import * as vscode from 'vscode';
import { readSettings } from '../config/settings.js';
import type { LineageStore } from '../sessions/lineageStore.js';
import type { SessionManager } from '../sessions/sessionManager.js';
import { posixShellQuote, type HostTransport } from '../ssh/transport.js';
import type { HostConfig, SessionNode } from '../types.js';

interface TrackedTerminal {
  terminal: vscode.Terminal;
  hostId: string;
  sessionId?: string;
}

export interface OpenSessionOptions {
  split?: boolean;
}

export interface ForkSessionOptions {
  name?: string;
  worktree?: boolean;
  split?: boolean;
}

function slugifyMarker(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  if (!cleaned || cleaned === 'worktree') {
    return `fork-${crypto.randomBytes(3).toString('hex')}`;
  }
  return cleaned;
}

/**
 * Manages parallel integrated terminals across Local and multiple SSH hosts,
 * including live session-to-terminal binding, side-by-side split, and safe one-click `/fork`.
 */
export class TerminalManager implements vscode.Disposable {
  private readonly tracked: TrackedTerminal[] = [];
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly transport: HostTransport,
    private readonly sessionManager: SessionManager,
    private readonly lineageStore: LineageStore,
  ) {
    this.sessionManager.setOpenTerminalLookup((hostId) => this.getOpenSessionIds(hostId));

    this.disposables.push(
      vscode.window.onDidCloseTerminal((closed) => {
        const before = this.tracked.length;
        for (let i = this.tracked.length - 1; i >= 0; i--) {
          if (this.tracked[i].terminal === closed) {
            this.tracked.splice(i, 1);
          }
        }
        if (this.tracked.length !== before) {
          this.sessionManager.rebuildAllTrees();
        }
      }),
    );
  }

  public getOpenSessionIds(hostId: string): Set<string> {
    const ids = new Set<string>();
    for (const item of this.tracked) {
      if (item.hostId === hostId && item.sessionId) {
        ids.add(item.sessionId);
      }
    }
    return ids;
  }

  private getTerminalLocation(split?: boolean): vscode.TerminalLocation | vscode.TerminalSplitLocationOptions {
    if (split && vscode.window.activeTerminal) {
      return { parentTerminal: vscode.window.activeTerminal };
    }
    return vscode.TerminalLocation.Panel;
  }

  private buildCopilotInvocation(host: HostConfig, args: string[]): string {
    const settings = readSettings();
    const bin = (host.cliCommand || settings.cliCommand || 'copilot').trim();
    const extra = settings.cliExtraArgs.trim();
    const parts = [bin, ...args];
    if (extra) {
      parts.push(extra);
    }
    return parts.join(' ');
  }

  private wrapRemoteLoginCommand(cmd: string, cwd?: string, tmuxSessionName?: string): string {
    let inner = cwd ? `cd ${posixShellQuote(cwd)} 2>/dev/null || true; ${cmd}` : cmd;
    if (tmuxSessionName) {
      const safeTmux = posixShellQuote(tmuxSessionName);
      inner = `if command -v tmux >/dev/null 2>&1; then tmux new-session -A -s ${safeTmux} ${posixShellQuote(inner)}; else ${inner}; fi`;
    }
    // Run inside the user's login shell so nvm/homebrew/local PATH is properly loaded
    return `exec "\${SHELL:-/bin/bash}" -lc ${posixShellQuote(inner)}`;
  }

  private spawnHostTerminal(params: {
    host: HostConfig;
    title: string;
    cwd?: string;
    copilotArgs?: string[];
    sessionId?: string;
    split?: boolean;
    tmuxKey?: string;
  }): vscode.Terminal {
    const settings = readSettings();
    const { host, title, cwd, copilotArgs, sessionId, split, tmuxKey } = params;
    const color = host.color ? new vscode.ThemeColor(host.color) : undefined;
    const iconPath = new vscode.ThemeIcon(host.kind === 'ssh' ? 'remote' : 'terminal');
    const location = this.getTerminalLocation(split);

    let terminal: vscode.Terminal;

    if (host.kind === 'local') {
      terminal = vscode.window.createTerminal({
        name: title,
        cwd: cwd || undefined,
        iconPath,
        color,
        location,
      });
      if (copilotArgs) {
        const cmd = this.buildCopilotInvocation(host, copilotArgs);
        terminal.sendText(cmd, true);
      }
    } else {
      const sshBin = settings.sshBinary || 'ssh';
      const sshArgs = this.transport.buildSshArgs(host, true);
      if (copilotArgs) {
        const copilotCmd = this.buildCopilotInvocation(host, copilotArgs);
        const tmuxName = settings.useTmux && tmuxKey ? `copilot-${tmuxKey}` : undefined;
        sshArgs.push(this.wrapRemoteLoginCommand(copilotCmd, cwd, tmuxName));
      } else if (cwd) {
        sshArgs.push(this.wrapRemoteLoginCommand('exec "${SHELL:-/bin/bash}" -l', cwd));
      }

      terminal = vscode.window.createTerminal({
        name: title,
        shellPath: sshBin,
        shellArgs: sshArgs,
        iconPath,
        color,
        location,
      });
    }

    this.tracked.push({ terminal, hostId: host.id, sessionId });
    terminal.show(false);
    this.sessionManager.rebuildAllTrees();
    return terminal;
  }

  /**
   * Open (or focus if already open) an integrated terminal attached to the given Copilot CLI session.
   */
  public openOrFocusSession(host: HostConfig, session: SessionNode, options: OpenSessionOptions = {}): vscode.Terminal {
    if (!options.split) {
      const existing = this.tracked.find((t) => t.hostId === host.id && t.sessionId === session.id);
      if (existing) {
        existing.terminal.show(false);
        return existing.terminal;
      }
    }

    const shortLabel = session.displayName.slice(0, 28);
    const title = `[${host.label}] ${shortLabel}`;
    const resumeArg = `--resume=${session.id}`;
    return this.spawnHostTerminal({
      host,
      title,
      cwd: session.cwd || host.defaultCwd,
      copilotArgs: [resumeArg],
      sessionId: session.id,
      split: options.split,
      tmuxKey: session.id.slice(0, 10),
    });
  }

  /**
   * Start a brand-new Copilot CLI session on the given host.
   */
  public startNewSession(host: HostConfig, cwd?: string, sessionName?: string, split?: boolean): vscode.Terminal {
    const args: string[] = [];
    if (sessionName && sessionName.trim()) {
      args.push('--name', host.kind === 'ssh' ? posixShellQuote(sessionName.trim()) : `"${sessionName.trim().replace(/"/g, '\\"')}"`);
    }
    const label = sessionName?.trim() || 'New Session';
    const terminal = this.spawnHostTerminal({
      host,
      title: `[${host.label}] ${label}`,
      cwd: cwd || host.defaultCwd,
      copilotArgs: args,
      split,
    });

    setTimeout(() => void this.sessionManager.refreshHost(host.id), 5000);
    return terminal;
  }

  /**
   * Open a plain SSH/local shell on the host.
   */
  public openPlainShell(host: HostConfig, cwd?: string): vscode.Terminal {
    return this.spawnHostTerminal({
      host,
      title: `[${host.label}] Shell`,
      cwd: cwd || host.defaultCwd,
    });
  }

  /**
   * Fork a Copilot CLI session into a NEW parallel terminal without disturbing the parent terminal:
   *  1. Opens a new terminal resuming the parent session (`copilot --resume=<parent-id>`)
   *  2. Records a PendingForkRecord with a unique marker name
   *  3. Sends `/fork <marker>` (or `/fork worktree`) to the new terminal so the original pane stays intact
   *  4. Schedules background refreshes to automatically link the new child under its parent in the Fork Tree!
   */
  public async forkSession(
    host: HostConfig,
    parent: SessionNode,
    options: ForkSessionOptions = {},
  ): Promise<vscode.Terminal> {
    const settings = readSettings();
    const marker = options.worktree
      ? `wt-${crypto.randomBytes(3).toString('hex')}`
      : options.name && options.name.trim()
        ? slugifyMarker(options.name.trim())
        : `${slugifyMarker(parent.displayName.slice(0, 18))}-${crypto.randomBytes(2).toString('hex')}`;

    await this.lineageStore.addPendingFork({
      hostId: host.id,
      parentSessionId: parent.id,
      markerName: marker,
      createdAtMs: Date.now(),
    });

    const title = `[${host.label}] ⑂ ${options.worktree ? 'worktree' : marker}`;
    const terminal = this.spawnHostTerminal({
      host,
      title,
      cwd: parent.cwd || host.defaultCwd,
      copilotArgs: [`--resume=${parent.id}`],
      // Intentionally do NOT bind to parent.id so the parent's terminal binding stays clean
      sessionId: undefined,
      split: options.split ?? true,
    });

    const forkSlashCmd = options.worktree ? '/fork worktree' : `/fork ${marker}`;
    const delayMs = settings.forkDelayMs;

    if (delayMs > 0) {
      setTimeout(() => {
        terminal.sendText(forkSlashCmd, true);
      }, delayMs);
    } else {
      // Paste without pressing Enter so user can confirm manually
      setTimeout(() => {
        terminal.sendText(forkSlashCmd, false);
      }, 1500);
    }

    // Trigger refreshes after Copilot CLI writes the forked session folder
    setTimeout(() => void this.sessionManager.refreshHost(host.id), Math.max(4000, delayMs + 3000));
    setTimeout(() => void this.sessionManager.refreshHost(host.id), Math.max(9000, delayMs + 8000));

    return terminal;
  }

  /**
   * Build a copyable shell command to resume a session from any terminal.
   */
  public buildCopyableResumeCommand(host: HostConfig, session: SessionNode): string {
    const copilotCmd = this.buildCopilotInvocation(host, [`--resume=${session.id}`]);
    if (host.kind === 'local') {
      return session.cwd ? `cd "${session.cwd}" && ${copilotCmd}` : copilotCmd;
    }
    const inner = session.cwd ? `cd ${posixShellQuote(session.cwd)} && ${copilotCmd}` : copilotCmd;
    const portArg = host.port ? ` -p ${host.port}` : '';
    return `ssh -t${portArg} ${host.sshTarget} ${posixShellQuote(inner)}`;
  }

  public dispose(): void {
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}
