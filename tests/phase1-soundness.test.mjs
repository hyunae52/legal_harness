import assert from 'node:assert/strict';
import test from 'node:test';
import { getLawText } from 'korean-law-mcp/tools/law-text';
import { searchLaw } from 'korean-law-mcp/tools/search';
import { detectMemoryLimitBytes, readMemoryUsageBytes } from '../dist/resourceBudgets.js';
import { adaptResearchEvidence } from '../dist/researchEvidence.js';
import { observeSearch } from '../dist/researchSearch.js';
import { candidateRead, researchCoverage } from '../dist/researchCoverage.js';
import { coverageActor, coverageFixture, coveragePlan, coverageReview, providerResponse } from './fixtures/authority-provider.mjs';

test('systemd /proc/self/cgroup subpath detects unit MemoryMax and memory.current', () => {
  const files = {
    '/proc/self/cgroup': '0::/system.slice/legal-harness-a.service\n',
    '/sys/fs/cgroup/memory.max': 'max\n',
    '/sys/fs/cgroup/system.slice/legal-harness-a.service/memory.max': String(640 * 1024 * 1024) + '\n',
    '/sys/fs/cgroup/memory.current': String(500 * 1024 * 1024) + '\n',
    '/sys/fs/cgroup/system.slice/legal-harness-a.service/memory.current': String(120 * 1024 * 1024) + '\n',
  };
  const read = p => files[p] ?? null;
  assert.equal(detectMemoryLimitBytes(read, () => 1024 * 1024 * 1024), 640 * 1024 * 1024);
  assert.equal(readMemoryUsageBytes(read, () => 90 * 1024 * 1024), 120 * 1024 * 1024);
});

test('M-P1-1 (F02): invalidated source-withdrawn requirement reverts to unmapped and blocks review', async t => {
  let docDate = '2025-01-02';
  const id = '123456789012345678';
  const ruling = () => ({ ntstDcmId: id, documentType: '질의회신', authorityLevel: 'nts_ruling', issuingAgency: '국세청',
    documentNumber: '서면-2025-법규-0001', productionDate: docDate, title: '합성 해석', answer: '등록 불필요 본문.' });
  const f = coverageFixture((tool, args) => {
    if (tool === 'search_tax_interpretations') return { result: { structuredContent: { total: 1, page: 1, limit: 20, items: [ruling()] } } };
    if (tool === 'get_tax_document') return { result: { structuredContent: { document: ruling() } } };
    return providerResponse(tool, args);
  });
  t.after(() => f.service.close());
  const plan = coveragePlan();
  plan.facts.push({ id: 'prior', description: '사전 신고 여부', status: 'unknown', value: null, source: '' });
  plan.issues[0].required_fact_ids.push('prior');
  let s = await f.start(plan);
  const reqId = s.requirements.find(r => r.target.id === 'prior').requirement_id;
  // Drop the requirement from the plan -> unmapped.
  const dropped = coveragePlan();
  s = await f.api('update_legal_research', s, { plan: dropped });
  assert.equal(s.requirements.find(r => r.requirement_id === reqId).scope_status, 'unmapped');
  s = await f.finish(await f.law(s));
  const oldDoc = s.evidence.find(e => e.tool === 'get_tax_document');
  const p = oldDoc.passages[0];
  // Waive the unmapped requirement using the old ruling -> withdrawn.
  s = await f.api('update_legal_research', s, { requirement_assessments: [{
    requirement_id: reqId, status: 'not_required_for_question', scope_issue_id: 'case', reason: '해석례 근거 철회',
    basis: { kind: 'source', version: oldDoc.document_version, citation: { evidence_id: oldDoc.evidence_id,
      passage_id: p.passage_id, quote: p.text, relation: 'direct', reason: '원문' } },
  }] });
  assert.equal(s.requirements.find(r => r.requirement_id === reqId).scope_status, 'withdrawn');
  // Now the confirmed search corrects the ruling's date, invalidating oldDoc!
  docDate = '2025-06-02';
  const searchArgs = { query: '요건', law: '소득세법', article: '제1조', type: 'all', page: 1, limit: 20, sort: 'latest' };
  s = await f.api('research_legal_sources', s, { issue_ids: ['case'], purpose: 'context', tool: 'search_tax_interpretations', arguments: searchArgs });
  const cand = s.coverage.candidates.find(c => c.key === 'nts:tax_document:' + id);
  s = await f.api('research_legal_sources', s, { issue_ids: ['case'], purpose: 'context', tool: 'get_tax_document',
    arguments: { ntst_dcm_id: id, include_full_text: true, detail: 'full', body_limit: 200000 }, candidate_id: cand.candidate_id });
  s = await f.finish(s);
  const freshDoc = s.evidence.findLast(e => e.tool === 'get_tax_document');
  assert.notEqual(freshDoc.evidence_id, oldDoc.evidence_id);
  const reviewInput = coverageReview(s);
  reviewInput.analysis[0].legal_basis.authorities = [{
    evidence_id: freshDoc.evidence_id, kind: 'administrative_interpretation', disposition: 'applied',
    law_version_relation: 'same_rule', statute_evidence_ids: [reviewInput.analysis[0].legal_basis.statutes[0].citation.evidence_id],
    reason: '최신 해석', subsequent_review: { status: 'addressed', search_attempt_ids: s.coverage.obligations.filter(o => o.purpose === 'subsequent').flatMap(o => o.attempt_ids), citations: [], reason: '없음' },
  }];
  const reviewed = await f.service.run('review_legal_reasoning', coverageActor, reviewInput);
  assert.equal(reviewed.question_scope_complete, false, 'invalidated withdrawn requirement must block completion');
  assert.ok(reviewed.findings.some(x => x.code === 'REQUIREMENT_SCOPE_UNRESOLVED'), 'must surface REQUIREMENT_SCOPE_UNRESOLVED');
});

test('M-P1-12b: v2 review does not reject surviving issue fact when dropped issue withdrew its copy of the same fact', async t => {
  const f = coverageFixture(undefined, { reasoningV2Enabled: true });
  t.after(() => f.service.close());
  const plan = coveragePlan();
  plan.issues.push({ id: 'extra', question: '삭제 예정 쟁점', required_fact_ids: ['known'], required_date_roles: [] });
  plan.scope_review.tracks.push({ id: 't2', party: '납세자', legal_question: '삭제 예정 쟁점',
    factual_anchor_ids: ['known'], relation: 'requested', blocks_track_ids: [], issue_id: 'extra', lifecycle: 'active' });
  let s = await f.start(plan);
  const extraReqId = s.requirements.find(r => r.issue_id === 'extra' && r.target.id === 'known').requirement_id;
  // Drop extra issue, keeping case issue which still requires 'known'.
  s = await f.api('update_legal_research', s, { plan: coveragePlan() });
  s = await f.finish(await f.law(s));
  const law = s.evidence.find(e => e.tool === 'get_law_text');
  const p = law.passages[0];
  // Withdraw dropped extra's unmapped requirement under surviving 'case' scope.
  s = await f.api('update_legal_research', s, { requirement_assessments: [{
    requirement_id: extraReqId, status: 'not_required_for_question', scope_issue_id: 'case', reason: '쟁점 제외',
    basis: { kind: 'source', version: law.document_version, citation: { evidence_id: law.evidence_id,
      passage_id: p.passage_id, quote: p.text, relation: 'direct', reason: '원문' } },
  }] });
  const input = coverageReview(s);
  input.reasoning_contract_version = 2;
  const citation = input.analysis[0].claims[0].citations[0];
  const counterAttempts = s.coverage.obligations.filter(o => o.purpose === 'counter').flatMap(o => o.attempt_ids);
  input.analysis[0].legal_tests = [{ id: 't1', proposition: '요건 충족', kind: 'prerequisite', citations: [citation], version: law.document_version, date_roles: [] }];
  input.analysis[0].excluded_tests = [];
  input.analysis[0].authority_conflicts = [];
  input.analysis[0].strongest_opposition = { status: 'none_observed', reason: '반례 없음', search_attempt_ids: counterAttempts };
  input.analysis[0].claims[0].test_expression = { test_id: 't1' };
  input.analysis[0].claims[0].test_result = 'satisfied';
  input.analysis[0].claims[0].application = [{ test_id: 't1', fact_ids: ['known'], date_roles: [], citations: [citation], finding: 'satisfied', application_reason: '충족' }];
  input.answer_blocks = [{ id: 'b1', issue_id: 'case', kind: 'claim', text: input.draft_answer, claim_ids: ['claim'], test_ids: ['t1'], citations: [citation] }];
  const reviewed = await f.service.run('review_legal_reasoning', coverageActor, input);
  assert.ok(!reviewed.findings.some(x => x.code === 'ELEMENT_EXCLUDED_REQUIREMENT_USED'),
    'withdrawn requirement from dropped issue must not forbid active fact on surviving issue: ' + JSON.stringify(reviewed.findings));
});

test('M-P1-2: search_law partial matches (시행령/시행규칙) are not promoted to primary amendment candidates', async t => {
  const f = coverageFixture((tool, args) => {
    if (tool === 'search_law') {
      return { result: { content: [{ type: 'text', text:
        '검색 결과 (총 2건, display=50 적용):\n\n📍 정확매칭 (1건):\n' +
        '1. 소득세법 [현행]\n   - 법령ID: 100\n   - MST: 200\n   - 공포일: 20200101 / 시행일: 20200101\n   - 구분: 법률\n\n' +
        '📂 부분매칭 (1건 중 1건 표시):\n' +
        '2. 소득세법 시행령 [현행]\n   - 법령ID: 101\n   - MST: 201\n   - 공포일: 20200101 / 시행일: 20200101\n   - 구분: 대통령령\n' }] } };
    }
    if (tool === 'get_law_text' && args.mst === '201') {
      return { result: { content: [{ type: 'text', text: '법령명: 소득세법 시행령\n시행일: 20200101\n\n목차 (총 250개 조문)' }] } };
    }
    return providerResponse(tool, args);
  });
  t.after(() => f.service.close());
  const s = await f.finish(await f.law(await f.start()));
  const decree = s.coverage.candidates.find(c => c.statute?.mst === '201');
  assert.ok(decree, 'partial match may stay in ledger for discovery');
  assert.equal(decree.discovery_role, 'exploratory', 'partial match must NOT be promoted to primary amendment candidate');
  assert.equal((await f.service.run('review_legal_reasoning', coverageActor, coverageReview(s))).status, 'structurally_complete');
});

test('M-P1-3 (F03): search_law upcoming enactments are tracked and truncated upcoming notes prevent complete coverage', async () => {
  const makeXml = items => `<LawSearch><totalCnt>${items.length}</totalCnt>${items.map(i =>
    `<law><법령일련번호>${i.mst}</법령일련번호><법령명한글>${i.name}</법령명한글><법령ID>${i.lawId}</법령ID>` +
    `<공포일자>20261201</공포일자><공포번호>20001</공포번호><제개정구분명>일부개정</제개정구분명>` +
    `<법령구분명>법률</법령구분명><시행일자>${i.eff}</시행일자><현행연혁코드>${i.status}</현행연혁코드></law>`).join('')}</LawSearch>`;
  const currentXmlA = makeXml([{ mst: '200', lawId: '100', name: '합성세법A', eff: '20200101', status: '현행' }]);
  // Case A: 2 visible upcoming enactments -> parsed as upcoming statute hits (not silently dropped!)
  const twoUpcoming = makeXml([
    { mst: '201', lawId: '100', name: '합성세법A', eff: '20270101', status: '시행예정' },
    { mst: '202', lawId: '100', name: '합성세법A', eff: '20270201', status: '시행예정' },
  ]);
  const res2 = await searchLaw({ searchLaw: async (_q, _k, _d, target) => target === 'eflaw' ? twoUpcoming : currentXmlA }, { query: '합성세법A', display: 50 });
  const obs2 = observeSearch('search_law', { query: '합성세법A', display: 50 }, { result: res2 });
  assert.equal(obs2.status, 'complete');
  assert.deepEqual(obs2.hits.map(h => h.statute?.mst), ['200', '201', '202']);
  assert.equal(obs2.hits[1].statute?.effective_date, '20270101');
  assert.equal(obs2.hits[1].statute?.upcoming, true);

  // Case B: 6 upcoming enactments -> renderer truncates with '…외 1건 더 있음' -> must stay partial!
  const currentXmlB = makeXml([{ mst: '300', lawId: '101', name: '합성세법B', eff: '20200101', status: '현행' }]);
  const sixUpcoming = makeXml([1, 2, 3, 4, 5, 6].map(n => ({ mst: String(300 + n), lawId: '101', name: '합성세법B', eff: `20270${n}01`, status: '시행예정' })));
  const res6 = await searchLaw({ searchLaw: async (_q, _k, _d, target) => target === 'eflaw' ? sixUpcoming : currentXmlB }, { query: '합성세법B', display: 50 });
  const obs6 = observeSearch('search_law', { query: '합성세법B', display: 50 }, { result: res6 });
  assert.equal(obs6.status, 'partial', 'truncated upcoming enactments must not mark search_law complete');

  // Case C: promoted upcoming enactment requests get_law_text with efYd (required by MOLEG API for upcoming laws).
  const f = coverageFixture((tool, args) => {
    if (tool === 'search_law') {
      return { result: { content: [{ type: 'text', text:
        '검색 결과 (총 1건):\n\n1. 소득세법 [현행]\n   - 법령ID: 100\n   - MST: 200\n   - 공포일: 20200101 / 시행일: 20200101\n   - 구분: 법률\n\n' +
        '🔜 「소득세법」 개정 시행예정 (일부개정, 2026-12-01 공포 제20001호, 시행 2027-01-01) — 시행예정본 조문: get_law_text(mst="201", efYd="20270101")\n' }] } };
    }
    if (tool === 'get_law_text' && args.mst === '201') {
      assert.equal(args.efYd, '20270101', 'upcoming enactment body read must pass efYd');
      return { result: { content: [{ type: 'text', text: '법령명: 소득세법\n시행일: 20270101\n\n제1조(목적)\n2027 개정 본문.' }] } };
    }
    return providerResponse(tool, args);
  });
  let s = await f.finish(await f.law(await f.start()));
  f.service.close();
  assert.ok(s.evidence.some(e => e.tool === 'get_law_text' && e.document_id === '201' && e.document_version === '20270101'),
    'upcoming enactment must be fetched with efYd and recorded as version 20270101');
});

test('M-P1-10 (F04): changed effective_date on same law_id + MST flags conflict and blocks stale version review', async t => {
  let eff = '20200101';
  const f = coverageFixture((tool, args) => {
    if (tool === 'search_law') {
      return { result: { content: [{ type: 'text', text:
        `검색 결과 (총 1건):\n\n1. 소득세법 [현행]\n   - 법령ID: 100\n   - MST: 200\n   - 공포일: ${eff} / 시행일: ${eff}\n   - 구분: 법률\n` }] } };
    }
    return providerResponse(tool, args);
  });
  t.after(() => f.service.close());
  let s = await f.finish(await f.law(await f.start()));
  assert.equal((await f.service.run('review_legal_reasoning', coverageActor, coverageReview(s))).status, 'structurally_complete');
  // Provider later returns a different effective_date for the exact same law_id=100, MST=200.
  eff = '20260101';
  s = await f.api('research_legal_sources', s, { issue_ids: ['case'], purpose: 'timing', tool: 'search_law', arguments: { query: '소득세법', display: 50 } });
  const reviewed = await f.service.run('review_legal_reasoning', coverageActor, coverageReview(s));
  assert.notEqual(reviewed.status, 'structurally_complete', 'stale effective_date must not pass review after MST effective_date conflict');
});

test('M-P1-4 (F05): article heading ending with date period cannot merge article 2 body into article 1', async () => {
  const args = { mst: '879901' };
  const result = await getLawText({ getLawText: async () => JSON.stringify({ 법령: {
    기본정보: { 법령명_한글: '합성법', 시행일자: '20250101' },
    조문: { 조문단위: [
      { 조문번호: '1', 조문여부: '조문', 조문제목: '목적', 조문내용: '제1조(목적) 첫 조문의 합성 본문.' },
      { 조문번호: '2', 조문여부: '조문', 조문제목: '적용례 2025. 1. 1.', 조문내용: '제2조(적용례 2025. 1. 1.) 이 규정의 합성 본문으로 취득을 인정한다.' },
    ] },
  } }) }, args);
  const e = adaptResearchEvidence('get_law_text', args, { result });
  const art1 = e.passages.find(p => p.article === '제1조');
  assert.ok(!art1?.text.includes('이 규정의 합성 본문으로 취득을 인정한다.'),
    'article 2 body must never be attributed to article 1 passage');
});

test('M-P1-5 & M-P1-8: non-statute candidateRead scopes by issue and bodyReplacement resolves per-issue / expanded retries', async t => {
  const id = '123456789012345678';
  const doc = { ntstDcmId: id, documentType: '질의회신', authorityLevel: 'nts_ruling', issuingAgency: '국세청',
    documentNumber: '서면-2025-법규-0002', productionDate: '2025-01-01', title: '합성 해석', answer: '본문.' };
  let failOnce = true;
  const f = coverageFixture((tool, args) => {
    if (tool === 'search_tax_interpretations') return { result: { structuredContent: { total: 1, page: 1, limit: 20, items: [doc] } } };
    if (tool === 'get_tax_document') {
      if (failOnce) { failOnce = false; throw new Error('synthetic timeout'); }
      return { result: { structuredContent: { document: doc } } };
    }
    return providerResponse(tool, args);
  });
  t.after(() => f.service.close());
  const plan = coveragePlan();
  plan.issues.push({ ...plan.issues[0], id: 'extra', question: '둘째 쟁점' });
  let s = await f.start(plan);
  s = await f.api('research_legal_sources', s, { issue_ids: ['case', 'extra'], purpose: 'timing', tool: 'get_law_text', arguments: { lawId: '100', jo: '제1조' } });
  const searchArgs = { query: '요건', law: '소득세법', article: '제1조', type: 'all', page: 1, limit: 20, sort: 'latest' };
  s = await f.api('research_legal_sources', s, { issue_ids: ['case', 'extra'], purpose: 'context', tool: 'search_tax_interpretations', arguments: searchArgs });
  const cand = s.coverage.candidates.find(c => c.key === 'nts:tax_document:' + id);
  // Grouped body read fails once.
  s = await f.api('research_legal_sources', s, { issue_ids: ['case', 'extra'], purpose: 'context', tool: 'get_tax_document',
    arguments: { ntst_dcm_id: id, include_full_text: true, detail: 'full', body_limit: 200000 }, candidate_id: cand.candidate_id });
  assert.equal(s.coverage.incomplete_attempts.length, 1);
  // Retry only 'case' -> 'extra' must STILL be missing in candidateRead AND in incomplete_attempts!
  s = await f.api('research_legal_sources', s, { issue_ids: ['case'], purpose: 'context', tool: 'get_tax_document',
    arguments: { ntst_dcm_id: id, include_full_text: true, detail: 'full', body_limit: 200000 }, candidate_id: cand.candidate_id });
  const readAfterCase = candidateRead(s.coverage.candidates.find(c => c.key === cand.key), s.evidence, ['case', 'extra']);
  assert.deepEqual(readAfterCase.missing.get(undefined), ['extra'], 'non-statute candidateRead must require issueB coverage');
  assert.deepEqual(s.coverage.incomplete_attempts.map(a => a.issue_ids), [['extra']], 'per-issue retry must resolve case while keeping extra');
  // Retry 'extra' separately -> resolves completely!
  s = await f.api('research_legal_sources', s, { issue_ids: ['extra'], purpose: 'context', tool: 'get_tax_document',
    arguments: { ntst_dcm_id: id, include_full_text: true, detail: 'full', body_limit: 200000 }, candidate_id: cand.candidate_id });
  assert.deepEqual(s.coverage.incomplete_attempts, []);
});

test('M-P1-9 (F07): superseded counter body does not trap review in COUNTER_NOT_ADDRESSED catch-22', async t => {
  let docDate = '2025-01-02';
  const id = '123456789012345679';
  const ruling = () => ({ ntstDcmId: id, documentType: '질의회신', authorityLevel: 'nts_ruling', issuingAgency: '국세청',
    documentNumber: '서면-2025-법규-0003', productionDate: docDate, title: '합성 반대', answer: '반대 논지 본문.' });
  const f = coverageFixture((tool, args) => {
    if (tool === 'search_tax_interpretations') return { result: { structuredContent: { total: 1, page: 1, limit: 20, items: [ruling()] } } };
    if (tool === 'get_tax_document') return { result: { structuredContent: { document: ruling() } } };
    return providerResponse(tool, args);
  });
  t.after(() => f.service.close());
  let s = await f.law(await f.start());
  s = await f.api('research_legal_sources', s, { issue_ids: ['case'], purpose: 'counter', tool: 'get_tax_document',
    arguments: { ntst_dcm_id: id, include_full_text: true, detail: 'full', body_limit: 200000 } });
  const oldCounter = s.evidence.find(e => e.tool === 'get_tax_document');
  // Listing establishes newer date -> oldCounter now conflicts with candidate.
  docDate = '2025-06-02';
  s = await f.finish(s);
  const fresh = s.evidence.findLast(e => e.tool === 'get_tax_document');
  assert.notEqual(fresh.evidence_id, oldCounter.evidence_id);
  const input = coverageReview(s);
  input.analysis[0].legal_basis.authorities = [{
    evidence_id: fresh.evidence_id, kind: 'administrative_interpretation', disposition: 'applied',
    law_version_relation: 'same_rule', statute_evidence_ids: [input.analysis[0].legal_basis.statutes[0].citation.evidence_id],
    reason: '최신본 반영', subsequent_review: { status: 'addressed', search_attempt_ids: s.coverage.obligations.filter(o => o.purpose === 'subsequent').flatMap(o => o.attempt_ids), citations: [], reason: '없음' },
  }];
  const reviewed = await f.service.run('review_legal_reasoning', coverageActor, input);
  assert.ok(!reviewed.findings.some(x => x.code === 'COUNTER_NOT_ADDRESSED' && x.detail === oldCounter.evidence_id),
    'conflicting superseded counter body must not force COUNTER_NOT_ADDRESSED: ' + JSON.stringify(reviewed.findings));
});

test('M-P1-11 (F06): scopeCompletion rejects a document whose own identity.status is conflict', async t => {
  const badDoc = { ntstDcmId: '123456789012345680', documentType: '질의회신', authorityLevel: 'nts_ruling',
    issuingAgency: '대법원', documentNumber: '서면-2025-법규-0004', productionDate: '2025-01-01', title: '충돌 문서', answer: '충돌 본문.' };
  const f = coverageFixture((tool, args) => {
    if (tool === 'get_tax_document') return { result: { structuredContent: { document: badDoc } } };
    return providerResponse(tool, args);
  });
  t.after(() => f.service.close());
  let s = await f.law(await f.start());
  s = await f.api('research_legal_sources', s, { issue_ids: ['case'], purpose: 'context', tool: 'get_tax_document',
    arguments: { ntst_dcm_id: badDoc.ntstDcmId, include_full_text: true, detail: 'full', body_limit: 200000 } });
  s = await f.finish(s);
  const conflictReceipt = s.evidence.find(e => e.tool === 'get_tax_document');
  assert.equal(conflictReceipt.identity.status, 'conflict');
  const input = coverageReview(s);
  // Use the self-conflicting receipt as the sole evidence for the scope track.
  input.scope_assessments[0].evidence_ids = [conflictReceipt.evidence_id];
  const reviewed = await f.service.run('review_legal_reasoning', coverageActor, input);
  assert.equal(reviewed.question_scope_complete, false, 'identity.status===conflict receipt must not close question scope');
  assert.ok(reviewed.findings.some(f => f.code === 'SCOPE_BASIS_INVALID' && f.detail.includes('evidence_identity_conflict:')),
    'must explicitly report evidence_identity_conflict: ' + JSON.stringify(reviewed.findings));
});
