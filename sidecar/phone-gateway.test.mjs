// Standalone, isolated: no credentials, listeners, prompts or real home directory.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import cp from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { promisify } from 'node:util';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-test-'));
let ip = '192.168.0.10', cidr = `${ip}/24`;
const pin = randomBytes(32).toString('hex');
const digest = createHash('sha256').update(randomBytes(32)).digest('hex');
let processMock, network = "home", started = 0, approve = false, clock = Date.now();
const saved = { spawn: cp.spawn, execFile: cp.execFile, home: os.homedir, net: os.networkInterfaces, now: Date.now };
try {
  os.homedir = () => dir;
  os.networkInterfaces = () => ({en0: [{address: ip, cidr, family: 'IPv4'}]});
  cp.spawn = (cmd, args, options) => {
    assert.equal(cmd, 'python3'); assert.equal(args.at(-1), cidr);
    assert.ok(Object.keys(options.env).every(k => ['HOME','PATH','SSH_AUTH_SOCK'].includes(k)));
    started++;
    const proc = processMock = Object.assign(new EventEmitter(), {stdin:new PassThrough(), stdout:new PassThrough()});
    proc.stdin.once('data', data => {
      const args = JSON.parse(data);
      assert.equal(args.at(-1), 'exit.invalid');
      assert.ok(args.includes('StrictHostKeyChecking=yes') && args.includes('ClearAllForwardings=yes'));
    });
    queueMicrotask(() => proc.stdout.write(pin + '\n'));
    return proc;
  };
  cp.execFile = () => { throw Error('unexpected exec'); };
  cp.execFile[promisify.custom] = async (cmd, args) => {
    if (cmd === '/usr/sbin/ipconfig') return {stdout:`NetworkID : ${network}\n`};
    assert.equal(cmd, '/usr/bin/osascript');
    const code = createHash('sha256').update(`${pin}:${digest}`).digest('hex').slice(0, 10).toUpperCase();
    assert.ok(args[1].includes(code) && !args[1].includes(digest));
    return {stdout: approve ? 'yes\n' : 'no\n'};
  };
  syncBuiltinESMExports();
  Date.now = () => clock;
  Object.assign(process.env, { CHAT_CODE_RELAY_URL: 'wss://example.invalid', CHAT_CODE_HOST_TOKEN: 'test', CHAT_CODE_TOKEN: 'test' });
  const { manageGateway, gatewayRequest, startPhoneGateway } = await import('./phone-gateway.mjs');
  if (process.platform !== 'darwin') assert.equal((await manageGateway({})).available, false);
  else {
    await startPhoneGateway(() => [{id:'saved',host:'exit.invalid'}]);
    assert.equal(started, 0);
    assert.equal(await gatewayRequest('discover', ip), null);
    await assert.rejects(manageGateway({operation:'enable', hostId:'saved', value:'en0 0.0.0.0/0'}));
    await assert.rejects(manageGateway({operation:'enable', hostId:'unknown', value:`en0 ${cidr}`}));
    assert.equal(started, 0);
    await manageGateway({operation:'enable', hostId:'saved', auto:true, value:`en0 ${cidr}`});
    await Promise.resolve();
    assert.equal(await gatewayRequest('discover', '127.0.0.1'), null);
    assert.deepEqual(await gatewayRequest('discover', ip), {ip, pin});
    assert.equal(await gatewayRequest(digest, ip, () => true), null);
    approve = true;
    assert.equal(await gatewayRequest(digest, ip, () => true), null); // cooldown
    clock += 11000;
    assert.equal(await gatewayRequest(digest, ip, () => false), null); // disconnected
    assert.deepEqual((await manageGateway({})).devices, []);
    clock += 11000;
    const {id} = await gatewayRequest(digest, ip, () => true);
    const file = path.join(dir, '.tt-vpn', 'chatcode', id);
    assert.equal(fs.readFileSync(file, 'utf8'), digest);
    assert.equal(fs.statSync(file).mode & 0o077, 0);
    assert.deepEqual((await manageGateway({operation:'revoke', value:id})).devices, []);
    processMock.emit('exit', 41);
    assert.match((await manageGateway({})).error, /密钥/);
    await startPhoneGateway(); assert.equal(started, 2);
    processMock.emit('exit', 43);
    assert.match((await manageGateway({})).error, /重试/);
    network = 'away';
    await manageGateway({operation:'reconnect'});
    assert.equal(started, 2);
    const {candidate} = await manageGateway({});
    await manageGateway({operation:'trust', value:candidate.key});
    assert.equal(started, 3);
    network = 'home'; ip = '192.168.0.23'; cidr = `${ip}/24`;
    await manageGateway({operation:'reconnect'});
    assert.equal(started, 4);
    assert.deepEqual(await gatewayRequest('discover', ip), {ip, pin});
    await manageGateway({operation:'disable'});
    await startPhoneGateway(); assert.equal(started, 4);
    assert.equal(await gatewayRequest('discover', ip), null);
    console.log('gateway: default off, interface, deny, throttle, disconnect, consent, revoke and disable OK');
  }
} finally {
  cp.spawn = saved.spawn; cp.execFile = saved.execFile;
  os.homedir = saved.home; os.networkInterfaces = saved.net; Date.now = saved.now;
  syncBuiltinESMExports();
  fs.rmSync(dir, {recursive: true, force: true});
}
