// Test cho tools/learn.mjs — chạy: node --test tools/learn.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { applyFindings, parsePatterns, taskFromReportName, MAX_RULES } from './learn.mjs';

const LEARN = path.join(path.dirname(fileURLToPath(import.meta.url)), 'learn.mjs');

/** Khung thật của template web/RN: Standing Rules kiểu "### Rule 001" + Entries có dòng mẫu. */
const WEB_SKELETON = `# Error Memory

## Format

\`\`\`markdown
### Error {N}
- **Class:** {missing-test | logic}
\`\`\`

## Standing Rules (Pre-loaded)

These rules were learned from real bugs.

### Rule 001 — Assert on shared contract
- **Pattern:** x
- **Prevention:** y
  \`\`\`js
  expect(res.body.data.token).toBeDefined();
  \`\`\`

## Entries

_Errors encountered during this project will be logged below._
`;

/** Khung của template Rust. */
const RUST_SKELETON = `# Error Memory

## Standing Rules

_Chưa có rule nào._ Rule được thêm khi một lỗi lặp lại.

> Ghi chú cũ.

## Entries

_Errors encountered during this project will be logged below._
`;

const ctx = (report, task = 't', threshold = 2) => ({ report, task, date: '2026-12-28', threshold });
const find = (r) => parsePatterns(r).findings;
const entries = (t) => (t.split('## Entries')[1] || '').split('\n### Error ').length - 1;

const REPORT_A = `# Review
## Findings
- [MAJOR] thiếu test
## Patterns
- class: missing-test | repeat: no | finding: thiếu test cho nhánh lỗi | prevention: Mỗi nhánh lỗi có 1 test.
- class: authz-tenant | repeat: no | finding: quên lọc tenant | prevention: Mọi truy vấn lọc theo tenant.
## Verdict
❌ FAIL
`;

test('parse: mọi kiểu heading/bullet, bỏ dòng mẫu', () => {
  const r = '**Patterns**\n1. `class: logic | repeat: yes | finding: a | prevention: b`\n* class: <missing-test | logic> | repeat: no | prevention: <x>\n- Class: perf | prevention: đo trước khi tối ưu\nvăn bản thường\n';
  const { findings, warnings } = parsePatterns(r);
  assert.equal(findings.length, 2, JSON.stringify(findings));
  assert.equal(findings[0].class, 'logic');
  assert.equal(findings[0].repeat, true);
  assert.equal(findings[0].finding, 'a');
  assert.equal(findings[1].class, 'perf');
  assert.equal(findings[1].repeat, null);
  assert.equal(warnings.length, 0);
});

test('parse: class lạ → other, thiếu prevention → bỏ + cảnh báo', () => {
  const { findings, warnings } = parsePatterns('class: banana | repeat: no | prevention: p\nclass: logic | repeat: no | finding: f\n');
  assert.equal(findings.length, 1);
  assert.equal(findings[0].class, 'other');
  assert.equal(warnings.length, 2);
});

test('parse: giữ dấu | trong nội dung, dedupe trong 1 report', () => {
  const { findings } = parsePatterns('class: logic | finding: a | b | prevention: kiểm x | y\nclass: logic | prevention: kiểm x | y!\n');
  assert.equal(findings.length, 1);
  assert.equal(findings[0].finding, 'a | b');
  assert.equal(findings[0].prevention, 'kiểm x | y');
});

test('taskFromReportName', () => {
  assert.equal(taskFromReportName('layer-3-task-02-round-2-review.md'), 'layer-3/task-02');
  assert.equal(taskFromReportName('.context/review-reports/layer-10-task-04-round-5-review.md'), 'layer-10/task-04');
  assert.equal(taskFromReportName('feature-x-phase-1-task-01-round-1-review.md'), 'feature-x-phase-1-task-01');
});

for (const [name, skeleton] of [['web', WEB_SKELETON], ['rust', RUST_SKELETON]]) {
  test(`[${name}] report đầu: thêm entry, bỏ dòng mẫu, chưa nâng rule`, () => {
    const rep = 'layer-1-task-01-round-1-review.md';
    const { text, outcome } = applyFindings(skeleton, find(REPORT_A), ctx(rep, 'layer-1/task-01'));
    assert.equal(outcome.added.length, 2);
    assert.equal(outcome.promoted.length, 0);
    assert.match(text, /### Error 1/);
    assert.match(text, /### Error 2/);
    assert.match(text, /- \*\*Count:\*\* 1/);
    assert.ok(text.includes(`- **Reports:** ${rep}`));
    assert.ok(!text.includes('_Errors encountered'));
    if (name === 'web') assert.ok(text.includes('### Error {N}'), 'khối Format phải còn nguyên');
  });

  test(`[${name}] report thứ 2: tăng Count + nâng Standing Rule đúng chỗ`, () => {
    const a = applyFindings(skeleton, find(REPORT_A), ctx('layer-1-task-01-round-1-review.md', 'layer-1/task-01'));
    const b = applyFindings(a.text, find(REPORT_A), ctx('layer-2-task-03-round-2-review.md', 'layer-2/task-03'));
    const t = b.text;
    assert.equal(b.outcome.bumped.length, 2);
    assert.equal(b.outcome.promoted.length, 2);
    assert.match(t, /- \*\*Count:\*\* 2/);
    assert.match(t, /- \*\*Task:\*\* layer-1\/task-01, layer-2\/task-03/);
    assert.ok(t.includes('- [missing-test] Mỗi nhánh lỗi có 1 test. (×2)'));
    assert.ok(t.includes('- [authz-tenant] Mọi truy vấn lọc theo tenant. (×2)'));
    const rule = t.indexOf('- [missing-test]');
    assert.ok(t.indexOf('## Standing Rules') < rule && rule < t.indexOf('## Entries'), 'rule nằm trong Standing Rules');
    assert.equal(entries(t), 2);
    if (name === 'web') {
      assert.ok(t.includes('### Rule 001'), 'rule mẫu cũ còn nguyên');
      assert.ok(t.indexOf('### Auto rules') > t.indexOf('### Rule 001'));
      assert.ok(t.indexOf('expect(res.body.data.token)') < t.indexOf('### Auto rules'), 'không chèn vào giữa khối code');
    }
  });

  test(`[${name}] cùng report chạy lại: không đổi gì`, () => {
    const c = ctx('layer-1-task-01-round-1-review.md', 'layer-1/task-01');
    const a = applyFindings(skeleton, find(REPORT_A), c);
    const b = applyFindings(a.text, find(REPORT_A), c);
    assert.equal(b.text, a.text);
    assert.equal(b.outcome.skipped.length, 2);
    assert.equal(b.outcome.added.length + b.outcome.bumped.length, 0);
  });
}

test('lần 3: cập nhật (×3) tại chỗ, không nhân đôi rule', () => {
  let t = WEB_SKELETON;
  for (let i = 0; i < 3; i++) {
    t = applyFindings(t, find(REPORT_A), ctx(`r${i}-round-1-review.md`, `layer-1/task-0${i}`)).text;
  }
  assert.ok(t.includes('(×3)'));
  assert.equal(t.split('- [missing-test]').length - 1, 1);
});

test('repeat: yes ở finding mới → Count 2 + lên rule luôn', () => {
  const r = 'class: scope | repeat: yes | finding: sửa file ngoài task | prevention: Chỉ sửa file trong task.\n';
  const { text, outcome } = applyFindings(RUST_SKELETON, find(r), ctx('a-round-1-review.md'));
  assert.equal(outcome.promoted.length, 1);
  assert.match(text, /- \*\*Count:\*\* 2/);
  assert.ok(text.includes('- [scope] Chỉ sửa file trong task. (×2)'));
});

test(`Standing Rules tối đa ${MAX_RULES} dòng, entry vẫn được ghi`, () => {
  let t = WEB_SKELETON;
  let warned = false;
  for (let i = 0; i < MAX_RULES + 2; i++) {
    const r = `class: logic | repeat: yes | finding: f${i} | prevention: quy tắc số ${i} khác nhau\n`;
    const a = applyFindings(t, find(r), ctx(`r${i}-round-1-review.md`));
    t = a.text;
    if (i >= MAX_RULES && a.outcome.warnings.some((w) => w.includes('đủ'))) warned = true;
  }
  assert.ok(warned);
  assert.equal(t.split('\n- [logic]').length - 1, MAX_RULES);
  assert.equal(entries(t), MAX_RULES + 2);
});

test('file thiếu mục: tự tạo Standing Rules + Entries', () => {
  const { text, outcome } = applyFindings('# Error Memory\n', find('class: perf | prevention: đo trước khi tối ưu\n'), ctx('x-round-1-review.md'));
  assert.equal(outcome.added.length, 1);
  assert.match(text, /## Standing Rules/);
  assert.match(text, /## Entries/);
  assert.match(text, /### Error 1/);
});

test('threshold=1 → nâng rule ngay', () => {
  const { text, outcome } = applyFindings(RUST_SKELETON, find(REPORT_A), ctx('a-round-1-review.md', 't', 1));
  assert.equal(outcome.promoted.length, 2);
  assert.ok(text.includes('(×1)'));
});

test('CLI end-to-end trong repo git tạm (dry-run, idempotent, bump, lỗi)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'learn-'));
  try {
    execFileSync('git', ['init', '-q', dir]);
    fs.mkdirSync(path.join(dir, '.context', 'review-reports'), { recursive: true });
    const mem = path.join(dir, '.context', 'error-memory.md');
    fs.writeFileSync(mem, WEB_SKELETON);
    const r1 = path.join(dir, '.context', 'review-reports', 'layer-1-task-01-round-1-review.md');
    const r2 = path.join(dir, '.context', 'review-reports', 'layer-2-task-03-round-2-review.md');
    fs.writeFileSync(r1, REPORT_A);
    fs.writeFileSync(r2, REPORT_A);
    const run = (...a) => spawnSync('node', [LEARN, ...a], { cwd: dir, encoding: 'utf8' });

    const dry = run('--report', r1, '--dry-run');
    assert.equal(dry.status, 0, dry.stderr);
    assert.equal(JSON.parse(dry.stdout).dryRun, true);
    assert.equal(fs.readFileSync(mem, 'utf8'), WEB_SKELETON, 'dry-run không được ghi');

    assert.deepEqual(JSON.parse(run('--report', r1).stdout).reports[0].added.length, 2);
    const again = JSON.parse(run('--report', r1).stdout);
    assert.equal(again.changed, false);
    const bump = JSON.parse(run('--report', r2).stdout);
    assert.equal(bump.reports[0].promoted.length, 2);
    assert.ok(fs.readFileSync(mem, 'utf8').includes('(×2)'));
    assert.ok(!fs.existsSync(`${mem}.lock`), 'lock phải được nhả');

    const bad = run('--report', path.join(dir, 'nope.md'));
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /không đọc được/);
    assert.equal(run().status, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
