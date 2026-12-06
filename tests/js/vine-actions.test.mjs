import test from 'node:test';
import assert from 'node:assert/strict';

import {
  cardMenuItems,
  actionBatch,
  actionPayload,
  batchNeedsConfirmText,
  runTaskAction,
  reopenTasks,
  setPinned,
  setImportant,
  editSnapshot,
  updatePayload,
  updateTask,
  undoTaskUpdate,
  createPayload,
  createTask,
  reorderTasks,
  TASK_ACTION_CONFIRM_REQUIRED_ERROR,
} from '../../ui/task-actions.js';
import { confirmPlan, confirmText } from '../../ui/vine/confirm.js';

const task = (id, title, extra = {}) => ({
  id,
  title,
  status: 'open',
  deadlineRaw: '',
  sourceKey: 'manual',
  source: '我的',
  manual: true,
  ...extra,
});

test('只读卡片菜单只保留详情，修改入口全部隐藏', () => {
  assert.deepEqual(cardMenuItems(task(1, '甲'), { writable: false }).map((item) => item.id), [
    'detail',
  ]);
});

test('可写卡片菜单按来源提供编辑/删除或忽略，并带置顶与重要状态', () => {
  assert.deepEqual(cardMenuItems(task(1, '甲'), { writable: true }).map((item) => item.id), [
    'detail',
    'done',
    'pin',
    'important',
    'separator',
    'edit',
    'delete',
  ]);
  assert.equal(cardMenuItems(task(1, '甲', { pinned: true }), { writable: true })[2].label, '取消置顶');
  assert.equal(cardMenuItems(task(1, '甲'), { writable: true })[3].label, '标记重要');
  assert.equal(cardMenuItems(task(1, '甲', { important: true }), { writable: true })[3].label, '取消重要');

  assert.deepEqual(
    cardMenuItems(task(2, '乙', { manual: false, sourceKey: 'dingtalk', source: '钉钉 · 项目群' }), { writable: true })
      .map((item) => item.id),
    ['detail', 'done', 'pin', 'important', 'separator', 'ignore'],
  );
});

test('重要标记是独立入口，不改变置顶与完成入口的语义', () => {
  const items = cardMenuItems(task(3, '丙', { important: true, pinned: true, urgent: true }), { writable: true });
  assert.equal(items.find((item) => item.id === 'important').label, '取消重要');
  assert.equal(items.find((item) => item.id === 'pin').label, '取消置顶');
  assert.equal(items.find((item) => item.id === 'done').label, '完成');
});

test('完成和忽略按重复待办成批处理，删除只处理当前卡片', () => {
  const tasks = [
    task(1, '同一件事', { status: 'candidate', deadlineRaw: '2026-12-05T10:00:00' }),
    task(2, '另一件事'),
    task(3, '同一件事', { deadlineRaw: '2026-12-05T18:00:00' }),
  ];
  const order = [1, 2, 3];
  assert.deepEqual(actionBatch(tasks, order, tasks[0], 'done').map((item) => item.id), [3, 1]);
  assert.deepEqual(actionBatch(tasks, order, tasks[0], 'dismiss').map((item) => item.id), [3, 1]);
  assert.deepEqual(actionBatch(tasks, order, tasks[0], 'delete').map((item) => item.id), [1]);
});

test('tasks.action 只在有确认短语时才带 confirmText', () => {
  assert.deepEqual(actionPayload(7, 'done'), { id: '7', action: 'done' });
  assert.deepEqual(actionPayload(7, 'delete', ''), { id: '7', action: 'delete' });
  assert.deepEqual(actionPayload(7, 'done', '我确认完成'), {
    id: '7',
    action: 'done',
    confirmText: '我确认完成',
  });
  assert.deepEqual(actionPayload(7, 'delete', '我确认删除'), {
    id: '7',
    action: 'delete',
    confirmText: '我确认删除',
  });
});

test('批量动作逐条调用同一个侧车端点，并返回最后一块看板', async () => {
  const calls = [];
  const tasks = [
    task(1, '同一件事', { status: 'candidate' }),
    task(2, '同一件事'),
  ];
  const result = await runTaskAction({
    call: async (endpointId, params) => {
      calls.push([endpointId, params]);
      return { ok: true, board: { marker: calls.length } };
    },
    tasks,
    order: [1, 2],
    task: tasks[0],
    action: 'done',
  });

  assert.deepEqual(calls, [
    ['tasks.action', { id: '2', action: 'done' }],
    ['tasks.action', { id: '1', action: 'done' }],
  ]);
  assert.deepEqual(result.batch.map((item) => item.id), [2, 1]);
  assert.deepEqual(result.result, { ok: true, board: { marker: 2 } });
});

test('重要任务的完成与删除把确认短语带给批次里的每一条', async () => {
  const calls = [];
  const tasks = [
    task(1, '同一件事', { status: 'candidate', important: true }),
    task(2, '同一件事', { important: true }),
  ];
  await runTaskAction({
    call: async (endpointId, params) => {
      calls.push([endpointId, params]);
      return { ok: true, board: { marker: calls.length } };
    },
    tasks,
    order: [1, 2],
    task: tasks[0],
    action: 'done',
    confirmText: '我确认完成',
  });
  await runTaskAction({
    call: async (endpointId, params) => {
      calls.push([endpointId, params]);
      return { ok: true, board: { marker: calls.length } };
    },
    tasks,
    order: [1, 2],
    task: tasks[0],
    action: 'delete',
    confirmText: '我确认删除',
  });

  assert.deepEqual(calls, [
    ['tasks.action', { id: '2', action: 'done', confirmText: '我确认完成' }],
    ['tasks.action', { id: '1', action: 'done', confirmText: '我确认完成' }],
    ['tasks.action', { id: '1', action: 'delete', confirmText: '我确认删除' }],
  ]);
});

test('混合批次缺少确认短语时预检失败：一条请求都不发', async () => {
  const calls = [];
  const tasks = [
    // 代表卡片是普通任务，批次里却藏着一条重要任务。
    task(1, '同一件事', { status: 'candidate' }),
    task(2, '同一件事', { important: true }),
  ];
  const call = async (endpointId, params) => {
    calls.push([endpointId, params]);
    return { ok: true, board: { marker: calls.length } };
  };

  assert.equal(batchNeedsConfirmText(actionBatch(tasks, [1, 2], tasks[0], 'done'), 'done'), true);
  await assert.rejects(
    () => runTaskAction({ call, tasks, order: [1, 2], task: tasks[0], action: 'done' }),
    (error) => error instanceof Error && error.message === TASK_ACTION_CONFIRM_REQUIRED_ERROR,
  );
  // 预检在任何请求之前失败，批次不会出现「前半已完成、后半还在」的半完成状态。
  assert.deepEqual(calls, []);

  // 只有空白短语的确认同样不算确认。
  await assert.rejects(
    () => runTaskAction({
      call, tasks, order: [1, 2], task: tasks[0], action: 'done', confirmText: '   ',
    }),
    (error) => error instanceof Error && error.message === TASK_ACTION_CONFIRM_REQUIRED_ERROR,
  );
  assert.deepEqual(calls, []);
});

test('混合批次带确认短语时逐条提交，并给批次里的每一条都带上短语', async () => {
  const calls = [];
  const tasks = [
    task(1, '同一件事', { status: 'candidate' }),
    task(2, '同一件事', { important: true }),
  ];
  const result = await runTaskAction({
    call: async (endpointId, params) => {
      calls.push([endpointId, params]);
      return { ok: true, board: { marker: calls.length } };
    },
    tasks,
    order: [1, 2],
    task: tasks[0],
    action: 'done',
    confirmText: '我确认完成',
  });

  assert.deepEqual(calls, [
    ['tasks.action', { id: '2', action: 'done', confirmText: '我确认完成' }],
    ['tasks.action', { id: '1', action: 'done', confirmText: '我确认完成' }],
  ]);
  assert.deepEqual(result.batch.map((item) => item.id), [2, 1]);
});

test('全部普通与全部重要的批次：普通批次无需短语，重要批次必须带短语', async () => {
  const calls = [];
  const call = async (endpointId, params) => {
    calls.push([endpointId, params]);
    return { ok: true, board: { marker: calls.length } };
  };
  const plain = [task(1, '同一件事', { status: 'candidate' }), task(2, '同一件事')];
  const important = [
    task(3, '另一件事', { status: 'candidate', important: true }),
    task(4, '另一件事', { important: true }),
  ];

  assert.equal(batchNeedsConfirmText(actionBatch(plain, [1, 2], plain[0], 'done'), 'done'), false);
  await runTaskAction({ call, tasks: plain, order: [1, 2], task: plain[0], action: 'done' });
  assert.deepEqual(calls, [
    ['tasks.action', { id: '2', action: 'done' }],
    ['tasks.action', { id: '1', action: 'done' }],
  ]);

  assert.equal(batchNeedsConfirmText(actionBatch(important, [3, 4], important[0], 'done'), 'done'), true);
  await assert.rejects(
    () => runTaskAction({
      call, tasks: important, order: [3, 4], task: important[0], action: 'done',
    }),
    (error) => error instanceof Error && error.message === TASK_ACTION_CONFIRM_REQUIRED_ERROR,
  );
  assert.equal(calls.length, 2);

  await runTaskAction({
    call,
    tasks: important,
    order: [3, 4],
    task: important[0],
    action: 'done',
    confirmText: '我确认完成',
  });
  assert.deepEqual(calls.slice(2), [
    ['tasks.action', { id: '4', action: 'done', confirmText: '我确认完成' }],
    ['tasks.action', { id: '3', action: 'done', confirmText: '我确认完成' }],
  ]);
});

test('删除仍只处理当前卡片：批次里的重要兄弟不会连带要求短语', async () => {
  const calls = [];
  const tasks = [
    task(1, '同一件事', { status: 'candidate' }),
    task(2, '同一件事', { important: true }),
  ];
  const batch = actionBatch(tasks, [1, 2], tasks[0], 'delete');
  assert.deepEqual(batch.map((item) => item.id), [1]);
  // 删除不是批量动作，预检不拦截它；侧车自己会对重要任务要求短语。
  assert.equal(batchNeedsConfirmText(batch, 'delete'), false);

  await runTaskAction({
    call: async (endpointId, params) => {
      calls.push([endpointId, params]);
      return { ok: true, board: { marker: calls.length } };
    },
    tasks,
    order: [1, 2],
    task: tasks[0],
    action: 'delete',
  });
  assert.deepEqual(calls, [['tasks.action', { id: '1', action: 'delete' }]]);
});

test('藤蔓确认计划基于整批任务：批次含重要任务就改用短语确认', async () => {
  const tasks = [
    task(1, '同一件事', { status: 'candidate' }),
    task(2, '同一件事', { important: true }),
  ];
  const plainBatch = actionBatch(tasks, [1, 2], tasks[0], 'done');
  // 代表卡片不重要的批次，同样要按整批升级成短语确认。
  const mixed = confirmPlan(tasks[0], 'done', plainBatch);
  assert.equal(mixed.important, true);
  assert.equal(mixed.mode, 'phrase');
  assert.equal(confirmText(mixed, { typed: '我确认完成' }), '我确认完成');

  const allPlain = confirmPlan(tasks[0], 'done', [tasks[0], task(3, '同一件事')]);
  assert.equal(allPlain.mode, 'checkbox');
  assert.equal(confirmText(allPlain, { checked: true }), '');

  const allImportant = confirmPlan(tasks[1], 'done', [tasks[1], task(4, '同一件事', { important: true })]);
  assert.equal(allImportant.mode, 'phrase');
});

test('撤销完成逐条重新打开批次里的待办', async () => {
  const calls = [];
  const result = await reopenTasks({
    call: async (endpointId, params) => {
      calls.push([endpointId, params]);
      return { ok: true, board: { marker: calls.length } };
    },
    ids: [3, 1],
  });

  assert.deepEqual(calls, [
    ['tasks.action', { id: '3', action: 'reopen' }],
    ['tasks.action', { id: '1', action: 'reopen' }],
  ]);
  assert.deepEqual(result, { ok: true, board: { marker: 2 } });
});

test('置顶与取消置顶使用 tasks.pin，并保留其余任务字段不变', async () => {
  const calls = [];
  const current = task(7, '甲', { pinned: true });
  const result = await setPinned({
    call: async (...args) => { calls.push(args); return { ok: true }; },
    task: current,
    pinned: false,
  });

  assert.deepEqual(calls, [[
    'tasks.pin',
    { taskId: 7, pinned: false },
  ]]);
  assert.deepEqual(result, { ok: true });
});

test('标记重要与取消重要使用 tasks.important 并带上看板', async () => {
  const calls = [];
  const current = task(8, '乙');
  const marked = await setImportant({
    call: async (...args) => {
      calls.push(args);
      return { ok: true, taskId: 8, important: true, board: { marker: 1 } };
    },
    task: current,
    important: true,
  });
  await setImportant({
    call: async (...args) => {
      calls.push(args);
      return { ok: true, taskId: 8, important: false, board: { marker: 2 } };
    },
    task: { ...current, important: true },
    important: false,
  });

  assert.deepEqual(calls, [
    ['tasks.important', { taskId: 8, important: true }],
    ['tasks.important', { taskId: 8, important: false }],
  ]);
  assert.deepEqual(marked, { ok: true, taskId: 8, important: true, board: { marker: 1 } });
});

test('新建待办沿用弹层的 tasks.create 参数、请求编号和去空格规则', async () => {
  const draft = { title: '  买打印纸  ', deadline: '2026-12-06T23:59:00', note: '  A4 70g  ' };
  assert.deepEqual(createPayload(draft, 'request-8'), {
    summary: '买打印纸',
    deadline: '2026-12-06T23:59:00',
    note: 'A4 70g',
    requestId: 'request-8',
  });

  const calls = [];
  const result = await createTask({
    call: async (...args) => { calls.push(args); return { ok: true, taskId: 9 }; },
    draft,
    requestId: 'request-8',
  });
  assert.deepEqual(calls, [[
    'tasks.create',
    {
      summary: '买打印纸',
      deadline: '2026-12-06T23:59:00',
      note: 'A4 70g',
      requestId: 'request-8',
    },
  ]]);
  assert.deepEqual(result, { ok: true, taskId: 9 });
});

test('拖动保存把完整任务顺序交给 tasks.reorder', async () => {
  const calls = [];
  const result = await reorderTasks({
    call: async (...args) => { calls.push(args); return { ok: true, board: { marker: 1 } }; },
    taskIds: [2, 1, 3],
  });
  assert.deepEqual(calls, [['tasks.reorder', { taskIds: [2, 1, 3] }]]);
  assert.deepEqual(result, { ok: true, board: { marker: 1 } });
});

test('编辑快照与保存/撤销参数沿用弹层的字段和截止时间规则', async () => {
  const current = task(9, '旧标题', {
    deadlineRaw: '2026-12-05T23:59:00',
    action: '旧备注',
  });
  assert.deepEqual(editSnapshot(current), {
    summary: '旧标题',
    deadline: '2026-12-05T23:59:00',
    note: '旧备注',
  });
  assert.deepEqual(updatePayload(9, {
    title: '  新标题  ',
    deadline: '2026-12-06T23:59:00',
    note: '  新备注  ',
  }), {
    taskId: 9,
    summary: '新标题',
    deadline: '2026-12-06T23:59:00',
    note: '新备注',
  });

  const calls = [];
  await updateTask({
    call: async (...args) => { calls.push(args); return { ok: true }; },
    taskId: 9,
    draft: { title: '新标题', deadline: '', note: '' },
  });
  await undoTaskUpdate({
    call: async (...args) => { calls.push(args); return { ok: true }; },
    taskId: 9,
    previous: editSnapshot(current),
  });
  assert.deepEqual(calls, [
    ['tasks.update', { taskId: 9, summary: '新标题', deadline: '', note: '' }],
    ['tasks.update', {
      taskId: 9,
      summary: '旧标题',
      deadline: '2026-12-05T23:59:00',
      note: '旧备注',
    }],
  ]);
});
