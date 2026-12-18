#!/usr/bin/env node
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const origin = new URL(process.env.TAXLAB_SERVER_URL || 'https://law.taxlab.kr');
const loopback = ['localhost','127.0.0.1','[::1]'].includes(origin.hostname);
if ((origin.protocol !== 'https:' && !(loopback && process.env.TAXLAB_ALLOW_LOOPBACK_HTTP === '1')) || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) {
  throw new Error('TAXLAB_SERVER_URL must be an HTTPS origin without credentials or query parameters.');
}
const token = process.env.TAXLAB_API_KEY || process.env.TAXLAB_AUTH_TOKEN;
const headers = process.env.TAXLAB_AUTH_TOKEN ? {authorization:'Bearer '+process.env.TAXLAB_AUTH_TOKEN} : token ? {'x-api-key':token} : {};
const connectTimeout=Number(process.env.TAXLAB_CONNECT_TIMEOUT_MS||15000);
if(!Number.isInteger(connectTimeout)||connectTimeout<250||connectTimeout>30000)throw new Error('Invalid bridge connection timeout.');
const safeFetch = (url, init) => {
  if (new URL(url).origin !== origin.origin) throw new Error('Cross-origin MCP request blocked.');
  return fetch(url,{...init,redirect:'error'});
};
let remote, connecting, stopped=false;
async function getRemote() {
  if (stopped) throw new Error('Bridge closed.');
  if (remote) return remote;
  if (connecting) return connecting;
  connecting=(async()=>{
    const client=new Client({name:'taxlab-stdio-bridge',version:'2.4.0'});
    client.onclose=()=>{if(remote===client) remote=undefined;};
    const transport=new SSEClientTransport(new URL('/sse',origin),{requestInit:{headers},fetch:safeFetch});
    // SDK request timeout starts after transport.start(). Bound the full SSE
    // startup too: an open stream without an endpoint must not hang forever.
    let timer,expired=false;
    try {
      const timeout=new Promise((_,reject)=>{timer=setTimeout(()=>{expired=true;reject(new Error('Bridge connection deadline'));},connectTimeout);});
      await Promise.race([client.connect(transport,{timeout:connectTimeout}),timeout]);
      if(stopped||expired)throw new Error('Bridge closed.');
      remote=client;return client;
    }catch(error){await client.close();await transport.close();throw error;}
    finally{clearTimeout(timer);}
  })();
  try{return await connecting;}finally{connecting=undefined;}
}
const defaultInstructions = '요청을 먼저 구분하세요. 1) 단순 조회(법령·판례·해석례 원문, 문서번호, 시행일, 링크): 조회 도구만 바로 호출하고 사건 연구를 시작하지 마세요. 원문 인용은 괄호 예외·단서까지 보존하고 요약과 구분하세요. 2) 조회 주의: 법제처 일련번호와 국세청 ntstDcmId를 혼용하지 말고, 감사원 심사청구 첨부는 read_tax_attachment로 읽으세요. 별표·조례·서식·집행기준 등 접힌 도구는 discover_tools/execute_tool을 사용하세요. 3) 사건 적용 판단: start_legal_research로 시작하고 각 응답의 next_step_guide를 따르세요. 조회·구조 검사는 법률 정답 인증이 아닙니다.';
let local;
function createLocalServer(instructions) {
  const server=new Server({name:'taxlab-legal-bridge',version:'2.5.0'},{capabilities:{tools:{}},instructions});
  server.setRequestHandler(ListToolsRequestSchema,async()=>await(await getRemote()).listTools(undefined,{timeout:20000}));
  // A lost response may already have committed a failure receipt. Do not replay.
  server.setRequestHandler(CallToolRequestSchema,async request=>{
    // Server retrieval: <=45s including child connection, then <=4s SDK cleanup;
    // allow authentication/network margin without automatically replaying writes.
    try{return await(await getRemote()).callTool(request.params,undefined,{timeout:60000,maxTotalTimeout:60000,resetTimeoutOnProgress:false});}
    catch{await remote?.close();remote=undefined;return {isError:true,content:[{type:'text',text:'Remote request failed. Check connection; for writes, query the existing receipt before retrying.'}]};}
  });
  server.onclose=()=>void close();
  return server;
}
async function close(){if(stopped)return;stopped=true;await remote?.close();await local?.close();}
process.once('SIGINT',()=>void close());process.once('SIGTERM',()=>void close());
try {
  if(process.argv.includes('--doctor')) {
    const health=await safeFetch(new URL('/health',origin),{headers,signal:AbortSignal.timeout(10000)});
    if(!health.ok) throw new Error('Health failed');
    const tools=await(await getRemote()).listTools(undefined,{timeout:15000});
    if(!tools.tools.some(t=>t.name==='search_law')) throw new Error('Catalog missing law tools');
    console.log(JSON.stringify({status:'ok',origin:origin.origin,tools:tools.tools.length}));await close();
  } else {
    const instructions=(await getRemote().then(c=>c.getInstructions()).catch(()=>undefined))||defaultInstructions;
    local=createLocalServer(instructions);
    await local.connect(new StdioServerTransport());
  }
} catch {console.error('Legal MCP connection failed. Verify HTTPS, authentication and installed package; no request was automatically replayed.');await close();process.exitCode=1;}
