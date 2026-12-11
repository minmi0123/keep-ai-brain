#!/usr/bin/env node
/**
 * 주간 뇌 점검 — kb · 메모리 · 작업 폴더를 점검해 리포트 md 를 남긴다. AI 를 부르지 않는다 (토큰 0).
 *
 *   node weekly-check.cjs <kb 폴더>
 *
 * 왜: kb 가 커지면 50KB 초과·INDEX 누락·목차 비대 같은 탐색 저하가 조용히 생긴다. 사람이 묻지 않아도 매주 보이게.
 * 결과: <kb>/_tools/reports/YYYY-MM-DD.md 와 latest.md (.gitignore 대상).
 * 리포트만 남기면 아무도 안 연다 → 맨 위 두 줄(결과·처리)을 AI 가 세션 시작 때 읽고, 처리 안 된 문제가 있으면
 * 먼저 알린다 (CLAUDE.md 블록 「시작할 때」). 처리 방법은 리포트 안에 적어 둔다. 고칠지는 사람이 정한다 — 자동 수정 없음.
 *
 * check-brain 이 "지금 규칙을 어겼나" 를 본다면, 이 파일은 "곧 어길 것·흐름" 을 더 본다 (결과 줄에는 영향 없음):
 *   지켜볼 것  문서 크기 한도 근접(limits.nearPct %) · INDEX 크기 · 자동 목록이 이번에 다시 만들어짐(커밋 필요) ·
 *              커밋 안 된 변경 · source_checked(없으면 updated) 가 limits.staleSourceDays 넘은 문서
 *   수치       문서 수 · 전체 KB · INDEX KB · 질문 · 이슈 · 한도 근접 문서 — 지난 점검 대비 증감 (reports/state.json)
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const kb = process.argv[2] && path.resolve(process.argv[2]);
if (!kb) { console.error('사용법: node weekly-check.cjs <kb 폴더>'); process.exit(2); }
const brain = path.join(kb, '_tools', 'check-brain.cjs');
if (!fs.existsSync(brain)) { console.error('점검 도구가 없습니다: ' + brain); process.exit(1); }

const r = spawnSync(process.execPath, [brain], { cwd: kb, encoding: 'utf8' });
const now = new Date();   // 로컬 날짜 (toISOString 은 UTC 라 한국 오전 9시 전이면 하루 전 날짜가 된다)
const today = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map(n => String(n).padStart(2, '0')).join('-');
const ok = r.status === 0;
const out = (r.stdout || '') + (r.stderr || '');
const layers = (/문제 있는 층: (\d+개 \([^)]*\))/.exec(out) || [])[1] || '';
const outDir = path.join(kb, '_tools', 'reports');
const watch = watchSection();

// --- 지켜볼 것 · 수치 ---
// 설치본 _tools 가 예전 판이어도 돌도록 새 설정 키는 여기서도 기본값을 둔다.
function watchSection() {
  let L;
  try { L = require(path.join(kb, '_tools', 'lib-collect.cjs')); }
  catch (e) { return ['## 지켜볼 것', '', '- 건너뜀 — lib-collect.cjs 를 못 읽음: ' + e.message.split('\n')[0], '']; }
  const lim = L.CONFIG.limits;
  const docMax = lim.docKB * 1024;
  const nearMin = docMax * (lim.nearPct ?? 80) / 100;
  const staleDays = lim.staleSourceDays ?? 90;
  const kbSize = n => (n / 1024).toFixed(1) + 'KB';

  const docs = L.kbDocs();
  const near = [], stale = [];
  let total = 0;
  for (const f of docs) {
    const text = fs.readFileSync(f, 'utf8');
    const size = Buffer.byteLength(text);
    total += size;
    if (size >= nearMin && size <= docMax) near.push([L.rel(f), size]);
    const fm = L.frontmatter(text);
    const d = /^(?:source_checked|updated):\s*(\d{4}-\d{2}-\d{2})/m.exec(/^source_checked:/m.test(fm) ? fm.replace(/^updated:.*$/m, '') : fm);
    if (d && (now - new Date(d[1] + 'T00:00:00')) / 86400000 > staleDays) stale.push([L.rel(f), d[1]]);
  }
  near.sort((a, b) => b[1] - a[1]);
  stale.sort((a, b) => a[1].localeCompare(b[1]));
  let indexSize = 0;
  for (const n of fs.readdirSync(kb)) if (n === 'INDEX.md' || /^INDEX-.+\.md$/.test(n)) indexSize += fs.statSync(path.join(kb, n)).size;
  const regenerated = [...out.matchAll(/→ (\S+) \(바뀐 파일 (\d+)\)/g)].filter(m => +m[2] > 0).map(m => m[1] + ' 외 파일 ' + m[2] + '개');
  const g = spawnSync('git', ['-C', kb, 'status', '--short'], { encoding: 'utf8' });
  const dirty = g.status === 0 ? g.stdout.split('\n').filter(Boolean) : null;

  const statePath = path.join(outDir, 'state.json');
  let prev = null;
  try { prev = JSON.parse(fs.readFileSync(statePath, 'utf8')); } catch { /* 첫 점검 */ }
  const num = re => +((re.exec(out) || [])[1] || 0);
  const cur = {
    at: today, docs: docs.length, totalKB: Math.round(total / 1024), indexKB: +(indexSize / 1024).toFixed(1),
    questions: num(/질문 (\d+)개/), issues: L.CONFIG.issues.enabled ? num(/이슈 (\d+)개/) : null, near: near.length,
  };
  const delta = k => (prev && prev[k] != null && cur[k] != null) ? ' (' + (cur[k] - prev[k] >= 0 ? '+' : '') + +(cur[k] - prev[k]).toFixed(1) + ')' : '';
  watchSection.state = [statePath, cur];

  const list = (rows, max, fmt) => rows.slice(0, max).map(fmt).concat(rows.length > max ? ['  - … 외 ' + (rows.length - max) + '개'] : []);
  return [
    '## 지켜볼 것 (경고와 같다 — 고칠지는 사람이 정한다)', '',
    '- **' + (lim.nearPct ?? 80) + '% 넘은 문서 ' + near.length + '개** (' + lim.docKB + 'KB 에서 본문 / _history 로 나눈다)',
    ...list(near, 10, ([f, s]) => '  - ' + f + ' ' + kbSize(s)),
    '- **INDEX** ' + kbSize(indexSize) + ' (하위 목차 포함) — 세션마다 처음 읽는 파일. 한 파일이 ' + lim.indexKB + 'KB 를 넘으면 한 줄을 줄이거나 하위 목차로 나눈다',
    ...(regenerated.length ? ['- **자동 목록이 원문과 어긋나 이번에 다시 만들어짐** — 그 파일들만 커밋하면 된다: ' + regenerated.join(', ')] : []),
    dirty === null ? '- 커밋 안 된 변경: kb 가 git 저장소가 아니라 건너뜀'
      : '- **커밋 안 된 변경 ' + dirty.length + '개**' + (dirty.length ? ' — 다른 세션이 쓰는 중일 수 있다. 오래 남아 있으면 확인' : ''),
    ...list(dirty || [], 15, l => '  - `' + l.trim() + '`'),
    '- **source_checked 가 ' + staleDays + '일 넘은 문서 ' + stale.length + '개** — 원본(코드·문서)이 바뀌었을 수 있다. 다시 볼 때 확인 날짜를 고친다',
    ...list(stale, 10, ([f, d]) => '  - ' + f + ' (' + d + ')'),
    '',
    '## 수치 (지난 점검 대비)', '',
    '| 항목 | 지금 |', '|---|---|',
    '| 문서 | ' + cur.docs + delta('docs') + ' |',
    '| 전체 크기 | ' + cur.totalKB + 'KB' + delta('totalKB') + ' |',
    '| INDEX | ' + cur.indexKB + 'KB' + delta('indexKB') + ' |',
    '| 미확인 질문 | ' + cur.questions + delta('questions') + ' |',
    ...(cur.issues != null ? ['| 이슈 | ' + cur.issues + delta('issues') + ' |'] : []),
    '| 한도 근접 문서 | ' + cur.near + delta('near') + ' |',
    '',
    prev ? '지난 점검: ' + prev.at : '첫 점검 — 다음 점검부터 증감이 나온다',
    '',
  ];
}

const report = [
  '# 뇌 점검 리포트 — ' + today, '',
  '> 결과: ' + (ok ? '문제 없음' : '문제 있음 — 층 ' + (layers || '?')),
  '> 처리: ' + (ok ? '필요 없음' : '안 함'), '',
  '## 처리 방법 (AI 가 따른다)', '',
  '- 언제: 사용자가 "점검 리포트 처리해줘" 라고 하거나, 세션 시작 때 위 처리 줄이 "안 함" 이라 알렸고 사용자가 하자고 했을 때',
  '1. 아래 출력의 **문제** 부터 원인을 찾아 고친다. kb 는 kb-harvest 의 「지킬 것」대로 (내가 고친 파일만 커밋), 메모리는 목차·파일을 맞춘다',
  '2. `node "' + brain.split(path.sep).join('/') + '"` 를 다시 돌려 문제가 0 인지 본다',
  '3. **경고**와 **지켜볼 것**은 고치지 말고 표로 보여 주고 고칠지 사용자에게 묻는다 (크기·낡음은 사람이 판단할 일이 많다). 자동 목록 커밋만은 물어본 뒤 그 파일들만 커밋하면 된다',
  '4. 사용자가 일부러 남기기로 한 문제는 고치지 않는다',
  '5. 끝나면 이 파일과 같은 날짜 파일의 처리 줄을 `> 처리: 완료 (YYYY-MM-DD) — {고친 것 한 줄}` 로 바꾼다. 남긴 게 있으면 `— 남김: {무엇}` 을 덧붙인다',
  '',
  ...watch,
  '## 점검 출력', '',
  '```text', out, '```', '',
].join('\n');

fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, today + '.md'), report);
fs.writeFileSync(path.join(outDir, 'latest.md'), report);
if (watchSection.state) fs.writeFileSync(watchSection.state[0], JSON.stringify(watchSection.state[1], null, 2));
console.log((ok ? '문제 없음' : '문제 있음') + ' → ' + path.join(outDir, today + '.md'));
process.exit(ok ? 0 : 1);
