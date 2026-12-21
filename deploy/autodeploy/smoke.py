"""Small, read-only MCP checks after both real providers have initialized."""
import json, os, urllib.request
from protocol import Rejected, require

PUBLIC_TOOLS = {
    'search_law', 'get_law_text', 'search_decisions', 'get_decision_text', 'discover_tools', 'execute_tool',
    'lookup_tax_document', 'search_tax_interpretations', 'search_tax_decisions', 'get_tax_document',
    'search_local_tax_interpretations', 'search_local_tax_decisions', 'lookup_local_tax_document', 'read_tax_attachment',
    'start_legal_research', 'update_legal_research', 'get_legal_research', 'reuse_legal_evidence',
    'research_legal_sources', 'review_legal_reasoning', 'run_required_legal_research', 'answer_legal_question', 'check_legal_sources',
}
HANDSHAKE_WARNING_CHARS = 40_000
HANDSHAKE_MAX_CHARS = 42_000

def origin():
    port = os.environ.get('SMOKE_PORT', '3100')
    require(port.isascii() and port.isdigit() and 1024 <= int(port) <= 65535, 'INVALID_SMOKE_PORT')
    return 'http://127.0.0.1:'+port

def health():
    with urllib.request.urlopen(origin()+'/health', timeout=5) as response: return json.load(response)

def rpc(number, method, params, allow_error=False):
    request=urllib.request.Request(origin()+'/mcp',data=json.dumps({'jsonrpc':'2.0','id':number,'method':method,'params':params}).encode(),
        headers={'Content-Type':'application/json','Accept':'application/json, text/event-stream','MCP-Protocol-Version':'2025-11-25'})
    with urllib.request.urlopen(request,timeout=55) as response: data=json.load(response)
    require('result' in data and (allow_error or data['result'].get('isError') is not True), 'MCP_SMOKE_RPC_FAILED')
    return data['result']

def main():
    state=health()
    require(state.get('access_mode')=='public', 'SMOKE_PUBLIC_ACCESS_REQUIRED')
    require(state.get('research_harness',{}).get('reasoning_review',{}).get('enabled') is False, 'SMOKE_REASONING_V2_ENABLED_OR_UNKNOWN')
    initialize=rpc(1,'initialize',{'protocolVersion':'2025-11-25','capabilities':{},'clientInfo':{'name':'auto-deploy-smoke','version':'1'}})
    catalog=rpc(2,'tools/list',{})
    tools=catalog['tools']
    names={t['name'] for t in tools}
    require(not catalog.get('_meta',{}).get('legal-harness/catalog'), 'SMOKE_PARTIAL_CATALOG')
    require(len(tools)==len(PUBLIC_TOOLS) and names==PUBLIC_TOOLS, 'SMOKE_PUBLIC_CATALOG_MISMATCH')
    surface=initialize['instructions']+json.dumps(tools, ensure_ascii=False, separators=(',', ':'))
    # Match JavaScript String.length used by the context-diet tests.
    handshake_chars=len(surface.encode('utf-16-le'))//2
    require(handshake_chars<=HANDSHAKE_MAX_CHARS, 'SMOKE_MCP_HANDSHAKE_OVER_LIMIT')
    invalid=rpc(3,'tools/call',{'name':'get_tax_document','arguments':{'ntst_dcm_id':'invalid'}},allow_error=True)
    require(invalid['structuredContent']['error']['code']=='INVALID_INPUT', 'SMOKE_INPUT_VALIDATION_FAILED')
    law=rpc(4,'tools/call',{'name':'get_law_text','arguments':{'lawId':'001586','jo':'제18조'}})
    require(any(c.get('type')=='text' and '국세기본법' in c.get('text','') for c in law.get('content',[])), 'SMOKE_LAW_LOOKUP_FAILED')
    tax=rpc(5,'tools/call',{'name':'lookup_tax_document','arguments':{'document_number':'서면-2020-부동산-4503','include_full_text':True}},allow_error=True)
    data=tax.get('structuredContent',{})
    # The adapter promotes a missing NTS body to a tool error before it reaches MCP.
    if tax.get('isError') is True:
        error=data.get('error') if isinstance(data,dict) else None
        if isinstance(error,dict) and error.get('code')=='DETAIL_NOT_AVAILABLE':
            raise Rejected('SMOKE_TAX_BODY_UNAVAILABLE')
        raise Rejected('MCP_SMOKE_RPC_FAILED')
    require(data.get('document',{}).get('bodyUnavailable') is not True, 'SMOKE_TAX_BODY_UNAVAILABLE')
    require(data.get('document',{}).get('answer') or data.get('ambiguous') is True or len(data.get('candidates',[]))>1,
        'SMOKE_TAX_LOOKUP_FAILED')
    warnings=['MCP_HANDSHAKE_OVER_40000_CHARS'] if handshake_chars>HANDSHAKE_WARNING_CHARS else []
    return {'status':'pass','tool_count':len(names),'handshake_chars':handshake_chars,'warnings':warnings,
        'reasoning_review_v2_enabled':False,'law_lookup':True,'tax_lookup':True,'github_writes':0}

if __name__=='__main__':
    try: print(json.dumps(main()))
    except Rejected as error:
        print(json.dumps({'status':'failed','error_code':str(error)})); raise SystemExit(1)
    except Exception as error:
        print(json.dumps({'status':'failed','error_type':type(error).__name__})); raise SystemExit(1)
