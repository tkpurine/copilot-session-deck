import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildForkTree } from '../src/sessions/forkTreeBuilder.js';
import type { HostConfig, RawSessionData } from '../src/types.js';

const HOST: HostConfig = {
  id: 'pc-1',
  label: 'PC-1',
  kind: 'ssh',
  sshTarget: 'pc-1',
};

function makeRaw(overrides: Partial<RawSessionData> & { id: string }): RawSessionData {
  return {
    turnCount: 1,
    toolCallCount: 0,
    eventIds: [],
    turnHashes: [],
    layout: 'dir',
    ...overrides,
  };
}

test('infers multi-level fork tree A -> B -> C and sibling fork A -> D from shared event prefixes', () => {
  const raw: RawSessionData[] = [
    makeRaw({
      id: 'sess-A',
      name: 'Main Auth Refactor',
      createdAt: '2026-12-20T10:00:00.000Z',
      updatedAt: '2026-12-20T10:30:00.000Z',
      turnCount: 3,
      eventIds: ['e1', 'e2', 'e3', 'e4', 'e5', 'e6'],
      turnHashes: ['h1', 'h2', 'h3'],
    }),
    makeRaw({
      id: 'sess-B',
      name: 'Try JWT Approach',
      createdAt: '2026-12-20T10:15:00.000Z',
      updatedAt: '2026-12-20T10:40:00.000Z',
      turnCount: 4,
      eventIds: ['e1', 'e2', 'e3', 'e4', 'b5', 'b6'],
      turnHashes: ['h1', 'h2', 'hb3', 'hb4'],
    }),
    makeRaw({
      id: 'sess-C',
      name: 'JWT Refresh Edge Cases',
      createdAt: '2026-12-20T10:35:00.000Z',
      updatedAt: '2026-12-20T10:50:00.000Z',
      turnCount: 5,
      eventIds: ['e1', 'e2', 'e3', 'e4', 'b5', 'b6', 'c7'],
      turnHashes: ['h1', 'h2', 'hb3', 'hb4', 'hc5'],
    }),
    makeRaw({
      id: 'sess-D',
      name: 'Try Session Cookie Instead',
      createdAt: '2026-12-20T10:20:00.000Z',
      updatedAt: '2026-12-20T10:25:00.000Z',
      turnCount: 3,
      eventIds: ['e1', 'e2', 'd3', 'd4'],
      turnHashes: ['h1', 'hd2', 'hd3'],
    }),
    makeRaw({
      id: 'sess-unrelated',
      name: 'Fix CSS Button',
      createdAt: '2026-12-20T11:00:00.000Z',
      updatedAt: '2026-12-20T11:05:00.000Z',
      turnCount: 1,
      eventIds: ['u1', 'u2'],
      turnHashes: ['hu1'],
    }),
  ];

  const tree = buildForkTree({
    host: HOST,
    rawSessions: raw,
    overrides: {},
    pendingForks: [],
    openTerminalSessionIds: new Set(['sess-C']),
  });

  assert.equal(tree.roots.length, 2);
  const nodeA = tree.sessionMap.get('sess-A')!;
  const nodeB = tree.sessionMap.get('sess-B')!;
  const nodeC = tree.sessionMap.get('sess-C')!;
  const nodeD = tree.sessionMap.get('sess-D')!;

  assert.equal(nodeA.parentId, null);
  assert.equal(nodeB.parentId, 'sess-A');
  assert.equal(nodeB.forkSource, 'inferred');
  assert.equal(nodeB.forkPointTurn, 2);
  assert.equal(nodeC.parentId, 'sess-B');
  assert.equal(nodeC.forkPointTurn, 4);
  assert.equal(nodeC.hasOpenTerminal, true);
  assert.equal(nodeD.parentId, 'sess-A');
  assert.equal(nodeD.forkPointTurn, 1);

  // Root A should bubble above unrelated because descendant C has an open terminal!
  assert.equal(tree.roots[0].id, 'sess-A');
});

test('respects manual overrides, detaching to root, tracked pending forks, and prevents cycles', () => {
  const raw: RawSessionData[] = [
    makeRaw({
      id: 'parent-1',
      createdAt: '2026-12-20T09:00:00.000Z',
      eventIds: ['a1', 'a2', 'a3'],
      turnHashes: ['t1', 't2'],
    }),
    makeRaw({
      id: 'child-1',
      name: 'try-redis-a1b2',
      createdAt: '2026-12-20T09:10:00.000Z',
      eventIds: ['x1', 'x2'], // even if IDs were regenerated
      turnHashes: ['t1', 't2', 't3'],
    }),
    makeRaw({
      id: 'detached-1',
      createdAt: '2026-12-20T09:20:00.000Z',
      eventIds: ['a1', 'a2', 'a3', 'z4'],
      turnHashes: ['t1', 't2', 'tz3'],
    }),
  ];

  const matched: string[] = [];
  const tree = buildForkTree({
    host: HOST,
    rawSessions: raw,
    overrides: {
      'pc-1::detached-1': { parentId: null, note: 'Intentionally standalone' },
      // Attempt cycle: parent-1 -> child-1 while child-1 is matched to parent-1
      'pc-1::parent-1': { parentId: 'child-1' },
    },
    pendingForks: [
      {
        hostId: 'pc-1',
        parentSessionId: 'parent-1',
        markerName: 'try-redis-a1b2',
        createdAtMs: Date.now(),
      },
    ],
    openTerminalSessionIds: new Set(),
    onMatchedPendingFork: (_p, cid) => matched.push(cid),
  });

  assert.deepEqual(matched, ['child-1']);
  assert.equal(tree.sessionMap.get('detached-1')?.parentId, null);
  assert.equal(tree.sessionMap.get('detached-1')?.note, 'Intentionally standalone');

  // Verify no cycle exists anywhere in the graph
  for (const node of tree.allSessions) {
    const seen = new Set<string>();
    let cur = node.parentId;
    while (cur) {
      assert.equal(seen.has(cur), false, `Cycle detected at ${cur}`);
      seen.add(cur);
      cur = tree.sessionMap.get(cur)?.parentId ?? null;
    }
  }
});
