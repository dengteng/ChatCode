// LAN 只承载已由 relay 授权的 cid。每个接口、每次尝试独立一次性密钥，
// 经 WSS 下发；局域网只见随机票号和按方向、序号认证的密文，不见登录凭据。
import { gatewayRequest } from './phone-gateway.mjs';
import { lanFileSender } from './workfiles.mjs';
import os from 'node:os';
import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';
import { WebSocketServer } from 'ws';

const privateIP = ip => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip);
function nonce(direction, n) {
  const b = Buffer.alloc(12);
  b[0] = direction;
  b.writeUInt32BE(n, 8);
  return b;
}

export function createLan(sendRelay, receive, name, workRoot) {
  const interfaces = new Map(), tickets = new Map();
  const fingerprint = randomBytes(24).toString('hex');
  const endpoints = () => [...interfaces].flatMap(([ip, server]) => {
    const port = server.address()?.port;
    return port ? [{ ip, port }] : [];
  });
  const publish = () => sendRelay({ t: 'lan_info', fingerprint, endpoints: endpoints() });

  function accept(ws, server) {
    let ticket, rx = 0, tx = 0;
    const files = lanFileSender(workRoot, send);
    const timer = setTimeout(() => ws.terminate(), 4000);
    ws.on('error', () => ws.terminate());
    ws.on('close', () => {
      files.close();
      clearTimeout(timer);
      if (ticket?.entry.direct?.ws === ws) ticket.entry.direct = null;
    });
    function send(data) {
      const cipher = createCipheriv('chacha20-poly1305', ticket.key, nonce(1, tx++), { authTagLength: 16 });
      ws.send(Buffer.concat([cipher.update(Buffer.isBuffer(data) ? data : JSON.stringify(data)), cipher.final(), cipher.getAuthTag()]).toString('base64'));
    }
    ws.on('message', raw => {
      try {
        if (!ticket) {
          const id = raw.toString();
          if (id === 'probe') { ws.send(fingerprint); return ws.close(); }
          const found = tickets.get(id);
          if (!found || found.server !== server || found.until < Date.now()) return ws.terminate();
          tickets.delete(id);
          ticket = found;
          return send({ ready: true, files: workRoot ? 1 : 0 });
        }
        const { entry, cid, key, id } = ticket;
        const bytes = Buffer.from(raw.toString(), 'base64');
        const cipher = createDecipheriv('chacha20-poly1305', key, nonce(0, rx++), { authTagLength: 16 });
        cipher.setAuthTag(bytes.subarray(-16));
        const m = JSON.parse(Buffer.concat([cipher.update(bytes.subarray(0, -16)), cipher.final()]).toString());
        if (rx === 1) {
          if (!m?.bind || entry.closed || entry.direct || ticket.until < Date.now()) return ws.terminate();
          clearTimeout(timer);
          entry.direct = { ws, send };
          // 中转上的最后一帧作为切换边界，手机收到后才消费直连帧。
          sendRelay({ t: 'to_app', cid, data: { type: 'lan_bound', id } });
          entry.start();
        } else if (entry.direct?.ws === ws && !entry.closed) {
          if (m.ping) send({ pong: m.ping });
          else if (m.file) files.pull(m.file).catch(() => ws.terminate());
          else if (m.gateway) {
            const alive = () => !entry.closed && entry.direct?.ws === ws && ws.readyState === 1;
            gatewayRequest(m.gateway, server.address().address, alive).then(result => {
              if (alive()) send({ gateway: result || false, seq: m.seq });
            }).catch(() => ws.terminate());
          } else receive(cid, m.data);
        }
      } catch { ws.terminate(); }
    });
  }

  function refresh() {
    const ips = new Set(Object.entries(os.networkInterfaces()).flatMap(([dev, rows]) =>
      /^(en\d|eth|wl|eno|ens|enp)/.test(dev) ? rows.filter(r => !r.internal && privateIP(r.address)).map(r => r.address) : []));
    for (const [ip, s] of interfaces) if (!ips.has(ip)) {
      interfaces.delete(ip);
      for (const c of s.clients) c.terminate();
      s.close(); publish();
    }
    for (const ip of ips) if (!interfaces.has(ip)) {
      const s = new WebSocketServer({ host: ip, port: 0, path: '/cc-lan', maxPayload: 16 << 20,
        verifyClient: ({ req }) => (!req.headers.origin || req.headers.origin === `http://${ip}:${s.address().port}`) && privateIP(req.socket.remoteAddress) && s.clients.size < 32 });
      interfaces.set(ip, s);
      s.on('connection', ws => accept(ws, s));
      s.on('listening', publish);
      s.on('error', () => { interfaces.delete(ip); s.close(); publish(); });
    }
    for (const [id, t] of tickets) if (t.until < Date.now() || t.entry.closed) tickets.delete(id);
  }
  refresh();
  const timer = setInterval(refresh, 10000);
  return {
    publish,
    offer(cid, entry) {
      if (!entry || entry.direct || Date.now() - (entry.offered || 0) < 1000) return;
      entry.offered = Date.now();
      const routes = endpoints().map(({ ip, port }) => {
        const id = randomBytes(16).toString('hex'), key = randomBytes(32);
        tickets.set(id, { server: interfaces.get(ip), cid, entry, id, key, until: Date.now() + 6000 });
        return { ip, port, id, key: key.toString('base64') };
      });
      sendRelay({ t: 'to_app', cid, data: { type: 'lan_offer', name, routes } });
    },
    stop() {
      clearInterval(timer); tickets.clear();
      for (const s of interfaces.values()) { for (const c of s.clients) c.terminate(); s.close(); }
      interfaces.clear();
    },
  };
}
