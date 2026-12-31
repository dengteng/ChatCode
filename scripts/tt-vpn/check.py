"""Run offline by default. --live reads a SOCKS password from stdin for one HTTPS check."""
import asyncio as aio
from pathlib import Path
import ssl
import sys
import tempfile
import subprocess
from gateway import Gateway, pair, valid_target


async def mock(reader, writer):
    try:
        assert await reader.readexactly(3) == b'\x05\x01\x02'
        writer.write(b'\x05\x02')
        assert await reader.readexactly(9) == b'\x01\x05proxy\x01x'
        writer.write(b'\x01\x00')
        if not await reader.read(1):
            return
        assert await reader.readexactly(17) == b'\x01\x00\x03\x0bexample.com\x01\xbb'
        writer.write(b'\x05\x00\x00\x01' + bytes(6))
        data = await reader.read(4)
        if not data:
            return  # The revocation test disconnects before sending payload.
        writer.write(data + await reader.readexactly(4 - len(data)))
        await writer.drain()
    finally:
        writer.close()


async def check(root):
    here = Path(__file__).resolve().parent
    source = here.parents[2] / 'tt-center/mobile/modules/tt-vpn/android/src/main/java/expo/modules/ttvpn/Tunnel.java'
    subprocess.run(['javac', '-d', root, source, here / 'TunnelCheck.java'], check=True)
    for host in ['127.0.0.1', '10.0.0.5', 'localhost', '169.254.169.254', '239.0.0.1', 'invalid/host']:
        assert not valid_target(host, 443)
    assert not valid_target('example.org', 22)
    live = sys.argv[1:] == ['--live']
    async with await aio.start_server(mock, '127.0.0.1', 0) as socks:
        device, code = pair(root, '127.0.0.1')
        gateway = Gateway(root, sys.stdin.buffer.readline().strip() if live else b'x',
                          1080 if live else socks.sockets[0].getsockname()[1])
        async with await gateway.listen('127.0.0.1', 0) as server:
            code = code.replace(':18443:', f':{server.sockets[0].getsockname()[1]}:')
            proc = await aio.create_subprocess_exec('java', '-cp', root, 'expo.modules.ttvpn.TunnelCheck',
                                                    *(['live'] if live else []), stdin=aio.subprocess.PIPE)
            await proc.communicate((code + '\n').encode())
            assert proc.returncode == 0
            if not live:
                ctx = ssl.create_default_context(cafile=str(root / 'cert.pem'))

                async def connect():
                    _, port, _, token = code.split(':')
                    r, w = await aio.open_connection('127.0.0.1', int(port), ssl=ctx, server_hostname='TT VPN')
                    w.write((token + ' example.com 443\n').encode())
                    await w.drain()
                    return r, w

                async with aio.timeout(5):
                    reader, writer = await connect()
                    assert await reader.readline() == b'OK\n'
                    (root / device).unlink()
                    gateway.revoke(device)
                    assert not await reader.read()
                    writer.close()
                    reader, writer = await connect()
                    assert not await reader.read()
                    writer.close()
                    print('active and new client revocation OK')


if __name__ == '__main__':
    with tempfile.TemporaryDirectory() as tmp:
        aio.run(check(Path(tmp)))
