"""Versioned stdio protocol. Runs on both Macs; no listening socket or filesystem state."""
import asyncio as aio
import ipaddress
import re
import socket
import struct
import sys
import time

HELLO = b'ChatCode-gateway/1\n'
HEADER = struct.Struct('!IcH')
WINDOW = 512 * 1024
CHUNK = 32768


def valid_target(host, port):
    if port not in (80, 443) or not 1 <= len(host) <= 253:
        return False
    try:
        ip = ipaddress.IPv4Address(host)
        return (ip.is_global and not ip.is_multicast and not ip.is_reserved and
                ip not in ipaddress.ip_network('192.0.0.0/24') and
                ip not in ipaddress.ip_network('192.88.99.0/24') and str(ip) != '168.63.129.16')
    except ValueError:
        labels = host.split('.')
        return (len(labels) > 1 and labels[-1].isalpha() and labels[-1] not in ('local', 'localhost', 'internal')
                and all(re.fullmatch('[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?', s) for s in labels))


async def connect_public(host, port):
    if not valid_target(host, port):
        raise ValueError('blocked target')
    # Absolute DNS names avoid resolving through the remote machine's search domains.
    name = host + '.' if host[-1].isalpha() else host
    rows = await aio.get_running_loop().getaddrinfo(name, port, family=socket.AF_INET, type=socket.SOCK_STREAM)
    if not rows or not all(valid_target(row[4][0], port) for row in rows):
        raise ValueError('blocked address')
    return await aio.open_connection(rows[0][4][0], port, family=socket.AF_INET, flags=socket.AI_NUMERICHOST)


class Channel:
    def __init__(self, mux, number):
        self.mux, self.number = mux, number
        self.credit = self.remaining = WINDOW
        self.resume = aio.Event()
        self.reader = aio.StreamReader(limit=WINDOW)
        self.ready = aio.Event()
        self.open = False
        self.task = None
        mux.channels[number] = self

    def close(self):
        if self.mux.channels.pop(self.number, None) is self:
            self.reader.feed_eof()
            self.ready.set()
            self.mux.send(self.number, b'X')

    async def bridge(self, reader, writer):
        async def upload():
            while self.number in self.mux.channels:
                if not self.credit:
                    self.resume.clear()
                    await aio.wait_for(self.resume.wait(), 60)
                    continue
                data = await aio.wait_for(reader.read(min(CHUNK, self.credit)), 300)
                if not data:
                    break
                self.mux.up += len(data)
                self.credit -= len(data)
                self.mux.send(self.number, b'D', data)
                await self.mux.drain()

        async def download():
            while True:
                data = await self.reader.read(CHUNK)
                if not data:
                    break
                writer.write(data)
                await aio.wait_for(writer.drain(), 60)
                self.mux.down += len(data)
                self.remaining += len(data)
                self.mux.send(self.number, b'W', struct.pack('!H', len(data)))
                await self.mux.drain()

        tasks = [aio.create_task(f()) for f in (upload, download)]
        try:
            await aio.wait(tasks, return_when=aio.FIRST_COMPLETED)
        finally:
            for task in tasks:
                task.cancel()
            await aio.gather(*tasks, return_exceptions=True)

    async def serve(self, request):
        writer = None
        try:
            host, port = request.decode('ascii').split(' ')
            reader, writer = await aio.wait_for(connect_public(host, int(port)), 15)
            if self.number in self.mux.channels:
                self.open = True
                self.mux.send(self.number, b'A')
                await self.bridge(reader, writer)
        except (ValueError, OSError, aio.TimeoutError):
            pass
        finally:
            if writer:
                writer.close()
            self.close()


class Mux:
    def __init__(self, reader, writer, remote=False):
        self.reader, self.writer, self.remote = reader, writer, remote
        self.lock = aio.Lock()
        self.channels = {}
        self.up = self.down = self.serial = 0
        self.closed = False
        self.latency = None
        self.pending = None

    async def drain(self):
        # Python 3.9 permits only one concurrent drain waiter per transport.
        async with self.lock:
            await self.writer.drain()

    def heartbeat(self):
        now = time.monotonic()
        if self.pending is None:
            self.pending = now
            self.send(0, b'P')
        elif now - self.pending > 35:
            raise ConnectionError('gateway timed out')

    def send(self, number, kind, payload=b''):
        if not self.closed:
            self.writer.write(HEADER.pack(number, kind, len(payload)) + payload)

    async def connect(self, host, port):
        if self.closed or len(self.channels) >= 96:
            raise ConnectionError()
        self.serial += 1
        channel = Channel(self, self.serial)
        try:
            self.send(channel.number, b'O', f'{host} {port}'.encode('ascii'))
            await self.drain()
            await channel.ready.wait()
            if not channel.open:
                raise ConnectionError()
            return channel
        except BaseException:
            channel.close()
            raise

    async def run(self):
        try:
            while True:
                number, kind, size = HEADER.unpack(await self.reader.readexactly(HEADER.size))
                if size > CHUNK:
                    raise ValueError('oversized frame')
                data = await self.reader.readexactly(size)
                channel = self.channels.get(number)
                if not number and kind == b'P' and self.remote:
                    self.send(0, b'R')
                elif not number and kind == b'R' and self.pending is not None:
                    self.latency = round((time.monotonic() - self.pending) * 1000)
                    self.pending = None
                elif kind == b'O' and self.remote and not channel and size <= 258:
                    if len(self.channels) >= 96:
                        self.send(number, b'X')
                    else:
                        channel = Channel(self, number)
                        channel.task = aio.create_task(channel.serve(data))
                elif not channel:
                    continue  # in-flight frame after close
                elif kind == b'X':
                    channel.close()
                    if channel.task:
                        channel.task.cancel()
                elif kind == b'A' and not self.remote and not channel.open:
                    channel.open = True
                    channel.ready.set()
                elif kind == b'D' and channel.open and 0 < size <= channel.remaining:
                    channel.remaining -= size
                    channel.reader.feed_data(data)
                elif kind == b'W' and size == 2:
                    channel.credit += int.from_bytes(data, 'big')
                    if channel.credit > WINDOW:
                        raise ValueError('invalid window')
                    channel.resume.set()
                else:
                    raise ValueError('invalid frame')
        finally:
            self.closed = True
            for channel in list(self.channels.values()):
                channel.close()
                if channel.task:
                    channel.task.cancel()


async def main():
    if sys.version_info < (3, 9):
        sys.exit("python3 >= 3.9 required")
    loop = aio.get_running_loop()
    reader = aio.StreamReader()
    await loop.connect_read_pipe(lambda: aio.StreamReaderProtocol(reader), sys.stdin.buffer)
    transport, protocol = await loop.connect_write_pipe(aio.streams.FlowControlMixin, sys.stdout.buffer)
    writer = aio.StreamWriter(transport, protocol, None, loop)
    writer.write(HELLO)
    try:
        await Mux(reader, writer, remote=True).run()
    except (EOFError, BrokenPipeError):
        pass


if __name__ == '__main__':
    aio.run(main())
