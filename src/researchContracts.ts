import { z } from 'zod';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { calendarValue } from './dates.js';
import { publicSessionSchema } from './publicAccess.js';
import { Citation, CheckTarget, LegalTest, Application, ExcludedTest, AuthorityConflict, StrongestOpposition, TestExpressionSchema, TestResult,
  AnswerBlock, FindingResponse, PacketCursor, PrepareReasoningReview, SubmitReasoningReview, expressionDefinitions } from './reasoningContracts.js';
import { compactPublishedSchema } from './schemaCompact.js';
export { Citation } from './reasoningContracts.js';

const text = (max: number) => z.string().min(1).max(max).refine(v => v.trim().length > 0, 'Must not be blank');
const id = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/);
const ids = (max: number) => z.array(id).max(max);
const uuid = z.guid();
const unique = (values: string[]) => new Set(values).size === values.length;
const otherHomeDisposals = z.enum(['none', 'reported']).optional();
const Fact = z.object({ id, description: text(1000), status: z.enum(['provided', 'unknown', 'assumed']),
  value: text(2000).nullable(), source: z.string().max(1000), other_home_disposals: otherHomeDisposals }).strict().refine(v =>
  v.status === 'unknown' ? v.value === null : v.value !== null && v.source.trim().length > 0, 'Inconsistent fact')
  .refine(v => !v.other_home_disposals || v.id === 'housing_timeline' && v.status === 'provided',
    'Disposal history requires a provided housing_timeline');
const EventDate = z.object({ role: id, value: z.string().max(10).nullable(), precision: z.enum(['day', 'month', 'year', 'unknown']),
  basis: z.enum(['provided', 'assumed', 'unknown']), source: z.string().max(1000) }).strict().refine(v =>
  v.precision === 'unknown' ? v.value === null && v.basis === 'unknown'
    : v.value !== null && v.basis !== 'unknown' && v.source.trim().length > 0 && calendarValue(v.value, v.precision), 'Inconsistent date');
const ScopeTrack = z.object({ id, party: text(300), legal_question: text(1000), factual_anchor_ids: ids(40).min(1),
  relation: z.enum(['requested', 'answer_dependency', 'independent_notice']), blocks_track_ids: ids(12),
  issue_id: id.nullable(), lifecycle: z.enum(['active', 'candidate', 'deferred', 'overflow']) }).strict();
const ScopeReview = z.object({ mode: z.enum(['question', 'comprehensive']), tracks: z.array(ScopeTrack).min(1).max(64) }).strict();
export const maxPlanIssues = 12;
export const ResearchPlan = z.object({ query: text(20_000),
  issues: z.array(z.object({ id, question: text(1000), required_fact_ids: ids(40), required_date_roles: ids(12),
    profile: z.enum(['general', 'temporary_two_homes']).optional() }).strict()).min(1).max(maxPlanIssues),
  facts: z.array(Fact).max(40), event_dates: z.array(EventDate).max(12), scope_review: ScopeReview.optional(),
}).strict().superRefine((v, ctx) => {
  const facts = new Set(v.facts.map(f => f.id)), dates = new Set(v.event_dates.map(d => d.role)), issues = new Set(v.issues.map(i => i.id));
  for (const [key, values] of [['issues', v.issues.map(i => i.id)], ['facts', [...v.facts.map(f => f.id)]], ['event_dates', v.event_dates.map(d => d.role)]] as const) {
    if (!unique([...values])) ctx.addIssue({ code: 'custom', path: [key], message: 'Duplicate identifier' });
  }
  for (const [index, issue] of v.issues.entries()) {
    if (!unique(issue.required_fact_ids) || issue.required_fact_ids.some(f => !facts.has(f))) ctx.addIssue({ code: 'custom', path: ['issues', index, 'required_fact_ids'], message: 'Invalid fact reference' });
    if (!unique(issue.required_date_roles) || issue.required_date_roles.some(d => !dates.has(d))) ctx.addIssue({ code: 'custom', path: ['issues', index, 'required_date_roles'], message: 'Invalid date reference' });
  }
  if (!v.scope_review) return;
  const tracks = new Map(v.scope_review.tracks.map(track => [track.id, track]));
  if (tracks.size !== v.scope_review.tracks.length) ctx.addIssue({ code: 'custom', path: ['scope_review', 'tracks'], message: 'Duplicate scope track identifier' });
  if (![...tracks.values()].some(track => track.relation === 'requested')) ctx.addIssue({ code: 'custom', path: ['scope_review', 'tracks'], message: 'At least one requested track is required' });
  for (const [index, track] of v.scope_review.tracks.entries()) {
    const path = ['scope_review', 'tracks', index] as (string | number)[];
    if (!unique(track.factual_anchor_ids) || track.factual_anchor_ids.some(fact => !facts.has(fact))) ctx.addIssue({ code: 'custom', path: [...path, 'factual_anchor_ids'], message: 'Invalid factual anchor reference' });
    if (!unique(track.blocks_track_ids)) ctx.addIssue({ code: 'custom', path: [...path, 'blocks_track_ids'], message: 'Duplicate blocked track reference' });
    if (track.relation === 'answer_dependency') {
      if (!track.blocks_track_ids.length || track.blocks_track_ids.some(target => tracks.get(target)?.relation !== 'requested')) ctx.addIssue({ code: 'custom', path: [...path, 'blocks_track_ids'], message: 'Answer dependencies must block an existing requested track' });
    } else if (track.blocks_track_ids.length) ctx.addIssue({ code: 'custom', path: [...path, 'blocks_track_ids'], message: 'Only answer dependencies may block requested tracks' });
    if (track.lifecycle === 'active' ? !track.issue_id || !issues.has(track.issue_id) : track.issue_id !== null) ctx.addIssue({ code: 'custom', path: [...path, 'issue_id'], message: 'Active tracks require an issue; non-active tracks must not claim one' });
    if (track.relation === 'requested' && track.lifecycle !== 'active') ctx.addIssue({ code: 'custom', path: [...path, 'lifecycle'], message: 'Requested tracks must be active' });
  }
});
const ref = { research_id: uuid, expected_revision: z.number().int().positive() };
export const maxReuseEvidenceIds = 32;
const Answer = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('fact'), value: text(2000), source: text(1000), other_home_disposals: otherHomeDisposals }).strict(),
  z.object({ kind: z.literal('date'), value: text(10), precision: z.enum(['day', 'month', 'year']), source: text(1000) }).strict(),
  z.object({ kind: z.literal('unknown'), reason: text(1000) }).strict(),
]).refine(a => a.kind !== 'date' || calendarValue(a.value, a.precision), 'Invalid calendar date');
const RequirementAssessment = z.object({ requirement_id: uuid,
  status: z.enum(['unresolved', 'required', 'not_required_for_question']), reason: text(1000), scope_issue_id: id.optional(),
  basis: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('source'), citation: Citation, version: text(100) }).strict(),
    z.object({ kind: z.literal('profile'), profile_key: text(160) }).strict(),
  ]).optional() }).strict().refine(v => v.status === 'unresolved' || Boolean(v.basis), 'A necessity decision requires an observed source or registered profile basis');
const assessment = { status: z.enum(['addressed', 'unresolved', 'not_required']), reason: text(2000) };
const citedAssessment = z.object({ status: z.enum(['addressed', 'unresolved']), reason: text(2000),
  citations: z.array(Citation).max(8), search_attempt_ids: z.array(uuid).max(40).optional() }).strict();
const LegalBasis = z.object({
  // An amendment may require a separate citation per article, up to the session receipt budget.
  statutes: z.array(z.object({ citation: Citation, version: text(100), date_roles: ids(12), reason: text(2000) }).strict()).max(32),
  temporal_application: citedAssessment.extend({ citations: z.array(Citation).max(32) }),
  authorities: z.array(z.object({ evidence_id: uuid,
    kind: z.enum(['supreme_court', 'lower_court', 'constitutional_court', 'tax_appeal', 'administrative_interpretation', 'other']),
    disposition: z.enum(['applied', 'analogy', 'distinguished', 'unresolved']), statute_evidence_ids: z.array(uuid).max(8),
    law_version_relation: z.enum(['same_rule', 'unchanged_relevant_rule', 'different_rule', 'unverified']),
    reason: text(2000), subsequent_review: citedAssessment,
  }).strict()).max(32),
}).strict();
const IssueAnalysis = z.object({ issue_id: id, conclusion_mode: z.enum(['definitive', 'conditional', 'withheld']),
  withholding_reason: z.string().max(2000), claims: z.array(z.object({ id, text: text(3000), requirements: z.array(text(1000)).min(1).max(8),
    fact_ids: ids(40), citations: z.array(Citation).max(8), test_expression: TestExpressionSchema.optional(), test_result: TestResult.optional(),
    application: z.array(Application).max(24).optional() }).strict()).max(12),
  legal_tests: z.array(LegalTest).max(24).optional(), excluded_tests: z.array(ExcludedTest).max(24).optional(),
  authority_conflicts: z.array(AuthorityConflict).max(24).optional(), strongest_opposition: StrongestOpposition.optional(),
  counter_evidence: z.array(z.object({ evidence_id: uuid, disposition: z.enum(['resolved', 'unresolved', 'irrelevant']), reason: text(2000),
    resolution_citations: z.array(Citation).max(8).optional() }).strict()).max(32),
  unknowns: z.array(text(1000)).max(20), next_queries: z.array(text(1000)).max(12),
  blocking_conditions: z.array(z.object({ text: text(2000), requirement_ids: z.array(uuid).max(40), gap_ids: z.array(text(80)).max(40) }).strict()).max(24).optional(),
  timing: z.object({ ...assessment, date_roles: ids(12) }).strict(), exceptions: z.object(assessment).strict(),
  legal_basis: LegalBasis.optional(), // Legacy callers receive a review gap rather than a schema error.
}).strict();
const ScopeAssessment = z.object({ track_id: id,
  status: z.enum(['supported', 'excluded', 'conditional', 'unresolved', 'pending', 'deferred', 'overflow']),
  reason: text(2000), fact_ids: ids(40), evidence_ids: z.array(uuid).max(16) }).strict();
const researchViewNames = ['summary', 'full', 'plan', 'attempts', 'obligations', 'candidates', 'worklist', 'evidence_index', 'manifests', 'jobs', 'requirements', 'requirement_history', 'review_packet'] as const;
const ResearchCursor = z.object({ research_id: uuid, revision: z.number().int().positive(), state_version: z.number().int().positive(),
  view: z.enum(researchViewNames), offset: z.number().int().nonnegative() }).strict();
export const researchSchemas = {
  start_legal_research: z.object({ plan: ResearchPlan }).strict(),
  update_legal_research: z.object({ ...ref, plan: ResearchPlan.optional(), expected_state_version: z.number().int().positive(),
    requirement_assessments: z.array(RequirementAssessment).min(1).max(40).optional(),
    scope_promotions: z.array(z.object({ track_id: id, issue_id: id }).strict()).min(1).max(64).optional(),
  }).strict().superRefine((v, ctx) => {
      if ([v.plan, v.requirement_assessments, v.scope_promotions].filter(Boolean).length !== 1)
        ctx.addIssue({ code: 'custom', message: 'Supply exactly one of plan, requirement_assessments or scope_promotions' });
    }),
  get_legal_research: z.object({ research_id: uuid, evidence_ids: z.array(uuid).max(4).optional(),
    view: z.enum(researchViewNames).optional(), limit: z.number().int().min(1).max(20).default(10), cursor: ResearchCursor.optional(),
    packet_id: uuid.optional(), packet_manifest_hash: text(64).optional(), packet_cursor: PacketCursor.optional() }).strict()
    .refine(v => !v.evidence_ids || !v.view && !v.cursor, 'Use evidence_ids or a view, not both')
    .refine(v => !v.cursor || v.cursor.view === v.view && !['summary', 'full', 'plan', 'review_packet'].includes(v.view), 'Cursor requires its original paged view')
    .refine(v => v.view === 'review_packet' ? Boolean(v.packet_id && v.packet_manifest_hash) && !v.cursor && !v.evidence_ids
      : !v.packet_id && !v.packet_manifest_hash && !v.packet_cursor, 'Packet pages require packet_id and packet_manifest_hash'),
  reuse_legal_evidence: z.object({ ...ref, issue_ids: ids(12).min(1), evidence_ids: z.array(uuid).min(1).max(maxReuseEvidenceIds) }).strict(),
  answer_legal_question: z.object({ ...ref, expected_state_version: z.number().int().positive(), question_id: text(128), answer: Answer }).strict(),
  research_legal_sources: z.object({ ...ref, issue_ids: ids(12).min(1), purpose: z.enum(['support', 'counter', 'context', 'timing']),
    tool: text(128), arguments: z.record(z.string(), z.unknown()), request_id: uuid.optional(), candidate_id: text(80).optional() }).strict(),
  run_required_legal_research: z.object({ ...ref, request_id: uuid, max_steps: z.number().int().min(1).max(4).default(4) }).strict(),
  review_legal_reasoning: z.object({ ...ref, expected_state_version: z.number().int().positive(), draft_answer: text(50_000),
    analysis: z.array(IssueAnalysis).min(1).max(12), scope_assessments: z.array(ScopeAssessment).max(64).optional(),
    correction_needed: z.boolean().optional().default(false), reasoning_contract_version: z.union([z.literal(1), z.literal(2)]).optional(),
    answer_blocks: z.array(AnswerBlock).min(1).max(64).optional(), finding_responses: z.array(FindingResponse).max(96).optional() }).strict()
    .superRefine((v, ctx) => {
      if (v.reasoning_contract_version === 2) {
        if (!v.answer_blocks || v.analysis.some(a => !a.legal_tests || !a.excluded_tests || !a.authority_conflicts || !a.strongest_opposition
          || a.claims.some(c => !c.test_expression || !c.test_result || !c.application)))
          ctx.addIssue({ code: 'custom', message: 'v2 requires answer_blocks, legal_tests, excluded_tests, authority_conflicts, strongest_opposition and each claim application/expression/result' });
      } else if (v.answer_blocks || v.finding_responses || v.analysis.some(a => a.legal_tests || a.excluded_tests || a.authority_conflicts || a.strongest_opposition
        || a.claims.some(c => c.test_expression || c.test_result || c.application))) ctx.addIssue({ code: 'custom', message: 'v2 fields require reasoning_contract_version:2' });
    }),
  prepare_reasoning_review: PrepareReasoningReview,
  submit_reasoning_review: SubmitReasoningReview,
};
export type Plan = z.infer<typeof ResearchPlan>;
export type RequirementAssessmentInput = z.infer<typeof RequirementAssessment>;
export type RetrieveInput = z.infer<typeof researchSchemas.research_legal_sources>;
export type ReviewInput = z.infer<typeof researchSchemas.review_legal_reasoning>;
export type CitationInput = z.infer<typeof Citation>;
export type IssueAnalysisInput = z.infer<typeof IssueAnalysis>;
export type ScopeAssessmentInput = z.infer<typeof ScopeAssessment>;
export type InterviewAnswer = z.infer<typeof researchSchemas.answer_legal_question>;
export type ResearchTool = keyof typeof researchSchemas;
export const researchRoutes: Record<ResearchTool, string> = {
  start_legal_research: 'start', update_legal_research: 'update', get_legal_research: 'status',
  reuse_legal_evidence: 'reuse',
  research_legal_sources: 'retrieve', review_legal_reasoning: 'review',
  run_required_legal_research: 'run',
  answer_legal_question: 'answer',
  prepare_reasoning_review: 'prepare-review', submit_reasoning_review: 'submit-review',
};
const publishedDescriptions: Record<ResearchTool, string> = {
  start_legal_research: '사건 판단 연구를 시작하고 쟁점·필수 사실·기준일을 등록합니다. 응답의 next_step_guide를 따르세요.',
  update_legal_research: '계획 교체·요건 평가·독립 안내 승격 중 하나를 반영합니다. 최신 revision과 state_version을 expected_revision과 expected_state_version에 넣으세요.',
  get_legal_research: '현재 연구 요약, 페이지별 목록(worklist/requirements/evidence_index 등), 또는 선택 원문(evidence_ids)을 조회합니다.',
  reuse_legal_evidence: '계획 revision 변경 후 보관 중인 기존 원문을 현재 쟁점에 다시 연결합니다.',
  answer_legal_question: 'interview.next_question에 대한 사용자 답변(사실·날짜·미확인) 1건을 기록합니다.',
  research_legal_sources: '공식 법령·판례·예규 도구를 호출해 연구에 귀속된 evidence_id와 원문을 확보합니다.',
  run_required_legal_research: '확보된 법령 조문 앵커로 필수 판례·예규·후속 검색을 최대 4단계 자동 진행합니다.',
  review_legal_reasoning: '최종 초안의 주장·원문 인용·반론·적용 시점·범위 연결 구조를 검사합니다.',
  prepare_reasoning_review: '저장된 v2 분석과 답변으로 재검토 자료 묶음(review_packet)을 생성합니다.',
  submit_reasoning_review: 'review_packet 전체를 검토한 결과(revise/qualified/no_detected_issue)를 제출합니다.',
};
export const researchTools: Tool[] = (Object.keys(researchSchemas) as ResearchTool[]).map(name => {
  const { $schema: _schema, ...inputSchema } = z.toJSONSchema(researchSchemas[name], { io: 'input',
    override: ({ zodSchema, jsonSchema }) => {
      if (Object.is(zodSchema, TestExpressionSchema)) {
        for (const key of Object.keys(jsonSchema)) delete jsonSchema[key];
        jsonSchema.$ref = '#/$defs/TestExpression4';
      }
    } });
  return { name, description: publishedDescriptions[name], inputSchema: { ...inputSchema,
    ...(name === 'review_legal_reasoning' ? { $id: 'urn:taxlab:review-input:v2', $defs: expressionDefinitions } : {}),
    properties: { ...('properties' in inputSchema ? inputSchema.properties as object : {}), client_session: publicSessionSchema },
    ...(name === 'update_legal_research' ? { oneOf: [
      { required: ['plan'], not: { anyOf: [{ required: ['requirement_assessments'] }, { required: ['scope_promotions'] }] } },
      { required: ['requirement_assessments'], not: { anyOf: [{ required: ['plan'] }, { required: ['scope_promotions'] }] } },
      { required: ['scope_promotions'], not: { anyOf: [{ required: ['plan'] }, { required: ['requirement_assessments'] }] } },
    ] } : {}) } as Tool['inputSchema'],
    annotations: { readOnlyHint: name === 'get_legal_research', destructiveHint: false, idempotentHint: name === 'get_legal_research' || name === 'run_required_legal_research', openWorldHint: name === 'research_legal_sources' || name === 'run_required_legal_research' } };
});

const { $schema: _cs, ...citationJsonSchema } = z.toJSONSchema(Citation, { io: 'input' }) as Record<string, unknown>;
const { $schema: _ts, ...checkTargetJsonSchema } = z.toJSONSchema(CheckTarget, { io: 'input' }) as Record<string, unknown>;

function stripV2ReviewFields(schema: Record<string, any>): Record<string, any> {
  delete schema.$defs;
  if (schema.properties) {
    for (const key of ['reasoning_contract_version', 'answer_blocks', 'finding_responses']) {
      delete schema.properties[key];
    }
    const analysisProps = schema.properties.analysis?.items?.properties;
    if (analysisProps) {
      for (const key of ['legal_tests', 'excluded_tests', 'authority_conflicts', 'strongest_opposition']) {
        delete analysisProps[key];
      }
      const claimProps = analysisProps.claims?.items?.properties;
      if (claimProps) {
        for (const key of ['test_expression', 'test_result', 'application']) delete claimProps[key];
      }
    }
  }
  return schema;
}

export function publishedResearchTools(reasoningV2Enabled: boolean, publicAccessEnabled = true): Tool[] {
  return researchTools
    .filter(tool => reasoningV2Enabled || !['prepare_reasoning_review', 'submit_reasoning_review'].includes(tool.name))
    .map(tool => {
      let rawSchema = structuredClone(tool.inputSchema) as Record<string, any>;
      if (!publicAccessEnabled && rawSchema.properties) {
        delete rawSchema.properties.client_session;
      }
      if (!reasoningV2Enabled && tool.name === 'get_legal_research' && rawSchema.properties) {
        for (const key of ['packet_id', 'packet_manifest_hash', 'packet_cursor']) delete rawSchema.properties[key];
        if (Array.isArray(rawSchema.properties.view?.enum)) {
          rawSchema.properties.view.enum = rawSchema.properties.view.enum.filter((v: string) => v !== 'review_packet');
        }
        if (Array.isArray(rawSchema.properties.cursor?.properties?.view?.enum)) {
          rawSchema.properties.cursor.properties.view.enum = rawSchema.properties.cursor.properties.view.enum.filter((v: string) => v !== 'review_packet');
        }
      }
      if (tool.name === 'review_legal_reasoning') {
        delete rawSchema.properties?.correction_needed;
        if (Array.isArray(rawSchema.required)) rawSchema.required = rawSchema.required.filter((k: string) => k !== 'correction_needed');
        if (!reasoningV2Enabled) rawSchema = stripV2ReviewFields(rawSchema);
      }
      // Keep v1 published schemas $ref-free so OpenAI/Codex/Qwen tool-schema sanitizers never drop Citation fields.
      const defs: Record<string, Record<string, unknown>> = reasoningV2Enabled
        ? { Citation: citationJsonSchema, CheckTarget: checkTargetJsonSchema }
        : {};
      const inputSchema = compactPublishedSchema(rawSchema, defs) as Tool['inputSchema'];
      return { ...tool, inputSchema };
    });
}

export const researchActionPaths = Object.fromEntries(publishedResearchTools(false).map(tool => ['/api/research/' + researchRoutes[tool.name as ResearchTool], { post: {
  operationId: tool.name, description: tool.description, 'x-openai-isConsequential': false,
  requestBody: { required: true, content: { 'application/json': { schema: tool.inputSchema } } },
  responses: { '200': { description: 'Research state or structural review. Inspect failed attempts and gaps. Never legal approval.', content: { 'application/json': { schema: {
    type: 'object', properties: { client_session: publicSessionSchema, research_id: { type: 'string' }, revision: { type: 'integer' }, state_version: { type: 'integer' },
      status: { type: 'string' }, legal_verification: { type: 'string' }, evidence: { type: 'array', items: { type: 'object', additionalProperties: true } },
      findings: { type: 'array', items: { type: 'object', additionalProperties: true } },
      question_scope_complete: { type: 'boolean' }, declared_scope_review_complete: { type: 'boolean' },
      scope_completion: { type: 'object', additionalProperties: true } }, additionalProperties: true,
  } } } }, default: { description: 'Authentication, invalid input, stale session/revision, capacity or shutdown error.' } },
} }]));
