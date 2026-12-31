"""TT Center private TLS gateway. Python 3.11+, OpenSSL. Never bind a wildcard."""
import argparse
import base64
import json
import asyncio as aio
import getpass
import hashlib
import hmac
import ipaddress
import os
from pathlib import Path
import re
import secrets
import ssl
import subprocess
import sys

ROOT = Path.home() / '.tt-vpn'
PORT = 18443


def fingerprint(root):
    der = ssl.PEM_cert_to_DER_cert((root / 'cert.pem').read_text())
    return hashlib.sha256(der).hexdigest()


def ensure_cert(root):
    key, cert = root / 'key.pem', root / 'cert.pem'
    if not key.exists() and not cert.exists():
        subprocess.run(['/usr/bin/openssl' if sys.platform == 'darwin' else 'openssl', 'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
                        '-pkeyopt', 'ec_param_enc:named_curve', '-sha256', '-nodes', '-days', '365', '-subj', '/CN=TT VPN', '-keyout', key, '-out', cert], check=True)


def pair(root, address):
    ensure_cert(root)
    token = secrets.token_hex(32)
    device = secrets.token_hex(8)
    (root / device).write_text(hashlib.sha256(token.encode()).hexdigest())
    return device, f'{address}:{PORT}:{fingerprint(root)}:{token}'


# Isolated mode (-I) excludes the bundled script directory from sys.path.
sys.path.insert(0, str(Path(__file__).resolve().parent))
from ssh_mux import HELLO, Mux, valid_target


async def upstream(password, host, port, socks_port=1080):
    reader, writer = await aio.open_connection('127.0.0.1', socks_port)
    try:
        writer.write(b'\x05\x01\x02')
        if await reader.readexactly(2) != b'\x05\x02':
            raise ValueError('expected authenticated SOCKS5')
        writer.write(b'\x01\x05proxy' + bytes([len(password)]) + password)
        if await reader.readexactly(2) != b'\x01\x00':
            raise ValueError('SOCKS5 authentication failed')
        if host:
            writer.write(b'\x05\x01\x00\x03' + bytes([len(host)]) + host.encode() + port.to_bytes(2, 'big'))
            reply = await reader.readexactly(4)
            if reply[:3] != b'\x05\x00\x00':
                raise ValueError('CONNECT rejected')
            n = {1: 4, 4: 16}.get(reply[3])
            if reply[3] == 3:
                n = (await reader.readexactly(1))[0]
            if not n:
                raise ValueError('bad address')
            await reader.readexactly(n + 2)
        return reader, writer
    except BaseException:
        writer.close()
        raise


async def pump(reader, writer):
    while data := await aio.wait_for(reader.read(65536), 300):
        writer.write(data)
        await writer.drain()


class Gateway:
    def __init__(self, root, password=None, socks_port=1080, *, mux=None):
        self.mux = mux
        self.root, self.password, self.socks_port = root, password, socks_port
        self.active = {}
        self.network = None

    def revoke(self, device):
        for task, owner in list(self.active.items()):
            if owner == device:
                task.cancel()

    async def handle(self, reader, writer):
        task = aio.current_task()
        if self.network and ipaddress.ip_address(writer.get_extra_info('peername')[0]) not in self.network:
            writer.close()
            return
        if len(self.active) >= 96:
            writer.close()
            return
        self.active[task] = None
        channel = remote = None
        pumps = []
        try:
            async with aio.timeout(8):
                line = await reader.readuntil(b'\n')
                if len(line) > 380:
                    return
                token, host, port = line[:-1].decode('ascii').split(' ')
                digest = hashlib.sha256(token.encode()).hexdigest()
                device = next((p.name for p in self.root.iterdir() if re.fullmatch('[0-9a-f]{16}', p.name)
                               and hmac.compare_digest(p.read_text(), digest)), None)
                if not device:
                    return
                self.active[task] = device
                port = int(port)
                probe = (host, port) == ('-', 0)
                if not probe and not valid_target(host, port):
                    return
            async with aio.timeout(20):
                if self.mux is not None:
                    if self.mux.closed:
                        return
                    if not probe:
                        channel = await self.mux.connect(host, port)
                else:  # standalone CLI only
                    incoming, remote = await upstream(self.password, '' if probe else host, port, self.socks_port)
                writer.write(b'OK\n')
                await writer.drain()
            if channel:
                await channel.bridge(reader, writer)
            elif not probe:
                pumps = [aio.create_task(pump(reader, remote)), aio.create_task(pump(incoming, writer))]
                await aio.wait(pumps, return_when=aio.FIRST_COMPLETED)
        except (OSError, ValueError, EOFError, aio.LimitOverrunError):
            pass
        finally:
            self.active.pop(task, None)
            for p in pumps:
                p.cancel()
            writer.close()
            if channel:
                channel.close()
            if remote:
                remote.close()
            await aio.gather(*pumps, return_exceptions=True)

    async def listen(self, address, port=PORT):
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.minimum_version = ssl.TLSVersion.TLSv1_2
        ctx.load_cert_chain(self.root / 'cert.pem', self.root / 'key.pem')
        return await aio.start_server(self.handle, address, port, ssl=ctx, ssl_handshake_timeout=6, limit=4096)

    async def run(self, address):
        async with await self.listen(address) as server:
            print(f'TT VPN {address}:{PORT} → 127.0.0.1:1080', flush=True)
            while True:
                await aio.sleep(1)
                for device in set(self.active.values()):
                    if device and not (self.root / device).exists():
                        self.revoke(device)


async def managed(address):
    # SSH arguments come from the parent, never from a phone.
    interface = ipaddress.IPv4Interface(address)
    if not any(interface.network.subnet_of(ipaddress.ip_network(block)) for block in
               ('192.168.0.0/16', '172.16.0.0/12', '10.0.0.0/8')):
        return
    if sys.version_info < (3, 11):
        return
    root = ROOT / 'chatcode'
    root.mkdir(mode=0o700, exist_ok=True)
    ensure_cert(root)
    pipe = aio.StreamReader()
    await aio.get_running_loop().connect_read_pipe(lambda: aio.StreamReaderProtocol(pipe), sys.stdin.buffer)
    args = json.loads(await pipe.readline())
    # Only bundled source enters the remote command. Never interpolate a phone request.
    source = base64.b64encode(Path(__file__).with_name('ssh_mux.py').read_bytes()).decode('ascii')
    command = f"exec python3 -I -S -B -c 'import base64;exec(base64.b64decode(\"{source}\"))'"
    proc = await aio.create_subprocess_exec('/usr/bin/ssh', *args, command, stdin=aio.subprocess.PIPE,
                                            stdout=aio.subprocess.PIPE, stderr=aio.subprocess.PIPE)
    errors = bytearray()

    async def stderr():
        while data := await proc.stderr.read(4096):
            errors.extend(data[:max(0, 16384-len(errors))])

    gateway = None

    async def serve():
        nonlocal gateway
        line = await aio.wait_for(proc.stdout.readline(), 25)
        if line != HELLO:
            return
        mux = Mux(proc.stdout, proc.stdin)
        gateway = Gateway(root, mux=mux)
        gateway.network = interface.network
        async with await gateway.listen(str(interface.ip)):
            print(fingerprint(root), flush=True)
            await mux.run()

    async def monitor():
        while True:
            await aio.sleep(1)
            if gateway:
                gateway.mux.heartbeat()
                print(json.dumps(dict(up=gateway.mux.up, down=gateway.mux.down, latency=gateway.mux.latency,
                                      online=list(set(gateway.active.values()) - {None}))), flush=True)
                for owner in set(gateway.active.values()):
                    if owner and not (root / owner).exists():
                        gateway.revoke(owner)

    log = aio.create_task(stderr())
    tasks = [aio.create_task(f) for f in (serve(), monitor(), pipe.read(1))]
    try:
        await aio.wait(tasks, return_when=aio.FIRST_COMPLETED)
    finally:
        for task in tasks:
            task.cancel()
        results = await aio.gather(*tasks, return_exceptions=True)
        proc.stdin.close()
        if proc.returncode is None:
            try:
                proc.terminate()
            except ProcessLookupError:
                pass
        try:
            await aio.wait_for(proc.wait(), 3)
        except TimeoutError:
            proc.kill()
            await proc.wait()
        await log
    if any(t in errors.lower() for t in (b'host key', b'identification has changed', b'permission denied', b'bad permissions')):
        sys.exit(41)
    if b'python3' in errors or (isinstance(results[0], OSError) and not isinstance(results[0], (ConnectionError, TimeoutError))):
        sys.exit(42)
    sys.exit(43)


def main():
    os.umask(0o077)
    if len(sys.argv) == 3 and sys.argv[1] == 'managed':
        ROOT.mkdir(mode=0o700, exist_ok=True)
        aio.run(managed(sys.argv[2]))
        return
    parser = argparse.ArgumentParser()
    parser.add_argument('action', choices=['pair', 'serve', 'revoke'])
    parser.add_argument('target', help='Mac LAN IPv4 or device ID for revoke')
    args = parser.parse_args()
    ROOT.mkdir(mode=0o700, exist_ok=True)
    if args.action == 'revoke':
        if not re.fullmatch('[0-9a-f]{16}', args.target):
            parser.error('invalid device ID')
        (ROOT / args.target).unlink()
        return
    address = ipaddress.IPv4Address(args.target)
    if not any(address in ipaddress.ip_network(block) for block in ('192.168.0.0/16', '172.16.0.0/12', '10.0.0.0/8', '127.0.0.0/8')):
        parser.error('use a specific LAN or loopback IP')
    if args.action == 'pair':
        device, code = pair(ROOT, address)
        print('设备 ID:', device, '\n配对码（仅交给自己的手机）:', code)
    else:
        password = getpass.getpass('1080 密码: ') if sys.stdin.isatty() else sys.stdin.readline().strip()
        if not re.fullmatch('[0-9a-f]{48}', password):
            parser.error('invalid upstream password format')
        aio.run(Gateway(ROOT, password.encode()).run(str(address)))


if __name__ == '__main__':
    main()
