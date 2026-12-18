export interface StageGuide {
  stage: 'interview' | 'requirements' | 'retrieve' | 'review' | 'page' | 'session';
  rules: string[];
  profile_note?: string;
}

export interface StageGuideContext {
  tool: string;
  nextAction?: string;
  profiles?: string[];
  retrievalAllowed?: boolean;
  pendingSearches?: number;
  missingBodies?: number;
  hasNextStep?: boolean;
  anchorPending?: boolean;
  evidenceCount?: number;
  priorRevisionEvidenceCount?: number;
  hasUnmappedRequirements?: boolean;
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
  'temporary_two_homes 프로필: housing_timeline, homes_before_new_acquisition, housing_special_exceptions와 old_home_acquired/new_home_acquired/old_home_transferred 날짜 역할을 확인하세요. 다른 주택 처분이 없으면 other_homes_disposed를 필수로 만들지 마세요.';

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

  const priorReuseHint = (ctx.evidenceCount ?? 0) === 0 && (ctx.priorRevisionEvidenceCount ?? 0) > 0
    ? '이전 revision에서 확보한 완전한 원문은 재조회 대신 reuse_legal_evidence로 현재 쟁점에 재연결할 수 있습니다.'
    : undefined;

  if (ctx.nextAction === 'assess_requirements') {
    const reqRules = [];
    if ((ctx.evidenceCount ?? 0) === 0) {
      reqRules.push('아직 원문이 없으므로 먼저 research_legal_sources(get_law_text)로 관련 조문 원문을 확보한 뒤 요건 필요성을 평가하세요.');
    }
    if (priorReuseHint) reqRules.push(priorReuseHint);
    if (ctx.hasUnmappedRequirements) {
      reqRules.push('scope_status가 unmapped인 과거 요건은 status:"not_required_for_question"과 현재 scope_issue_id를 지정해 철회하세요.');
    }
    reqRules.push(
      '미평가 요건(unresolved)은 plan 없이 update_legal_research({research_id,expected_revision,expected_state_version,requirement_assessments:[{requirement_id,status:"required"|"not_required_for_question"|"unresolved",reason,basis:{kind:"source",version:"원문document_version",citation:{evidence_id,passage_id,quote,relation:"direct",reason}},scope_issue_id?}]})로 제출하세요. status가 required/not_required_for_question이면 basis(relation:"direct")가 필수입니다.',
      '원문에 근거 없는 막연한 요건은 사용자 질문이나 유보 조건으로 남기지 마세요.',
      ...addons,
    );
    return { stage: 'requirements', rules: reqRules };
  }

  const needsRetrieval = Boolean(
    ctx.retrievalAllowed && (
      (ctx.evidenceCount ?? 0) === 0
      || ctx.anchorPending
      || ctx.hasNextStep
      || (ctx.pendingSearches ?? 0) > 0
      || (ctx.missingBodies ?? 0) > 0
    ),
  );
  if (needsRetrieval) {
    return {
      stage: 'retrieve',
      rules: [
        '먼저 research_legal_sources(get_law_text/check_legal_sources)로 쟁점 조문 앵커를 확보한 뒤, run_required_legal_research(새 UUID)로 필수 판례·예규·후속 검색을 진행하세요.',
        '사건 이후 선고·발행된 판례·해석례도 당시 적용 법령을 해석했다면 검토 대상이므로 사건일을 검색 상한으로 자르지 말고, 조회 실패·0건·부분 본문은 근거 부재나 제외(excluded)로 처리하지 마세요.',
        ...(priorReuseHint ? [priorReuseHint] : []),
        ...addons,
      ],
    };
  }

  if (ctx.nextAction === 'research_sources_and_review' || ctx.nextAction === 'conditional_or_withheld') {
    const rules = [
      'review_legal_reasoning 입력: 각 claims[i].text는 draft_answer에 그대로 포함되는 문장이어야 하며, 모든 citation은 {evidence_id(UUID),passage_id,quote(원문복사),relation:"direct"|"analogy"|"background",reason} 5필드를 채우세요.',
      'legal_basis(statutes·부칙/경과조치 temporal_application·authorities의 subsequent_review.search_attempt_ids 포함)와 scope_assessments를 함께 제출하고, 결론을 막는 미확인점·유보 사유는 analysis.blocking_conditions=[{text,requirement_ids,gap_ids}]로 연결하세요.',
    ];
    if (ctx.reasoningV2Enabled) {
      rules.push('해석 검수 v2: reasoning_contract_version:2와 answer_blocks 제출 후 prepare_reasoning_review → get_legal_research(view:review_packet) → submit_reasoning_review 순으로 진행하세요.');
    }
    rules.push(...addons);
    return { stage: 'review', rules };
  }

  return addons.length ? { stage: 'session', rules: addons } : undefined;
}
