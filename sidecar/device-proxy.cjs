"use strict";
const http = require("node:http");
const net = require("node:net");
const dns = require("node:dns").promises;
const { timingSafeEqual } = require("node:crypto");
const password = require("node:fs")
  .readFileSync(__dirname + "/password", "utf8")
  .trim();
if (!/^[a-f0-9]{48}$/.test(password)) throw Error("Invalid credentials file");
const expected = Buffer.from(Buffer.from("proxy:" + password).toString("base64"));
function authorized(req) {
  const m = /^Basic +([A-Za-z0-9+/=]+)$/i.exec(req.headers["proxy-authorization"] || "");
  return !!m && m[1].length === expected.length && timingSafeEqual(Buffer.from(m[1]), expected);
}
const denied = new net.BlockList();
for (const range of [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.0.2.0/24",
  "192.88.99.0/24",
  "192.168.0.0/16",
  "198.18.0.0/15",
  "198.51.100.0/24",
  "203.0.113.0/24",
  "224.0.0.0/3",
]) {
  const [ip, bits] = range.split("/");
  denied.addSubnet(ip, Number(bits));
}
async function resolve(host) {
  if (!/^[a-z0-9.-]{1,253}$/i.test(host)) throw { status: 403 };
  const rows = await dns.lookup(host, { family: 4, all: true });
  if (!rows.length || rows.some((r) => !net.isIPv4(r.address) || denied.check(r.address))) throw { status: 403 };
  return rows[0].address;
}
const challenge = { "Proxy-Authenticate": 'Basic realm="Personal Proxy"' };
function clean(headers) {
  const result = { ...headers };
  const hop =
    "proxy-authorization,proxy-authenticate,proxy-connection,connection,keep-alive,transfer-encoding,upgrade,te,trailer," +
    (headers.connection || "");
  for (const name of hop.toLowerCase().split(",")) delete result[name.trim()];
  result.connection = "close";
  return result;
}
const server = http.createServer({ headersTimeout: 15000, requestTimeout: 120000 }, async (req, res) => {
  function fail(code) {
    if (res.headersSent) return res.destroy();
    res.writeHead(code, { Connection: "close", ...(code === 407 ? challenge : {}) });
    res.end();
  }
  if (!authorized(req)) return fail(407);
  try {
    const url = new URL(req.url);
    if (url.protocol !== "http:" || url.port || url.username || url.password) return fail(403);
    const address = await resolve(url.hostname);
    if (res.destroyed) return;
    const upstream = http.request(
      {
        hostname: address,
        port: 80,
        agent: false,
        method: req.method,
        path: url.pathname + url.search,
        headers: { ...clean(req.headers), host: url.host },
      },
      (response) => {
        res.writeHead(response.statusCode, clean(response.headers));
        response.on("error", () => res.destroy());
        response.pipe(res);
      },
    );
    upstream.setTimeout(60000, () => upstream.destroy(Error("timeout")));
    upstream.on("error", () => fail(502));
    res.on("close", () => upstream.destroy());
    req.pipe(upstream);
  } catch (e) {
    fail(e.status || (e instanceof TypeError ? 400 : 502));
  }
});
server.on("connect", async (req, socket, head) => {
  let upstream,
    opened = false;
  function fail(code) {
    if (opened || socket.writableEnded) return socket.destroy();
    const auth = code === 407 ? 'Proxy-Authenticate: Basic realm="Personal Proxy"\r\n' : "";
    socket.end(
      "HTTP/1.1 " +
        code +
        " " +
        http.STATUS_CODES[code] +
        "\r\n" +
        auth +
        "Connection: close\r\nContent-Length: 0\r\n\r\n",
    );
  }
  socket.on("error", () => socket.destroy());
  socket.on("close", () => upstream?.destroy());
  socket.setTimeout(600000, () => socket.destroy());
  if (!authorized(req)) return fail(407);
  const match = /^([a-z0-9.-]+):443$/i.exec(req.url);
  if (!match) return fail(403);
  try {
    const address = await resolve(match[1]);
    if (socket.destroyed) return;
    upstream = net.connect(443, address);
    upstream.setTimeout(15000, () => upstream.destroy(Error("timeout")));
    upstream.on("error", () => fail(502));
    upstream.once("connect", () => {
      opened = true;
      upstream.setTimeout(0);
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      socket.pipe(upstream).pipe(socket);
    });
  } catch (e) {
    fail(e.status || 502);
  }
});
server.maxConnections = 128;
server.maxRequestsPerSocket = 1;
server.setTimeout(600000);

// SOCKS5 CONNECT only. Pin the checked IPv4 address before dialing.
async function socks(client) {
  let upstream;
  client.on("error", () => client.destroy());
  client.on("close", () => upstream?.destroy());
  client.setTimeout(15000, () => client.destroy());
  const read = async (size) => {
    if (!size) throw Error("invalid length");
    while (true) {
      const buf = client.read(size);
      if (buf) return buf;
      if (client.destroyed || client.readableEnded) throw Error("closed");
      await new Promise((resolve, reject) => {
        function done() {
          client.off("readable", ready);
          client.off("close", closed);
          client.off("end", closed);
        }
        function ready() {
          done();
          resolve();
        }
        function closed() {
          done();
          reject(Error("closed"));
        }
        client.once("readable", ready).once("close", closed).once("end", closed);
      });
    }
  };
  const reply = (code) => Buffer.from([5, code, 0, 1, 0, 0, 0, 0, 0, 0]);
  try {
    const [version, n] = await read(2);
    if (version !== 5 || !(await read(n)).includes(2)) return client.end(Buffer.from([5, 255]));
    client.write(Buffer.from([5, 2]));
    const [auth, len] = await read(2);
    const user = await read(len);
    const key = await read((await read(1))[0]);
    if (
      auth !== 1 ||
      user.toString() !== "proxy" ||
      key.length !== password.length ||
      !timingSafeEqual(key, Buffer.from(password))
    )
      return client.end(Buffer.from([1, 1]));
    client.write(Buffer.from([1, 0]));
    const [v, cmd, rsv, kind] = await read(4);
    if (v !== 5 || cmd !== 1 || rsv !== 0) return client.end(reply(7));
    if (kind !== 1 && kind !== 3) return client.end(reply(8));
    const host = kind === 1 ? [...(await read(4))].join(".") : (await read((await read(1))[0])).toString();
    const port = (await read(2)).readUInt16BE();
    if (port !== 80 && port !== 443) return client.end(reply(2));
    const ip = await resolve(host);
    if (client.destroyed) return;
    upstream = net.connect(port, ip);
    upstream.on("error", () => client.destroy());
    upstream.on("connect", () => {
      client.setTimeout(600000);
      client.write(reply(0));
      client.pipe(upstream).pipe(client);
    });
  } catch (e) {
    if (!client.destroyed) client.end(reply(e.status === 403 ? 2 : 4));
  }
}
const kind = process.argv[2];
if (!["socks", "http"].includes(kind)) throw Error("unknown proxy");
const service = kind === "socks" ? net.createServer(socks) : server;
service.maxConnections = 128;
service.listen(kind === "socks" ? 10808 : 10809, "127.0.0.1");
