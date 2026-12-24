import * as path from 'node:path';
import * as vscode from 'vscode';
import type { SessionManager } from '../sessions/sessionManager.js';
import type { HostConfig, RemoteDirEntry, RemoteGitChange } from '../types.js';
import type { RemoteGitService } from './remoteGitService.js';
import { buildRemoteFileUri, type SshFileSystemProvider } from './sshFileSystemProvider.js';

export type RemoteTreeNode =
  | { kind: 'placeholder'; message: string }
  | { kind: 'workspaceHeader'; host: HostConfig; cwd: string; label?: string }
  | { kind: 'gitSection'; host: HostConfig; cwd: string; changes: RemoteGitChange[] }
  | { kind: 'gitChange'; host: HostConfig; change: RemoteGitChange }
  | { kind: 'filesSection'; host: HostConfig; cwd: string }
  | { kind: 'dirEntry'; host: HostConfig; entry: RemoteDirEntry };

/**
 * Sidebar TreeView for browsing remote workspace files and Git diffs
 * associated with any Copilot CLI session or custom SSH directory.
 */
export class RemoteFilesTreeProvider implements vscode.TreeDataProvider<RemoteTreeNode> {
  private readonly onDidChangeTreeDataEmitter = new vscode.EventEmitter<RemoteTreeNode | undefined>();
  public readonly onDidChangeTreeData = this.onDidChangeTreeDataEmitter.event;

  private activeHostId: string | null = null;
  private activeCwd: string | null = null;
  private activeLabel: string | undefined;

  constructor(
    private readonly sessionManager: SessionManager,
    private readonly fsProvider: SshFileSystemProvider,
    private readonly gitService: RemoteGitService,
  ) {}

  public setTarget(hostId: string, cwd: string, label?: string): void {
    this.activeHostId = hostId;
    this.activeCwd = cwd;
    this.activeLabel = label;
    this.refresh();
  }

  public getTarget(): { hostId: string; cwd: string } | null {
    if (!this.activeHostId || !this.activeCwd) {
      return null;
    }
    return { hostId: this.activeHostId, cwd: this.activeCwd };
  }

  public refresh(): void {
    this.onDidChangeTreeDataEmitter.fire(undefined);
  }

  public getTreeItem(node: RemoteTreeNode): vscode.TreeItem {
    switch (node.kind) {
      case 'placeholder': {
        const item = new vscode.TreeItem(node.message, vscode.TreeItemCollapsibleState.None);
        item.iconPath = new vscode.ThemeIcon('info');
        return item;
      }

      case 'workspaceHeader': {
        const base = path.posix.basename(node.cwd) || node.cwd;
        const item = new vscode.TreeItem(`[${node.host.label}] ${base}`, vscode.TreeItemCollapsibleState.None);
        item.description = node.cwd;
        item.tooltip = `${node.host.label}: ${node.cwd}${node.label ? `\nSession: ${node.label}` : ''}`;
        item.iconPath = new vscode.ThemeIcon(
          node.host.kind === 'ssh' ? 'remote' : 'folder-active',
          node.host.color ? new vscode.ThemeColor(node.host.color) : undefined,
        );
        return item;
      }

      case 'gitSection': {
        const count = node.changes.length;
        const item = new vscode.TreeItem(
          `Git Changes (${count})`,
          count > 0 ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed,
        );
        item.iconPath = new vscode.ThemeIcon('git-compare');
        item.description = count === 0 ? 'clean' : 'click file for Diff';
        return item;
      }

      case 'gitChange': {
        const base = path.posix.basename(node.change.relativePath);
        const dir = path.posix.dirname(node.change.relativePath);
        const item = new vscode.TreeItem(base, vscode.TreeItemCollapsibleState.None);
        item.description = `${node.change.statusCode}${dir !== '.' ? ` · ${dir}` : ''}`;
        item.tooltip = `${node.change.statusCode} ${node.change.relativePath}\nClick to open native side-by-side Diff`;
        item.contextValue = 'remoteGitChange';
        item.iconPath = new vscode.ThemeIcon(
          node.change.statusCode.includes('?') || node.change.statusCode.includes('A')
            ? 'diff-added'
            : node.change.statusCode.includes('D')
              ? 'diff-removed'
              : 'diff-modified',
        );
        item.command = {
          command: 'copilotDeck.openRemoteDiff',
          title: 'Open Remote Git Diff',
          arguments: [node],
        };
        return item;
      }

      case 'filesSection': {
        const item = new vscode.TreeItem('Files', vscode.TreeItemCollapsibleState.Expanded);
        item.iconPath = new vscode.ThemeIcon('files');
        item.contextValue = 'remoteDir';
        return item;
      }

      case 'dirEntry': {
        const isDir = node.entry.type === 'directory';
        const item = new vscode.TreeItem(
          node.entry.name,
          isDir ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None,
        );
        item.resourceUri =
          node.host.kind === 'local'
            ? vscode.Uri.file(node.entry.path)
            : buildRemoteFileUri(node.host.id, node.entry.path);
        item.contextValue = isDir ? 'remoteDir' : 'remoteFile';
        if (!isDir) {
          item.description = node.entry.size > 0 ? formatBytes(node.entry.size) : '';
          item.command = {
            command: 'copilotDeck.openRemoteFile',
            title: 'Open Remote File',
            arguments: [node],
          };
        }
        return item;
      }
    }
  }

  public async getChildren(element?: RemoteTreeNode): Promise<RemoteTreeNode[]> {
    if (!element) {
      if (!this.activeHostId || !this.activeCwd) {
        return [
          {
            kind: 'placeholder',
            message: 'Select a session ("Browse Remote Files") or click 📁 above',
          },
        ];
      }
      const host = this.sessionManager.getHostConfig(this.activeHostId);
      if (!host) {
        return [{ kind: 'placeholder', message: `Host "${this.activeHostId}" not configured` }];
      }

      const git = await this.gitService.getGitStatus(host, this.activeCwd);
      const nodes: RemoteTreeNode[] = [
        { kind: 'workspaceHeader', host, cwd: this.activeCwd, label: this.activeLabel },
      ];
      if (git.repoRoot) {
        nodes.push({ kind: 'gitSection', host, cwd: this.activeCwd, changes: git.changes });
      }
      nodes.push({ kind: 'filesSection', host, cwd: this.activeCwd });
      return nodes;
    }

    if (element.kind === 'gitSection') {
      return element.changes.map((change) => ({
        kind: 'gitChange',
        host: element.host,
        change,
      }));
    }

    if (element.kind === 'filesSection') {
      return this.loadDirEntries(element.host, element.cwd);
    }

    if (element.kind === 'dirEntry' && element.entry.type === 'directory') {
      return this.loadDirEntries(element.host, element.entry.path);
    }

    return [];
  }

  private async loadDirEntries(host: HostConfig, dirPath: string): Promise<RemoteTreeNode[]> {
    try {
      const entries = await this.fsProvider.readDirectoryDetailed(host, dirPath);
      // Filter noisy heavy folders like .git or node_modules only? No—keep them visible at bottom or let users browse freely, just hide '.' and '..'
      return entries
        .filter((e) => e.name !== '.' && e.name !== '..')
        .map((entry) => ({ kind: 'dirEntry', host, entry }));
    } catch (err) {
      return [{ kind: 'placeholder', message: `Error: ${(err as Error).message}` }];
    }
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
