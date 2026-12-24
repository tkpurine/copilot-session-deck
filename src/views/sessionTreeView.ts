import * as path from 'node:path';
import * as vscode from 'vscode';
import { readSettings } from '../config/settings.js';
import type { LineageStore } from '../sessions/lineageStore.js';
import type { SessionManager } from '../sessions/sessionManager.js';
import type { HostScanState, SessionNode } from '../types.js';

export type SessionTreeItem =
  | { kind: 'host'; state: HostScanState }
  | { kind: 'repoGroup'; hostId: string; repoName: string; roots: SessionNode[] }
  | { kind: 'session'; hostId: string; session: SessionNode }
  | { kind: 'info'; message: string; hostId?: string; isError?: boolean };

const DRAG_MIME = 'application/vnd.code.tree.copilotdeck.sessions';

function formatRelativeTime(iso?: string): string {
  if (!iso) {
    return '';
  }
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) {
    return '';
  }
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return `${diffSec}s`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h`;
  const diffDay = Math.floor(diffHr / 24);
  return `${diffDay}d`;
}

function repoLabelForSession(session: SessionNode): string {
  if (session.repository) {
    return session.repository;
  }
  if (session.gitRoot) {
    return path.posix.basename(session.gitRoot) || session.gitRoot;
  }
  if (session.cwd) {
    return path.posix.basename(session.cwd) || session.cwd;
  }
  return '(no workspace)';
}

/**
 * Native VS Code sidebar TreeView displaying multiple hosts and their Copilot CLI Fork Trees.
 * Supports drag-and-drop reparenting: drop a session onto another session on the same host to link as a fork,
 * or drop onto the Host row to unlink back to a root session!
 */
export class SessionTreeProvider
  implements vscode.TreeDataProvider<SessionTreeItem>, vscode.TreeDragAndDropController<SessionTreeItem>
{
  public readonly dropMimeTypes = [DRAG_MIME];
  public readonly dragMimeTypes = [DRAG_MIME];

  private readonly onDidChangeTreeDataEmitter = new vscode.EventEmitter<SessionTreeItem | undefined>();
  public readonly onDidChangeTreeData = this.onDidChangeTreeDataEmitter.event;

  constructor(
    private readonly sessionManager: SessionManager,
    private readonly lineageStore: LineageStore,
  ) {
    this.sessionManager.onDidChange(() => this.refresh());
  }

  public refresh(): void {
    this.onDidChangeTreeDataEmitter.fire(undefined);
  }

  public getTreeItem(item: SessionTreeItem): vscode.TreeItem {
    if (item.kind === 'info') {
      const ti = new vscode.TreeItem(item.message, vscode.TreeItemCollapsibleState.None);
      ti.iconPath = new vscode.ThemeIcon(
        item.isError ? 'error' : 'info',
        item.isError ? new vscode.ThemeColor('errorForeground') : undefined,
      );
      return ti;
    }

    if (item.kind === 'host') {
      const { host, status, allSessions, errorMessage } = item.state;
      const openCount = allSessions.filter((s) => s.hasOpenTerminal).length;
      const forkCount = allSessions.filter((s) => s.parentId !== null).length;

      const ti = new vscode.TreeItem(
        host.label,
        vscode.TreeItemCollapsibleState.Expanded,
      );
      ti.id = `host:${host.id}`;
      ti.contextValue = 'host';

      if (status === 'loading') {
        ti.description = 'scanning...';
        ti.iconPath = new vscode.ThemeIcon('sync~spin');
      } else if (status === 'error') {
        ti.description = 'error';
        ti.iconPath = new vscode.ThemeIcon('warning', new vscode.ThemeColor('errorForeground'));
        ti.tooltip = `SSH scan failed for ${host.label}:\n${errorMessage || 'Unknown error'}`;
      } else {
        const parts: string[] = [`${allSessions.length} sessions`];
        if (forkCount > 0) {
          parts.push(`${forkCount} forks`);
        }
        if (openCount > 0) {
          parts.push(`● ${openCount} open`);
        }
        ti.description = parts.join(' · ');
        ti.iconPath = new vscode.ThemeIcon(
          host.kind === 'ssh' ? 'vm-connect' : 'device-desktop',
          host.color ? new vscode.ThemeColor(host.color) : undefined,
        );
        const hostDetails = host.kind === 'ssh' ? `SSH: ${host.sshTarget}${host.hostName ? ` (${host.hostName})` : ''}` : 'Local Machine';
        ti.tooltip = `${host.label}\n${hostDetails}\nCopilot Home: ${host.copilotHome || '~/.copilot'}`;
      }
      return ti;
    }

    if (item.kind === 'repoGroup') {
      const count = countSubtree(item.roots);
      const ti = new vscode.TreeItem(item.repoName, vscode.TreeItemCollapsibleState.Expanded);
      ti.id = `repo:${item.hostId}:${item.repoName}`;
      ti.description = `${count}`;
      ti.iconPath = new vscode.ThemeIcon('repo');
      return ti;
    }

    // Session node
    const s = item.session;
    const hasChildren = s.children.length > 0;
    const ti = new vscode.TreeItem(
      s.pinned ? `★ ${s.displayName}` : s.displayName,
      hasChildren ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.None,
    );
    ti.id = `session:${s.key}`;
    ti.contextValue = s.parentId ? 'session_child' : 'session_root';

    // Compact informative description
    const descParts: string[] = [];
    if (s.hasOpenTerminal) {
      descParts.push('● LIVE');
    } else if (s.isRecentlyActive) {
      descParts.push('◉ active');
    }
    if (s.parentId) {
      const forkTag = s.forkPointTurn ? `⑂T${s.forkPointTurn}` : '⑂fork';
      descParts.push(forkTag);
    }
    if (s.branch) {
      descParts.push(s.branch);
    }
    if (s.turnCount > 0) {
      descParts.push(`${s.turnCount}t`);
    }
    const rel = formatRelativeTime(s.updatedAt || s.createdAt);
    if (rel) {
      descParts.push(rel);
    }
    if (s.note) {
      descParts.push(`✎`);
    }
    ti.description = descParts.join(' · ');

    // Icon reflecting terminal state & fork status
    if (s.hasOpenTerminal) {
      ti.iconPath = new vscode.ThemeIcon('terminal', new vscode.ThemeColor('charts.green'));
    } else if (s.parentId) {
      ti.iconPath = new vscode.ThemeIcon(
        'repo-forked',
        s.forkSource === 'manual' || s.forkSource === 'tracked'
          ? new vscode.ThemeColor('charts.purple')
          : new vscode.ThemeColor('charts.blue'),
      );
    } else if (s.children.length > 0) {
      ti.iconPath = new vscode.ThemeIcon('git-branch', new vscode.ThemeColor('charts.orange'));
    } else {
      ti.iconPath = new vscode.ThemeIcon('comment-discussion');
    }

    // Rich Markdown tooltip
    const md = new vscode.MarkdownString();
    md.isTrusted = false;
    md.appendMarkdown(`**${escapeMd(s.displayName)}**\n\n`);
    md.appendMarkdown(`- **Host:** \`${escapeMd(s.hostLabel)}\` · **ID:** \`${s.id}\`\n`);
    if (s.parentId) {
      const parent = this.sessionManager.findSession(s.hostId, s.parentId);
      const pName = parent ? parent.displayName : s.parentId.slice(0, 12);
      md.appendMarkdown(
        `- **Forked from:** \`${escapeMd(pName)}\` (${s.forkSource ?? 'inferred'}${s.forkPointTurn ? ` @ turn ${s.forkPointTurn}` : ''})\n`,
      );
    }
    if (s.children.length > 0) {
      md.appendMarkdown(`- **Child forks:** ${s.children.length}\n`);
    }
    if (s.cwd) {
      md.appendMarkdown(`- **Workspace:** \`${escapeMd(s.cwd)}\`${s.branch ? ` (\`${escapeMd(s.branch)}\`)` : ''}\n`);
    }
    if (s.model) {
      md.appendMarkdown(`- **Model:** \`${escapeMd(s.model)}\`\n`);
    }
    md.appendMarkdown(`- **Activity:** ${s.turnCount} turns · ${s.toolCallCount} tool calls${s.hasPlan ? ' · has plan.md' : ''}\n`);
    if (s.note) {
      md.appendMarkdown(`\n> **Note:** ${escapeMd(s.note)}\n`);
    }
    if (s.tags.length > 0) {
      md.appendMarkdown(`\n**Tags:** ${s.tags.map((t) => `\`#${escapeMd(t)}\``).join(' ')}\n`);
    }
    if (s.firstPrompt) {
      md.appendMarkdown(`\n**First prompt:** ${escapeMd(s.firstPrompt)}\n`);
    }
    ti.tooltip = md;

    // Clicking a session opens/focuses its terminal OR inspects (let's inspect/sync remote files? Wait: double-click or inline button for terminal, click opens inspector!)
    // Actually: clicking a session to inspect in Graph/Transcript OR focus terminal — let's make single click focus/resume if user expects quick access?
    // Better UX: single-click selects in tree (so user can use inline buttons without accidentally spawning 10 SSH terminals!)
    // Let's keep inline buttons super clear: [Terminal (Resume)] [Fork] [Remote Files] and clicking opens transcript inspector only via command or context menu, or let's bind click to update Remote Files preview if already open? No, keeping click non-destructive (selection only) with prominent inline Play/Terminal & Fork buttons is the cleanest VS Code UX!
    return ti;
  }

  public getChildren(element?: SessionTreeItem): SessionTreeItem[] {
    if (!element) {
      const states = this.sessionManager.getHostStates();
      if (states.length === 0) {
        return [{ kind: 'info', message: 'No hosts configured. Click "Manage SSH Hosts" above.' }];
      }
      return states.map((state) => ({ kind: 'host', state }));
    }

    if (element.kind === 'host') {
      const { state } = element;
      if (state.status === 'error') {
        return [{ kind: 'info', message: state.errorMessage || 'Connection failed', hostId: state.host.id, isError: true }];
      }
      if (state.roots.length === 0) {
        if (state.status === 'loading') {
          return [{ kind: 'info', message: 'Loading Copilot CLI sessions...' }];
        }
        return [{ kind: 'info', message: 'No Copilot CLI sessions found (~/.copilot/session-state)' }];
      }

      const groupByRepo = readSettings().groupByRepo;
      if (!groupByRepo) {
        return state.roots.map((session) => ({ kind: 'session', hostId: state.host.id, session }));
      }

      const byRepo = new Map<string, SessionNode[]>();
      for (const root of state.roots) {
        const repo = repoLabelForSession(root);
        const list = byRepo.get(repo) ?? [];
        list.push(root);
        byRepo.set(repo, list);
      }
      return Array.from(byRepo.entries()).map(([repoName, roots]) => ({
        kind: 'repoGroup',
        hostId: state.host.id,
        repoName,
        roots,
      }));
    }

    if (element.kind === 'repoGroup') {
      return element.roots.map((session) => ({ kind: 'session', hostId: element.hostId, session }));
    }

    if (element.kind === 'session') {
      return element.session.children.map((child) => ({
        kind: 'session',
        hostId: element.hostId,
        session: child,
      }));
    }

    return [];
  }

  public handleDrag(source: readonly SessionTreeItem[], dataTransfer: vscode.DataTransfer): void {
    const sessions = source
      .filter((s): s is Extract<SessionTreeItem, { kind: 'session' }> => s.kind === 'session')
      .map((s) => ({ hostId: s.hostId, sessionId: s.session.id }));
    if (sessions.length > 0) {
      dataTransfer.set(DRAG_MIME, new vscode.DataTransferItem(JSON.stringify(sessions)));
    }
  }

  public async handleDrop(target: SessionTreeItem | undefined, dataTransfer: vscode.DataTransfer): Promise<void> {
    const item = dataTransfer.get(DRAG_MIME);
    if (!item) {
      return;
    }
    let dragged: Array<{ hostId: string; sessionId: string }> = [];
    try {
      dragged = JSON.parse(await item.asString()) as Array<{ hostId: string; sessionId: string }>;
    } catch {
      return;
    }
    if (dragged.length === 0) {
      return;
    }

    for (const d of dragged) {
      if (!target || target.kind === 'host' || target.kind === 'repoGroup') {
        const targetHostId =
          target?.kind === 'host' ? target.state.host.id : target?.kind === 'repoGroup' ? target.hostId : d.hostId;
        if (targetHostId !== d.hostId) {
          vscode.window.showWarningMessage('Fork parent/child links must be on the same host.');
          continue;
        }
        await this.lineageStore.setParent(d.hostId, d.sessionId, null);
      } else if (target.kind === 'session') {
        if (target.hostId !== d.hostId) {
          vscode.window.showWarningMessage('Cannot link sessions across different SSH hosts.');
          continue;
        }
        if (target.session.id === d.sessionId) {
          continue;
        }
        await this.lineageStore.setParent(d.hostId, d.sessionId, target.session.id);
      }
    }

    this.sessionManager.rebuildAllTrees();
  }
}

function countSubtree(nodes: SessionNode[]): number {
  let n = 0;
  for (const node of nodes) {
    n += 1 + countSubtree(node.children);
  }
  return n;
}

function escapeMd(s: string): string {
  return s.replace(/[\\`*_{}[\]()#+\-.!|]/g, '\\$&');
}
