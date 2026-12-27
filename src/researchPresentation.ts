import { ServiceError } from './contracts.js';
import { maxReuseEvidenceIds, type Plan, type ResearchTool } from './researchContracts.js';
import type { ResearchEvidence } from './researchEvidence.js';
import type { Requirement } from './researchRequirements.js';
import { isContextPassage, conflictsWithCandidate, hasVersionedBody } from './researchBodyPolicy.js';
import { storedBytes, verifyManifest, type DocumentManifest } from './researchStorage.js';
import { answerWritingGuide, researchReadingGuide } from './evidence.js';
import { reviewRecoveryGuide } from './inputDiagnostics.js';
import { buildStageGuide, type RequirementSourceGuide } from './stageGuides.js';

type RecordValue = Record<string, any>;
export const researchResponseContract = 'research-response-v3-fidelity-20261002';
const sizeLimit = 30_000; // Leave room for the authoritative public continuation handle and JSON envelope.
const pick = (value: RecordValue, names: string[]) => Object.fromEntries(names.filter(k => k in value).map(k => [k, value[k]]));
const identityFields = ['status', 'research_id', 'revision', 'state_version', 'expires_at', 'policy_version', 'pending', 'remaining_attempts', 'last_review', 'legal_verification',
  'reasoning_contract_version', 'reasoning_artifact', 'review_content_hash', 'ready_for_answer', 'structure_current', 'answer_binding'];
function collections(state: RecordValue): Record<string, any[]> {
  return { attempts: state.attempts ?? [], obligations: state.coverage?.obligations ?? [], candidates: state.coverage?.candidates ?? [],
    worklist: state.review_worklist ?? [], manifests: state.manifests ?? [], jobs: state.jobs ?? [], requirements: state.requirements ?? [], requirement_history: state.requirement_history ?? [],
    evidence_index: (state.evidence_index ?? state.evidence ?? []).map((e: ResearchEvidence) => pick(e,
      ['evidence_id', 'manifest_id', 'document_id', 'document_version', 'revision', 'source_revision', 'issue_ids', 'body_scope', 'ambiguous_articles', 'identity', 'observed_at', 'maintenance'])) };
}

function requirementSourceGuide(state: RecordValue, requirements: (Requirement & { missing?: boolean })[],
  canRetrieve: boolean): RequirementSourceGuide | undefined {
  const plan: Plan | undefined = state.plan;
  const pending = requirements.filter(r => r.status === 'unresolved' && r.missing !== false);
  const hasUnmapped = pending.some(r => r.scope_status === 'unmapped');
  const issues = (plan?.issues ?? []).filter(issue => hasUnmapped || pending.some(r => r.scope_status === 'current' && r.issue_id === issue.id));
  if (!issues.length || state.pending) return undefined;

  const evidence: ResearchEvidence[] = state.evidence ?? [];
  const manifests: DocumentManifest[] = state.manifests ?? [];
  const complete = new Map(manifests.filter(m => m.complete && verifyManifest(m, evidence)).map(m => [m.manifest_id, m]));
  const candidates = evidence.filter(e => e.manifest_id && complete.has(e.manifest_id)
    && hasVersionedBody(e) && !conflictsWithCandidate(state.coverage?.candidates ?? [], e)
    && e.passages.some(p => p.body_scope === 'body_returned' && !isContextPassage(p))).reverse();
  const rebindable = candidates.filter(e => complete.get(e.manifest_id!)!.evidence_ids.length <= maxReuseEvidenceIds);
  const reuseManifests = new Map<string, Pick<DocumentManifest, 'manifest_id' | 'evidence_ids'>>();
  const steps = issues.map((issue): RequirementSourceGuide['issues'][number] => {
    const current = candidates.find(e => e.revision === state.revision && e.issue_ids.includes(issue.id));
    if (current) return { issue_id: issue.id, action: 'assess', evidence_id: current.evidence_id };
    const saved = rebindable.find(e => e.issue_ids.includes(issue.id)) ?? rebindable[0];
    if (saved) {
      const { manifest_id, evidence_ids } = complete.get(saved.manifest_id!)!;
      reuseManifests.set(manifest_id, { manifest_id, evidence_ids });
      return { issue_id: issue.id, action: 'reuse', manifest_id };
    }
    return { issue_id: issue.id, action: canRetrieve ? 'retrieve' : 'review_with_gaps' };
  });
  return { issues: steps, ...(reuseManifests.size ? { reuse_manifests: [...reuseManifests.values()] } : {}) };
}

/** Public presentation only: the deterministic reviewer still consumes the entire server state. */
export function presentResearch(
  name: ResearchTool,
  raw: unknown,
  state: RecordValue,
  opts: { firstSession?: boolean; reasoningV2Enabled?: boolean } = {},
): RecordValue {
  const input = raw as RecordValue;
  if (name === 'prepare_reasoning_review' || name === 'submit_reasoning_review' || name === 'get_legal_research' && input.view === 'review_packet')
    return { ...state, response_contract: researchResponseContract };
  if (name === 'review_legal_reasoning') return { ...state, response_mode: 'review', response_contract: researchResponseContract,
    answer_writing_guide: answerWritingGuide, review_recovery: { ...reviewRecoveryGuide, review_performed: true, review_status: state.status } };
  const head = { ...pick(state, identityFields), response_contract: researchResponseContract };
  const lists = collections(state);
  const isBodyEvidence = (e: RecordValue) => e.body_scope === undefined || e.body_scope === 'body_returned';
  const currentEvidenceCount = lists.evidence_index.filter(
    (e: RecordValue) => (e.revision === undefined || e.revision === state.revision) && isBodyEvidence(e),
  ).length;
  const priorRevisionEvidenceCount = lists.evidence_index.filter(
    (e: RecordValue) => e.revision !== undefined && e.revision !== state.revision && isBodyEvidence(e),
  ).length;
  const hasUnmappedRequirements = lists.requirements.some((r: RecordValue) => r.scope_status === 'unmapped');
  const available = state.recovery?.available_actions ?? [];
  const retrievalAllowed = available.includes('retrieve');
  // Search can proceed without storing another body; requirement assessment needs a receipt.
  const requirementRetrievalAllowed = retrievalAllowed
    && (state.recovery?.remaining_receipts ?? 1) > 0 && (state.recovery?.remaining_body_bytes ?? 1) > 0;
  if (name === 'get_legal_research' && input.evidence_ids) return { ...head, response_mode: 'selected_evidence',
    evidence: state.evidence, evidence_selection: state.evidence_selection,
    source_reading_guide: researchReadingGuide(state.evidence),
    evidence_index: lists.evidence_index,
    manifests: (state.manifests ?? []).filter((m: RecordValue) => m.evidence_ids.some((id: string) => input.evidence_ids.includes(id))),
    note: '선택한 원문만 반환합니다. 본문은 저장한 바이트 그대로이며 다른 원문은 evidence_index 페이지에서 확인하세요.' };
  if (name === 'get_legal_research' && input.view === 'full') return { ...state,
    response_mode: 'explicit_full', response_contract: researchResponseContract,
    note: '명시적으로 요청한 전체 상태입니다. 일반 진행 응답은 요약이며 원문 읽기는 evidence_ids를 권장합니다.' };
  if (name === 'get_legal_research' && input.view === 'plan') return { ...head, response_mode: 'explicit_plan', plan: state.plan };
  if (name === 'get_legal_research' && input.view && input.view !== 'summary') {
    const all = lists[input.view];
    if (!all) throw new ServiceError(400, 'RESEARCH_VIEW_INVALID');
    const cursor = input.cursor;
    if (cursor && (cursor.research_id !== state.research_id || cursor.revision !== state.revision
      || cursor.state_version !== state.state_version || cursor.view !== input.view)) throw new ServiceError(409, 'RESEARCH_STATE_CHANGED');
    const start = cursor?.offset ?? 0, limit = input.limit ?? 10;
    if (start > all.length) throw new ServiceError(400, 'RESEARCH_CURSOR_INVALID');
    const items: unknown[] = [];
    for (const item of all.slice(start, start + limit)) {
      // Pages carry complete items. No truncation of a required candidate, receipt, or fact.
      if (items.length && storedBytes([...items, item]) > 65_536) break;
      items.push(item);
    }
    const end = start + items.length, hasMore = end < all.length;
    const hasPendingRequirements = input.view === 'requirements'
      && ((state.interview?.assessment_pending_count ?? 0) > 0
        || lists.requirements.some((r: RecordValue) => r.status === 'unresolved' && r.missing !== false));
    const pageGuide = hasPendingRequirements
      ? buildStageGuide({
        tool: name,
        nextAction: 'assess_requirements',
        pending: Boolean(state.pending),
        retrievalAllowed: requirementRetrievalAllowed,
        hasMore,
        evidenceCount: currentEvidenceCount,
        priorRevisionEvidenceCount,
        hasUnmappedRequirements,
        requirementSources: requirementSourceGuide(state, lists.requirements, requirementRetrievalAllowed),
      })
      : hasMore ? buildStageGuide({ tool: name, hasMore: true }) : undefined;
    return { ...head, response_mode: 'page', collection: input.view, items,
      ...(pageGuide ? { next_step_guide: pageGuide } : {}),
      page: { total: all.length, offset: start, has_more: hasMore, next_cursor: hasMore ? { research_id: state.research_id,
        revision: state.revision, state_version: state.state_version, view: input.view, offset: end } : null } };
  }
  const progress = state.retrieval_progress ?? {}, interview = state.interview ?? {};
  const nextStep = retrievalAllowed && progress.state !== 'waiting_for_retry' ? progress.next_step : null;
  const assessingRequirements = interview.next_action === 'assess_requirements';
  const out: RecordValue = { ...head, response_mode: 'summary', recovery: state.recovery,
    ...(state.model_review ? { model_review: { ...pick(state.model_review, ['status', 'result', 'reviewer', 'review_number', 'accepted_count', 'remaining']),
      findings_count: state.model_review.findings?.length ?? 0, blocking_findings_count: state.model_review.findings?.filter((f: RecordValue) => f.blocking).length ?? 0,
      details: { research_id: state.research_id, view: 'full' } } } : {}),
    ...(state.job ? { job: state.job } : {}), ...(state.replayed ? { replayed: true } : {}),
    retrieval_progress: { ...pick(progress, ['state', 'pending_search_count', 'source_gap_count', 'retry_after_ms']),
      missing_body_candidate_count: progress.missing_body_candidate_ids?.length ?? 0,
      next_step: nextStep,
      retrieval_allowed: available.includes('retrieve') },
    interview: { ...pick(interview, ['next_action', 'next_question', 'unresolved_count', 'assessment_pending_count', 'coverage', 'fact_verification', 'legal_verification']),
      details_view: 'requirements' },
    collections: Object.fromEntries(Object.entries(lists).map(([view, items]) => [view, { total: items.length,
      read: { research_id: state.research_id, view, limit: 10 } }])),
    plan_read: { research_id: state.research_id, view: 'plan' },
    note: '진행 요약입니다. 전체 후보·조회 이력·요건 평가는 collections의 페이지로 모두 확인하세요. 원문은 evidence_ids로 읽으세요. job.completed는 한 작업의 종료이며 법률 판단 완료가 아닙니다.' };
  const profiles = (state.plan?.issues ?? []).map((i: RecordValue) => i.profile).filter(Boolean);
  const hasDeferredNotice = (state.plan?.scope_review?.tracks ?? []).some(
    (t: RecordValue) => t.relation === 'independent_notice' && t.lifecycle === 'deferred' && t.issue_id === null,
  );
  const anchorPending = (state.coverage?.preparation_gaps ?? []).some((g: RecordValue) => g.code === 'ANCHOR_PENDING');
  const guide = buildStageGuide({
    tool: name,
    nextAction: interview.next_action,
    profiles,
    pending: Boolean(state.pending),
    reviewCurrent: Boolean((state.last_review?.current && state.last_review?.status !== 'blocked') || state.ready_for_answer),
    retrievalAllowed: assessingRequirements ? requirementRetrievalAllowed : retrievalAllowed,
    hasNextStep: Boolean(nextStep),
    retryAfterMs: progress.retry_after_ms,
    anchorPending,
    evidenceCount: currentEvidenceCount,
    priorRevisionEvidenceCount,
    hasUnmappedRequirements,
    requirementSources: assessingRequirements
      ? requirementSourceGuide(state, lists.requirements, requirementRetrievalAllowed) : undefined,
    firstSession: opts.firstSession,
    hasDeferredNotice,
    reasoningV2Enabled: opts.reasoningV2Enabled,
  });
  if (guide) out.next_step_guide = guide;
  // A small preview helps clients find the exact source handle; totals/pages always expose omissions.
  out.evidence_index = lists.evidence_index.slice(-4);
  if (out.evidence_index.some((e: RecordValue) => e.ambiguous_articles?.length))
    out.note += ' ambiguous_articles에 표시된 조문은 경계가 불분명합니다. 필요한 조문을 jo로 하나씩 조회한 뒤 인용하세요.';
  out.review_worklist = lists.worklist.slice(0, 2);
  out.requirements = [...lists.requirements].sort((a, b) => Number(b.missing && b.status !== 'not_required_for_question')
    - Number(a.missing && a.status !== 'not_required_for_question')).slice(0, 4);
  out.previews = { evidence_index: { total: lists.evidence_index.length, shown: out.evidence_index.length },
    review_worklist: { total: lists.worklist.length, shown: out.review_worklist.length },
    requirements: { total: lists.requirements.length, shown: out.requirements.length } };
  for (const key of ['review_worklist', 'evidence_index', 'requirements']) {
    while (storedBytes(out) > sizeLimit && out[key].length) { out[key].pop(); out.previews[key].shown--; }
  }
  if (storedBytes(out) > sizeLimit) throw new ServiceError(500, 'RESEARCH_SUMMARY_CONTRACT');
  return out;
}
