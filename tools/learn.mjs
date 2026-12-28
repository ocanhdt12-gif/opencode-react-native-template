#!/usr/bin/env node
/**
 * learn.mjs — chuyển dòng `Patterns` của report review vào `.context/error-memory.md`.
 *
 *   node tools/learn.mjs --report .context/review-reports/layer-1-task-02-round-1-review.md \
 *        [--report <file> ...] [--task layer-1/task-02] [--threshold 2] [--dry-run] [--repo <path>]
 *
 * Vì sao cần: reviewer chỉ đọc (chỉ được ghi `.context/review-reports/`) nên không tự ghi được
 * error-memory. Dispatcher gọi lệnh này sau mỗi report FAIL (hoặc PASS ở round ≥ 2).
 *
 * Reviewer kết thúc report bằng mỗi finding CRITICAL/MAJOR 1 dòng:
 *   class: missing-test | repeat: no | finding: <ngắn> | prevention: <1 câu>
 *
 * Lệnh làm, xác định (không LLM):
 *  1. entry mới vào `## Entries` (Count 1), hoặc tăng Count nếu đã có entry cùng class + cùng prevention;
 *  2. Count ≥ threshold (mặc định 2) → thêm 1 dòng `- [class] prevention (×N)` vào mục
 *     `### Auto rules` trong `## Standing Rules` (tối đa 15 dòng; đầy thì cảnh báo, không ghi đè);
 *  3. idempotent: cùng 1 report chạy lại không đếm lần hai;
 *  4. atomic write (tmp + rename) + lock → chịu được nhiều process; repo root đúng cả trong worktree.
 *
 * Port của `opencode-tools learn` (bản Rust). Logic thuần (parsePatterns/applyFindings) export
 * ra để test: `node --test tools/learn.test.mjs`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { appendRows, findingRows, hasReport } from './metrics.mjs';

export const CLASSES = [
  'missing-test', 'logic', 'api-contract', 'authz-tenant', 'data-migration',
  'lint-format', 'docs-spec', 'scope', 'perf', 'other',
];
export const MAX_RULES = 15;
const AUTO_HEADING = '### Auto rules';
const AUTO_NOTE = '_Do `learn` ghi khi một lỗi lặp lại (`Count ≥ 2`). Giữ ≤ 15 dòng, mỗi rule 1 câu._';
const PLACEHOLDER_RULES = '_Chưa có rule nào._';
const PLACEHOLDER_ENTRIES = '_Errors encountered';
const SKELETON = '# Error Memory\n\n## Standing Rules\n\n## Entries\n';

// ── parse ───────────────────────────────────────────────────────────────────

/** Chữ thường, chỉ chữ/số, cách nhau 1 dấu cách (khoá gộp trùng). */
export function norm(s) {
  return String(s).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

/** `layer-3-task-02-round-2-review.md` → `layer-3/task-02`. */
export function taskFromReportName(name) {
  const base = String(name).split(/[\\/]/).pop();
  let stem = base.endsWith('.md') ? base.slice(0, -3) : base;
  stem = stem.split('-round-')[0];
  const m = /^layer-(.+?)-task-(.+)$/.exec(stem);
  return m && m[1] && m[2] ? `layer-${m[1]}/task-${m[2]}` : stem;
}

const stripMarks = (s) => s.replace(/^[-*+>`\s]+/, '');

function cleanLine(raw) {
  let s = stripMarks(raw);
  const m = /^\d+[.)]/.exec(s);
  if (m) s = stripMarks(s.slice(m[0].length));
  return s.replace(/[`*\s]+$/, '');
}

const FIELD_KEYS = new Set(['class', 'repeat', 'finding', 'error', 'prevention']);

function splitFields(line) {
  const fields = [];
  for (const seg0 of line.split('|')) {
    const seg = seg0.trim();
    const i = seg.indexOf(':');
    if (i > 0) {
      const key = seg.slice(0, i).trim().toLowerCase();
      if (FIELD_KEYS.has(key)) { fields.push([key, seg.slice(i + 1).trim()]); continue; }
    }
    if (fields.length) fields[fields.length - 1][1] += ` | ${seg}`;
  }
  return fields;
}

/** Lấy các dòng Patterns từ report (không phụ thuộc kiểu heading). → { findings, warnings } */
export function parsePatterns(report) {
  const findings = [];
  const warnings = [];
  const seen = new Set();
  for (const raw of String(report).split(/\r?\n/)) {
    const line = cleanLine(raw);
    if (!line.toLowerCase().startsWith('class:')) continue;
    const fields = splitFields(line);
    const get = (k) => fields.find(([key]) => key === k)?.[1]?.trim();
    let cls = (get('class') || '').toLowerCase();
    if (!cls || cls.startsWith('<')) continue; // dòng mẫu, không phải finding thật
    const prevention = get('prevention') || '';
    if (!prevention || prevention.startsWith('<')) {
      warnings.push(`bỏ qua dòng thiếu prevention: ${line}`);
      continue;
    }
    if (!CLASSES.includes(cls)) {
      warnings.push(`class '${cls}' không hợp lệ → other`);
      cls = 'other';
    }
    const rep = (get('repeat') || '').toLowerCase();
    const repeat = ['yes', 'true', 'có', 'co'].includes(rep) ? true
      : ['no', 'false', 'không', 'khong'].includes(rep) ? false : null;
    const finding = get('finding') || get('error') || '';
    const key = `${cls}|${norm(prevention)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    findings.push({ class: cls, repeat, finding, prevention });
  }
  return { findings, warnings };
}

// ── chỉnh markdown ──────────────────────────────────────────────────────────

const headingIdx = (lines, prefix) => lines.findIndex((l) => l.trimStart().startsWith(prefix));
const sectionEnd = (lines, start) => {
  for (let i = start + 1; i < lines.length; i++) if (lines[i].startsWith('## ')) return i;
  return lines.length;
};
const blockEnd = (lines, start) => {
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i].startsWith('### ') || lines[i].startsWith('## ')) return i;
  }
  return lines.length;
};
const lastContent = (lines, start, end) => {
  for (let i = end - 1; i > start; i--) if (lines[i].trim()) return i;
  return start;
};
const fieldValue = (line, field) => {
  const p = `- **${field}:**`;
  const t = line.trimStart();
  return t.startsWith(p) ? t.slice(p.length).trim() : null;
};
function getField(lines, start, field) {
  const end = blockEnd(lines, start);
  for (let i = start; i < end; i++) {
    const v = fieldValue(lines[i], field);
    if (v !== null) return v;
  }
  return undefined;
}
function setField(lines, start, field, value) {
  const end = blockEnd(lines, start);
  const text = `- **${field}:** ${value}`;
  for (let i = start; i < end; i++) {
    if (fieldValue(lines[i], field) !== null) { lines[i] = text; return; }
  }
  lines.splice(lastContent(lines, start, end) + 1, 0, text);
}
function entryStarts(lines) {
  const h = headingIdx(lines, '## Entries');
  if (h < 0) return [];
  const out = [];
  for (let i = h + 1; i < lines.length; i++) if (lines[i].trimStart().startsWith('### Error')) out.push(i);
  return out;
}
function nextEntryNumber(lines) {
  let max = 0;
  for (const i of entryStarts(lines)) {
    const n = parseInt(/^\d+/.exec(lines[i].trimStart().slice('### Error'.length).trim())?.[0] ?? '', 10);
    if (Number.isFinite(n) && n > max) max = n;
  }
  return max + 1;
}
function ensureSections(lines) {
  if (headingIdx(lines, '## Entries') < 0) {
    if (lines.length && lines[lines.length - 1].trim()) lines.push('');
    lines.push('## Entries', '');
  }
  if (headingIdx(lines, '## Standing Rules') < 0) {
    lines.splice(headingIdx(lines, '## Entries'), 0, '## Standing Rules', '');
  }
}
const pushUnique = (csv, item) => {
  const parts = csv.split(',').map((x) => x.trim()).filter(Boolean);
  return parts.includes(item) ? csv : [...parts, item].join(', ');
};

function promote(lines, cls, prevention, count, out) {
  const h = headingIdx(lines, '## Standing Rules');
  if (h < 0) return;
  let end = sectionEnd(lines, h);
  const prefix = `- [${cls}] ${prevention} (×`;
  for (let i = h; i < end; i++) {
    if (lines[i].startsWith(prefix)) { lines[i] = `${prefix}${count})`; return; }
  }
  const rules = () => lines.slice(h, sectionEnd(lines, h)).filter((l) => l.startsWith('- [')).length;
  if (rules() >= MAX_RULES) {
    out.warnings.push(`Standing Rules đã đủ ${MAX_RULES} dòng, chưa thêm [${cls}] ${prevention}; hãy gộp tay`);
    return;
  }
  // chỗ chèn: sau dòng rule tự động cuối; chưa có thì tạo mục "### Auto rules"
  let at = -1;
  for (let i = end - 1; i >= h; i--) if (lines[i].startsWith('- [')) { at = i + 1; break; }
  if (at < 0) {
    const ph = lines.findIndex((l, i) => i > h && i < end && l.startsWith(PLACEHOLDER_RULES));
    if (ph >= 0) {
      lines[ph] = AUTO_NOTE; // khung Rust: thay dòng "chưa có rule"
      if (lines[ph + 1] !== undefined && lines[ph + 1].trim()) lines.splice(ph + 1, 0, '');
      at = ph + 2;
    } else {
      const ins = lastContent(lines, h, end) + 1;
      lines.splice(ins, 0, '', AUTO_HEADING, '', AUTO_NOTE, '');
      at = ins + 5;
    }
  }
  lines.splice(at, 0, `${prefix}${count})`);
  const nx = lines[at + 1];
  if (nx !== undefined && nx.trim() && !nx.startsWith('- [')) lines.splice(at + 1, 0, '');
  out.promoted.push(`[${cls}] ${prevention}`);
}

/** Áp findings của 1 report vào nội dung error-memory. → { text, outcome } */
export function applyFindings(memory, findings, ctx) {
  const lines = String(memory).split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  const out = { added: [], bumped: [], promoted: [], skipped: [], warnings: [] };
  ensureSections(lines);

  for (const f of findings) {
    const label = `[${f.class}] ${f.prevention}`;
    const key = `${norm(f.class)}|${norm(f.prevention)}`;
    const existing = entryStarts(lines).find((s) => (
      `${norm(getField(lines, s, 'Class') || '')}|${norm(getField(lines, s, 'Prevention') || '')}` === key
    ));
    let count;
    if (existing !== undefined) {
      const reports = getField(lines, existing, 'Reports') || '';
      if (reports.split(',').some((r) => r.trim() === ctx.report)) {
        out.skipped.push(`${label} (report đã được tính)`);
        continue;
      }
      count = (parseInt((getField(lines, existing, 'Count') || '1').split(/\s+/)[0], 10) || 1) + 1;
      setField(lines, existing, 'Count', String(count));
      setField(lines, existing, 'Task', pushUnique(getField(lines, existing, 'Task') || '', ctx.task));
      setField(lines, existing, 'Reports', pushUnique(reports, ctx.report));
      out.bumped.push(label);
    } else {
      const h = headingIdx(lines, '## Entries');
      const end = sectionEnd(lines, h);
      for (let i = h; i < end; i++) {
        if (lines[i].startsWith(PLACEHOLDER_ENTRIES)) { lines.splice(i, 1); break; }
      }
      const n = nextEntryNumber(lines);
      count = f.repeat === true ? 2 : 1;
      if (lines.length && lines[lines.length - 1].trim()) lines.push('');
      lines.push(
        `### Error ${n}`,
        `- **Date:** ${ctx.date}`,
        `- **Task:** ${ctx.task}`,
        `- **Class:** ${f.class}`,
        `- **Count:** ${count}`,
        `- **Error:** ${f.finding || '(reviewer không mô tả)'}`,
        `- **Prevention:** ${f.prevention}`,
        `- **Reports:** ${ctx.report}`,
      );
      out.added.push(label);
    }
    if (count >= ctx.threshold) promote(lines, f.class, f.prevention, count, out);
  }
  return { text: `${lines.join('\n')}\n`, outcome: out };
}

// ── CLI ─────────────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const out = { report: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { if (out.report.length) out.report.push(a); continue; }
    const eq = a.indexOf('=');
    const name = eq > 2 ? a.slice(2, eq) : a.slice(2);
    let val = eq > 2 ? a.slice(eq + 1) : undefined;
    if (name === 'dry-run') { out.dryRun = true; continue; }
    if (val === undefined) { val = argv[i + 1]; i++; }
    if (name === 'report') out.report.push(val);
    else out[name] = val;
  }
  return out;
}

const fail = (msg, code = 1) => { process.stderr.write(`⚠ learn: ${msg}\n`); process.exit(code); };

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

function findRepo(explicit) {
  if (explicit) {
    const p = path.resolve(explicit);
    return rootFromGit(p) || p;
  }
  const fromCwd = rootFromGit(process.cwd());
  if (fromCwd) return fromCwd;
  let dir = process.cwd();
  for (;;) {
    if (fs.existsSync(path.join(dir, '.git'))) return dir;
    const up = path.dirname(dir);
    if (up === dir) return process.cwd();
    dir = up;
  }
}

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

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

function atomicWrite(file, body) {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, body, 'utf8');
  for (let i = 0; i < 10; i++) {
    try { fs.renameSync(tmp, file); return; } catch (e) {
      if (i === 9) { try { fs.unlinkSync(tmp); } catch { /* ignore */ } throw e; }
      sleep(30);
    }
  }
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.report.length) fail('cần --report <file review> (có thể lặp lại)');
  const threshold = args.threshold === undefined ? 2 : Number(args.threshold);
  if (!Number.isInteger(threshold) || threshold < 1) fail('--threshold phải là số nguyên ≥ 1');

  const repo = findRepo(args.repo);
  const file = path.join(repo, '.context', 'error-memory.md');
  const date = new Date().toISOString().slice(0, 10);
  const reports = args.report.map((p) => {
    try { return { name: path.basename(p), text: fs.readFileSync(p, 'utf8') }; } catch (e) {
      return fail(`không đọc được ${p}: ${e.code === 'ENOENT' ? 'No such file or directory' : e.message}`);
    }
  });

  let result;
  try {
    result = withLock(file, () => {
      let memory;
      try { memory = fs.readFileSync(file, 'utf8'); } catch (e) {
        if (e.code !== 'ENOENT') throw e;
        memory = SKELETON;
      }
      const original = memory;
      const summary = [];
      for (const { name, text } of reports) {
        const { findings, warnings } = parsePatterns(text);
        const task = args.task || taskFromReportName(name);
        const applied = applyFindings(memory, findings, { report: name, task, date, threshold });
        memory = applied.text;
        const o = applied.outcome;
        o.warnings.push(...warnings);
        if (!findings.length) o.warnings.push('report không có dòng Patterns');
        summary.push({ report: name, task, findings: findings.length, ...o });
      }
      const changed = memory !== original;
      if (changed && !args.dryRun) atomicWrite(file, memory);
      if (!args.dryRun) {
        // số liệu: 1 dòng cho mỗi finding, 1 lần cho mỗi report (best-effort)
        for (const { name, text } of reports) {
          try {
            if (!hasReport(repo, name)) {
              const task = args.task || taskFromReportName(name);
              appendRows(repo, findingRows(name, task, new Date().toISOString(), parsePatterns(text).findings));
            }
          } catch { /* không chặn learn */ }
        }
      }
      return { summary, changed };
    });
  } catch (e) {
    return fail(`lỗi ghi: ${e.message}`);
  }
  console.log(JSON.stringify({
    ok: true, action: 'learn', dryRun: !!args.dryRun, changed: result.changed,
    reports: result.summary, file, repo,
  }, null, 2));
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  try { process.exit(main()); } catch (e) { fail(`lỗi: ${e.message}`); }
}
