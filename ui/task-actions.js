/** 弹层与藤蔓卡片共用的侧车动作规则；本模块不接触 DOM。 */

import { sameTodo } from './todo-shared.js';

export const isWritableBoard = (board) => !!board?.writable;

export const TASK_DETAILS_CAPABILITY_ERROR = '当前 sidecar 版本过旧，不支持多行 Details，请升级插件后重试';
export const supportsTaskDetails = (board) => board?.capabilities?.taskDetails === true;
export const supportsTaskSources = (board) => board?.capabilities?.taskSources === true;

export const detailsFromTask = (task) => {
  const value = task?.details;
  const entries = Array.isArray(value) ? value : (typeof value === 'string' ? [value] : []);
  return entries.filter((item) => typeof item === 'string').join('\n');
};

export const detailsPayload = (value) => {
  if (Array.isArray(value)) return value;
  const text = String(value ?? '');
  return text === '' ? [] : [text];
};

/** 只读时只看详情；可写时按来源沿用弹层的编辑/删除或忽略入口。 */
export function cardMenuItems(task, { writable = false } = {}) {
  const items = [{ id: 'detail', label: '详情', icon: 'chevron-right' }];
  if (!writable) return items;
  items.push(
    { id: 'done', label: '完成', icon: 'check', primary: true },
    { id: 'pin', label: task.pinned ? '取消置顶' : '置顶', icon: 'pin' },
    { id: 'important', label: task.important ? '取消重要' : '标记重要', icon: 'star' },
    { id: 'separator', separator: true },
  );
  if (task.manual) {
    items.push(
      { id: 'edit', label: '编辑', icon: 'edit' },
      { id: 'delete', label: '删除', icon: 'trash', danger: true },
    );
  } else {
    items.push({ id: 'ignore', label: '忽略', icon: 'ban' });
  }
  return items;
}

/** 完成/忽略要连同同标题同截止的重复消息一起处理，避免完成一只又冒出一只。 */
export const actionBatch = (tasks, order, task, action) => (
  action === 'done' || action === 'dismiss' ? sameTodo(tasks, order, task) : [task]
);

/** tasks.action 的请求体；只有分级确认短语存在时才带 confirmText。 */
export const actionPayload = (taskId, action, confirmText = '') => {
  const payload = { id: String(taskId), action };
  const phrase = String(confirmText || '');
  if (phrase) payload.confirmText = phrase;
  return payload;
};

/** 批次里有重要任务时侧车会要求确认短语；缺短语就发请求会得到「半完成」的批次。 */
export const TASK_ACTION_CONFIRM_REQUIRED_ERROR = '这批待办里有重要任务，完成前必须先输入确认短语';

/** 完成动作按整批判断：代表卡片不重要的批次里也可能藏着重要任务。 */
export const batchNeedsConfirmText = (batch, action) => (
  action === 'done' && batch.some((item) => item?.important === true)
);

export async function runTaskAction({ call, tasks, order, task, action, confirmText = '' }) {
  const batch = actionBatch(tasks, order, task, action);
  // 预检必须发生在第一条请求之前：批次里任一条是重要任务而没有确认短语时，
  // 侧车会在中途拒绝，批次前半已经完成、后半却仍留在看板上。
  if (batchNeedsConfirmText(batch, action) && !String(confirmText || '').trim()) {
    throw new Error(TASK_ACTION_CONFIRM_REQUIRED_ERROR);
  }
  let result = null;
  for (const item of batch) {
    result = await call('tasks.action', actionPayload(item.id, action, confirmText));
  }
  return { batch, result };
}

export async function reopenTasks({ call, ids }) {
  let result = null;
  for (const id of ids) {
    result = await call('tasks.action', { id: String(id), action: 'reopen' });
  }
  return result;
}

export const setPinned = ({ call, task, pinned }) => (
  call('tasks.pin', { taskId: task.id, pinned: !!pinned })
);

/** 重要标记走独立端点，不改动 urgent/overdue 的 tone 语义。 */
export const setImportant = ({ call, task, important }) => (
  call('tasks.important', { taskId: task.id, important: !!important })
);

export const editSnapshot = (task) => ({
  summary: task.title,
  deadline: task.deadlineRaw || '',
  note: task.action || '',
});

/** 藤蔓编辑快照：旧任务没有 Details 时先把 Action 回退到编辑区。 */
export const editDetailsSnapshot = (task) => ({
  ...editSnapshot(task),
  details: detailsFromTask(task) || task.action || '',
});

export const updatePayload = (taskId, draft) => {
  const payload = {
    taskId,
    summary: String(draft.title || '').trim(),
    deadline: draft.deadline || '',
    note: String(draft.note || '').trim(),
  };
  // 旧弹层 draft 没有 details，保持原有请求形状；藤蔓始终显式提交 Details。
  if (Object.prototype.hasOwnProperty.call(draft, 'details')) {
    payload.details = detailsPayload(draft.details);
  }
  return payload;
};

export const updateTask = ({ call, taskId, draft, board }) => {
  if (board && !supportsTaskDetails(board)) throw new Error(TASK_DETAILS_CAPABILITY_ERROR);
  return call('tasks.update', updatePayload(taskId, draft));
};

export const undoUpdatePayload = (taskId, previous) => {
  const payload = {
    taskId,
    summary: previous.summary,
    deadline: previous.deadline || '',
    note: previous.note || '',
  };
  if (Object.prototype.hasOwnProperty.call(previous, 'details')) {
    payload.details = detailsPayload(previous.details);
  }
  return payload;
};

export const undoTaskUpdate = ({ call, taskId, previous, board }) => {
  if (board && !supportsTaskDetails(board)) throw new Error(TASK_DETAILS_CAPABILITY_ERROR);
  return call('tasks.update', undoUpdatePayload(taskId, previous));
};

export const createPayload = (draft, requestId = '') => {
  const payload = {
    summary: String(draft.title || '').trim(),
    deadline: draft.deadline || '',
    note: String(draft.note || '').trim(),
    requestId,
  };
  if (Object.prototype.hasOwnProperty.call(draft, 'details')) {
    payload.details = detailsPayload(draft.details);
  }
  return payload;
};

export const createTask = ({ call, draft, requestId = '', board }) => {
  if (board && !supportsTaskDetails(board)) throw new Error(TASK_DETAILS_CAPABILITY_ERROR);
  return call('tasks.create', createPayload(draft, requestId));
};

export const reorderTasks = ({ call, taskIds }) => (
  call('tasks.reorder', { taskIds })
);
