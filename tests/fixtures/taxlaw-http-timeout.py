"""Exercise the pinned provider's timeout/retry behavior using only loopback HTTP."""
import asyncio
import json
from pathlib import Path
import runpy
import sys

from korean_taxlaw_mcp import action_client, olta_client
from korean_taxlaw_mcp.config import NTS, OLTA
from korean_taxlaw_mcp.errors import NtsError

runpy.run_path(str(Path(sys.argv[1])))
timeout_ms, retries = map(int, sys.argv[2:4])
assert NTS.timeout_seconds == OLTA.timeout_seconds == timeout_ms / 1000
assert NTS.retries == OLTA.retries == retries


async def main():
    received = 0
    handlers = set()

    async def handle(reader, writer):
        nonlocal received
        task = asyncio.current_task()
        handlers.add(task)
        try:
            header = (await reader.readuntil(b"\r\n\r\n")).decode()
            length = next(int(h.split(":", 1)[1]) for h in header.split("\r\n") if h.lower().startswith("content-length:"))
            await reader.readexactly(length)
            received += 1
            await asyncio.sleep(0.3)
            body = json.dumps({"status":"SUCCESS","data":{"fixture":{"found":True}}}).encode()
            writer.write(b"HTTP/1.1 200 OK\r\nContent-Length: " + str(len(body)).encode() + b"\r\nConnection: close\r\n\r\n" + body)
            await writer.drain()
        except (ConnectionError, asyncio.IncompleteReadError):
            pass
        finally:
            writer.close()
            try:
                await writer.wait_closed()
            except ConnectionError:
                pass
            handlers.discard(task)

    server = await asyncio.start_server(handle, "127.0.0.1", 0)
    action_client.ACTION_URL = f"http://127.0.0.1:{server.sockets[0].getsockname()[1]}/"
    try:
        assert (await olta_client.get_client()).timeout.read == timeout_ms / 1000
        outcome = "ok"
        try:
            assert await action_client.call_action("fixture", {}) == {"found":True}
        except NtsError as error:
            if error.code.value != "TIMEOUT":
                raise
            outcome = "TIMEOUT"
        if handlers:
            await asyncio.gather(*list(handlers))
        print(json.dumps({"outcome":outcome,"attempts":received}))
    finally:
        await action_client.close_client()
        await olta_client.close_client()
        server.close()
        await server.wait_closed()


asyncio.run(main())
