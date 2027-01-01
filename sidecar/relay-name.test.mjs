import assert from 'node:assert/strict';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import { WebSocketServer } from 'ws';
import { startRelayBridge } from './relay-bridge.mjs';

const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
await once(server, 'listening');
async function check(expected, hostName) {
  const hello = once(server, 'connection').then(([ws]) => once(ws, 'message'));
  const bridge = startRelayBridge({ port: 1, hostToken: 'test', hostId: 'stable-id', hostName,
    relayUrl: `ws://127.0.0.1:${server.address().port}` });
  try {
    const msg = JSON.parse((await hello)[0]);
    assert.equal(msg.t, 'hello');
    assert.equal(msg.id, 'stable-id');
    assert.equal(msg.name, expected);
  } finally { bridge.stop(); }
}
try {
  delete process.env.CHAT_CODE_HOST_NAME;
  let expected = os.hostname();
  if (process.platform === 'darwin') {
    const local = execFileSync('/usr/sbin/scutil', ['--get', 'LocalHostName'], { encoding: 'utf8' }).trim();
    expected = `${local}.local`;
  }
  await check(expected);
  process.env.CHAT_CODE_HOST_NAME = 'env-host';
  await check('env-host');
  await check('explicit-host', 'explicit-host');
} finally { server.close(); }
