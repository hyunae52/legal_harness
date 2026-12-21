type RequirementSourceStep =
  | { issue_id: string; action: 'assess'; evidence_id: string }
  | { issue_id: string; action: 'reuse'; manifest_id: string }
  | { issue_id: string; action: 'retrieve' | 'review_with_gaps' };

export interface RequirementSourceGuide {
  issues: RequirementSourceStep[];
  reuse_manifests?: { manifest_id: string; evidence_ids: string[] }[];
}

export interface StageGuide {
  stage: 'wait' | 'interview' | 'requirements' | 'retrieve' | 'review' | 'page' | 'session';
  rules: string[];
  profile_note?: string;
  requirement_sources?: RequirementSourceGuide;
}

export interface StageGuideContext {
  tool: string;
  nextAction?: string;
  profiles?: string[];
  pending?: boolean;
  reviewCurrent?: boolean;
  retrievalAllowed?: boolean;
  hasNextStep?: boolean;
  retryAfterMs?: number;
  anchorPending?: boolean;
  evidenceCount?: number;
  priorRevisionEvidenceCount?: number;
  hasUnmappedRequirements?: boolean;
  requirementSources?: RequirementSourceGuide;
  hasMore?: boolean;
  firstSession?: boolean;
  hasDeferredNotice?: boolean;
  reasoningV2Enabled?: boolean;
}

/**
 * Always-on MCP instructions (~500 chars).
 * Extension point: future tax-consulting mode adds 1 routing line here and its own guide entry in buildStageGuide().
 */
export const globalInstructions =
  '요청을 먼저 구분하세요. ' +
  '1) 단순 조회(법령·판례·해석례 원문, 문서번호, 시행일, 링크): 조회 도구만 바로 호출하고 사건 연구를 시작하지 마세요. 원문 인용은 괄호 예외·단서까지 보존하고 요약과 구분하세요. ' +
  '2) 조회 주의: 법제처 일련번호와 국세청 ntstDcmId를 혼용하지 말고, 감사원 심사청구 첨부는 read_tax_attachment로 읽으세요. 별표·조례·서식·집행기준 등 접힌 도구는 discover_tools/execute_tool을 사용하세요. ' +
  '3) 사건 적용 판단: start_legal_research로 시작하고 각 응답의 next_step_guide를 따르세요. 조회·구조 검사는 법률 정답 인증이 아닙니다.';

const TEMPORARY_TWO_HOMES_NOTE =
  'temporary_two_homes 프로필: housing_timeline, homes_before_new_acquisition, housing_special_exceptions와 old_home_acquired/new_home_acquired/old_home_transferred 날짜 역할을 확인하세요. 취득 직전 주택 수로 과거 처분 여부를 추정하지 마세요. housing_timeline 사실 또는 그 답변에 다른 주택 처분 이력이 명시적으로 확인된 경우에만 other_home_disposals를 none(없음) 또는 reported(있음)로 기록하세요.';

export function buildStageGuide(ctx: StageGuideContext): StageGuide | undefined {
  const addons: string[] = [];
  if (ctx.firstSession) {
    addons.push('응답의 client_session을 후속 연구 도구 인수에 그대로 전달하고 사용자에게 출력·요구하지 마세요.');
  }
  if (ctx.hasMore) {
    addons.push('다음 항목이 남아 있습니다. page.next_cursor를 그대로 get_legal_research에 전달해 이어 읽으세요.');
  }
  if (ctx.hasDeferredNotice) {
    addons.push('보류된 independent_notice를 기존 쟁점에 연결하려면 전체 plan 대신 update_legal_research의 scope_promotions만 제출하세요.');
  }

  if (ctx.hasMore && ctx.tool === 'get_legal_research' && !ctx.nextAction) {
    return { stage: 'page', rules: addons };
  }

  if (ctx.pending) {
    return {
      stage: 'wait',
      rules: [
        '현재 조회 작업이 진행 중(pending)입니다. 새 변경·검수 호출은 409 RESEARCH_BUSY가 되므로 잠시 후 get_legal_research로 완료 상태를 확인하세요.',
        ...addons,
      ],
    };
  }

  if (ctx.nextAction === 'ask_user') {
    const hasTwoHomes = ctx.profiles?.includes('temporary_two_homes');
    return {
      stage: 'interview',
      rules: [
        'interview.next_question 하나만 자연스럽게 묻고 사용자 답변을 출처와 함께 answer_legal_question에 기록하세요.',
        '모르는 사실은 추측하지 말고 unknown, 월/연도만 알면 그 정밀도로 남기세요.',
        ...addons,
      ],
      ...(hasTwoHomes ? { profile_note: TEMPORARY_TWO_HOMES_NOTE } : {}),
    };
  }

  const hasPriorBody = (ctx.evidenceCount ?? 0) === 0 && (ctx.priorRevisionEvidenceCount ?? 0) > 0;
  const canRetrieve = ctx.retrievalAllowed !== false;
  const buildReviewRules = (prefix: string[] = []) => {
    const rules = [
      ...prefix,
      'review_legal_reasoning 입력: 각 claims[i].text는 draft_answer에 그대로 포함되는 문장이어야 하며, 모든 citation은 {evidence_id(UUID),passage_id,quote(원문복사),relation:"direct"|"analogy"|"background",reason} 5필드를 채우세요.',
      'legal_basis(statutes·부칙/경과조치 temporal_application·authorities의 subsequent_review.search_attempt_ids 포함)와 scope_assessments를 함께 제출하고, 결론을 막는 미확인점·유보 사유는 analysis.blocking_conditions=[{text,requirement_ids,gap_ids}]로 연결하세요.',
    ];
    if (ctx.reasoningV2Enabled) {
      rules.push('해석 검수 v2: reasoning_contract_version:2와 answer_blocks 제출 후 prepare_reasoning_review → get_legal_research(view:review_packet) → submit_reasoning_review 순으로 진행하세요.');
    }
    rules.push(...addons);
    return rules;
  };

  if (ctx.nextAction === 'assess_requirements') {
    const sources = ctx.requirementSources;
    const hasOnlyGaps = sources
      ? sources.issues.every(issue => issue.action === 'review_with_gaps')
      : (ctx.evidenceCount ?? 0) === 0 && !hasPriorBody && !canRetrieve;
    if (hasOnlyGaps) {
      return {
        stage: 'review',
        ...(sources ? { requirement_sources: sources } : {}),
        rules: buildReviewRules([
          '새 조회가 불가하고 해당 쟁점을 평가할 수 있는 원문도 없습니다. 미해결 requirement_ids와 공백을 blocking_conditions에 연결해 조건부·유보 review_legal_reasoning을 제출하세요.',
        ]),
      };
    }
    const reqRules = [];
    if (sources) {
      reqRules.push('requirement_sources.issues에서 평가할 쟁점의 action을 따르세요. assess의 evidence_id는 원문 후보입니다. 실제로 요건을 뒷받침하는 직접 인용을 확인하세요. 재확인한 법령으로 요건을 제외하려면 같은 쟁점에서 get_law_text로 해당 조문을 먼저 조사하세요.');
      if (sources.reuse_manifests) {
        reqRules.push('reuse는 원문이 대상 쟁점과 관련 있는 경우에만 reuse_legal_evidence를 호출하세요. 같은 manifest_id의 reuse_manifests.evidence_ids를 모두 전달하고 대상 issue_id는 issue_ids에 넣으세요.');
      }
      if (sources.issues.some(issue => issue.action === 'retrieve')) {
        reqRules.push('retrieve는 해당 issue_id에 research_legal_sources로 완전한 원문을 확보하세요.');
      }
      if (sources.issues.some(issue => issue.action === 'review_with_gaps')) {
        reqRules.push('review_with_gaps의 미해결 요건은 평가를 제출하지 말고 blocking_conditions에 연결해 조건부·유보로 검수하세요.');
      }
      if (sources.issues.some(issue => issue.action === 'assess' || issue.action === 'reuse')) {
        reqRules.push(canRetrieve ? '후보가 쟁점과 관련 없으면 research_legal_sources로 현재 쟁점의 원문을 확보하세요.'
          : '후보가 쟁점과 관련 없으면 미해결 요건으로 남겨 조건부·유보로 검수하세요.');
      }
    } else if ((ctx.evidenceCount ?? 0) === 0) {
      if (hasPriorBody) {
        reqRules.push('이전 revision에서 확보한 완전한 원문이 있으므로 재조회 대신 reuse_legal_evidence로 현재 쟁점에 재연결한 뒤 요건 필요성을 평가하세요.');
      } else {
        reqRules.push('아직 원문이 없으므로 먼저 research_legal_sources(get_law_text)로 관련 조문 원문을 확보한 뒤 요건 필요성을 평가하세요.');
      }
    }
    if (ctx.hasUnmappedRequirements) {
      reqRules.push('scope_status가 unmapped인 과거 요건은 먼저 확인할 현재 scope_issue_id를 선택하세요. 그 쟁점의 원문으로 제외를 입증할 수 있으면 status:"not_required_for_question"과 scope_issue_id를 지정해 철회하세요.');
    }
    reqRules.push(
      '미평가 요건(unresolved)은 plan 없이 update_legal_research({research_id,expected_revision,expected_state_version,requirement_assessments:[{requirement_id,status:"required"|"not_required_for_question"|"unresolved",reason,basis:{kind:"source",version:"원문document_version",citation:{evidence_id,passage_id,quote,relation:"direct",reason}},scope_issue_id?}]})로 제출하세요. status가 required/not_required_for_question이면 basis(relation:"direct")가 필수입니다.',
      '원문에 근거 없는 막연한 요건은 사용자 질문이나 유보 조건으로 남기지 마세요.',
      ...addons,
    );
    return { stage: 'requirements', rules: reqRules, ...(sources ? { requirement_sources: sources } : {}) };
  }

  if (canRetrieve && !ctx.hasNextStep && (ctx.retryAfterMs ?? 0) > 0) {
    return { stage: 'wait', rules: [
      `공급자 재시도 대기 중입니다. 최소 ${Math.ceil(ctx.retryAfterMs!)}ms 뒤 get_legal_research로 상태를 확인하고 실행 가능한 next_step이 있을 때만 run_required_legal_research를 호출하세요. 대기 중 같은 검색을 반복하지 마세요.`,
      ...addons,
    ] };
  }
  const needsRetrieval = Boolean(
    ctx.retrievalAllowed && ((ctx.evidenceCount ?? 0) === 0 || ctx.anchorPending || ctx.hasNextStep),
  );
  if (needsRetrieval) {
    const needsAnchor = Boolean(ctx.anchorPending || (ctx.evidenceCount ?? 0) === 0);
    const primaryRule = !needsAnchor
      ? '조문 앵커는 이미 확보되었으므로 run_required_legal_research(새 UUID)로 남은 필수 판례·예규·후속 검색(retrieval_progress.next_step)을 이어 진행하세요.'
      : hasPriorBody
        ? '이전 revision 원문은 reuse_legal_evidence로 재연결하고, 새 쟁점 조문 앵커가 필요하면 research_legal_sources(get_law_text: mst/lawId와 구체적 jo 지정)로 확보한 뒤 run_required_legal_research(새 UUID)를 진행하세요.'
        : '먼저 research_legal_sources(get_law_text: mst/lawId와 구체적 jo 지정)로 쟁점 조문 앵커를 확보한 뒤, run_required_legal_research(새 UUID)로 필수 판례·예규·후속 검색을 진행하세요. (check_legal_sources는 앵커 생성이 아닌 보조 재확인용입니다.)';
    return {
      stage: 'retrieve',
      rules: [
        primaryRule,
        '사건 이후 선고·발행된 판례·해석례도 당시 적용 법령을 해석했다면 검토 대상이므로 사건일을 검색 상한으로 자르지 말고, 조회 실패·0건·부분 본문은 근거 부재나 제외(excluded)로 처리하지 마세요.',
        ...addons,
      ],
    };
  }

  if (ctx.reviewCurrent) {
    return addons.length ? { stage: 'session', rules: addons } : undefined;
  }

  if (ctx.nextAction === 'research_sources_and_review' || ctx.nextAction === 'conditional_or_withheld') {
    return { stage: 'review', rules: buildReviewRules() };
  }

  return addons.length ? { stage: 'session', rules: addons } : undefined;
}
