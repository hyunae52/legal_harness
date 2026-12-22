# 조사와 검수 흐름

[실행 코드 의존 관계](CODE_GRAPH.md) · [연구 API](RESEARCH_HARNESS_IMPLEMENTATION.md) · [조회 결과 계약](SEARCH_OUTCOME_V1.md)

설계 제안은 [1단 처리와 3단 검토, 세 의견의 전원 일치 조건](HARNESS_REVIEW.md)에서 다룬다.

서버는 입력받은 쟁점과 사실, 조회 결과, 인용문이 서로 맞는지 검사한다. `ready_for_analysis`는 조사 단계의 상태다. `structurally_complete`는 제출된 답변의 구조를 검사한 결과다. 법적 판단과 인용문의 의미는 별도 검토가 필요하다.

## v13 변경 한눈에 보기

아래 두 그림은 v13 리팩토링 시점의 구조를 보여준다. 현재 소스에서 다시 계산한 연결은 [실행 코드 의존 관계](CODE_GRAPH.md)에서 확인할 수 있다.

![법률 조사부터 답변 검수까지의 아홉 단계](diagrams/research-v13-flow.svg)

![공유 모듈 여덟 개와 각 모듈을 직접 사용하는 코드](diagrams/research-v13-modules.svg)

## 1. 요청 한 건이 처리되는 과정

```mermaid
flowchart TD
  in0["MCP 또는 REST 요청"] --> app["인증 · 동시 실행 제한 · 응답 시간"]
  app --> s["조사 세션 시작 또는 갱신"]
  s --> q{"필수 사실과 날짜가 확인됐나?"}
  q -->|질문 필요| ask["인터뷰 · 요건 평가"]
  ask -->|계획 변경 시 새 revision| s
  q -->|조사 가능| read["법령 원문 직접 조회"]
  read --> plan["쟁점별로 법령과 조문을 등록"]
  plan --> search["판례 · 해석례 · 반대 자료 · 개정 검색"]
  search --> pages{"페이지와 조회 범위가 확인됐나?"}
  pages -->|누락 또는 실패| gap["남은 단계 · 재시도 · 공백 표시"]
  gap -->|재시도 가능| search
  pages -->|확인| candidate["필수 후보와 출처 기록"]
  candidate --> body["후보 본문과 적용 버전 확인"]
  body -->|후속 검색 필요| search
  body -->|조사 범위 충족| draft["답변 초안과 인용 제출"]
  draft --> review{"요건 · 근거 · 적용 시점 · 범위 검수"}
  review -->|공백| gap
  review -->|구조 충족| done["구조 검수 완료"]
  done -.->|v2 활성 시| separate["별도 추론 검수 · 답변 연결"]
```

한 번에 실행하는 조사 작업이 끝나도 다음 검색이 남을 수 있다. 모델은 `retrieval_progress.next_step`, `review_worklist`, 검수의 `findings`를 확인한다. 재시도 한도에 도달하면 미확인 범위를 표시한다.

같은 주택 거래에 ‘다른 주택 처분 없음’과 사용자가 확인한 처분일이 함께 있으면 두 기록을 보존하고 인터뷰에서 먼저 확인한다. ‘처분 없음’을 유지하면서 착오로 입력한 처분일과 그 쟁점의 날짜 연결을 모두 삭제하면, 충돌했던 프로필 요건을 철회한다. 미확인 날짜나 별도 원문으로 필요성을 확인한 요건은 자동 철회하지 않는다. 다른 거래에만 지정한 날짜는 주택 쟁점에 자동으로 연결하지 않는다.

충돌이 남아 있으면 `HOUSING_DISPOSAL_CONFLICT`로 확정·조건부 결론을 차단한다. 주장 없이 결론을 유보할 때만 예외를 둔다. 유보 사유와 해당 쟁점의 충돌 `gap_id`를 같은 `blocking_conditions` 항목에 연결하고 미확인점과 후속 질문을 제시하면, 다른 차단 사유가 없는 경우 `needs_info`가 된다. 이때도 답변 준비는 완료되지 않는다.

## 2. 같은 원문을 여러 단계에서 판단하는 방법

```mermaid
flowchart LR
  law["법제처 원문"] --> p["molegText"]
  tax["국세청 · 지방세 문서"] --> t["taxDocumentBody"]
  t --> stats["도구 메타데이터 · 조회 집계"]
  p --> evidence["researchEvidence"]
  p --> lookup["statuteRead"]
  lookup --> retry["법령 조회 대상과 결과 대조"]
  retry --> policy
  t --> evidence
  id["researchIdentity"] --> evidence
  evidence --> receipt["문서 · 시점별 단위 · 인용 문단"]
  receipt --> policy["researchBodyPolicy"]
  policy --> manifest["저장 · 재사용"]
  policy --> req["요건 평가 · 안내"]
  policy --> coverage["필수 조사 · 진행 상태"]
  policy --> check["적용 근거 · 범위 · 최종 검수"]
```

[원문 판정 모듈](../src/researchBodyPolicy.ts)은 질문별로 다음 기준을 제공한다.

| 확인할 내용 | 기준 | 적용하는 곳 |
|---|---|---|
| 전체 응답의 본문을 확보했나 | `hasCompleteBody`가 모든 단위의 접근 가능 여부와 본문 상태를 확인 | 문서 저장·재사용, 인용, 검수, 범위 평가 |
| 발행 기관과 문서 유형을 식별했나 | `hasObservedBody`가 본문과 식별 상태를 함께 확인 | 요건 평가, 후속 자료 인용 |
| 적용할 버전까지 확인했나 | `hasVersionedBody`가 식별된 원문의 버전을 확인 | 요건 근거의 유효성, 근거 안내, 법령 조사 |
| 직접 조사한 조문과 재확인이 일치하나 | `isInvestigated`와 `coversRefresh`가 계획 버전, 쟁점, 법령명, 법령 ID, 시행일, 조문 또는 부칙을 비교 | 요건 면제, 모든 인용과 범위 평가 |
| 법령 조회가 요청한 범위를 충족했나 | [statuteRead](../src/statuteRead.ts)가 조회 전에 기록한 대상과 응답의 일련번호, 법령명, 버전, 본칙·부칙을 대조 | 최초 응답 검증과 실패 복구 |
| 재조회로 기존 공백이 해소됐나 | `effectiveEvidence`와 `bodyReplacement`가 원문이 일부 남은 경우와 호출이 실패한 경우를 구분 | 조사 범위 계산 |
| 어떤 과거본이 빠졌나 | `incompleteSourceUnits`가 같은 응답의 저장 조각을 묶고 날짜 역할별로 검사 | 진행 상태와 최종 검수 |

법령 ID와 버전 일련번호(MST)는 숫자가 같아도 서로 대체할 수 없다. 조문이 잘려 제목을 읽지 못했다면 원래 법령 요청의 인수까지 같은지 확인한다. 원래 인용이 잘린 본문을 가리키면 재조회 후에도 인용을 새 문단으로 바꿔야 한다.

기준일(`efYd`)을 지정하면 공급자가 다른 공포본으로 다시 조회할 수 있다. 예를 들어 200번의 과거 시점을 요청하고 199번이 돌아오면 `identity.statute_resolution`에 요청 번호·기준일·실제 번호를 기록한다. 원문과 조문은 199번에 귀속한다. 200번 확인은 따로 남는다. 보정 안내와 법령명·시행일·요청이 모순되면 인용을 허용하지 않는다.

기준일과 함께 `mst`와 `lawId`를 모두 보내면 공급자가 `lawId`로 연혁을 찾고 `mst`로 결과를 저장할 수 있다. [법령 클라이언트](../src/koreanLawClient.ts)는 직접 호출과 `execute_tool`의 `params`에 같은 검사를 적용해 공급자 연결 전에 이 조합을 거절한다. 기준일 조회에는 두 식별자 중 하나를 사용한다. 조문 정보(`statute_anchor`)에는 확인한 식별자만 `mst` 또는 `law_id`에 담는다.

### 조사와 인용의 단위

여러 조문을 함께 읽어도 조사 항목은 쟁점·법령명·조문별로 만든다. 제1조와 제2조를 함께 읽고 다시 제1조를 읽어도 두 조문에 대한 조사만 남는다. 최종 적용 검토에서는 같은 응답 안에서도 조문을 구분한다. 조문 번호가 없는 부칙 등은 인용 문단까지 일치해야 한다.

법령 전체에서 ‘제2조 제1항의 적용 특례’라는 줄은 제2조의 제목일 수도 있고 앞 조문에서 인용한 문구일 수도 있다. 공급자가 두 경우에 같은 문자열을 보내면 조문별 조회(`jo`)로 귀속을 확인한다. 앞 조문의 본문으로 합쳐서 인용할 수 없다.

판례는 공급자가 구분한 판결요지와 전문의 경계를 먼저 확인한다. 요지에 인용된 ‘【판결전문】’ 표제는 전문을 확보한 증거가 아니다. 실제 전문에 판시사항이나 요지가 먼저 나와도 그 뒤의 주문과 이유를 읽는다.

공급자가 빈 제10조 다음에 제10조의2를 출력한 결과와 제10조 첫 줄에서 제10조의2를 인용한 결과가 같을 수 있다. 두 경우를 구분할 수 없으면 전체 응답을 `discovery_only`로 보관하고 `ambiguous_articles`에 조문 번호를 표시한다. 필요한 조문만 `jo`로 지정해 다시 읽는다. 제목이나 개정 날짜만 남은 응답으로는 조사 완료를 인정하지 않는다.

현행 법령을 재확인해 추가로 확인할 사실을 등록할 수 있다. 이 사실을 질문에서 제외하려면 해당 쟁점에서 직접 조사한 조문이 필요하다. 배경 설명, 시점 판단, 반론 해소, 답변 블록의 인용에도 같은 조사 기준을 적용한다.

### 조회 실패의 해소 조건

| 실패한 요청 | 해소에 필요한 후속 응답 |
|---|---|
| 개정 후보의 일반 조문 | 같은 쟁점과 목적에서 해당 MST·시행일·법령명·조문이 확인된 본문. 잘못 사용한 법령 ID는 MST로 바로잡을 수 있다. |
| 부칙, 전체 본문, 기준일 지정 조회 | 같은 인수로 다시 조회한 완전한 본문. 기준일은 시행일과 다를 수 있다. 그날까지 이미 시행된 후보보다 더 오래된 본문이나 그날 이후 시행된 본문은 거부한다. |
| 일부만 읽은 반대 자료 | 해당 쟁점에서 반대 자료로 다시 읽은 완전한 본문. 일반 자료로 다시 읽어도 반론 검토 의무는 남는다. |
| 필수 검색의 실패·확인되지 않은 0건 | 같은 계획 버전과 검색 조건에서 검증된 페이지. 묶어서 실패한 쟁점을 따로 재시도하면 해소되지 않은 쟁점만 남는다. |
| 목록과 상세의 발행기관·문서 유형·날짜 불일치 | 확인한 문서 식별 정보와 일치하는 본문. 여러 쟁점이 같은 문서의 정정 날짜를 각각 확인할 수 있다. 쟁점별로 그 날짜가 표시된 필수 목록의 마지막 페이지까지 확인한 후 같은 목적과 범위로 다시 읽은 본문만 이전 실패를 해소한다. |

항상 실패 이후의 성공만 사용한다. 발행 기관을 분류할 수 없는 지방세 판결도 원문 식별자를 대조해 재조회 여부를 확인할 수 있다. 법원 등급과 적용 가능성은 따로 검토한다.

## 3. 검색 후보가 필수 자료가 되는 과정

```mermaid
stateDiagram-v2
  [*] --> Observed
  Observed: 탐색 결과
  Selected: 필수 후보
  Followup: 후속 검색 후보
  Read: 원문 확보
  Recheck: 변경된 쟁점에서 재평가
  Observed --> Selected: 필수 검색 페이지 확인
  Observed --> Followup: 후속 검색 페이지 확인
  Selected --> Selected: 같은 검색이 나중에 0건 반환
  Selected --> Read: 식별자와 버전 확인
  Followup --> Read: 후속 자료 본문 확인
  Read --> Recheck: 계획 변경
  Selected --> Recheck: 계획 변경
  Recheck --> Selected: 현재 조사에 다시 연결
```

위 그림은 조사 절차를 요약한다. 코드에서는 발견 경로인 `discovery_role`, 쟁점 연결 상태인 `state`, 본문 확보 여부인 `candidateRead`를 구분한다.

- [researchSearchScope](../src/researchSearchScope.ts)가 검색 조건을 같은 방식으로 정규화한다. 검증 v1이 켜진 국세청 일반 목록과 지방세 목록은 생략 시 10건이다. 20건을 명시한 검색은 별개의 범위다.
- [researchCoverage](../src/researchCoverage.ts)가 페이지 수, 중복 결과, 후보 원문, 남은 단계와 재시도를 계산한다. [researchCandidates](../src/researchCandidates.ts)가 검증된 채택 이력을 보존한다. 먼저 탐색한 자료도 나중에 법령을 읽은 뒤 필수 검색과 연결될 수 있다.
- [ResearchService](../src/research.ts)가 응답, 문서 조각, 시도 이력, 후보를 함께 저장한다. 세션의 진행 상태와 검수는 같은 조사 정책 버전과 시계 설정을 사용한다.

같은 문서 번호로 다시 검색하면 검증이 끝난 필수 목록의 관측 순서로 정정 여부를 판별한다. 날짜 표기만 바뀐 경우에는 원문을 재사용한다. 발행일이 달라지거나 뒤늦게 확인한 발행기관·유형이 원문과 다르면 이전 본문은 이력으로 남기고 다시 조회한다. 충돌한 본문은 후속 검색, 요건 평가, 범위 확인, 최종 인용에 사용할 수 없다. 새 본문과 함께 인용해도 `AUTHORITY_CANDIDATE_MISMATCH`가 발생한다.

헌재결정례, 행정심판, 소청심사, 특별행정심판과 위원회 6종은 [자료별 식별 기준](../src/researchIdentity.ts)을 목록과 상세 조회에 함께 사용한다. 후속 검색은 원문과 같은 `domain`에서 사건번호 또는 청구번호로 수행한다. 같은 번호로 일반 판례를 검색해도 완료되지 않는다. 위원회 6종의 빈 응답은 공급자가 검색 성공과 0건을 입증하지 못하므로 미확인 상태로 남는다.

## 4. 변경 근거와 검증

기준은 `e7c8381`이다. 이때 서버 소스 57개에서 실행 연결 153개를 관측했다. 현재 수치는 [자동 생성한 그래프](CODE_GRAPH.md)에서 확인한다. 연결 수는 결함 수나 품질 지표로 사용하지 않는다.

| 재현한 문제 | 회귀 테스트 |
|---|---|
| 제목과 인용의 경계가 모호한 조문, 판결요지와 전문을 잘못 구분한 검수 | [공급자 출력부터 인용 검수까지](../tests/review-evidence-boundaries.test.mjs) |
| 같은 문서의 날짜 정정, 발행기관과 문서 유형 불일치, 이전 원문 재사용 | [검색 목록과 원문 일치](../tests/candidate-consistency.test.mjs) |
| 주택 처분 진술과 날짜 충돌, 별도 거래의 날짜가 섞이는 문제 | [인터뷰와 쟁점별 검수](../tests/housing-disposal-conflict.test.mjs) |
| 조문 번호와 본문 인용 혼동, 사건번호 결측, 잘못된 날짜, 판결 이유 누락 | [공급자 응답 해석](../tests/source-policy.test.mjs) |
| 가지조문과 첫 줄 인용 혼동, 제목만 있는 응답, 기준일 조회의 공포본 변경 | [조문 경계](../tests/statute-boundaries.test.mjs) · [공포본 대조와 재조회](../tests/statute-resolution.test.mjs) |
| 결정례의 기관·번호·날짜 누락, 자료 유형이 다른 후속 검색으로 검수 통과 | [문서 식별](../tests/moleg-decision-identity.test.mjs) · [검색 목록](../tests/decision-search-pages.test.mjs) · [최종 검수](../tests/decision-followup.test.mjs) |
| 조세심판 청구번호·이유, 해석례 회답, 질의만 있는 문서의 요건 면제 | [고정된 공급자 출력과 원문 판정](../tests/provider-body-contract.test.mjs) |
| 조사하지 않은 조문 인용, 조문·부칙 절단과 과거본 실패 은폐, 요건 해제 인용 바꿔치기 | [원문 판정과 검수](../tests/research-body-policy.test.mjs) |
| 검색 순서에 따른 후보 소실, 연혁 표기, 국세청 기본 건수와 재시도 | [검색과 후보 이력](../tests/search-lifecycle.test.mjs) |
| 실패의 선후관계, 쟁점별 재사용, 반론 의무 유지, 지방세 버전 대조 | [재조회와 쟁점별 복구](../tests/research-retry-policy.test.mjs) |
| 기동 중인 프로세스에 대한 동시 요청, 입력 검증 실패의 집계 누락 | [공유 기동과 요청 기한](../tests/mcp-client.test.mjs) · [조회 결과 집계](../tests/runtime-accounting.test.mjs) |
| 시작 지연, 최초 호출 집계, 일부 본문 집계 | [시간 제한](../tests/mcp-timeouts.test.mjs) · [사용량](../tests/usage-store.test.mjs) · [세법 어댑터](../tests/taxlaw-client.test.mjs) |
| 조회일만 바뀐 원문, 배포 검사 오류 구분 | [원문 변경](../tests/source-verifier.test.mjs) · [배포 검사](../tests/autodeploy_smoke_test.py) |

[구조 테스트](../tests/research-architecture.test.mjs)는 공유 판정 모듈이 세션·저장·HTTP·최종 검수 코드를 실행 의존성으로 다시 가져오지 않는지 확인한다. 서버 모듈을 추가하면 [그래프 생성기](../scripts/code-graph.mjs)의 영역 목록을 갱신한다. 실행 코드 의존 관계와 [공유 모듈 그림](../scripts/research-map.mjs)은 같은 그래프에서 생성하며 두 파일 모두 CI에서 검사한다. 저장소 루트에서 다음 명령으로 다이어그램과 테스트를 확인할 수 있다.

```sh
node scripts/code-graph.mjs
node scripts/code-graph.mjs --check
npm run review
npm run review:package
```

고정 Python 공급자가 설치된 환경에서는 `npm run review:search`로 통합 테스트를 실행한다. 배포 검사 코드를 운영 서버에 설치하는 작업은 [배포 절차](AUTO_DEPLOY.md)를 따른다.
