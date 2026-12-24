import * as path from 'node:path';
import * as vscode from 'vscode';
import { readSettings } from './config/settings.js';
import { RemoteFilesTreeProvider, type RemoteTreeNode } from './remoteFs/remoteFilesTree.js';
import { RemoteGitService, SSH_GIT_SCHEME } from './remoteFs/remoteGitService.js';
import { buildRemoteFileUri, SSH_FS_SCHEME, SshFileSystemProvider } from './remoteFs/sshFileSystemProvider.js';
import { LineageStore } from './sessions/lineageStore.js';
import { CopilotCliProvider } from './sessions/provider.js';
import { SessionManager } from './sessions/sessionManager.js';
import { HostTransport } from './ssh/transport.js';
import { TerminalManager } from './terminals/terminalManager.js';
import type { SessionNode } from './types.js';
import { ForkGraphPanel, type GraphPanelCallbacks } from './views/forkGraphPanel.js';
import {
  pickSessionAcrossAllHosts,
  runEditNoteFlow,
  runForkOptionsFlow,
  runManageHostsFlow,
  runSetParentFlow,
} from './views/quickPickHelpers.js';
import { SessionTreeProvider, type SessionTreeItem } from './views/sessionTreeView.js';

function extractSessionTarget(
  arg: SessionTreeItem | { hostId: string; sessionId: string } | undefined,
  sessionManager: SessionManager,
): { hostId: string; session: SessionNode } | undefined {
  if (!arg) {
    return undefined;
  }
  if ('kind' in arg && arg.kind === 'session') {
    return { hostId: arg.hostId, session: arg.session };
  }
  if ('hostId' in arg && 'sessionId' in arg && typeof arg.sessionId === 'string') {
    const s = sessionManager.findSession(arg.hostId, arg.sessionId);
    if (s) {
      return { hostId: arg.hostId, session: s };
    }
  }
  return undefined;
}

export function activate(context: vscode.ExtensionContext): void {
  const transport = new HostTransport(() => {
    const s = readSettings();
    return {
      sshBinary: s.sshBinary,
      useControlMaster: s.useControlMaster,
      defaultTimeoutMs: s.sshTimeoutMs,
    };
  });

  const lineageStore = new LineageStore(context.globalState);
  const provider = new CopilotCliProvider(transport);
  const sessionManager = new SessionManager(provider, lineageStore);
  const terminalManager = new TerminalManager(transport, sessionManager, lineageStore);

  // Remote lightweight FileSystem & Git Diff providers
  const sshFsProvider = new SshFileSystemProvider(transport, sessionManager);
  const remoteGitService = new RemoteGitService(transport, sessionManager);
  const remoteFilesTree = new RemoteFilesTreeProvider(sessionManager, sshFsProvider, remoteGitService);

  // Main sidebar Fork Tree with Drag-and-Drop reparenting
  const sessionTreeProvider = new SessionTreeProvider(sessionManager, lineageStore);

  context.subscriptions.push(
    transport,
    sessionManager,
    terminalManager,
    vscode.workspace.registerFileSystemProvider(SSH_FS_SCHEME, sshFsProvider, {
      isCaseSensitive: true,
    }),
    vscode.workspace.registerTextDocumentContentProvider(SSH_GIT_SCHEME, remoteGitService),
    vscode.window.createTreeView('copilotDeck.sessions', {
      treeDataProvider: sessionTreeProvider,
      dragAndDropController: sessionTreeProvider,
      showCollapseAll: true,
    }),
    vscode.window.createTreeView('copilotDeck.remoteFiles', {
      treeDataProvider: remoteFilesTree,
      showCollapseAll: true,
    }),
  );

  // Helper actions shared between Sidebar commands and Fork Graph Webview
  const resumeAction = async (hostId: string, sessionId: string, split: boolean): Promise<void> => {
    const host = sessionManager.getHostConfig(hostId);
    const session = sessionManager.findSession(hostId, sessionId);
    if (!host || !session) {
      return;
    }
    terminalManager.openOrFocusSession(host, session, { split });
    if (session.cwd) {
      remoteFilesTree.setTarget(host.id, session.cwd, session.displayName);
    }
  };

  const forkAction = async (hostId: string, sessionId: string): Promise<void> => {
    const host = sessionManager.getHostConfig(hostId);
    const session = sessionManager.findSession(hostId, sessionId);
    if (!host || !session) {
      return;
    }
    const opts = await runForkOptionsFlow(session);
    if (!opts) {
      return;
    }
    await terminalManager.forkSession(host, session, opts);
    vscode.window.showInformationMessage(
      `Forking "${session.displayName}" on ${host.label} into a new terminal...`,
    );
  };

  const newSessionAction = async (hostId?: string): Promise<void> => {
    let targetHostId = hostId;
    if (!targetHostId) {
      const states = sessionManager.getHostStates();
      if (states.length === 1) {
        targetHostId = states[0].host.id;
      } else {
        const picked = await vscode.window.showQuickPick(
          states.map((s) => ({ label: s.host.label, description: s.host.sshTarget || 'Local', hostId: s.host.id })),
          { title: 'Select Host for New Copilot CLI Session' },
        );
        targetHostId = picked?.hostId;
      }
    }
    if (!targetHostId) {
      return;
    }
    const host = sessionManager.getHostConfig(targetHostId);
    if (!host) {
      return;
    }

    const cwd = await vscode.window.showInputBox({
      title: `Working Directory on ${host.label} (optional)`,
      value: host.defaultCwd ?? '',
      placeHolder: 'e.g. ~/projects/my-app (leave empty for default home)',
    });
    if (cwd === undefined) {
      return;
    }

    const name = await vscode.window.showInputBox({
      title: 'Session Name (optional)',
      placeHolder: 'e.g. refactor-auth',
    });
    if (name === undefined) {
      return;
    }

    terminalManager.startNewSession(host, cwd.trim() || undefined, name.trim() || undefined);
    if (cwd.trim()) {
      remoteFilesTree.setTarget(host.id, cwd.trim(), name.trim() || undefined);
    }
  };

  const browseSessionFilesAction = (hostId: string, sessionId: string): void => {
    const session = sessionManager.findSession(hostId, sessionId);
    if (!session) {
      return;
    }
    if (!session.cwd) {
      vscode.window.showWarningMessage(`Session "${session.displayName}" has no recorded working directory.`);
      return;
    }
    remoteFilesTree.setTarget(hostId, session.cwd, session.displayName);
    void vscode.commands.executeCommand('copilotDeck.remoteFiles.focus');
  };

  const copyCommandAction = async (hostId: string, sessionId: string): Promise<void> => {
    const host = sessionManager.getHostConfig(hostId);
    const session = sessionManager.findSession(hostId, sessionId);
    if (!host || !session) {
      return;
    }
    const cmd = terminalManager.buildCopyableResumeCommand(host, session);
    await vscode.env.clipboard.writeText(cmd);
    vscode.window.showInformationMessage(`Copied resume command for "${session.displayName}"`);
  };

  const togglePinAction = async (hostId: string, sessionId: string): Promise<void> => {
    const existing = lineageStore.getOverride(hostId, sessionId);
    await lineageStore.updateOverride(hostId, sessionId, { pinned: !existing?.pinned });
    sessionManager.rebuildAllTrees();
  };

  const graphCallbacks: GraphPanelCallbacks = {
    onResume: (hostId, sessionId, split) => void resumeAction(hostId, sessionId, split),
    onFork: (hostId, sessionId) => void forkAction(hostId, sessionId),
    onNewSession: (hostId) => void newSessionAction(hostId),
    onBrowseFiles: (hostId, sessionId) => browseSessionFilesAction(hostId, sessionId),
    onSetParent: (hostId, sessionId) => void runSetParentFlow(sessionManager, lineageStore, hostId, sessionId),
    onUnlinkParent: (hostId, sessionId) => {
      void lineageStore.setParent(hostId, sessionId, null).then(() => sessionManager.rebuildAllTrees());
    },
    onEditNote: (hostId, sessionId) => void runEditNoteFlow(sessionManager, lineageStore, hostId, sessionId),
    onTogglePin: (hostId, sessionId) => void togglePinAction(hostId, sessionId),
    onCopyCommand: (hostId, sessionId) => void copyCommandAction(hostId, sessionId),
    onRefresh: () => void sessionManager.refreshAll(),
  };

  // Register all commands
  context.subscriptions.push(
    vscode.commands.registerCommand('copilotDeck.refresh', () => sessionManager.refreshAll()),

    vscode.commands.registerCommand('copilotDeck.openGraph', () => {
      ForkGraphPanel.openOrShow(sessionManager, graphCallbacks);
    }),

    vscode.commands.registerCommand('copilotDeck.manageHosts', async () => {
      const updated = await runManageHostsFlow();
      if (updated) {
        await sessionManager.refreshAll();
      }
    }),

    vscode.commands.registerCommand('copilotDeck.toggleGroupByRepo', async () => {
      const cfg = vscode.workspace.getConfiguration('copilotDeck');
      const cur = cfg.get<boolean>('groupByRepo', false);
      await cfg.update('groupByRepo', !cur, vscode.ConfigurationTarget.Global);
      sessionTreeProvider.refresh();
    }),

    vscode.commands.registerCommand('copilotDeck.newSession', async (arg?: SessionTreeItem) => {
      const hostId = arg && arg.kind === 'host' ? arg.state.host.id : undefined;
      await newSessionAction(hostId);
    }),

    vscode.commands.registerCommand('copilotDeck.openHostShell', async (arg?: SessionTreeItem) => {
      const hostId = arg && arg.kind === 'host' ? arg.state.host.id : undefined;
      const host = hostId ? sessionManager.getHostConfig(hostId) : undefined;
      if (host) {
        terminalManager.openPlainShell(host);
      }
    }),

    vscode.commands.registerCommand('copilotDeck.resumeSession', async (arg?: SessionTreeItem) => {
      const target = extractSessionTarget(arg, sessionManager);
      if (target) {
        await resumeAction(target.hostId, target.session.id, false);
        return;
      }
      const picked = await pickSessionAcrossAllHosts(sessionManager, 'Resume Copilot Session');
      if (picked) {
        await resumeAction(picked.host.id, picked.session.id, false);
      }
    }),

    vscode.commands.registerCommand('copilotDeck.resumeSessionSplit', async (arg?: SessionTreeItem) => {
      const target = extractSessionTarget(arg, sessionManager);
      if (target) {
        await resumeAction(target.hostId, target.session.id, true);
      }
    }),

    vscode.commands.registerCommand('copilotDeck.forkSession', async (arg?: SessionTreeItem) => {
      const target = extractSessionTarget(arg, sessionManager);
      if (target) {
        await forkAction(target.hostId, target.session.id);
        return;
      }
      const picked = await pickSessionAcrossAllHosts(sessionManager, 'Select Session to Fork');
      if (picked) {
        await forkAction(picked.host.id, picked.session.id);
      }
    }),

    vscode.commands.registerCommand('copilotDeck.inspectSession', (arg?: SessionTreeItem) => {
      const target = extractSessionTarget(arg, sessionManager);
      if (target) {
        ForkGraphPanel.openOrShow(sessionManager, graphCallbacks, target.session.key);
      } else {
        ForkGraphPanel.openOrShow(sessionManager, graphCallbacks);
      }
    }),

    vscode.commands.registerCommand('copilotDeck.setParentSession', async (arg?: SessionTreeItem) => {
      const target = extractSessionTarget(arg, sessionManager);
      if (target) {
        await runSetParentFlow(sessionManager, lineageStore, target.hostId, target.session.id);
      }
    }),

    vscode.commands.registerCommand('copilotDeck.unlinkParentSession', async (arg?: SessionTreeItem) => {
      const target = extractSessionTarget(arg, sessionManager);
      if (target) {
        await lineageStore.setParent(target.hostId, target.session.id, null);
        sessionManager.rebuildAllTrees();
      }
    }),

    vscode.commands.registerCommand('copilotDeck.editSessionNote', async (arg?: SessionTreeItem) => {
      const target = extractSessionTarget(arg, sessionManager);
      if (target) {
        await runEditNoteFlow(sessionManager, lineageStore, target.hostId, target.session.id);
      }
    }),

    vscode.commands.registerCommand('copilotDeck.togglePinSession', async (arg?: SessionTreeItem) => {
      const target = extractSessionTarget(arg, sessionManager);
      if (target) {
        await togglePinAction(target.hostId, target.session.id);
      }
    }),

    vscode.commands.registerCommand('copilotDeck.copyResumeCommand', async (arg?: SessionTreeItem) => {
      const target = extractSessionTarget(arg, sessionManager);
      if (target) {
        await copyCommandAction(target.hostId, target.session.id);
      }
    }),

    vscode.commands.registerCommand('copilotDeck.browseSessionFiles', (arg?: SessionTreeItem) => {
      const target = extractSessionTarget(arg, sessionManager);
      if (target) {
        browseSessionFilesAction(target.hostId, target.session.id);
      }
    }),

    vscode.commands.registerCommand('copilotDeck.openRemoteFile', async (arg?: RemoteTreeNode) => {
      if (!arg || arg.kind !== 'dirEntry' || arg.entry.type === 'directory') {
        return;
      }
      const uri =
        arg.host.kind === 'local'
          ? vscode.Uri.file(arg.entry.path)
          : buildRemoteFileUri(arg.host.id, arg.entry.path);
      const doc = await vscode.workspace.openTextDocument(uri);
      await vscode.window.showTextDocument(doc, { preview: false });
    }),

    vscode.commands.registerCommand('copilotDeck.openRemoteDiff', async (arg?: RemoteTreeNode) => {
      if (!arg || arg.kind !== 'gitChange') {
        return;
      }
      await remoteGitService.openDiff(arg.host, arg.change);
    }),

    vscode.commands.registerCommand('copilotDeck.refreshRemoteFiles', () => {
      remoteFilesTree.refresh();
    }),

    vscode.commands.registerCommand('copilotDeck.openCustomRemoteDir', async () => {
      const states = sessionManager.getHostStates();
      const hostPick = await vscode.window.showQuickPick(
        states.map((s) => ({ label: s.host.label, description: s.host.sshTarget || 'Local', host: s.host })),
        { title: 'Browse Remote Directory: Select Host' },
      );
      if (!hostPick) {
        return;
      }
      const dir = await vscode.window.showInputBox({
        title: `Directory Path on ${hostPick.host.label}`,
        value: hostPick.host.defaultCwd || '/',
        placeHolder: '/home/user/projects/my-repo',
      });
      if (dir && dir.trim()) {
        remoteFilesTree.setTarget(hostPick.host.id, dir.trim());
      }
    }),

    vscode.commands.registerCommand('copilotDeck.newRemoteFile', async (arg?: RemoteTreeNode) => {
      let hostId: string | undefined;
      let baseDir: string | undefined;
      if (arg && arg.kind === 'dirEntry' && arg.entry.type === 'directory') {
        hostId = arg.host.id;
        baseDir = arg.entry.path;
      } else if (arg && arg.kind === 'filesSection') {
        hostId = arg.host.id;
        baseDir = arg.cwd;
      } else {
        const t = remoteFilesTree.getTarget();
        hostId = t?.hostId;
        baseDir = t?.cwd;
      }
      if (!hostId || !baseDir) {
        return;
      }
      const host = sessionManager.getHostConfig(hostId);
      if (!host) {
        return;
      }
      const fileName = await vscode.window.showInputBox({
        title: `New File in ${baseDir} (${host.label})`,
        placeHolder: 'e.g. notes.md or src/helper.ts',
      });
      if (!fileName || !fileName.trim()) {
        return;
      }
      const fullPath =
        host.kind === 'local'
          ? path.join(baseDir, fileName.trim())
          : path.posix.join(baseDir, fileName.trim());
      const uri =
        host.kind === 'local' ? vscode.Uri.file(fullPath) : buildRemoteFileUri(host.id, fullPath);
      await vscode.workspace.fs.writeFile(uri, new Uint8Array());
      remoteFilesTree.refresh();
      const doc = await vscode.workspace.openTextDocument(uri);
      await vscode.window.showTextDocument(doc, { preview: false });
    }),

    vscode.commands.registerCommand('copilotDeck.quickSwitch', async () => {
      const picked = await pickSessionAcrossAllHosts(sessionManager);
      if (picked) {
        await resumeAction(picked.host.id, picked.session.id, false);
      }
    }),

    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('copilotDeck')) {
        sessionManager.resetAutoRefreshTimer();
        void sessionManager.refreshAll();
      }
    }),
  );

  // Initial background scan on activation
  void sessionManager.refreshAll();
}

export function deactivate(): void {
  // Handled by context.subscriptions disposables
}
