#!/usr/bin/env node
/**
 * metrics.mjs — số liệu chạy: mỗi sự kiện 1 dòng JSON trong `.context/metrics/runs.jsonl`.
 *
 *   node tools/metrics.mjs time --task layer-1/task-02 --name "typecheck" -- npm run typecheck
 *   node tools/metrics.mjs note --task layer-1/task-02 --role reviewer --round 2 --level STRICT \
 *        --strict-reason "auth" --diff-files 4 --diff-lines 120 [--wait-sec 600] [--retry] \
 *        [--status interrupted|timeout] [--tokens-in N --tokens-out N]
 *   node tools/metrics.mjs report [--gap-min 10] [--json]
 *
 * Vì sao: sau 55 task của một dự án thật không ai trả lời được "giờ đi đâu" (builder hay
 * reviewer, biên dịch hay agent, loại lỗi nào lặp lại, khoảng trống không agent nào chạy).
 *
 * Kiểu dòng (`kind`):
 *   run     — 1 lượt agent kết thúc: agent, role, phase, task, start, end, secs, status
 *             (tự ghi bởi `agent-live.mjs leave|clear`, kể cả khi hook Claude Code gọi)
 *   finding — 1 finding của reviewer: report, task, round, class, repeat, finding, prevention
 *             (tự ghi bởi `learn.mjs`, 1 lần cho mỗi report)
 *   cmd     — 1 lệnh có đo giờ: task, name, start, secs, exit   (`metrics.mjs time`)
 *   note    — dữ kiện dispatcher biết: level, strictReason, diffFiles, diffLines, waitSec, ...
 *
 * Ghi là best-effort: lỗi ở đây KHÔNG BAO GIỜ được chặn vòng lặp build.
 * Port của `opencode-tools metrics` (bản Rust). Logic thuần export ra để test:
 * `node --test tools/metrics.test.mjs`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// ── thuần: thời gian, dòng, tổng hợp ────────────────────────────────────────

/** `YYYY-MM-DDTHH:MM:SS[.mmm]Z` → mili-giây Unix; null nếu sai định dạng. */
export function parseIsoMs(str) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?Z$/.exec(String(str).trim());
  if (!m) return null;
  const [y, mo, d, h, mi, s] = m.slice(1, 7).map(Number);
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 60) return null;
  const milli = Number(`${m[7] || '0'}00`.slice(0, 3));
  return Date.UTC(y, mo - 1, d, h, mi, s) + milli;
}

/** Số giây nguyên giữa 2 mốc ISO (không âm); null nếu mốc sai. */
export function secsBetween(start, end) {
  const a = parseIsoMs(start);
  const b = parseIsoMs(end);
  return a === null || b === null ? null : Math.max(0, Math.floor((b - a) / 1000));
}

export const isChatAgent = (agent) => String(agent).startsWith('chat-');

/** Dòng `run` cho agent vừa rời `agents-live.json`; null cho dòng chat/thiếu mốc bắt đầu. */
export function runRow(entry, end, status) {
  if (!entry || typeof entry.agent !== 'string' || isChatAgent(entry.agent)) return null;
  const secs = secsBetween(entry.since, end);
  if (secs === null) return null;
  return {
    kind: 'run',
    agent: entry.agent,
    role: entry.role || '',
    phase: entry.phase || '',
    task: entry.task ?? null,
    start: entry.since,
    end,
    secs,
    status,
  };
}

export const cmdRow = (task, name, start, secs, exit) => ({
  kind: 'cmd', task: task ?? null, name, start, secs: Math.round(secs * 10) / 10, exit,
});

/** `…-round-N-…` trong tên report → N. */
export function roundOfReport(name) {
  const m = /-round-(\d+)/.exec(String(name));
  return m ? Number(m[1]) : null;
}

export function findingRows(report, task, ts, findings) {
  return findings.map((f) => ({
    kind: 'finding',
    ts,
    report,
    task,
    round: roundOfReport(report),
    class: f.class,
    repeat: f.repeat,
    finding: f.finding,
    prevention: f.prevention,
  }));
}

/** Đọc JSONL; bỏ dòng hỏng (dòng ghi dở không được làm hỏng báo cáo). */
export function parseRows(text) {
  const out = [];
  for (const line of String(text).split('\n')) {
    try {
      const v = JSON.parse(line.trim());
      if (v && typeof v === 'object' && !Array.isArray(v)) out.push(v);
    } catch { /* bỏ qua */ }
  }
  return out;
}

const num = (v, k) => (typeof v[k] === 'number' ? v[k] : 0);
const r1 = (x) => Math.round(x * 10) / 10;
const isoFromMs = (ms) => new Date(ms).toISOString();

/** Tổng hợp thành các con số cần để trả lời câu hỏi tối ưu. `gapMin`: ngưỡng phút coi là trống. */
export function summarize(rows, gapMin = 10) {
  const byRole = {};
  const byTask = {};
  const statuses = {};
  const intervals = [];
  const runs = rows.filter((r) => r.kind === 'run');
  for (const r of runs) {
    const role = r.role || '';
    byRole[role] ||= { runs: 0, secs: 0 };
    byRole[role].runs += 1;
    byRole[role].secs += num(r, 'secs');
    statuses[r.status || ''] = (statuses[r.status || ''] || 0) + 1;
    if (typeof r.task === 'string') {
      byTask[r.task] ||= {};
      byTask[r.task][role] = (byTask[r.task][role] || 0) + 1;
    }
    const a = parseIsoMs(r.start);
    const b = parseIsoMs(r.end);
    if (a !== null && b !== null) intervals.push([a, Math.max(a, b)]);
  }
  // khoảng trống = lỗ hổng trong hợp các khoảng chạy
  intervals.sort((x, y) => x[0] - y[0]);
  const idleGaps = [];
  let idleSecs = 0;
  let busyUntil = null;
  for (const [a, b] of intervals) {
    if (busyUntil !== null && a > busyUntil) {
      const g = Math.floor((a - busyUntil) / 1000);
      if (g >= gapMin * 60) {
        idleSecs += g;
        idleGaps.push({ from: isoFromMs(busyUntil), to: isoFromMs(a), mins: Math.floor(g / 60) });
      }
    }
    busyUntil = busyUntil === null ? b : Math.max(busyUntil, b);
  }
  const spanSecs = intervals.length ? Math.floor((busyUntil - intervals[0][0]) / 1000) : 0;

  const reviewRoundsHistogram = {};
  for (const roles of Object.values(byTask)) {
    if (roles.reviewer) reviewRoundsHistogram[roles.reviewer] = (reviewRoundsHistogram[roles.reviewer] || 0) + 1;
  }

  const commands = {};
  for (const r of rows.filter((x) => x.kind === 'cmd')) {
    const c = (commands[r.name || ''] ||= { count: 0, totalSecs: 0, maxSecs: 0, failed: 0 });
    c.count += 1;
    c.totalSecs += num(r, 'secs');
    c.maxSecs = Math.max(c.maxSecs, num(r, 'secs'));
    if (num(r, 'exit') !== 0) c.failed += 1;
  }
  for (const c of Object.values(commands)) {
    c.avgSecs = r1(c.totalSecs / c.count);
    c.totalSecs = r1(c.totalSecs);
  }

  const findingsByClass = {};
  for (const r of rows.filter((x) => x.kind === 'finding')) {
    const c = (findingsByClass[r.class || ''] ||= { count: 0, repeat: 0 });
    c.count += 1;
    if (r.repeat === true) c.repeat += 1;
  }

  const reviewLevels = {};
  let waitSecs = 0;
  for (const r of rows.filter((x) => x.kind === 'note')) {
    if (typeof r.level === 'string') reviewLevels[r.level] = (reviewLevels[r.level] || 0) + 1;
    waitSecs += num(r, 'waitSec');
  }

  const longestRuns = [...runs]
    .sort((a, b) => num(b, 'secs') - num(a, 'secs'))
    .slice(0, 5)
    .map((r) => ({ agent: r.agent, task: r.task ?? null, secs: num(r, 'secs'), status: r.status }));

  return {
    runs: runs.length,
    byRole,
    statuses,
    tasks: Object.keys(byTask).length,
    reviewRoundsHistogram,
    spanSecs,
    idleSecs,
    idleGaps,
    longestRuns,
    commands,
    findingsByClass,
    reviewLevels,
    waitSecs,
  };
}

const hours = (secs) => `${(secs / 3600).toFixed(1)} giờ`;

/** Markdown dễ đọc từ kết quả `summarize`. */
export function renderReport(sum) {
  let o = '# Số liệu chạy\n\n';
  if (sum.runs === 0 && !Object.keys(sum.commands).length) {
    return `${o}Chưa có dòng nào trong \`.context/metrics/runs.jsonl\`.\n`;
  }
  const pct = sum.spanSecs > 0 ? (sum.idleSecs / sum.spanSecs) * 100 : 0;
  o += `- Số lượt agent: **${sum.runs}** trên **${sum.tasks}** task\n`;
  o += `- Khoảng thời gian: ${hours(sum.spanSecs)} (không agent nào chạy ≥ ngưỡng: ${hours(sum.idleSecs)}, ${pct.toFixed(0)}%)\n\n`;
  o += '## Theo vai trò\n| Vai trò | Lượt | Giờ |\n|---|---|---|\n';
  for (const [k, v] of Object.entries(sum.byRole)) o += `| ${k} | ${v.runs} | ${hours(v.secs)} |\n`;
  if (Object.keys(sum.reviewRoundsHistogram).length) {
    o += '\n## Số vòng review mỗi task\n| Vòng | Số task |\n|---|---|\n';
    for (const [k, v] of Object.entries(sum.reviewRoundsHistogram)) o += `| ${k} | ${v} |\n`;
  }
  if (Object.keys(sum.commands).length) {
    o += '\n## Thời gian từng lệnh\n| Lệnh | Lần | Tổng (s) | TB (s) | Lâu nhất (s) | Lỗi |\n|---|---|---|---|---|---|\n';
    for (const [k, v] of Object.entries(sum.commands)) {
      o += `| ${k} | ${v.count} | ${v.totalSecs} | ${v.avgSecs} | ${v.maxSecs} | ${v.failed} |\n`;
    }
  }
  if (Object.keys(sum.findingsByClass).length) {
    o += '\n## Finding theo loại\n| Loại | Số | Lặp lại |\n|---|---|---|\n';
    for (const [k, v] of Object.entries(sum.findingsByClass)) o += `| ${k} | ${v.count} | ${v.repeat} |\n`;
  }
  if (Object.keys(sum.reviewLevels).length) {
    o += `\n## Mức soát\n${Object.entries(sum.reviewLevels).map(([k, v]) => `${k}: ${v}`).join(' · ')}\n`;
  }
  if (sum.idleGaps.length) {
    o += '\n## Khoảng trống không agent nào chạy\n| Từ | Đến | Phút |\n|---|---|---|\n';
    for (const g of sum.idleGaps.slice(0, 15)) o += `| ${g.from} | ${g.to} | ${g.mins} |\n`;
  }
  return o;
}

// ── I/O ─────────────────────────────────────────────────────────────────────

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export const runsFile = (repo) => path.join(repo, '.context', 'metrics', 'runs.jsonl');

function withLock(file, fn) {
  const lock = `${file}.lock`;
  let held = false;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (let i = 0; i < 80; i++) {
    try { fs.mkdirSync(lock); held = true; break; } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > 3000) { fs.rmdirSync(lock); continue; }
      } catch { /* lock vừa biến mất */ }
      sleep(20);
    }
  }
  try { return fn(); } finally { if (held) { try { fs.rmdirSync(lock); } catch { /* ignore */ } } }
}

/** Nối các dòng vào runs.jsonl dưới lock. Lỗi → ném; người gọi bọc try/catch. */
export function appendRows(repo, rows) {
  if (!rows.length) return;
  const file = runsFile(repo);
  withLock(file, () => {
    fs.appendFileSync(file, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');
  });
}

/** Đã có dòng finding cho report này chưa? (giữ `learn` idempotent) */
export function hasReport(repo, report) {
  try {
    return parseRows(fs.readFileSync(runsFile(repo), 'utf8'))
      .some((r) => r.kind === 'finding' && r.report === report);
  } catch { return false; }
}

/** Ghi các agent biến mất giữa `before` và `after` thành lượt chạy đã xong. Im lặng, không bao giờ ném. */
export function recordLeaves(repo, before, after, status = 'done') {
  try {
    const still = new Set(after.map((a) => a.agent));
    const now = new Date().toISOString();
    const rows = before.filter((a) => !still.has(a.agent)).map((a) => runRow(a, now, status)).filter(Boolean);
    appendRows(repo, rows);
  } catch { /* best-effort */ }
}

// ── CLI ─────────────────────────────────────────────────────────────────────

function rootFromGit(dir) {
  const run = (args) => {
    try {
      return execFileSync('git', ['-C', dir, ...args], {
        encoding: 'utf8', timeout: 4000, stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
    } catch { return ''; }
  };
  const common = run(['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (common) return path.dirname(common);
  return run(['rev-parse', '--show-toplevel']) || null;
}

export function findRepo(explicit) {
  if (explicit) {
    const p = path.resolve(explicit);
    return rootFromGit(p) || p;
  }
  return rootFromGit(process.cwd()) || process.cwd();
}

const fail = (msg, code = 1) => { process.stderr.write(`⚠ metrics: ${msg}\n`); process.exit(code); };

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { out.rest = argv.slice(i + 1); break; }
    if (!a.startsWith('--')) { out._.push(a); continue; }
    const eq = a.indexOf('=');
    if (eq > 2) { out[a.slice(2, eq)] = a.slice(eq + 1); continue; }
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) out[a.slice(2)] = true;
    else { out[a.slice(2)] = v; i++; }
  }
  return out;
}

const intOpt = (v, name) => {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) fail(`--${name} phải là số nguyên ≥ 0`);
  return n;
};

function main() {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0];
  const repo = findRepo(typeof args.repo === 'string' ? args.repo : undefined);

  if (cmd === 'time') {
    const command = args.rest || [];
    if (!command.length) fail('time cần lệnh sau `--`, vd: time --name typecheck -- npm run typecheck');
    const label = typeof args.name === 'string' ? args.name : command.slice(0, 2).join(' ');
    const start = new Date().toISOString();
    const t0 = process.hrtime.bigint();
    const res = spawnSync(command[0], command.slice(1), { stdio: 'inherit', shell: false });
    const secs = Number(process.hrtime.bigint() - t0) / 1e9;
    let code = res.status ?? 1;
    if (res.error) { process.stderr.write(`⚠ metrics time: không chạy được \`${command[0]}\`: ${res.error.message}\n`); code = 127; }
    try { appendRows(repo, [cmdRow(typeof args.task === 'string' ? args.task : null, label, start, secs, code)]); } catch { /* best-effort */ }
    process.stderr.write(`⏱ ${label}: ${secs.toFixed(1)}s (exit ${code})\n`);
    return code;
  }

  if (cmd === 'note') {
    if (args.level !== undefined && !['FAST', 'NORMAL', 'STRICT'].includes(args.level)) {
      fail(`--level chỉ nhận FAST|NORMAL|STRICT, nhận được ${args.level}`);
    }
    const row = { kind: 'note', ts: new Date().toISOString() };
    const put = (k, v) => { if (v !== undefined && v !== true) row[k] = v; };
    put('task', args.task);
    put('role', args.role);
    put('round', intOpt(args.round, 'round'));
    put('level', args.level);
    put('strictReason', args['strict-reason']);
    put('diffFiles', intOpt(args['diff-files'], 'diff-files'));
    put('diffLines', intOpt(args['diff-lines'], 'diff-lines'));
    put('waitSec', intOpt(args['wait-sec'], 'wait-sec'));
    put('tokensIn', intOpt(args['tokens-in'], 'tokens-in'));
    put('tokensOut', intOpt(args['tokens-out'], 'tokens-out'));
    put('status', args.status);
    if (args.retry) row.retry = true;
    try { appendRows(repo, [row]); } catch (e) { fail(`lỗi ghi: ${e.message}`); }
    console.log(JSON.stringify({ ok: true, file: runsFile(repo) }));
    return 0;
  }

  if (cmd === 'report') {
    let text = '';
    try { text = fs.readFileSync(runsFile(repo), 'utf8'); } catch { /* chưa có file */ }
    const gap = args['gap-min'] === undefined ? 10 : Number(args['gap-min']);
    const sum = summarize(parseRows(text), Number.isFinite(gap) ? gap : 10);
    process.stdout.write(args.json ? `${JSON.stringify(sum, null, 2)}\n` : renderReport(sum));
    return 0;
  }

  return fail('dùng: metrics.mjs time|note|report (xem đầu file)');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  try { process.exit(main()); } catch (e) { fail(`lỗi: ${e.message}`); }
}
