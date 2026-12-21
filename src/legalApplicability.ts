import type { CitationInput, IssueAnalysisInput, Plan } from './researchContracts.js';
import type { ResearchEvidence } from './researchEvidence.js';
import { documentKey } from './researchIdentity.js';
import { candidateBody, isCoverageComplete, requiresCoreAdoption, type Coverage } from './researchCoverage.js';
import { substantiveCitations } from './researchCitations.js';
import type { CheckTargetInput } from './reasoningContracts.js';

type Finding = (code: string, detail: string, target?: CheckTargetInput) => void;
const isStatute = (e: ResearchEvidence | undefined) => e?.tool === 'get_law_text' || e?.tool === 'check_legal_sources';

/** Checks submitted links against this session's receipts. Authority and legal meaning remain model assertions. */
export function inspectLegalApplicability(analysis: IssueAnalysisInput, issue: Plan['issues'][number], plan: Plan,
  evidence: ResearchEvidence[], checkCitation: (citation: CitationInput, label: string) => boolean, block: Finding, gap: Finding, coverage?: Coverage,
  answerCitations: CitationInput[] = []) {
  const basis = analysis.legal_basis;
  if (!basis) { gap('LEGAL_BASIS_REQUIRED', '적용 법령 버전·시점·판례/해석례 연결을 legal_basis로 제출하세요.'); return; }
  const byId = new Map(evidence.map(e => [e.evidence_id, e]));
  const statuteIds = new Set(basis.statutes.map(s => s.citation.evidence_id));
  if (!basis.statutes.length) gap('STATUTE_BASIS_REQUIRED', '적용 법령의 실제 본문과 버전이 필요합니다.');
  const coveredDates = new Set<string>();
  const statuteKeys = new Set<string>();
  const emitBlock = block, emitGap = gap;
  for (const statute of basis.statutes) {
    const ref = statute.citation, receipt = byId.get(ref.evidence_id);
    const block: Finding = (code, detail) => emitBlock(code, detail, { kind: 'evidence', id: ref.evidence_id });
    const gap: Finding = (code, detail) => emitGap(code, detail, { kind: 'evidence', id: ref.evidence_id });
    checkCitation(ref, 'legal_basis.statutes');
    const passage = receipt?.passages.find(p => p.passage_id === ref.passage_id);
    const unit = receipt?.units.find(u => u.unit_id === passage?.unit_id);
    const key = ref.evidence_id + '/' + ref.passage_id;
    if (statuteKeys.has(key)) block('DUPLICATE_STATUTE', key);
    statuteKeys.add(key);
    if (!isStatute(receipt)) block('STATUTE_SOURCE_REQUIRED', ref.evidence_id);
    if (!unit?.document_version || unit.document_version === 'unknown') gap('LAW_VERSION_UNVERIFIED', ref.evidence_id);
    else if (statute.version !== unit.document_version) block('LAW_VERSION_MISMATCH', key + ': 서버 관측 버전과 다릅니다.');
    if (!unit?.document_id || unit.document_id === 'unknown') gap('LAW_ID_UNVERIFIED', ref.evidence_id);
    if (new Set(statute.date_roles).size !== statute.date_roles.length) block('DUPLICATE_DATE_ROLE', key);
    for (const role of statute.date_roles) {
      if (!plan.event_dates.some(d => d.role === role)) block('DATE_ROLE_NOT_FOUND', role);
      coveredDates.add(role);
    }
  }
  for (const role of new Set([...issue.required_date_roles, ...analysis.timing.date_roles])) {
    if (!coveredDates.has(role)) gap('LAW_DATE_ROLE_REQUIRED', role, { kind: 'date', id: role });
  }
  const temporal = basis.temporal_application;
  if (temporal.status === 'unresolved') gap('TEMPORAL_APPLICATION_UNRESOLVED', temporal.reason);
  if (!temporal.citations.length) gap('TEMPORAL_SOURCE_REQUIRED', '부칙·개정 적용 관계의 원문 근거를 제출하세요.');
  for (const citation of temporal.citations) checkCitation(citation, 'legal_basis.temporal_application');

  const authorities = new Map(basis.authorities.map(a => [a.evidence_id, a]));
  if (authorities.size !== basis.authorities.length) block('DUPLICATE_AUTHORITY', '같은 자료는 한 번만 평가하세요.');
  const cited = [...substantiveCitations(analysis), ...answerCitations];
  // Timing, counter resolution and subsequent-treatment sources can change a
  // conclusion too. Their receipts must not bypass the same applicability map.
  const allCitations = [...cited, ...basis.authorities.flatMap(a => a.subsequent_review.citations)];
  const required = new Set([...allCitations.map(c => c.evidence_id), ...analysis.counter_evidence.map(c => c.evidence_id)]);
  for (const id of required) {
    const e = byId.get(id);
    if (isStatute(e)) {
      if (!statuteIds.has(id)) gap('STATUTE_REVIEW_REQUIRED', id);
    } else if (e && !authorities.has(id)) gap('AUTHORITY_REVIEW_REQUIRED', id);
  }
  for (const authority of basis.authorities) {
    const id = authority.evidence_id, receipt = byId.get(id);
    const block: Finding = (code, detail) => emitBlock(code, detail, { kind: 'evidence', id });
    const gap: Finding = (code, detail) => emitGap(code, detail, { kind: 'evidence', id });
    if (!receipt) block('EVIDENCE_NOT_FOUND', id);
    else if (isStatute(receipt)) block('AUTHORITY_SOURCE_REQUIRED', id);
    else if (!receipt.issue_ids.includes(issue.id)) {
      if (!allCitations.some(c => c.evidence_id === id && c.bridge_reason)) block('ISSUE_BRIDGE_REQUIRED', id);
    }
    if (receipt && !isStatute(receipt)) {
      const observed = receipt.identity;
      if (observed?.status === 'conflict') gap('AUTHORITY_IDENTITY_CONFLICT', id);
      else if (!observed || observed.status !== 'observed' || observed.kind === 'unknown') gap('AUTHORITY_IDENTITY_UNVERIFIED', id);
      else if (authority.kind !== observed.kind) block('AUTHORITY_KIND_MISMATCH', id + ': 서버가 관측한 종류와 모델 선언이 다릅니다.');
    }
    if (!authority.statute_evidence_ids.length) gap('AUTHORITY_STATUTE_REQUIRED', id);
    if (new Set(authority.statute_evidence_ids).size !== authority.statute_evidence_ids.length
      || authority.statute_evidence_ids.some(ref => !statuteIds.has(ref))) block('AUTHORITY_STATUTE_REFERENCE', id);
    if (authority.disposition === 'unresolved' || authority.law_version_relation === 'unverified') gap('AUTHORITY_LAW_UNRESOLVED', id);
    if (authority.disposition === 'applied' && authority.law_version_relation === 'different_rule') block('AUTHORITY_LAW_CONTRADICTION', id);
    if (authority.disposition !== 'applied' && cited.some(c => c.evidence_id === id && c.relation === 'direct')) block('AUTHORITY_DISPOSITION_CONTRADICTION',
      id + ': 사건 주장에 대한 direct 인용과 applied가 아닌 처리가 모순됩니다. 구별한 판결의 과거 사실·법리 설명 인용은 background로 표시하고, 현재 사건의 비교·적용 결론은 실제 적용 가능한 조문·후속 자료의 direct 인용으로 뒷받침하세요. 구별 판결을 억지로 applied로 바꾸거나 direct_support 같은 새 enum을 만들지 마세요.');
    if (authority.subsequent_review.status === 'unresolved') gap('SUBSEQUENT_TREATMENT_UNRESOLVED', id);
    const subsequent = coverage?.obligations.filter(o => o.issue_id === issue.id && o.purpose === 'subsequent'
      && o.document_key === (receipt?.identity ? documentKey(receipt.identity) : id)) ?? [];
    const ids = authority.subsequent_review.search_attempt_ids ?? [];
    const followupOnly = coverage?.candidates.some(c => c.key === (receipt?.identity ? documentKey(receipt.identity) : id)
      && requiresCoreAdoption(c)) && authority.disposition === 'distinguished'
      && !cited.some(c => c.evidence_id === id && c.relation !== 'background');
    const noFurtherSearch = Boolean(followupOnly) && subsequent.length === 0;
    if (noFurtherSearch && ids.length) gap('SUBSEQUENT_REFERENCE_NOT_REQUIRED', id + ': 구별한 후속 발견 자료에 추가 검색 의무가 없습니다. 다른 자료의 조회 ID를 빼고 search_attempt_ids=[]로 수정하세요. 구별 이유를 유지하고 추가 조회를 만들지 마세요.');
    const performed = noFurtherSearch || subsequent.length > 0 && subsequent.every(o => isCoverageComplete(o) && o.attempt_ids.every(a => ids.includes(a)))
      && ids.every(a => subsequent.some(o => o.attempt_ids.includes(a)));
    if (!performed) gap('SUBSEQUENT_SEARCH_REQUIRED', id + ': 동일 원문 재인용은 후속 검색 수행 증거가 아닙니다.');
    const references = authority.subsequent_review.citations;
    for (const citation of references) checkCitation(citation, 'legal_basis.subsequent_review');
    // A background quotation may distinguish a later decision, but it must come from
    // a body observed for this issue and discovered by this authority's follow-up.
    const citedBodies = coverage?.effective_evidence.filter(e => e.issue_ids.includes(issue.id) && e.identity?.status === 'observed'
      && e.units.every(u => u.source_access === 'available' && u.body_scope === 'body_returned')
      && references.some(ref => ref.evidence_id === e.evidence_id
        && e.passages.some(p => p.passage_id === ref.passage_id && p.body_scope === 'body_returned' && p.text.includes(ref.quote)))) ?? [];
    const missingSource = subsequent.some(o => o.candidate_ids.length && !coverage?.candidates.some(c =>
      o.candidate_ids.includes(c.candidate_id) && c.issue_ids.includes(issue.id) && candidateBody(c, citedBodies).length));
    if ((!performed && !references.length) || missingSource) gap('SUBSEQUENT_SOURCE_REQUIRED', id);
  }
}
