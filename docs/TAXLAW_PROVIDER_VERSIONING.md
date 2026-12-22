# 국세청·지방세 MCP의 공식 릴리스 관리

Legal Harness는 공식 `zisu17/korean-taxlaw-mcp`의 안정 릴리스를 독립 가상환경에
설치하고 Python MCP를 stdio 자식 프로세스로 실행한다. 선택할 버전·커밋·SHA-256은
[upstreams/korean-taxlaw-mcp.json](../upstreams/korean-taxlaw-mcp.json)에 기록한다.

## 릴리스 갱신

1. GitHub의 공식 안정 릴리스 태그를 정확한 커밋으로 해석하고 해당 커밋의 MIT 라이선스를 확인한다.
2. 커밋 ZIP의 SHA-256을 고정하고 후보 환경에서 `python3 scripts/install-taxlaw-mcp.py --dev`로 설치한다.
3. `node scripts/snapshot-taxlaw-tools.mjs`로 내부 도구 스키마를 갱신한다. 버전과 스키마 변경은 같은 PR에 기록한다.
4. 공급자 오프라인 시험, `npm run review`, `npm run review:package`, `npm run review:search`를 실행한다. 검색 결과의 범위·페이지·문서 ID, 정비 이력, 공개 도구 목록을 대조한다.
5. 자동 갱신은 별도의 게시 단계에서 태그와 ZIP을 다시 대조한다. 운영 전환 전 후보에서 실제 법령·세법 조회를 확인한다. [자동 갱신 정책](AUTOMATIC_MCP_UPDATES.md)

## 설치 파일과 선택

자동 배포기는 앱·법령·세법 provider manifest를 릴리스 단위로 함께 선택한다.
직접 설치할 때는 `python3 scripts/install-taxlaw-mcp.py --directory /absolute/path`로
후보 가상환경과 선택 파일을 만들고 앱의 `TAXLAW_MCP_RELEASE_FILE`에 그 경로를 지정할 수 있다.

```text
/absolute/path/
  active.json
  <40자리 commit>/
    source.zip
    source/
    venv/
    installed-dependencies.txt
```

운영 기준은 실행 중인 앱의 provider manifest와 `/health.taxlaw_release`로 확인한다.
메일 감시는 공식 안정 릴리스와 운영 버전을 비교한다. [감시 절차](UPSTREAM_WATCH.md)

## 최초 전환과 롤백

1. 직전 앱과 세법 가상환경, provider manifest, 배포기 보호 지문을 보존한다.
2. GCE에 고정 설치된 `/opt/legal-harness-deployer`의 공급자 검증 코드와 설치 스크립트를 검토하고 새 보호 지문과 함께 갱신한다. 보호 지문이 맞지 않으면 `MANUAL_OPERATIONS_REQUIRED`로 계속 중단된다. 필요한 경우 `/usr/local/lib/legal-harness`의 감시 스크립트도 함께 갱신한다. [운영 배포 절차](AUTO_DEPLOY.md)
3. 검증된 후보의 `/health.taxlaw_release`, 공개 도구 목록과 대표 법령·세법 원문 조회를 확인하고 앱과 provider 선택을 함께 전환한다.
4. 전환 후 검증이 실패하면 배포기의 롤백으로 직전 앱과 기존 provider manifest를 함께 복구한다. 수동 설치 환경에서도 직전 앱과 그 앱에 맞는 선택 파일을 사용한다. 직전 버전의 가상환경을 다시 다운로드하지 않고 보존된 설치본을 사용한다.
5. 복구한 앱의 `/health.taxlaw_release`에서 직전 커밋을 확인하고 대표 원문을 다시 조회한다.
