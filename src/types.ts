export type HostKind = 'local' | 'ssh';

export interface HostConfig {
  /** Unique identifier (e.g. 'local', or SSH host alias like 'dev-pc-1') */
  id: string;
  /** Human-readable display label */
  label: string;
  kind: HostKind;
  /** Target passed to `ssh` (alias from ~/.ssh/config or user@hostname) */
  sshTarget?: string;
  hostName?: string;
  user?: string;
  port?: number;
  identityFile?: string;
  /** Override for $COPILOT_HOME (default: ~/.copilot) */
  copilotHome?: string;
  /** Override CLI binary/command (default: copilot) */
  cliCommand?: string;
  /** Optional default working directory when creating new sessions */
  defaultCwd?: string;
  /** Terminal/badge accent color id (e.g. 'charts.green', 'charts.purple') */
  color?: string;
}

export interface SshConfigEntry {
  alias: string;
  hostName?: string;
  user?: string;
  port?: number;
  identityFile?: string;
  proxyJump?: string;
}

export interface RawSessionData {
  id: string;
  name?: string;
  summary?: string;
  cwd?: string;
  gitRoot?: string;
  repository?: string;
  branch?: string;
  model?: string;
  copilotVersion?: string;
  createdAt?: string;
  updatedAt?: string;
  turnCount: number;
  toolCallCount: number;
  firstPrompt?: string;
  lastPrompt?: string;
  hasPlan?: boolean;
  isRecentlyActive?: boolean;
  /** Explicit parent session ID if recorded by Copilot CLI */
  explicitParentId?: string;
  /** Non-start event IDs (in order) used to detect shared fork prefix */
  eventIds: string[];
  /** Normalized short hashes of user prompts in order, fallback if event IDs are regenerated on fork */
  turnHashes: string[];
  /** Relative path or format type ('dir' | 'legacy') */
  layout: 'dir' | 'legacy';
}

export type ForkRelationSource = 'manual' | 'tracked' | 'explicit' | 'inferred';

export interface LineageOverride {
  /** Explicit parent session ID, or null to force this session as a root */
  parentId?: string | null;
  customLabel?: string;
  note?: string;
  tags?: string[];
  pinned?: boolean;
  /** Set when forked via this extension before child session ID was matched */
  forkMarker?: string;
  createdAt?: string;
}

export interface PendingForkRecord {
  hostId: string;
  parentSessionId: string;
  markerName: string;
  createdAtMs: number;
}

export interface SessionNode {
  /** Globally unique key: `${hostId}::${id}` */
  key: string;
  hostId: string;
  hostLabel: string;
  id: string;
  displayName: string;
  rawName?: string;
  summary?: string;
  cwd?: string;
  gitRoot?: string;
  repository?: string;
  branch?: string;
  model?: string;
  copilotVersion?: string;
  createdAt?: string;
  updatedAt?: string;
  turnCount: number;
  toolCallCount: number;
  firstPrompt?: string;
  lastPrompt?: string;
  hasPlan: boolean;
  isRecentlyActive: boolean;
  /** True if an integrated VS Code terminal in this window is currently attached to this session */
  hasOpenTerminal: boolean;
  /** Parent session ID on the same host (or null if root) */
  parentId: string | null;
  forkSource?: ForkRelationSource;
  /** Estimated 1-based user turn index where the fork branched off */
  forkPointTurn?: number;
  children: SessionNode[];
  /** User metadata */
  customLabel?: string;
  note?: string;
  tags: string[];
  pinned: boolean;
  layout: 'dir' | 'legacy';
}

export interface HostScanState {
  host: HostConfig;
  status: 'idle' | 'loading' | 'connected' | 'error';
  errorMessage?: string;
  lastScannedAt?: string;
  roots: SessionNode[];
  allSessions: SessionNode[];
  sessionMap: Map<string, SessionNode>;
}

export interface TranscriptEntry {
  id: string;
  timestamp?: string;
  kind: 'user' | 'assistant' | 'tool' | 'system' | 'info' | 'error';
  content: string;
  toolName?: string;
  toolArgs?: string;
  toolOutput?: string;
  toolSuccess?: boolean;
  model?: string;
}

export interface SessionTranscript {
  hostId: string;
  sessionId: string;
  planMd?: string;
  entries: TranscriptEntry[];
  truncated?: boolean;
}

export interface RemoteDirEntry {
  name: string;
  path: string;
  type: 'file' | 'directory' | 'symlink' | 'unknown';
  size: number;
  mtimeMs: number;
}

export interface RemoteGitChange {
  hostId: string;
  repoRoot: string;
  relativePath: string;
  absolutePath: string;
  statusCode: string; // e.g., 'M', 'A', 'D', '??', 'R'
  staged: boolean;
}
