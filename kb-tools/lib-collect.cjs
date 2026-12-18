/**
 * keep-ai-brain 점검 도구 공용 — 설정 읽기 · 문서 찾기 · 묶음 나누기 · 추가일 이어받기 · 표 칸 다듬기 · frontmatter · 파일 쓰기
 * collect-questions.cjs · collect-issues.cjs · check-*.cjs 가 같이 쓴다.
 *
 * 전제: 이 폴더(_tools)는 kb 루트 바로 아래에 있다. kb 루트 = 이 폴더의 부모.
 */
const fs = require('fs');
const path = require('path');

const KB = path.resolve(__dirname, '..');
// 로컬 날짜 YYYY-MM-DD (toISOString 은 UTC 라 한국 오전 9시 전이면 하루 전 날짜가 된다)
const localDate = d => [d.getFullYear(), d.getMonth() + 1, d.getDate()].map(n => String(n).padStart(2, '0')).join('-');
const today = localDate(new Date());

// 설정 — config.json 이 없거나 키가 빠지면 기본값
const DEFAULTS = {
  kbDirs: ['overview', 'patterns', 'ops', 'trouble'],
  requiredFrontmatter: ['title', 'category', 'tags', 'summary', 'created', 'updated'],
  limits: { docKB: 50, indexKB: 40, indexRowChars: 150, nearPct: 80, staleSourceDays: 90 },
  issues: { enabled: false, heading: '결함|이슈', notHeading: '결함\\s*아님|이슈\\s*아님' },
  memory: { dir: '', indexFile: 'MEMORY.md', indexMaxLines: 150, indexRowChars: 150, fileKB: 8, staleProjectDays: 30 },
  tasks: { dir: '', handoffFile: '이어하기.md', historyFile: '이력.md', handoffKB: 20, staleDays: 14, statusFile: '', waitStaleDays: 30 },
};
function loadConfig() {
  let user = {};
  try { user = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8')); }
  catch { /* 없으면 기본값 */ }
  const cfg = { ...DEFAULTS, ...user };
  for (const k of ['limits', 'issues', 'memory', 'tasks']) cfg[k] = { ...DEFAULTS[k], ...(user[k] || {}) };
  return cfg;
}
const CONFIG = loadConfig();

const rel = p => path.relative(KB, p).split(path.sep).join('/');
// 원문 링크는 그 문서 기준 상대 경로라 목록에서는 깨진다 → 글자만 남긴다 (원문은 줄 번호 링크로 연다)
const clean = s => s.replace(/\[([^\]]*)\]\([^)\s]*\)/g, '$1').replace(/\*\*/g, '').replace(/\s+/g, ' ').trim();
const cut = (s, max = 220) => (s.length > max ? s.slice(0, max - 1) + '…' : s);
const cell = (s, max) => cut(clean(s), max).replace(/\|/g, '\\|');

function walk(dir, out = []) {
  for (const n of fs.readdirSync(dir, { withFileTypes: true })) {
    if (n.name === '.git' || n.name === 'node_modules') continue;
    const p = path.join(dir, n.name);
    if (n.isDirectory()) walk(p, out);
    else if (n.name.endsWith('.md')) out.push(p);
  }
  return out;
}

// kb 지식 문서 전부 (자동 생성 목록은 뺀다)
const GENERATED = /^ops\/(open-questions|issues)(\.md|\/)/;
function kbDocs() {
  const out = [];
  for (const d of CONFIG.kbDirs) if (fs.existsSync(path.join(KB, d))) walk(path.join(KB, d), out);
  return out.filter(f => !GENERATED.test(rel(f)));
}

// --- 추가일: 지난번 목록에서 이어받는다 ---
// 목록은 매번 처음부터 다시 만든다. 그래서 "이 항목이 언제 생겼나" 는 어딘가에 남아 있어야 한다.
// 예전엔 줄마다 git blame 으로 커밋 날짜를 얻었는데, 문서 수백 개면 점검 한 번에 2분이 넘었다.
// 지금은 다시 만들기 전에 지난번 목록을 읽어, 같은 문서·같은 내용의 항목이면 그 날짜를 그대로 쓰고
// 처음 보는 항목(새로 생겼거나 내용이 바뀐 것)만 오늘 날짜를 붙인다. 목록 파일이 날짜 저장소다. git 을 부르지 않는다.

// 표 한 줄 → 칸들. 글 안의 \| 는 칸 구분이 아니다 (cell() 이 | 를 \| 로 바꿔 쓴다)
const rowCells = l => l.split(/(?<!\\)\|/).slice(1, -1).map(s => s.trim());

// 지난번 목록 파일들(dir/*.md, skip 제외) → Map(key → [날짜…]). 같은 key 가 여러 줄이면 나온 순서대로 쌓는다
// keyOfRow(doc, cells): 목록 파일의 「## 문서 (n)」 아래 표 줄에서 key 를 만든다. 날짜는 마지막 칸
function prevDates(dir, keyOfRow, skip = []) {
  const map = new Map();
  if (!fs.existsSync(dir)) return map;
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.md') || skip.includes(f)) continue;
    let doc = '';
    for (const l of fs.readFileSync(path.join(dir, f), 'utf8').split(/\r?\n/)) {
      const h = /^## (.+) \(\d+\)$/.exec(l);
      if (h) { doc = h[1]; continue; }
      if (!doc || !l.startsWith('| [')) continue;
      const c = rowCells(l);
      const k = keyOfRow(doc, c);
      if (!map.has(k)) map.set(k, []);
      map.get(k).push(c[c.length - 1]);
    }
  }
  return map;
}

// items 에 date(MM-DD) 를 채운다. 지난번 목록에 없던 항목 수를 돌려준다
// keyOfItem 은 목록에 쓰는 글자 그대로(cell() 을 거친 값)로 key 를 만들어야 prevDates 와 맞는다
function assignDates(items, prev, keyOfItem) {
  let fresh = 0;
  for (const it of items) {
    const q = prev.get(keyOfItem(it));
    if (q && q.length) it.date = q.shift();
    else { it.date = today.slice(5, 10); fresh++; }
  }
  return fresh;
}

// 묶음 = 첫 폴더. 그 아래 하위 폴더가 있으면 "폴더-하위폴더" (예: overview/payment/card.md → overview-payment)
function groupOf(r) {
  const parts = r.split('/');
  return parts.length > 2 ? parts[0] + '-' + parts[1] : parts[0];
}
const titleOf = g => g;

// 옛 기록 문서 — {이름}_history.md·{이름}_history_{주제}.md·{이름}_pre-{사건}.md (INDEX 작성 원칙 10·11).
// 지금 사실이 아니므로 질문 목록에 넣지 않는다. 질문이 지금도 유효하면 본문으로 옮긴다.
const isHistory = r => /_(history|pre-)[^/]*\.md$/.test(r);

// --verbose: 묶음별 개수·파일 크기 — 묶음 파일이 커지는지 볼 때
function printGroups(outDir, groups, order) {
  for (const g of order) {
    const p = path.join(outDir, g + '.md');
    const kb = fs.existsSync(p) ? (fs.statSync(p).size / 1024).toFixed(1) : '?';
    console.log('  ' + g.padEnd(24) + String(groups[g].length).padStart(5) + '개  ' + kb + 'KB');
  }
}

const fm = (title, summary, tags) => [
  '---', 'title: ' + title, 'category: ops', 'tags: [' + tags.join(', ') + ']',
  'summary: ' + summary, 'created: ' + today, 'updated: ' + today, '---', '',
].join('\n');

// items → {묶음: [...]}, 많은 순
function grouped(items) {
  const groups = {};
  for (const it of items) (groups[it.group] ||= []).push(it);
  return { groups, order: Object.keys(groups).sort((a, b) => groups[b].length - groups[a].length) };
}

// 묶음 폴더를 비우고(없어진 묶음 파일 삭제) 다시 쓸 준비. 지운 파일 수를 돌려준다
function prepareOutDir(dir, groups) {
  fs.mkdirSync(dir, { recursive: true });
  let removed = 0;
  for (const f of fs.readdirSync(dir)) if (f.endsWith('.md') && !groups[f.slice(0, -3)]) { fs.unlinkSync(path.join(dir, f)); removed++; }
  return removed;
}

// 내용이 같으면(날짜 줄만 다르면) 쓰지 않는다 — 날마다 git 에 변경이 생기지 않게.
// created 는 처음 만든 날을 지킨다. 썼으면 true
const UPDATED = /^updated: .*$/m;
const CREATED = /^created: .*$/m;
function writeIfChanged(file, text) {
  if (fs.existsSync(file)) {
    const old = fs.readFileSync(file, 'utf8');
    const oldCreated = (CREATED.exec(old) || [])[0];
    if (oldCreated) text = text.replace(CREATED, oldCreated);
    if (old.replace(UPDATED, '') === text.replace(UPDATED, '')) return false;
  }
  fs.writeFileSync(file, text, 'utf8');
  return true;
}

// 첫 줄이 '---' 인 frontmatter 블록 (없으면 '')
function frontmatter(text) {
  const t = text.replace(/\r\n/g, '\n');
  if (!t.startsWith('---\n')) return '';
  const end = t.indexOf('\n---', 3);
  return end > 0 ? t.slice(4, end) : '';
}

const daysSince = ms => Math.floor((Date.now() - ms) / 86400000);

module.exports = {
  KB, CONFIG, today, rel, clean, cut, cell, walk, kbDocs, prevDates, assignDates, groupOf, titleOf, isHistory, printGroups, fm, grouped,
  prepareOutDir, writeIfChanged, frontmatter, daysSince,
};
