import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SUMMARY_STATUS,
  SUMMARY_CANCELLED_RESULT,
  createSummaryQueue,
} from '../../ui/vine/summary-queue.js';
import { summaryShortTitle, displayTitle } from '../../ui/vine/ai-summary.js';

const tick = () => new Promise((resolve) => { setTimeout(resolve, 0); });

const deferred = () => {
  let resolve = () => {};
  let reject = () => {};
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

test('同一时间只有一个在途请求，其余按入队顺序串行发出', async () => {
  const started = [];
  const gates = new Map();
  const queue = createSummaryQueue({
    request: (taskId) => {
      started.push(taskId);
      const gate = deferred();
      gates.set(taskId, gate);
      return gate.promise;
    },
  });

  const first = queue.enqueue('1');
  const second = queue.enqueue('2');
  const third = queue.enqueue('3');
  assert.deepEqual(started, ['1']);
  assert.equal(queue.waiting, 2);

  gates.get('1').resolve({ ok: true, shortTitle: '一' });
  await first;
  await tick();
  assert.deepEqual(started, ['1', '2']);

  gates.get('2').resolve({ ok: true, shortTitle: '二' });
  await second;
  await tick();
  gates.get('3').resolve({ ok: true, shortTitle: '三' });
  await third;
  assert.deepEqual(started, ['1', '2', '3']);
  assert.equal(queue.running, false);
  assert.equal(queue.waiting, 0);
});

test('按 taskId 去重：排队、在途和已完成的重复入队都不再发请求', async () => {
  const calls = [];
  const gate = deferred();
  const queue = createSummaryQueue({
    request: (taskId, options) => {
      calls.push([taskId, options]);
      return gate.promise;
    },
  });

  const first = queue.enqueue(7);
  const again = queue.enqueue(7);
  const asString = queue.enqueue('7');
  const forcedWhileLoading = queue.enqueue(7, { force: true });
  assert.equal(calls.length, 1);

  gate.resolve({ ok: true, shortTitle: '短标题', summary: '一句话' });
  const entry = await first;
  await again;
  await asString;
  await forcedWhileLoading;

  assert.equal(calls.length, 1);
  assert.equal(entry.status, SUMMARY_STATUS.ready);
  assert.equal(entry.loading, false);
  assert.equal(entry.refreshing, false);
  // 详情打开时复用同一份缓存，不产生新的请求。
  const reused = await queue.enqueue(7);
  assert.equal(calls.length, 1);
  assert.equal(reused, entry);
  assert.equal(queue.get(7).result.shortTitle, '短标题');
  assert.equal(queue.get('7'), queue.get(7));
});

test('重新总结带 force 重新请求，成功后给出更新提示', async () => {
  const calls = [];
  const queue = createSummaryQueue({
    request: async (taskId, options) => {
      calls.push([taskId, options]);
      return { ok: true, shortTitle: `短标题${calls.length}`, summary: '一句话' };
    },
  });

  await queue.enqueue(1);
  const refreshed = await queue.enqueue(1, { force: true });

  assert.deepEqual(calls, [
    ['1', { force: false }],
    ['1', { force: true }],
  ]);
  assert.equal(refreshed.status, SUMMARY_STATUS.ready);
  assert.equal(refreshed.notice, '总结已更新');
  assert.equal(refreshed.error, '');
  assert.equal(refreshed.result.shortTitle, '短标题2');
});

test('请求失败时静默失败：不抛错、不自动重试，只有 force 才重试', async () => {
  let attempts = 0;
  const queue = createSummaryQueue({
    request: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('连接超时');
      return { ok: true, shortTitle: '恢复后的短标题' };
    },
  });

  const failed = await queue.enqueue(3);
  assert.equal(failed.status, SUMMARY_STATUS.failed);
  assert.equal(failed.loading, false);
  assert.equal(failed.result, null);
  assert.match(failed.error, /^总结失败：连接超时$/);

  await queue.enqueue(3);
  assert.equal(attempts, 1);

  const retried = await queue.enqueue(3, { force: true });
  assert.equal(attempts, 2);
  assert.equal(retried.status, SUMMARY_STATUS.ready);
  assert.equal(retried.error, '');
  assert.equal(retried.notice, '总结已更新');
});

test('手动重试失败时保留「重新总结失败」文案', async () => {
  const queue = createSummaryQueue({
    request: async () => { throw new Error('额度不足'); },
  });
  const entry = await queue.enqueue(4, { force: true });
  assert.equal(entry.status, SUMMARY_STATUS.failed);
  assert.match(entry.error, /^重新总结失败：额度不足$/);
});

test('侧车返回 ok:false 时保留原始响应，详情才能显示冷却与原因', async () => {
  const queue = createSummaryQueue({
    request: async () => ({
      ok: false,
      enabled: true,
      error: '请求被限流',
      cooldown: true,
      retryAfterSeconds: 120,
    }),
  });

  const entry = await queue.enqueue(5);
  assert.equal(entry.status, SUMMARY_STATUS.failed);
  assert.equal(entry.error, '');
  assert.equal(entry.result.cooldown, true);
  assert.equal(entry.result.retryAfterSeconds, 120);
  assert.equal(queue.enabled, true);
});

test('侧车报告 AI 关闭后整条队列不再自动请求，卡片静默回退原标题', async () => {
  let calls = 0;
  const queue = createSummaryQueue({
    request: async () => {
      calls += 1;
      return { enabled: false };
    },
  });

  const entry = await queue.enqueue(1);
  assert.equal(entry.enabled, false);
  assert.equal(entry.result, null);
  assert.equal(entry.error, '');
  assert.equal(queue.enabled, false);

  await queue.enqueue(1);
  await queue.enqueue(2);
  assert.equal(calls, 1);
  assert.equal(queue.get(2).status, SUMMARY_STATUS.idle);
  assert.equal(summaryShortTitle(queue.get(1).result), '');
  assert.equal(displayTitle({ title: '原标题' }, queue.get(1).result), '原标题');
});

test('状态变化会通知视图：排队、在途、完成各一次', async () => {
  const seen = [];
  const gate = deferred();
  const queue = createSummaryQueue({
    request: () => gate.promise,
    onChange: (entry) => seen.push(entry.status),
  });

  const pending = queue.enqueue(1);
  await tick();
  assert.deepEqual(seen, [SUMMARY_STATUS.queued, SUMMARY_STATUS.loading]);

  gate.resolve({ ok: true, shortTitle: '甲' });
  await pending;
  assert.deepEqual(seen, [SUMMARY_STATUS.queued, SUMMARY_STATUS.loading, SUMMARY_STATUS.ready]);
});

test('视图回调抛错不会打断队列', async () => {
  const gate = deferred();
  const queue = createSummaryQueue({
    request: () => gate.promise,
    onChange: () => { throw new Error('渲染失败'); },
  });
  const pending = queue.enqueue(1);
  gate.resolve({ ok: true, shortTitle: '甲' });
  const entry = await pending;
  assert.equal(entry.status, SUMMARY_STATUS.ready);
});

test('clear 丢弃缓存后可以重新请求', async () => {
  let calls = 0;
  const queue = createSummaryQueue({
    request: async () => {
      calls += 1;
      return { ok: true, shortTitle: `第${calls}次` };
    },
  });

  await queue.enqueue(1);
  queue.clear();
  assert.equal(queue.get(1), null);
  assert.equal(queue.size, 0);

  const entry = await queue.enqueue(1);
  assert.equal(calls, 2);
  assert.equal(entry.result.shortTitle, '第2次');
});

test('clear 结算所有等待者：排队与在途任务都拿到明确的 cancelled 结果', { timeout: 2000 }, async () => {
  const started = [];
  const seen = [];
  const gate = deferred();
  const queue = createSummaryQueue({
    request: (taskId) => {
      started.push(taskId);
      return gate.promise;
    },
    onChange: (entry) => seen.push(`${entry.taskId}:${entry.status}`),
  });

  const first = queue.enqueue('1');
  const second = queue.enqueue('2');
  const third = queue.enqueue('3');
  assert.deepEqual(started, ['1']);

  queue.clear();

  // 三个 Promise 都必须结算，不能有任何一个永久 pending。
  const settled = await Promise.all([first, second, third]);
  settled.forEach((entry) => {
    assert.equal(entry.result.ok, false);
    assert.equal(entry.result.cancelled, true);
    assert.equal(entry.result.error, SUMMARY_CANCELLED_RESULT.error);
    assert.equal(entry.loading, false);
    assert.equal(entry.refreshing, false);
    assert.equal(entry.error, '');
  });
  assert.equal(queue.waiting, 0);

  // 在途请求随后返回也不能再写回缓存或通知视图。
  const before = seen.length;
  gate.resolve({ ok: true, shortTitle: '迟到的短标题' });
  await tick();
  assert.equal(queue.get('1'), null);
  assert.equal(queue.size, 0);
  assert.equal(seen.length, before);
  assert.deepEqual(started, ['1']);
});

test('clear 之后排队中的旧请求不再发出，新入队的任务照常请求', { timeout: 2000 }, async () => {
  const started = [];
  const gates = new Map();
  const queue = createSummaryQueue({
    request: (taskId) => {
      started.push(taskId);
      const gate = deferred();
      gates.set(taskId, gate);
      return gate.promise;
    },
  });

  const first = queue.enqueue('1');
  const second = queue.enqueue('2');
  queue.clear();
  gates.get('1').resolve({ ok: true, shortTitle: '一' });
  await Promise.all([first, second]);
  await tick();
  // 任务 2 在 clear 之前就排在队列里，但它从未发出过请求。
  assert.deepEqual(started, ['1']);

  const third = queue.enqueue('2');
  await tick();
  assert.deepEqual(started, ['1', '2']);
  gates.get('2').resolve({ ok: true, shortTitle: '二' });
  const entry = await third;
  assert.equal(entry.status, SUMMARY_STATUS.ready);
  assert.equal(entry.result.shortTitle, '二');
});

test('forget 丢弃完成项与排队项，在途任务的迟到响应不再写回', { timeout: 2000 }, async () => {
  const calls = [];
  const gate = deferred();
  const queue = createSummaryQueue({
    request: async (taskId, options) => {
      calls.push([taskId, options]);
      if (taskId === '2') return gate.promise;
      return { ok: true, shortTitle: `短标题${taskId}` };
    },
  });

  const done = await queue.enqueue('1');
  assert.equal(done.status, SUMMARY_STATUS.ready);
  const loading = queue.enqueue('2');
  const queued = queue.enqueue('3');
  await tick();
  assert.equal(queue.waiting, 1);

  // 已完成的缓存被移除，重新入队会重新请求而不是复用旧结果。
  assert.equal(queue.forget('1'), true);
  assert.equal(queue.get('1'), null);

  // 排队中的任务被移除并按取消结算，它从未发出过请求。
  assert.equal(queue.forget('3'), true);
  const cancelled = await queued;
  assert.equal(cancelled.result.cancelled, true);
  assert.equal(cancelled.result.ok, false);
  assert.equal(queue.waiting, 0);
  assert.equal(queue.get('3'), null);

  // 在途任务被遗忘后，迟到的响应不能再写回缓存。
  assert.equal(queue.forget('2'), true);
  const dropped = await loading;
  assert.equal(dropped.result.cancelled, true);
  gate.resolve({ ok: true, shortTitle: '迟到的短标题' });
  await tick();
  assert.equal(queue.get('2'), null);

  // 未知任务什么都不做，也不影响其余缓存。
  assert.equal(queue.forget('404'), false);
  assert.deepEqual(calls, [['1', { force: false }], ['2', { force: false }]]);

  const again = await queue.enqueue('1');
  assert.equal(again.status, SUMMARY_STATUS.ready);
  assert.equal(again.result.shortTitle, '短标题1');
  assert.equal(calls.length, 3);
});

test('队列里的短标题直接供卡片与详情复用', async () => {
  const queue = createSummaryQueue({
    request: async () => ({
      ok: true,
      summary: '一句话总结',
      shortTitle: '  周计划 梳理 ',
      keyPoints: ['一', '二'],
      cached: true,
    }),
  });
  const entry = await queue.enqueue(9);
  assert.equal(summaryShortTitle(entry.result), '周计划 梳理');
  assert.equal(displayTitle({ title: '整理本周计划' }, entry.result), '周计划 梳理');
  assert.equal(displayTitle({ title: '整理本周计划' }, null), '整理本周计划');
});
