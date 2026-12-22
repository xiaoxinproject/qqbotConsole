// —— 测试根目录（由 import.meta.url 推导，避免硬编码绝对路径）——
import { fileURLToPath as __toPath } from 'node:url';
import { dirname as __pathDirname, resolve as __pathResolve, join as __pathJoin } from 'node:path';
const ROOT = __pathResolve(__pathDirname(__toPath(import.meta.url)), '..');
const P = (...segs) => __pathJoin(ROOT, ...segs);

/**
 * 定时任务自测（#17）：
 *  - parseCron：* / 数字 / 范围 / 列表 / 步长 / 星期别名 / 7=周日
 *  - 非法表达式的错误信息可读
 *  - matchesCron：分/时/日/月/周命中判断
 *  - 日与星期同时限定时取「或」（标准 cron 语义）
 *  - describeCron 中文描述
 *  - CronScheduler：到点执行、同一分钟不重复、禁用跳过、并发跳过、失败不影响其他
 *  - runNow 手动触发、list() 展示
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL as toUrl } from 'node:url';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-cron-'));
process.env.QQBOT_DATA_DIR = dataDir;

const { parseCron, matchesCron, validateCron, describeCron, CronScheduler } = await import(
  toUrl(P('src/cron.mjs')).href
);

const results = [];
async function test(name, fn) {
  const t = Date.now();
  try {
    await fn();
    results.push(`  PASS  ${name}  (${Date.now() - t}ms)`);
  } catch (err) {
    results.push(`  FAIL  ${name}\n        ${err.message}`);
    process.exitCode = 1;
  }
}

/** 造一个指定时间的 Date（本地时区） */
function at(y, mo, d, h, mi) {
  return new Date(y, mo - 1, d, h, mi, 0, 0);
}

// ══════════════════════════════ 一、解析

await test('解析基本表达式 * * * * *', () => {
  const p = parseCron('* * * * *');
  assert.equal(p.minute.size, 60);
  assert.equal(p.hour.size, 24);
  assert.equal(p.day.size, 31);
  assert.equal(p.month.size, 12);
  assert.equal(p.weekday.size, 7);
});

await test('解析固定时刻 30 9 * * *', () => {
  const p = parseCron('30 9 * * *');
  assert.deepEqual([...p.minute], [30]);
  assert.deepEqual([...p.hour], [9]);
});

await test('解析范围 0-5', () => {
  const p = parseCron('0-5 * * * *');
  assert.deepEqual([...p.minute].sort((a, b) => a - b), [0, 1, 2, 3, 4, 5]);
});

await test('解析列表 1,15,30', () => {
  const p = parseCron('1,15,30 * * * *');
  assert.deepEqual([...p.minute].sort((a, b) => a - b), [1, 15, 30]);
});

await test('解析步长 */15', () => {
  const p = parseCron('*/15 * * * *');
  assert.deepEqual([...p.minute].sort((a, b) => a - b), [0, 15, 30, 45]);
});

await test('解析范围+步长 10-20/5', () => {
  const p = parseCron('10-20/5 * * * *');
  assert.deepEqual([...p.minute].sort((a, b) => a - b), [10, 15, 20]);
});

await test('解析星期别名 MON-FRI', () => {
  const p = parseCron('0 9 * * MON-FRI');
  assert.deepEqual([...p.weekday].sort((a, b) => a - b), [1, 2, 3, 4, 5]);
});

await test('星期 7 等价于 0（周日）', () => {
  const p = parseCron('0 9 * * 7');
  assert.deepEqual([...p.weekday], [0]);
});

await test('混合列表带范围 0,30-35 * * * *', () => {
  const p = parseCron('0,30-35 * * * *');
  assert.deepEqual([...p.minute].sort((a, b) => a - b), [0, 30, 31, 32, 33, 34, 35]);
});

// ══════════════════════════════ 二、非法输入

await test('段数不对时报错', () => {
  assert.throws(() => parseCron('* * *'), /需要 5 段/);
  assert.throws(() => parseCron('* * * * * *'), /需要 5 段/);
});

await test('空表达式报错', () => {
  assert.throws(() => parseCron(''), /为空/);
  assert.throws(() => parseCron('   '), /为空/);
});

await test('数值越界报错', () => {
  assert.throws(() => parseCron('60 * * * *'), /超出范围/);
  assert.throws(() => parseCron('* 24 * * *'), /超出范围/);
  assert.throws(() => parseCron('* * 32 * *'), /超出范围/);
  assert.throws(() => parseCron('* * * 13 *'), /超出范围/);
});

await test('范围颠倒报错', () => {
  assert.throws(() => parseCron('30-10 * * * *'), /范围颠倒/);
});

await test('非法步长报错', () => {
  assert.throws(() => parseCron('*/0 * * * *'), /步长不合法/);
  assert.throws(() => parseCron('*/abc * * * *'), /步长不合法/);
});

await test('validateCron 返回可读错误而不是抛', () => {
  const bad = validateCron('bad spec');
  assert.equal(bad.ok, false);
  assert.match(bad.error, /需要 5 段/);

  const good = validateCron('0 9 * * *');
  assert.equal(good.ok, true);
});

// ══════════════════════════════ 三、命中判断

await test('固定时刻命中与不命中', () => {
  const p = parseCron('30 9 * * *');
  assert.equal(matchesCron(p, at(2026, 10, 27, 9, 30)), true);
  assert.equal(matchesCron(p, at(2026, 10, 27, 9, 31)), false);
  assert.equal(matchesCron(p, at(2026, 10, 27, 10, 30)), false);
});

await test('每分钟在任意时刻都命中', () => {
  const p = parseCron('* * * * *');
  assert.equal(matchesCron(p, at(2026, 10, 27, 3, 17)), true);
});

await test('限定月份生效', () => {
  const p = parseCron('0 0 1 6 *'); // 6 月 1 日 0 点
  assert.equal(matchesCron(p, at(2026, 6, 1, 0, 0)), true);
  assert.equal(matchesCron(p, at(2026, 7, 1, 0, 0)), false);
});

await test('限定星期生效（周一 ~ 周五）', () => {
  const p = parseCron('0 9 * * 1-5');
  // 2026-10-27 是周二
  assert.equal(matchesCron(p, at(2026, 10, 27, 9, 0)), true);
  // 2026-10-25 是周日
  assert.equal(matchesCron(p, at(2026, 10, 25, 9, 0)), false);
});

await test('核心：日与星期同时限定时取「或」', () => {
  // 13 号 或 周五
  const p = parseCron('0 0 13 * 5');
  // 2026-11-13 是周五（两者都命中）
  assert.equal(matchesCron(p, at(2026, 11, 13, 0, 0)), true);
  // 2026-10-13 是周二（只有「日」命中，但应算命中）
  assert.equal(matchesCron(p, at(2026, 10, 13, 0, 0)), true);
  // 2026-10-30 是周五（只有「周」命中，也应算命中）
  assert.equal(matchesCron(p, at(2026, 10, 30, 0, 0)), true);
  // 2026-10-27 是周二且非 13 号（都不命中）
  assert.equal(matchesCron(p, at(2026, 10, 27, 0, 0)), false);
});

await test('只限定日时不看星期', () => {
  const p = parseCron('0 0 15 * *');
  assert.equal(matchesCron(p, at(2026, 10, 15, 0, 0)), true);
  assert.equal(matchesCron(p, at(2026, 10, 16, 0, 0)), false);
});

// ══════════════════════════════ 四、中文描述

await test('常见表达式的中文描述', () => {
  assert.equal(describeCron('* * * * *'), '每分钟');
  assert.match(describeCron('30 9 * * *'), /9 时 30 分/);
  assert.match(describeCron('0 9 * * 1-5'), /周一/);
});

// ══════════════════════════════ 五、调度器

/** 造一个受控的调度器 */
function makeScheduler(jobs, { enabled = true } = {}) {
  const ran = [];
  const logs = [];
  const sched = new CronScheduler({
    getConfig: () => ({ cron: { enabled, jobs } }),
    runJob: async (job) => { ran.push(job.id); },
    log: (level, text) => logs.push({ level, text }),
  });
  return { sched, ran, logs };
}

const job = (over = {}) => ({
  id: 'j1', label: '测试任务', spec: '0 9 * * *', scope: 'c2c',
  targetId: 'user-1', text: 'hello', prompt: '', enabled: true, ...over,
});

await test('核心：到点执行', async () => {
  const { sched, ran } = makeScheduler([job()]);
  await sched.tick(at(2026, 10, 27, 9, 0));
  // give the fire-and-forget a tick
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(ran, ['j1']);
});

await test('未到点不执行', async () => {
  const { sched, ran } = makeScheduler([job()]);
  await sched.tick(at(2026, 10, 27, 9, 1));
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(ran, []);
});

await test('核心：同一分钟不重复执行', async () => {
  const { sched, ran } = makeScheduler([job()]);
  await sched.tick(at(2026, 10, 27, 9, 0));
  await new Promise((r) => setTimeout(r, 20));
  // 同一分钟再 tick 一次
  await sched.tick(at(2026, 10, 27, 9, 0));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(ran.length, 1, `应只执行一次，实际 ${ran.length}`);
});

await test('禁用任务被跳过', async () => {
  const { sched, ran } = makeScheduler([job({ enabled: false })]);
  await sched.tick(at(2026, 10, 27, 9, 0));
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(ran, []);
});

await test('总开关关闭时完全不跑', async () => {
  const { sched, ran } = makeScheduler([job()], { enabled: false });
  const out = await sched.tick(at(2026, 10, 27, 9, 0));
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(ran, []);
  assert.equal(out.ran, 0);
});

await test('缺 targetId 的任务被跳过', async () => {
  const { sched, ran } = makeScheduler([job({ targetId: '' })]);
  await sched.tick(at(2026, 10, 27, 9, 0));
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(ran, []);
});

await test('表达式非法时跳过并记日志', async () => {
  const { sched, ran, logs } = makeScheduler([job({ spec: 'bad' })]);
  await sched.tick(at(2026, 10, 27, 9, 0));
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(ran, []);
  assert.ok(logs.some((l) => /cron 不合法/.test(l.text)));
});

await test('多个任务各自独立命中', async () => {
  const { sched, ran } = makeScheduler([
    job({ id: 'a', spec: '0 9 * * *' }),
    job({ id: 'b', spec: '30 9 * * *' }),
  ]);
  await sched.tick(at(2026, 10, 27, 9, 0));
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(ran, ['a'], '只有 a 到点');

  await sched.tick(at(2026, 10, 27, 9, 30));
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(ran, ['a', 'b']);
});

await test('任务失败不影响其他任务', async () => {
  const ran = [];
  const logs = [];
  const sched = new CronScheduler({
    getConfig: () => ({
      cron: {
        enabled: true,
        jobs: [job({ id: 'bad' }), job({ id: 'good' })],
      },
    }),
    runJob: async (j) => {
      if (j.id === 'bad') throw new Error('炸了');
      ran.push(j.id);
    },
    log: (level, text) => logs.push({ level, text }),
  });

  await sched.tick(at(2026, 10, 27, 9, 0));
  await new Promise((r) => setTimeout(r, 50));

  assert.deepEqual(ran, ['good'], '好的任务应正常执行');
  assert.ok(logs.some((l) => l.level === 'error' && /炸了/.test(l.text)));
});

await test('list() 返回任务状态与中文描述', async () => {
  const { sched } = makeScheduler([job()]);
  const out = sched.list();
  assert.equal(out.enabled, true);
  assert.equal(out.jobs.length, 1);
  assert.equal(out.jobs[0].valid, true);
  assert.match(out.jobs[0].description, /9 时/);
});

await test('list() 标出非法表达式', async () => {
  const { sched } = makeScheduler([job({ spec: 'garbage' })]);
  const out = sched.list();
  assert.equal(out.jobs[0].valid, false);
  assert.match(out.jobs[0].description, /表达式有误/);
});

await test('runNow 手动触发', async () => {
  const { sched, ran } = makeScheduler([job()]);
  const out = await sched.runNow('j1');
  assert.equal(out.ok, true);
  assert.deepEqual(ran, ['j1']);
});

await test('runNow 找不到任务时报错', async () => {
  const { sched } = makeScheduler([job()]);
  await assert.rejects(() => sched.runNow('nope'), /找不到任务/);
});

await test('history 记录执行结果', async () => {
  const { sched } = makeScheduler([job()]);
  await sched.runNow('j1');
  const out = sched.list();
  assert.ok(out.history.length >= 1);
  assert.equal(out.history[0].ok, true);
  assert.equal(out.history[0].id, 'j1');
});

await test('start/stop 幂等', async () => {
  const { sched } = makeScheduler([]);
  sched.start({ intervalMs: 100000 });
  sched.start({ intervalMs: 100000 }); // 第二次应无副作用
  sched.stop();
  sched.stop();
  assert.equal(sched.list().running, false);
});

console.log(results.join('\n'));
console.log(process.exitCode ? '\n定时任务自测失败' : '\n定时任务自测全部通过');
console.log(`（测试数据目录：${dataDir}）`);
if (process.exitCode === undefined) process.exitCode = 0;
setTimeout(() => process.exit(process.exitCode), 8000).unref();