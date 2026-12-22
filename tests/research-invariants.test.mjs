import assert from 'node:assert/strict';
import test from 'node:test';
import { getLawText } from 'korean-law-mcp/tools/law-text';
import { searchLaw } from 'korean-law-mcp/tools/search';
import { createApp } from '../dist/app.js';
import { ServiceError } from '../dist/contracts.js';
import { LawMcpError } from '../dist/koreanLawClient.js';
import { ResearchService } from '../dist/research.js';
import { candidateRead, researchCoverage } from '../dist/researchCoverage.js';
import { adaptResearchEvidence } from '../dist/researchEvidence.js';
import { observeSearch } from '../dist/researchSearch.js';
import { failureCategory, normalizeFailureCode } from '../dist/usageFailures.js';
import { coverageActor, coverageFixture, coveragePlan, coverageReview, providerResponse } from './fixtures/authority-provider.mjs';

const ruling = (n, date = '2025-01-01', overrides = {}) => ({
  ntstDcmId: String(n).padStart(18, '0'),
  documentNumber: '서면-2025-법규-' + String(n).padStart(4, '0'),
  documentType: '질의회신',
  issuingAgency: '국세청',
  authorityLevel: 'nts_ruling',
  productionDate: date,
  title: '합성 해석 ' + n,
  answer: '합성 본문 ' + n + ' (' + date + ')',
  ...overrides,
});

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function normalizeCoverageProjection(cov) {
  return {
    obligations: [...cov.obligations]
      .map(o => ({ id: o.obligation_id, status: o.status, gap: o.gap ?? null, candidates: [...o.candidate_ids].sort() }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    incomplete: cov.incomplete_attempts.map(a => ({ id: a.attempt_id, issues: [...a.issue_ids].sort() })),
    candidates: [...cov.candidates]
      .map(c => ({
        id: c.candidate_id,
        role: c.discovery_role ?? null,
        state: c.state,
        identity_status: c.identity.status,
        issues: [...c.issue_ids].sort(),
        identity_since: c.identity_since ?? null,
        eff: c.statute?.effective_date ?? null,
      }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    prep_gaps: [...cov.preparation_gaps]
      .map(g => `${g.issue_id}:${g.code}`)
      .sort(),
  };
}

function assertLiveMatchesReplay(s, context) {
  const live = researchCoverage(s.plan, s.revision, s.evidence, s.attempts, s.ledger);
  const replay = researchCoverage(s.plan, s.revision, s.evidence, s.attempts);
  assert.deepEqual(
    normalizeCoverageProjection(live),
    normalizeCoverageProjection(replay),
    `INV-1 Live vs Replay divergence (${context})`,
  );
}

/** Build a canonical v1 or v2 review input from a ready session across all active issues & fresh authorities. */
function buildHonestReview(s, { v2 = false } = {}) {
  const revEvidence = s.evidence.filter(e => e.revision === s.revision);
  const analysis = [];
  const scope_assessments = [];
  const answer_blocks = [];
  const draftParts = [];

  for (const issue of s.plan.issues) {
    const issueLaws = revEvidence.filter(e => e.tool === 'get_law_text' && e.body_scope === 'body_returned' && e.issue_ids.includes(issue.id));
    const anchorLaw = issueLaws[0];
    const anchorCite = {
      evidence_id: anchorLaw.evidence_id,
      passage_id: anchorLaw.passages[0].passage_id,
      quote: anchorLaw.passages[0].text,
      relation: 'direct',
      reason: '합성 요건의 직접 원문',
    };
    const lawCitations = issueLaws.map(e => ({
      evidence_id: e.evidence_id,
      passage_id: e.passages[0].passage_id,
      quote: e.passages[0].text,
      relation: 'direct',
      reason: '적용 법령 원문',
    }));
    const claimText = `쟁점 ${issue.id}에 대해 합성 법령의 요건을 적용한다.`;
    draftParts.push(claimText);

    // Collect non-statute complete bodies that match non-exploratory candidates for this issue.
    const freshDocs = new Map();
    for (const c of s.coverage.candidates) {
      if (c.statute || c.discovery_role === 'exploratory' || c.state === 'out_of_current_scope' || !c.issue_ids.includes(issue.id)) continue;
      const { bodies } = candidateRead(c, revEvidence, [issue.id]);
      const latest = bodies.at(-1);
      if (latest) freshDocs.set(c.key, latest);
    }
    const authorities = [...freshDocs.entries()].map(([docKey, doc]) => {
      const subObs = s.coverage.obligations.filter(o => o.issue_id === issue.id && o.purpose === 'subsequent' && o.document_key === docKey);
      return {
        evidence_id: doc.evidence_id,
        kind: 'administrative_interpretation',
        disposition: 'applied',
        law_version_relation: 'same_rule',
        statute_evidence_ids: [anchorLaw.evidence_id],
        reason: '최신 해석 반영',
        subsequent_review: {
          status: 'addressed',
          search_attempt_ids: subObs.flatMap(o => o.attempt_ids),
          citations: [],
          reason: '후속 변경 없음',
        },
      };
    });

    const counterBodies = revEvidence.filter(e =>
      e.purpose === 'counter' && e.issue_ids.includes(issue.id) && e.body_scope === 'body_returned'
      && (!e.identity || [...freshDocs.values()].some(f => f.evidence_id === e.evidence_id) || e.identity.family === 'statute'),
    );
    const counter_evidence = counterBodies.map(e => ({
      evidence_id: e.evidence_id,
      disposition: 'resolved',
      reason: '직접 법령 근거로 해소',
      resolution_citations: [anchorCite],
    }));

    const counterAttempts = s.coverage.obligations
      .filter(o => o.issue_id === issue.id && o.purpose === 'counter')
      .flatMap(o => o.attempt_ids);

    const claim = {
      id: `claim_${issue.id}`,
      text: claimText,
      requirements: ['취득 요건'],
      fact_ids: issue.required_fact_ids.filter(id => s.plan.facts.some(f => f.id === id && f.status === 'provided')),
      citations: [anchorCite],
      ...(v2 ? {
        test_expression: { test_id: `t_${issue.id}` },
        test_result: 'satisfied',
        application: [{
          test_id: `t_${issue.id}`,
          fact_ids: issue.required_fact_ids.filter(id => s.plan.facts.some(f => f.id === id && f.status === 'provided')),
          date_roles: [],
          citations: [anchorCite],
          finding: 'satisfied',
          application_reason: '충족',
        }],
      } : {}),
    };

    analysis.push({
      issue_id: issue.id,
      conclusion_mode: 'definitive',
      withholding_reason: '',
      claims: [claim],
      counter_evidence,
      unknowns: [],
      next_queries: [],
      timing: { status: 'not_required', reason: '합성 사례', date_roles: [] },
      exceptions: { status: 'addressed', reason: '합성 예외 검토' },
      legal_basis: {
        statutes: lawCitations.map((citation, i) => ({
          citation,
          version: issueLaws[i].document_version,
          date_roles: [],
          reason: '적용 법령 대조',
        })),
        temporal_application: { status: 'addressed', reason: '부칙 확인', citations: lawCitations },
        authorities,
      },
      ...(v2 ? {
        legal_tests: [{
          id: `t_${issue.id}`,
          proposition: '요건 충족',
          kind: 'prerequisite',
          citations: [anchorCite],
          version: anchorLaw.document_version,
          date_roles: [],
        }],
        excluded_tests: [],
        authority_conflicts: [],
        strongest_opposition: counterBodies.length
          ? { status: 'identified', evidence_id: counterBodies[0].evidence_id, reason: '반대 논지 식별', application_reason: '직접 법령 근거로 해소' }
          : { status: 'none_observed', reason: '반례 없음', search_attempt_ids: counterAttempts },
      } : {}),
    });

    const track = s.plan.scope_review.tracks.find(t => t.issue_id === issue.id);
    if (track) {
      scope_assessments.push({
        track_id: track.id,
        status: 'supported',
        reason: '필요한 범위 수행',
        fact_ids: track.factual_anchor_ids,
        evidence_ids: [anchorLaw.evidence_id],
      });
    }
    if (v2) {
      answer_blocks.push({
        id: `b_${issue.id}`,
        issue_id: issue.id,
        kind: 'claim',
        text: claimText,
        claim_ids: [claim.id],
        test_ids: [`t_${issue.id}`],
        citations: [anchorCite],
      });
    }
  }

  return {
    research_id: s.research_id,
    expected_revision: s.revision,
    expected_state_version: s.state_version,
    ...(v2 ? { reasoning_contract_version: 2, answer_blocks } : {}),
    draft_answer: draftParts.join('\n\n'),
    correction_needed: false,
    analysis,
    scope_assessments,
  };
}

// --- Phase 2 Targeted Regression Tests ---

test('M-P1-7: 2-page correction completing after failed body read advances identity_since to page 2 and recovers', async t => {
  let listDate = '2025-01-01';
  let detailDate = '2025-06-01';
  let multiPage = false;
  const targetId = String(1).padStart(18, '0');
  const f = coverageFixture((tool, args) => {
    if (tool === 'search_tax_interpretations') {
      if (!multiPage) return providerResponse(tool, args, { total: 1, items: [ruling(1, listDate)] });
      const items = args.page === 1
        ? [ruling(1, listDate), ...Array.from({ length: 19 }, (_, i) => ruling(i + 2, '2025-01-01'))]
        : [ruling(21, '2025-01-01')];
      return providerResponse(tool, args, { total: 21, items });
    }
    if (tool === 'get_tax_document') {
      const id = String(args.ntst_dcm_id ?? targetId);
      const n = Number(id);
      return { result: { structuredContent: { document: ruling(n, id === targetId ? detailDate : '2025-01-01') } } };
    }
    return providerResponse(tool, args);
  });
  t.after(() => f.service.close());

  let s = await f.law(await f.start());
  const adminOb = () => s.coverage.obligations.find(o => o.family === 'administrative' && o.purpose === 'neutral');
  const page1Step = adminOb().next_step;
  s = await f.api('research_legal_sources', s, {
    tool: page1Step.tool, arguments: page1Step.arguments, issue_ids: ['case'], purpose: 'context',
  });
  const candId = s.coverage.candidates.find(c => c.key === 'nts:tax_document:' + targetId).candidate_id;

  listDate = '2025-06-01';
  multiPage = true;
  s = await f.api('research_legal_sources', s, {
    tool: page1Step.tool, arguments: page1Step.arguments, issue_ids: ['case'], purpose: 'context',
  });
  s = await f.api('research_legal_sources', s, {
    tool: 'get_tax_document',
    arguments: { ntst_dcm_id: targetId, include_full_text: true, detail: 'full', body_limit: 200000 },
    issue_ids: ['case'], purpose: 'context', candidate_id: candId,
  });
  const failedBody = s.attempts.at(-1);
  assert.equal(failedBody.error_code, 'CANDIDATE_DOCUMENT_MISMATCH');

  const page2Step = adminOb().next_step;
  assert.equal(page2Step.arguments.page, 2);
  s = await f.api('research_legal_sources', s, {
    tool: page2Step.tool, arguments: page2Step.arguments, issue_ids: ['case'], purpose: 'context',
  });
  const page2Attempt = s.attempts.at(-1);
  const cand = s.coverage.candidates.find(c => c.candidate_id === candId);
  assert.equal(cand.identity_since, page2Attempt.attempt_id, 'identity_since must point to completing page 2, not pre-failure page 1');
  assert.ok(!cand.retry_exhausted, 'pre-correction body failure must not exhaust post-correction retry budget');

  s = await f.api('research_legal_sources', s, {
    tool: 'get_tax_document',
    arguments: { ntst_dcm_id: targetId, include_full_text: true, detail: 'full', body_limit: 200000 },
    issue_ids: ['case'], purpose: 'context', candidate_id: candId,
  });
  assert.ok(!s.coverage.incomplete_attempts.some(a => a.attempt_id === failedBody.attempt_id),
    'post-confirmation reread must resolve pre-confirmation mismatch: ' + JSON.stringify(s.coverage.incomplete_attempts));
  assertLiveMatchesReplay(s, 'M-P1-7');
});

test('M-P1-12a: failed page 2 continuation is resolved when a later page 1 of the same query shrinks to 1 page', async t => {
  let round = 0;
  const firstPage = Array.from({ length: 20 }, (_, i) => ruling(i + 1));
  const f = coverageFixture((tool, args) => {
    if (tool !== 'search_tax_interpretations') return providerResponse(tool, args);
    if (args.page === 1) {
      round++;
      return providerResponse(tool, args, round === 1
        ? { total: 21, items: firstPage }
        : { total: 1, items: [ruling(1)] });
    }
    throw new Error('synthetic page 2 timeout');
  });
  t.after(() => f.service.close());

  let s = await f.law(await f.start());
  const adminOb = () => s.coverage.obligations.find(o => o.family === 'administrative' && o.purpose === 'neutral');
  const page1 = adminOb().next_step;
  s = await f.api('research_legal_sources', s, { tool: page1.tool, arguments: page1.arguments, issue_ids: ['case'], purpose: 'context' });
  const page2 = adminOb().next_step;
  assert.equal(page2.arguments.page, 2);
  s = await f.api('research_legal_sources', s, { tool: page2.tool, arguments: page2.arguments, issue_ids: ['case'], purpose: 'context' });
  assert.equal(s.coverage.incomplete_attempts.length, 1);

  s = await f.api('research_legal_sources', s, { tool: page1.tool, arguments: page1.arguments, issue_ids: ['case'], purpose: 'context' });
  assert.equal(adminOb().status, 'completed_with_candidates');
  assert.deepEqual(s.coverage.incomplete_attempts, [],
    'obsolete page 2 failure must resolve once page 1 shrinks and completes the exact same query');
  assertLiveMatchesReplay(s, 'M-P1-12a');
});

test('S-P2-3a: /health exposes OutcomeRecorder status under retrieval_outcomes.recorder while preserving contract keys', async t => {
  const law = {
    releaseVersion: '4.15.58',
    retrievalOutcomeMode: { enabled: true, contract: 'retrieval-outcome-v1', nts_supported: true },
    listTools: async () => ({ tools: [] }),
    callTool: async () => ({ kind: 'retrieval', tool: 'search_law', retrieved_at: new Date().toISOString(), result: { content: [] } }),
    close: async () => {},
  };
  const recorderStatus = { enabled: true, ready: true, healthy: false, queued: 0, dropped: 3, failed_writes: 1, contract: 'retrieval-outcome-v1' };
  const runtime = createApp({ law, env: { TAXLAB_PUBLIC_ACCESS: '1', TAXLAB_PUBLIC_SESSION_SECRET: 'a'.repeat(32) }, outcomes: { status: () => recorderStatus } });
  const server = runtime.app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  t.after(async () => { server.closeAllConnections?.(); await new Promise(r => server.close(r)); await runtime.close(); });
  const port = server.address().port;
  const res = await fetch(`http://127.0.0.1:${port}/health`);
  const body = await res.json();
  assert.equal(body.retrieval_outcomes.enabled, true);
  assert.equal(body.retrieval_outcomes.contract, 'retrieval-outcome-v1');
  assert.equal(body.retrieval_outcomes.nts_supported, true);
  assert.deepEqual(body.retrieval_outcomes.recorder, recorderStatus);
});

test('S-P2-3b: all read_tax_attachment and documentParser error codes classify cleanly in usageFailures', () => {
  const expected = {
    INVALID_ATTACHMENT_OFFSET: 'input',
    UNSUPPORTED_ATTACHMENT_FORMAT: 'input',
    ATTACHMENT_NOT_FOUND: 'not_found',
    AMBIGUOUS_ATTACHMENT: 'state',
    ATTACHMENT_CHANGED: 'state',
    ATTACHMENT_LOOKUP_INCOMPLETE: 'state',
    NO_EXTRACTABLE_TEXT: 'state',
    PAGE_PROVENANCE_UNAVAILABLE: 'state',
    PROTECTED_DOCUMENT: 'state',
    DOCUMENT_PARSER_BUSY: 'limit',
    ATTACHMENT_SIZE_LIMIT: 'limit',
    EXTRACTION_LIMIT: 'limit',
    ATTACHMENT_TIMEOUT: 'upstream',
    ATTACHMENT_LOOKUP_FAILED: 'upstream',
    ATTACHMENT_METADATA_UNAVAILABLE: 'upstream',
    ATTACHMENT_IDENTITY_MISMATCH: 'upstream',
    INVALID_ATTACHMENT_URL: 'upstream',
    ATTACHMENT_DOWNLOAD_FAILED: 'upstream',
    ATTACHMENT_ENCODING_UNSUPPORTED: 'upstream',
    ATTACHMENT_DOWNLOAD_TIMEOUT: 'upstream',
    DOCUMENT_PARSE_TIMEOUT: 'upstream',
    DOCUMENT_PARSE_FAILED: 'upstream',
    INVALID_PARSER_RESPONSE: 'upstream',
    DOCUMENT_PARSER_STOPPED: 'internal',
    DOCUMENT_PARSER_UNAVAILABLE: 'internal',
    PARSER_VERSION_MISMATCH: 'internal',
  };
  for (const [code, cat] of Object.entries(expected)) {
    assert.equal(normalizeFailureCode(code), code, `${code} must not collapse to UNCLASSIFIED_ERROR`);
    assert.equal(failureCategory(code), cat, `${code} must map to category ${cat}`);
  }
});

// --- 7 Core Structural Invariant Suites (Seeded Stateful Fuzzing & Property Checks) ---

const baseSeed = Number(process.env.TAXLAB_INVARIANT_SEED || 1);
const seeds = Array.from({ length: 24 }, (_, i) => baseSeed + i);

test('INV-1 & INV-3: Live==Replay equivalence and zero Catch-22 liveness across seeded randomized stateful traces (v1 & v2)', async () => {
  for (const seed of seeds) {
    const rng = mulberry32(seed);
    const twoIssues = rng() < 0.5;
    const includePartialDecree = rng() < 0.6;
    const includeUpcoming = rng() < 0.5;
    const includeRuling = rng() < 0.7;
    const injectDateCorrection = includeRuling && rng() < 0.45;
    const injectCounter = includeRuling && rng() < 0.45;
    const injectTwoPageShrink = includeRuling && !injectDateCorrection && rng() < 0.35;
    const injectDroppedWaiver = twoIssues && rng() < 0.45;
    const injectTransientTimeout = rng() < 0.5;
    const injectAdmissionReject = rng() < 0.45;
    const useV2 = rng() < 0.5;

    let rulingDate = '2025-01-02';
    let timeoutsLeft = injectTransientTimeout ? 1 : 0;
    let admissionsLeft = injectAdmissionReject ? 2 : 0;
    let shrinkRound = 0;
    const targetId = String(100 + seed).padStart(18, '0');

    const f = coverageFixture((tool, args) => {
      if (tool === 'search_law') {
        let text = '검색 결과 (총 ' + (includePartialDecree ? 2 : 1) + '건, display=50 적용):\n\n'
          + '📍 정확매칭 (1건):\n'
          + '1. 소득세법 [현행]\n   - 법령ID: 100\n   - MST: 200\n   - 공포일: 20200101 / 시행일: 20200101\n   - 구분: 법률\n';
        if (includePartialDecree) {
          text += '\n📂 부분매칭 (1건 중 1건 표시):\n'
            + '2. 소득세법 시행령 [현행]\n   - 법령ID: 101\n   - MST: 201\n   - 공포일: 20200101 / 시행일: 20200101\n   - 구분: 대통령령\n';
        }
        if (includeUpcoming) {
          text += '\n🔜 「소득세법」 개정 시행예정 (일부개정, 2026-12-01 공포 제20001호, 시행 2027-01-01) — 시행예정본 조문: get_law_text(mst="205", efYd="20270101")\n';
        }
        return { result: { content: [{ type: 'text', text }] } };
      }
      if (tool === 'get_law_text' && args.mst === '205') {
        assert.equal(args.efYd, '20270101', `seed=${seed}: upcoming read must include efYd`);
        return { result: { content: [{ type: 'text', text: '법령명: 소득세법\n시행일: 20270101\n\n제1조(합성 요건)\n2027년 개정 취득 요건을 적용한다.' }] } };
      }
      if (tool === 'search_tax_interpretations' && includeRuling) {
        if (args.query?.includes('변경')) return providerResponse(tool, args, { total: 0, items: [] });
        if (injectTwoPageShrink) {
          if (args.page === 1) {
            shrinkRound++;
            if (shrinkRound === 1) {
              return providerResponse(tool, args, {
                total: 21,
                items: [ruling(100 + seed, rulingDate), ...Array.from({ length: 19 }, (_, i) => ruling(2000 + seed * 30 + i, rulingDate))],
              });
            }
            return providerResponse(tool, args, { total: 1, items: [ruling(100 + seed, rulingDate)] });
          }
          throw new LawMcpError(504, 'MCP_TIMEOUT', 'seeded page-2 timeout before shrink');
        }
        if (timeoutsLeft > 0) { timeoutsLeft--; throw new LawMcpError(504, 'MCP_TIMEOUT', 'seeded transient timeout'); }
        return providerResponse(tool, args, { total: 1, items: [ruling(100 + seed, rulingDate)] });
      }
      if (tool === 'get_tax_document') {
        const num = Number(args.ntst_dcm_id ?? targetId);
        return { result: { structuredContent: { document: ruling(num, rulingDate) } } };
      }
      return providerResponse(tool, args);
    }, {
      reasoningV2Enabled: useV2,
      beforeSourceCall: () => {
        if (admissionsLeft > 0) {
          admissionsLeft--;
          throw new ServiceError(admissionsLeft % 2 === 0 ? 429 : 503, admissionsLeft % 2 === 0 ? 'LOOKUP_RATE_LIMIT' : 'MEMORY_PRESSURE');
        }
      },
    });

    try {
      const plan = coveragePlan();
      if (twoIssues) {
        plan.issues.push({ id: 'extra', question: '둘째 쟁점', required_fact_ids: ['known'], required_date_roles: [] });
        plan.scope_review.tracks.push({
          id: 'track_extra', party: '납세자', legal_question: '둘째 쟁점',
          factual_anchor_ids: ['known'], relation: 'requested', blocks_track_ids: [], issue_id: 'extra', lifecycle: 'active',
        });
      }
      let s = await f.start(plan);
      assertLiveMatchesReplay(s, `seed=${seed}:start`);

      const allIssues = plan.issues.map(i => i.id);
      s = await f.api('research_legal_sources', s, {
        issue_ids: allIssues, purpose: 'timing', tool: 'get_law_text', arguments: { lawId: '100', jo: '제1조' },
      });
      // Allow admission rejection to retry once on anchor.
      if (!s.evidence.length) {
        s = await f.api('research_legal_sources', s, {
          issue_ids: allIssues, purpose: 'timing', tool: 'get_law_text', arguments: { lawId: '100', jo: '제1조' },
        });
      }
      if (!s.evidence.length) {
        s = await f.api('research_legal_sources', s, {
          issue_ids: allIssues, purpose: 'timing', tool: 'get_law_text', arguments: { lawId: '100', jo: '제1조' },
        });
      }
      assertLiveMatchesReplay(s, `seed=${seed}:anchor`);

      // Optional pre-correction counter read on old date.
      if (injectCounter) {
        s = await f.api('research_legal_sources', s, {
          issue_ids: ['case'], purpose: 'counter', tool: 'get_tax_document',
          arguments: { ntst_dcm_id: targetId, include_full_text: true, detail: 'full', body_limit: 200000 },
        });
        assertLiveMatchesReplay(s, `seed=${seed}:pre-counter`);
      }

      // Optional listing date correction before completing searches.
      if (injectDateCorrection) {
        rulingDate = '2025-08-15';
      }

      // Optional 2-page mid-flight check -> page 2 fail -> page 1 shrink!
      if (injectTwoPageShrink) {
        const adminStep = s.coverage.obligations.find(o => o.family === 'administrative' && o.purpose === 'neutral').next_step;
        s = await f.api('research_legal_sources', s, {
          issue_ids: allIssues, purpose: 'context', tool: adminStep.tool, arguments: adminStep.arguments,
        });
        // Check Live == Replay mid-flight when page 1 is done and page 2 is still due!
        assertLiveMatchesReplay(s, `seed=${seed}:mid-2page`);
        const p2 = s.coverage.obligations.find(o => o.family === 'administrative' && o.purpose === 'neutral').next_step;
        if (p2?.arguments?.page === 2) {
          s = await f.api('research_legal_sources', s, {
            issue_ids: allIssues, purpose: 'context', tool: p2.tool, arguments: p2.arguments,
          });
          assertLiveMatchesReplay(s, `seed=${seed}:page2-failed`);
          // Shrink via fresh page 1!
          s = await f.api('research_legal_sources', s, {
            issue_ids: allIssues, purpose: 'context', tool: adminStep.tool, arguments: adminStep.arguments,
          });
          assertLiveMatchesReplay(s, `seed=${seed}:page1-shrunk`);
        }
      }

      // Optional dropped sibling issue with shared fact waiver (tests M-P1-12b under v2 + Live==Replay across revisions!).
      if (injectDroppedWaiver) {
        const extraReqId = s.requirements.find(r => r.issue_id === 'extra' && r.target.id === 'known')?.requirement_id;
        s = await f.api('update_legal_research', s, { plan: coveragePlan() });
        assertLiveMatchesReplay(s, `seed=${seed}:drop-extra`);
        // Re-read anchor in new revision and withdraw dropped extra's requirement under surviving 'case'.
        s = await f.api('research_legal_sources', s, {
          issue_ids: ['case'], purpose: 'timing', tool: 'get_law_text', arguments: { lawId: '100', jo: '제1조' },
        });
        while (!s.evidence.some(e => e.revision === s.revision && e.tool === 'get_law_text')) {
          s = await f.api('research_legal_sources', s, {
            issue_ids: ['case'], purpose: 'timing', tool: 'get_law_text', arguments: { lawId: '100', jo: '제1조' },
          });
        }
        const lawEv = s.evidence.find(e => e.revision === s.revision && e.tool === 'get_law_text');
        const p = lawEv.passages[0];
        if (extraReqId) {
          s = await f.api('update_legal_research', s, {
            requirement_assessments: [{
              requirement_id: extraReqId, status: 'not_required_for_question', scope_issue_id: 'case', reason: '쟁점 제외',
              basis: { kind: 'source', version: lawEv.document_version, citation: { evidence_id: lawEv.evidence_id, passage_id: p.passage_id, quote: p.text, relation: 'direct', reason: '원문' } },
            }],
          });
        }
        assertLiveMatchesReplay(s, `seed=${seed}:waived-extra`);
      }

      // Drive automated runner to completion across transient/admission turbulence.
      for (let step = 0; step < 25; step++) {
        if (s.retrieval_progress.state === 'ready_for_analysis') break;
        if (!s.retrieval_progress.next_step) break;
        s = await f.run(s, { max_steps: 4 });
        assertLiveMatchesReplay(s, `seed=${seed}:step=${step}`);
      }

      // INV-5 check: partial decree must NEVER be promoted to primary.
      if (includePartialDecree) {
        const decree = s.coverage.candidates.find(c => c.statute?.mst === '201');
        assert.ok(decree, `seed=${seed}: partial decree retained for discovery`);
        assert.equal(decree.discovery_role, 'exploratory', `seed=${seed}: partial decree must stay exploratory`);
      }

      // INV-4 check: admission rejections must never exhaust retries.
      assert.equal(s.retrieval_progress.state, 'ready_for_analysis',
        `seed=${seed}: must reach ready_for_analysis (got ${s.retrieval_progress.state}, gaps=${JSON.stringify(s.coverage.obligations.filter(o => !o.status.startsWith('completed')))}, incomplete=${JSON.stringify(s.coverage.incomplete_attempts)})`);

      // INV-3 Liveness check: machine-generated honest review MUST reach structurally_complete!
      const reviewInput = buildHonestReview(s, { v2: useV2 });
      const reviewed = await f.service.run('review_legal_reasoning', coverageActor, reviewInput);
      assert.equal(reviewed.status, 'structurally_complete',
        `INV-3 Liveness failed (seed=${seed}, v2=${useV2}): ${JSON.stringify(reviewed.findings)}`);
      assert.equal(reviewed.question_scope_complete, true,
        `INV-3 question_scope_complete failed (seed=${seed}, v2=${useV2})`);
    } finally {
      f.service.close();
    }
  }
});

test('INV-2: Review Soundness — adversarial corruptions must NEVER pass structurally_complete or question_scope_complete', async () => {
  const corruptions = ['unmapped_req', 'invalidated_withdrawn_req', 'truncated_upcoming', 'mst_eff_shift', 'conflict_scope_doc', 'unread_issue_b'];
  for (const mode of corruptions) {
    let docDate = '2025-01-02';
    let lawEff = '20200101';
    const docId = '123456789012349999';
    const f = coverageFixture((tool, args) => {
      if (tool === 'search_law') {
        if (mode === 'truncated_upcoming') {
          return { result: { content: [{ type: 'text', text:
            '검색 결과 (총 1건):\n\n1. 소득세법 [현행]\n   - 법령ID: 100\n   - MST: 200\n   - 공포일: 20200101 / 시행일: 20200101\n   - 구분: 법률\n\n'
            + '🔜 …외 2건 더 있음 (시행 임박순 5건만 표시)\n' }] } };
        }
        return { result: { content: [{ type: 'text', text:
          `검색 결과 (총 1건):\n\n1. 소득세법 [현행]\n   - 법령ID: 100\n   - MST: 200\n   - 공포일: ${lawEff} / 시행일: ${lawEff}\n   - 구분: 법률\n` }] } };
      }
      if (tool === 'search_tax_interpretations' && ['invalidated_withdrawn_req', 'unread_issue_b'].includes(mode)) {
        if (args.query?.includes('변경')) return providerResponse(tool, args, { total: 0, items: [] });
        return providerResponse(tool, args, { total: 1, items: [ruling(9999, docDate, { ntstDcmId: docId })] });
      }
      if (tool === 'get_tax_document') {
        if (mode === 'conflict_scope_doc') {
          return { result: { structuredContent: { document: ruling(9999, docDate, { ntstDcmId: docId, issuingAgency: '대법원' }) } } };
        }
        return { result: { structuredContent: { document: ruling(9999, docDate, { ntstDcmId: docId }) } } };
      }
      return providerResponse(tool, args);
    });
    try {
      const plan = coveragePlan();
      if (mode === 'unmapped_req' || mode === 'invalidated_withdrawn_req') {
        plan.facts.push({ id: 'extra_fact', description: '추가 사실', status: 'unknown', value: null, source: '' });
        plan.issues[0].required_fact_ids.push('extra_fact');
      }
      if (mode === 'unread_issue_b') {
        plan.issues.push({ id: 'extra', question: '둘째 쟁점', required_fact_ids: ['known'], required_date_roles: [] });
        plan.scope_review.tracks.push({
          id: 'track_extra', party: '납세자', legal_question: '둘째 쟁점',
          factual_anchor_ids: ['known'], relation: 'requested', blocks_track_ids: [], issue_id: 'extra', lifecycle: 'active',
        });
      }
      let s = await f.start(plan);
      const reqId = s.requirements.find(r => r.target.id === 'extra_fact')?.requirement_id;
      if (mode === 'unmapped_req' || mode === 'invalidated_withdrawn_req') {
        s = await f.api('update_legal_research', s, { plan: coveragePlan() });
      }
      if (mode === 'unread_issue_b') {
        s = await f.api('research_legal_sources', s, { issue_ids: ['case', 'extra'], purpose: 'timing', tool: 'get_law_text', arguments: { lawId: '100', jo: '제1조' } });
        const adminStep = s.coverage.obligations.find(o => o.family === 'administrative').next_step;
        s = await f.api('research_legal_sources', s, { issue_ids: ['case', 'extra'], purpose: 'context', tool: adminStep.tool, arguments: adminStep.arguments });
        const cand = s.coverage.candidates.find(c => c.key === 'nts:tax_document:' + docId);
        // Read ONLY for 'case', deliberately leaving 'extra' unread!
        s = await f.api('research_legal_sources', s, {
          issue_ids: ['case'], purpose: 'context', tool: 'get_tax_document',
          arguments: { ntst_dcm_id: docId, include_full_text: true, detail: 'full', body_limit: 200000 }, candidate_id: cand.candidate_id,
        });
        const reviewInput = buildHonestReview(s);
        const reviewed = await f.service.run('review_legal_reasoning', coverageActor, reviewInput);
        assert.notEqual(reviewed.status, 'structurally_complete', `INV-2 (${mode}) must not pass`);
        assert.equal(reviewed.question_scope_complete, false, `INV-2 (${mode}) must not complete question scope`);
        continue;
      }

      s = await f.law(s);
      if (mode === 'conflict_scope_doc') {
        s = await f.api('research_legal_sources', s, {
          issue_ids: ['case'], purpose: 'context', tool: 'get_tax_document',
          arguments: { ntst_dcm_id: docId, include_full_text: true, detail: 'full', body_limit: 200000 },
        });
      }
      if (mode === 'truncated_upcoming') {
        for (let k = 0; k < 4 && s.retrieval_progress.next_step; k++) s = await f.run(s, { max_steps: 4 });
      } else {
        s = await f.finish(s);
      }

      if (mode === 'invalidated_withdrawn_req') {
        const oldDoc = s.evidence.find(e => e.tool === 'get_tax_document');
        const p = oldDoc.passages[0];
        s = await f.api('update_legal_research', s, {
          requirement_assessments: [{
            requirement_id: reqId, status: 'not_required_for_question', scope_issue_id: 'case', reason: '철회',
            basis: { kind: 'source', version: oldDoc.document_version, citation: { evidence_id: oldDoc.evidence_id, passage_id: p.passage_id, quote: p.text, relation: 'direct', reason: '원문' } },
          }],
        });
        docDate = '2025-09-09';
        const adminStep = { query: '요건', law: '소득세법', article: '제1조', type: 'all', page: 1, limit: 20, sort: 'latest' };
        s = await f.api('research_legal_sources', s, { issue_ids: ['case'], purpose: 'context', tool: 'search_tax_interpretations', arguments: adminStep });
        const cand = s.coverage.candidates.find(c => c.key === 'nts:tax_document:' + docId);
        s = await f.api('research_legal_sources', s, {
          issue_ids: ['case'], purpose: 'context', tool: 'get_tax_document',
          arguments: { ntst_dcm_id: docId, include_full_text: true, detail: 'full', body_limit: 200000 }, candidate_id: cand.candidate_id,
        });
        s = await f.finish(s);
      }
      if (mode === 'mst_eff_shift') {
        lawEff = '20260701';
        s = await f.api('research_legal_sources', s, {
          issue_ids: ['case'], purpose: 'timing', tool: 'search_law', arguments: { query: '소득세법', display: 50 },
        });
      }

      const reviewInput = buildHonestReview(s);
      if (mode === 'conflict_scope_doc') {
        const bad = s.evidence.find(e => e.tool === 'get_tax_document');
        reviewInput.scope_assessments[0].evidence_ids = [bad.evidence_id];
      }
      const reviewed = await f.service.run('review_legal_reasoning', coverageActor, reviewInput);
      assert.notEqual(reviewed.status, 'structurally_complete', `INV-2 (${mode}) must NEVER return structurally_complete`);
      assert.equal(reviewed.question_scope_complete, false, `INV-2 (${mode}) must NEVER return question_scope_complete=true`);
    } finally {
      f.service.close();
    }
  }
});

test('INV-4 & INV-6: Concurrent multi-actor research budget, zero reservation leak, and sessionSizes purge parity', async t => {
  let clock = Date.parse('2026-12-22T09:00:00Z');
  let releaseGate;
  const barrier = new Promise(r => { releaseGate = r; });
  let inFlight = 0, maxConcurrent = 0;

  const service = new ResearchService({
    callTool: async (tool, args) => {
      inFlight++;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      if (inFlight === 3) releaseGate();
      await Promise.race([barrier, new Promise(r => setTimeout(r, 80))]);
      inFlight--;
      return providerResponse(tool, args);
    },
  }, undefined, { now: () => clock });
  t.after(() => service.close());

  const actors = [1, 2, 3].map(n => ({ kind: 'auth_user', id: 'concurrent-actor-' + n }));
  const sessions = await Promise.all(actors.map(a => service.run('start_legal_research', a, { plan: coveragePlan() })));

  // All 3 independent actors execute get_law_text concurrently under default small capacity (12 MiB retained / 24 MiB total / 4 MiB transient).
  const results = await Promise.all(actors.map((a, i) => service.run('research_legal_sources', a, {
    research_id: sessions[i].research_id, expected_revision: sessions[i].revision,
    issue_ids: ['case'], purpose: 'timing', tool: 'get_law_text', arguments: { lawId: '100', jo: '제1조' },
  })));
  assert.equal(maxConcurrent, 3, 'all 3 independent actors must run lookups concurrently without shared_reservation deadlock');
  for (const r of results) assert.equal(r.evidence.length, 1);

  // Start a 4th actor at +20m, then advance to +35m so the initial 3 expire & purge while actor 4 survives and reclaims headroom.
  clock += 20 * 60_000;
  const actor4 = { kind: 'auth_user', id: 'concurrent-actor-4' };
  const s4 = await service.run('start_legal_research', actor4, { plan: coveragePlan() });
  clock += 15 * 60_000; // Total 35m -> actors 1..3 expired and purged, actor 4 alive (15m old).
  const afterPurge = await service.run('get_legal_research', actor4, { research_id: s4.research_id });
  assert.equal(afterPurge.recovery.next_action, 'retrieve');
  for (let i = 0; i < 3; i++) {
    await assert.rejects(
      service.run('get_legal_research', actors[i], { research_id: sessions[i].research_id }),
      err => err.code === 'RESEARCH_NOT_FOUND',
    );
  }
});

test('INV-7: Pinned korean-law-mcp renderer contracts — upcoming counts 0..7 and date-period article titles', async () => {
  const makeXml = items => `<LawSearch><totalCnt>${items.length}</totalCnt>${items.map(i =>
    `<law><법령일련번호>${i.mst}</법령일련번호><법령명한글>${i.name}</법령명한글><법령ID>${i.lawId}</법령ID>`
    + `<공포일자>20261201</공포일자><공포번호>20001</공포번호><제개정구분명>일부개정</제개정구분명>`
    + `<법령구분명>법률</법령구분명><시행일자>${i.eff}</시행일자><현행연혁코드>${i.status}</현행연혁코드></law>`).join('')}</LawSearch>`;

  for (let upcomingCount = 0; upcomingCount <= 7; upcomingCount++) {
    const q = `합성불변법_${upcomingCount}`;
    const curXml = makeXml([{ mst: '500', lawId: '900', name: q, eff: '20200101', status: '현행' }]);
    const upXml = makeXml(Array.from({ length: upcomingCount }, (_, k) => ({
      mst: String(600 + k),
      lawId: '900',
      name: k === 0 && upcomingCount === 2 ? `${q}_신명칭` : q,
      eff: `20270${k + 1}01`,
      status: '시행예정',
    })));
    const res = await searchLaw({ searchLaw: async (_q, _k, _d, target) => target === 'eflaw' ? upXml : curXml }, { query: q, display: 50 });
    const obs = observeSearch('search_law', { query: q, display: 50 }, { result: res });
    if (upcomingCount <= 5) {
      assert.equal(obs.status, 'complete', `upcomingCount=${upcomingCount} must complete`);
      assert.equal(obs.hits.length, 1 + upcomingCount, `upcomingCount=${upcomingCount} must parse all visible upcoming hits`);
      assert.equal(obs.hits.filter(h => h.statute?.upcoming).length, upcomingCount);
      if (upcomingCount === 2) {
        // Renamed upcoming law must inherit current lawId='900'!
        assert.equal(obs.hits.find(h => h.statute?.mst === '600')?.statute?.law_id, '900');
      }
    } else {
      assert.equal(obs.status, 'partial', `upcomingCount=${upcomingCount} (>5 truncated) must NEVER complete`);
    }
  }

  // Date-period titles must never leak article N+1 body into article N across randomized article shapes.
  const dateTitles = ['적용례 2025. 1. 1.', '시행일 2026. 12. 31.', '경과조치 v2.', '목적'];
  for (const [idx, title2] of dateTitles.entries()) {
    const marker = `UNIQUE_ART2_BODY_${idx}`;
    const result = await getLawText({
      getLawText: async () => JSON.stringify({
        법령: {
          기본정보: { 법령명_한글: '합성검증법', 시행일자: '20250101' },
          조문: {
            조문단위: [
              { 조문번호: '1', 조문여부: '조문', 조문제목: '목적', 조문내용: '제1조(목적) 첫 조문 본문.' },
              { 조문번호: '2', 조문여부: '조문', 조문제목: title2, 조문내용: `제2조(${title2}) ${marker} 적용한다.` },
            ],
          },
        },
      }),
    }, { mst: String(880000 + idx) });
    const ev = adaptResearchEvidence('get_law_text', { mst: String(880000 + idx) }, { result });
    const art1 = ev.passages.find(p => p.article === '제1조');
    assert.ok(!art1?.text.includes(marker), `title="${title2}" leaked article 2 body into article 1!`);
  }
});
