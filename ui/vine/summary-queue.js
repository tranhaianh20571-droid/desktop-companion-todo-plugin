/**
 * 卡片短标题与详情共用的 AI 摘要队列。
 * 同一时间只有一个在途请求、按 taskId 去重、失败静默；不接触 DOM。
 */

import { errorText } from '../todo-shared.js';
import { aiSummaryRetryFeedback } from './ai-summary.js';

export const SUMMARY_STATUS = Object.freeze({
  idle: 'idle',
  queued: 'queued',
  loading: 'loading',
  ready: 'ready',
  failed: 'failed',
});

/**
 * clear()/forget() 取消的任务统一结算成这个结果：等待者拿到的是明确的
 * cancelled/ok:false，而不是永远 pending 的 Promise。
 */
export const SUMMARY_CANCELLED_RESULT = Object.freeze({
  ok: false,
  cancelled: true,
  error: '摘要请求已取消',
});

const blankEntry = (taskId) => ({
  taskId: String(taskId),
  status: SUMMARY_STATUS.idle,
  loading: false,
  refreshing: false,
  result: null,
  error: '',
  notice: '',
  enabled: true,
  token: 0,
});

/**
 * @param {{ request: (taskId: string, options: { force: boolean }) => Promise<any>,
 *           onChange?: (entry: object) => void }} options
 */
export function createSummaryQueue({ request, onChange = () => {} } = {}) {
  const entries = new Map();
  const waiting = [];
  let running = false;
  let sequence = 0;
  let disabled = false;
  // 正在等待侧车返回的那个 job：clear()/forget() 需要连它一起结算。
  let inFlight = null;

  const emit = (entry) => {
    try { onChange(entry); } catch (_) { /* 视图回调异常不影响队列 */ }
  };

  const entryOf = (taskId) => {
    const id = String(taskId);
    let entry = entries.get(id);
    if (!entry) {
      entry = blankEntry(id);
      entries.set(id, entry);
    }
    return entry;
  };

  // 自动请求每个任务只发一次：排队/在途/已有结果或失败都不再重复入队。
  const wants = (entry, force) => {
    if (entry.enabled === false) return false;
    if (entry.status === SUMMARY_STATUS.queued || entry.status === SUMMARY_STATUS.loading) return false;
    if (force) return true;
    if (disabled) return false;
    return entry.status === SUMMARY_STATUS.idle;
  };

  /**
   * 取消一个 job：它要么已被 clear()/forget() 丢弃，要么已被更新的入队取代。
   * Promise 只结算一次，后续回调再 resolve 也不会生效。
   */
  const cancelJob = (job) => {
    if (!job || job.settled) return;
    job.settled = true;
    job.resolve({
      ...blankEntry(job.taskId),
      token: job.token,
      result: { ...SUMMARY_CANCELLED_RESULT },
    });
  };

  const settle = (entry, job, { result = null, failure = '' } = {}) => {
    const manual = job.force === true;
    const ok = !failure && result?.ok !== false && result?.enabled !== false;
    const feedback = manual
      ? aiSummaryRetryFeedback({ ok, error: failure || result?.error })
      : { notice: '', error: failure ? `总结失败：${failure}` : '' };
    entry.loading = false;
    entry.refreshing = false;
    entry.error = feedback.error;
    entry.notice = feedback.notice;
    if (result?.enabled === false) {
      // 侧车报告 AI 已关闭：整条队列不再自动请求，卡片静默回退原标题。
      disabled = true;
      entry.enabled = false;
      entry.status = SUMMARY_STATUS.failed;
      entry.result = null;
      entry.error = '';
      return;
    }
    if (ok) {
      entry.status = SUMMARY_STATUS.ready;
      entry.result = result;
      return;
    }
    entry.status = SUMMARY_STATUS.failed;
    // ok:false 保留原始响应，详情才能显示冷却时间与失败原因。
    entry.result = failure ? (entry.result || null) : result;
  };

  async function pump() {
    if (running) return;
    running = true;
    try {
      while (waiting.length) {
        const job = waiting.shift();
        if (job.settled) continue;
        const entry = entries.get(job.taskId);
        if (!entry || entry.token !== job.token) {
          cancelJob(job);
          continue;
        }
        entry.status = SUMMARY_STATUS.loading;
        emit(entry);
        let result = null;
        let failure = '';
        inFlight = job;
        try {
          result = await request(job.taskId, { force: job.force });
        } catch (error) {
          failure = errorText(error);
        } finally {
          if (inFlight === job) inFlight = null;
        }
        // 请求期间被 clear()/forget() 取消：结果直接丢弃，不再写回缓存也不通知视图。
        if (job.settled) continue;
        const current = entries.get(job.taskId);
        if (!current || current.token !== job.token) {
          cancelJob(job);
          continue;
        }
        settle(current, job, { result, failure });
        emit(current);
        job.settled = true;
        job.resolve(current);
      }
    } finally {
      running = false;
    }
    // 运行期间新排入的任务由上面的循环消费；这里只兜住极窄的收尾竞态。
    if (waiting.length) void pump();
  }

  function enqueue(taskId, { force = false } = {}) {
    const entry = entryOf(taskId);
    if (!wants(entry, force)) return Promise.resolve(entry);
    entry.token = ++sequence;
    entry.status = SUMMARY_STATUS.queued;
    entry.loading = true;
    entry.refreshing = force === true;
    entry.error = '';
    entry.notice = '';
    if (force && entry.result?.ok === false) entry.result = null;
    const promise = new Promise((resolve) => {
      waiting.push({
        taskId: entry.taskId,
        force: force === true,
        token: entry.token,
        settled: false,
        resolve,
      });
    });
    emit(entry);
    void pump();
    return promise;
  }

  return {
    get(taskId) { return entries.get(String(taskId)) || null; },
    enqueue,
    /** AI 设置变化后清空缓存，让可见卡片重新请求一次。 */
    clear() {
      // 排队中的任务还没有发出请求；连同在途任务一起按取消结算，
      // 等待者不会永久 pending，在途请求的后续回调也不会再写回旧缓存。
      const jobs = waiting.splice(0, waiting.length);
      if (inFlight) jobs.push(inFlight);
      entries.clear();
      disabled = false;
      jobs.forEach(cancelJob);
    },
    /** 卡片被删除或任务从看板消失时丢弃摘要：缓存与排队项都不再保留。 */
    forget(taskId) {
      const id = String(taskId);
      const had = entries.delete(id);
      let dropped = 0;
      for (let index = waiting.length - 1; index >= 0; index -= 1) {
        if (waiting[index].taskId !== id) continue;
        const [job] = waiting.splice(index, 1);
        cancelJob(job);
        dropped += 1;
      }
      if (inFlight?.taskId === id) cancelJob(inFlight);
      return had || dropped > 0;
    },
    get size() { return entries.size; },
    get waiting() { return waiting.length; },
    get running() { return running; },
    get enabled() { return !disabled; },
  };
}
