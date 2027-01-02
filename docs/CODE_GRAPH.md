# 실행 코드 의존 관계

[기능 흐름과 변경 기준](RESEARCH_ARCHITECTURE.md) · `node scripts/code-graph.mjs`로 갱신

서버 모듈 66개에서 직접 연결 200개를 찾았다. 화살표는 가져오는 쪽에서 사용하는 모듈을 향한다. 숫자는 영역 사이의 연결 수다. 점선은 별도 프로세스나 워커로 실행하는 파일이다. 타입 전용 참조와 외부 패키지, 런타임 의존성 주입은 제외한다.

```mermaid
flowchart TD
  g0["요청과 실행"]
  g1["조사 세션과 질문"]
  g2["원문 조회와 저장"]
  g3["검색과 조사 범위"]
  g4["답변 검수"]
  g5["사용량과 운영"]
  g6["공통 규약과 유지보수"]
  g0 -->|10| g6
  g0 -->|5| g2
  g0 -->|1| g4
  g0 -->|7| g1
  g0 -->|2| g3
  g0 -->|4| g5
  g6 -->|1| g3
  g6 -->|1| g2
  g2 -->|2| g0
  g2 -->|2| g5
  g4 -->|8| g2
  g4 -->|3| g3
  g5 -->|2| g3
  g2 -->|5| g6
  g4 -->|3| g6
  g1 -->|8| g6
  g1 -->|11| g2
  g1 -->|3| g0
  g1 -->|4| g4
  g1 -->|6| g3
  g3 -->|4| g6
  g3 -->|1| g1
  g3 -->|9| g2
  g2 -->|3| g3
  g4 -->|1| g1
  g3 -->|2| g5
```

아래 그림은 각 영역 내부의 연결을 보여준다. 영역을 넘는 연결은 표에서 소스 파일을 열어 확인할 수 있다.

## 요청과 실행

```mermaid
flowchart LR
  m_index["index"]
  m_app["app"]
  m_auth["auth"]
  m_publicAccess["publicAccess"]
  m_landing["landing"]
  m_setup["setup"]
  m_statelessHttp["statelessHttp"]
  m_resourceBudgets["resourceBudgets"]
  m_workAdmission["workAdmission"]
  m_errorDiagnostics["errorDiagnostics"]
  m_inputDiagnostics["inputDiagnostics"]
  m_app --> m_auth
  m_app --> m_errorDiagnostics
  m_app --> m_inputDiagnostics
  m_app --> m_landing
  m_app --> m_publicAccess
  m_app --> m_resourceBudgets
  m_app --> m_setup
  m_app --> m_statelessHttp
  m_app --> m_workAdmission
  m_auth --> m_publicAccess
  m_errorDiagnostics --> m_publicAccess
  m_index --> m_app
  m_landing --> m_setup
  m_resourceBudgets --> m_publicAccess
  m_workAdmission --> m_resourceBudgets
```

| 소스 | 다른 영역에서 사용하는 모듈 |
|---|---|
| [index](../src/index.ts) | [failures](../src/failures.ts), [koreanLawClient](../src/koreanLawClient.ts), [outcomeStore](../src/outcomeStore.ts), [retrievalOutcome](../src/retrievalOutcome.ts), [sourceVerifier](../src/sourceVerifier.ts), [taxLawClient](../src/taxLawClient.ts), [usage](../src/usage.ts) |
| [app](../src/app.ts) | [contracts](../src/contracts.ts), [evidence](../src/evidence.ts), [gates](../src/gates.ts), [koreanLawClient](../src/koreanLawClient.ts), [reasoningContracts](../src/reasoningContracts.ts), [research](../src/research.ts), [researchContracts](../src/researchContracts.ts), [researchPresentation](../src/researchPresentation.ts), [researchRecovery](../src/researchRecovery.ts), [retrievalOutcome](../src/retrievalOutcome.ts), [stageGuides](../src/stageGuides.ts), [taxLawClient](../src/taxLawClient.ts), [usage](../src/usage.ts), [usageFailures](../src/usageFailures.ts) |
| [auth](../src/auth.ts) | [contracts](../src/contracts.ts) |
| [publicAccess](../src/publicAccess.ts) | [contracts](../src/contracts.ts) |
| [landing](../src/landing.ts) | — |
| [setup](../src/setup.ts) | [researchContracts](../src/researchContracts.ts), [stageGuides](../src/stageGuides.ts) |
| [statelessHttp](../src/statelessHttp.ts) | [contracts](../src/contracts.ts) |
| [resourceBudgets](../src/resourceBudgets.ts) | [contracts](../src/contracts.ts) |
| [workAdmission](../src/workAdmission.ts) | [contracts](../src/contracts.ts) |
| [errorDiagnostics](../src/errorDiagnostics.ts) | — |
| [inputDiagnostics](../src/inputDiagnostics.ts) | [contracts](../src/contracts.ts) |

## 조사 세션과 질문

```mermaid
flowchart LR
  m_research["research"]
  m_researchInterview["researchInterview"]
  m_researchProfiles["researchProfiles"]
  m_researchRequirements["researchRequirements"]
  m_researchContracts["researchContracts"]
  m_researchRecovery["researchRecovery"]
  m_researchPresentation["researchPresentation"]
  m_stageGuides["stageGuides"]
  m_research --> m_researchContracts
  m_research --> m_researchInterview
  m_research --> m_researchRecovery
  m_research --> m_researchRequirements
  m_researchInterview --> m_researchContracts
  m_researchInterview --> m_researchRequirements
  m_researchPresentation --> m_researchContracts
  m_researchPresentation --> m_stageGuides
  m_researchProfiles --> m_researchContracts
  m_researchRequirements --> m_researchProfiles
```

| 소스 | 다른 영역에서 사용하는 모듈 |
|---|---|
| [research](../src/research.ts) | [contracts](../src/contracts.ts), [koreanLawClient](../src/koreanLawClient.ts), [publicAccess](../src/publicAccess.ts), [reasoningReviewPacket](../src/reasoningReviewPacket.ts), [reasoningReviewState](../src/reasoningReviewState.ts), [researchBodyPolicy](../src/researchBodyPolicy.ts), [researchCandidates](../src/researchCandidates.ts), [researchCoverage](../src/researchCoverage.ts), [researchEvidence](../src/researchEvidence.ts), [researchIdentity](../src/researchIdentity.ts), [researchProgress](../src/researchProgress.ts), [researchReview](../src/researchReview.ts), [researchSearch](../src/researchSearch.ts), [researchSearchScope](../src/researchSearchScope.ts), [researchStorage](../src/researchStorage.ts), [retrievalOutcome](../src/retrievalOutcome.ts), [sourceVerifier](../src/sourceVerifier.ts), [statuteRead](../src/statuteRead.ts), [taxMaintenance](../src/taxMaintenance.ts) |
| [researchInterview](../src/researchInterview.ts) | [contracts](../src/contracts.ts) |
| [researchProfiles](../src/researchProfiles.ts) | — |
| [researchRequirements](../src/researchRequirements.ts) | [contracts](../src/contracts.ts), [researchBodyPolicy](../src/researchBodyPolicy.ts) |
| [researchContracts](../src/researchContracts.ts) | [dates](../src/dates.ts), [publicAccess](../src/publicAccess.ts), [reasoningContracts](../src/reasoningContracts.ts), [schemaCompact](../src/schemaCompact.ts) |
| [researchRecovery](../src/researchRecovery.ts) | [contracts](../src/contracts.ts) |
| [researchPresentation](../src/researchPresentation.ts) | [contracts](../src/contracts.ts), [evidence](../src/evidence.ts), [inputDiagnostics](../src/inputDiagnostics.ts), [researchBodyPolicy](../src/researchBodyPolicy.ts), [researchStorage](../src/researchStorage.ts) |
| [stageGuides](../src/stageGuides.ts) | — |

## 원문 조회와 저장

```mermaid
flowchart LR
  m_koreanLawClient["koreanLawClient"]
  m_taxLawClient["taxLawClient"]
  m_sourceVerifier["sourceVerifier"]
  m_taxAttachment["taxAttachment"]
  m_documentParser["documentParser"]
  m_documentParserWorker["documentParserWorker"]
  m_researchEvidence["researchEvidence"]
  m_molegText["molegText"]
  m_providerText["providerText"]
  m_taxDocumentBody["taxDocumentBody"]
  m_taxMaintenance["taxMaintenance"]
  m_researchIdentity["researchIdentity"]
  m_statuteRead["statuteRead"]
  m_researchStorage["researchStorage"]
  m_researchBodyPolicy["researchBodyPolicy"]
  m_documentParser -.-> m_documentParserWorker
  m_documentParser --> m_koreanLawClient
  m_molegText --> m_providerText
  m_researchBodyPolicy --> m_researchIdentity
  m_researchBodyPolicy --> m_statuteRead
  m_researchBodyPolicy --> m_taxDocumentBody
  m_researchEvidence --> m_molegText
  m_researchEvidence --> m_providerText
  m_researchEvidence --> m_researchIdentity
  m_researchEvidence --> m_taxDocumentBody
  m_researchEvidence --> m_taxMaintenance
  m_researchIdentity --> m_molegText
  m_researchIdentity --> m_providerText
  m_researchStorage --> m_researchBodyPolicy
  m_researchStorage --> m_researchIdentity
  m_sourceVerifier --> m_koreanLawClient
  m_sourceVerifier --> m_molegText
  m_statuteRead --> m_molegText
  m_statuteRead --> m_providerText
  m_taxAttachment --> m_documentParser
  m_taxDocumentBody --> m_providerText
  m_taxLawClient --> m_documentParser
  m_taxLawClient --> m_koreanLawClient
  m_taxLawClient --> m_taxAttachment
  m_taxLawClient --> m_taxDocumentBody
  m_taxMaintenance --> m_researchIdentity
```

| 소스 | 다른 영역에서 사용하는 모듈 |
|---|---|
| [koreanLawClient](../src/koreanLawClient.ts) | [resourceBudgets](../src/resourceBudgets.ts), [sourceAccounting](../src/sourceAccounting.ts) |
| [taxLawClient](../src/taxLawClient.ts) | [resourceBudgets](../src/resourceBudgets.ts), [retrievalOutcome](../src/retrievalOutcome.ts) |
| [sourceVerifier](../src/sourceVerifier.ts) | [contracts](../src/contracts.ts), [dates](../src/dates.ts), [retrievalOutcome](../src/retrievalOutcome.ts), [usage](../src/usage.ts) |
| [taxAttachment](../src/taxAttachment.ts) | — |
| [documentParser](../src/documentParser.ts) | — |
| [documentParserWorker](../src/documentParserWorker.ts) | — |
| [researchEvidence](../src/researchEvidence.ts) | [contracts](../src/contracts.ts), [retrievalOutcome](../src/retrievalOutcome.ts) |
| [molegText](../src/molegText.ts) | — |
| [providerText](../src/providerText.ts) | [dates](../src/dates.ts) |
| [taxDocumentBody](../src/taxDocumentBody.ts) | — |
| [taxMaintenance](../src/taxMaintenance.ts) | — |
| [researchIdentity](../src/researchIdentity.ts) | — |
| [statuteRead](../src/statuteRead.ts) | — |
| [researchStorage](../src/researchStorage.ts) | [contracts](../src/contracts.ts) |
| [researchBodyPolicy](../src/researchBodyPolicy.ts) | — |

## 검색과 조사 범위

```mermaid
flowchart LR
  m_researchCoverage["researchCoverage"]
  m_researchSearch["researchSearch"]
  m_researchSearchScope["researchSearchScope"]
  m_researchCandidates["researchCandidates"]
  m_researchProgress["researchProgress"]
  m_retrievalOutcome["retrievalOutcome"]
  m_researchCandidates --> m_researchSearchScope
  m_researchCoverage --> m_researchCandidates
  m_researchCoverage --> m_researchSearchScope
  m_researchCoverage --> m_retrievalOutcome
  m_researchProgress --> m_researchCoverage
  m_researchSearch --> m_researchSearchScope
  m_researchSearch --> m_retrievalOutcome
  m_researchSearchScope --> m_retrievalOutcome
```

| 소스 | 다른 영역에서 사용하는 모듈 |
|---|---|
| [researchCoverage](../src/researchCoverage.ts) | [contracts](../src/contracts.ts), [researchBodyPolicy](../src/researchBodyPolicy.ts), [researchIdentity](../src/researchIdentity.ts), [statuteRead](../src/statuteRead.ts) |
| [researchSearch](../src/researchSearch.ts) | [contracts](../src/contracts.ts), [providerText](../src/providerText.ts), [researchIdentity](../src/researchIdentity.ts) |
| [researchSearchScope](../src/researchSearchScope.ts) | [contracts](../src/contracts.ts), [researchIdentity](../src/researchIdentity.ts), [taxMaintenance](../src/taxMaintenance.ts) |
| [researchCandidates](../src/researchCandidates.ts) | [contracts](../src/contracts.ts), [researchContracts](../src/researchContracts.ts), [researchIdentity](../src/researchIdentity.ts) |
| [researchProgress](../src/researchProgress.ts) | [researchBodyPolicy](../src/researchBodyPolicy.ts) |
| [retrievalOutcome](../src/retrievalOutcome.ts) | [sourceAccounting](../src/sourceAccounting.ts), [usageFailures](../src/usageFailures.ts) |

## 답변 검수

```mermaid
flowchart LR
  m_researchReview["researchReview"]
  m_researchCitations["researchCitations"]
  m_legalApplicability["legalApplicability"]
  m_scopeCompletion["scopeCompletion"]
  m_reasoningApplication["reasoningApplication"]
  m_reasoningConflicts["reasoningConflicts"]
  m_reasoningReviewState["reasoningReviewState"]
  m_reasoningReviewPacket["reasoningReviewPacket"]
  m_reasoningContracts["reasoningContracts"]
  m_legalApplicability --> m_researchCitations
  m_reasoningReviewPacket --> m_reasoningContracts
  m_reasoningReviewPacket --> m_reasoningReviewState
  m_reasoningReviewState --> m_reasoningContracts
  m_reasoningReviewState --> m_researchCitations
  m_researchReview --> m_legalApplicability
  m_researchReview --> m_reasoningApplication
  m_researchReview --> m_reasoningConflicts
  m_researchReview --> m_researchCitations
  m_researchReview --> m_scopeCompletion
```

| 소스 | 다른 영역에서 사용하는 모듈 |
|---|---|
| [researchReview](../src/researchReview.ts) | [contracts](../src/contracts.ts), [researchBodyPolicy](../src/researchBodyPolicy.ts), [researchCoverage](../src/researchCoverage.ts), [researchRequirements](../src/researchRequirements.ts), [taxMaintenance](../src/taxMaintenance.ts) |
| [researchCitations](../src/researchCitations.ts) | — |
| [legalApplicability](../src/legalApplicability.ts) | [researchBodyPolicy](../src/researchBodyPolicy.ts), [researchCoverage](../src/researchCoverage.ts), [researchIdentity](../src/researchIdentity.ts) |
| [scopeCompletion](../src/scopeCompletion.ts) | [researchBodyPolicy](../src/researchBodyPolicy.ts), [researchCoverage](../src/researchCoverage.ts) |
| [reasoningApplication](../src/reasoningApplication.ts) | — |
| [reasoningConflicts](../src/reasoningConflicts.ts) | — |
| [reasoningReviewState](../src/reasoningReviewState.ts) | [contracts](../src/contracts.ts), [researchBodyPolicy](../src/researchBodyPolicy.ts), [researchStorage](../src/researchStorage.ts) |
| [reasoningReviewPacket](../src/reasoningReviewPacket.ts) | [contracts](../src/contracts.ts), [researchStorage](../src/researchStorage.ts) |
| [reasoningContracts](../src/reasoningContracts.ts) | — |

## 사용량과 운영

```mermaid
flowchart LR
  m_sourceAccounting["sourceAccounting"]
  m_usage["usage"]
  m_usageFailures["usageFailures"]
  m_usageMail["usageMail"]
  m_usageReport["usageReport"]
  m_outcomeStore["outcomeStore"]
  m_outcomeWorker["outcomeWorker"]
  m_outcomeStore -.-> m_outcomeWorker
  m_outcomeStore --> m_usage
  m_outcomeStore --> m_usageFailures
  m_outcomeWorker --> m_outcomeStore
  m_outcomeWorker --> m_usage
  m_usage --> m_sourceAccounting
  m_usage --> m_usageFailures
  m_usageMail --> m_outcomeStore
  m_usageMail --> m_usage
  m_usageMail --> m_usageFailures
  m_usageReport --> m_usage
```

| 소스 | 다른 영역에서 사용하는 모듈 |
|---|---|
| [sourceAccounting](../src/sourceAccounting.ts) | — |
| [usage](../src/usage.ts) | — |
| [usageFailures](../src/usageFailures.ts) | — |
| [usageMail](../src/usageMail.ts) | — |
| [usageReport](../src/usageReport.ts) | — |
| [outcomeStore](../src/outcomeStore.ts) | [retrievalOutcome](../src/retrievalOutcome.ts) |
| [outcomeWorker](../src/outcomeWorker.ts) | [retrievalOutcome](../src/retrievalOutcome.ts) |

## 공통 규약과 유지보수

```mermaid
flowchart LR
  m_contracts["contracts"]
  m_dates["dates"]
  m_schemaCompact["schemaCompact"]
  m_evidence["evidence"]
  m_gates["gates"]
  m_failures["failures"]
  m_gitOps["gitOps"]
  m_evolution["evolution"]
  m_releaseGate["releaseGate"]
  m_supremeJudge["supremeJudge"]
  m_contracts --> m_dates
  m_evidence --> m_contracts
  m_evolution --> m_contracts
  m_evolution --> m_failures
  m_evolution --> m_supremeJudge
  m_failures --> m_contracts
  m_gates --> m_contracts
  m_gitOps --> m_contracts
  m_gitOps --> m_evolution
  m_releaseGate --> m_contracts
  m_schemaCompact --> m_contracts
  m_supremeJudge --> m_contracts
```

| 소스 | 다른 영역에서 사용하는 모듈 |
|---|---|
| [contracts](../src/contracts.ts) | — |
| [dates](../src/dates.ts) | — |
| [schemaCompact](../src/schemaCompact.ts) | — |
| [evidence](../src/evidence.ts) | [retrievalOutcome](../src/retrievalOutcome.ts), [taxMaintenance](../src/taxMaintenance.ts) |
| [gates](../src/gates.ts) | — |
| [failures](../src/failures.ts) | — |
| [gitOps](../src/gitOps.ts) | — |
| [evolution](../src/evolution.ts) | — |
| [releaseGate](../src/releaseGate.ts) | — |
| [supremeJudge](../src/supremeJudge.ts) | — |
