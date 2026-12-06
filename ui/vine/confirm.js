/**
 * 完成/删除的分级确认规则：普通任务勾选即可，重要任务必须输入精确短语。
 * 纯逻辑，不接触 DOM，也不发起 RPC。
 */

export const CONFIRM_PHRASE = Object.freeze({
  done: '我确认完成',
  delete: '我确认删除',
});

export const CONFIRM_ACTIONS = Object.freeze(['done', 'delete']);

/**
 * 生成一次确认弹层的全部文案与校验方式。
 *
 * 确认级别按整批任务决定：完成动作会把同标题同截止的重复消息一起处理，
 * 代表卡片不重要不代表批次里没有重要任务——只要批次里有一条重要任务，
 * 就必须输入精确短语，否则侧车会在批次中途拒绝，留下半完成的看板。
 */
export function confirmPlan(task, action, batch = null) {
  const kind = CONFIRM_ACTIONS.includes(action) ? action : 'done';
  const items = Array.isArray(batch) && batch.length ? batch : [task];
  const important = items.some((item) => item?.important === true);
  const phrase = CONFIRM_PHRASE[kind];
  return {
    action: kind,
    important,
    mode: important ? 'phrase' : 'checkbox',
    phrase,
    title: kind === 'delete' ? '删除这条待办？' : '完成这条待办？',
    description: kind === 'delete'
      ? '删除后无法恢复，也不会删除群聊里的原消息。'
      : '完成后仍可以在提示里撤销。',
    checkboxLabel: kind === 'delete' ? '确认删除这条待办' : '确认完成这条待办',
    hint: important ? `这是重要待办，请输入「${phrase}」后再确认。` : '',
    mismatch: `需要完整输入「${phrase}」`,
    confirmLabel: kind === 'delete' ? '确认删除' : '确认完成',
    cancelLabel: '取消',
  };
}

/** 只有勾选（普通）或精确短语（重要）匹配后确认按钮才可用。 */
export function confirmReady(plan, { checked = false, typed = '' } = {}) {
  if (!plan) return false;
  if (plan.mode === 'phrase') return String(typed ?? '').trim() === plan.phrase;
  return checked === true;
}

/** 传给 tasks.action 的 confirmText；普通任务不带该字段。 */
export function confirmText(plan, input = {}) {
  if (!plan || plan.mode !== 'phrase') return '';
  return confirmReady(plan, input) ? plan.phrase : '';
}
