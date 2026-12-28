// Test cho tools/metrics.mjs — chạy: node --test tools/metrics.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  parseIsoMs, secsBetween, runRow, cmdRow, roundOfReport, findingRows, parseRows,
  summarize, renderReport,
} from './metrics.mjs';

const dir = path.dirname(fileURLToPath(import.meta.url));
const node = (script, cwd, ...args) => {
  const r = spawnSync('node', [path.join(dir, script), ...args], { cwd, encoding: 'utf8' });
  return { code: r.status, out: r.stdout, err: r.stderr };
};

test('parseIsoMs: khớp Date, năm nhuận, từ chối chuỗi sai', () => {
  for (const ms of [0, 1000, 951782400123, 1798449523598, 4102444800000]) {
    assert.equal(parseIsoMs(new Date(ms).toISOString()), ms);
  }
  assert.equal(parseIsoMs('2024-02-29T12:00:00Z'), 1709208000000);
  for (const bad of ['', '2026-13-01T00:00:00Z', '2026-12-28 10:00:00', '2026-12-28T25:00:00Z', 'x']) {
    assert.equal(parseIsoMs(bad), null, bad);
  }
});

test('secsBetween không âm', () => {
  assert.equal(secsBetween('2026-12-28T10:00:00.000Z', '2026-12-28T10:02:30.900Z'), 150);
  assert.equal(secsBetween('2026-12-28T10:05:00Z', '2026-12-28T10:00:00Z'), 0);
  assert.equal(secsBetween('nope', '2026-12-28T10:00:00Z'), null);
});

const entry = (agent, role, task, since) => ({ agent, role, phase: 'building', task, since });

test('runRow: lượt agent; bỏ dòng chat / thiếu mốc', () => {
  const r = runRow(entry('builder-1', 'builder', 'layer-1/task-01', '2026-12-28T10:00:00.000Z'), '2026-12-28T10:30:00.000Z', 'done');
  assert.equal(r.kind, 'run');
  assert.equal(r.secs, 1800);
  assert.equal(r.task, 'layer-1/task-01');
  assert.equal(runRow(entry('chat-ab12', 'merger', null, '2026-12-28T10:00:00Z'), '2026-12-28T10:01:00Z', 'done'), null);
  assert.equal(runRow(entry('b', 'builder', null, 'garbage'), '2026-12-28T10:01:00Z', 'done'), null);
  assert.equal(runRow(entry('b', 'builder', undefined, '2026-12-28T10:00:00Z'), '2026-12-28T10:01:00Z', 'done').task, null);
});

test('roundOfReport + findingRows', () => {
  assert.equal(roundOfReport('layer-3-task-02-round-2-review.md'), 2);
  assert.equal(roundOfReport('whatever.md'), null);
  const rows = findingRows('layer-3-task-02-round-2-review.md', 'layer-3/task-02', 'T', [
    { class: 'logic', repeat: true, finding: 'x', prevention: 'p' },
  ]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].round, 2);
  assert.equal(rows[0].repeat, true);
});

test('parseRows bỏ dòng hỏng / không phải object', () => {
  assert.equal(parseRows('{"kind":"run"}\n{half written\n[1,2]\n\n{"kind":"cmd"}\n').length, 2);
});

const run = (agent, role, task, a, b) => runRow(entry(agent, role, task, a), b, 'done');

test('summarize: vai trò, vòng review, khoảng trống, lệnh, finding, mức soát', () => {
  const rows = [
    run('b1', 'builder', 't1', '2026-12-28T08:00:00Z', '2026-12-28T08:30:00Z'),
    run('r1', 'reviewer', 't1', '2026-12-28T08:30:00Z', '2026-12-28T08:40:00Z'),
    run('r2', 'reviewer', 't1', '2026-12-28T08:40:00Z', '2026-12-28T08:50:00Z'),
    run('r3', 'reviewer', 't1', '2026-12-28T08:50:00Z', '2026-12-28T09:00:00Z'),
    // trống 2 giờ, rồi task 2 + 1 lượt chạy song song chồng lên (không tạo khoảng trống)
    run('b2', 'builder', 't2', '2026-12-28T11:00:00Z', '2026-12-28T11:20:00Z'),
    run('b3', 'builder', 't2', '2026-12-28T11:05:00Z', '2026-12-28T11:10:00Z'),
    run('r4', 'reviewer', 't2', '2026-12-28T11:20:00Z', '2026-12-28T11:25:00Z'),
    // lỗ 3 phút < ngưỡng 10 phút → không tính
    run('b4', 'builder', 't3', '2026-12-28T11:28:00Z', '2026-12-28T11:30:00Z'),
    cmdRow('t1', 'cargo clippy', 'T', 100.04, 0),
    cmdRow('t1', 'cargo clippy', 'T', 50, 101),
    { kind: 'finding', class: 'logic', repeat: true },
    { kind: 'finding', class: 'logic', repeat: false },
    { kind: 'finding', class: 'scope' },
    { kind: 'note', level: 'STRICT', waitSec: 600 },
    { kind: 'note', level: 'STRICT' },
    { kind: 'note', level: 'FAST', waitSec: 60 },
  ];
  const s = summarize(rows, 10);
  assert.equal(s.runs, 8);
  assert.equal(s.tasks, 3);
  assert.deepEqual(s.byRole.reviewer, { runs: 4, secs: 2100 });
  assert.equal(s.byRole.builder.runs, 4);
  assert.equal(s.reviewRoundsHistogram['3'], 1);
  assert.equal(s.reviewRoundsHistogram['1'], 1);
  assert.equal(s.idleGaps.length, 1);
  assert.equal(s.idleGaps[0].mins, 120);
  assert.equal(s.idleSecs, 7200);
  assert.equal(s.spanSecs, 3 * 3600 + 30 * 60);
  assert.equal(s.commands['cargo clippy'].count, 2);
  assert.equal(s.commands['cargo clippy'].totalSecs, 150);
  assert.equal(s.commands['cargo clippy'].maxSecs, 100);
  assert.equal(s.commands['cargo clippy'].failed, 1);
  assert.deepEqual(s.findingsByClass.logic, { count: 2, repeat: 1 });
  assert.equal(s.findingsByClass.scope.repeat, 0);
  assert.equal(s.reviewLevels.STRICT, 2);
  assert.equal(s.waitSecs, 660);
  assert.equal(s.longestRuns[0].agent, 'b1');
});

test('summarize rỗng + renderReport', () => {
  assert.match(renderReport(summarize([], 10)), /Chưa có dòng nào/);
  const md = renderReport(summarize([
    run('b1', 'builder', 't1', '2026-12-28T08:00:00Z', '2026-12-28T09:00:00Z'),
    run('r1', 'reviewer', 't1', '2026-12-28T12:00:00Z', '2026-12-28T12:30:00Z'),
    cmdRow(null, 'npm test', 'T', 12, 0),
  ], 10));
  for (const needle of ['| builder | 1 | 1.0 giờ |', '| reviewer | 1 | 0.5 giờ |', 'npm test', 'Khoảng trống', '180']) {
    assert.ok(md.includes(needle), `thiếu ${needle} trong:\n${md}`);
  }
});

test('CLI end-to-end trong repo git tạm: run, finding, time, note, report', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'metrics-'));
  try {
    execFileSync('git', ['init', '-q', tmp]);
    fs.mkdirSync(path.join(tmp, '.context', 'review-reports'), { recursive: true });
    const rows = () => {
      try { return parseRows(fs.readFileSync(path.join(tmp, '.context/metrics/runs.jsonl'), 'utf8')); } catch { return []; }
    };

    assert.equal(node('agent-live.mjs', tmp, 'enter', '--agent', 'builder-1', '--role', 'builder', '--task', 'layer-1/task-01').code, 0);
    node('agent-live.mjs', tmp, 'enter', '--agent', 'chat-ab12', '--role', 'merger');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1100);
    node('agent-live.mjs', tmp, 'leave', '--agent', 'builder-1');
    node('agent-live.mjs', tmp, 'leave', '--agent', 'chat-ab12');
    node('agent-live.mjs', tmp, 'leave', '--agent', 'does-not-exist');
    let r = rows();
    assert.equal(r.length, 1, JSON.stringify(r));
    assert.equal(r[0].kind, 'run');
    assert.equal(r[0].role, 'builder');
    assert.ok(r[0].secs >= 1);

    node('agent-live.mjs', tmp, 'enter', '--agent', 'reviewer-1', '--role', 'reviewer', '--task', 'layer-1/task-01');
    node('agent-live.mjs', tmp, 'clear');
    r = rows();
    assert.equal(r.length, 2);
    assert.equal(r[1].status, 'cleared');

    const rep = path.join(tmp, '.context/review-reports/layer-1-task-01-round-2-review.md');
    fs.writeFileSync(rep, '## Patterns\n- class: logic | repeat: yes | finding: f | prevention: p\n');
    assert.equal(node('learn.mjs', tmp, '--report', rep).code, 0);
    assert.equal(node('learn.mjs', tmp, '--report', rep).code, 0); // lần 2: không đếm đôi
    const f = rows().filter((x) => x.kind === 'finding');
    assert.equal(f.length, 1);
    assert.equal(f[0].round, 2);
    assert.equal(f[0].task, 'layer-1/task-01');
    const rep2 = path.join(tmp, '.context/review-reports/layer-1-task-02-round-1-review.md');
    fs.writeFileSync(rep2, 'class: perf | prevention: q\n');
    node('learn.mjs', tmp, '--report', rep2, '--dry-run');
    assert.equal(rows().filter((x) => x.kind === 'finding').length, 1, 'dry-run không ghi số liệu');

    const t = node('metrics.mjs', tmp, 'time', '--task', 'layer-1/task-01', '--name', 'falsy', '--', 'sh', '-c', 'exit 7');
    assert.equal(t.code, 7);
    assert.match(t.err, /falsy/);
    const cmd = rows().filter((x) => x.kind === 'cmd');
    assert.equal(cmd.length, 1);
    assert.equal(cmd[0].exit, 7);

    assert.equal(node('metrics.mjs', tmp, 'note', '--level', 'EXTREME').code, 1);
    const n = node('metrics.mjs', tmp, 'note', '--task', 'layer-1/task-01', '--level', 'STRICT', '--strict-reason', 'auth', '--diff-files', '4', '--diff-lines', '120', '--retry');
    assert.equal(n.code, 0, n.err);
    const note = rows().find((x) => x.kind === 'note');
    assert.equal(note.level, 'STRICT');
    assert.equal(note.diffLines, 120);
    assert.equal(note.retry, true);
    assert.ok(!('waitSec' in note));

    const md = node('metrics.mjs', tmp, 'report');
    assert.equal(md.code, 0);
    assert.ok(md.out.includes('# Số liệu chạy') && md.out.includes('falsy') && md.out.includes('| logic | 1 | 1 |'), md.out);
    assert.equal(JSON.parse(node('metrics.mjs', tmp, 'report', '--json').out).runs, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
