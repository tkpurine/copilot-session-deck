import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { RawSessionData, SessionTranscript, TranscriptEntry } from '../types.js';
import { posixShellQuote } from './transport.js';

/**
 * Simple key-value parser for Copilot CLI's workspace.yaml without external YAML dependencies.
 */
export function parseSimpleYaml(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) {
      continue;
    }
    const idx = line.indexOf(':');
    if (idx <= 0) {
      continue;
    }
    const key = line.slice(0, idx).trim();
    let val = line.slice(idx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (key && val) {
      out[key] = val;
    }
  }
  return out;
}

function hashPrompt(text: string): string {
  const normalized = text.replace(/\s+/g, ' ').trim().slice(0, 500);
  return crypto.createHash('sha1').update(normalized).digest('hex').slice(0, 12);
}

/**
 * Parse events.jsonl content on local host (works natively on Windows/macOS/Linux without spawning sh/python).
 */
export function parseLocalSessionEntry(
  sessionId: string,
  eventsPath: string,
  workspaceYamlPath: string | null,
  planPath: string | null,
  layout: 'dir' | 'legacy',
): RawSessionData | null {
  let wsMeta: Record<string, string> = {};
  if (workspaceYamlPath && fs.existsSync(workspaceYamlPath)) {
    try {
      wsMeta = parseSimpleYaml(fs.readFileSync(workspaceYamlPath, 'utf8'));
    } catch {
      // ignore
    }
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(eventsPath);
  } catch {
    return null;
  }

  const raw: RawSessionData = {
    id: wsMeta.id || sessionId,
    name: wsMeta.name || wsMeta.title,
    summary: wsMeta.summary,
    cwd: wsMeta.cwd,
    gitRoot: wsMeta.git_root || wsMeta.gitRoot,
    repository: wsMeta.repository,
    branch: wsMeta.branch,
    createdAt: wsMeta.created_at || wsMeta.createdAt || stat.birthtime.toISOString(),
    updatedAt: wsMeta.updated_at || wsMeta.updatedAt || stat.mtime.toISOString(),
    turnCount: 0,
    toolCallCount: 0,
    hasPlan: Boolean(planPath && fs.existsSync(planPath)),
    isRecentlyActive: Date.now() - stat.mtimeMs < 90_000,
    explicitParentId:
      wsMeta.parent_session_id ||
      wsMeta.parentSessionId ||
      wsMeta.forked_from ||
      wsMeta.forkedFrom ||
      wsMeta.source_session_id,
    eventIds: [],
    turnHashes: [],
    layout,
  };

  let content: string;
  try {
    content = fs.readFileSync(eventsPath, 'utf8');
  } catch {
    return raw;
  }

  for (const line of content.split(/\r?\n/)) {
    if (!line.trim()) {
      continue;
    }
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }

    const evType = typeof obj.type === 'string' ? obj.type : '';
    const evId = typeof obj.id === 'string' ? obj.id : '';
    const ts = typeof obj.timestamp === 'string' ? obj.timestamp : undefined;
    const data = (obj.data && typeof obj.data === 'object' ? obj.data : {}) as Record<string, unknown>;

    if (ts) {
      if (!raw.createdAt || ts < raw.createdAt) {
        raw.createdAt = ts;
      }
      if (!raw.updatedAt || ts > raw.updatedAt) {
        raw.updatedAt = ts;
      }
    }

    if (evId && evType !== 'session.start' && evType !== 'session.resume' && raw.eventIds.length < 80) {
      raw.eventIds.push(evId);
    }

    if (evType === 'session.start') {
      if (typeof data.selectedModel === 'string') {
        raw.model = data.selectedModel;
      }
      if (typeof data.copilotVersion === 'string') {
        raw.copilotVersion = data.copilotVersion;
      }
      const ctx = (data.context && typeof data.context === 'object' ? data.context : {}) as Record<string, unknown>;
      if (!raw.cwd && typeof ctx.cwd === 'string') {
        raw.cwd = ctx.cwd;
      }
      if (!raw.branch && typeof ctx.branch === 'string') {
        raw.branch = ctx.branch;
      }
      if (!raw.repository && typeof ctx.repository === 'string') {
        raw.repository = ctx.repository;
      }
      const parentCand =
        data.parentSessionId ?? data.forkedFrom ?? data.sourceSessionId ?? data.parent_session_id ?? ctx.forkedFrom;
      if (!raw.explicitParentId && typeof parentCand === 'string' && parentCand && parentCand !== raw.id) {
        raw.explicitParentId = parentCand;
      }
    } else if (evType === 'session.fork') {
      const parentCand = data.parentSessionId ?? data.sourceSessionId ?? data.forkedFrom;
      if (!raw.explicitParentId && typeof parentCand === 'string' && parentCand && parentCand !== raw.id) {
        raw.explicitParentId = parentCand;
      }
    } else if (evType === 'session.model_change') {
      if (typeof data.newModel === 'string') {
        raw.model = data.newModel;
      } else if (typeof data.model === 'string') {
        raw.model = data.model;
      }
    } else if (evType === 'user.message') {
      raw.turnCount += 1;
      const msg = typeof data.content === 'string' ? data.content : '';
      if (msg) {
        const snippet = msg.replace(/\s+/g, ' ').trim().slice(0, 140);
        if (!raw.firstPrompt) {
          raw.firstPrompt = snippet;
        }
        raw.lastPrompt = snippet;
        if (raw.turnHashes.length < 40) {
          raw.turnHashes.push(hashPrompt(msg));
        }
      }
    } else if (evType === 'tool.execution_start') {
      raw.toolCallCount += 1;
    }
  }

  return raw;
}

/**
 * Scan sessions locally using pure Node.js fs (cross-platform: Windows, macOS, Linux).
 */
export function scanLocalCopilotSessions(copilotHome: string, maxSessions: number): RawSessionData[] {
  const expanded =
    copilotHome.startsWith('~/') || copilotHome.startsWith('~\\')
      ? path.join(os.homedir(), copilotHome.slice(2))
      : copilotHome === '~'
        ? os.homedir()
        : copilotHome;

  const stateDir = path.join(expanded, 'session-state');
  if (!fs.existsSync(stateDir)) {
    return [];
  }

  interface Candidate {
    id: string;
    eventsPath: string;
    workspaceYamlPath: string | null;
    planPath: string | null;
    layout: 'dir' | 'legacy';
    mtimeMs: number;
  }

  const candidates: Candidate[] = [];
  for (const dirent of fs.readdirSync(stateDir, { withFileTypes: true })) {
    if (dirent.isDirectory()) {
      const dirPath = path.join(stateDir, dirent.name);
      const eventsPath = path.join(dirPath, 'events.jsonl');
      if (fs.existsSync(eventsPath)) {
        try {
          const st = fs.statSync(eventsPath);
          candidates.push({
            id: dirent.name,
            eventsPath,
            workspaceYamlPath: path.join(dirPath, 'workspace.yaml'),
            planPath: path.join(dirPath, 'plan.md'),
            layout: 'dir',
            mtimeMs: st.mtimeMs,
          });
        } catch {
          // ignore
        }
      }
    } else if (dirent.isFile() && dirent.name.endsWith('.jsonl')) {
      const eventsPath = path.join(stateDir, dirent.name);
      try {
        const st = fs.statSync(eventsPath);
        candidates.push({
          id: dirent.name.slice(0, -6),
          eventsPath,
          workspaceYamlPath: null,
          planPath: null,
          layout: 'legacy',
          mtimeMs: st.mtimeMs,
        });
      } catch {
        // ignore
      }
    }
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const results: RawSessionData[] = [];
  for (const c of candidates.slice(0, maxSessions)) {
    const parsed = parseLocalSessionEntry(c.id, c.eventsPath, c.workspaceYamlPath, c.planPath, c.layout);
    if (parsed) {
      results.push(parsed);
    }
  }
  return results;
}

/**
 * Parse a transcript locally from events.jsonl + optional plan.md.
 */
export function readLocalSessionTranscript(
  copilotHome: string,
  hostId: string,
  sessionId: string,
  maxEntries = 300,
): SessionTranscript {
  const expanded =
    copilotHome.startsWith('~/') || copilotHome.startsWith('~\\')
      ? path.join(os.homedir(), copilotHome.slice(2))
      : copilotHome;

  const dirEvents = path.join(expanded, 'session-state', sessionId, 'events.jsonl');
  const legacyEvents = path.join(expanded, 'session-state', `${sessionId}.jsonl`);
  const eventsPath = fs.existsSync(dirEvents) ? dirEvents : legacyEvents;
  const planPath = path.join(expanded, 'session-state', sessionId, 'plan.md');

  let planMd: string | undefined;
  if (fs.existsSync(planPath)) {
    try {
      planMd = fs.readFileSync(planPath, 'utf8').slice(0, 60_000);
    } catch {
      // ignore
    }
  }

  if (!fs.existsSync(eventsPath)) {
    return { hostId, sessionId, planMd, entries: [] };
  }

  const lines = fs.readFileSync(eventsPath, 'utf8').split(/\r?\n/);
  return parseTranscriptLines(hostId, sessionId, lines, planMd, maxEntries);
}

export function parseTranscriptLines(
  hostId: string,
  sessionId: string,
  lines: string[],
  planMd: string | undefined,
  maxEntries: number,
): SessionTranscript {
  const entries: TranscriptEntry[] = [];
  const toolIndexByCallId = new Map<string, number>();

  for (const line of lines) {
    if (!line.trim()) {
      continue;
    }
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }

    const evType = typeof obj.type === 'string' ? obj.type : '';
    const evId = typeof obj.id === 'string' ? obj.id : String(entries.length);
    const ts = typeof obj.timestamp === 'string' ? obj.timestamp : undefined;
    const data = (obj.data && typeof obj.data === 'object' ? obj.data : {}) as Record<string, unknown>;

    if (evType === 'user.message') {
      const content = typeof data.content === 'string' ? data.content : '';
      if (content) {
        entries.push({ id: evId, timestamp: ts, kind: 'user', content: content.slice(0, 8000) });
      }
    } else if (evType === 'assistant.message') {
      const content = typeof data.content === 'string' ? data.content : '';
      if (content.trim()) {
        entries.push({
          id: evId,
          timestamp: ts,
          kind: 'assistant',
          content: content.slice(0, 12000),
        });
      }
    } else if (evType === 'tool.execution_start') {
      const toolCallId = typeof data.toolCallId === 'string' ? data.toolCallId : evId;
      const toolName = typeof data.toolName === 'string' ? data.toolName : (typeof data.name === 'string' ? data.name : 'tool');
      let argsStr = '';
      if (data.arguments !== undefined) {
        try {
          argsStr = typeof data.arguments === 'string' ? data.arguments : JSON.stringify(data.arguments, null, 2);
        } catch {
          argsStr = String(data.arguments);
        }
      }
      const idx = entries.length;
      toolIndexByCallId.set(toolCallId, idx);
      entries.push({
        id: evId,
        timestamp: ts,
        kind: 'tool',
        content: toolName,
        toolName,
        toolArgs: argsStr.slice(0, 2000),
      });
    } else if (evType === 'tool.execution_complete') {
      const toolCallId = typeof data.toolCallId === 'string' ? data.toolCallId : '';
      const resultObj = (data.result && typeof data.result === 'object' ? data.result : {}) as Record<string, unknown>;
      const resultContent = typeof resultObj.content === 'string' ? resultObj.content : '';
      const success = typeof data.success === 'boolean' ? data.success : typeof resultObj.success === 'boolean' ? resultObj.success : true;
      const existingIdx = toolIndexByCallId.get(toolCallId);
      if (existingIdx !== undefined && entries[existingIdx]) {
        entries[existingIdx].toolOutput = resultContent.slice(0, 3000);
        entries[existingIdx].toolSuccess = success;
      } else if (resultContent) {
        entries.push({
          id: evId,
          timestamp: ts,
          kind: 'tool',
          content: 'tool result',
          toolOutput: resultContent.slice(0, 3000),
          toolSuccess: success,
        });
      }
    } else if (evType === 'session.error') {
      const msg = typeof data.message === 'string' ? data.message : JSON.stringify(data).slice(0, 1000);
      entries.push({ id: evId, timestamp: ts, kind: 'error', content: msg });
    } else if (evType === 'session.model_change') {
      const model = typeof data.newModel === 'string' ? data.newModel : String(data.model ?? '');
      if (model) {
        entries.push({ id: evId, timestamp: ts, kind: 'info', content: `Model switched to ${model}`, model });
      }
    }
  }

  const truncated = entries.length > maxEntries;
  const sliced = truncated ? entries.slice(entries.length - maxEntries) : entries;
  return { hostId, sessionId, planMd, entries: sliced, truncated };
}

/**
 * Single-shot remote probe script executed over SSH via `sh -s`.
 * Uses `python3` if available, falling back to `node` (which Copilot CLI itself requires!).
 * Strictly read-only; NEVER touches config.json or auth material.
 */
export function buildRemoteScanScript(copilotHome: string, maxSessions: number): string {
  const safeHome = posixShellQuote(copilotHome);
  const limit = Math.max(1, Math.min(500, Math.floor(maxSessions)));

  const pythonScript = `
import os, sys, json, hashlib, time

raw_home = sys.argv[1]
limit = int(sys.argv[2])
copilot_home = os.environ.get("COPILOT_HOME") if raw_home in ("", "~/.copilot") and os.environ.get("COPILOT_HOME") else os.path.expanduser(raw_home)
state_dir = os.path.join(copilot_home, "session-state")

if not os.path.isdir(state_dir):
    print("[]")
    sys.exit(0)

def parse_yaml(path):
    out = {}
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as f:
            for raw in f:
                line = raw.strip()
                if not line or line.startswith("#") or ":" not in line:
                    continue
                k, v = line.split(":", 1)
                k = k.strip()
                v = v.strip()
                if len(v) >= 2 and ((v[0] == '"' and v[-1] == '"') or (v[0] == "'" and v[-1] == "'")):
                    v = v[1:-1]
                if k and v:
                    out[k] = v
    except Exception:
        pass
    return out

def hash_prompt(text):
    norm = " ".join(text.split())[:500]
    return hashlib.sha1(norm.encode("utf-8", errors="replace")).hexdigest()[:12]

cands = []
try:
    for entry in os.scandir(state_dir):
        if entry.is_dir():
            ev = os.path.join(entry.path, "events.jsonl")
            if os.path.isfile(ev):
                try:
                    st = os.stat(ev)
                    cands.append((st.st_mtime, entry.name, ev, os.path.join(entry.path, "workspace.yaml"), os.path.join(entry.path, "plan.md"), "dir"))
                except Exception:
                    pass
        elif entry.is_file() and entry.name.endswith(".jsonl"):
            try:
                st = os.stat(entry.path)
                cands.append((st.st_mtime, entry.name[:-6], entry.path, None, None, "legacy"))
            except Exception:
                pass
except Exception:
    pass

cands.sort(key=lambda x: x[0], reverse=True)
now = time.time()
results = []

for mtime, sid, ev_path, ws_path, plan_path, layout in cands[:limit]:
    ws = parse_yaml(ws_path) if ws_path and os.path.isfile(ws_path) else {}
    mtime_iso = time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime(mtime))
    item = {
        "id": ws.get("id") or sid,
        "name": ws.get("name") or ws.get("title"),
        "summary": ws.get("summary"),
        "cwd": ws.get("cwd"),
        "gitRoot": ws.get("git_root") or ws.get("gitRoot"),
        "repository": ws.get("repository"),
        "branch": ws.get("branch"),
        "createdAt": ws.get("created_at") or ws.get("createdAt") or mtime_iso,
        "updatedAt": ws.get("updated_at") or ws.get("updatedAt") or mtime_iso,
        "turnCount": 0,
        "toolCallCount": 0,
        "hasPlan": bool(plan_path and os.path.isfile(plan_path)),
        "isRecentlyActive": (now - mtime) < 90,
        "explicitParentId": ws.get("parent_session_id") or ws.get("parentSessionId") or ws.get("forked_from") or ws.get("forkedFrom") or ws.get("source_session_id"),
        "eventIds": [],
        "turnHashes": [],
        "layout": layout,
    }
    try:
        with open(ev_path, "r", encoding="utf-8", errors="replace") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    obj = json.loads(line)
                except Exception:
                    continue
                if not isinstance(obj, dict):
                    continue
                ev_type = obj.get("type") or ""
                ev_id = obj.get("id") or ""
                ts = obj.get("timestamp")
                data = obj.get("data") if isinstance(obj.get("data"), dict) else {}

                if isinstance(ts, str) and ts:
                    if not item["createdAt"] or ts < item["createdAt"]:
                        item["createdAt"] = ts
                    if not item["updatedAt"] or ts > item["updatedAt"]:
                        item["updatedAt"] = ts

                if isinstance(ev_id, str) and ev_id and ev_type not in ("session.start", "session.resume") and len(item["eventIds"]) < 80:
                    item["eventIds"].append(ev_id)

                if ev_type == "session.start":
                    if isinstance(data.get("selectedModel"), str):
                        item["model"] = data["selectedModel"]
                    if isinstance(data.get("copilotVersion"), str):
                        item["copilotVersion"] = data["copilotVersion"]
                    ctx = data.get("context") if isinstance(data.get("context"), dict) else {}
                    if not item["cwd"] and isinstance(ctx.get("cwd"), str):
                        item["cwd"] = ctx["cwd"]
                    if not item["branch"] and isinstance(ctx.get("branch"), str):
                        item["branch"] = ctx["branch"]
                    if not item["repository"] and isinstance(ctx.get("repository"), str):
                        item["repository"] = ctx["repository"]
                    pc = data.get("parentSessionId") or data.get("forkedFrom") or data.get("sourceSessionId") or data.get("parent_session_id") or ctx.get("forkedFrom")
                    if not item["explicitParentId"] and isinstance(pc, str) and pc and pc != item["id"]:
                        item["explicitParentId"] = pc
                elif ev_type == "session.fork":
                    pc = data.get("parentSessionId") or data.get("sourceSessionId") or data.get("forkedFrom")
                    if not item["explicitParentId"] and isinstance(pc, str) and pc and pc != item["id"]:
                        item["explicitParentId"] = pc
                elif ev_type == "session.model_change":
                    m = data.get("newModel") or data.get("model")
                    if isinstance(m, str):
                        item["model"] = m
                elif ev_type == "user.message":
                    item["turnCount"] += 1
                    msg = data.get("content")
                    if isinstance(msg, str) and msg:
                        snip = " ".join(msg.split())[:140]
                        if not item.get("firstPrompt"):
                            item["firstPrompt"] = snip
                        item["lastPrompt"] = snip
                        if len(item["turnHashes"]) < 40:
                            item["turnHashes"].append(hash_prompt(msg))
                elif ev_type == "tool.execution_start":
                    item["toolCallCount"] += 1
    except Exception:
        pass
    results.append(item)

print(json.dumps(results, ensure_ascii=False))
`;

  const nodeScript = `
const fs = require('fs'), path = require('path'), os = require('os'), crypto = require('crypto');
const rawHome = process.argv[1], limit = parseInt(process.argv[2], 10) || 80;
const copilotHome = (rawHome === '' || rawHome === '~/.copilot') && process.env.COPILOT_HOME
  ? process.env.COPILOT_HOME
  : rawHome.startsWith('~/') ? path.join(os.homedir(), rawHome.slice(2)) : rawHome;
const stateDir = path.join(copilotHome, 'session-state');
if (!fs.existsSync(stateDir)) { console.log('[]'); process.exit(0); }
function parseYaml(p) {
  const out = {};
  try {
    for (const raw of fs.readFileSync(p, 'utf8').split(/\\r?\\n/)) {
      const l = raw.trim();
      if (!l || l.startsWith('#')) continue;
      const i = l.indexOf(':');
      if (i <= 0) continue;
      const k = l.slice(0, i).trim();
      let v = l.slice(i + 1).trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      if (k && v) out[k] = v;
    }
  } catch {}
  return out;
}
function hashPrompt(t) { return crypto.createHash('sha1').update(t.replace(/\\s+/g, ' ').trim().slice(0, 500)).digest('hex').slice(0, 12); }
const cands = [];
for (const d of fs.readdirSync(stateDir, { withFileTypes: true })) {
  if (d.isDirectory()) {
    const ev = path.join(stateDir, d.name, 'events.jsonl');
    if (fs.existsSync(ev)) { try { cands.push([fs.statSync(ev).mtimeMs, d.name, ev, path.join(stateDir, d.name, 'workspace.yaml'), path.join(stateDir, d.name, 'plan.md'), 'dir']); } catch {} }
  } else if (d.isFile() && d.name.endsWith('.jsonl')) {
    const ev = path.join(stateDir, d.name);
    try { cands.push([fs.statSync(ev).mtimeMs, d.name.slice(0, -6), ev, null, null, 'legacy']); } catch {}
  }
}
cands.sort((a, b) => b[0] - a[0]);
const now = Date.now(), out = [];
for (const [mtime, sid, evPath, wsPath, planPath, layout] of cands.slice(0, limit)) {
  const ws = wsPath && fs.existsSync(wsPath) ? parseYaml(wsPath) : {};
  const mIso = new Date(mtime).toISOString();
  const item = {
    id: ws.id || sid, name: ws.name || ws.title, summary: ws.summary, cwd: ws.cwd,
    gitRoot: ws.git_root || ws.gitRoot, repository: ws.repository, branch: ws.branch,
    createdAt: ws.created_at || ws.createdAt || mIso, updatedAt: ws.updated_at || ws.updatedAt || mIso,
    turnCount: 0, toolCallCount: 0, hasPlan: !!(planPath && fs.existsSync(planPath)),
    isRecentlyActive: (now - mtime) < 90000,
    explicitParentId: ws.parent_session_id || ws.parentSessionId || ws.forked_from || ws.forkedFrom || ws.source_session_id,
    eventIds: [], turnHashes: [], layout
  };
  try {
    for (const line of fs.readFileSync(evPath, 'utf8').split(/\\r?\\n/)) {
      if (!line.trim()) continue;
      let o; try { o = JSON.parse(line); } catch { continue; }
      const t = o.type || '', eid = o.id || '', ts = o.timestamp, data = (o.data && typeof o.data === 'object') ? o.data : {};
      if (typeof ts === 'string' && ts) {
        if (!item.createdAt || ts < item.createdAt) item.createdAt = ts;
        if (!item.updatedAt || ts > item.updatedAt) item.updatedAt = ts;
      }
      if (eid && t !== 'session.start' && t !== 'session.resume' && item.eventIds.length < 80) item.eventIds.push(eid);
      if (t === 'session.start') {
        if (typeof data.selectedModel === 'string') item.model = data.selectedModel;
        if (typeof data.copilotVersion === 'string') item.copilotVersion = data.copilotVersion;
        const ctx = data.context || {};
        if (!item.cwd && typeof ctx.cwd === 'string') item.cwd = ctx.cwd;
        if (!item.branch && typeof ctx.branch === 'string') item.branch = ctx.branch;
        if (!item.repository && typeof ctx.repository === 'string') item.repository = ctx.repository;
        const pc = data.parentSessionId || data.forkedFrom || data.sourceSessionId || data.parent_session_id || ctx.forkedFrom;
        if (!item.explicitParentId && typeof pc === 'string' && pc && pc !== item.id) item.explicitParentId = pc;
      } else if (t === 'session.fork') {
        const pc = data.parentSessionId || data.sourceSessionId || data.forkedFrom;
        if (!item.explicitParentId && typeof pc === 'string' && pc && pc !== item.id) item.explicitParentId = pc;
      } else if (t === 'session.model_change') {
        const m = data.newModel || data.model; if (typeof m === 'string') item.model = m;
      } else if (t === 'user.message') {
        item.turnCount++;
        if (typeof data.content === 'string' && data.content) {
          const s = data.content.replace(/\\s+/g, ' ').trim().slice(0, 140);
          if (!item.firstPrompt) item.firstPrompt = s;
          item.lastPrompt = s;
          if (item.turnHashes.length < 40) item.turnHashes.push(hashPrompt(data.content));
        }
      } else if (t === 'tool.execution_start') { item.toolCallCount++; }
    }
  } catch {}
  out.push(item);
}
console.log(JSON.stringify(out));
`;

  const pyB64 = Buffer.from(pythonScript, 'utf8').toString('base64');
  const nodeB64 = Buffer.from(nodeScript, 'utf8').toString('base64');

  return [
    'if command -v python3 >/dev/null 2>&1; then',
    `  python3 -c "import base64,sys; exec(base64.b64decode('${pyB64}').decode('utf-8'))" ${safeHome} ${limit}`,
    'elif command -v node >/dev/null 2>&1; then',
    `  node -e "eval(Buffer.from('${nodeB64}','base64').toString('utf8'))" ${safeHome} ${limit}`,
    'else',
    '  echo "ERROR: Neither python3 nor node found on remote host" >&2; exit 127',
    'fi',
  ].join('\n');
}

/**
 * Single-shot remote transcript reader (strips opaque blobs, pairs tool start/complete, reads plan.md).
 */
export function buildRemoteTranscriptScript(copilotHome: string, sessionId: string, maxEntries = 300): string {
  const safeHome = posixShellQuote(copilotHome);
  const safeId = posixShellQuote(sessionId);
  const limit = Math.max(10, Math.min(1000, Math.floor(maxEntries)));

  const pythonScript = `
import os, sys, json

raw_home, sid, limit = sys.argv[1], sys.argv[2], int(sys.argv[3])
copilot_home = os.environ.get("COPILOT_HOME") if raw_home in ("", "~/.copilot") and os.environ.get("COPILOT_HOME") else os.path.expanduser(raw_home)
dir_ev = os.path.join(copilot_home, "session-state", sid, "events.jsonl")
leg_ev = os.path.join(copilot_home, "session-state", sid + ".jsonl")
ev_path = dir_ev if os.path.isfile(dir_ev) else leg_ev
plan_path = os.path.join(copilot_home, "session-state", sid, "plan.md")

plan_md = None
if os.path.isfile(plan_path):
    try:
        with open(plan_path, "r", encoding="utf-8", errors="replace") as pf:
            plan_md = pf.read(60000)
    except Exception:
        pass

entries = []
tool_map = {}

if os.path.isfile(ev_path):
    with open(ev_path, "r", encoding="utf-8", errors="replace") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                obj = json.loads(line)
            except Exception:
                continue
            if not isinstance(obj, dict):
                continue
            t = obj.get("type") or ""
            eid = str(obj.get("id") or len(entries))
            ts = obj.get("timestamp")
            data = obj.get("data") if isinstance(obj.get("data"), dict) else {}

            if t == "user.message":
                c = data.get("content")
                if isinstance(c, str) and c:
                    entries.append({"id": eid, "timestamp": ts, "kind": "user", "content": c[:8000]})
            elif t == "assistant.message":
                c = data.get("content")
                if isinstance(c, str) and c.strip():
                    entries.append({"id": eid, "timestamp": ts, "kind": "assistant", "content": c[:12000]})
            elif t == "tool.execution_start":
                cid = str(data.get("toolCallId") or eid)
                tname = str(data.get("toolName") or data.get("name") or "tool")
                args = data.get("arguments")
                try:
                    args_str = args if isinstance(args, str) else json.dumps(args, ensure_ascii=False, indent=2)
                except Exception:
                    args_str = str(args)
                tool_map[cid] = len(entries)
                entries.append({"id": eid, "timestamp": ts, "kind": "tool", "content": tname, "toolName": tname, "toolArgs": args_str[:2000]})
            elif t == "tool.execution_complete":
                cid = str(data.get("toolCallId") or "")
                res = data.get("result") if isinstance(data.get("result"), dict) else {}
                out = res.get("content") if isinstance(res.get("content"), str) else ""
                ok = data.get("success") if isinstance(data.get("success"), bool) else res.get("success", True)
                idx = tool_map.get(cid)
                if idx is not None and idx < len(entries):
                    entries[idx]["toolOutput"] = out[:3000]
                    entries[idx]["toolSuccess"] = bool(ok)
            elif t == "session.error":
                msg = data.get("message") or json.dumps(data, ensure_ascii=False)[:1000]
                entries.append({"id": eid, "timestamp": ts, "kind": "error", "content": str(msg)})
            elif t == "session.model_change":
                m = data.get("newModel") or data.get("model")
                if isinstance(m, str) and m:
                    entries.append({"id": eid, "timestamp": ts, "kind": "info", "content": "Model switched to " + m, "model": m})

truncated = len(entries) > limit
if truncated:
    entries = entries[-limit:]
print(json.dumps({"planMd": plan_md, "entries": entries, "truncated": truncated}, ensure_ascii=False))
`;

  const pyB64 = Buffer.from(pythonScript, 'utf8').toString('base64');
  return [
    'if command -v python3 >/dev/null 2>&1; then',
    `  python3 -c "import base64,sys; exec(base64.b64decode('${pyB64}').decode('utf-8'))" ${safeHome} ${safeId} ${limit}`,
    'else',
    '  echo "{\\"entries\\":[]}"',
    'fi',
  ].join('\n');
}
