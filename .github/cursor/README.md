# GitHub Issue → Cursor 자동 개발 (운영 안내)

GPT/사용자가 Issue 로 개발 지시문을 올리면, AI 없는 GitHub Actions 게이트가 실행 조건을 검사하고,
통과한 Issue 만 Cursor Automation(클라우드 에이전트)이 개발 → 테스트 → PR → Issue 보고까지 진행합니다.

```mermaid
flowchart LR
  GPT[GPT / 사용자] -->|Issue 생성 + cursor-ready| GH[GitHub Issue]
  GH -->|issues.labeled| GATE[cursor-gate.yml<br/>GitHub Actions, AI 미사용]
  GATE -->|미충족| C1[사유 댓글<br/>cursor-blocked / approval-required / 대기열]
  GATE -->|통과: cursor-in-progress 추가| CA[Cursor Automation<br/>Issue label changed]
  CA --> BR[cursor/issue-N 브랜치<br/>개발·테스트·빌드]
  BR --> PR[PR 생성 · 병합 안 함]
  PR --> REP[Issue 결과 보고<br/>cursor-review / cursor-failed / cursor-blocked]
  REP -->|cursor-in-progress 제거| GATE
  REP --> GPT
```

## 파일

| 파일 | 역할 |
| --- | --- |
| `.github/ISSUE_TEMPLATE/cursor-dev-task.yml` | 웹용 Issue 양식(16개 항목) |
| `.github/cursor/ISSUE_FORMAT.md` | GPT/API 가 쓰는 같은 형식의 마크다운 본문 |
| `.github/cursor-automation.json` | 게이트 설정: 일시정지, 허용 저장소/요청자/승인권자, 동시 실행 한도 |
| `.github/scripts/cursor-gate.js` | 게이트 로직 |
| `.github/workflows/cursor-gate.yml` | 게이트 워크플로 (`issues` 이벤트는 기본 브랜치에 있어야 실행됨) |
| `.cursor/rules/cursor-issue-automation.mdc` | Cursor 실행 순서, 금지 사항, 1회 자동 수정 한도, 한국어 완료 보고 양식 |
| `.github/cursor/AUTOMATION_PROMPT.md` | Cursor 대시보드에 넣을 트리거·프롬프트 |

## 라벨

`cursor-draft` 작성 중 · `cursor-ready` 실행 요청 · `cursor-in-progress` 진행(게이트 전용, Cursor 트리거) · `cursor-testing` 테스트 · `cursor-review` PR 검토 대기 · `cursor-done` 병합 완료(사용자) · `cursor-blocked` 진행 불가 · `cursor-failed` 실패 · `approval-required` 사용자 승인 필요 · `risk-low|medium|high` 위험도 · `priority-high` 대기열 우선

## 게이트가 확인하는 조건

1. 허용 저장소(`allowed_repos`)
2. `cursor-ready` 를 붙인 계정이 `allowed_actors` 에 있는가 (봇 이벤트는 무시)
3. 16개 필수 항목이 모두 채워졌는가
4. 이미 진행 중/완료 라벨이 있는가 (중복 실행 방지)
5. 선행 Issue 완료·선행 PR 병합 여부 (`#번호`)
6. 저장소 안 진행 중 작업 수 < `max_concurrent`(기본 1). 넘으면 대기열에 두고, 앞 작업의 `cursor-in-progress`/`cursor-testing` 이 빠지거나 Issue 가 닫히면 `priority-high` → 오래된 순으로 다음 작업을 자동 검사
7. 위험도 높음 / 사용자 승인 필요 = 예 / 운영 배포 요청 / `approval-required` 라벨이면 승인권자의 `/cursor-approve` 댓글이 있어야 진행

통과하면 `cursor-ready` 를 떼고 `cursor-in-progress` 와 위험도 라벨을 붙이며 실행 ID(`gate-<run>-issue-<번호>`) 댓글을 남깁니다.
게이트가 GITHUB_TOKEN 으로 바꾼 라벨·댓글은 GitHub 정책상 워크플로를 다시 실행하지 않으므로 자기 이벤트로 반복되지 않습니다.

## 일시정지와 복구

- 전체 즉시 정지: Cursor 대시보드(cursor.com/automations)에서 해당 Automation 을 Off. 게이트는 계속 라벨만 바꾸고 개발은 시작되지 않습니다.
- 게이트 정지: `.github/cursor-automation.json` 의 `enabled` 를 `false` 로 바꾸는 PR 병합, 또는 GitHub → Actions → cursor-gate → Disable workflow.
- 재개: 위를 되돌리고, 대기 중이던 Issue 는 Actions 에서 cursor-gate 를 `Run workflow`(workflow_dispatch) 하면 대기열을 다시 검사합니다.
- 완전 제거: 위 파일들을 삭제하는 PR. 라벨은 남겨도 동작에 영향이 없습니다.

## 다른 저장소에 추가하는 방법

1. 이 저장소의 위 파일 7개를 복사합니다.
2. `.github/cursor-automation.json` 의 `allowed_repos` 를 그 저장소로 바꿉니다.
3. `.cursor/rules/cursor-issue-automation.mdc` 의 기준 브랜치를 그 저장소 정책(예: develop)에 맞춥니다.
4. 라벨 13개를 만듭니다.
5. 기본 브랜치에 들어가야 게이트가 동작하므로, 저장소 정책에 맞는 승격 절차(develop 검증 → main 반영)를 따릅니다.
6. Cursor 대시보드에서 `AUTOMATION_PROMPT.md` 대로 Automation 을 만듭니다.
