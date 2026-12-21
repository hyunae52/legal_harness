# 조사와 검수 흐름

[실행 코드 의존 관계](CODE_GRAPH.md) · [연구 API](RESEARCH_HARNESS_IMPLEMENTATION.md) · [조회 결과 계약](SEARCH_OUTCOME_V1.md)

서버는 입력받은 쟁점과 사실, 조회 결과, 인용문이 서로 맞는지 검사한다. `ready_for_analysis`는 조사 단계의 상태다. `structurally_complete`는 제출된 답변의 구조를 검사한 결과다. 법적 판단과 인용문의 의미는 별도 검토가 필요하다.

## v13 변경 한눈에 보기

아래 두 그림은 v13 리팩토링 시점의 구조를 보여준다. 현재 소스에서 다시 계산한 연결은 [실행 코드 의존 관계](CODE_GRAPH.md)에서 확인할 수 있다.

![법률 조사부터 답변 검수까지의 아홉 단계](diagrams/research-v13-flow.svg)

![공유 모듈 일곱 개와 각 모듈을 직접 사용하는 코드](diagrams/research-v13-modules.svg)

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

## 2. 같은 원문을 여러 단계에서 판단하는 방법

```mermaid
flowchart LR
  law["법제처 원문"] --> p["molegText"]
  tax["국세청 · 지방세 문서"] --> t["taxDocumentBody"]
  t --> stats["도구 메타데이터 · 조회 집계"]
  p --> evidence["researchEvidence"]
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
| 직접 조사한 조문과 재확인이 일치하나 | `coversRefresh`가 계획 버전, 쟁점, 법령명, 법령 ID, 시행일, 조문 또는 부칙을 비교 | 재확인 결과의 인용과 범위 평가 |
| 재조회로 기존 공백이 해소됐나 | `effectiveEvidence`와 `bodyReplacement`가 원문이 일부 남은 경우와 호출이 실패한 경우를 구분 | 조사 범위 계산 |
| 어떤 과거본이 빠졌나 | `incompleteSourceUnits`가 같은 응답의 저장 조각을 묶고 날짜 역할별로 검사 | 진행 상태와 최종 검수 |

법령 ID와 버전 일련번호(MST)는 숫자가 같아도 서로 대체할 수 없다. 조문이 잘려 제목을 읽지 못했다면 원래 법령 요청의 인수까지 같은지 확인한다. 원래 인용이 잘린 본문을 가리키면 재조회 후에도 인용을 새 문단으로 바꿔야 한다.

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

## 4. 변경 근거와 검증

기준은 `e7c8381`이다. 이때 서버 소스 57개에서 실행 연결 153개를 관측했다. 현재 수치는 [자동 생성한 그래프](CODE_GRAPH.md)에서 확인한다. 연결 수는 결함 수나 품질 지표로 사용하지 않는다.

| 재현한 문제 | 회귀 테스트 |
|---|---|
| 조문 번호와 본문 인용 혼동, 사건번호 결측, 잘못된 날짜, 판결 이유 누락 | [공급자 응답 해석](../tests/source-policy.test.mjs) |
| 조사하지 않은 조문 인용, 조문·부칙 절단과 과거본 실패 은폐, 요건 해제 인용 바꿔치기 | [원문 판정과 검수](../tests/research-body-policy.test.mjs) |
| 검색 순서에 따른 후보 소실, 연혁 표기, 국세청 기본 건수와 재시도 | [검색과 후보 이력](../tests/search-lifecycle.test.mjs) |
| 시작 지연, 최초 호출 집계, 일부 본문 집계 | [시간 제한](../tests/mcp-timeouts.test.mjs) · [사용량](../tests/usage-store.test.mjs) · [세법 어댑터](../tests/taxlaw-client.test.mjs) |
| 조회일만 바뀐 원문, 배포 검사 오류 구분 | [원문 변경](../tests/source-verifier.test.mjs) · [배포 검사](../tests/autodeploy_smoke_test.py) |

[구조 테스트](../tests/research-architecture.test.mjs)는 공유 판정 모듈이 세션·저장·HTTP·최종 검수 코드를 실행 의존성으로 다시 가져오지 않는지 확인한다. 서버 모듈을 추가하면 [그래프 생성기](../scripts/code-graph.mjs)의 영역 목록을 갱신한다. 저장소 루트에서 다음 명령으로 다이어그램과 테스트를 확인할 수 있다.

```sh
node scripts/code-graph.mjs
node scripts/code-graph.mjs --check
npm run review
npm run review:package
```

고정 Python 공급자가 설치된 환경에서는 `npm run review:search`로 통합 테스트를 실행한다. 배포 검사 코드를 운영 서버에 설치하는 작업은 [배포 절차](AUTO_DEPLOY.md)를 따른다.
