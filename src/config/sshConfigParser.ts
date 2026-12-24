import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { SshConfigEntry } from '../types.js';

/**
 * Resolve ~ and relative paths for SSH config Include directives.
 */
function expandHome(p: string, baseDir: string): string {
  const cleaned = p.replace(/^["']|["']$/g, '');
  if (cleaned.startsWith('~/') || cleaned.startsWith('~\\')) {
    return path.join(os.homedir(), cleaned.slice(2));
  }
  if (path.isAbsolute(cleaned)) {
    return cleaned;
  }
  return path.join(baseDir, cleaned);
}

/**
 * Expand simple glob patterns used in SSH config `Include` (e.g. `config.d/*` or `*.conf`).
 */
function expandIncludePattern(pattern: string, baseDir: string): string[] {
  const expanded = expandHome(pattern, baseDir);
  if (!expanded.includes('*') && !expanded.includes('?')) {
    return fs.existsSync(expanded) && fs.statSync(expanded).isFile() ? [expanded] : [];
  }
  const dir = path.dirname(expanded);
  const filePattern = path.basename(expanded);
  if (!fs.existsSync(dir)) {
    return [];
  }
  const regexStr = '^' + filePattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$';
  const regex = new RegExp(regexStr);
  try {
    return fs
      .readdirSync(dir)
      .filter((name) => regex.test(name))
      .map((name) => path.join(dir, name))
      .filter((full) => {
        try {
          return fs.statSync(full).isFile();
        } catch {
          return false;
        }
      })
      .sort();
  } catch {
    return [];
  }
}

/**
 * Parse SSH config text into a list of concrete Host entries (excluding wildcards like `*`, `*.example.com`, `!negated`).
 */
export function parseSshConfigContent(
  content: string,
  baseDir: string = path.join(os.homedir(), '.ssh'),
  visitedFiles: Set<string> = new Set(),
): SshConfigEntry[] {
  const entries = new Map<string, SshConfigEntry>();
  let activeAliases: string[] = [];

  const lines = content.split(/\r?\n/);
  for (const rawLine of lines) {
    // Strip comments (not inside quotes; simple conservative split)
    const line = rawLine.replace(/^\s+/, '').replace(/\s+$/, '');
    if (!line || line.startsWith('#')) {
      continue;
    }

    // Match `Key Value` or `Key=Value`
    const match = line.match(/^([A-Za-z][A-Za-z0-9_-]*)(?:\s*=\s*|\s+)(.+)$/);
    if (!match) {
      continue;
    }
    const key = match[1].toLowerCase();
    // Strip trailing inline comment if separated by whitespace
    const value = match[2].replace(/\s+#.*$/, '').trim();

    if (key === 'include') {
      const patterns = value.split(/\s+/);
      for (const pat of patterns) {
        for (const incFile of expandIncludePattern(pat, baseDir)) {
          const resolved = path.resolve(incFile);
          if (visitedFiles.has(resolved)) {
            continue;
          }
          visitedFiles.add(resolved);
          try {
            const subContent = fs.readFileSync(resolved, 'utf8');
            const subEntries = parseSshConfigContent(subContent, path.dirname(resolved), visitedFiles);
            for (const sub of subEntries) {
              if (!entries.has(sub.alias)) {
                entries.set(sub.alias, sub);
              }
            }
          } catch {
            // Ignore unreadable included files
          }
        }
      }
      continue;
    }

    if (key === 'host') {
      const tokens = value.split(/\s+/).filter(Boolean);
      activeAliases = [];
      for (const token of tokens) {
        // Skip wildcard patterns and negations as concrete selectable hosts
        if (token.includes('*') || token.includes('?') || token.startsWith('!')) {
          continue;
        }
        activeAliases.push(token);
        if (!entries.has(token)) {
          entries.set(token, { alias: token });
        }
      }
      continue;
    }

    if (key === 'match') {
      // Stop applying subsequent directives to previous Host aliases
      activeAliases = [];
      continue;
    }

    if (activeAliases.length === 0) {
      continue;
    }

    for (const alias of activeAliases) {
      const entry = entries.get(alias);
      if (!entry) {
        continue;
      }
      if (key === 'hostname' && !entry.hostName) {
        entry.hostName = value.replace(/^["']|["']$/g, '');
      } else if (key === 'user' && !entry.user) {
        entry.user = value.replace(/^["']|["']$/g, '');
      } else if (key === 'port' && !entry.port) {
        const parsed = parseInt(value, 10);
        if (!Number.isNaN(parsed)) {
          entry.port = parsed;
        }
      } else if (key === 'identityfile' && !entry.identityFile) {
        entry.identityFile = value.replace(/^["']|["']$/g, '');
      } else if (key === 'proxyjump' && !entry.proxyJump) {
        entry.proxyJump = value;
      }
    }
  }

  return Array.from(entries.values());
}

/**
 * Read and parse the user's ~/.ssh/config (or a custom path).
 */
export function loadSshConfigEntries(customPath?: string): SshConfigEntry[] {
  const configPath =
    customPath && customPath.trim()
      ? expandHome(customPath.trim(), os.homedir())
      : path.join(os.homedir(), '.ssh', 'config');

  if (!fs.existsSync(configPath)) {
    return [];
  }

  try {
    const resolved = path.resolve(configPath);
    const content = fs.readFileSync(resolved, 'utf8');
    return parseSshConfigContent(content, path.dirname(resolved), new Set([resolved]));
  } catch {
    return [];
  }
}
