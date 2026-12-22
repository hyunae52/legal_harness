"""Pinned OLTA parser and transport; all HTTP is intercepted before parsing."""
import gzip
from html import escape
from pathlib import Path
import re
import runpy
import sys

source = Path(sys.argv[1])
import httpx
import respx
from korean_taxlaw_mcp.config import OLTA_ORIGIN
from korean_taxlaw_mcp.olta_client import SOURCES
from korean_taxlaw_mcp.server import mcp
runpy.run_path(str(Path(__file__).resolve().parents[2] / "scripts/taxlaw-search-adapter.py"))

ZERO = '<p class="count">검색총건수 <span>0</span>건</p>'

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
    echo = {key: form[key] for key in ("collection", "searchType", "startCount", "query",
                                       "taxTitleStr", "startDate", "endDate", "sort")}
    if "__ignored_filter__" in query:
        echo["taxTitleStr"] = ""
    if "__wrong_collection__" in query:
        echo["collection"] = "wrong"
    if html.startswith(ZERO):
        form_html = "".join(f'<input type="hidden" name="{key}" value="{escape(value, quote=True)}">'
                            for key, value in echo.items())
        html = html.replace(ZERO, ZERO + form_html, 1)
    if "__attribute_count__" in query:
        html = html.replace(ZERO, '<input name="hidden" value="검색총건수 0건">', 1)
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
