import test from 'node:test';
import assert from 'node:assert/strict';

import {
  needsConfirm,
  batchHasImportant,
  batchConfirmPlan,
  confirmedRequests,
  runConfirmedAction,
  confirmationFailure,
  actionFailure,
  actionErrorText,
  CONFIRM_PHRASE,
} from '../../ui/confirm-flow.js';

const task = (id, title, extra = {}) => ({
  id,
  title,
  status: 'open',
  deadlineRaw: '2026-12-06T23:59:00',
  sourceKey: 'manual',
  source: '我的',
  manual: true,
  ...extra,
});

/** 同一件事的两条重复消息 + 一条无关待办；完成/忽略按重复成批，删除只处理当前一条。 */
const board = () => {
  const tasks = [
    task(1, '同一件事', { status: 'candidate' }),
    task(2, '另一件事'),
    task(3, '同一件事'),
  ];
  return { tasks, order: [1, 2, 3] };
};

const recorder = () => {
  const calls = [];
  return {
    calls,
    call: async (endpointId, params) => {
      calls.push([endpointId, params]);
      return { ok: true, board: { marker: calls.length } };
    },
  };
};

test('只有完成与删除走分级确认，其余动作直接执行', () => {
  assert.equal(needsConfirm('done'), true);
  assert.equal(needsConfirm('delete'), true);
  assert.equal(needsConfirm(' DONE '), true);
  assert.equal(needsConfirm('dismiss'), false);
  assert.equal(needsConfirm('reopen'), false);
  assert.equal(needsConfirm('confirm'), false);
  assert.equal(needsConfirm(''), false);
  assert.equal(needsConfirm(undefined), false);
});

test('弹层与管理页对普通任务只要求勾选复选框', () => {
  const { tasks, order } = board();
  const done = batchConfirmPlan({ tasks, order, task: tasks[1], action: 'done' });
  assert.equal(done.plan.mode, 'checkbox');
  assert.equal(done.plan.important, false);
  assert.equal(done.plan.checkboxLabel, '确认完成这条待办');
  assert.deepEqual(done.importantIds, []);

  const remove = batchConfirmPlan({ tasks, order, task: tasks[1], action: 'delete' });
  assert.equal(remove.plan.mode, 'checkbox');
  assert.equal(remove.plan.checkboxLabel, '确认删除这条待办');
  assert.deepEqual(remove.batch.map((item) => item.id), [2]);
});

test('重要任务的完成与删除分别要求精确短语', () => {
  const important = task(9, '重要的事', { important: true });
  const done = batchConfirmPlan({ tasks: [important], order: [9], task: important, action: 'done' });
  assert.equal(done.plan.mode, 'phrase');
  assert.equal(done.plan.phrase, CONFIRM_PHRASE.done);
  assert.equal(done.plan.phrase, '我确认完成');

  const remove = batchConfirmPlan({ tasks: [important], order: [9], task: important, action: 'delete' });
  assert.equal(remove.plan.mode, 'phrase');
  assert.equal(remove.plan.phrase, '我确认删除');
});

test('旧 sidecar 没有 important 字段时按普通任务确认', () => {
  const plain = task(4, '旧数据');
  assert.equal(batchHasImportant([plain]), false);
  const { plan } = batchConfirmPlan({ tasks: [plain], order: [4], task: plain, action: 'done' });
  assert.equal(plan.mode, 'checkbox');
  assert.equal(plan.important, false);
  const prepared = confirmedRequests({ tasks: [plain], order: [4], task: plain, action: 'done', input: { checked: true } });
  assert.equal(prepared.ready, true);
  assert.deepEqual(prepared.requests, [{ id: '4', action: 'done' }]);
});

test('整批预检：批次里混入重要任务时整批都按短语确认', () => {
  const { tasks, order } = board();
  tasks[2].important = true; // 重复消息里只有一条被标记重要
  const { plan, batch, importantIds } = batchConfirmPlan({ tasks, order, task: tasks[0], action: 'done' });
  assert.deepEqual(batch.map((item) => item.id), [3, 1]);
  assert.equal(batchHasImportant(batch), true);
  assert.deepEqual(importantIds, [3]);
  assert.equal(plan.mode, 'phrase');
  assert.equal(plan.phrase, '我确认完成');
  // 只勾选复选框不够：批次里有重要任务，必须短语。
  assert.equal(confirmedRequests({ tasks, order, task: tasks[0], action: 'done', input: { checked: true } }).ready, false);
});

test('确认通过后整批每一条都带同一个 confirmText', () => {
  const { tasks, order } = board();
  tasks[2].important = true;
  const prepared = confirmedRequests({
    tasks,
    order,
    task: tasks[0],
    action: 'done',
    input: { typed: '我确认完成' },
  });
  assert.equal(prepared.ready, true);
  assert.equal(prepared.phrase, '我确认完成');
  assert.deepEqual(prepared.requests, [
    { id: '3', action: 'done', confirmText: '我确认完成' },
    { id: '1', action: 'done', confirmText: '我确认完成' },
  ]);

  const remove = confirmedRequests({
    tasks,
    order,
    task: tasks[2],
    action: 'delete',
    input: { typed: '我确认删除' },
  });
  assert.deepEqual(remove.requests, [{ id: '3', action: 'delete', confirmText: '我确认删除' }]);
});

test('普通批次保持旧请求形状，不带 confirmText', () => {
  const { tasks, order } = board();
  const prepared = confirmedRequests({ tasks, order, task: tasks[0], action: 'done', input: { checked: true } });
  assert.equal(prepared.phrase, '');
  assert.deepEqual(prepared.requests, [
    { id: '3', action: 'done' },
    { id: '1', action: 'done' },
  ]);
});

test('取消、未勾选或短语不匹配时不产生任何请求体', () => {
  const { tasks, order } = board();
  assert.deepEqual(confirmedRequests({ tasks, order, task: tasks[0], action: 'done', input: {} }).requests, []);
  assert.deepEqual(confirmedRequests({ tasks, order, task: tasks[0], action: 'done', input: { checked: false } }).requests, []);
  assert.deepEqual(confirmedRequests({ tasks, order, task: tasks[0], action: 'delete' }).requests, []);

  tasks[2].important = true;
  for (const typed of ['', '我确认', '我确认完成这条', '确认完成', '我确认删除']) {
    const prepared = confirmedRequests({ tasks, order, task: tasks[0], action: 'done', input: { typed } });
    assert.equal(prepared.ready, false, typed);
    assert.deepEqual(prepared.requests, [], typed);
  }
  // 完成与删除的短语不能互相替代。
  assert.deepEqual(
    confirmedRequests({ tasks, order, task: tasks[2], action: 'delete', input: { typed: '我确认完成' } }).requests,
    [],
  );
});

test('不需要确认的动作不会被分级确认拦下，也不会产生确认请求体', () => {
  const { tasks, order } = board();
  tasks[2].important = true;
  for (const action of ['dismiss', 'reopen', 'confirm']) {
    const prepared = confirmedRequests({ tasks, order, task: tasks[0], action, input: { checked: true } });
    assert.equal(prepared.ready, false, action);
    assert.equal(prepared.plan, null, action);
    assert.deepEqual(prepared.requests, [], action);
  }
});

test('取消时 runConfirmedAction 一个请求都不发', async () => {
  const { tasks, order } = board();
  const { calls, call } = recorder();
  const cancelled = await runConfirmedAction({ call, tasks, order, task: tasks[0], action: 'done', input: {} });
  assert.equal(cancelled.sent, false);
  assert.equal(cancelled.result, null);
  assert.deepEqual(calls, []);

  tasks[2].important = true;
  const mismatched = await runConfirmedAction({
    call,
    tasks,
    order,
    task: tasks[0],
    action: 'done',
    input: { typed: '我确认' },
  });
  assert.equal(mismatched.sent, false);
  assert.deepEqual(calls, []);

  const unchecked = await runConfirmedAction({ call, tasks, order, task: tasks[0], action: 'delete', input: { checked: false } });
  assert.equal(unchecked.sent, false);
  assert.deepEqual(calls, []);
});

test('确认通过后按批次逐条发请求，重要批次每条都带 confirmText', async () => {
  const { tasks, order } = board();
  tasks[2].important = true;
  const { calls, call } = recorder();
  const outcome = await runConfirmedAction({
    call,
    tasks,
    order,
    task: tasks[0],
    action: 'done',
    input: { typed: '我确认完成' },
  });

  assert.equal(outcome.sent, true);
  assert.deepEqual(calls, [
    ['tasks.action', { id: '3', action: 'done', confirmText: '我确认完成' }],
    ['tasks.action', { id: '1', action: 'done', confirmText: '我确认完成' }],
  ]);
  assert.deepEqual(outcome.result, { ok: true, board: { marker: 2 } });
});

test('管理页单条作用域：只预检当前任务，不把重复消息拉进批次', () => {
  const { tasks, order } = board();
  tasks[2].important = true; // 重复消息是重要任务，但管理页只处理当前这一条
  const single = confirmedRequests({ task: tasks[0], action: 'done', input: { checked: true }, batch: [tasks[0]] });
  assert.deepEqual(single.batch.map((item) => item.id), [1]);
  assert.deepEqual(single.importantIds, []);
  assert.equal(single.plan.mode, 'checkbox');
  assert.equal(single.ready, true);
  assert.deepEqual(single.requests, [{ id: '1', action: 'done' }]);

  // 同一块看板按成批作用域（弹层）会升级成短语，两者互不影响。
  const batched = confirmedRequests({ tasks, order, task: tasks[0], action: 'done', input: { checked: true } });
  assert.equal(batched.plan.mode, 'phrase');
  assert.equal(batched.ready, false);
  assert.deepEqual(batched.requests, []);
});

test('管理页单条重要任务：只发一条带 confirmText 的请求，取消仍然零请求', async () => {
  const { tasks } = board();
  tasks[0].important = true;
  const { calls, call } = recorder();

  const cancelled = await runConfirmedAction({ call, task: tasks[0], action: 'done', input: { checked: true }, batch: [tasks[0]] });
  assert.equal(cancelled.sent, false);
  assert.deepEqual(calls, []);

  const outcome = await runConfirmedAction({
    call,
    task: tasks[0],
    action: 'done',
    input: { typed: '我确认完成' },
    batch: [tasks[0]],
  });
  assert.equal(outcome.sent, true);
  assert.deepEqual(calls, [['tasks.action', { id: '1', action: 'done', confirmText: '我确认完成' }]]);
  assert.deepEqual(outcome.result, { ok: true, board: { marker: 1 } });
});

test('服务端 409 confirmationRequired 能从各种响应形状里认出来', () => {
  const payload = {
    ok: false,
    confirmationRequired: true,
    expectedConfirmation: '我确认完成',
    error: '这条待办已标记为重要，done 前请先输入「我确认完成」确认',
  };
  assert.deepEqual(confirmationFailure(payload), {
    confirmationRequired: true,
    expected: '我确认完成',
    message: payload.error,
  });
  // 宿主抛错并把响应体挂在字段上。
  const wrapped = new Error('409');
  wrapped.payload = payload;
  assert.equal(confirmationFailure(wrapped)?.expected, '我确认完成');
  assert.equal(confirmationFailure({ data: payload })?.expected, '我确认完成');
  assert.equal(confirmationFailure({ response: { body: payload } })?.expected, '我确认完成');
  // 宿主只透出 JSON 字符串或纯文案。
  assert.equal(confirmationFailure(JSON.stringify(payload))?.expected, '我确认完成');
  assert.equal(confirmationFailure(payload.error)?.expected, '我确认完成');
  // 与确认无关的失败不算确认要求。
  assert.equal(confirmationFailure(new Error('任务 ID 无效')), null);
  assert.equal(confirmationFailure({ ok: false, error: '任务 ID 无效' }), null);
  assert.equal(confirmationFailure(null), null);
  assert.equal(confirmationFailure(undefined), null);
});

test('409 confirmationRequired 不会被吞掉，提示文案可理解', () => {
  const payload = {
    ok: false,
    confirmationRequired: true,
    expectedConfirmation: '我确认删除',
    error: '这条待办已标记为重要，delete 前请先输入「我确认删除」确认',
  };
  assert.equal(actionFailure(payload), payload);
  const text = actionErrorText(payload, { action: 'delete' });
  assert.match(text, /需要重新确认/);
  assert.match(text, /我确认删除/);

  // 响应体被宿主直接 resolve 回来时也要当失败处理。
  assert.equal(actionFailure({ ok: false, error: '任务 ID 无效' })?.error, '任务 ID 无效');
  // 什么都没变（没有 error 字段）不算失败，避免误报。
  assert.equal(actionFailure({ ok: false, result: { ok: false }, board: {} }), null);
  assert.equal(actionFailure(null), null);
  assert.equal(actionFailure({ ok: true, board: {} }), null);
});

test('普通失败沿用原始文案，确认短语按动作补全', () => {
  assert.equal(actionErrorText(new Error('任务 ID 无效'), { action: 'done' }), '任务 ID 无效');
  assert.equal(actionErrorText('读取失败'), '读取失败');
  assert.equal(actionErrorText({ ok: false, error: '任务不存在' }), '任务不存在');
  assert.equal(actionErrorText({ ok: false, result: { ok: false } }), '操作未完成');
  assert.equal(actionErrorText(null), '操作失败');
  // 没有 expectedConfirmation 时按动作取固定短语。
  const bare = { ok: false, confirmationRequired: true };
  assert.equal(actionErrorText(bare, { action: 'delete' }), '需要重新确认：这条待办已标记为重要，请先输入「我确认删除」再试');
  assert.equal(actionErrorText(bare, { action: 'done' }), '需要重新确认：这条待办已标记为重要，请先输入「我确认完成」再试');
});
