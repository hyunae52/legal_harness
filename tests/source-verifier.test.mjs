import assert from 'node:assert/strict';
import test from 'node:test';
import {SourceVerifier} from '../dist/sourceVerifier.js';
import { digest } from '../dist/contracts.js';
import { getLawText } from '../node_modules/korean-law-mcp/build/tools/law-text.js';
import { lawCache } from '../node_modules/korean-law-mcp/build/lib/cache.js';

test('lookup-day changes keep raw hashes, effective transitions and quoted body dates distinct', async t => {
  let now = Date.parse('2026-12-19T12:00:00+09:00');
  t.mock.method(Date, 'now', () => now);
  let bodyDay = '20261218';
  const api = { getLawText: async () => JSON.stringify({ 법령: {
    기본정보: { 법령명_한글: '합성법', 공포일자: '20260101', 시행일자: '20261221' },
    조문: { 조문단위: { 조문번호: '1', 조문여부: '조문', 조문제목: '목적', 조문내용: '제1조(목적) 조회기준일 ' + bodyDay + ' 기준이다.' } },
  } }) };
  const verifier = new SourceVerifier(() => ({
    listTools: async () => ({}), close: async () => {},
    async callTool(_name, args) { lawCache.clear(); return { result: await getLawText(api, args) }; },
  }));
  t.after(() => { lawCache.clear(); return verifier.close(); });
  const read = () => verifier.check({ law_name: '합성법', law_id: '987650', article: '제1조' });
  const hashes = new Set();
  for (const changed of [null, false, true, false]) {
    const response = await read();
    assert.equal(response.source_access, 'available');
    assert.equal(response.content_hash, digest(response.current_result));
    assert.equal(response.previous_content_changed, changed);
    hashes.add(response.content_hash);
    now += 86_400_000;
  }
  assert.equal(hashes.size, 4);
  bodyDay = '20261220';
  assert.equal((await read()).previous_content_changed, true);
});

test('freshness check opens fresh upstream, preserves role dates, detects change and labels stale fallback',async()=>{
  let count=0,closed=0,fail=false,body='법령명: 근로기준법\n공포일: 20240101\n시행일: 20240101\nFixture',time=Date.parse('2026-09-19T00:00:00Z');
  const calls=[];
  const verifier=new SourceVerifier(()=>{count++;return {listTools:async()=>({server:{version:'4.13.0'}}),close:async()=>{closed++;},callTool:async(name,args)=>{
    calls.push({name,args});if(fail) throw Error('secret');return {result:{content:[{type:'text',text:name==='get_law_text'?body:'historical/addenda candidate'}]}};
  }};},()=>time);
  const input={law_name:'근로기준법',law_id:'001872',event_dates:{contract:'2024-02-01',transfer:'2025-03-01'}};
  const first=await verifier.check(input);assert.equal(first.source_access,'available');assert.equal(first.historical_observations.length,2);assert.equal(first.applicability,'unverified');
  assert.equal(calls[1].args.params.date,'2024-02-01');
  body+=' changed';const second=await verifier.check(input);assert.equal(second.previous_content_changed,true);assert.equal(count,2);assert.equal(closed,2);
  fail=true;time+=60000;const outage=await verifier.check(input);assert.equal(outage.source_access,'unavailable');assert.equal(outage.previous.age_seconds,60);assert.equal(outage.version_selection,'unresolved');
  time+=86_400_000;assert.equal((await verifier.check(input)).previous,null);
  await assert.rejects(verifier.check({...input,event_dates:{contract:'2024-02-30'}}));
});
test('oversized refresh replaces the change baseline and retires the old fallback', async t => {
  let version = 'A';
  const verifier = new SourceVerifier(() => ({
    listTools: async () => ({}), close: async () => {},
    async callTool(name) {
      if (version === 'offline') throw Error('fixture outage');
      const text = name === 'get_law_text'
        ? '법령명: 합성법\n시행일: 20240101\n' + (version === 'A' ? '가' : '나'.repeat(49500))
        : '다'.repeat(5500);
      return { result: { content: [{ type: 'text', text }] } };
    },
  }));
  t.after(() => verifier.close());
  const input = { law_id: '1', law_name: '합성법', event_dates: {
    contract: '2024-01-01', transfer: '2024-02-01', management_disposal: '2024-03-01', tax_period_start: '2024-04-01',
  } };
  const a = await verifier.check(input);
  assert.equal(a.previous_content_changed, null);
  version = 'B';
  const b = await verifier.check(input);
  assert.ok(Buffer.byteLength(JSON.stringify(b)) > 200_000);
  assert.equal(b.previous_content_changed, true);
  assert.equal((await verifier.check(input)).previous_content_changed, false);
  version = 'offline';
  assert.equal((await verifier.check(input)).previous, null);
  version = 'A';
  assert.equal((await verifier.check(input)).previous_content_changed, true);
  version = 'offline';
  assert.equal((await verifier.check(input)).previous.result.content_hash, a.content_hash);
});
test('wrong law identity and future effective dates do not become historical/current confirmation',async()=>{
  let law='Other',effective='20300101';
  const verifier=new SourceVerifier(()=>({listTools:async()=>({}),close:async()=>{},callTool:async()=>({result:{content:[{type:'text',text:`법령명: ${law}\n시행일: ${effective}`}]}})}));
  const input={law_name:'Expected',law_id:'1'};
  assert.equal((await verifier.check(input)).error_code,'SOURCE_IDENTITY_UNRESOLVED');
  law='Expected';assert.equal((await verifier.check(input)).version_selection,'future');
});
test('a hung source refresh has an overall deadline and shutdown prevents new children',async()=>{
  let closed=0,opened=0;
  const verifier=new SourceVerifier(()=>{opened++;return {listTools:()=>new Promise(()=>{}),callTool:async()=>{},close:async()=>{closed++;}};},()=>Date.now(),25);
  const input={law_name:'Fixture',law_id:'1'};
  const pending=verifier.check(input);
  await assert.rejects(verifier.check(input),e=>e.code==='SOURCE_REFRESH_CAPACITY');
  assert.equal((await pending).error_code,'SOURCE_REFRESH_TIMEOUT');assert.equal(closed,1);
  const next=verifier.check(input);await verifier.close();assert.equal((await next).error_code,'SOURCE_REFRESH_STOPPED');
  await assert.rejects(verifier.check(input),e=>e.code==='SOURCE_REFRESH_STOPPED');assert.equal(opened,2);
});
test('partial history failure retains current source and successful roles; dates use Korea midnight',async()=>{
  let hang=false;
  const verifier=new SourceVerifier(()=>({listTools:async()=>({}),close:async()=>{},callTool:async(name,args)=>{
    if(name==='get_law_text')return {result:{content:[{type:'text',text:'법령명: Fixture\n시행일: 20260920'}]}};
    if(args.params.date==='2024-01-01'){if(hang)return new Promise(()=>{});throw Error('history dependency failure');}
    return {result:{content:[{type:'text',text:'successful history'}]}};
  }}),()=>Date.parse('2026-09-19T15:00:00Z'),25);
  const input={law_name:'Fixture',law_id:'1',event_dates:{transfer:'2025-01-01',contract:'2024-01-01'}};
  for(hang of [false,true]) {
    const r=await verifier.check(input);assert.equal(r.source_access,'available');assert.equal(r.version_selection,'current_candidate');assert.equal(r.evaluation_timezone,'Asia/Seoul');
    assert.equal(r.historical_access,'partial');assert.equal(r.historical_observations[0].source_access,'available');assert.equal(r.historical_observations[1].source_access,'unavailable');assert.ok(r.current_result);
  }
});
test('effective date switches at Korea midnight, not UTC midnight',async()=>{
  let at=0;
  const verifier=new SourceVerifier(()=>({listTools:async()=>({}),close:async()=>{},callTool:async()=>({result:{content:[{type:'text',text:'법령명: Fixture\n시행일: 20260919'}]}})}),()=>at);
  for(const [time,expected] of [['2026-09-18T23:59:59+09:00','future'],['2026-09-19T00:00:00+09:00','current_candidate'],['2026-09-19T08:59:59+09:00','current_candidate'],['2026-09-19T09:00:00+09:00','current_candidate']]){
    at=Date.parse(time);assert.equal((await verifier.check({law_name:'Fixture',law_id:'1'})).version_selection,expected);
  }
});
