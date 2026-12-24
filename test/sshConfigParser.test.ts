import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { parseSshConfigContent } from '../src/config/sshConfigParser.js';

test('parses multiple SSH hosts, skips wildcards, and resolves Include files', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssh-cfg-test-'));
  try {
    const confDir = path.join(tmpDir, 'config.d');
    fs.mkdirSync(confDir, { recursive: true });
    fs.writeFileSync(
      path.join(confDir, 'work.conf'),
      [
        'Host gpu-box',
        '  HostName 10.0.0.42',
        '  User researcher',
        '  Port 2222',
      ].join('\n'),
      'utf8',
    );

    const mainConfig = [
      'Include config.d/*.conf',
      '',
      'Host *',
      '  ServerAliveInterval 60',
      '',
      'Host dev-pc-1 dev-pc-1-alt',
      '  HostName 192.168.1.10',
      '  User alice # comment',
      '  IdentityFile ~/.ssh/id_ed25519',
      '',
      'Host *.internal !bastion',
      '  User ignored',
      '',
      'Host dev-pc-2',
      '  HostName=192.168.1.11',
      '  User=bob',
    ].join('\n');

    const entries = parseSshConfigContent(mainConfig, tmpDir);
    const byAlias = new Map(entries.map((e) => [e.alias, e]));

    assert.equal(byAlias.size, 4);
    assert.deepEqual(byAlias.get('gpu-box'), {
      alias: 'gpu-box',
      hostName: '10.0.0.42',
      user: 'researcher',
      port: 2222,
    });
    assert.equal(byAlias.get('dev-pc-1')?.hostName, '192.168.1.10');
    assert.equal(byAlias.get('dev-pc-1')?.user, 'alice');
    assert.equal(byAlias.get('dev-pc-1-alt')?.hostName, '192.168.1.10');
    assert.equal(byAlias.get('dev-pc-2')?.hostName, '192.168.1.11');
    assert.equal(byAlias.get('dev-pc-2')?.user, 'bob');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
