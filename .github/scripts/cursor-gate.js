// Cursor 자동 실행 사전 조건 게이트 (AI 미사용, GitHub Actions 전용)
//
// - cursor-ready 라벨이 붙으면 조건을 검사한다.
// - 통과하면 cursor-ready 를 떼고 cursor-in-progress 를 붙인다.
//   Cursor Automation 은 "cursor-in-progress 라벨 추가" 를 트리거로 쓴다.
// - 통과하지 못하면 개발을 시작하지 않고 사유를 Issue 댓글로 남긴다.
// - 진행 중 작업이 끝나면(활성 라벨 제거·Issue 종료) 대기 중인 다음 Issue 를 검사한다.
//
// 이 스크립트가 GITHUB_TOKEN 으로 바꾼 라벨·댓글은 GitHub 정책상 워크플로를 다시 실행하지 않는다.
// 그래서 게이트가 자기 이벤트로 반복 실행되지 않는다.

const fs = require('fs');
const path = require('path');

const MARK = 'cursor-gate';

function loadConfig(root) {
  const file = path.join(root || process.cwd(), '.github', 'cursor-automation.json');
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

// Issue 본문을 "### 제목" 단위로 나눈다. Issue Form 과 ISSUE_FORMAT.md 둘 다 같은 형식이다.
function parseSections(body) {
  const out = {};
  if (!body) return out;
  const parts = body.replace(/\r\n/g, '\n').split(/^###[ \t]+/m);
  for (const part of parts.slice(1)) {
    const nl = part.indexOf('\n');
    const title = (nl === -1 ? part : part.slice(0, nl)).trim();
    const value = (nl === -1 ? '' : part.slice(nl + 1)).trim();
    out[title] = value;
  }
  return out;
}

function isEmpty(v) {
  if (v === undefined || v === null) return true;
  const t = String(v).trim();
  return t === '' || t === '_No response_';
}

function riskOf(sections, labelNames) {
  const v = sections['위험도'] || '';
  if (/높음|risk-high|high/i.test(v)) return 'high';
  if (/중간|risk-medium|medium/i.test(v)) return 'medium';
  if (/낮음|risk-low|low/i.test(v)) return 'low';
  if (labelNames.includes('risk-high')) return 'high';
  if (labelNames.includes('risk-medium')) return 'medium';
  if (labelNames.includes('risk-low')) return 'low';
  return null;
}

// 선행 작업 칸에서 같은 저장소의 #번호, Issue/PR URL 을 뽑는다.
function prerequisiteNumbers(text, owner, repo, self) {
  if (isEmpty(text)) return [];
  const nums = new Set();
  for (const m of text.matchAll(/(?:^|[^\w/])#(\d+)\b/g)) nums.add(Number(m[1]));
  const re = new RegExp(`github\\.com/${owner}/${repo}/(?:issues|pull)/(\\d+)`, 'gi');
  for (const m of text.matchAll(re)) nums.add(Number(m[1]));
  nums.delete(self);
  return [...nums];
}

function labelNamesOf(issue) {
  return (issue.labels || []).map((l) => (typeof l === 'string' ? l : l.name));
}

function ciEq(a, b) {
  return String(a).toLowerCase() === String(b).toLowerCase();
}

async function addLabels(github, ctx, number, labels) {
  if (labels.length) await github.rest.issues.addLabels({ ...ctx, issue_number: number, labels });
}

async function removeLabel(github, ctx, number, name, current) {
  if (!current.includes(name)) return;
  try {
    await github.rest.issues.removeLabel({ ...ctx, issue_number: number, name });
  } catch (e) {
    if (e.status !== 404) throw e;
  }
}

async function comment(github, ctx, number, body) {
  await github.rest.issues.createComment({ ...ctx, issue_number: number, body });
}

async function activeIssues(github, ctx, cfg, exclude) {
  const seen = new Map();
  for (const label of cfg.active_labels) {
    const items = await github.paginate(github.rest.issues.listForRepo, {
      ...ctx, state: 'open', labels: label, per_page: 100,
    });
    for (const it of items) if (!it.pull_request && it.number !== exclude) seen.set(it.number, it);
  }
  return [...seen.values()];
}

async function hasApproval(github, ctx, cfg, number) {
  const comments = await github.paginate(github.rest.issues.listComments, {
    ...ctx, issue_number: number, per_page: 100,
  });
  return comments.some(
    (c) => cfg.approvers.some((a) => ciEq(a, c.user.login)) &&
      c.body.trim().startsWith(cfg.approve_command)
  );
}

// 선행 Issue 는 completed 로 닫혀 있어야 하고, 선행 PR 은 병합되어 있어야 한다.
async function unmetPrerequisites(github, ctx, numbers) {
  const unmet = [];
  for (const n of numbers) {
    try {
      const { data: it } = await github.rest.issues.get({ ...ctx, issue_number: n });
      if (it.pull_request) {
        const { data: pr } = await github.rest.pulls.get({ ...ctx, pull_number: n });
        if (!pr.merged) unmet.push(`#${n} PR 미병합`);
      } else if (it.state !== 'closed' || it.state_reason === 'not_planned') {
        unmet.push(`#${n} 미완료(${it.state})`);
      }
    } catch (e) {
      unmet.push(`#${n} 조회 실패(${e.status || e.message})`);
    }
  }
  return unmet;
}

// 한 Issue 를 검사하고 결과대로 라벨/댓글을 바꾼다.
// 반환값: 'started' | 'queued' | 'blocked' | 'approval' | 'ignored' | 'paused'
async function evaluate({ github, ctx, cfg, issue, actor, actorType, runUrl, runId, quietQueue }) {
  const number = issue.number;
  const labels = labelNamesOf(issue);
  const full = `${ctx.owner}/${ctx.repo}`;
  const footer = `\n\n<sub>게이트 실행: [${runId}](${runUrl}) · Issue #${number}</sub>`;

  if (issue.pull_request) return 'ignored';
  if (issue.state !== 'open') return 'ignored';
  // 1) 봇 자신의 이벤트는 무시 (자기 댓글·라벨로 반복 실행 방지)
  if (actorType === 'Bot') return 'ignored';

  if (!cfg.enabled) {
    await removeLabel(github, ctx, number, cfg.trigger_label, labels);
    await comment(github, ctx, number,
      `<!-- ${MARK}:paused issue=${number} run=${runId} -->\n**[자동화 일시정지]** \`.github/cursor-automation.json\`의 \`enabled\`가 \`false\`라서 실행하지 않았습니다. 재개 후 \`${cfg.trigger_label}\` 라벨을 다시 붙이세요.${footer}`);
    return 'paused';
  }

  const reasons = [];
  // 2) 허용 저장소
  if (!cfg.allowed_repos.some((r) => ciEq(r, full))) reasons.push(`허용되지 않은 저장소입니다: ${full}`);
  // 3) 승인된 요청자
  if (!actor || !cfg.allowed_actors.some((a) => ciEq(a, actor))) {
    reasons.push(`실행 요청자(@${actor || '알 수 없음'})가 허용 목록에 없습니다.`);
  }
  // 4) 필수 항목
  const sections = parseSections(issue.body);
  const missing = cfg.required_fields.filter((f) => isEmpty(sections[f]));
  if (missing.length) reasons.push(`필수 항목이 비어 있거나 없습니다: ${missing.join(', ')}`);
  // 5) 중복 실행
  const dup = labels.filter((l) => cfg.active_labels.includes(l) || cfg.finished_labels.includes(l));
  if (dup.length) reasons.push(`이미 진행 중이거나 끝난 작업입니다(라벨: ${dup.join(', ')}). 다시 실행하려면 해당 라벨을 정리한 뒤 요청하세요.`);
  // 6) 선행 작업
  const prereq = prerequisiteNumbers(sections['선행 작업 및 관련 Issue'], ctx.owner, ctx.repo, number);
  const unmet = await unmetPrerequisites(github, ctx, prereq);
  if (unmet.length) reasons.push(`선행 작업이 끝나지 않았습니다: ${unmet.join(', ')}`);

  if (reasons.length) {
    await removeLabel(github, ctx, number, cfg.trigger_label, labels);
    if (!dup.length) await addLabels(github, ctx, number, ['cursor-blocked']);
    await comment(github, ctx, number,
      `<!-- ${MARK}:blocked issue=${number} run=${runId} -->\n**[개발 시작 안 함 · BLOCKED]** 다음 조건을 충족하지 못했습니다.\n\n${reasons.map((r) => `- ${r}`).join('\n')}\n\n수정 후 \`${cfg.trigger_label}\` 라벨을 다시 붙이면 재검사합니다.${footer}`);
    return 'blocked';
  }

  // 7) 사용자 승인 필요 여부
  const risk = riskOf(sections, labels);
  const needApproval = [];
  if (risk === 'high') needApproval.push('위험도 높음');
  if (/^예/.test((sections['사용자 승인 필요 여부'] || '').trim())) needApproval.push('사용자 승인 필요 = 예');
  if (/운영/.test(sections['배포 허용 여부'] || '')) needApproval.push('운영 배포 허용 요청');
  if (labels.includes('approval-required')) needApproval.push('approval-required 라벨');
  if (needApproval.length && !(await hasApproval(github, ctx, cfg, number))) {
    await removeLabel(github, ctx, number, cfg.trigger_label, labels);
    await addLabels(github, ctx, number, ['approval-required']);
    await comment(github, ctx, number,
      `<!-- ${MARK}:approval issue=${number} run=${runId} -->\n**[사용자 승인 대기 · 개발 시작 안 함]** 사유: ${needApproval.join(', ')}\n\n승인권자(${cfg.approvers.map((a) => '@' + a).join(', ')})가 이 Issue에 \`${cfg.approve_command}\` 댓글을 남긴 뒤 \`${cfg.trigger_label}\` 라벨을 다시 붙이면 진행합니다.${footer}`);
    return 'approval';
  }

  // 8) 프로젝트당 동시 실행 제한 (대기열)
  const running = await activeIssues(github, ctx, cfg, number);
  if (running.length >= cfg.max_concurrent) {
    if (!quietQueue) {
      await comment(github, ctx, number,
        `<!-- ${MARK}:queued issue=${number} run=${runId} -->\n**[대기열 등록]** 이 저장소에서 진행 중인 작업이 있어 기다립니다: ${running.map((r) => '#' + r.number).join(', ')} (동시 실행 한도 ${cfg.max_concurrent}). 앞 작업이 끝나면 자동으로 다시 검사합니다. \`${cfg.trigger_label}\` 라벨은 유지됩니다.${footer}`);
    }
    return 'queued';
  }

  // 통과: 위험도 라벨 동기화 → 상태 전환 (cursor-in-progress 추가가 Cursor 트리거)
  const add = [];
  if (risk && !labels.includes(`risk-${risk}`)) add.push(`risk-${risk}`);
  for (const l of ['cursor-draft', 'cursor-blocked', 'cursor-failed', 'approval-required', cfg.trigger_label]) {
    await removeLabel(github, ctx, number, l, labels);
  }
  await comment(github, ctx, number,
    `<!-- ${MARK}:start issue=${number} run=${runId} -->\n**[게이트 통과 · Cursor 실행 요청]** 필수 항목, 요청자, 중복, 선행 작업, 승인, 동시 실행 조건을 모두 확인했습니다. 실행 ID: \`gate-${runId}-issue-${number}\`. 위험도: ${risk || '미확인'}.${footer}`);
  await addLabels(github, ctx, number, [...add, cfg.start_label]);
  return 'started';
}

async function labelActor(github, ctx, number, label) {
  const events = await github.paginate(github.rest.issues.listEvents, { ...ctx, issue_number: number, per_page: 100 });
  const hit = events.filter((e) => e.event === 'labeled' && e.label && e.label.name === label).pop();
  return hit ? { login: hit.actor && hit.actor.login, type: hit.actor && hit.actor.type } : { login: null, type: null };
}

// 대기 중인 cursor-ready Issue 중 priority-high 우선, 오래된 순으로 하나씩 검사
async function dequeue({ github, ctx, cfg, runUrl, runId, core }) {
  if (!cfg.enabled) return core.info('paused: dequeue skipped');
  const waiting = (await github.paginate(github.rest.issues.listForRepo, {
    ...ctx, state: 'open', labels: cfg.trigger_label, per_page: 100,
  })).filter((it) => !it.pull_request);
  waiting.sort((a, b) => {
    const pa = labelNamesOf(a).includes('priority-high') ? 0 : 1;
    const pb = labelNamesOf(b).includes('priority-high') ? 0 : 1;
    return pa - pb || new Date(a.created_at) - new Date(b.created_at);
  });
  for (const issue of waiting) {
    const who = await labelActor(github, ctx, issue.number, cfg.trigger_label);
    const r = await evaluate({ github, ctx, cfg, issue, actor: who.login, actorType: who.type, runUrl, runId, quietQueue: true });
    core.info(`dequeue #${issue.number}: ${r}`);
    if (r === 'started' || r === 'queued') break;
  }
}

async function main({ github, context, core, root }) {
  const cfg = loadConfig(root);
  const ctx = { owner: context.repo.owner, repo: context.repo.repo };
  const runId = String(context.runId);
  const runUrl = `${context.serverUrl || 'https://github.com'}/${ctx.owner}/${ctx.repo}/actions/runs/${runId}`;
  const p = context.payload;
  const action = p.action;

  if (context.eventName === 'workflow_dispatch') {
    return dequeue({ github, ctx, cfg, runUrl, runId, core });
  }
  if (context.eventName !== 'issues') return core.info(`skip event ${context.eventName}`);

  if (action === 'labeled' && p.label && p.label.name === cfg.trigger_label) {
    const r = await evaluate({
      github, ctx, cfg, issue: p.issue, actor: p.sender && p.sender.login,
      actorType: p.sender && p.sender.type, runUrl, runId, quietQueue: false,
    });
    core.info(`evaluate #${p.issue.number}: ${r}`);
    core.setOutput('result', r);
    return r;
  }
  if ((action === 'unlabeled' && p.label && cfg.active_labels.includes(p.label.name)) || action === 'closed') {
    return dequeue({ github, ctx, cfg, runUrl, runId, core });
  }
  core.info(`skip issues.${action}`);
}

module.exports = main;
module.exports._internal = { parseSections, isEmpty, riskOf, prerequisiteNumbers, evaluate, dequeue };
