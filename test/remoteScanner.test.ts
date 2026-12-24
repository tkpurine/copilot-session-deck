import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { buildForkTree } from '../src/sessions/forkTreeBuilder.js';
import {
  buildRemoteScanScript,
  buildRemoteTranscriptScript,
  readLocalSessionTranscript,
  scanLocalCopilotSessions,
} from '../src/ssh/remoteScannerScript.js';
import type { HostConfig, RawSessionData } from '../src/types.js';

function writeMockCopilotHome(baseDir: string): void {
  const stateDir = path.join(baseDir, 'session-state');
  const s1Dir = path.join(stateDir, '11111111-aaaa-bbbb-cccc-000000000001');
  const s2Dir = path.join(stateDir, '22222222-aaaa-bbbb-cccc-000000000002');
  fs.mkdirSync(s1Dir, { recursive: true });
  fs.mkdirSync(s2Dir, { recursive: true });

  fs.writeFileSync(
    path.join(s1Dir, 'workspace.yaml'),
    [
      'id: 11111111-aaaa-bbbb-cccc-000000000001',
      'name: api-migration',
      'cwd: /home/dev/my-service',
      'repository: org/my-service',
      'branch: feat/v2-api',
      'summary: Migrate REST endpoints to v2',
    ].join('\n'),
  );
  fs.writeFileSync(path.join(s1Dir, 'plan.md'), '# Plan\n1. Update routes\n2. Run tests\n');

  const commonEvents = [
    JSON.stringify({
      type: 'session.start',
      id: 'ev-start-1',
      timestamp: '2026-12-22T08:00:00.000Z',
      data: {
        sessionId: '11111111-aaaa-bbbb-cccc-000000000001',
        selectedModel: 'claude-sonnet-4.6',
        copilotVersion: '1.0.126',
        context: { cwd: '/home/dev/my-service' },
      },
    }),
    JSON.stringify({
      type: 'user.message',
      id: 'ev-u1',
      timestamp: '2026-12-22T08:01:00.000Z',
      data: { content: 'Inspect src/routes.ts and design v2 pagination.' },
    }),
    JSON.stringify({
      type: 'assistant.message',
      id: 'ev-a1',
      timestamp: '2026-12-22T08:01:20.000Z',
      data: { content: 'I will inspect routes.ts now.' },
    }),
    JSON.stringify({
      type: 'tool.execution_start',
      id: 'ev-t1',
      timestamp: '2026-12-22T08:01:21.000Z',
      data: { toolCallId: 'call-1', toolName: 'view_file', arguments: { path: 'src/routes.ts' } },
    }),
    JSON.stringify({
      type: 'tool.execution_complete',
      id: 'ev-t1-done',
      timestamp: '2026-12-22T08:01:22.000Z',
      data: { toolCallId: 'call-1', success: true, result: { content: 'export const routes = [];' } },
    }),
  ];

  fs.writeFileSync(
    path.join(s1Dir, 'events.jsonl'),
    [
      ...commonEvents,
      JSON.stringify({
        type: 'user.message',
        id: 'ev-u2-main',
        timestamp: '2026-12-22T08:05:00.000Z',
        data: { content: 'Use cursor-based pagination.' },
      }),
    ].join('\n') + '\n',
  );

  // Forked child shares ev-u1..ev-t1-done then diverges!
  fs.writeFileSync(
    path.join(s2Dir, 'workspace.yaml'),
    [
      'id: 22222222-aaaa-bbbb-cccc-000000000002',
      'name: try-offset-pagination',
      'cwd: /home/dev/my-service',
      'repository: org/my-service',
      'branch: feat/v2-api',
    ].join('\n'),
  );
  fs.writeFileSync(
    path.join(s2Dir, 'events.jsonl'),
    [
      JSON.stringify({
        type: 'session.start',
        id: 'ev-start-2',
        timestamp: '2026-12-22T08:10:00.000Z',
        data: { sessionId: '22222222-aaaa-bbbb-cccc-000000000002', selectedModel: 'claude-sonnet-4.6' },
      }),
      ...commonEvents.slice(1),
      JSON.stringify({
        type: 'user.message',
        id: 'ev-u2-fork',
        timestamp: '2026-12-22T08:11:00.000Z',
        data: { content: 'Try offset-based pagination instead and compare query plans.' },
      }),
    ].join('\n') + '\n',
  );
}

test('local scanner and remote sh/python3 scanner produce matching fork trees and transcripts', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-home-test-'));
  try {
    writeMockCopilotHome(tmpHome);

    // 1. Native local scanner
    const localRaw = scanLocalCopilotSessions(tmpHome, 50);
    assert.equal(localRaw.length, 2);

    // 2. Remote sh script scanner (simulating SSH execution via `sh -s`)
    const script = buildRemoteScanScript(tmpHome, 50);
    const proc = spawnSync('/bin/sh', ['-s'], { input: script, encoding: 'utf8' });
    assert.equal(proc.status, 0, `Remote scan script failed: ${proc.stderr}`);
    const remoteRaw = JSON.parse(proc.stdout.trim()) as RawSessionData[];
    assert.equal(remoteRaw.length, 2);

    const host: HostConfig = { id: 'pc-2', label: 'PC-2', kind: 'ssh', sshTarget: 'pc-2' };
    const tree = buildForkTree({
      host,
      rawSessions: remoteRaw,
      overrides: {},
      pendingForks: [],
      openTerminalSessionIds: new Set(),
    });

    assert.equal(tree.roots.length, 1);
    const root = tree.roots[0];
    assert.equal(root.displayName, 'api-migration');
    assert.equal(root.hasPlan, true);
    assert.equal(root.toolCallCount, 1);
    assert.equal(root.children.length, 1);
    assert.equal(root.children[0].displayName, 'try-offset-pagination');
    assert.equal(root.children[0].forkSource, 'inferred');
    assert.equal(root.children[0].forkPointTurn, 1);

    // 3. Transcript reader (local + remote)
    const localTr = readLocalSessionTranscript(tmpHome, 'local', '11111111-aaaa-bbbb-cccc-000000000001');
    assert.ok(localTr.planMd?.includes('Update routes'));
    const toolEntry = localTr.entries.find((e) => e.kind === 'tool');
    assert.equal(toolEntry?.toolName, 'view_file');
    assert.equal(toolEntry?.toolOutput, 'export const routes = [];');
    assert.equal(toolEntry?.toolSuccess, true);

    const remoteTrScript = buildRemoteTranscriptScript(tmpHome, '11111111-aaaa-bbbb-cccc-000000000001');
    const trProc = spawnSync('/bin/sh', ['-s'], { input: remoteTrScript, encoding: 'utf8' });
    assert.equal(trProc.status, 0, `Remote transcript script failed: ${trProc.stderr}`);
    const parsedTr = JSON.parse(trProc.stdout.trim()) as { planMd?: string; entries: Array<{ kind: string; toolOutput?: string }> };
    assert.ok(parsedTr.planMd?.includes('Update routes'));
    assert.equal(parsedTr.entries.find((e) => e.kind === 'tool')?.toolOutput, 'export const routes = [];');
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
