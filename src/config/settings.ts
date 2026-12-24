import * as vscode from 'vscode';
import type { HostConfig, SshConfigEntry } from '../types.js';
import { loadSshConfigEntries } from './sshConfigParser.js';

const HOST_COLORS = [
  'charts.green',
  'charts.purple',
  'charts.orange',
  'charts.yellow',
  'charts.red',
  'charts.blue',
];

export interface CustomHostSetting {
  id: string;
  label?: string;
  sshTarget: string;
  port?: number;
  identityFile?: string;
  copilotHome?: string;
  cliCommand?: string;
  defaultCwd?: string;
  color?: string;
}

export interface DeckSettings {
  includeLocal: boolean;
  enabledSshHosts: string[];
  customHosts: CustomHostSetting[];
  sshBinary: string;
  sshConfigPath: string;
  useControlMaster: boolean;
  cliCommand: string;
  cliExtraArgs: string;
  copilotHome: string;
  maxSessionsPerHost: number;
  autoRefreshSeconds: number;
  forkDelayMs: number;
  sshTimeoutMs: number;
  groupByRepo: boolean;
  useTmux: boolean;
}

export function readSettings(): DeckSettings {
  const cfg = vscode.workspace.getConfiguration('copilotDeck');
  return {
    includeLocal: cfg.get<boolean>('includeLocal', true),
    enabledSshHosts: cfg.get<string[]>('enabledSshHosts', []),
    customHosts: cfg.get<CustomHostSetting[]>('customHosts', []),
    sshBinary: cfg.get<string>('sshBinary', 'ssh'),
    sshConfigPath: cfg.get<string>('sshConfigPath', ''),
    useControlMaster: cfg.get<boolean>('useControlMaster', true),
    cliCommand: cfg.get<string>('cliCommand', 'copilot'),
    cliExtraArgs: cfg.get<string>('cliExtraArgs', ''),
    copilotHome: cfg.get<string>('copilotHome', '~/.copilot'),
    maxSessionsPerHost: cfg.get<number>('maxSessionsPerHost', 80),
    autoRefreshSeconds: cfg.get<number>('autoRefreshSeconds', 30),
    forkDelayMs: cfg.get<number>('forkDelayMs', 2800),
    sshTimeoutMs: cfg.get<number>('sshTimeoutMs', 12000),
    groupByRepo: cfg.get<boolean>('groupByRepo', false),
    useTmux: cfg.get<boolean>('useTmux', false),
  };
}

export function getDiscoveredSshHosts(): SshConfigEntry[] {
  const settings = readSettings();
  return loadSshConfigEntries(settings.sshConfigPath);
}

/**
 * Resolve the active list of HostConfig objects from settings + ~/.ssh/config.
 */
export function resolveActiveHosts(): HostConfig[] {
  const settings = readSettings();
  const sshEntries = loadSshConfigEntries(settings.sshConfigPath);
  const sshByAlias = new Map<string, SshConfigEntry>(sshEntries.map((e) => [e.alias, e]));
  const hosts: HostConfig[] = [];
  const seenIds = new Set<string>();

  if (settings.includeLocal) {
    hosts.push({
      id: 'local',
      label: 'Local',
      kind: 'local',
      copilotHome: settings.copilotHome,
      cliCommand: settings.cliCommand,
      color: 'charts.blue',
    });
    seenIds.add('local');
  }

  let colorIdx = 0;

  for (const custom of settings.customHosts) {
    if (!custom.id || !custom.sshTarget || seenIds.has(custom.id)) {
      continue;
    }
    const matched = sshByAlias.get(custom.sshTarget);
    hosts.push({
      id: custom.id,
      label: custom.label || custom.id,
      kind: 'ssh',
      sshTarget: custom.sshTarget,
      hostName: matched?.hostName,
      user: matched?.user,
      port: custom.port ?? matched?.port,
      identityFile: custom.identityFile ?? matched?.identityFile,
      copilotHome: custom.copilotHome || settings.copilotHome,
      cliCommand: custom.cliCommand || settings.cliCommand,
      defaultCwd: custom.defaultCwd,
      color: custom.color || HOST_COLORS[colorIdx++ % HOST_COLORS.length],
    });
    seenIds.add(custom.id);
  }

  for (const alias of settings.enabledSshHosts) {
    const trimmed = alias.trim();
    if (!trimmed || seenIds.has(trimmed)) {
      continue;
    }
    const matched = sshByAlias.get(trimmed);
    hosts.push({
      id: trimmed,
      label: trimmed,
      kind: 'ssh',
      sshTarget: trimmed,
      hostName: matched?.hostName,
      user: matched?.user,
      port: matched?.port,
      identityFile: matched?.identityFile,
      copilotHome: settings.copilotHome,
      cliCommand: settings.cliCommand,
      color: HOST_COLORS[colorIdx++ % HOST_COLORS.length],
    });
    seenIds.add(trimmed);
  }

  return hosts;
}
