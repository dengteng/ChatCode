// Opt-in, per macOS user. No public discovery listener and no relay message handler.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

const root = path.join(os.homedir(), '.tt-vpn', 'chatcode');
const flag = path.join(root, 'interface');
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
function stop() {
  clearInterval(watch);
  child?.kill(); child = pin = undefined;
}
function launch() {
  if (!interfaces().includes(selected)) { error = '原网络地址不可用，请关闭后重新选择'; return; }
  error = '';
  const bundled = path.join(import.meta.dirname, 'gateway.py');
  const script = fs.existsSync(bundled) ? bundled : path.resolve(import.meta.dirname, '../scripts/tt-vpn/gateway.py');
  const proc = child = spawn('python3', ['-I', '-S', '-B', script, 'managed', selected.split(' ')[1]], {
    cwd: '/', env: { ...env, PATH: process.env.PATH.split(':').filter(p => p.startsWith('/')).join(':') },
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const fail = () => {
    if (child !== proc) return;
    stop(); error = '启动失败，请检查钥匙串、Python ≥ 3.11、OpenSSL 和端口占用';
  };
  proc.on('error', fail).on('exit', fail);
  proc.stdin.on('error', fail);
  proc.stdout.once('data', data => {
    if (child !== proc) return;
    const value = data.toString().trim();
    if (!hex.test(value)) return fail();
    pin = value;
  });
  watch = setInterval(() => {
    if (!interfaces().includes(selected)) { stop(); error = '原网络地址已改变，已停止共享'; }
  }, 3000);
}
export function startPhoneGateway() {
  if (!available || child) return;
  try { selected = fs.readFileSync(flag, 'utf8'); launch(); } catch { /* not configured */ }
}
export function manageGateway({ operation, value }) {
  if (!available) return { available: false };
  try {
    if (operation === 'enable' && !selected && interfaces().includes(value)) {
      fs.mkdirSync(root, { recursive: true, mode: 0o700 });
      fs.writeFileSync(flag, value, { mode: 0o600, flag: 'wx' });
      selected = value; launch();
    } else if (operation === 'disable') {
      stop(); fs.rmSync(flag, { force: true }); selected = error = undefined;
    } else if (operation === 'revoke' && typeof value === 'string' && device.test(value)) {
      fs.rmSync(path.join(root, value), { force: true });
    }
    const devices = fs.existsSync(root) ? fs.readdirSync(root).filter(d => device.test(d)) : [];
    return { available: true, selected, interfaces: interfaces(), devices, error, running: !!pin };
  } catch { throw Error('请检查本机网关配置目录权限'); }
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
