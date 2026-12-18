# Legal Harness

운영 코드의 main 반영 후 검증·자동 배포 절차는 [자동 배포 안내](docs/AUTO_DEPLOY.md)를 참고하세요.

> **Limited beta:** 소스와 공개 조회 엔드포인트는 사용할 수 있지만 정식 세무 자문 서비스나
> 신고·불복 업무의 단독 근거가 아닙니다. 실제 고객 개인정보를 입력하지 말고 원문과 전문가
> 검토를 거치세요. 범위와 데이터 취급 기준은 [제한 베타 정책](docs/LIMITED_BETA_POLICY.md),
> 보안 신고 방법은 [SECURITY.md](SECURITY.md)를 참고하세요.

MCP 주소는 `https://law.taxlab.kr/mcp`입니다. 공개 모드에서는 접속키나 로그인 없이
Streamable HTTP로 연결합니다. 기존 `/sse`와 설치파일도 유지합니다.
사건 연구는 빠진 필수 사실을 하나씩 묻고 `answer_legal_question`으로
답변·모름을 기록합니다. 추가 서버 LLM 키는 필요 없습니다.

보호 한도는 유지됩니다. 기본값은 실제 작업 3개, 전송 연결 전체 20개/인증 주체별
5개, 연구 전체 50개/주체별 5개(30분)입니다. 새 요청별 전송은 응답이 끝나면
연결 자원을 반환합니다. 요청 토큰은 전체 600/주체별 180, 조회 토큰은 120/60의
용량과 분당 충전량을 사용합니다. 익명 사용량은 접속 IP의 해시로 묶으므로 같은
AI 서비스·공유망에서는 한도를 공유할 수 있습니다. 연구·PR 소유권은 별도 자동 세션으로
구분합니다. [공개 접속 계약](docs/PUBLIC_ACCESS_PLAN.md)을 참고하세요.

사용자의 LLM이 공식 `korean-law-mcp`를 조회하고, 제출한 초안의 확인 범위와 누락 사실을 구분할 수 있게 하는 Express/MCP 서버입니다. upstream은 npm 패키지를 **별도 stdio 자식 프로세스**로 실행합니다. 원본 파싱 코드를 복사하거나 포크하지 않습니다. 일반 조회에는 서버의 LLM 키가 필요 없습니다.

법령 조회 서버는 **https://law.taxlab.kr**에서 운영합니다. MCP 초기 컨텍스트 부담을 줄이기 위해 전역 지침은 ~500자 분기 규칙만 유지하고, 사건 판단·인터뷰·요건·검토 세부 규칙은 각 단계 응답의 `next_step_guide`로 동적 전달합니다. 저빈도 원천 도구 9종(별표·조례·서식·집행기준 등)은 `discover_tools`/`execute_tool` 뒤로 접어 기능 손실 없이 1급 노출 도구 수를 줄였습니다. 기존 대화 중 교정 PR 도구 4종은 미사용으로 제거했고, `validate_legal_draft`/`validate_tax_draft`는 MCP 노출에서 제외했습니다(구 REST `/api/validate`·`/api/analyze`는 하위호환 유지). [이전 배포 준비 기록](docs/DEPLOYMENT_READINESS_2026-09-19.md)과 [남은 구현 계획](docs/REMAINING_PLAN_2026-09-20.md)은 해당 작성 시점의 기록입니다.

## 사용자가 연결하는 방법

[연결 안내 페이지](https://law.taxlab.kr/)에서 앱을 고르세요. 인증 방식은 **없음**으로 설정합니다.

- **Claude PC 앱**: [설치파일](https://law.taxlab.kr/downloads/taxlab-law.mcpb)을 확장 설정에서 설치합니다. 키 입력은 없습니다. SDK 의존성이 포함되며 앱 내장 실행 환경을 사용합니다. 이 로컬 확장은 웹·모바일로 자동 연결되지 않습니다.
- **Claude 웹**: Customize → Connectors → Add custom connector에서 `/mcp` 주소를 등록합니다. OAuth 설정은 비웁니다. 조직 계정은 관리자 정책에 따릅니다. [공식 안내](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp).
- **ChatGPT 웹**: 원격 MCP 앱을 추가할 수 있는 계정이면 `/mcp`와 인증 없음으로 등록합니다. 요금제·조직 정책에 따라 조회와 쓰기 도구의 지원 범위가 다릅니다. GPT Actions를 쓰는 경우 [OpenAPI 설정](https://law.taxlab.kr/openapi.json)을 가져와 인증 None을 선택하고 [GPT 지침](https://law.taxlab.kr/downloads/chatgpt-instructions.txt)을 넣습니다. [공식 MCP 안내](https://help.openai.com/en/articles/12584461-developer-mode-and-mcp-apps-in-chatgpt).
- **ChatGPT 데스크톱 등 PC 호스트**: 원격 MCP 메뉴가 있으면 `/mcp`를 등록합니다. STDIO만 지원하는 호스트는 [로컬 bridge ZIP](https://law.taxlab.kr/downloads/taxlab-bridge.zip)을 풀고 [설정 템플릿](https://law.taxlab.kr/downloads/chatgpt-desktop.toml)을 사용합니다. 키 환경변수는 필요 없습니다. MCP 설정 메뉴가 없는 앱은 지원되는 웹 경로를 사용하세요.
- **Gemini CLI**: [설정 예시](https://law.taxlab.kr/downloads/gemini-settings.json)를 `~/.gemini/settings.json`에 병합합니다. 헤더 설정은 없습니다. Gemini 웹·모바일은 2026-09-21 공식 안내상 미국 개인 계정 등 조건이 있어 한국 일반 계정에서는 현재 직접 연결할 수 없습니다. [Google 제공 조건](https://support.google.com/gemini/answer/17209137?co=GENIE.Platform%3DDesktop&hl=en).
- **Antigravity**: [전용 설정](https://law.taxlab.kr/downloads/antigravity-mcp.json)의 `serverUrl`을 사용합니다. 앱의 Open MCP Config/View raw config에서 연 파일에 병합하고 Refresh합니다. 인증 헤더는 넣지 않습니다.
- **PC 설정이 가능한 AI 에이전트**: 페이지의 ‘AI 설정 요청문’을 복사하세요. [setup.md](https://law.taxlab.kr/setup.md)에 기존 설정 보존, 앱별 연결 범위와 확인 절차가 있습니다.

다른 MCP 앱에서도 `https://law.taxlab.kr/mcp` 또는 기존 SSE 주소 `https://law.taxlab.kr/sse`를 인증 없이 사용합니다. 이전 TaxLab 설정에 잘못된 인증 헤더가 남아 있으면 401이 발생하므로 제거하세요. 서버 운영 절차는 아래 별도 항목을 참고하세요.

`npm run build`는 `desktop/manifest.json`과 bridge 및 설치된 SDK 의존성으로 `dist/downloads/taxlab-law.mcpb`를 생성합니다. 키 입력 항목은 없습니다. 직접 배포한 확장은 새 버전 배포 시 다시 설치합니다. 자동 시험은 저장소 밖 빈 디렉터리에서 설치파일을 풀어 인증 없는 실제 stdio→SSE 호출까지 확인합니다. 실제 앱별 설치 UI는 별도 확인 범위입니다.

게시 패키지의 의존성은 `npm-shrinkwrap.json`으로 고정합니다. 제공 설치기는 tarball 설치 후 앱 디렉터리에서 `npm ci`를 실행해 이 고정을 적용합니다. 의존성을 변경할 때 `package-lock.json`과 함께 갱신해야 하며, package 시험이 두 파일의 일치 및 실제 설치 버전을 확인합니다.

## 서버 직접 실행과 인증

Node.js 22 이상을 사용합니다.

```sh
npm ci --ignore-scripts --omit=optional
npm run review
npm run review:package
```

`.env.example`을 `.env`로 복사하고 `LAW_OC`를 설정합니다. 공개 서버는 `TAXLAB_PUBLIC_ACCESS=1`과 별도 생성한 `TAXLAB_PUBLIC_SESSION_SECRET`(최소 32바이트 난수)을 설정합니다. 이 서명값은 운영 환경에 영속 보관하고 사용자에게 배포하지 않습니다. 바꾸면 기존 익명 연구·PR 세션은 무효화됩니다. 기본값은 비공개 모드입니다. 비공개 서버나 기존 클라이언트에는 `TAXLAB_API_KEY` 또는 Supabase가 검증하는 사용자 JWT를 계속 사용할 수 있습니다. 실패 접수에는 서버 전용 `SUPABASE_SERVICE_ROLE_KEY`와 아래 migration이 필요합니다.

```sh
npm start
```

서버는 `127.0.0.1:3000`에만 바인딩합니다. Linux의 cloudflared는 [systemd 예시](deploy/cloudflared.service.example)와 [터널 설정](deploy/cloudflared.yml.example)을 사용합니다. DNS와 터널 연결 확인 후 GCE의 외부 TCP 3000 접근을 차단해야 HTTPS 전환이 완료됩니다. 설정 예시 작성만으로 실제 DNS/방화벽이 변경되지는 않습니다.

Cloudflare 터널이 loopback으로 연결되고 외부 직접 포트가 차단된 배포에서만 `TAXLAB_TRUST_CLOUDFLARE=1`을 켭니다. 이때 검증한 `CF-Connecting-IP`를 사용량 묶음에 사용하며, 임의의 `X-Forwarded-For`는 믿지 않습니다. IP는 연구 소유권을 부여하지 않습니다.

공개 모드는 인증 헤더 없는 조회를 허용합니다. 잘못 제출된 키/JWT는 익명으로 바꾸지 않고 거부합니다. URL의 `?apiKey=`도 거부합니다. 기존 공유 key는 `api:partner` 한 주체이므로 개인별 비공개 기록을 구분하지 않습니다.

## LLM의 MCP 연결

원격 SSE는 `https://law.taxlab.kr/sse`입니다. 로컬 프로그램 실행(stdio)만 지원하는 클라이언트에서는 Node.js 기반 bridge를 사용할 수 있습니다. **bridge 파일 한 개만 복사하면 의존성이 빠지므로 작동하지 않습니다.** SDK 의존성이 포함된 [bridge ZIP](https://law.taxlab.kr/downloads/taxlab-bridge.zip)을 풀거나, 아래처럼 검수한 npm tarball을 설치합니다. ZIP은 기존 Claude MCPB와 바이트가 같으며 Node 실행 파일 자체는 포함하지 않습니다.

```sh
npm run build
npm pack --ignore-scripts
bash scripts/install-mcp.sh /absolute/path/k-tax-agent-backend-2.5.0.tgz
```

Windows에서는 `scripts/install-mcp.ps1 -Package C:\Downloads\k-tax-agent-backend-2.5.0.tgz`를 실행합니다. 설치기는 키 없는 MCP 설정 예시를 출력하며 기존 클라이언트 설정을 덮어쓰지 않습니다. 설치된 bridge를 `node <bridge-path> --doctor`로 점검할 수 있습니다. 비공개 서버를 연결할 때만 선택적으로 기존 key 또는 `TAXLAB_AUTH_TOKEN`을 설정합니다.

## 조회·검증 계약

### 쟁점과 실제 인용을 연결하는 연구 하네스

사건에 적용되는 법령 버전과 부칙을 기준으로 판례·해석례를 함께 대조합니다. 사건 이후 나온 판결도 그 사건의 구법을 해석했다면 검토합니다. 연구 검토에는 `legal_basis`로 법령 원문·버전·날짜 역할·적용 이유와 후속 판례/해석 검토를 연결하고, 해결한 반론에는 원문 근거를 제출합니다. 누락된 연결은 확정 결론을 막는 공백으로 반환합니다. [근거 우선순위와 적용 기준](docs/EVIDENCE_PRIORITY.md)을 참고하세요. 이 검사는 제출된 연결의 구조 검사이며 법률적 정답 인증은 아닙니다.

연결한 AI에게 이렇게 요청할 수 있습니다: **“TaxLab 연구 하네스로 쟁점을 나누고, 실제 원문과 반대 근거를 읽은 뒤, 주장별 인용·빠진 사실을 검사해줘. 다른 쟁점의 자료를 가져다 썼다면 연결 이유와 한계를 밝혀줘.”** 서버용 LLM API나 벡터 DB를 추가로 준비할 필요는 없습니다.

2.5의 해석 검토 v2는 요건·예외·재예외를 사실에 연결하고, 전체 답변과 근거를 함께 모델에게 재검토시킵니다. `review_legal_reasoning(reasoning_contract_version:2)` → `prepare_reasoning_review` → `get_legal_research(view:review_packet)` 모든 페이지 → `submit_reasoning_review` 순서입니다. 지적을 고치면 작성자 대응을 남기고 새 자료 묶음으로 다시 검토합니다. 같은 연구에서 수락된 모델 검토는 최대 3회입니다. 자세한 계약·전환 절차는 [해석 검토 v2](docs/INTERPRETATION_REVIEW_V2.md)를 보세요.

운영자가 `REASONING_REVIEW_V2_ENABLED=true`로 켠 서버에서 두 새 도구가 표시됩니다. 기본값은 꺼짐이며 `/health`의 `research_harness.reasoning_review.enabled`로 실제 상태를 확인합니다. `ready_for_answer`는 동일 자료와 답변에 대한 절차 완료를 뜻합니다. 셀프 검토·클라이언트가 보고한 검토를 독립 검수나 법률 정답 인증으로 바꾸지 않습니다.

1. `start_legal_research`: 쟁점, 필수 사실, 사건 날짜의 역할·정밀도를 등록합니다. 사건 판단에서는 `scope_review`에 당사자, 법적 질문, 근거 사실, 요청 답변과의 차단 관계를 함께 기록합니다.
2. `research_legal_sources`: 기존 법제처·국세청 도구를 읽고 서버가 보관한 `evidence_id`, 정확한 `passage_id/text`를 받습니다. 지지 자료와 반대 자료의 조회 목적을 구분합니다.
3. `review_legal_reasoning`: 최종 초안, 주장별 인용·연결 이유, 반론 처리, 미확인점과 `scope_assessments`를 제출합니다. 등록한 필수 사실이나 범위 트랙을 분석에서 빼도 누락 검사를 피할 수 없습니다.
4. `get_legal_research`로 현재 상태를 확인하고 `update_legal_research`로 계획을 바꿀 수 있습니다. 계획 교체는 기존 원문·검토를 무효화하며, 추가 조회도 이전 검토의 현재 효력을 없앱니다.

REST/GPT Actions에는 같은 계약의 POST `/api/research/start`, `/retrieve`, `/review`, `/status`, `/update`가 있습니다. 입력 스키마는 MCP 목록과 [OpenAPI](https://law.taxlab.kr/openapi.json)에 제공됩니다. 기존 `/api/analyze`와 초안 검사도 유지합니다.

`blocked`는 잘못된 인용·연결·모순을 수정해야 한다는 뜻입니다. `needs_info`는 사실·자료·시점·반론 공백이 남았다는 뜻이며 조건부·유보 답변을 표시하지 말라는 뜻은 아닙니다. `structurally_complete`도 **등록한 계획과 제출한 주장만** 구조가 갖춰졌다는 뜻입니다. 법률적 의미와 독립 AI 검수는 여전히 미검수입니다. quote 일치는 제공자가 반환한 텍스트와의 대조이며 원천 XML의 완전성·최신성·법적 지지를 인증하지 않습니다.

`question_scope_complete`는 요청한 질문과 그 답변 의존 트랙만, `declared_scope_review_complete`는 독립 안내를 포함해 등록한 전체 범위를 봅니다. 두 값은 후보 하나의 해결 여부가 아니라 범위 전체의 완료 여부입니다. `supported` 또는 근거가 검증된 `excluded`만 닫힌 상태로 계산하며, `conditional`, `unresolved`, `pending`, `deferred`, `overflow`, 누락 평가와 승격되지 않은 후보는 `false`를 유지합니다. `scope_review`를 사용하지 않은 기존 요청도 완료로 오인되지 않도록 두 값은 `false`, 상태는 `not_configured`입니다.

연구 장부는 메모리에 30분만 보관하며 재시작 시 사라집니다. 한 연구당 40회 조회, 32개 영수증, 1MiB, 전체 8MiB 보관 예산을 적용합니다. 같은 연구의 조회 중에는 갱신·추가 조회·검토를 잠시 거부합니다. 검색 0건·실패·부분 본문은 성공 근거로 승격하지 않으며, 연구 자료를 로그나 GitHub에 자동 게시하지 않습니다.

익명 연구·PR 준비 시 서버가 `client_session`을 자동 반환합니다. AI는 후속 상태 도구에 이 값을 전달하고 사용자에게 발급·입력을 요구하지 않습니다. 서로 다른 자동 세션은 같은 IP에서도 다른 연구·PR에 접근하지 못합니다. 서명 세션은 48시간 유효하며 새 작업 준비 시 같은 소유권으로 갱신됩니다. 조회·근거·공개 PR에 이 값을 넣지 마세요. 첫 응답과 세션을 잃으면 기존 작업을 복구할 수 없으므로 새 PR을 자동으로 재생성하지 않습니다. 영속 실패 접수는 기존 인증 사용자용이며 공개 교정은 PR 제안 경로를 사용합니다.

설계 참고: [OpenTax](https://github.com/koi2026/opentax/tree/38c49cba2952dea847ba87970bf2800f1855b763)의 인용·사실·시점 경계와 [korean-tax-agent](https://github.com/minsooparkk/korean-tax-agent/tree/6095cdcf1583a2cd513d08f418b65558346a8845)의 쟁점·반론·공백 구조를 검토했습니다. 새 하네스 TypeScript는 독자 작성했으며 두 프로젝트를 실행 의존성으로 추가하지 않았습니다. [상세 리뷰](docs/HARNESS_REFERENCE_REVIEW.md), [확정 계획·시험 계약](docs/RESEARCH_HARNESS_PLAN.md)을 함께 보세요.

`GET /api/tools`에서 실제 upstream 도구와 입력 스키마를 확인합니다. `POST /api/analyze` 예:

```json
{"query":"근로기준법","tool":"search_law","arguments":{"display":1}}
```

`legal_research`, `search_law`, `search_decisions`는 `query`를 전달하고 다른 도구는 `arguments`를 그대로 전달합니다. 원본 `content`, `structuredContent`, `_meta`를 보존합니다. 조회 성공은 최종 답변이나 법률 적용의 검수 통과가 아닙니다. `draft_answer`가 없으면 `quality_gate`는 `null`입니다.

MCP `check_legal_sources` 또는 `POST /api/sources/check`:

```json
{"law_name":"근로기준법","law_id":"001872","event_dates":{"contract":"2024-01-01"}}
```

매 확인마다 새 upstream 프로세스로 원문과 역할별 사건일 연혁을 조회합니다. 법령 이름을 대조하고 공포일·시행일·내용 hash와 조회 시각을 반환합니다. 접근 실패 시 24시간 이내 이전 결과를 나이와 함께 표시하며 현재 결과로 바꾸지 않습니다. 전체 확인은 32초, 동시 refresh는 1개입니다. **부칙 해석·예규의 후속 변경·사건 적용 판단은 여전히 `unverified`**입니다. 현재 fallback은 메모리 안에서만 유지됩니다.

시행일은 `Asia/Seoul`의 날짜로 비교합니다. 연혁 일부가 실패해도 성공한 원문과 다른 역할의 결과를 보존하고, 실패한 연혁의 접근 상태를 따로 반환합니다. 일반 조회의 연결+호출 예산은 최대 45초이며, 자식 정리가 끝날 때까지 슬롯을 유지합니다. bridge는 최대 60초의 응답 여유를 두고 전체 SSE 접속은 별도로 15초에 제한합니다. 예상 도구 오류에는 크기 제한과 비밀값 제거를 거친 진단을 남기며, 일반 서버 예외/stack/stderr는 노출하지 않습니다.

MCP `validate_legal_draft` (`validate_tax_draft` 호환 별칭) 또는 `POST /api/validate`:

```json
{"draft_answer":"권리가액과 분담금의 안분을 검토한다.","facts":{}}
```

FC-01~10의 키워드는 필요한 사실을 묻는 데만 사용합니다. 누락은 `needs_info`, 사실을 모두 받더라도 공식 근거를 확정하지 못한 법률 판단은 `unverified`입니다. FC-08~10의 논쟁적인 원가배분 방식을 확정 법리로 넣지 않았습니다. 별도의 `facts.allocation={"total":100,"parts":[40,60]}` 검사는 제출된 수치 합계만 계산합니다.

`assessment_complete`, `scoped_pass`, `coverage`, 초안/사실 hash를 반환합니다. 빈 검사 집합은 `no_coverage`이며 법률 전체의 기존 `passed`는 항상 false입니다. skip/force/warn에는 이유가 필요하고 완료된 실패 결과를 성공으로 바꾸지 않습니다. 답변이 바뀌면 다시 검사해야 합니다. 임의 LLM의 최종 출력을 강제로 통제하는 기능은 없습니다.

## 실패 접수와 Supabase

### 대화 중 법령·해석 정정 PR

사용 중인 AI가 반박·새 공식 근거를 검토해 오류를 인정하면 `prepare_correction_pr`를 호출합니다. 서버가 고정한 공개 미리보기·저장소·질문을 보여주고 사용자 동의를 기다린 뒤 `create_correction_pr`로 실제 draft PR을 만듭니다. 응답을 잃으면 `get_correction_pr`로 같은 제안을 조회합니다. REST/GPT Actions에는 `/api/corrections/prepare`, `/create`, `/status` POST가 같은 계약을 제공합니다. 생성 작업은 GPT Actions에서 consequential로 표시합니다.

동의 hash에는 공개 본문과 대상 저장소가 함께 들어갑니다. 저장소 설정이 바뀌거나 구형 제안에 고정된 대상 정보가 없으면 새 게시를 거부하고 새 미리보기·동의를 요구합니다. 이미 만들어진 구형 PR은 기존 링크와 상태 조회를 유지합니다. 중간 쓰기 후 PR이 없고 남은 branch가 정확한 한 파일 범위임을 확인하면 상태 API가 `retry_available`과 같은 제안의 재시도 인수를 반환합니다. 기존 동의를 바탕으로 한 번 재시도하며 새 제안이나 자동 반복을 만들지 않습니다.

PR에는 기존 오류 요지·정정·공식 출처·재발 방지 점검 항목을 JSON 자료로 담습니다. 생성된 실행 코드는 이 경로에서 받거나 실행하지 않습니다. 작성 AI의 판단은 독립 AI 검수 승인이 아니며 PR에 미확인 상태를 명시합니다. GitHub에서 머지되고 main의 정확한 파일까지 일치한 교정 자료만 `find_legal_corrections` 및 관련 조회 결과에 참고 항목으로 제공합니다. 5분마다 확인하며 마지막 확인 후 10분이 지나면 사용하지 않습니다. 법률 최신성·사건 적용은 계속 미검증 상태입니다.

운영 설정: `CORRECTION_PR_ENABLED=1`, `CORRECTION_STATE_DIR`(권한 제한된 영속 디렉터리), 기존 `GITHUB_TOKEN`, `GITHUB_OWNER`, `GITHUB_REPO`, `GITHUB_BASE_BRANCH=main`. 토큰은 해당 저장소의 contents/pull requests 쓰기 권한을 사용합니다. 이 경로는 추가 LLM API 키나 Supabase 관리자 키를 요구하지 않습니다. 독립 AI 검수·코드 패치 worker에는 기존 B 조건이 적용됩니다.

PR 기능의 설정·상태 디렉터리 초기화가 실패하면 비밀값 없는 경고를 남기고 해당 기능만 unavailable로 시작합니다. 법령 조회는 계속 가능하며 `/health`의 `correction_pr`로 기능 가용성을 확인합니다. 운영 배포 검증은 이 값이 available인지 별도로 확인해야 합니다.

상태 저장은 단일 서비스 프로세스용입니다. intent를 GitHub 쓰기 전에 저장하고 고정 branch/본문을 대조해 중복 PR을 막습니다. 전체 일일 신규 제안 10건, 보관 1,000건 한도이며 초과 시 성공으로 표시하지 않습니다. 상태 디렉터리는 앱 교체 시 보존해야 하며, 여러 replica가 같은 디렉터리를 공유하는 운영은 지원하지 않습니다. 공유 접속키는 공유 actor입니다. 키·주민번호·기본 식별 패턴 차단은 임의 사건 자료의 완전한 익명화를 보장하지 않으므로 공개 가능한 내용의 미리보기를 반드시 확인합니다.

MCP가 호출되지 않은 대화까지 볼 수는 없습니다. 도구 설명·서버 지침·GPT 지침으로 제안 시점을 알리며, 사용자가 직접 “방금 정정한 내용으로 PR 제안을 준비해줘”라고 요청할 수도 있습니다. 자세한 시험 계약은 [교정 PR 계약](docs/CORRECTION_PR_CONTRACT.md)에 있습니다.

### 기존 실행 코드 개선 접수

순서대로 적용할 migration:

1. `supabase/migrations/202609140001_profiles_evolution_logs.sql`: 기존 profiles/과거 기록 및 Auth 트리거.
2. `supabase/migrations/202609190001_durable_failures.sql`: actor·failure·job·outbox·event, 단일 트랜잭션 접수, 권한 회수, lease/fencing.

Supabase의 `auth.users`는 직접 만들지 않습니다. 기존 `evolution_logs`는 보존하고 신규 직접 INSERT 권한은 닫습니다. 기존 테이블이 있으면 초기 migration을 재실행하지 말고 실제 migration 이력과 구조를 확인하세요. 두 번째 migration은 추가 변경이며 SQL 오류 시 전체 rollback됩니다.

MCP `submit_failure` 또는 `POST /api/failures`는 공개 합성 사례 식별자와 enum만 받습니다. 원본 사건 서술/개인정보는 받지 않습니다.

```json
{"request_id":"00000000-0000-4000-8000-000000000001","case_id":"FC-09","category":"validation","expected":"needs_info","actual":"passed"}
```

응답의 `receipt_id`로 `GET /api/failures/:id`를 조회합니다. 동일 actor/ID/내용은 같은 접수로 돌아오고 같은 ID의 다른 내용은 409입니다. DB 실패는 503이며 저장되지 않은 접수를 성공으로 돌려주지 않습니다. 오래된 `/api/evolve`와 `propose_tax_rule`은 410입니다.

`/health.maintenance`는 `intake_only` 또는 `unavailable`입니다. 접수·테스트용 상태 전이 코드가 있어도 실제 AI/runner/coordinator가 연결된 것은 아닙니다. 검수 부재/시간 초과/형식 오류는 승인하지 않습니다. 별도 Pro 검수도 자동 maintenance adapter의 실증과는 구분합니다.

## 사용한 오픈소스와 크레딧

- [zisu17/korean-taxlaw-mcp](https://github.com/zisu17/korean-taxlaw-mcp): 국세청·지방세 자료 검색과 원문 조회의 원본 프로젝트입니다. [zisu17](https://github.com/zisu17)과 해당 프로젝트 기여자들에게 감사드립니다. 운영은 [hyunae52 검토 포크](https://github.com/hyunae52/korean-taxlaw-mcp)의 고정 버전을 별도 MCP 프로세스로 실행하며, 원본 저작권 및 [MIT 라이선스 고지](upstreams/korean-taxlaw-mcp.LICENSE)를 보존합니다. 이 표기는 외부 프로젝트 활용에 대한 크레딧이며 TaxLab에 대한 원작자의 검수·보증을 뜻하지 않습니다.

## upstream 업데이트와 배포

국세청 해석례·불복 결정례는 Hyunae 세법 포크의 고정 커밋으로 조회합니다. 원본 `zisu17/main` → 포크 릴리스 → 서버 순서로 매일 검사하며, 테스트와 실제 조회 검증 후 자동 갱신합니다. 충돌·실패 시 기존 운영본을 유지합니다. [자동 갱신 정책](docs/AUTOMATIC_MCP_UPDATES.md), [국세청 연결 안내](docs/TAXLAW_INTEGRATION.md), [리서치 하네스 참고 검토](docs/RESEARCH_HARNESS_REFERENCES.md)를 참고하세요.

기존 한국시간 매일 03:30 GCE 메일 알림은 유지하며 운영 버전과 자동 갱신·배포 결과를 함께 보냅니다. 포크 동기화는 02:10, 서버 갱신 검사는 02:40 GitHub Actions에서 실행합니다. 최신 정책은 [MCP 자동 갱신](docs/AUTOMATIC_MCP_UPDATES.md)에 있으며 이전 문서의 개별 수동 승인 정책을 대체합니다.

구형 PM2용 `scripts/update-korean-law.sh`와 [이전 cron 예시](deploy/korean-law-update.cron.example)는 현재 systemd 운영 배포에 사용하지 않습니다. 별도 PM2 환경에서만 `KOREAN_LAW_MCP_RELEASE_FILE`과 `--bootstrap`으로 초기 설치하고, 업데이트를 설치·review·MCP schema 확인을 거친 후보로 준비할 수 있습니다. `--activate <approved-sha256>`는 검수한 후보를 수동 전환하는 PM2 운영자 명령입니다. 현재 GCE에 이 명령이나 구형 git-sync cron을 재활성화하면 안 됩니다.

`npm run release:verify -- manifest.json artifact.tgz <approval-comment-id>`는 GitHub에서 운영자의 정확한 manifest 승인, B/H/T, merge 부모/tree, 실제 CI job/step, artifact hash를 읽어 대조합니다. **현재는 읽기 전용 식별 검증이며 배포 허가나 배포 실행기가 아닙니다.** DB 복원·실행 환경·staging/rollback 증거가 없으면 운영 배포 준비 완료로 표시하지 않습니다. PR은 모아 최종 사람이 검수하고 merge합니다.

현재 CI는 [.github/workflows/review.yml](.github/workflows/review.yml)에서 실행됩니다. Ubuntu/Node 22에서 review와 package 시험을 실행하며 production secrets를 전달하지 않습니다. 일반 CI 통과만으로 독립 AI 승인이나 배포 승인을 만들지 않습니다.

## 검증

MCP·REST 호출 수와 내부 조회 수는 운영자가 `TAXLAB_USAGE_DB`로 활성화하면 별도 SQLite에 한국시간 기준 일별·도구별로 누적합니다. 성공/실패와 응답시간만 400일간 보관하며 질문·응답 본문·사용자 식별자는 저장하지 않습니다. 통계는 공개 API 없이 운영자 명령으로 조회합니다. 설정과 조회 명령은 [사용량 통계](docs/MCP_USAGE.md)를 참고하세요.

`npm run review`는 API/auth/session, 실제 stdio와 설치된 upstream 연결, PGlite SQL/RLS/transaction, 후보 활성화/rollback, 근거 상태, 독립 검수 경계 및 merge 검증을 확인합니다. 주입된 model/runner/GitHub port 테스트는 실서비스 AI 실행 증거가 아닙니다.

`npm run review:package`는 실제 npm tarball을 빈 prefix에 설치하고 stdio→SSE→인증 API, doctor, 포함된 rules를 검사합니다. `node scripts/source-smoke.mjs --live`는 설정된 법제처 인증으로 공개 근로기준법과 사건일 연혁을 실제 조회합니다.

법령 조회 A 버전은 GCE에서 공개 HTTPS로 운영하며, 기존 직접 공개 포트는 닫았습니다. 교정 자료 PR과 별개로 남은 검증 범위는 실제 Supabase 코드 개선 접수 migration/복원, 격리된 AI/patch executor, 독립 AI 검수 및 사람 승인 후 artifact 활성화/rollback 전체 흐름입니다.

### 공식 첨부파일 파서

taxlaw-mcp가 제공하는 감사원 심사청구 첨부는 별도 [kordoc](https://github.com/chrisryugj/kordoc) 프로세스로 읽습니다. `read_tax_attachment`는 PDF·HWP·HWPX 본문, 파일 해시, PDF 페이지 출처와 이어 읽기를 제공합니다. HWP 쪽 번호·스캔 이미지·추출 완전성은 미확인 상태로 남깁니다. 추가 API 키나 이용자 설치는 필요하지 않습니다. 원본 MIT 고지를 보존하며, [선정 근거·설치·검증·제한 사항](docs/DOCUMENT_PARSER.md)을 참고하세요.
