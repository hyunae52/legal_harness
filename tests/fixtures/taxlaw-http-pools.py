"""Real pinned client factories against a local TCP server, without source traffic."""
import asyncio
import json
from pathlib import Path
import runpy
import sys

import httpx
from korean_taxlaw_mcp import action_client, olta_client
from korean_taxlaw_mcp.config import NTS, OLTA, NTS_ORIGIN

original_client = httpx.AsyncClient
runpy.run_path(str(Path(sys.argv[1])))
assert httpx.AsyncClient is original_client, "Global HTTPX class must remain untouched"
configured = int(sys.argv[2])


async def exercise(module, config, follow_redirects):
    active = peak = arrived = 0
    threshold = min(configured, 12) if configured else 20
    release = asyncio.Event()
    headers_seen = []

    async def handle(reader, writer):
        nonlocal active, peak, arrived
        entered = False
        try:
            headers_seen.append((await reader.readuntil(b"\r\n\r\n")).decode())
            active += 1
            entered = True
            peak = max(peak, active)
            arrived += 1
            if arrived >= threshold:
                release.set()
            # A hidden ten-connection cap cannot reach the unlimited-mode barrier.
            await asyncio.wait_for(release.wait(), 4)
            writer.write(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
            await writer.drain()
        finally:
            if entered:
                active -= 1
            writer.close()
            await writer.wait_closed()

    server = await asyncio.start_server(handle, "127.0.0.1", 0)
    port = server.sockets[0].getsockname()[1]
    try:
        client = await module.get_client()
        assert all(c is client for c in await asyncio.gather(*(module.get_client() for _ in range(8))))
        assert client.timeout.connect == config.timeout_seconds
        assert client.follow_redirects == follow_redirects
        assert client.headers["user-agent"] == config.user_agent
        if module is action_client:
            assert client.headers["origin"] == NTS_ORIGIN
            assert client.headers["x-requested-with"] == "XMLHttpRequest"
        replies = await asyncio.gather(*(client.get(f"http://127.0.0.1:{port}/") for _ in range(24)))
        assert all(r.status_code == 200 and r.text == "ok" for r in replies)
        assert len(headers_seen) == 24
        assert all("user-agent:" in h.lower() for h in headers_seen)
        if configured:
            assert peak == min(configured, 24), (configured, peak)
        else:
            assert peak >= 20, peak
        await module.close_client()
        assert client.is_closed
        replacement = await module.get_client()
        assert replacement is not client and not replacement.is_closed
        assert (await replacement.get(f"http://127.0.0.1:{port}/")).status_code == 200
        return {"provider":module.__name__, "peak":peak, "responses":24, "reconnected":True}
    finally:
        release.set()
        await module.close_client()
        server.close()
        await server.wait_closed()


async def main():
    results = [await exercise(action_client, NTS, False), await exercise(olta_client, OLTA, True)]
    print(json.dumps(results))


asyncio.run(main())
