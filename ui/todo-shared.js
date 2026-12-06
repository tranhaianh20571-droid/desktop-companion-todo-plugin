/** 弹层与藤蔓入口共用的数据访问和看板规则；本模块不接触 DOM。 */

export const SOURCE = Object.freeze({
  chaoxing: { label: '学习通', cls: 'chaoxing' },
  dingtalk: { label: '钉钉', cls: 'dingtalk' },
  qq: { label: 'QQ', cls: 'qq' },
  wechat: { label: '微信', cls: 'wechat' },
  manual: { label: '我的', cls: 'my' },
  system: { label: '系统', cls: 'manual' },
});

export const TONE_LABEL = Object.freeze({ overdue: '逾期', urgent: '紧急', pinned: '置顶' });

export const toneOf = (task) => (
  task.overdue ? 'overdue' : task.urgent ? 'urgent' : task.pinned ? 'pinned' : 'calm'
);

export const errorText = (error) => (error instanceof Error ? error.message : error);

export function createRpc({ invoke, token }) {
  const call = async (endpointId, params = {}) => {
    if (typeof invoke !== 'function') throw new Error('插件桥接不可用');
    return invoke('plugin_rpc', {
      token,
      method: 'sidecar.call',
      params: { endpointId, params },
    });
  };
  return { call, invoke, token };
}

export function activeTasks(tasks) {
  return tasks.filter((task) => task.status === 'open' || task.status === 'candidate');
}

export function orderedActive(tasks, order) {
  const active = activeTasks(tasks);
  const byId = new Map(active.map((task) => [task.id, task]));
  const seen = new Set();
  const result = [];
  order.forEach((id) => {
    const task = byId.get(id);
    if (task && !seen.has(id)) {
      seen.add(id);
      result.push(task);
    }
  });
  active.forEach((task) => {
    if (!seen.has(task.id)) result.push(task);
  });
  return result;
}

/** 待确认直接并入待办；同标题、同截止日的重复消息只显示一条。 */
export function duplicateKey(task) {
  const title = String(task.title || '').replace(/\s+/g, '').toLowerCase();
  return title ? `${title}|${String(task.deadlineRaw || '').slice(0, 10)}` : `#${task.id}`;
}

// 置顶状态优先于确认状态：否则一条未置顶的已确认消息会把同组里的置顶候选
// 顶成隐藏项，藤蔓就会丢失图钉、置顶计数和拖动下界。同级时再优先已确认。
const representativeRank = (task) => (task.pinned ? 2 : 0) + (task.status === 'open' ? 1 : 0);

export function todoGroups(tasks, order) {
  const groups = new Map();
  orderedActive(tasks, order).forEach((task) => {
    const key = duplicateKey(task);
    const group = groups.get(key);
    if (!group) groups.set(key, [task]);
    else if (representativeRank(task) > representativeRank(group[0])) group.unshift(task);
    else group.push(task);
  });
  return [...groups.values()];
}

export const todoTasks = (tasks, order) => todoGroups(tasks, order).map((group) => group[0]);

export function sameTodo(tasks, order, task) {
  return todoGroups(tasks, order).find((group) => group.some((item) => item.id === task.id)) || [task];
}

export function sourceMeta(task) {
  const key = String(task.sourceKey || '').toLowerCase();
  const fallback = String(task.source || '').split(' · ')[0] || '其他';
  return { ...(SOURCE[key] || { label: fallback, cls: 'manual' }), key, full: task.source || fallback };
}

export const dueText = (task) => (
  task.deadline ? String(task.deadline).replace(/\s*(截止|已过)$/, '') : ''
);

/**
 * 两个视图共用的看板仓库。调用方只提供 RPC 和变更回调，窗口生命周期、详情、
 * 拖动等视图状态仍由各自页面负责。
 */
export function createBoardStore({ call, onChange = () => {}, onFirstBoard = () => {} }) {
  let board = null;
  let tasks = [];
  let order = [];
  let loading = true;
  let error = '';
  let firstBoard = true;
  let generation = 0;

  const emit = () => onChange({ board, tasks, order, loading, error });

  const applyBoard = (nextBoard) => {
    // 操作接口返回的看板比任何更早发出的读取更新；先让在途加载/静默刷新失效，
    // 避免它们随后到达并把页面回退到旧快照。
    generation += 1;
    board = nextBoard;
    tasks = Array.isArray(nextBoard && nextBoard.tasks) ? nextBoard.tasks : [];
    order = activeTasks(tasks).map((task) => task.id);
    loading = false;
    error = '';
    const isFirst = firstBoard;
    firstBoard = false;
    emit();
    if (isFirst) onFirstBoard();
  };

  const load = async (force = false) => {
    const request = ++generation;
    loading = true;
    error = '';
    emit();
    try {
      if (force) {
        try { await call('snapshot.refresh'); } catch (_) { /* 仍读旧快照 */ }
        if (request !== generation) return;
      }
      const nextBoard = await call('tasks.list');
      if (request !== generation) return;
      applyBoard(nextBoard);
    } catch (loadError) {
      if (request !== generation) return;
      loading = false;
      error = `读取待办失败：${errorText(loadError)}`;
      emit();
    }
  };

  const refreshIfIdle = async ({ visible = true, blocked = false } = {}) => {
    if (!visible || blocked || !board || loading) return false;
    const request = ++generation;
    try {
      const nextBoard = await call('tasks.list');
      if (request !== generation) return false;
      applyBoard(nextBoard);
      return true;
    } catch (_) {
      // 静默刷新失败时保留当前看板，等下一次可见/聚焦或手动重试。
      return false;
    }
  };

  const setOrder = (nextOrder) => {
    order = [...nextOrder];
    emit();
  };

  return {
    applyBoard,
    load,
    refreshIfIdle,
    setOrder,
    get board() { return board; },
    get tasks() { return tasks; },
    get order() { return order; },
    get loading() { return loading; },
    get error() { return error; },
  };
}
