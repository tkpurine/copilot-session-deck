import * as path from 'node:path';
import * as vscode from 'vscode';
import type { SessionManager } from '../sessions/sessionManager.js';
import { posixShellQuote, type HostTransport } from '../ssh/transport.js';
import type { HostConfig, RemoteGitChange } from '../types.js';
import { buildRemoteFileUri } from './sshFileSystemProvider.js';

export const SSH_GIT_SCHEME = 'copilot-ssh-git';

/**
 * Lightweight Git status & HEAD virtual document provider over SSH (and Local),
 * enabling native VS Code side-by-side Diff editing for remote Copilot CLI workspaces!
 */
export class RemoteGitService implements vscode.TextDocumentContentProvider {
  constructor(
    private readonly transport: HostTransport,
    private readonly sessionManager: SessionManager,
  ) {}

  /**
   * Fetch git repo root and changed files (`git status --porcelain=v1`) in ONE command.
   */
  public async getGitStatus(host: HostConfig, cwd: string): Promise<{ repoRoot: string | null; changes: RemoteGitChange[] }> {
    const cmd =
      host.kind === 'local'
        ? `git -C "${cwd}" rev-parse --show-toplevel && echo "__GIT_SEP__" && git -C "${cwd}" status --porcelain=v1 -uall`
        : `cd ${posixShellQuote(cwd)} 2>/dev/null && git rev-parse --show-toplevel && echo "__GIT_SEP__" && git status --porcelain=v1 -uall`;

    try {
      const res = await this.transport.exec(host, cmd, { timeoutMs: 10_000 });
      if (res.exitCode !== 0 || !res.stdout.includes('__GIT_SEP__')) {
        return { repoRoot: null, changes: [] };
      }
      const [rootPart, statusPart] = res.stdout.split('__GIT_SEP__');
      const repoRoot = rootPart.trim();
      if (!repoRoot) {
        return { repoRoot: null, changes: [] };
      }

      const changes: RemoteGitChange[] = [];
      for (const line of statusPart.split(/\r?\n/)) {
        if (line.length < 4) {
          continue;
        }
        const x = line[0];
        const y = line[1];
        let rel = line.slice(3).trim();
        // Handle rename syntax `old -> new`
        if (rel.includes(' -> ')) {
          rel = rel.split(' -> ').pop()!.trim();
        }
        rel = rel.replace(/^"|"$/g, '');

        const statusCode = `${x}${y}`.trim() || 'M';
        const staged = x !== ' ' && x !== '?';
        const absPath =
          host.kind === 'local' ? path.join(repoRoot, rel) : path.posix.join(repoRoot, rel);

        changes.push({
          hostId: host.id,
          repoRoot,
          relativePath: rel,
          absolutePath: absPath,
          statusCode,
          staged,
        });
      }

      return { repoRoot, changes };
    } catch {
      return { repoRoot: null, changes: [] };
    }
  }

  /**
   * Provide virtual read-only `HEAD` content for VS Code's native Diff Editor.
   */
  public async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const hostId = uri.authority;
    const host = this.sessionManager.getHostConfig(hostId);
    if (!host) {
      return '';
    }

    const params = new URLSearchParams(uri.query);
    const repoRoot = params.get('repo') || '';
    const relPath = params.get('rel') || uri.path.replace(/^\//, '');
    const ref = params.get('ref') || 'HEAD';

    if (!repoRoot || !relPath) {
      return '';
    }

    const cmd =
      host.kind === 'local'
        ? `git -C "${repoRoot}" show "${ref}:${relPath}"`
        : `git -C ${posixShellQuote(repoRoot)} show ${posixShellQuote(`${ref}:${relPath}`)}`;

    try {
      const res = await this.transport.exec(host, cmd, { timeoutMs: 12_000 });
      if (res.exitCode !== 0) {
        // Untracked / newly added file has no HEAD revision -> empty left side
        return '';
      }
      return res.stdout;
    } catch {
      return '';
    }
  }

  /**
   * Open native VS Code side-by-side Diff between HEAD and the live (editable!) working file.
   */
  public async openDiff(host: HostConfig, change: RemoteGitChange): Promise<void> {
    const query = new URLSearchParams({
      repo: change.repoRoot,
      rel: change.relativePath,
      ref: 'HEAD',
    }).toString();

    const leftUri = vscode.Uri.from({
      scheme: SSH_GIT_SCHEME,
      authority: host.id,
      path: `/${change.relativePath}`,
      query,
    });

    const rightUri =
      host.kind === 'local'
        ? vscode.Uri.file(change.absolutePath)
        : buildRemoteFileUri(host.id, change.absolutePath);

    const fileName = path.posix.basename(change.relativePath);
    const title = `[${host.label}] ${fileName} (HEAD ↔ Working Tree)`;

    if (change.statusCode.includes('D')) {
      // Deleted file: show HEAD content directly
      const doc = await vscode.workspace.openTextDocument(leftUri);
      await vscode.window.showTextDocument(doc, { preview: true });
      return;
    }

    await vscode.commands.executeCommand('vscode.diff', leftUri, rightUri, title);
  }
}
