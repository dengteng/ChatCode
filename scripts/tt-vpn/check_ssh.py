"""Offline integration test: TLS clients, stdio multiplexing and a simulated remote web server."""
import asyncio as aio
from pathlib import Path
import secrets
import ssl
import sys
import tempfile
from unittest.mock import patch

from gateway import Gateway, pair
from ssh_mux import HELLO, Mux, WINDOW, connect_public, valid_target


async def echo(reader, writer):
    try:
        while data := await reader.read(65536):
            writer.write(data)
            await writer.drain()
    finally:
        writer.close()


async def check(root):
    for host in ('127.0.0.1', '10.0.0.1', '100.64.0.1', '169.254.169.254', '168.63.129.16',
                 '192.168.0.1', '192.0.0.1', 'localhost', 'host.local', '::1', '224.0.0.1'):
        assert not valid_target(host, 443)
    with patch.object(aio.get_running_loop(), 'getaddrinfo', return_value=[(0,0,0,0,('127.0.0.1',443))]):
        try:
            await connect_public('example.com', 443)
        except ValueError:
            pass
        else:
            raise AssertionError('private DNS answer allowed')
    async with await aio.start_server(echo, '127.0.0.1', 0) as web:
        port = web.sockets[0].getsockname()[1]
        source = Path(__file__).with_name('ssh_mux.py').read_text()
        # Replace only the final dialer. No DNS request or external connection.
        source = source.replace('async def main():', f'''async def connect_public(host, port):
    if (host, port) != ('example.com', 443):
        raise ValueError()
    return await aio.open_connection('127.0.0.1', {port})

async def main():''')
        remote = await aio.create_subprocess_exec('/usr/bin/python3' if sys.platform == 'darwin' else sys.executable,
                                                  '-I', '-B', '-S', '-c', source, stdin=aio.subprocess.PIPE,
                                                  stdout=aio.subprocess.PIPE)
        assert await remote.stdout.readline() == HELLO
        mux = Mux(remote.stdout, remote.stdin)
        task = aio.create_task(mux.run())
        mux.heartbeat()
        device, code = pair(root, '127.0.0.1')
        gateway = Gateway(root, mux=mux)
        ctx = ssl.create_default_context(cafile=str(root / 'cert.pem'))
        async with await gateway.listen('127.0.0.1', 0) as server:
            async def connect(host='example.com'):
                reader, writer = await aio.open_connection('127.0.0.1', server.sockets[0].getsockname()[1],
                                                          ssl=ctx, server_hostname='TT VPN')
                writer.write(f"{code.split(':')[-1]} {host} 443\n".encode())
                await writer.drain()
                return reader, writer

            async def transfer():
                r, w = await connect()
                assert await r.readline() == b'OK\n'
                data = secrets.token_bytes(WINDOW * 3)
                w.write(data)
                await w.drain()
                assert await r.readexactly(len(data)) == data
                w.close()

            r, w = await connect('denied.example.com')
            assert not await r.read()
            w.close()
            await aio.gather(*(transfer() for _ in range(4)))
            assert mux.latency is not None and mux.up == mux.down == 12 * WINDOW
            r, w = await connect()
            assert await r.readline() == b'OK\n'
            gateway.revoke(device)
            assert not await r.read()
            w.close()
            r, w = await connect()
            assert await r.readline() == b'OK\n'
            remote.stdin.close()
            assert await remote.wait() == 0
            await aio.gather(task, return_exceptions=True)
            assert mux.closed and not mux.channels and not await r.read()
            w.close()
    print('SSH stdio: TLS, DNS policy, denial, concurrent flow control, heartbeat, revoke and EOF OK')


if __name__ == '__main__':
    with tempfile.TemporaryDirectory() as tmp:
        aio.run(aio.wait_for(check(Path(tmp)), 15))
