// LAN 只承载已由 relay 授权的 cid。每个接口、每次尝试独立一次性密钥，
// 经 WSS 下发；局域网只见随机票号和按方向、序号认证的密文，不见登录凭据。
import { gatewayRequest } from './phone-gateway.mjs';
import { lanFileSender } from './workfiles.mjs';
import os from 'node:os';
import dgram from 'node:dgram';
import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';
import { WebSocketServer } from 'ws';

const privateIP = ip => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip);
function nonce(direction, n) {
  const b = Buffer.alloc(12);
  b[0] = direction;
  b.writeUInt32BE(n, 8);
  return b;
}

export function createLan(sendRelay, receive, name, workRoot, local) {
  const interfaces = new Map(), tickets = new Map();
  const fingerprint = randomBytes(24).toString('hex');
  const endpoints = () => [...interfaces].flatMap(([ip, server]) => {
    const port = server.address()?.port;
    return port ? [{ ip, port }] : [];
  });
  const publish = () => sendRelay({ t: 'lan_info', fingerprint, endpoints: endpoints() });

  // Only encrypted bind acknowledgements carry resume tickets. One use, memory only,
  // fixed deadline from the original WSS authorization, never extended by resuming.
  const resumes = new Map();
  function issue(until) {
    const routes = endpoints().slice(0, 6).map(ep => {
      const id = randomBytes(16).toString('hex'), key = randomBytes(32);
      if (resumes.size >= 256) resumes.delete(resumes.keys().next().value);
      resumes.set(id, { id, key, until, resume: true });
      return { ...ep, id, key: key.toString('base64') };
    });
    return { name, fingerprint, routes, ttl: until - Date.now() };
  }

  function accept(ws, server) {
    let ticket, expiry, rx = 0, tx = 0;
    const files = lanFileSender(workRoot, send);
    const timer = setTimeout(() => ws.terminate(), 4000);
    ws.on('error', () => ws.terminate());
    ws.on('close', () => {
      files.close();
      clearTimeout(timer);
      clearTimeout(expiry);
      if (ticket?.entry?.direct?.ws === ws) {
        ticket.entry.direct = null;
        if (ticket.entry.independent) local.close(ticket.cid);
      }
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
          const found = tickets.get(id) || resumes.get(id);
          if (!found || (!found.resume && found.server !== server) || found.until < Date.now()) return ws.terminate();
          tickets.delete(id); resumes.delete(id);
          ticket = found;
          return send({ ready: true, independent: !!local, files: workRoot ? 1 : 0 });
        }
        const { entry, cid, key, id } = ticket;
        const bytes = Buffer.from(raw.toString(), 'base64');
        const cipher = createDecipheriv('chacha20-poly1305', key, nonce(0, rx++), { authTagLength: 16 });
        cipher.setAuthTag(bytes.subarray(-16));
        const m = JSON.parse(Buffer.concat([cipher.update(bytes.subarray(0, -16)), cipher.final()]).toString());
        if (rx === 1) {
          if (!m?.bind || entry?.closed || entry?.direct || ticket.until < Date.now()) return ws.terminate();
          if (local && m.independent === true) {
            clearTimeout(timer);
            const until = ticket.resume ? ticket.until : Date.now() + 30 * 60_000;
            ticket.cid = 'direct:' + randomBytes(16).toString('hex');
            ticket.entry = local.open(ticket.cid, cid);
            ticket.entry.direct = { ws, send };
            expiry = setTimeout(() => ws.terminate(), until - Date.now());
            send({ bound: id, lease: issue(until) });
            ticket.entry.start();
            return;
          }
          if (!entry) return ws.terminate();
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
    for (const [id, t] of resumes) if (t.until <= Date.now()) resumes.delete(id);
    for (const [id, t] of tickets) if (t.until < Date.now() || t.entry.closed) tickets.delete(id);
  }
  // Discovery is a hint only. Never announce names, credentials or session data.
  const discovery = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  discovery.on('error', () => {}); // blocked or busy: cached endpoints still work
  let lastReply = 0;
  discovery.on('message', (msg, remote) => {
    if (!privateIP(remote.address) || msg.length !== 16 || msg.toString() !== 'cc-lan-discover1' || Date.now() - lastReply < 150) return;
    lastReply = Date.now();
    for (const { port } of endpoints()) {
      discovery.send(`cc1:${fingerprint}:${port}`, remote.port, remote.address, () => {});
    }
  });
  discovery.bind(39763);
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
      try { discovery.close(); } catch {}
      clearInterval(timer); tickets.clear(); resumes.clear();
      for (const s of interfaces.values()) { for (const c of s.clients) c.terminate(); s.close(); }
      interfaces.clear();
    },
  };
}
