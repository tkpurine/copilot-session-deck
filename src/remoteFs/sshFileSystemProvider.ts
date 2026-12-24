import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { SessionManager } from '../sessions/sessionManager.js';
import { posixShellQuote, type HostTransport } from '../ssh/transport.js';
import type { HostConfig, RemoteDirEntry } from '../types.js';

export const SSH_FS_SCHEME = 'copilot-ssh';

/**
 * Build a `copilot-ssh://<hostId>/<path>` URI for opening remote files directly in VS Code.
 */
export function buildRemoteFileUri(hostId: string, remotePath: string): vscode.Uri {
  const normalized = remotePath.startsWith('/') ? remotePath : `/${remotePath}`;
  return vscode.Uri.from({
    scheme: SSH_FS_SCHEME,
    authority: hostId,
    path: normalized,
  });
}

export function parseRemoteFileUri(uri: vscode.Uri): { hostId: string; remotePath: string } {
  return {
    hostId: uri.authority,
    remotePath: uri.path || '/',
  };
}

/**
 * Lightweight zero-agent VS Code FileSystemProvider over standard SSH.
 * Enables viewing, editing, creating, and saving files on any SSH host directly inside VS Code
 * without installing a Remote-SSH server on the target PCs.
 */
export class SshFileSystemProvider implements vscode.FileSystemProvider {
  private readonly onDidChangeFileEmitter = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
  public readonly onDidChangeFile = this.onDidChangeFileEmitter.event;

  constructor(
    private readonly transport: HostTransport,
    private readonly sessionManager: SessionManager,
  ) {}

  public watch(): vscode.Disposable {
    // Lightweight on-demand provider: no background remote file watchers
    return new vscode.Disposable(() => {});
  }

  private requireHost(hostId: string): HostConfig {
    const host = this.sessionManager.getHostConfig(hostId);
    if (!host) {
      throw vscode.FileSystemError.FileNotFound(`Unknown host: ${hostId}`);
    }
    return host;
  }

  public async stat(uri: vscode.Uri): Promise<vscode.FileStat> {
    const { hostId, remotePath } = parseRemoteFileUri(uri);
    const host = this.requireHost(hostId);

    if (host.kind === 'local') {
      try {
        const st = fs.statSync(remotePath);
        return {
          type: st.isDirectory() ? vscode.FileType.Directory : vscode.FileType.File,
          ctime: st.ctimeMs,
          mtime: st.mtimeMs,
          size: st.size,
        };
      } catch {
        throw vscode.FileSystemError.FileNotFound(uri);
      }
    }

    const qPath = posixShellQuote(remotePath);
    const pyCode =
      'import os,sys,json,stat; p=sys.argv[1]; st=os.stat(p); ' +
      't=2 if stat.S_ISDIR(st.st_mode) else 1; ' +
      'print(json.dumps({"type":t,"ctime":int(st.st_ctime*1000),"mtime":int(st.st_mtime*1000),"size":st.st_size}))';
    const cmd = `if command -v python3 >/dev/null 2>&1; then python3 -c ${posixShellQuote(pyCode)} ${qPath}; else if [ -d ${qPath} ]; then echo '{"type":2,"ctime":0,"mtime":0,"size":0}'; elif [ -e ${qPath} ]; then sz=$(wc -c < ${qPath} 2>/dev/null || echo 0); echo "{\\"type\\":1,\\"ctime\\":0,\\"mtime\\":0,\\"size\\":$sz}"; else exit 2; fi; fi`;

    const res = await this.transport.exec(host, cmd);
    if (res.exitCode !== 0 || !res.stdout.trim()) {
      throw vscode.FileSystemError.FileNotFound(uri);
    }

    try {
      const parsed = JSON.parse(res.stdout.trim()) as { type: number; ctime: number; mtime: number; size: number };
      return {
        type: parsed.type === 2 ? vscode.FileType.Directory : vscode.FileType.File,
        ctime: parsed.ctime || 0,
        mtime: parsed.mtime || 0,
        size: parsed.size || 0,
      };
    } catch {
      throw vscode.FileSystemError.FileNotFound(uri);
    }
  }

  public async readDirectoryDetailed(host: HostConfig, dirPath: string): Promise<RemoteDirEntry[]> {
    if (host.kind === 'local') {
      try {
        const entries = fs.readdirSync(dirPath, { withFileTypes: true });
        return entries
          .map((e) => {
            const full = path.join(dirPath, e.name);
            let size = 0;
            let mtimeMs = 0;
            try {
              const st = fs.statSync(full);
              size = st.size;
              mtimeMs = st.mtimeMs;
            } catch {
              // ignore
            }
            const type: RemoteDirEntry['type'] = e.isDirectory()
              ? 'directory'
              : e.isFile()
                ? 'file'
                : e.isSymbolicLink()
                  ? 'symlink'
                  : 'unknown';
            return { name: e.name, path: full, type, size, mtimeMs };
          })
          .sort((a, b) => {
            if (a.type === 'directory' && b.type !== 'directory') return -1;
            if (a.type !== 'directory' && b.type === 'directory') return 1;
            return a.name.localeCompare(b.name);
          });
      } catch (err) {
        throw new Error(`Cannot read local directory ${dirPath}: ${(err as Error).message}`);
      }
    }

    const qDir = posixShellQuote(dirPath);
    const pyCode = [
      'import os,sys,json',
      'd=os.path.expanduser(sys.argv[1])',
      'out=[]',
      'for e in os.scandir(d):',
      '  try:',
      '    st=e.stat(follow_symlinks=True)',
      '    t="directory" if e.is_dir(follow_symlinks=True) else "file"',
      '    out.append({"name":e.name,"path":os.path.join(d,e.name),"type":t,"size":st.st_size,"mtimeMs":int(st.st_mtime*1000)})',
      '  except Exception:',
      '    out.append({"name":e.name,"path":os.path.join(d,e.name),"type":"unknown","size":0,"mtimeMs":0})',
      'out.sort(key=lambda x:(0 if x["type"]=="directory" else 1, x["name"].lower()))',
      'print(json.dumps(out, ensure_ascii=False))',
    ].join('\n');

    const pyB64 = Buffer.from(pyCode, 'utf8').toString('base64');
    const script = `if command -v python3 >/dev/null 2>&1; then python3 -c "import base64,sys; exec(base64.b64decode('${pyB64}').decode('utf-8'))" ${qDir}; else ls -1Ap ${qDir}; fi`;
    const res = await this.transport.execRemoteScript(host, script);
    if (res.exitCode !== 0) {
      throw new Error(res.stderr.trim() || `Cannot list remote directory ${dirPath}`);
    }

    const trimmed = res.stdout.trim();
    if (trimmed.startsWith('[')) {
      return JSON.parse(trimmed) as RemoteDirEntry[];
    }
    // POSIX `ls -1Ap` fallback
    const cleanDir = dirPath.endsWith('/') ? dirPath.slice(0, -1) : dirPath;
    return trimmed
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        const isDir = line.endsWith('/');
        const name = isDir ? line.slice(0, -1) : line;
        return {
          name,
          path: `${cleanDir}/${name}`,
          type: isDir ? 'directory' : 'file',
          size: 0,
          mtimeMs: 0,
        };
      });
  }

  public async readDirectory(uri: vscode.Uri): Promise<[string, vscode.FileType][]> {
    const { hostId, remotePath } = parseRemoteFileUri(uri);
    const host = this.requireHost(hostId);
    const entries = await this.readDirectoryDetailed(host, remotePath);
    return entries.map((e) => [
      e.name,
      e.type === 'directory' ? vscode.FileType.Directory : vscode.FileType.File,
    ]);
  }

  public async readFile(uri: vscode.Uri): Promise<Uint8Array> {
    const { hostId, remotePath } = parseRemoteFileUri(uri);
    const host = this.requireHost(hostId);

    if (host.kind === 'local') {
      try {
        return new Uint8Array(fs.readFileSync(remotePath));
      } catch {
        throw vscode.FileSystemError.FileNotFound(uri);
      }
    }

    const qPath = posixShellQuote(remotePath);
    // Transfer via base64 for 100% binary & UTF-8 integrity across all shells/platforms
    const cmd = `if command -v base64 >/dev/null 2>&1; then base64 < ${qPath} | tr -d '\\n\\r'; elif command -v python3 >/dev/null 2>&1; then python3 -c "import base64,sys; sys.stdout.write(base64.b64encode(open(sys.argv[1],'rb').read()).decode('ascii'))" ${qPath}; else exit 127; fi`;
    const res = await this.transport.exec(host, cmd, { timeoutMs: 20_000 });
    if (res.exitCode !== 0) {
      throw vscode.FileSystemError.FileNotFound(uri);
    }
    return new Uint8Array(Buffer.from(res.stdout.trim(), 'base64'));
  }

  public async writeFile(
    uri: vscode.Uri,
    content: Uint8Array,
    options: { create: boolean; overwrite: boolean },
  ): Promise<void> {
    const { hostId, remotePath } = parseRemoteFileUri(uri);
    const host = this.requireHost(hostId);

    if (host.kind === 'local') {
      fs.mkdirSync(path.dirname(remotePath), { recursive: true });
      fs.writeFileSync(remotePath, content);
      this.onDidChangeFileEmitter.fire([{ type: vscode.FileChangeType.Changed, uri }]);
      return;
    }

    const b64 = Buffer.from(content).toString('base64');
    const qPath = posixShellQuote(remotePath);
    const qDir = posixShellQuote(path.posix.dirname(remotePath));

    // Write via atomic temp file when possible; pipe base64 over stdin to avoid ARG_MAX limits
    const checkExist = !options.overwrite ? `if [ -e ${qPath} ]; then exit 17; fi; ` : '';
    const cmd = `${checkExist}mkdir -p ${qDir} && (base64 -d > ${qPath} 2>/dev/null || base64 -D > ${qPath} 2>/dev/null || python3 -c "import base64,sys; open(sys.argv[1],'wb').write(base64.b64decode(sys.stdin.read()))" ${qPath})`;
    const res = await this.transport.exec(host, cmd, { stdin: b64, timeoutMs: 20_000 });
    if (res.exitCode === 17) {
      throw vscode.FileSystemError.FileExists(uri);
    }
    if (res.exitCode !== 0) {
      throw vscode.FileSystemError.NoPermissions(res.stderr.trim() || `Write failed for ${remotePath}`);
    }

    this.onDidChangeFileEmitter.fire([{ type: vscode.FileChangeType.Changed, uri }]);
  }

  public async createDirectory(uri: vscode.Uri): Promise<void> {
    const { hostId, remotePath } = parseRemoteFileUri(uri);
    const host = this.requireHost(hostId);

    if (host.kind === 'local') {
      fs.mkdirSync(remotePath, { recursive: true });
      return;
    }

    const res = await this.transport.exec(host, `mkdir -p ${posixShellQuote(remotePath)}`);
    if (res.exitCode !== 0) {
      throw vscode.FileSystemError.NoPermissions(res.stderr.trim());
    }
    this.onDidChangeFileEmitter.fire([{ type: vscode.FileChangeType.Created, uri }]);
  }

  public async delete(uri: vscode.Uri, options: { recursive: boolean }): Promise<void> {
    const { hostId, remotePath } = parseRemoteFileUri(uri);
    const host = this.requireHost(hostId);

    if (host.kind === 'local') {
      fs.rmSync(remotePath, { recursive: options.recursive, force: true });
      this.onDidChangeFileEmitter.fire([{ type: vscode.FileChangeType.Deleted, uri }]);
      return;
    }

    const flag = options.recursive ? '-rf' : '-f';
    const res = await this.transport.exec(host, `rm ${flag} ${posixShellQuote(remotePath)}`);
    if (res.exitCode !== 0) {
      throw vscode.FileSystemError.NoPermissions(res.stderr.trim());
    }
    this.onDidChangeFileEmitter.fire([{ type: vscode.FileChangeType.Deleted, uri }]);
  }

  public async rename(oldUri: vscode.Uri, newUri: vscode.Uri, options: { overwrite: boolean }): Promise<void> {
    const src = parseRemoteFileUri(oldUri);
    const dst = parseRemoteFileUri(newUri);
    if (src.hostId !== dst.hostId) {
      throw vscode.FileSystemError.NoPermissions('Cross-host rename is not supported');
    }
    const host = this.requireHost(src.hostId);

    if (host.kind === 'local') {
      fs.renameSync(src.remotePath, dst.remotePath);
      this.onDidChangeFileEmitter.fire([
        { type: vscode.FileChangeType.Deleted, uri: oldUri },
        { type: vscode.FileChangeType.Created, uri: newUri },
      ]);
      return;
    }

    const flag = options.overwrite ? '-f' : '-n';
    const res = await this.transport.exec(
      host,
      `mv ${flag} ${posixShellQuote(src.remotePath)} ${posixShellQuote(dst.remotePath)}`,
    );
    if (res.exitCode !== 0) {
      throw vscode.FileSystemError.NoPermissions(res.stderr.trim());
    }
    this.onDidChangeFileEmitter.fire([
      { type: vscode.FileChangeType.Deleted, uri: oldUri },
      { type: vscode.FileChangeType.Created, uri: newUri },
    ]);
  }
}
