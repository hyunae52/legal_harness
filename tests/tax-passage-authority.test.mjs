import assert from 'node:assert/strict';
import test from 'node:test';
import { isContextPassage } from '../dist/researchBodyPolicy.js';
import { checkFeedbackCitations } from '../dist/reasoningReviewState.js';
import { adaptResearchEvidence } from '../dist/researchEvidence.js';
import { splitDocument, verifyManifest } from '../dist/researchStorage.js';
import { digest } from '../dist/contracts.js';
import { effectiveRequirements } from '../dist/researchRequirements.js';
import { inspectResearch } from '../dist/researchReview.js';
import { coverageFixture, coveragePlan, coverageReview, providerResponse } from './fixtures/authority-provider.mjs';

const document = {
  kind: 'interpretation', documentType: '행정안전부 유권해석', documentId: '60098758',
  documentNumber: '합성부서-1173', registrationDate: '2026-04-06',
  question: '종전 회신을 인용합니다. “취득 사실은 확인하지 않아도 됩니다.” 이번에도 같습니까?',
  claimantView: '신청인은 확인할 필요가 없다고 주장한다.',
  agencyView: '처분청은 추가 서류가 필요하다고 주장한다.',
  answer: '이 사안에서는 취득 사실을 확인하되 별도 서류는 요구하지 않습니다.',
};

const adapt = (name, document) => adaptResearchEvidence(name, {}, { result: { structuredContent: { document } } });

test('an aggregate consisting only of the question is partial and cannot create a complete OLTA snapshot', () => {
  for (const question of [document.question, '취득세']) {
    const e = adapt('lookup_local_tax_document', { ...document, question, answer: undefined, body: question });
    assert.equal(e.body_scope, 'partial');
    assert.ok(e.passages.every(p => isContextPassage(p)));
    assert.equal(e.document_version, 'unknown');
  }
});

test('a repeated short OLTA label does not turn agency sentences into context', async t => {
  const answer = '취득세의 과세표준은 실제 취득가액을 기준으로 구분합니다.';
  const body = '취득세\n' + '취득세를 구분합니다. '.repeat(36) + answer;
  const { e, cite, inspect } = await mixed(t, {
    ...document, preamble: '취득세', relatedLawsText: '구분', answer: undefined, body,
  });
  assert.match(e.document_version, /^olta:snapshot:/);
  const result = inspect([{ ...cite('body'), quote: answer }]);
  assert.deepEqual(result.citation_checks.find(item => item.claim_id === 'claim').errors, []);
  const p = e.passages.find(item => item.field === 'document.body');
  assert.deepEqual(p.context_ranges, [[0, '취득세'.length]]);
});

test('context range limits leave unquoted OLTA text available', () => {
  const question = '이 신청서에 적힌 확인 내용을 다시 검토해 주시겠습니까?';
  const answer = '기관은 추가 신청이 필요하다고 판단했습니다.';
  const body = (question + '\n---\n').repeat(35) + answer;
  const e = adapt('lookup_local_tax_document', { ...document, question, answer: undefined, body });
  const p = e.passages.find(item => item.field === 'document.body');
  assert.equal(e.body_scope, 'body_returned');
  assert.ok(isContextPassage(p, question));
  assert.ok(!isContextPassage(p, answer));
});

test('short substantive party statements stay contextual inside a labelled aggregate line', () => {
  const claimantView = '면제가 타당함.';
  const body = '당사자 주장: ' + claimantView + '\n기관 회신: ' + document.answer;
  const e = adapt('lookup_local_tax_document', { ...document, claimantView, body });
  const aggregate = e.passages.find(p => p.field === 'document.body');
  assert.ok(isContextPassage(aggregate, claimantView));
  assert.ok(!isContextPassage(aggregate, document.answer));
});

test('an NTS answer also present in fullText retains a passage for the agency quote', () => {
  const phrase = '신고 전에 취득 시점을 확인해야 합니다.';
  const question = '신청인이 앞선 답변을 인용했습니다. ' + phrase + ' 이번에도 같은가요?';
  const answer = '이 사건에 대해 회신합니다. ' + phrase;
  const fullText = question + '\n' + answer;
  const doc = { ntstDcmId: '123456789012345678', productionDate: '2026-04-06', question, fullText };
  const reference = adapt('get_tax_document', doc).passages.find(p => p.field === 'document.fullText');
  const e = adapt('get_tax_document', { ...doc, answer });
  const aggregate = e.passages.find(p => p.field === 'document.fullText');
  const reply = e.passages.find(p => p.field === 'document.answer');
  assert.equal(aggregate.passage_id, reference.passage_id);
  assert.equal(aggregate.hash, reference.hash);
  assert.ok(isContextPassage(aggregate, phrase));
  assert.equal(reply.text, answer);
  assert.ok(!isContextPassage(reply, phrase));
});

test('combined text keeps original offsets and context through chunk storage, including the NTS fullText alias', () => {
  const question = '인용된 질의 내용입니다.'.repeat(600);
  const body = question + '\n' + document.answer;
  for (const [tool, field] of [['lookup_local_tax_document', 'body'], ['get_tax_document', 'fullText']]) {
    const e = adapt(tool, { ...document, ntstDcmId: '123456789012345678', question, [field]: body });
    const { evidence, manifest } = splitDocument(e, 5300);
    assert.ok(verifyManifest(manifest, evidence));
    const parts = evidence.flatMap(item => item.passages).filter(p => p.field === 'document.' + field);
    assert.ok(parts.length > 2);
    for (const p of parts) {
      assert.equal(body.slice(p.start, p.end), p.text);
      const quoted = p.text.slice(0, Math.min(10, question.length - p.start));
      if (p.start < question.length && quoted) assert.ok(isContextPassage(p, quoted));
    }
    assert.ok(parts.some(p => !isContextPassage(p, document.answer) && p.text.includes(document.answer)));
  }
});

test('v2 feedback and background-labelled counter resolutions cannot promote a party statement', async t => {
  const { e, cite, inspect } = await mixed(t);
  assert.throws(() => checkFeedbackCitations([cite('claimantView')], [e], 'case'),
    { code: 'REVIEW_FEEDBACK_SOURCE_INVALID' });
  checkFeedbackCitations([cite('answer')], [e], 'case');
  const result = inspect([cite('answer')], cite('question', 'background'));
  const check = result.citation_checks.find(c => c.claim_id === 'counter_resolution');
  assert.ok(check.errors.includes('CONTEXT_ONLY_PASSAGE'));
});

test('line wrapping cannot change the speaker or the raw UTF-16 offsets of a quoted answer', () => {
  const question = document.question.replaceAll(' ', '\r\n');
  const fullText = '📄 질의\n' + question + '\n' + document.claimantView.replaceAll(' ', '\u200b') + '\n회신\n' + document.answer;
  const e = adapt('lookup_local_tax_document', { ...document, fullText });
  const parts = e.passages.filter(p => p.field === 'document.fullText');
  for (const p of parts) assert.equal(p.text, fullText.slice(p.start, p.end));
  assert.equal(parts.length, 1);
  const [p] = parts;
  assert.equal(p.context_ranges.length, 2);
  assert.ok(isContextPassage(p, question));
  assert.ok(isContextPassage(p, '필요가'));
  assert.ok(isContextPassage(p, '같습니까?\n' + document.claimantView.slice(0, 4)));
  assert.ok(!isContextPassage(p, document.answer));
});

async function mixed(t, taxDocument = document) {
  const plan = coveragePlan();
  plan.facts.push({ id: 'extra', description: '별도 서류 제출', status: 'unknown', value: null, source: '' });
  plan.issues[0].required_fact_ids.push('extra');
  const f = coverageFixture((name, args) => name === 'lookup_local_tax_document'
    ? { result: { structuredContent: { document: taxDocument } } } : providerResponse(name, args));
  t.after(() => f.service.close());
  const s = await f.api('research_legal_sources', await f.law(await f.start(plan)), {
    issue_ids: ['case'], purpose: 'support', tool: 'lookup_local_tax_document',
    arguments: { kind: taxDocument.kind, document_id: taxDocument.documentId },
  });
  const e = s.evidence.find(item => item.tool === 'lookup_local_tax_document');
  assert.equal(e.body_scope, 'body_returned');
  const cite = (key, relation = 'direct') => {
    const p = e.passages.find(p => p.field === 'document.' + key);
    assert.equal(p.text, taxDocument[key]);
    return { evidence_id: e.evidence_id, passage_id: p.passage_id, quote: p.text, relation, reason: '합성 인용' };
  };
  const inspect = (citations, resolution) => {
    const input = coverageReview(s), a = input.analysis[0];
    a.claims[0].citations = citations;
    if (resolution) a.counter_evidence = [{ evidence_id: e.evidence_id, disposition: 'resolved',
      reason: '합성 반론 검토', resolution_citations: [resolution] }];
    // Inspect individual checks. The fixture deliberately omits unrelated required searches.
    return inspectResearch(input, s.plan, s.evidence, s.attempts, s.ledger);
  };
  return { f, s, e, cite, inspect };
}

test('a returned OLTA answer does not turn a quoted question or a party position into the ruling', async t => {
  const { cite, inspect } = await mixed(t);
  for (const field of ['question', 'claimantView', 'agencyView']) {
    for (const relation of ['direct', 'analogy']) {
      const result = inspect([cite(field, relation)]);
      const check = result.citation_checks.find(c => c.claim_id === 'claim');
      assert.equal(check.quote_match, true);
      assert.ok(check.errors.length, field + '/' + relation);
      assert.ok(result.findings.some(f => f.code === 'DIRECT_SUPPORT_REQUIRED'));
    }
  }
});

test('the actual OLTA answer can support a claim alongside background about the question', async t => {
  const { cite, inspect } = await mixed(t);
  const result = inspect([cite('question', 'background'), cite('answer')]);
  const checks = result.citation_checks.filter(c => c.claim_id === 'claim');
  assert.equal(checks.length, 2);
  assert.ok(checks.every(c => c.quote_match && !c.errors.length));
  assert.ok(!result.findings.some(f => f.code === 'DIRECT_SUPPORT_REQUIRED'));
});

test('a party assertion cannot resolve a counter even when the claim has an independent answer', async t => {
  const { cite, inspect } = await mixed(t);
  const resolutionCheck = field => inspect([cite('answer')], cite(field))
    .citation_checks.find(c => c.claim_id === 'counter_resolution');
  assert.deepEqual(resolutionCheck('answer').errors, []);
  const check = resolutionCheck('claimantView');
  assert.equal(check.quote_match, true);
  assert.ok(check.errors.length);
});

test('only the agency answer can justify a waiver, including when an older assessment is reopened', async t => {
  const { f, s, e, cite } = await mixed(t);
  const r = s.requirements.find(r => r.target.id === 'extra');
  const waive = citation => f.api('update_legal_research', s, { requirement_assessments: [{
    requirement_id: r.requirement_id, status: 'not_required_for_question', reason: '별도 서류의 필요성 검토',
    basis: { kind: 'source', version: e.document_version, citation },
  }] });
  const q = cite('question');
  await assert.rejects(() => waive(q), { code: 'REQUIREMENT_CITATION_INVALID' });
  const updated = await waive(cite('answer'));
  const accepted = updated.requirements.find(item => item.requirement_id === r.requirement_id);
  assert.equal(accepted.status, 'not_required_for_question');
  const legacy = { ...accepted, basis: { ...accepted.basis, passage_id: q.passage_id,
    start: 0, end: q.quote.length, quote_hash: digest(q.quote) } };
  const recheck = record => effectiveRequirements([record], s.plan, s.revision, s.evidence)[0].status;
  assert.equal(recheck(accepted), 'not_required_for_question');
  assert.equal(recheck(legacy), 'unresolved');
});

test('V2 answer blocks can cite party statements as background while application stays strict', async t => {
  const { reasoningInput } = await import('./fixtures/reasoning-v2.mjs');
  const { s, e, cite } = await mixed(t);
  const input = reasoningInput(s);
  const context = { id: 'context', kind: 'context', text: document.question, issue_id: 'case',
    claim_ids: [], test_ids: [], citations: [] };
  input.answer_blocks.push(context);
  input.draft_answer += '\n\n' + context.text;

  const questionCitation = cite('question', 'background');
  const citationErrors = () => inspectResearch(input, s.plan, s.evidence, s.attempts, s.ledger).citation_checks
    .filter(c => c.claim_id === 'reasoning_v2' && c.citation.evidence_id === e.evidence_id
      && c.citation.passage_id === questionCitation.passage_id)
    .map(c => { assert.equal(c.quote_match, true); return c.errors; });

  context.citations = [questionCitation];
  assert.deepEqual(citationErrors(), [[]]);
  for (const relation of ['direct', 'analogy']) {
    context.citations = [cite('question', relation)];
    assert.deepEqual(citationErrors(), [['CONTEXT_ONLY_PASSAGE']]);
  }
  context.citations = [questionCitation];
  input.analysis[0].claims[0].application[0].citations.push(questionCitation);
  assert.deepEqual(citationErrors(), [['CONTEXT_ONLY_PASSAGE'], []]);
});
