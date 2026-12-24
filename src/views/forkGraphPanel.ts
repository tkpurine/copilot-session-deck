import * as crypto from 'node:crypto';
import * as vscode from 'vscode';
import type { SessionManager } from '../sessions/sessionManager.js';
import type { HostScanState, SessionNode, SessionTranscript } from '../types.js';

export interface GraphPanelCallbacks {
  onResume: (hostId: string, sessionId: string, split: boolean) => void;
  onFork: (hostId: string, sessionId: string) => void;
  onNewSession: (hostId: string) => void;
  onBrowseFiles: (hostId: string, sessionId: string) => void;
  onSetParent: (hostId: string, sessionId: string) => void;
  onUnlinkParent: (hostId: string, sessionId: string) => void;
  onEditNote: (hostId: string, sessionId: string) => void;
  onTogglePin: (hostId: string, sessionId: string) => void;
  onCopyCommand: (hostId: string, sessionId: string) => void;
  onRefresh: () => void;
}

interface SerializedNode {
  key: string;
  hostId: string;
  hostLabel: string;
  id: string;
  displayName: string;
  cwd?: string;
  repository?: string;
  branch?: string;
  model?: string;
  createdAt?: string;
  updatedAt?: string;
  turnCount: number;
  toolCallCount: number;
  firstPrompt?: string;
  lastPrompt?: string;
  hasPlan: boolean;
  isRecentlyActive: boolean;
  hasOpenTerminal: boolean;
  parentId: string | null;
  forkSource?: string;
  forkPointTurn?: number;
  note?: string;
  tags: string[];
  pinned: boolean;
  children: SerializedNode[];
}

interface SerializedHostState {
  hostId: string;
  label: string;
  kind: 'local' | 'ssh';
  sshTarget?: string;
  color?: string;
  status: HostScanState['status'];
  errorMessage?: string;
  lastScannedAt?: string;
  totalSessions: number;
  forkCount: number;
  openTerminalCount: number;
  roots: SerializedNode[];
}

function serializeNode(node: SessionNode): SerializedNode {
  return {
    key: node.key,
    hostId: node.hostId,
    hostLabel: node.hostLabel,
    id: node.id,
    displayName: node.displayName,
    cwd: node.cwd,
    repository: node.repository,
    branch: node.branch,
    model: node.model,
    createdAt: node.createdAt,
    updatedAt: node.updatedAt,
    turnCount: node.turnCount,
    toolCallCount: node.toolCallCount,
    firstPrompt: node.firstPrompt,
    lastPrompt: node.lastPrompt,
    hasPlan: node.hasPlan,
    isRecentlyActive: node.isRecentlyActive,
    hasOpenTerminal: node.hasOpenTerminal,
    parentId: node.parentId,
    forkSource: node.forkSource,
    forkPointTurn: node.forkPointTurn,
    note: node.note,
    tags: node.tags,
    pinned: node.pinned,
    children: node.children.map(serializeNode),
  };
}

/**
 * Interactive SVG Fork Tree Graph & Multi-Host Transcript Explorer Webview.
 * Zero external frontend dependencies — pure HTML/CSS/SVG matching VS Code themes seamlessly.
 */
export class ForkGraphPanel {
  private static instance: ForkGraphPanel | undefined;

  private readonly panel: vscode.WebviewPanel;
  private readonly disposables: vscode.Disposable[] = [];
  private selectedKey: string | null = null;

  public static openOrShow(
    sessionManager: SessionManager,
    callbacks: GraphPanelCallbacks,
    focusSessionKey?: string,
  ): ForkGraphPanel {
    if (ForkGraphPanel.instance) {
      ForkGraphPanel.instance.panel.reveal(vscode.ViewColumn.One);
      if (focusSessionKey) {
        ForkGraphPanel.instance.selectSession(focusSessionKey);
      }
      return ForkGraphPanel.instance;
    }

    const panel = vscode.window.createWebviewPanel(
      'copilotDeck.forkGraph',
      'Copilot Session Fork Graph',
      vscode.ViewColumn.One,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
      },
    );

    ForkGraphPanel.instance = new ForkGraphPanel(panel, sessionManager, callbacks, focusSessionKey);
    return ForkGraphPanel.instance;
  }

  private constructor(
    panel: vscode.WebviewPanel,
    private readonly sessionManager: SessionManager,
    private readonly callbacks: GraphPanelCallbacks,
    initialKey?: string,
  ) {
    this.panel = panel;
    this.selectedKey = initialKey ?? null;
    this.panel.webview.html = this.buildHtml();

    this.disposables.push(
      this.sessionManager.onDidChange(() => {
        this.pushState();
      }),
    );

    this.panel.webview.onDidReceiveMessage(
      async (msg: { type: string; hostId?: string; sessionId?: string; split?: boolean }) => {
        switch (msg.type) {
          case 'ready':
            this.pushState();
            if (this.selectedKey) {
              void this.panel.webview.postMessage({ type: 'select', key: this.selectedKey });
              const [h, s] = this.selectedKey.split('::');
              if (h && s) {
                void this.loadAndSendTranscript(h, s);
              }
            }
            break;
          case 'refresh':
            this.callbacks.onRefresh();
            break;
          case 'resume':
            if (msg.hostId && msg.sessionId) {
              this.callbacks.onResume(msg.hostId, msg.sessionId, Boolean(msg.split));
            }
            break;
          case 'fork':
            if (msg.hostId && msg.sessionId) {
              this.callbacks.onFork(msg.hostId, msg.sessionId);
            }
            break;
          case 'newSession':
            if (msg.hostId) {
              this.callbacks.onNewSession(msg.hostId);
            }
            break;
          case 'browseFiles':
            if (msg.hostId && msg.sessionId) {
              this.callbacks.onBrowseFiles(msg.hostId, msg.sessionId);
            }
            break;
          case 'setParent':
            if (msg.hostId && msg.sessionId) {
              this.callbacks.onSetParent(msg.hostId, msg.sessionId);
            }
            break;
          case 'unlinkParent':
            if (msg.hostId && msg.sessionId) {
              this.callbacks.onUnlinkParent(msg.hostId, msg.sessionId);
            }
            break;
          case 'editNote':
            if (msg.hostId && msg.sessionId) {
              this.callbacks.onEditNote(msg.hostId, msg.sessionId);
            }
            break;
          case 'togglePin':
            if (msg.hostId && msg.sessionId) {
              this.callbacks.onTogglePin(msg.hostId, msg.sessionId);
            }
            break;
          case 'copyCommand':
            if (msg.hostId && msg.sessionId) {
              this.callbacks.onCopyCommand(msg.hostId, msg.sessionId);
            }
            break;
          case 'loadTranscript':
            if (msg.hostId && msg.sessionId) {
              this.selectedKey = `${msg.hostId}::${msg.sessionId}`;
              void this.loadAndSendTranscript(msg.hostId, msg.sessionId);
            }
            break;
        }
      },
      null,
      this.disposables,
    );

    this.panel.onDidDispose(() => {
      ForkGraphPanel.instance = undefined;
      for (const d of this.disposables) {
        d.dispose();
      }
    });
  }

  public selectSession(key: string): void {
    this.selectedKey = key;
    void this.panel.webview.postMessage({ type: 'select', key });
    const [hostId, sessionId] = key.split('::');
    if (hostId && sessionId) {
      void this.loadAndSendTranscript(hostId, sessionId);
    }
  }

  private pushState(): void {
    const hosts: SerializedHostState[] = this.sessionManager.getHostStates().map((st) => ({
      hostId: st.host.id,
      label: st.host.label,
      kind: st.host.kind,
      sshTarget: st.host.sshTarget,
      color: st.host.color,
      status: st.status,
      errorMessage: st.errorMessage,
      lastScannedAt: st.lastScannedAt,
      totalSessions: st.allSessions.length,
      forkCount: st.allSessions.filter((s) => s.parentId !== null).length,
      openTerminalCount: st.allSessions.filter((s) => s.hasOpenTerminal).length,
      roots: st.roots.map(serializeNode),
    }));

    void this.panel.webview.postMessage({
      type: 'state',
      hosts,
      selectedKey: this.selectedKey,
    });
  }

  private async loadAndSendTranscript(hostId: string, sessionId: string): Promise<void> {
    void this.panel.webview.postMessage({
      type: 'transcriptLoading',
      key: `${hostId}::${sessionId}`,
    });
    try {
      const transcript: SessionTranscript = await this.sessionManager.readTranscript(hostId, sessionId);
      void this.panel.webview.postMessage({
        type: 'transcript',
        key: `${hostId}::${sessionId}`,
        transcript,
      });
    } catch (err) {
      void this.panel.webview.postMessage({
        type: 'transcriptError',
        key: `${hostId}::${sessionId}`,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private buildHtml(): string {
    const nonce = crypto.randomBytes(16).toString('hex');
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Copilot Session Fork Graph</title>
<style>
  :root {
    --bg: var(--vscode-editor-background);
    --fg: var(--vscode-editor-foreground);
    --panel: var(--vscode-sideBar-background, rgba(128,128,128,0.08));
    --border: var(--vscode-panel-border, rgba(128,128,128,0.25));
    --muted: var(--vscode-descriptionForeground, #888);
    --accent: var(--vscode-focusBorder, #3b82f6);
    --btn-bg: var(--vscode-button-background, #0e639c);
    --btn-fg: var(--vscode-button-foreground, #fff);
    --btn-sec-bg: var(--vscode-button-secondaryBackground, rgba(128,128,128,0.2));
    --btn-sec-fg: var(--vscode-button-secondaryForeground, var(--fg));
    --input-bg: var(--vscode-input-background, rgba(128,128,128,0.12));
    --input-fg: var(--vscode-input-foreground, var(--fg));
    --card-bg: var(--vscode-editorWidget-background, rgba(128,128,128,0.1));
    --green: #22c55e;
    --purple: #a855f7;
    --blue: #3b82f6;
    --orange: #f59e0b;
    --red: #ef4444;
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0; padding: 0; height: 100%; overflow: hidden;
    background: var(--bg); color: var(--fg);
    font-family: var(--vscode-font-family, -apple-system, BlinkMacSystemFont, sans-serif);
    font-size: 13px;
  }
  .layout {
    display: flex; flex-direction: column; height: 100vh;
  }
  .toolbar {
    display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
    padding: 8px 12px; border-bottom: 1px solid var(--border);
    background: var(--panel);
  }
  .toolbar-title {
    font-weight: 600; font-size: 13px; margin-right: 4px;
    display: flex; align-items: center; gap: 6px;
  }
  .host-pills { display: flex; gap: 6px; flex-wrap: wrap; }
  .pill {
    display: inline-flex; align-items: center; gap: 6px;
    padding: 4px 10px; border-radius: 999px; cursor: pointer;
    border: 1px solid var(--border); background: transparent; color: var(--fg);
    font-size: 12px; transition: all 0.12s;
  }
  .pill:hover { border-color: var(--accent); }
  .pill.active { background: var(--btn-bg); color: var(--btn-fg); border-color: var(--btn-bg); }
  .pill .dot { width: 8px; height: 8px; border-radius: 50%; display: inline-block; }
  .search-input {
    flex: 1; min-width: 160px; max-width: 300px;
    padding: 5px 10px; border-radius: 4px;
    border: 1px solid var(--border); background: var(--input-bg); color: var(--input-fg);
    outline: none; font-size: 12px;
  }
  .search-input:focus { border-color: var(--accent); }
  .btn {
    padding: 5px 10px; border-radius: 4px; border: 1px solid transparent;
    background: var(--btn-bg); color: var(--btn-fg); cursor: pointer;
    font-size: 12px; display: inline-flex; align-items: center; gap: 5px;
    white-space: nowrap;
  }
  .btn:hover { opacity: 0.9; }
  .btn.sec {
    background: var(--btn-sec-bg); color: var(--btn-sec-fg);
    border-color: var(--border);
  }
  .btn.sm { padding: 3px 8px; font-size: 11px; }
  .spacer { flex: 1; }
  .main {
    display: flex; flex: 1; min-height: 0; overflow: hidden;
  }
  .canvas-wrap {
    flex: 1; position: relative; overflow: hidden; background: var(--bg);
    user-select: none; cursor: grab;
  }
  .canvas-wrap.dragging { cursor: grabbing; }
  svg#graph { width: 100%; height: 100%; display: block; }
  .zoom-controls {
    position: absolute; bottom: 12px; right: 12px;
    display: flex; gap: 4px; background: var(--panel);
    padding: 4px; border-radius: 6px; border: 1px solid var(--border);
  }
  .legend {
    position: absolute; bottom: 12px; left: 12px;
    display: flex; gap: 12px; align-items: center;
    background: var(--panel); padding: 5px 10px; border-radius: 6px;
    border: 1px solid var(--border); font-size: 11px; color: var(--muted);
  }
  .legend-item { display: inline-flex; align-items: center; gap: 5px; }
  .inspector {
    width: 400px; max-width: 46vw; min-width: 290px;
    border-left: 1px solid var(--border); background: var(--panel);
    display: flex; flex-direction: column; min-height: 0;
  }
  .inspector.hidden { display: none; }
  .insp-header {
    padding: 12px; border-bottom: 1px solid var(--border);
  }
  .insp-title-row {
    display: flex; align-items: flex-start; justify-content: space-between; gap: 8px;
  }
  .insp-title { font-size: 14px; font-weight: 600; word-break: break-word; }
  .insp-meta {
    margin-top: 6px; display: flex; flex-wrap: wrap; gap: 5px; font-size: 11px; color: var(--muted);
  }
  .badge {
    display: inline-flex; align-items: center; gap: 4px;
    padding: 2px 7px; border-radius: 4px; font-size: 11px;
    background: var(--card-bg); border: 1px solid var(--border);
  }
  .badge.live { border-color: var(--green); color: var(--green); }
  .badge.fork { border-color: var(--purple); color: var(--purple); }
  .insp-actions {
    display: flex; flex-wrap: wrap; gap: 6px; margin-top: 10px;
  }
  .insp-note {
    margin-top: 8px; padding: 6px 8px; border-radius: 4px;
    background: var(--card-bg); border-left: 3px solid var(--orange);
    font-size: 12px; white-space: pre-wrap;
  }
  .insp-tabs {
    display: flex; border-bottom: 1px solid var(--border); padding: 0 12px; gap: 12px;
  }
  .tab {
    padding: 7px 2px; cursor: pointer; font-size: 12px; color: var(--muted);
    border-bottom: 2px solid transparent;
  }
  .tab.active { color: var(--fg); border-bottom-color: var(--accent); font-weight: 600; }
  .insp-body {
    flex: 1; overflow-y: auto; padding: 12px; display: flex; flex-direction: column; gap: 10px;
  }
  .msg {
    padding: 8px 10px; border-radius: 6px; border: 1px solid var(--border);
    background: var(--bg); font-size: 12px; line-height: 1.5;
    white-space: pre-wrap; word-break: break-word;
  }
  .msg.user { border-left: 3px solid var(--blue); }
  .msg.assistant { border-left: 3px solid var(--green); }
  .msg.error { border-left: 3px solid var(--red); }
  .msg-head {
    font-size: 10px; font-weight: 600; text-transform: uppercase;
    color: var(--muted); margin-bottom: 4px; display: flex; justify-content: space-between;
  }
  details.tool {
    border: 1px solid var(--border); border-radius: 6px; background: var(--card-bg);
    padding: 5px 8px; font-size: 11px;
  }
  details.tool summary {
    cursor: pointer; font-weight: 600; display: flex; align-items: center; gap: 6px;
  }
  details.tool pre {
    margin: 6px 0 0; padding: 6px; border-radius: 4px; background: var(--bg);
    overflow-x: auto; max-height: 220px; font-size: 11px;
    font-family: var(--vscode-editor-font-family, monospace);
  }
  .empty-state {
    display: flex; flex-direction: column; align-items: center; justify-content: center;
    height: 100%; color: var(--muted); text-align: center; padding: 24px; gap: 10px;
  }
  /* SVG styles */
  .node-card { cursor: pointer; }
  .node-card:hover .node-rect { stroke: var(--accent); stroke-width: 2; }
  .node-card.selected .node-rect { stroke: var(--accent); stroke-width: 2.5; }
  .edge-path { fill: none; stroke-width: 2; opacity: 0.78; }
  .edge-label { font-size: 10px; fill: var(--muted); font-family: var(--vscode-font-family, sans-serif); }
  .lane-bg { fill: var(--panel); stroke: var(--border); stroke-width: 1; rx: 10; }
  .lane-title { font-size: 13px; font-weight: 700; fill: var(--fg); }
  .lane-sub { font-size: 11px; fill: var(--muted); }
  .node-title { font-size: 12px; font-weight: 600; fill: var(--fg); }
  .node-sub { font-size: 10.5px; fill: var(--muted); }
  .node-badge-text { font-size: 9.5px; font-weight: 600; }
</style>
</head>
<body>
<div class="layout">
  <div class="toolbar">
    <div class="toolbar-title">⑂ Copilot Fork Graph</div>
    <div class="host-pills" id="hostPills"></div>
    <input class="search-input" id="searchInput" type="text" placeholder="Filter sessions, repos, branches, notes..." />
    <label class="pill" title="Show only sessions with fork trees">
      <input type="checkbox" id="forksOnlyChk" style="margin:0;" /> Forks only
    </label>
    <div class="spacer"></div>
    <button class="btn sec" id="refreshBtn">↻ Refresh</button>
  </div>

  <div class="main">
    <div class="canvas-wrap" id="canvasWrap">
      <svg id="graph">
        <defs>
          <marker id="arrow-inferred" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
            <path d="M 0 1 L 10 5 L 0 9 z" fill="#3b82f6" />
          </marker>
          <marker id="arrow-manual" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
            <path d="M 0 1 L 10 5 L 0 9 z" fill="#a855f7" />
          </marker>
        </defs>
        <g id="viewport"></g>
      </svg>
      <div class="legend">
        <span class="legend-item"><span class="dot" style="background:var(--green);width:8px;height:8px;border-radius:50%;"></span> Live Terminal</span>
        <span class="legend-item"><span style="color:var(--blue);font-weight:700;">──▶</span> Auto Fork</span>
        <span class="legend-item"><span style="color:var(--purple);font-weight:700;">──▶</span> Tracked / Manual Fork</span>
        <span class="legend-item">Drag to pan · Wheel to zoom · Click node to inspect</span>
      </div>
      <div class="zoom-controls">
        <button class="btn sec sm" id="zoomOutBtn">−</button>
        <button class="btn sec sm" id="zoomResetBtn">Fit</button>
        <button class="btn sec sm" id="zoomInBtn">+</button>
      </div>
    </div>

    <aside class="inspector hidden" id="inspector">
      <div class="insp-header" id="inspHeader"></div>
      <div class="insp-tabs">
        <div class="tab active" data-tab="transcript">Conversation</div>
        <div class="tab" data-tab="plan">Plan (plan.md)</div>
      </div>
      <div class="insp-body" id="inspBody"></div>
    </aside>
  </div>
</div>

<script nonce="${nonce}">
const vscode = acquireVsCodeApi();

const COLOR_MAP = {
  'charts.green': '#22c55e',
  'charts.purple': '#a855f7',
  'charts.orange': '#f59e0b',
  'charts.yellow': '#eab308',
  'charts.red': '#ef4444',
  'charts.blue': '#3b82f6',
};

let state = {
  hosts: [],
  selectedHostId: 'ALL',
  search: '',
  forksOnly: false,
  selectedKey: null,
  activeTab: 'transcript',
  transcripts: {}, // key -> { loading, error, data }
};

let view = { x: 24, y: 24, scale: 1 };
let dragging = false;
let dragStart = { x: 0, y: 0 };

const canvasWrap = document.getElementById('canvasWrap');
const viewportEl = document.getElementById('viewport');
const hostPillsEl = document.getElementById('hostPills');
const searchInput = document.getElementById('searchInput');
const forksOnlyChk = document.getElementById('forksOnlyChk');
const inspectorEl = document.getElementById('inspector');
const inspHeaderEl = document.getElementById('inspHeader');
const inspBodyEl = document.getElementById('inspBody');

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function hostAccent(host) {
  return COLOR_MAP[host.color] || '#3b82f6';
}

function findNodeByKey(key) {
  for (const h of state.hosts) {
    const stack = [...h.roots];
    while (stack.length) {
      const n = stack.pop();
      if (n.key === key) return { host: h, node: n };
      for (const c of n.children) stack.push(c);
    }
  }
  return null;
}

function matchesSearch(node, q) {
  if (!q) return true;
  const hay = [
    node.displayName, node.id, node.repository, node.branch, node.cwd,
    node.model, node.note, node.firstPrompt, node.lastPrompt, ...(node.tags || []),
  ].filter(Boolean).join(' ').toLowerCase();
  return hay.includes(q);
}

function filterTree(roots, q, forksOnly) {
  function prune(node) {
    const prunedChildren = node.children.map(prune).filter(Boolean);
    const selfMatch = matchesSearch(node, q);
    if (selfMatch || prunedChildren.length > 0) {
      return { ...node, children: prunedChildren };
    }
    return null;
  }
  let res = roots.map(prune).filter(Boolean);
  if (forksOnly) {
    res = res.filter((r) => r.children.length > 0);
  }
  return res;
}

function renderHostPills() {
  hostPillsEl.innerHTML = '';
  const allBtn = document.createElement('button');
  allBtn.className = 'pill' + (state.selectedHostId === 'ALL' ? ' active' : '');
  const totalAll = state.hosts.reduce((acc, h) => acc + h.totalSessions, 0);
  allBtn.innerHTML = 'All Hosts (' + totalAll + ')';
  allBtn.onclick = () => { state.selectedHostId = 'ALL'; renderAll(); };
  hostPillsEl.appendChild(allBtn);

  for (const h of state.hosts) {
    const btn = document.createElement('button');
    btn.className = 'pill' + (state.selectedHostId === h.hostId ? ' active' : '');
    const dotColor = h.status === 'error' ? '#ef4444' : hostAccent(h);
    btn.innerHTML = '<span class="dot" style="background:' + dotColor + '"></span>' +
      escapeHtml(h.label) + ' (' + h.totalSessions + (h.forkCount ? ' · ⑂' + h.forkCount : '') + ')';
    btn.onclick = () => { state.selectedHostId = h.hostId; renderAll(); };
    hostPillsEl.appendChild(btn);
  }
}

function applyTransform() {
  viewportEl.setAttribute('transform', 'translate(' + view.x + ',' + view.y + ') scale(' + view.scale + ')');
}

function renderGraph() {
  viewportEl.innerHTML = '';
  const q = state.search.trim().toLowerCase();
  const visibleHosts = state.selectedHostId === 'ALL'
    ? state.hosts
    : state.hosts.filter((h) => h.hostId === state.selectedHostId);

  const NODE_W = 248;
  const NODE_H = 74;
  const H_GAP = 64;
  const V_GAP = 22;
  const LANE_PAD_X = 22;
  const LANE_HEADER_H = 54;
  const LANE_GAP_Y = 28;

  let curLaneY = 0;

  for (const host of visibleHosts) {
    const roots = filterTree(host.roots, q, state.forksOnly);
    const accent = hostAccent(host);
    const placedNodes = [];
    const edges = [];

    let maxDepth = 0;
    let nextLeafY = 0;

    function layoutSubtree(node, depth) {
      if (depth > maxDepth) maxDepth = depth;
      const x = LANE_PAD_X + depth * (NODE_W + H_GAP);
      if (!node.children || node.children.length === 0) {
        const y = LANE_HEADER_H + nextLeafY * (NODE_H + V_GAP);
        nextLeafY += 1;
        const placed = { node, x, y };
        placedNodes.push(placed);
        return placed;
      }
      const childPlacements = node.children.map((c) => layoutSubtree(c, depth + 1));
      const firstY = childPlacements[0].y;
      const lastY = childPlacements[childPlacements.length - 1].y;
      const y = (firstY + lastY) / 2;
      const placed = { node, x, y };
      placedNodes.push(placed);
      for (const cp of childPlacements) {
        edges.push({ from: placed, to: cp });
      }
      return placed;
    }

    for (const r of roots) {
      layoutSubtree(r, 0);
    }

    const contentHeight = Math.max(1, nextLeafY) * (NODE_H + V_GAP) - V_GAP;
    const laneH = roots.length > 0 ? LANE_HEADER_H + contentHeight + 24 : 112;
    const laneW = Math.max(520, LANE_PAD_X * 2 + (maxDepth + 1) * NODE_W + maxDepth * H_GAP);

    const laneG = svgEl('g', { transform: 'translate(0,' + curLaneY + ')' });
    laneG.appendChild(svgEl('rect', { class: 'lane-bg', x: 0, y: 0, width: laneW, height: laneH }));
    laneG.appendChild(svgEl('rect', { x: 0, y: 0, width: 6, height: laneH, rx: 3, fill: accent }));

    const titleText = svgEl('text', { class: 'lane-title', x: 20, y: 26 });
    titleText.textContent = (host.kind === 'ssh' ? '⚡ ' : '💻 ') + host.label;
    laneG.appendChild(titleText);

    const subText = svgEl('text', { class: 'lane-sub', x: 20, y: 42 });
    subText.textContent = host.status === 'error'
      ? ('Error: ' + (host.errorMessage || 'SSH failed'))
      : ((host.sshTarget ? host.sshTarget + ' · ' : '') + host.totalSessions + ' sessions · ' + host.forkCount + ' forks · ' + host.openTerminalCount + ' open');
    laneG.appendChild(subText);

    // "+ New" button inside lane header
    const newBtnG = svgEl('g', { transform: 'translate(' + (laneW - 110) + ', 14)', style: 'cursor:pointer;' });
    newBtnG.appendChild(svgEl('rect', { x: 0, y: 0, width: 92, height: 24, rx: 5, fill: accent, opacity: '0.18', stroke: accent }));
    const newBtnTxt = svgEl('text', { x: 46, y: 16, 'text-anchor': 'middle', fill: accent, style: 'font-size:11px;font-weight:600;' });
    newBtnTxt.textContent = '+ New CLI';
    newBtnG.appendChild(newBtnTxt);
    newBtnG.addEventListener('click', (e) => {
      e.stopPropagation();
      vscode.postMessage({ type: 'newSession', hostId: host.hostId });
    });
    laneG.appendChild(newBtnG);

    if (roots.length === 0) {
      const emptyTxt = svgEl('text', { class: 'lane-sub', x: 22, y: 80 });
      emptyTxt.textContent = host.status === 'loading'
        ? 'Scanning Copilot CLI sessions...'
        : 'No matching sessions on this host.';
      laneG.appendChild(emptyTxt);
    }

    // Draw fork edges first
    for (const edge of edges) {
      const x1 = edge.from.x + NODE_W;
      const y1 = edge.from.y + NODE_H / 2;
      const x2 = edge.to.x;
      const y2 = edge.to.y + NODE_H / 2;
      const midX = (x1 + x2) / 2;
      const isManual = edge.to.node.forkSource === 'manual' || edge.to.node.forkSource === 'tracked';
      const stroke = isManual ? '#a855f7' : '#3b82f6';
      const pathD = 'M ' + x1 + ' ' + y1 + ' C ' + midX + ' ' + y1 + ', ' + midX + ' ' + y2 + ', ' + (x2 - 3) + ' ' + y2;
      laneG.appendChild(svgEl('path', {
        class: 'edge-path',
        d: pathD,
        stroke,
        'marker-end': isManual ? 'url(#arrow-manual)' : 'url(#arrow-inferred)',
      }));

      const edgeTag = edge.to.node.forkPointTurn
        ? ('T' + edge.to.node.forkPointTurn)
        : (edge.to.node.forkSource === 'manual' ? 'linked' : 'fork');
      const lbl = svgEl('text', {
        class: 'edge-label',
        x: midX,
        y: (y1 + y2) / 2 - 5,
        'text-anchor': 'middle',
      });
      lbl.textContent = edgeTag;
      laneG.appendChild(lbl);
    }

    // Draw session cards
    for (const p of placedNodes) {
      const n = p.node;
      const isSel = state.selectedKey === n.key;
      const g = svgEl('g', {
        class: 'node-card' + (isSel ? ' selected' : ''),
        transform: 'translate(' + p.x + ',' + p.y + ')',
      });

      g.appendChild(svgEl('rect', {
        class: 'node-rect',
        x: 0, y: 0, width: NODE_W, height: NODE_H, rx: 8,
        fill: 'var(--card-bg)',
        stroke: isSel ? 'var(--accent)' : (n.hasOpenTerminal ? '#22c55e' : 'var(--border)'),
        'stroke-width': isSel ? 2.5 : (n.hasOpenTerminal ? 1.8 : 1),
      }));

      // Left accent strip
      g.appendChild(svgEl('rect', {
        x: 0, y: 0, width: 4, height: NODE_H, rx: 2,
        fill: n.hasOpenTerminal ? '#22c55e' : (n.parentId ? '#a855f7' : accent),
      }));

      // Title
      const title = svgEl('text', { class: 'node-title', x: 14, y: 22 });
      const rawTitle = (n.pinned ? '★ ' : '') + n.displayName;
      title.textContent = rawTitle.length > 29 ? rawTitle.slice(0, 28) + '…' : rawTitle;
      g.appendChild(title);

      // Subtitle (branch / repo / turns)
      const subParts = [];
      if (n.branch) subParts.push('⎇ ' + n.branch);
      else if (n.repository) subParts.push(n.repository);
      subParts.push(n.turnCount + ' turns');
      if (n.model) subParts.push(n.model.slice(0, 16));
      const sub = svgEl('text', { class: 'node-sub', x: 14, y: 40 });
      const subStr = subParts.join(' · ');
      sub.textContent = subStr.length > 35 ? subStr.slice(0, 34) + '…' : subStr;
      g.appendChild(sub);

      // Bottom status row
      const statusTxt = svgEl('text', { class: 'node-badge-text', x: 14, y: 60, fill: n.hasOpenTerminal ? '#22c55e' : 'var(--muted)' });
      const flags = [];
      if (n.hasOpenTerminal) flags.push('● LIVE TERMINAL');
      else if (n.isRecentlyActive) flags.push('◉ ACTIVE');
      else flags.push(n.id.slice(0, 8));
      if (n.note) flags.push('✎ note');
      if (n.hasPlan) flags.push('📋 plan');
      statusTxt.textContent = flags.join(' · ');
      g.appendChild(statusTxt);

      // Quick Fork pill button directly on card
      const forkPill = svgEl('g', { transform: 'translate(' + (NODE_W - 50) + ', 46)', style: 'cursor:pointer;' });
      forkPill.appendChild(svgEl('rect', { x: 0, y: 0, width: 42, height: 18, rx: 4, fill: 'rgba(168,85,247,0.16)', stroke: '#a855f7', 'stroke-width': 0.8 }));
      const forkTxt = svgEl('text', { x: 21, y: 12.5, 'text-anchor': 'middle', fill: '#a855f7', style: 'font-size:10px;font-weight:600;' });
      forkTxt.textContent = '⑂ Fork';
      forkPill.appendChild(forkTxt);
      forkPill.addEventListener('click', (e) => {
        e.stopPropagation();
        vscode.postMessage({ type: 'fork', hostId: n.hostId, sessionId: n.id });
      });
      g.appendChild(forkPill);

      g.addEventListener('click', (e) => {
        e.stopPropagation();
        selectSession(n.key);
      });
      g.addEventListener('dblclick', (e) => {
        e.stopPropagation();
        vscode.postMessage({ type: 'resume', hostId: n.hostId, sessionId: n.id, split: false });
      });

      laneG.appendChild(g);
    }

    viewportEl.appendChild(laneG);
    curLaneY += laneH + LANE_GAP_Y;
  }

  applyTransform();
}

function selectSession(key) {
  state.selectedKey = key;
  renderGraph();
  renderInspector();
  const found = findNodeByKey(key);
  if (found) {
    vscode.postMessage({ type: 'loadTranscript', hostId: found.node.hostId, sessionId: found.node.id });
  }
}

function renderInspector() {
  if (!state.selectedKey) {
    inspectorEl.classList.add('hidden');
    return;
  }
  const found = findNodeByKey(state.selectedKey);
  if (!found) {
    inspectorEl.classList.add('hidden');
    return;
  }
  inspectorEl.classList.remove('hidden');
  const { host, node } = found;

  let parentHtml = '';
  if (node.parentId) {
    const pFound = findNodeByKey(host.hostId + '::' + node.parentId);
    const pLabel = pFound ? pFound.node.displayName : node.parentId.slice(0, 12);
    parentHtml = '<span class="badge fork" id="jumpParentBtn" style="cursor:pointer;" title="Jump to parent session">⑂ Parent: ' +
      escapeHtml(pLabel) + (node.forkPointTurn ? ' @T' + node.forkPointTurn : '') + '</span>';
  }

  inspHeaderEl.innerHTML =
    '<div class="insp-title-row">' +
      '<div class="insp-title">' + (node.pinned ? '★ ' : '') + escapeHtml(node.displayName) + '</div>' +
      '<button class="btn sec sm" id="closeInspBtn" title="Close">✕</button>' +
    '</div>' +
    '<div class="insp-meta">' +
      '<span class="badge"><span class="dot" style="background:' + hostAccent(host) + ';width:7px;height:7px;border-radius:50%;"></span>' + escapeHtml(host.label) + '</span>' +
      (node.hasOpenTerminal ? '<span class="badge live">● Terminal Open</span>' : '') +
      parentHtml +
      (node.branch ? '<span class="badge">⎇ ' + escapeHtml(node.branch) + '</span>' : '') +
      (node.model ? '<span class="badge">' + escapeHtml(node.model) + '</span>' : '') +
      '<span class="badge">' + node.turnCount + ' turns · ' + node.toolCallCount + ' tools</span>' +
    '</div>' +
    (node.cwd ? '<div class="insp-meta"><code>' + escapeHtml(node.cwd) + '</code></div>' : '') +
    (node.note ? '<div class="insp-note">' + escapeHtml(node.note) + '</div>' : '') +
    '<div class="insp-actions">' +
      '<button class="btn" id="actResume">▶ Resume</button>' +
      '<button class="btn sec" id="actSplit">◫ Split</button>' +
      '<button class="btn sec" id="actFork">⑂ Fork</button>' +
      '<button class="btn sec" id="actFiles">📁 Files & Diff</button>' +
      '<button class="btn sec sm" id="actParent">🔗 Parent</button>' +
      (node.parentId ? '<button class="btn sec sm" id="actUnlink">✂ Unlink</button>' : '') +
      '<button class="btn sec sm" id="actNote">✎ Note</button>' +
      '<button class="btn sec sm" id="actPin">' + (node.pinned ? '★ Unpin' : '☆ Pin') + '</button>' +
      '<button class="btn sec sm" id="actCopy">⎘ Copy Cmd</button>' +
    '</div>';

  document.getElementById('closeInspBtn').onclick = () => {
    state.selectedKey = null;
    renderAll();
  };
  const jumpBtn = document.getElementById('jumpParentBtn');
  if (jumpBtn && node.parentId) {
    jumpBtn.onclick = () => selectSession(host.hostId + '::' + node.parentId);
  }
  document.getElementById('actResume').onclick = () => vscode.postMessage({ type: 'resume', hostId: host.hostId, sessionId: node.id, split: false });
  document.getElementById('actSplit').onclick = () => vscode.postMessage({ type: 'resume', hostId: host.hostId, sessionId: node.id, split: true });
  document.getElementById('actFork').onclick = () => vscode.postMessage({ type: 'fork', hostId: host.hostId, sessionId: node.id });
  document.getElementById('actFiles').onclick = () => vscode.postMessage({ type: 'browseFiles', hostId: host.hostId, sessionId: node.id });
  document.getElementById('actParent').onclick = () => vscode.postMessage({ type: 'setParent', hostId: host.hostId, sessionId: node.id });
  const unlinkBtn = document.getElementById('actUnlink');
  if (unlinkBtn) {
    unlinkBtn.onclick = () => vscode.postMessage({ type: 'unlinkParent', hostId: host.hostId, sessionId: node.id });
  }
  document.getElementById('actNote').onclick = () => vscode.postMessage({ type: 'editNote', hostId: host.hostId, sessionId: node.id });
  document.getElementById('actPin').onclick = () => vscode.postMessage({ type: 'togglePin', hostId: host.hostId, sessionId: node.id });
  document.getElementById('actCopy').onclick = () => vscode.postMessage({ type: 'copyCommand', hostId: host.hostId, sessionId: node.id });

  renderInspectorBody();
}

function renderInspectorBody() {
  const key = state.selectedKey;
  if (!key) return;
  const tr = state.transcripts[key];
  if (!tr || tr.loading) {
    inspBodyEl.innerHTML = '<div class="empty-state">Loading transcript over SSH...</div>';
    return;
  }
  if (tr.error) {
    inspBodyEl.innerHTML = '<div class="msg error"><div class="msg-head">Error</div>' + escapeHtml(tr.error) + '</div>';
    return;
  }
  const data = tr.data;
  if (state.activeTab === 'plan') {
    if (!data.planMd) {
      inspBodyEl.innerHTML = '<div class="empty-state">No plan.md recorded for this session.</div>';
      return;
    }
    inspBodyEl.innerHTML = '<div class="msg">' + escapeHtml(data.planMd) + '</div>';
    return;
  }

  if (!data.entries || data.entries.length === 0) {
    inspBodyEl.innerHTML = '<div class="empty-state">No transcript messages found in events.jsonl.</div>';
    return;
  }

  const parts = [];
  if (data.truncated) {
    parts.push('<div class="badge" style="align-self:center;">Showing latest ' + data.entries.length + ' entries</div>');
  }
  for (const e of data.entries) {
    if (e.kind === 'tool') {
      const okIcon = e.toolSuccess === false ? '✖' : '✓';
      parts.push(
        '<details class="tool">' +
          '<summary><span>' + okIcon + '</span><span>' + escapeHtml(e.toolName || e.content) + '</span></summary>' +
          (e.toolArgs ? '<pre>' + escapeHtml(e.toolArgs) + '</pre>' : '') +
          (e.toolOutput ? '<pre>' + escapeHtml(e.toolOutput) + '</pre>' : '') +
        '</details>'
      );
    } else {
      const ts = e.timestamp ? e.timestamp.slice(11, 19) : '';
      parts.push(
        '<div class="msg ' + escapeHtml(e.kind) + '">' +
          '<div class="msg-head"><span>' + escapeHtml(e.kind) + '</span><span>' + escapeHtml(ts) + '</span></div>' +
          escapeHtml(e.content) +
        '</div>'
      );
    }
  }
  inspBodyEl.innerHTML = parts.join('');
}

function renderAll() {
  renderHostPills();
  renderGraph();
  renderInspector();
}

function svgEl(tag, attrs) {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    el.setAttribute(k, String(v));
  }
  return el;
}

// Pan & Zoom interactions
canvasWrap.addEventListener('mousedown', (e) => {
  if (e.button !== 0) return;
  dragging = true;
  canvasWrap.classList.add('dragging');
  dragStart = { x: e.clientX - view.x, y: e.clientY - view.y };
});
window.addEventListener('mousemove', (e) => {
  if (!dragging) return;
  view.x = e.clientX - dragStart.x;
  view.y = e.clientY - dragStart.y;
  applyTransform();
});
window.addEventListener('mouseup', () => {
  dragging = false;
  canvasWrap.classList.remove('dragging');
});
canvasWrap.addEventListener('wheel', (e) => {
  e.preventDefault();
  const factor = e.deltaY < 0 ? 1.1 : 0.9;
  const nextScale = Math.min(2.2, Math.max(0.35, view.scale * factor));
  const rect = canvasWrap.getBoundingClientRect();
  const mx = e.clientX - rect.left;
  const my = e.clientY - rect.top;
  view.x = mx - (mx - view.x) * (nextScale / view.scale);
  view.y = my - (my - view.y) * (nextScale / view.scale);
  view.scale = nextScale;
  applyTransform();
}, { passive: false });

document.getElementById('zoomInBtn').onclick = () => { view.scale = Math.min(2.2, view.scale * 1.15); applyTransform(); };
document.getElementById('zoomOutBtn').onclick = () => { view.scale = Math.max(0.35, view.scale / 1.15); applyTransform(); };
document.getElementById('zoomResetBtn').onclick = () => { view = { x: 24, y: 24, scale: 1 }; applyTransform(); };
document.getElementById('refreshBtn').onclick = () => vscode.postMessage({ type: 'refresh' });
searchInput.addEventListener('input', () => { state.search = searchInput.value; renderGraph(); });
forksOnlyChk.addEventListener('change', () => { state.forksOnly = forksOnlyChk.checked; renderGraph(); });

for (const tabEl of document.querySelectorAll('.tab')) {
  tabEl.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((t) => t.classList.remove('active'));
    tabEl.classList.add('active');
    state.activeTab = tabEl.dataset.tab;
    renderInspectorBody();
  });
}

window.addEventListener('message', (event) => {
  const msg = event.data;
  if (msg.type === 'state') {
    state.hosts = msg.hosts || [];
    if (msg.selectedKey && !state.selectedKey) {
      state.selectedKey = msg.selectedKey;
    }
    renderAll();
  } else if (msg.type === 'select') {
    state.selectedKey = msg.key;
    renderAll();
  } else if (msg.type === 'transcriptLoading') {
    state.transcripts[msg.key] = { loading: true };
    if (state.selectedKey === msg.key) renderInspectorBody();
  } else if (msg.type === 'transcript') {
    state.transcripts[msg.key] = { loading: false, data: msg.transcript };
    if (state.selectedKey === msg.key) renderInspectorBody();
  } else if (msg.type === 'transcriptError') {
    state.transcripts[msg.key] = { loading: false, error: msg.error };
    if (state.selectedKey === msg.key) renderInspectorBody();
  }
});

vscode.postMessage({ type: 'ready' });
</script>
</body>
</html>`;
  }
}
