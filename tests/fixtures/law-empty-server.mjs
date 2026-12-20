// Real pinned Law parser/registry over stdio; every upstream HTTP response is offline.
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { LawApiClient } from 'korean-law-mcp/lib/api-client';
import { readFile } from 'node:fs/promises';

const entry = import.meta.resolve('korean-law-mcp');
const { registerTools } = await import(new URL('./tool-registry.js', entry));
const { version } = JSON.parse(await readFile(new URL('../package.json', entry), 'utf8'));
globalThis.fetch = async input => {
  const url = new URL(String(input)), query = url.searchParams.get('query');
  if (!url.pathname.endsWith('/lawSearch.do')) throw Error('Unexpected offline fixture endpoint');
  const root = { prec: 'PrecSearch', expc: 'Expc', detc: 'DetcSearch' }[url.searchParams.get('target')] ?? 'Decc';
  const body = query === 'fixtureauth' ? JSON.stringify({ Response: { result: '사용자 정보 검증에 실패하였습니다.' } })
    : query === 'fixturemissing' ? '<Wrong/>'
    : `<${root}><totalCnt>0</totalCnt><page>${url.searchParams.get('page') ?? '1'}</page></${root}>`;
  return new Response(body, { status: 200 });
};
const server = new Server({ name: 'korean-law', version }, { capabilities: { tools: {} } });
registerTools(server, new LawApiClient({ apiKey: 'offline-fixture' }));
await server.connect(new StdioServerTransport());
