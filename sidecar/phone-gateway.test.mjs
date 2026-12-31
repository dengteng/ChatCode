// Standalone, isolated: no credentials, listeners, prompts or real home directory.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import cp from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { promisify } from 'node:util';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-test-'));
const ip = '192.168.0.10', cidr = `${ip}/24`;
const pin = randomBytes(32).toString('hex');
const digest = createHash('sha256').update(randomBytes(32)).digest('hex');
let started = 0, approve = false, clock = Date.now();
const saved = { spawn: cp.spawn, execFile: cp.execFile, home: os.homedir, net: os.networkInterfaces, now: Date.now };
try {
  os.homedir = () => dir;
  os.networkInterfaces = () => ({en0: [{address: ip, cidr, family: 'IPv4'}]});
  cp.spawn = (cmd, args, options) => {
    assert.equal(cmd, 'python3'); assert.equal(args.at(-1), cidr);
    assert.deepEqual(Object.keys(options.env).sort(), ['HOME', 'PATH']);
    started++;
    const proc = Object.assign(new EventEmitter(), {stdin: new EventEmitter(), stdout: new EventEmitter(), kill() {}});
    queueMicrotask(() => proc.stdout.emit('data', pin));
    return proc;
  };
  cp.execFile = () => { throw Error('unexpected exec'); };
  cp.execFile[promisify.custom] = async (cmd, args) => {
    assert.equal(cmd, '/usr/bin/osascript');
    const code = createHash('sha256').update(`${pin}:${digest}`).digest('hex').slice(0, 10).toUpperCase();
    assert.ok(args[1].includes(code) && !args[1].includes(digest));
    return {stdout: approve ? 'yes\n' : 'no\n'};
  };
  syncBuiltinESMExports();
  Date.now = () => clock;
  Object.assign(process.env, { CHAT_CODE_RELAY_URL: 'wss://example.invalid', CHAT_CODE_HOST_TOKEN: 'test', CHAT_CODE_TOKEN: 'test' });
  const { manageGateway, gatewayRequest, startPhoneGateway } = await import('./phone-gateway.mjs');
  if (process.platform !== 'darwin') assert.equal(manageGateway({}).available, false);
  else {
    startPhoneGateway();
    assert.equal(started, 0);
    assert.equal(await gatewayRequest('discover', ip), null);
    manageGateway({operation:'enable', value:'en0 0.0.0.0/0'});
    assert.equal(started, 0);
    manageGateway({operation:'enable', value:`en0 ${cidr}`});
    await Promise.resolve();
    assert.equal(await gatewayRequest('discover', '127.0.0.1'), null);
    assert.deepEqual(await gatewayRequest('discover', ip), {ip, pin});
    assert.equal(await gatewayRequest(digest, ip, () => true), null);
    approve = true;
    assert.equal(await gatewayRequest(digest, ip, () => true), null); // cooldown
    clock += 11000;
    assert.equal(await gatewayRequest(digest, ip, () => false), null); // disconnected
    assert.deepEqual(manageGateway({}).devices, []);
    clock += 11000;
    const {id} = await gatewayRequest(digest, ip, () => true);
    const file = path.join(dir, '.tt-vpn', 'chatcode', id);
    assert.equal(fs.readFileSync(file, 'utf8'), digest);
    assert.equal(fs.statSync(file).mode & 0o077, 0);
    assert.deepEqual(manageGateway({operation:'revoke', value:id}).devices, []);
    manageGateway({operation:'disable'});
    startPhoneGateway(); assert.equal(started, 1);
    assert.equal(await gatewayRequest('discover', ip), null);
    console.log('gateway: default off, interface, deny, throttle, disconnect, consent, revoke and disable OK');
  }
} finally {
  cp.spawn = saved.spawn; cp.execFile = saved.execFile;
  os.homedir = saved.home; os.networkInterfaces = saved.net; Date.now = saved.now;
  syncBuiltinESMExports();
  fs.rmSync(dir, {recursive: true, force: true});
}
