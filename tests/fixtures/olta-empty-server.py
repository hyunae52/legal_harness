"""Pinned OLTA parser and transport; all HTTP is intercepted before parsing."""
import gzip
from pathlib import Path
import re
import sys

source = Path(sys.argv[1])
sys.path.insert(0, str(source / "src"))
import httpx
import respx
from korean_taxlaw_mcp.config import OLTA_ORIGIN
from korean_taxlaw_mcp.olta_client import SOURCES
from korean_taxlaw_mcp.server import mcp

ZERO = '<html>검색총건수 <strong>0</strong> 건</html>'

def handler(request):
    form = dict(httpx.QueryParams(request.content.decode()))
    query = form["query"]
    kind = next(k for k, s in SOURCES.items() if s.collection == form["collection"])
    if "__timeout__" in query:
        raise httpx.ReadTimeout("offline timeout", request=request)
    if "__missing__" in query or ("__partial__" in query and kind in ("moleg", "audit")):
        html = '<html>maintenance</html>'
    elif "__contradiction__" in query or "__positive__" in query:
        with gzip.open(source / "tests/fixtures" / f"olta_search_{kind}.html.gz", "rt", encoding="utf-8") as stream:
            html = stream.read()
        if "__contradiction__" in query:
            html = ZERO + html
    else:
        html = ZERO
    return httpx.Response(200, text=html)

def court_detail(request):
    if (request.url.params.get("num"), request.url.params.get("relationshipNum")) != ("20002922", "60099210"):
        return httpx.Response(404)
    with gzip.open(source / "tests/fixtures/olta_detail_court.html.gz", "rt", encoding="utf-8") as stream:
        return httpx.Response(200, text=stream.read())

def interpretation_detail(request):
    if request.url.params.get("num") != "60098758":
        return httpx.Response(404)
    with gzip.open(source / "tests/fixtures/olta_detail_interpretation.html.gz", "rt", encoding="utf-8") as stream:
        return httpx.Response(200, text=stream.read())

with respx.mock(assert_all_called=False) as mock:
    mock.post(re.compile(re.escape(OLTA_ORIGIN) + r"/explainInfo/.*")).mock(side_effect=handler)
    mock.get(re.compile(re.escape(OLTA_ORIGIN) + r"/explainInfo/detailView/decisionDtlView\.do")).mock(side_effect=court_detail)
    mock.get(re.compile(re.escape(OLTA_ORIGIN) + r"/explainInfo/authoInterpretationDetail\.do")).mock(side_effect=interpretation_detail)
    mcp.run(transport="stdio", show_banner=False)
