// Opt-in, per macOS user. No public discovery listener and no relay message handler.
import { sshArgs } from './remote-worker.mjs';
import { createInterface } from 'node:readline';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

const root = path.join(os.homedir(), '.tt-vpn', 'chatcode');
const flag = path.join(root, 'ssh.json');
const hex = /^[a-f0-9]{64}$/;
const device = /^[a-f0-9]{16}$/;
const available = process.platform === 'darwin' && !!process.env.CHAT_CODE_TOKEN &&
  !!process.env.CHAT_CODE_HOST_TOKEN && process.env.CHAT_CODE_RELAY_URL?.startsWith('wss://');
const env = { HOME: os.homedir(), PATH: '/usr/bin:/bin:/usr/sbin:/sbin' };
let child, selected, pin, error, watch, pending = false, next = 0;
function interfaces() {
  return Object.entries(os.networkInterfaces()).flatMap(([name, rows]) => /^en\d+$/.test(name) ?
    rows.filter(r => r.family === 'IPv4' && r.cidr && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(r.address))
      .map(r => `${name} ${r.cidr}`) : []);
}
let loadHosts = () => [], config, retry, attempts = 0, stats;
const digest = text => createHash('sha256').update(text).digest('hex');
function destination(id) {
  const host = loadHosts().find(h => h.id && h.id === id);
  if (!host || host.host?.startsWith('-') || !host.host || host.username?.startsWith('-') || !/^[a-zA-Z0-9._:%-]+$/.test(host.host) || (host.username && !/^[\w.-]+$/.test(host.username))) return;
  return ['-o', 'ClearAllForwardings=yes', '-o', 'ForwardAgent=no', '-o', 'ForwardX11=no',
    '-o', 'ControlPath=none', '-o', 'PermitLocalCommand=no', ...sshArgs(host)];
}
async function network(value) {
  if (!interfaces().includes(value)) return;
  try {
    const { stdout } = await promisify(execFile)('/usr/sbin/ipconfig', ['getsummary', value.split(' ')[0]], {env, timeout: 1500});
    const id = stdout.match(/^\s*NetworkID\s*:\s*(.+)$/m)?.[1] || stdout.match(/^\s*BSSID\s*:\s*(.+)$/m)?.[1];
    // macOS may redact SSID/BSSID without Location permission. Bind to the
    // DHCP profile and interface address too; this is a change detector, not authentication.
    const profile = stdout.split('\n').filter(l => /^\s*(server_identifier|router|domain_name_server|domain_name) \(/.test(l));
    const mac = os.networkInterfaces()[value.split(' ')[0]]?.find(r => r.family === 'IPv4')?.mac;
    const visible = id && !id.includes('redacted') ? id.trim() : '';
    if (!interfaces().includes(value)) return;
    if (visible || (mac && profile.length >= 2)) return {
      legacy: digest(JSON.stringify([value, visible, mac, profile])),
      key: digest(JSON.stringify([value.split(' ')[0], visible, mac, profile])),
    };
  } catch { /* unverified networks are never shared */ }
}
function stop() {
  clearInterval(watch); clearTimeout(retry);
  child?.stdin.end(); child = pin = stats = undefined;
}
let candidate;
function waitNetwork(found) {
  stop(); candidate = found;
  error = found ? '网络已更换，等待确认或返回已信任的网络' : '等待原网卡恢复可识别的私网连接';
  retry = setTimeout(launch, 4000);
}
async function launch() {
  const current = config;
  if (!current || child) return;
  clearTimeout(retry);
  const nic = selected.split(' ')[0];
  const choices = interfaces().filter(v => v.startsWith(nic + ' '));
  const value = choices.includes(selected) ? selected : choices.length === 1 ? choices[0] : undefined;
  const identity = value && await network(value);
  if (config !== current || child) return;
  const args = destination(current.hostId);
  candidate = undefined;
  if (!args || digest(JSON.stringify(args)) !== current.target) {
    error = '网络或 SSH 设备已改变，请关闭并重新选择'; return;
  }
  if (!identity) return waitNetwork();
  const trusted = current.trusted || [];
  if (!trusted.includes(identity.key) && current.network !== identity.legacy)
    return waitNetwork({ value, key:identity.key });
  if (!trusted.includes(identity.key) || selected !== value) {
    const updated = { ...current, selected:value, trusted:[...new Set([...trusted, identity.key])] };
    delete updated.network;
    try { if (current.auto) fs.writeFileSync(flag, JSON.stringify(updated), {mode:0o600}); }
    catch { error = '无法保存可信网络，请检查网关配置文件权限'; return; }
    Object.assign(current, updated);
    delete current.network;
    selected = value;
  }
  error = '';
  const bundled = path.join(import.meta.dirname, 'gateway.py');
  const script = fs.existsSync(bundled) ? bundled : path.resolve(import.meta.dirname, '../scripts/tt-vpn/gateway.py');
  const proc = child = spawn('python3', ['-I', '-S', '-B', script, 'managed', selected.split(' ')[1]], {
    cwd: '/', env: { ...env, PATH: process.env.PATH.split(':').filter(p => p.startsWith('/')).join(':'),
      ...(process.env.SSH_AUTH_SOCK ? { SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK } : {}) },
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  proc.stdin.on('error', () => {});
  proc.stdin.write(JSON.stringify(args) + '\n');
  const fail = code => {
    if (child !== proc) return;
    stop();
    if (code === 43) {
      const delay = Math.min(60, 2 ** Math.min(++attempts, 6));
      error = `SSH 已断开，${delay} 秒后重试`;
      retry = setTimeout(launch, delay * 1000);
    } else error = code === 41 ? 'SSH 身份或主机密钥验证失败，已停止。请先核实远程设备。' :
      '启动失败，请检查本机 Python ≥ 3.11、OpenSSL、端口及远端 Python ≥ 3.9';
  };
  proc.on('error', fail).on('exit', fail);
  createInterface({input:proc.stdout}).on('line', line => {
    if (child !== proc) return;
    if (!pin) {
      if (!hex.test(line)) return fail();
      pin = line; attempts = 0;
    } else {
      try { stats = JSON.parse(line); } catch { fail(); }
    }
  });
  watch = setInterval(async () => {
    const id = await network(selected);
    if (child !== proc) return;
    const fresh = destination(current.hostId);
    if (!fresh || digest(JSON.stringify(fresh)) !== current.target) {
      stop(); error = 'SSH 设备已改变，已停止共享';
    } else if (id?.key !== identity.key) {
      stop(); await launch();
    }
  }, 3000);
}
export async function startPhoneGateway(hosts = loadHosts) {
  loadHosts = hosts;
  if (!available || child) return;
  try {
    const saved = JSON.parse(fs.readFileSync(flag, 'utf8'));
    if (!saved?.auto) return;
    config = saved; selected = saved.selected;
    await launch();
  } catch { /* not configured */ }
}
export async function manageGateway({ operation, value, hostId, auto }) {
  if (!available) return { available: false };
  if (operation === 'enable' && !selected) {
    const args = destination(hostId);
    const identity = await network(value);
    if (!args) throw Error('请先选择已保存的 SSH 设备');
    if (!identity) throw Error('无法确认网络身份，请选择可信的 DHCP 局域网');
    if (selected) throw Error('网关已开启');
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    const settings = { selected:value, hostId, auto:!!auto, trusted:[identity.key], target:digest(JSON.stringify(args)) };
    fs.rmSync(path.join(root, 'interface'), {force:true}); // disable legacy auto-start, keep pairings
    if (auto) fs.writeFileSync(flag, JSON.stringify(settings), { mode: 0o600, flag: 'wx' });
    config = settings; selected = value; attempts = 0; await launch();
  } else if (operation === 'trust' && candidate && value === candidate.key) {
    const approved = candidate;
    const identity = await network(approved.value);
    if (candidate?.key !== approved.key || identity?.key !== value) throw Error('网络已变化，请刷新后重新确认');
    const updated = {...config, selected:approved.value, trusted:[...(config.trusted || []), value]};
    if (config.auto) fs.writeFileSync(flag, JSON.stringify(updated), {mode:0o600});
    stop(); candidate = undefined; config = updated; selected = approved.value; await launch();
  } else if (operation === 'disable') {
    candidate = undefined;
    stop(); fs.rmSync(flag, { force: true }); config = selected = error = undefined;
  } else if (operation === 'reconnect' && selected) {
    stop(); attempts = 0; await launch();
  } else if (operation === 'revoke' && typeof value === 'string' && device.test(value)) {
    fs.rmSync(path.join(root, value), { force: true });
  }
  const devices = fs.existsSync(root) ? fs.readdirSync(root).filter(d => device.test(d)) : [];
  return { available:true, candidate, selected, hostId:config?.hostId, auto:config?.auto, stats, interfaces:interfaces(), devices, error, running:!!pin };
}

// Only called after encrypted LAN bind. Phone retains the secret; we receive only its hash.
export async function gatewayRequest(request, ip, alive) {
  if (!pin || selected.split(' ')[1].split('/')[0] !== ip) return null;
  const info = { ip, pin };
  if (request === 'discover') return info;
  if (pending || Date.now() < next || typeof request !== 'string' || !hex.test(request)) return null;
  const instance = child;
  const code = createHash('sha256').update(`${pin}:${request}`).digest('hex').slice(0, 10).toUpperCase();
  pending = true; next = Date.now() + 10000;
  try {
    const prompt = `set decision to display dialog "手机请求使用本机网络网关。只在本人手机显示相同校验码 ${code} 时允许。" buttons {"拒绝", "允许"} default button 1 cancel button 1 giving up after 45
if gave up of decision then return "no"
if button returned of decision is "允许" then return "yes"`;
    const { stdout } = await promisify(execFile)('/usr/bin/osascript', ['-e', prompt], { env, timeout: 48000 });
    if (stdout.trim() !== 'yes' || child !== instance || !alive()) return null;
    const id = randomBytes(8).toString('hex');
    fs.writeFileSync(path.join(root, id), request, { mode: 0o600, flag: 'wx' });
    return { ...info, id };
  } catch { return null; }
  finally { pending = false; }
}
