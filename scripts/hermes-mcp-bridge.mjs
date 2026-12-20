#!/usr/bin/env node
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const origin = new URL(process.env.TAXLAB_SERVER_URL || 'https://law.taxlab.kr');
const loopback = ['localhost','127.0.0.1','[::1]'].includes(origin.hostname);
if ((origin.protocol !== 'https:' && !(loopback && process.env.TAXLAB_ALLOW_LOOPBACK_HTTP === '1')) || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) {
  throw new Error('TAXLAB_SERVER_URL must be an HTTPS origin without credentials or query parameters.');
}
const token = process.env.TAXLAB_API_KEY || process.env.TAXLAB_AUTH_TOKEN;
const doctor = process.argv.includes('--doctor');
const headers = {...(process.env.TAXLAB_AUTH_TOKEN ? {authorization:'Bearer '+process.env.TAXLAB_AUTH_TOKEN} : token ? {'x-api-key':token} : {}),
  // One-shot diagnostics must release HTTP sockets and let Node exit normally.
  ...(doctor ? {connection:'close'} : {})};
const connectTimeout=Number(process.env.TAXLAB_CONNECT_TIMEOUT_MS||15000);
if(!Number.isInteger(connectTimeout)||connectTimeout<250||connectTimeout>30000)throw new Error('Invalid bridge connection timeout.');
// Providers can use 60s; the server reserves 15s for cleanup/response delivery.
// Keep the bridge outside that deadline, including catalog discovery and doctor.
const requestOptions={timeout:90000,maxTotalTimeout:90000,resetTimeoutOnProgress:false};
const safeFetch = (url, init) => {
  if (new URL(url).origin !== origin.origin) throw new Error('Cross-origin MCP request blocked.');
  return fetch(url,{...init,redirect:'error'});
};
let remote, connecting, stopped=false;
async function getRemote(timeoutMs=connectTimeout) {
  if (stopped) throw new Error('Bridge closed.');
  if (remote) return remote;
  if (connecting) return connecting;
  connecting=(async()=>{
    const client=new Client({name:'taxlab-stdio-bridge',version:'2.5.0'});
    client.onclose=()=>{if(remote===client) remote=undefined;};
    // Diagnostics use the server's stateless endpoint so a one-shot command does
    // not retain an SSE connection. The long-running stdio bridge still uses SSE.
    const transport=doctor
      ? new StreamableHTTPClientTransport(new URL('/mcp',origin),{requestInit:{headers},fetch:safeFetch})
      : new SSEClientTransport(new URL('/sse',origin),{requestInit:{headers},fetch:safeFetch});
    // SDK request timeout starts after transport.start(). Bound the full SSE
    // startup too: an open stream without an endpoint must not hang forever.
    let timer,expired=false;
    try {
      const timeout=new Promise((_,reject)=>{timer=setTimeout(()=>{expired=true;reject(new Error('Bridge connection deadline'));},timeoutMs);});
      await Promise.race([client.connect(transport,{timeout:timeoutMs}),timeout]);
      if(stopped||expired)throw new Error('Bridge closed.');
      remote=client;return client;
    }catch(error){await client.close();await transport.close();throw error;}
    finally{clearTimeout(timer);}
  })();
  try{return await connecting;}finally{connecting=undefined;}
}
const defaultInstructions = '요청을 먼저 구분하세요. 1) 단순 조회(법령·판례·해석례 원문, 문서번호, 시행일, 링크): 조회 도구만 바로 호출하고 사건 연구를 시작하지 마세요. 원문 인용은 괄호 예외·단서까지 보존하고 요약과 구분하세요. 2) 조회 주의: 법제처 일련번호와 국세청 ntstDcmId를 혼용하지 말고, 감사원 심사청구 첨부는 read_tax_attachment로 읽으세요. 별표·조례·서식·집행기준 등 접힌 도구는 discover_tools/execute_tool을 사용하세요. 3) 사건 적용 판단: start_legal_research로 시작하고 각 응답의 next_step_guide를 따르세요. 조회·구조 검사는 법률 정답 인증이 아닙니다.';
let local;
async function close(){if(stopped)return;stopped=true;await remote?.close();await local?.close();}
process.once('SIGINT',()=>void close());process.once('SIGTERM',()=>void close());
try {
  if(doctor) {
    const healthAbort=new AbortController(), healthTimer=setTimeout(()=>healthAbort.abort(),10000);
    try {
      const health=await safeFetch(new URL('/health',origin),{headers,signal:healthAbort.signal});
      await health.arrayBuffer();
      if(!health.ok) throw new Error('Health failed');
    } finally {clearTimeout(healthTimer);}
    const tools=await(await getRemote()).listTools(undefined,requestOptions);
    if(!tools.tools.some(t=>t.name==='search_law')) throw new Error('Catalog missing law tools');
    await close();
    console.log(JSON.stringify({status:'ok',origin:origin.origin,tools:tools.tools.length}));
  } else {
    const instructions=(await getRemote(Math.min(connectTimeout,2000)).then(c=>c.getInstructions()).catch(()=>undefined))||defaultInstructions;
    local=new Server({name:'taxlab-legal-bridge',version:'2.5.0'},{capabilities:{tools:{}},instructions});
    local.setRequestHandler(ListToolsRequestSchema,async()=>await(await getRemote()).listTools(undefined,requestOptions));
    // A lost response may already have committed a failure receipt. Do not replay.
    local.setRequestHandler(CallToolRequestSchema,async request=>{
      try{return await(await getRemote()).callTool(request.params,undefined,requestOptions);}
      catch{await remote?.close();remote=undefined;return {isError:true,content:[{type:'text',text:'Remote request failed. Check connection; for writes, query the existing receipt before retrying.'}]};}
    });
    local.onclose=()=>void close();
    await local.connect(new StdioServerTransport());
  }
} catch {console.error('Legal MCP connection failed. Verify HTTPS, authentication and installed package; no request was automatically replayed.');await close();process.exitCode=1;}
