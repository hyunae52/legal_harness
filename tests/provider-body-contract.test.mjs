import assert from 'node:assert/strict';
import test from 'node:test';
import { getDecisionText } from 'korean-law-mcp/tools/unified-decisions';
import { getLawText } from 'korean-law-mcp/tools/law-text';
import { adaptResearchEvidence as adapt } from '../dist/researchEvidence.js';
import { identityFromDocument } from '../dist/researchIdentity.js';
import { SourceVerifier } from '../dist/sourceVerifier.js';
import { taxDocumentBody } from '../dist/taxDocumentBody.js';
import { coverageFixture, coveragePlan, providerResponse } from './fixtures/authority-provider.mjs';

// Exercise the installed renderers. Only the provider HTTP response is synthetic.
let serial = 883100;
async function decision(domain, fields) {
  const service = domain === 'tax_tribunal' ? 'SpecialDeccService' : domain === 'interpretation' ? 'ExpcService' : 'CgmExpcService';
  const args = { domain, id: String(++serial), full: true };
  const result = await getDecisionText({ fetchApi: async () => JSON.stringify({ [service]: fields }) }, args);
  assert.notEqual(result.isError, true);
  const e = adapt('get_decision_text', args, { result });
  for (const p of e.passages) assert.equal(result.content[0].text.slice(p.start, p.end), p.text);
  return { args, result, e };
}

test('the tribunal claim number and ruling date drive follow-ups, but an order alone cannot establish reasons', async t => {
  const fields = { 사건명: '합성 심판', 청구번호: '조심2023서1234', 의결일자: '20230620', 재결청: '조세심판원', 주문: '기각' };
  const read = extra => decision('tax_tribunal', { ...fields, ...extra });
  assert.equal((await read({})).e.body_scope, 'partial');
  const missing = await read({ 청구번호: '-', 재결요지: '【주문】\n사건번호: 인용한 사건' });
  assert.equal(missing.e.identity.document_number, null);
  assert.equal(missing.e.identity.status, 'unknown');
  assert.equal(missing.e.body_scope, 'partial');
  const { args, result, e } = await read({ 이유: '합성 심판 이유', 참조결정: '다른 결정', 관련법령: '별도 법령' });
  assert.equal(e.body_scope, 'body_returned');
  assert.equal(e.identity.document_number, fields.청구번호);
  assert.equal(e.identity.agency, fields.재결청);
  assert.equal(e.document_version, fields.의결일자);
  assert.deepEqual(e.passages.map(p => p.text.trim()), ['기각', '합성 심판 이유']);
  const f = coverageFixture((tool, input) => tool === 'get_decision_text' ? { result } : providerResponse(tool, input));
  t.after(() => f.service.close());
  const s = await f.finish(await f.api('research_legal_sources', await f.law(await f.start()), {
    issue_ids: ['case'], purpose: 'support', tool: 'get_decision_text', arguments: args,
  }));
  assert.deepEqual(s.coverage.preparation_gaps, []);
  assert.ok(f.calls.some(c => c.name === 'search_tax_decisions' && c.args.type === 'tribunal'
    && c.args.query === fields.청구번호 + ' 변경'));
});

for (const domain of ['interpretation', 'customs', 'mois']) {
  test(domain + ' separates the reply from the question and excludes source links', async () => {
    const fields = { 안건명: '합성 해석', 안건번호: '23-0123', 해석일자: '20230620', 해석기관명: '법제처',
      질의요지: '합성 질의', 관세법령정보포털원문링크: 'https://example.invalid/detail' };
    assert.equal((await decision(domain, fields)).e.body_scope, 'partial');
    const { e } = await decision(domain, { ...fields, 회답: '합성 회답' });
    assert.equal(e.identity.document_number, fields.안건번호);
    assert.equal(e.identity.kind, 'administrative_interpretation');
    assert.equal(e.document_version, fields.해석일자);
    assert.equal(e.body_scope, 'body_returned');
    assert.deepEqual(e.passages.map(p => p.text.trim()), [fields.질의요지, '합성 회답']);
    const compact = await decision(domain, { ...fields, 회답: '이전 ⋯ 중략 2,500자 (full=true로 전문 조회) ⋯ 이후' });
    assert.equal(compact.e.body_scope, 'partial');
  });
}

const article = (n, body) => ({ 조문번호: String(n), 조문여부: '조문', 조문제목: '합성', 조문내용: body });
async function law(units, jo) {
  const args = { mst: String(++serial), ...(jo ? { jo } : {}) };
  const result = await getLawText({ getLawText: async () => JSON.stringify({ 법령: {
    기본정보: { 법령명_한글: '합성법', 시행일자: '20200101' }, 조문: { 조문단위: units },
    부칙: { 부칙단위: { 부칙내용: ['부칙', '이 법은 공포일부터 시행한다.'] } },
  } }) }, args);
  assert.notEqual(result.isError, true);
  return { result, args, e: adapt('get_law_text', args, { result }) };
}

test('only the requested main article can be anchored, including numeric shorthand and branch codes', async () => {
  const first = article(1, '제1조(합성) 합성 일반 규정');
  const { result, e } = await law([first], '부칙 제1조');
  assert.match(result.content[0].text, /합성 일반 규정/); // The upstream converter actually requested the main law.
  assert.equal(e.error_code, 'CANDIDATE_DOCUMENT_MISMATCH');
  assert.deepEqual(e.passages, []);
  for (const article of ['부칙 제1조', '기타', '제1조, 제2조', '제1조의123', '000000']) {
    const refresh = adapt('check_legal_sources', { law_id: '1', article }, { current_result: result, source_access: 'available' });
    assert.equal(refresh.error_code, 'CANDIDATE_DOCUMENT_MISMATCH');
  }
  assert.deepEqual((await law([first], '1')).e.statute_anchor.articles, ['제1조']);
  for (const jo of ['제1조의2제3항', '000102']) {
    const branch = { ...article(1, '제1조의2(합성) 합성 가지조문'), 조문가지번호: '2' };
    assert.deepEqual((await law([branch], jo)).e.statute_anchor.articles, ['제1조의2']);
  }
});

test('an empty provision cannot absorb the next article, and an unnumbered statute cannot create a main-law anchor', async () => {
  const units = [article(1, ''), article(2, '제2조(합성) 별개 조문')];
  const broad = await law(units);
  assert.equal(broad.e.body_scope, 'discovery_only');
  assert.equal(broad.e.statute_anchor, undefined);
  const { e } = await law(units, '제2조');
  assert.deepEqual(e.statute_anchor.articles, ['제2조']);
  assert.deepEqual(e.passages.map(p => p.text), ['별개 조문']);
  const text = '이 영에서 정하는 합성 비율은 다음과 같다.';
  const { args, result, e: single } = await law([{ 조문번호: '0', 조문여부: '전문', 조문내용: text }]);
  assert.equal(single.body_scope, 'body_returned');
  assert.deepEqual(single.statute_lookup, { name: '합성법', addenda: false, mst: args.mst });
  assert.equal(single.statute_anchor, undefined);
  assert.deepEqual(single.passages.map(p => p.text), [text]);
  const [p] = single.passages;
  assert.equal(result.content[0].text.slice(p.start, p.end), text);
  for (const hint of ['[NOT_FOUND] 조문을 찾지 못했습니다.', '부칙 1건: get_law_text()']) {
    const response = { result: { content: [{ type: 'text', text: '법령명: 합성법\n시행일: 20200101\n\n' + hint }] } };
    assert.equal(adapt('get_law_text', args, response).body_scope, 'unknown');
  }
});

test('a reference on the first line of an article remains body text in single and multi-article reads', async () => {
  for (const reference of ['제119조 각 호의 어느 하나에 해당하는 경우', '제119조 이하에서 정하는 사항', '제121조 각 호의 어느 하나에 해당하는 경우']) {
    const body = reference + '\n1. 합성 첫 호';
    const first = article(120, '제120조 ' + body);
    for (const jo of ['제120조', undefined]) {
      const { e } = await law([first, article(121, '제121조(합성) 다음 조문')], jo);
      assert.equal(e.passages[0].article, '제120조');
      assert.equal(e.passages[0].text, body);
      assert.deepEqual(e.statute_anchor.articles, jo ? ['제120조'] : ['제120조', '제121조']);
    }
  }
});

test('empty and context-only tax documents retain the same scope from transport through receipts', () => {
  for (const local of [false, true]) {
    const tool = local ? 'lookup_local_tax_document' : 'get_tax_document';
    const read = (doc, args = {}) => {
      const { scope } = taxDocumentBody(doc, args, local);
      const e = adapt(tool, args, { result: { structuredContent: { document: doc },
        _meta: { 'legal-harness/taxlaw': { body_scope: scope } } } });
      return [scope, e.error_code ?? e.body_scope];
    };
    assert.deepEqual(read({}), ['unavailable', 'DETAIL_NOT_AVAILABLE']);
    assert.deepEqual(read({}, { include_full_text: false }), ['partial', 'partial']);
    for (const field of ['facts', 'question', 'claimantView', 'agencyView', 'relatedLawsText']) {
      assert.deepEqual(read({ [field]: '합성 참고자료' }), ['partial', 'partial']);
    }
    for (const field of ['answer', 'reasoning', 'conclusion', 'fullText', ...(local ? ['body'] : [])]) {
      assert.deepEqual(read({ [field]: '합성 본문' }), ['provided', 'body_returned']);
    }
  }
});

test('a question cannot justify removing a fact even when upstream metadata claims the full document', async t => {
  const document = { ntstDcmId: '123456789012345678', productionDate: '20250101', documentType: '질의회신',
    issuingAgency: '국세청', documentNumber: '가-1', question: '합성 질의만 있습니다.' };
  const plan = coveragePlan();
  plan.facts.push({ id: 'unclassified', description: '등록 사실', status: 'unknown', value: null, source: '' });
  plan.issues[0].required_fact_ids.push('unclassified');
  const f = coverageFixture(() => ({ result: { structuredContent: { document },
    _meta: { 'legal-harness/taxlaw': { body_scope: 'provided' } } } }));
  t.after(() => f.service.close());
  const s = await f.api('research_legal_sources', await f.start(plan), { issue_ids: ['case'], purpose: 'context',
    tool: 'get_tax_document', arguments: { ntst_dcm_id: document.ntstDcmId } });
  const [e] = s.evidence, [p] = e.passages, r = s.requirements.find(x => x.target.id === 'unclassified');
  await assert.rejects(() => f.api('update_legal_research', s, { requirement_assessments: [{
    requirement_id: r.requirement_id, status: 'not_required_for_question', reason: '합성 검토',
    basis: { kind: 'source', version: e.document_version, citation: { evidence_id: e.evidence_id,
      passage_id: p.passage_id, quote: p.text, relation: 'direct', reason: '합성 판정' } },
  }] }), { code: 'REQUIREMENT_SOURCE_INCOMPLETE' });
});

test('missing public numbers and invalid header dates never become verified metadata', async t => {
  for (const documentNumber of ['N/A', '-', '없음', '해당 없음']) {
    assert.equal(identityFromDocument({ documentNumber }, 'nts', 'tax_document').document_number, null);
  }
  const text = '법령명: 합성법\r\n공포일: 20250229\r\n시행일: 00000000\r\n\r\n제1조 합성\r\n시행일: 20240229';
  const result = { content: [{ type: 'text', text }] };
  const verifier = new SourceVerifier(() => ({
    listTools: async () => ({}), close: async () => {}, callTool: async () => ({ result }),
  }));
  t.after(() => verifier.close());
  const checked = await verifier.check({ law_name: '합성법', law_id: '100' });
  assert.equal(checked.source.effective_date, null);
  assert.equal(checked.source.promulgation_date, null);
  assert.equal(checked.version_selection, 'unresolved');
  assert.equal(adapt('get_law_text', { lawId: '100' }, { result }).document_version, 'unknown');
  const invalid = await verifier.check({ law_name: '합성법', law_id: '100', article: '부칙 제1조' });
  assert.equal(invalid.source_access, 'unavailable');
  assert.equal(invalid.error_code, 'SOURCE_IDENTITY_UNRESOLVED');
});
