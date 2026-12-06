/**
 * 旧弹层与管理页共用的分级确认编排。
 *
 * 纯逻辑，不接触 DOM，也不直接发请求：先按本次要处理的全部任务算出确认方式（普通
 * 勾选 / 重要短语），只有确认通过才产生 tasks.action 请求体；取消、未勾选或短语不
 * 匹配时请求体为空，调用方因此一个请求都发不出去。
 *
 * 作用域默认沿用 actionBatch 的成批规则（旧弹层）；管理页只处理当前这一条，传入
 * 显式 batch 即可把预检和请求都收窄到单条。
 *
 * 文案与短语沿用 ui/vine/confirm.js，请求体与成批规则沿用 ui/task-actions.js。
 */
import {
  CONFIRM_ACTIONS,
  CONFIRM_PHRASE,
  confirmPlan,
  confirmReady,
  confirmText,
} from './vine/confirm.js';
import { actionBatch, actionPayload } from './task-actions.js';

export { CONFIRM_ACTIONS, CONFIRM_PHRASE, confirmPlan, confirmReady, confirmText };

/** 只有完成与删除走分级确认；确认加入、忽略、重开直接执行。 */
export const needsConfirm = (action) => CONFIRM_ACTIONS.includes(String(action || '').trim().toLowerCase());

/** 这批里只要有一条重要，就按重要任务的短语方式确认。 */
export const batchHasImportant = (batch) => (Array.isArray(batch) ? batch : []).some((task) => task?.important === true);

/**
 * 在发任何请求之前给出确认计划。
 *
 * 批次里混入重要任务时整批都要求短语：否则先发出去的几条会成功，重要那条被
 * 服务端 409 拦下，用户看到的就是「半完成」。确认级别沿用 confirmPlan 的整批判定。
 * 传入 batch 时只按给定任务判定，不去拉重复消息。
 */
export function batchConfirmPlan({ tasks = [], order = [], task = null, action, batch = null } = {}) {
  const items = Array.isArray(batch) ? batch : (task ? actionBatch(tasks, order, task, action) : []);
  const plan = confirmPlan(task, action, items);
  const importantIds = items.filter((item) => item?.important === true).map((item) => item.id);
  return { plan, batch: items, importantIds };
}

/**
 * 确认通过后的请求体；取消、未勾选、短语不匹配或动作不需要确认时为空数组。
 * 每一条都带同一个 confirmText，普通任务保持旧请求形状。
 */
export function confirmedRequests({ tasks = [], order = [], task = null, action, input = {}, batch = null } = {}) {
  if (!task || !needsConfirm(action)) {
    return { plan: null, batch: [], importantIds: [], ready: false, phrase: '', requests: [] };
  }
  const prepared = batchConfirmPlan({ tasks, order, task, action, batch });
  const ready = confirmReady(prepared.plan, input);
  const phrase = ready ? confirmText(prepared.plan, input) : '';
  const requests = ready ? prepared.batch.map((item) => actionPayload(item.id, action, phrase)) : [];
  return { plan: prepared.plan, batch: prepared.batch, importantIds: prepared.importantIds, ready, phrase, requests };
}

/** 确认通过才发请求：取消时 call 一次都不会被调用，发出去的正是预检过的那几条。 */
export async function runConfirmedAction({ call, tasks = [], order = [], task = null, action, input = {}, batch = null } = {}) {
  const prepared = confirmedRequests({ tasks, order, task, action, input, batch });
  if (!prepared.ready || !prepared.requests.length) return { ...prepared, sent: false, result: null };
  let result = null;
  for (const payload of prepared.requests) {
    result = await call('tasks.action', payload);
  }
  return { ...prepared, sent: true, result };
}

const NESTED_KEYS = ['payload', 'data', 'body', 'response', 'result', 'cause', 'error'];

const confirmationFrom = (value) => {
  if (!value || typeof value !== 'object') return null;
  if (value.confirmationRequired !== true) return null;
  return {
    confirmationRequired: true,
    expected: String(value.expectedConfirmation || ''),
    message: String(value.error || value.message || ''),
  };
};

const parseJson = (text) => {
  try {
    return JSON.parse(text);
  } catch (_error) {
    return null;
  }
};

/**
 * 找出「服务端要求确认」的 409 响应。宿主可能抛错、把响应体挂在 payload/data 上、
 * 直接透出 JSON 字符串，或者只留下服务端文案；四种形状都要认出来。
 */
export function confirmationFailure(value, depth = 0) {
  if (value === null || value === undefined || depth > 4) return null;
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text) return null;
    if (text.startsWith('{')) {
      const parsed = parseJson(text);
      const found = parsed ? confirmationFailure(parsed, depth + 1) : null;
      if (found) return found;
    }
    // 只剩文案时按服务端措辞识别：重要 + 「短语」。
    const expected = (text.match(/输入「([^」]+)」/) || [])[1] || '';
    if (expected && text.includes('重要')) return { confirmationRequired: true, expected, message: text };
    return null;
  }
  if (typeof value !== 'object') return null;
  const direct = confirmationFrom(value);
  if (direct) return direct;
  for (const key of NESTED_KEYS) {
    if (!(key in value)) continue;
    const found = confirmationFailure(value[key], depth + 1);
    if (found) return found;
  }
  if (typeof value.message === 'string') return confirmationFailure(value.message, depth + 1);
  return null;
}

/** 宿主把非 2xx 响应体直接 resolve 回来时，成功分支也要把它当失败处理。 */
export const actionFailure = (result) => {
  if (!result || typeof result !== 'object') return null;
  if (confirmationFailure(result)) return result;
  if (result.ok === false && typeof result.error === 'string' && result.error) return result;
  return null;
};

/** 完成/删除失败时给用户看的文案；409 confirmationRequired 不能被吞掉。 */
export function actionErrorText(value, { action = '' } = {}) {
  const failure = confirmationFailure(value);
  if (failure) {
    const kind = needsConfirm(action) ? String(action).trim().toLowerCase() : 'done';
    const phrase = failure.expected || CONFIRM_PHRASE[kind] || '';
    const detail = failure.message || (phrase
      ? `这条待办已标记为重要，请先输入「${phrase}」再试`
      : '这条待办已标记为重要，需要重新确认');
    return `需要重新确认：${detail}`;
  }
  if (value instanceof Error) return value.message || '操作失败';
  if (typeof value === 'string') return value || '操作失败';
  if (value && typeof value === 'object') {
    if (typeof value.error === 'string' && value.error) return value.error;
    if (typeof value.message === 'string' && value.message) return value.message;
    if (value.ok === false) return '操作未完成';
  }
  return value === null || value === undefined ? '操作失败' : String(value);
}
