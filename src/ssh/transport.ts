import { spawn } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { HostConfig } from '../types.js';

export interface ExecOptions {
  timeoutMs?: number;
  stdin?: Buffer | string;
  cwd?: string;
}

export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface TransportConfig {
  sshBinary: string;
  useControlMaster: boolean;
  defaultTimeoutMs: number;
}

/**
 * POSIX single-quote escaping safe for bash/sh/zsh on remote Linux/macOS hosts.
 */
export function posixShellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Unified zero-dependency transport executing commands locally or over system `ssh`.
 * Automatically leverages OpenSSH ControlMaster multiplexing on POSIX for fast repeated operations,
 * and seamlessly falls back to standard OpenSSH on Windows.
 */
export class HostTransport {
  private readonly controlDir: string;
  private readonly isWindows = process.platform === 'win32';

  constructor(private readonly getConfig: () => TransportConfig) {
    this.controlDir = path.join(os.tmpdir(), `copilot-deck-ssh-${process.pid}`);
    if (!this.isWindows) {
      try {
        fs.mkdirSync(this.controlDir, { recursive: true, mode: 0o700 });
      } catch {
        // Non-fatal; SSH will simply skip ControlMaster if dir creation fails
      }
    }
  }

  /**
   * Build base SSH args for non-interactive or interactive connections.
   */
  public buildSshArgs(host: HostConfig, interactive: boolean): string[] {
    const cfg = this.getConfig();
    const args: string[] = [];

    if (interactive) {
      args.push('-t');
    } else {
      args.push('-o', 'BatchMode=yes');
      args.push('-o', 'ConnectTimeout=8');
    }

    args.push('-o', 'ServerAliveInterval=30');
    args.push('-o', 'ServerAliveCountMax=3');

    if (host.port) {
      args.push('-p', String(host.port));
    }
    if (host.identityFile) {
      args.push('-i', host.identityFile);
    }

    // POSIX ControlMaster multiplexing makes file reads, git diffs, and refreshes super snappy!
    if (!this.isWindows && cfg.useControlMaster && host.sshTarget) {
      const hash = crypto.createHash('sha1').update(`${host.sshTarget}:${host.port ?? ''}`).digest('hex').slice(0, 12);
      const socketPath = path.join(this.controlDir, `cm-${hash}`);
      args.push(
        '-o', 'ControlMaster=auto',
        '-o', `ControlPath=${socketPath}`,
        '-o', 'ControlPersist=120',
      );
    }

    if (host.sshTarget) {
      args.push(host.sshTarget);
    }

    return args;
  }

  /**
   * Execute a shell command string on a host (local or SSH).
   * For remote SSH hosts, the command is executed via `sh -lc` or directly on the remote login shell.
   */
  public exec(host: HostConfig, command: string, options: ExecOptions = {}): Promise<ExecResult> {
    const cfg = this.getConfig();
    const timeoutMs = options.timeoutMs ?? cfg.defaultTimeoutMs;

    if (host.kind === 'local') {
      return this.runLocal(command, options, timeoutMs);
    }

    const sshBin = cfg.sshBinary || 'ssh';
    const sshArgs = [...this.buildSshArgs(host, false), command];
    return this.spawnCollect(sshBin, sshArgs, options, timeoutMs);
  }

  /**
   * Run a Python3 script (stdin-fed or base64-wrapped) or POSIX shell script cleanly on the target host.
   */
  public execRemoteScript(host: HostConfig, script: string, options: ExecOptions = {}): Promise<ExecResult> {
    if (host.kind === 'local') {
      return this.runLocal(script, options, options.timeoutMs ?? this.getConfig().defaultTimeoutMs);
    }
    // Pipe the script via stdin to `sh -s` on the remote host to avoid command-line length limits & quoting issues!
    const cfg = this.getConfig();
    const timeoutMs = options.timeoutMs ?? cfg.defaultTimeoutMs;
    const sshBin = cfg.sshBinary || 'ssh';
    const sshArgs = [...this.buildSshArgs(host, false), 'sh -s'];
    return this.spawnCollect(sshBin, sshArgs, { ...options, stdin: script }, timeoutMs);
  }

  private runLocal(command: string, options: ExecOptions, timeoutMs: number): Promise<ExecResult> {
    if (this.isWindows) {
      // On Windows local, try sh/bash if available via Git Bash/WSL only when needed; otherwise spawn cmd/powershell or node directly.
      // Note: Local session scanning on Windows is also handled natively in TypeScript without needing bash!
      return this.spawnCollect('cmd.exe', ['/d', '/s', '/c', command], options, timeoutMs);
    }
    return this.spawnCollect('/bin/sh', ['-c', command], options, timeoutMs);
  }

  private spawnCollect(
    binary: string,
    args: string[],
    options: ExecOptions,
    timeoutMs: number,
  ): Promise<ExecResult> {
    return new Promise((resolve, reject) => {
      const child = spawn(binary, args, {
        cwd: options.cwd,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let finished = false;

      const timer = setTimeout(() => {
        if (!finished) {
          finished = true;
          child.kill('SIGTERM');
          reject(new Error(`Command timed out after ${timeoutMs}ms (${binary} ${args.slice(-2).join(' ')})`));
        }
      }, timeoutMs);

      child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
      child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));

      child.on('error', (err) => {
        if (!finished) {
          finished = true;
          clearTimeout(timer);
          reject(err);
        }
      });

      child.on('close', (code) => {
        if (!finished) {
          finished = true;
          clearTimeout(timer);
          resolve({
            stdout: Buffer.concat(stdoutChunks).toString('utf8'),
            stderr: Buffer.concat(stderrChunks).toString('utf8'),
            exitCode: code ?? 1,
          });
        }
      });

      if (options.stdin !== undefined) {
        child.stdin.write(options.stdin);
      }
      child.stdin.end();
    });
  }

  /**
   * Clean up ControlMaster sockets on extension deactivation.
   */
  public dispose(): void {
    if (!this.isWindows) {
      try {
        fs.rmSync(this.controlDir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup errors
      }
    }
  }
}
