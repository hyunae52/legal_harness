"""Private search evidence for Legal Harness, using the installed Taxlaw MCP clients."""

import asyncio
from html.parser import HTMLParser
import os
import re
from types import ModuleType
from typing import Any, Literal

from korean_taxlaw_mcp.action_client import call_action
from korean_taxlaw_mcp.cache import TTL
from korean_taxlaw_mcp.codes import collection_for
from korean_taxlaw_mcp.config import DEFAULT_SEARCH_LIMIT, NTS_ORIGIN
from korean_taxlaw_mcp.domains.documents import SEARCH_ACTION, _validate_search
from korean_taxlaw_mcp.domains.local_tax import (
    DECISION_KINDS, INTERPRETATION_KINDS, LOCAL_SORT, _site_date, resolve_tax_codes,
)
from korean_taxlaw_mcp.errors import NtsError
from korean_taxlaw_mcp.olta_client import SOURCES, search_html
from korean_taxlaw_mcp.olta_parse import parse_rows, parse_total
from korean_taxlaw_mcp.query import SORT, build_vocab, to_site_date
from korean_taxlaw_mcp.server import (
    _DECISION_TYPE_CODE, _INTERPRETATION_TYPE_CODE, _merge_law,
    _resolve_decision_results, _resolve_tax_types, mcp,
)


def configure_http_pools() -> None:
    """Override only the two provider factories; never mutate HTTPX's global class."""
    names = ("TAXLAW_HTTP_MAX_CONNECTIONS", "TAXLAW_HTTP_MAX_KEEPALIVE_CONNECTIONS")
    if all(name not in os.environ for name in names):
        return
    values = []
    for name, default, minimum in zip(names, (10, 5), (0, 1)):
        raw = os.environ.get(name, str(default))
        if not re.fullmatch(r"0|[1-9][0-9]{0,8}", raw) or not minimum <= int(raw) <= 100_000_000:
            raise ValueError(f"Invalid HTTP pool limit: {name}")
        values.append(int(raw))

    import httpx
    from korean_taxlaw_mcp import action_client, olta_client

    limits = httpx.Limits(max_connections=values[0] or None, max_keepalive_connections=values[1])

    class ConfiguredAsyncClient(httpx.AsyncClient):
        def __init__(self, *args, **kwargs):
            # Preserve the provider's timeout, headers, redirects and lifecycle.
            kwargs["limits"] = limits
            super().__init__(*args, **kwargs)

    scoped_httpx = ModuleType("httpx")
    scoped_httpx.__dict__.update(vars(httpx))
    scoped_httpx.AsyncClient = ConfiguredAsyncClient
    action_client.httpx = olta_client.httpx = scoped_httpx


configure_http_pools()


class ScopeUnverified(Exception):
    """The response does not carry enough evidence for the requested scope."""


class Contradiction(Exception):
    """Known source counts or scope disagree with its rows."""


class SearchForm(HTMLParser):
    def __init__(self, html: str):
        super().__init__()
        self.values: dict[str, set[str]] = {}
        self.counts: list[int] = []
        self.count_text: list[str] | None = None
        self.feed(html)

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        fields = dict(attrs)
        name, value = fields.get("name"), fields.get("value")
        if tag == "input" and name and value is not None:
            self.values.setdefault(name, set()).add(value)
        if tag == "p" and "count" in (fields.get("class") or "").split():
            self.count_text = []

    def handle_data(self, text: str) -> None:
        if self.count_text is not None:
            self.count_text.append(text)

    def handle_endtag(self, tag: str) -> None:
        if tag == "p" and self.count_text is not None:
            total = re.fullmatch(r"\s*검색총건수\s*([0-9]+(?:,[0-9]{3})*)\s*건\s*", "".join(self.count_text))
            if total and len(total.group(1)) <= 17:
                self.counts.append(int(total.group(1).replace(",", "")))
            self.count_text = None

    def matches(self, expected: dict[str, str]) -> bool:
        return all(self.values.get(name) == {value} for name, value in expected.items())


def check_local_list(html: str, filters: dict[str, str]) -> int:
    total = parse_total(html)
    rows = parse_rows(html)
    # If the provider parser discarded a malformed row, its result header still
    # exposes the discrepancy. Ignore commented templates before this check.
    visible = re.sub(r"<!--.*?-->", "", html, flags=re.S)
    row_header = re.search(r'<li>\s*<p>\s*<span class="part">', visible)
    form = SearchForm(visible)
    if (total == 0 and (rows or row_header)) or len(rows) > total or any(count != total for count in form.counts):
        raise Contradiction
    if total != 0 or form.counts != [total] or not form.matches(filters):
        raise ScopeUnverified
    return total


async def local_evidence(tool: str, args: dict[str, Any], limit: int) -> dict[str, Any]:
    kind_type = args.get("type", "all")
    if tool == "search_local_tax_interpretations":
        kinds = INTERPRETATION_KINDS if kind_type == "all" else (
            {"mois": "interpretation", "moleg": "moleg", "local_gov": "local_gov"}[kind_type],
        )
    else:
        kinds = DECISION_KINDS if kind_type == "all" else ({kind: kind for kind in DECISION_KINDS}[kind_type],)
    tax_codes, unresolved = resolve_tax_codes(args.get("tax_type"))
    query = args.get("query") or ""
    if unresolved or (kind_type == "local_gov" and len(tax_codes) > 1):
        raise ScopeUnverified
    if not any((query.strip(), tax_codes, args.get("date_from"), args.get("date_to"))):
        raise ScopeUnverified
    start = _site_date(args.get("date_from"), default="1970.01.01", field="date_from")
    end = _site_date(args.get("date_to"), default="", field="date_to")
    if end and start > end:
        raise ScopeUnverified
    sort = "DATE" if kind_type == "local_gov" else LOCAL_SORT[args.get("sort", "relevance")]
    counts = []
    for kind in kinds:
        if kind == "local_gov":
            filters = {"lawItem": SOURCES[kind].collection, "pageIndex": "1", "pageUnit": "10",
                       "srchWrd": query, "taxNo": "|".join(tax_codes),
                       "sdate": start.replace(".", "") if args.get("date_from") else "",
                       "edate": end.replace(".", "")}
        else:
            filters = {"collection": SOURCES[kind].collection, "searchType": "1", "startCount": "0",
                       "query": query, "taxTitleStr": "|".join(tax_codes), "startDate": start, "sort": sort}
            if end:
                filters["endDate"] = end
        html = await search_html(kind, query=query, tax_codes=tax_codes, offset=0,
                                 date_from=start, date_to=end, sort=sort, ttl=TTL.SEARCH)
        counts.append({"kind": kind, "count": check_local_list(html, filters)})
    return {"status": "checked", "page": 1, "limit": limit, "counts": counts, "total": 0, "ids": []}


def check_national_list(payload: dict[str, Any], classes: list[str],
                        page: int, limit: int, tax_codes: list[str], start: str,
                        end: str, by_posted: bool, results: list[str],
                        year: str | None) -> dict[str, Any]:
    top, rows = payload.get("top"), payload.get("body")
    if not isinstance(top, list) or len(top) != 1 or not isinstance(rows, list):
        raise ScopeUnverified
    categories = top[0]["categoryMap"]["SUB_ID_CATEGORY"]
    if not isinstance(categories, list):
        raise ScopeUnverified
    counts = {}
    for category in categories:
        name, amount = category["name"], str(category["count"])
        if not re.fullmatch(r"[0-9]{3}_[0-9]{2}", name) or name in counts or not re.fullmatch(r"0|[1-9][0-9]{0,12}", amount):
            raise ScopeUnverified
        counts[name] = int(amount)

    scoped_counts = {code: counts.get(f"001_{code}", 0) for code in classes}
    total = sum(scoped_counts.values())
    ids = []
    seen_by_class: dict[str, set[str]] = {code: set() for code in classes}
    for row in rows:
        doc = row["dcm"]
        doc_id, code = doc["DOC_ID"], doc["NTST_DCM_CL_CD"]
        if not re.fullmatch(r"[0-9]{18}", doc_id) or code not in seen_by_class:
            raise Contradiction
        if (tax_codes and doc.get("NTST_TLAW_CL_CD") not in tax_codes
                or results and doc.get("NTST_DCM_DCS_CL_CD") not in results
                or year and str(doc.get("ATTR_YR")) != year):
            raise ScopeUnverified
        date = doc.get("FRS_RGT_DTM") if by_posted else doc.get("NTST_DCM_RGT_DT") or doc.get("DCM_RGT_DTM_S")
        if start or end:
            day = str(date or "")[:8]
            if not re.fullmatch(r"[0-9]{8}", day) or (start and day < start) or (end and day > end):
                raise ScopeUnverified
        ids.append(doc_id)
        seen_by_class[code].add(doc_id)

    expected = min(limit, max(0, total - (page - 1) * limit))
    if len(ids) > expected or any(len(ids_in_class) > scoped_counts[code] for code, ids_in_class in seen_by_class.items()):
        raise Contradiction
    return {"status": "checked", "page": page, "limit": limit, "total": total, "ids": ids,
            "counts": [{"kind": code, "count": count} for code, count in scoped_counts.items()]}


async def national_evidence(tool: str, args: dict[str, Any], page: int, limit: int) -> dict[str, Any]:
    kind_type = args.get("type", "all")
    type_codes = _INTERPRETATION_TYPE_CODE if tool == "search_tax_interpretations" else _DECISION_TYPE_CODE
    classes = list(type_codes.values()) if kind_type == "all" else [type_codes[kind_type]]
    tax_codes, unresolved = _resolve_tax_types(args.get("tax_type"))
    results, unresolved_results = _resolve_decision_results(args.get("result"))
    if unresolved or unresolved_results or args.get("attachment_status"):
        raise ScopeUnverified
    query = _merge_law(args.get("query"), args.get("law"), args.get("article"))
    include, exclude = build_vocab(query, args.get("match"), args.get("exclude"))
    start, end = to_site_date(args.get("date_from")), to_site_date(args.get("date_to"))
    year = args.get("attribution_year")
    if (args.get("date_from") and not start or args.get("date_to") and not end
            or start and end and start > end
            or not any((include, tax_codes, results, start, end, year))):
        raise ScopeUnverified
    by_posted = args.get("date_basis") == "posted"
    params = {
        "startCount": page, "viewCount": limit, "schDtBase": "FRS_RGT_DTM" if by_posted else "DCM_RGT_DTM",
        "bltnStrtDt": start, "bltnEndDt": end, "collectionName": collection_for(classes[0]),
        "dcmClCdCtl": [f"001_{code}" for code in classes], "icldVcbCtl": include,
        "exclVcbCtl": exclude, "ntstTlawClCdList": tax_codes,
        "sortField": SORT[args.get("sort") or ("relevance" if include else "latest")],
    }
    if results:
        params["prtsDcsTypeClCtl_2"] = results
    if year:
        params["prtsAttrYrCtl"] = [year]
    payload = await call_action(SEARCH_ACTION, params,
                                referer=f"{NTS_ORIGIN}/qt/USEQTA001M.do?ntstDcmClCd={classes[0]}",
                                ttl=TTL.SEARCH, validate=lambda data: _validate_search(data, set(params["dcmClCdCtl"]), page, limit))
    return check_national_list(payload, classes, page, limit, tax_codes, start, end, by_posted, results, year)


@mcp.tool
async def harness_verify_taxlaw_search(
    source_tool: Literal["search_tax_interpretations", "search_tax_decisions",
                         "search_local_tax_interpretations", "search_local_tax_decisions"],
    arguments: dict[str, Any],
) -> dict[str, Any]:
    """Private read-only verification against the exact requested list scope."""
    local = source_tool.startswith("search_local_")
    page, limit = arguments.get("page", 1), arguments.get("limit", DEFAULT_SEARCH_LIMIT)
    if (type(page) is not int or type(limit) is not int or page < 1
            or not 1 <= limit <= (50 if local else 100) or local and page != 1
            or arguments.get("document_number") or arguments.get("case_number")):
        return {"status": "unverified"}
    try:
        async with asyncio.timeout(15):
            if local:
                return await local_evidence(source_tool, arguments, limit)
            return await national_evidence(source_tool, arguments, page, limit)
    except Contradiction:
        return {"status": "mismatch"}
    except (ScopeUnverified, NtsError, TimeoutError, KeyError, TypeError, ValueError, AttributeError):
        return {"status": "unverified"}


if __name__ == "__main__":
    mcp.run(transport="stdio")
