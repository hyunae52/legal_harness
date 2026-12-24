"""Real pinned provider, public raw fixtures, HTTP intercepted before parsing."""
import gzip
import json
from pathlib import Path
import runpy
import sys

source = Path(sys.argv[1])
import httpx
import respx
from korean_taxlaw_mcp.action_client import ACTION_URL
from korean_taxlaw_mcp.server import mcp
runpy.run_path(str(Path(__file__).resolve().parents[2] / "scripts/taxlaw-search-adapter.py"))

def fixture(name):
    with gzip.open(source / "tests" / "fixtures" / (name + ".json.gz"), "rt", encoding="utf-8") as stream:
        return json.load(stream)

def handler(request):
    form = dict(httpx.QueryParams(request.content.decode()))
    action = form["actionId"]
    param = json.loads(form["paramData"])
    if action == "ASIQTF001MR01":
        index = {"recordCount": 1, "itlMntcDVOList": [{
            "ntstItrpMntcId": "1", "dltCase": "서면-2026-합성-1234",
            "ntstItrpMntcNdYn": "N", "frsRgtDtm": "20261101",
        }]}
        return httpx.Response(200, json={"status": "SUCCESS", "data": {action: index}})
    if action == "ASIQTB002PR01":
        assert param["dcmDVO"]["ntstDcmId"] == "123456789012345678"
        detail = {
            "dcmDVO": {"ntstDcmId": "123456789012345678", "ntstDcmClCd": "08",
                       "ntstDcmDscmCntn": "조심2025합성", "frsRgtDtm": "20250101"},
            "dcmHwpEditorDVOList": [{"dcmFleTy": "html", "dcmFleByte":
                "<p>합성 서두</p><p>1. 쟁점</p><p>쟁점 문장</p><p>2. 판단</p><p>판단 문장</p>"}],
        }
        return httpx.Response(200, json={"status": "SUCCESS", "data": {action: detail}})
    assert action == "ASIPDI002PR01", "Unexpected extra source request"
    query = " ".join(param["icldVcbCtl"])
    if "__html__" in query:
        return httpx.Response(200, text="<html>Maintenance</html>")
    if "__missing__" in query:
        payload = {}
    elif any(marker in query for marker in ("__positive__", "__overflow__", "__contradiction__", "__facet_conflict__")):
        payload = fixture("search_written")
        positive = "__positive__" in query or "__facet_conflict__" in query
        payload["body"] = payload["body"][:1] if positive else []
        category = param["dcmClCdCtl"][0]
        if positive:
            payload["body"][0]["dcm"]["NTST_DCM_CL_CD"] = category.split("_")[-1]
        payload["top"][0]["categoryMap"]["SUB_ID_CATEGORY"] = [{"name": "001_02" if "__facet_conflict__" in query else category, "count": "1" if positive else "12"}]
    else:
        payload = {"top": [{"categoryMap": {"SUB_ID_CATEGORY": []}}], "body": []}
    return httpx.Response(200, json={"status": "SUCCESS", "data": {action: payload}})

with respx.mock(assert_all_called=False) as mock:
    mock.post(ACTION_URL).mock(side_effect=handler)
    mcp.run(transport="stdio", show_banner=False)
