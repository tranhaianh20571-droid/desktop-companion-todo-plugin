import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createRpc,
  createBoardStore,
  todoTasks,
  todoGroups,
  sameTodo,
  sourceMeta,
  dueText,
} from '../../ui/todo-shared.js';

const task = (id, title, extra = {}) => ({
  id,
  title,
  status: 'open',
  deadlineRaw: '',
  sourceKey: 'manual',
  source: '我的',
  ...extra,
});

test('共享看板规则保留手动顺序、追加新任务并过滤终态', () => {
  const tasks = [
    task(1, '甲'),
    task(2, '乙'),
    task(3, '丙'),
    task(4, '丁', { status: 'done' }),
  ];
  assert.deepEqual(todoTasks(tasks, [3, 1]).map((item) => item.id), [3, 1, 2]);
  assert.deepEqual(todoTasks(tasks, [1, 1, 3]).map((item) => item.id), [1, 3, 2]);
});

test('同标题同截止的去重分组让已确认任务优先，且不改变组顺序', () => {
  const tasks = [
    task(1, ' 同一件事 ', { status: 'candidate', deadlineRaw: '2026-12-05T10:00:00' }),
    task(2, '另一件事'),
    task(3, '同一件事', { deadlineRaw: '2026-12-05T18:00:00' }),
  ];
  const groups = todoGroups(tasks, [1, 2, 3]);
  assert.deepEqual(groups.map((group) => group.map((item) => item.id)), [[3, 1], [2]]);
  assert.deepEqual(todoTasks(tasks, [1, 2, 3]).map((item) => item.id), [3, 2]);
  assert.deepEqual(sameTodo(tasks, [1, 2, 3], tasks[0]).map((item) => item.id), [3, 1]);
});

test('重复分组优先保留置顶任务，不被同标题的未置顶已确认任务顶掉', () => {
  const tasks = [
    task(1, '同一件事', {
      status: 'candidate',
      pinned: true,
      deadlineRaw: '2026-12-05T23:59:00',
    }),
    task(2, '同一件事', { deadlineRaw: '2026-12-05T23:59:00' }),
  ];
  assert.deepEqual(todoGroups(tasks, [1, 2]).map((group) => group.map((item) => item.id)), [[1, 2]]);
  assert.deepEqual(todoTasks(tasks, [1, 2]).map((item) => item.id), [1]);
  assert.equal(todoTasks(tasks, [2, 1])[0].pinned, true);
});

test('来源与截止文案沿用弹层规则', () => {
  assert.equal(sourceMeta(task(1, '甲', { sourceKey: 'dingtalk', source: '钉钉 · 项目群' })).label, '钉钉');
  assert.equal(sourceMeta(task(1, '甲', { sourceKey: 'unknown', source: '邮件 · 收件箱' })).label, '邮件');
  assert.equal(dueText(task(1, '甲', { deadline: '12/05 18:00 截止' })), '12/05 18:00');
  assert.equal(dueText(task(1, '甲')), '');
});

test('RPC 封装使用 sidecar.call 并带上当前窗口令牌', async () => {
  const calls = [];
  const rpc = createRpc({
    token: 'window-token',
    invoke: async (...args) => { calls.push(args); return { ok: true }; },
  });
  assert.deepEqual(await rpc.call('tasks.list'), { ok: true });
  assert.deepEqual(calls, [[
    'plugin_rpc',
    {
      token: 'window-token',
      method: 'sidecar.call',
      params: { endpointId: 'tasks.list', params: {} },
    },
  ]]);
});

test('看板加载、强制刷新和静默刷新都通过同一数据入口', async () => {
  const calls = [];
  const changes = [];
  let firstBoard = 0;
  const store = createBoardStore({
    call: async (endpointId) => {
      calls.push(endpointId);
      return { ok: true, writable: true, tasks: [task(calls.length, `任务${calls.length}`)] };
    },
    onChange: (snapshot) => changes.push(snapshot),
    onFirstBoard: () => { firstBoard += 1; },
  });

  await store.load();
  assert.deepEqual(calls, ['tasks.list']);
  assert.equal(store.tasks[0].title, '任务1');
  assert.equal(firstBoard, 1);

  await store.load(true);
  assert.deepEqual(calls, ['tasks.list', 'snapshot.refresh', 'tasks.list']);
  assert.equal(store.tasks[0].title, '任务3');

  const before = calls.length;
  assert.equal(await store.refreshIfIdle({ visible: false }), false);
  assert.equal(await store.refreshIfIdle({ blocked: true }), false);
  assert.equal(calls.length, before);
  assert.equal(await store.refreshIfIdle(), true);
  assert.equal(calls.length, before + 1);
  assert.equal(store.tasks[0].title, '任务4');
  assert.equal(firstBoard, 1);
  assert.ok(changes.length >= 4);
});

test('静默刷新失败保留当前看板', async () => {
  let fail = false;
  const store = createBoardStore({
    call: async () => {
      if (fail) throw new Error('offline');
      return { ok: true, writable: false, tasks: [task(1, '旧快照')] };
    },
  });
  await store.load();
  const board = store.board;
  fail = true;
  assert.equal(await store.refreshIfIdle(), false);
  assert.equal(store.board, board);
  assert.equal(store.tasks[0].title, '旧快照');
  assert.equal(store.error, '');
});

test('较早的加载结果不会覆盖较新的加载结果', async () => {
  const pending = [];
  const store = createBoardStore({
    call: () => new Promise((resolve) => pending.push(resolve)),
  });
  const first = store.load();
  const second = store.load();
  pending[1]({ ok: true, writable: true, tasks: [task(2, '新结果')] });
  await second;
  pending[0]({ ok: true, writable: true, tasks: [task(1, '旧结果')] });
  await first;
  assert.equal(store.tasks[0].title, '新结果');
});

test('操作后应用的看板会使在途静默刷新失效', async () => {
  let resolveRefresh;
  let refreshing = false;
  const store = createBoardStore({
    call: async () => {
      if (refreshing) return new Promise((resolve) => { resolveRefresh = resolve; });
      return { ok: true, writable: true, tasks: [task(1, '旧看板')] };
    },
  });
  await store.load();
  refreshing = true;
  const refresh = store.refreshIfIdle();
  store.applyBoard({ ok: true, writable: true, tasks: [task(2, '操作后的新看板')] });
  resolveRefresh({ ok: true, writable: true, tasks: [task(1, '过期响应')] });
  await refresh;
  assert.equal(store.tasks[0].title, '操作后的新看板');
});

test('操作后应用的看板会使在途加载失效', async () => {
  let resolveLoad;
  let loading = false;
  const store = createBoardStore({
    call: () => {
      if (loading) return new Promise((resolve) => { resolveLoad = resolve; });
      return Promise.resolve({ ok: true, writable: true, tasks: [] });
    },
  });
  await store.load();
  loading = true;
  const pending = store.load();
  store.applyBoard({ ok: true, writable: true, tasks: [task(3, '操作后的新看板')] });
  resolveLoad({ ok: true, writable: true, tasks: [task(1, '过期加载')] });
  await pending;
  assert.equal(store.tasks[0].title, '操作后的新看板');
});
