/**
 * 分级确认弹层的 DOM 层：旧弹层与管理页共用同一套渲染。
 *
 * 只负责勾选 / 短语输入、Esc、取消、忙碌禁用与短语错误提示；是否发请求由
 * confirm-flow.js 的纯逻辑决定，这里不接触 RPC。取消时只回调 onCancel，
 * 调用方据此保证一个请求都不发。
 */
import { confirmReady } from './vine/confirm.js';

const element = (tag, className = '', text = '') => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== '') node.textContent = text;
  return node;
};

export function createConfirmDialog({
  dialog,
  scrim = null,
  prefix = 'confirm',
  icon = null,
  isBusy = () => false,
  onSubmit = () => {},
  onCancel = () => {},
} = {}) {
  if (!dialog) throw new Error('确认弹层缺少容器');
  const cls = (name) => (name ? `${prefix}__${name}` : prefix);
  let state = null;

  const hide = () => {
    dialog.hidden = true;
    dialog.textContent = '';
    dialog.removeAttribute('aria-label');
    if (scrim) scrim.hidden = true;
  };

  const detach = () => {
    document.removeEventListener('keydown', onDocumentKeyDown, true);
  };

  const input = () => ({ checked: state.checked, typed: state.typed });

  function cancel() {
    if (!state || isBusy()) return false;
    const { plan } = state;
    state = null;
    detach();
    hide();
    onCancel(plan);
    return true;
  }

  function submit() {
    if (!state || isBusy()) return false;
    if (!confirmReady(state.plan, input())) return false;
    const { plan } = state;
    const payload = { plan, input: input() };
    state = null;
    detach();
    hide();
    onSubmit(payload);
    return true;
  }

  /** 忙碌时只改禁用态，不重建弹层，避免打断正在输入的确认短语。 */
  function sync() {
    if (!state) return;
    const busy = !!isBusy();
    state.controls.forEach((control) => { control.disabled = busy; });
    state.cancel.disabled = busy;
    state.close.disabled = busy;
    state.submit.disabled = busy || !confirmReady(state.plan, input());
  }

  function onDocumentKeyDown(event) {
    if (!state || event.key !== 'Escape') return;
    // 捕获阶段拦下：弹层打开时 Esc 只关弹层，页面自己的 Esc 处理不会跟着触发。
    event.preventDefault();
    event.stopImmediatePropagation();
    cancel();
  }

  function render(plan) {
    dialog.textContent = '';
    const head = element('div', cls('head'));
    head.append(element('h3', cls('title'), plan.title));
    const close = element('button', cls('close'));
    close.type = 'button';
    close.title = plan.cancelLabel;
    close.setAttribute('aria-label', plan.cancelLabel);
    if (icon) close.innerHTML = icon('close');
    else close.textContent = '×';
    close.addEventListener('click', () => { cancel(); });
    head.append(close);
    dialog.append(head, element('p', cls('text'), plan.description));

    const submitButton = element('button', `${cls('button')} ${cls('button--primary')}`, plan.confirmLabel);
    submitButton.type = 'button';
    submitButton.addEventListener('click', () => { submit(); });

    if (plan.mode === 'phrase') {
      dialog.append(element('p', cls('hint'), plan.hint));
      const field = element('input', cls('input'));
      field.type = 'text';
      field.value = state.typed;
      field.placeholder = plan.phrase;
      field.autocomplete = 'off';
      field.setAttribute('aria-label', plan.phrase);
      const mismatch = element('p', cls('error'), plan.mismatch);
      mismatch.setAttribute('role', 'alert');
      mismatch.hidden = true;
      field.addEventListener('input', () => {
        if (!state) return;
        state.typed = field.value;
        mismatch.hidden = confirmReady(plan, input()) || field.value === '';
        sync();
      });
      field.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          cancel();
          return;
        }
        if (event.key === 'Enter' && !event.isComposing && !submitButton.disabled) {
          event.preventDefault();
          event.stopPropagation();
          submitButton.click();
        }
      });
      dialog.append(field, mismatch);
      state.controls = [field];
      state.focus = field;
    } else {
      const label = element('label', cls('check'));
      const checkbox = element('input', cls('checkbox'));
      checkbox.type = 'checkbox';
      checkbox.checked = state.checked;
      checkbox.addEventListener('change', () => {
        if (!state) return;
        state.checked = checkbox.checked;
        sync();
      });
      label.append(checkbox, element('span', '', plan.checkboxLabel));
      dialog.append(label);
      state.controls = [checkbox];
      state.focus = checkbox;
    }

    const actions = element('div', cls('actions'));
    const cancelButton = element('button', cls('button'), plan.cancelLabel);
    cancelButton.type = 'button';
    cancelButton.addEventListener('click', () => { cancel(); });
    actions.append(cancelButton, submitButton);
    dialog.append(actions);

    state.submit = submitButton;
    state.cancel = cancelButton;
    state.close = close;
  }

  /** 打开确认弹层；忙碌时拒绝打开，弹层已经打开时直接换成新的计划。 */
  function open(plan) {
    if (!plan || isBusy()) return false;
    if (state) {
      state = null;
      detach();
      hide();
    }
    state = {
      plan,
      checked: false,
      typed: '',
      controls: [],
      submit: null,
      cancel: null,
      close: null,
      focus: null,
    };
    render(plan);
    dialog.hidden = false;
    dialog.setAttribute('aria-label', plan.title);
    if (scrim) scrim.hidden = false;
    document.addEventListener('keydown', onDocumentKeyDown, true);
    sync();
    const focusTarget = state.focus;
    requestAnimationFrame(() => { focusTarget?.focus(); });
    return true;
  }

  if (scrim) scrim.addEventListener('click', () => { cancel(); });

  return {
    open,
    cancel,
    submit,
    sync,
    isOpen: () => !!state,
    contains: (target) => dialog.contains(target),
    get plan() { return state ? state.plan : null; },
  };
}
