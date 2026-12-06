import {
  createRpc,
  createBoardStore,
  todoTasks,
  todoGroups,
  sourceMeta,
  dueText,
  toneOf,
  errorText,
} from '../todo-shared.js';
import {
  VINE,
  anchorX,
  stemX,
  openLength,
  cardAppearDelay,
  tipGeometry,
  cardGeometry,
  alertTone,
  isEmptyVisible,
  leafLayout,
  CROWN_LEAVES,
  clampScroll,
  layoutRegions,
  createModeMachine,
  vineMenuItems,
  shouldRefreshBoard,
  shouldBeginDrag,
  dragDropIndex,
  originTextBlocks,
  detailRenderState,
  originalSourceSections,
  originalSourceFallbackBlocks,
  sourceTimeLabel,
  draftErrors,
  editorKeyAction,
  urgencyOf,
  flingOutcome,
  flingGestureReady,
  flingPointerActive,
  flingLift,
  blurActions,
} from './logic.js';
import {
  isWritableBoard,
  cardMenuItems,
  actionBatch,
  runTaskAction,
  reopenTasks,
  setPinned,
  setImportant,
  editDetailsSnapshot,
  supportsTaskDetails,
  supportsTaskSources,
  TASK_DETAILS_CAPABILITY_ERROR,
  updateTask,
  undoTaskUpdate,
  createTask,
  reorderTasks,
} from '../task-actions.js';
import {
  VINE_SETTING_DEFAULTS,
  AI_SETTINGS_SYNC_KEY,
  readVineSettings,
  publishVineSettingsChanged,
} from './settings.js';
import {
  aiSummaryButtonState,
  aiSummaryView,
  summaryShortTitle,
  summaryTextParts,
} from './ai-summary.js';
import { createSummaryQueue } from './summary-queue.js';
import { confirmPlan, confirmReady, confirmText } from './confirm.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const invoke = (window.__TAURI_INTERNALS__ && window.__TAURI_INTERNALS__.invoke)
  || (window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke);
const token = window.__PLUGIN_TOKEN__;
const { call } = createRpc({ invoke, token });

const root = document.getElementById('vine');
const crown = document.getElementById('vine-crown');
const topButton = document.getElementById('vine-top');
const growth = document.getElementById('vine-growth');
const stem = document.getElementById('vine-stem');
const leaves = document.getElementById('vine-leaves');
const hang = document.getElementById('vine-hang');
const slot = document.getElementById('vine-slot');
const tip = document.getElementById('vine-tip');
const tipPlus = tip.querySelector('.vine__tip__plus');
const tipImage = tip.querySelector('img');
const status = document.getElementById('vine-status');
const readonly = document.getElementById('vine-readonly');
const empty = document.getElementById('vine-empty');
const detail = document.getElementById('vine-detail');
const menu = document.getElementById('vine-menu');
const confirmDialog = document.getElementById('vine-confirm');
const toast = document.getElementById('vine-toast');
const toastText = document.getElementById('vine-toast-text');
const toastActionButton = document.getElementById('vine-toast-action');
const effects = document.getElementById('vine-effects');

const machine = createModeMachine('stub');
let scroll = 0;
let leafSignature = '';
let regionFrame = 0;
let regionQueue = Promise.resolve();
let renderFrame = 0;
let cardRenderDeferred = false;
let detailRenderDeferred = false;
let textPointer = null;
let busy = false;
let detailId = null;
let detailOpenedAt = 0;
let aiKnown = false;
let aiEnabled = false;
let editing = null;
let composer = null;
let composerElement = null;
let drag = null;
let fling = null;
let suppressClickUntil = 0;
let suppressFlingClickUntil = 0;
let menuOpen = false;
let pendingConfirm = null;
let toastTimer = 0;
let pendingToastAction = null;
let entryVisible = VINE_SETTING_DEFAULTS.vine_entry_visible;
let tipShown = VINE_SETTING_DEFAULTS.vine_tip_shown;
let peekOnOverdue = VINE_SETTING_DEFAULTS.vine_peek_on_overdue;
let menuVisibilitySent = null;
let hotzoneInside = false;
let tipInside = false;
let peekTimer = 0;
let peekLeaveTimer = 0;
let overduePeekTimer = 0;
let peekGlow = '';
let overdueBaselineReady = false;
let previousOverdueIds = new Set();
const cards = new Map();

const CARD_TEXT = '.vine__card__title, .vine__chip';
const selectionIn = (element) => {
  const selection = window.getSelection();
  return !!selection?.rangeCount && !selection.isCollapsed && selection.getRangeAt(0).intersectsNode(element);
};

const scheduleRender = () => {
  if (renderFrame) return;
  const run = () => {
    renderFrame = 0;
    render();
  };
  renderFrame = typeof requestAnimationFrame === 'function'
    ? requestAnimationFrame(run)
    : window.setTimeout(run, 0);
};

// 卡片短标题与详情共用同一份摘要缓存：串行、按 taskId 去重、失败静默。
const summaryQueue = createSummaryQueue({
  request: async (taskId, { force }) => {
    const result = await call('tasks.summary', { taskId: String(taskId), force });
    if (result?.enabled === false) {
      aiEnabled = false;
      aiKnown = true;
    }
    return result;
  },
  onChange: () => scheduleRender(),
});

const aiAvailable = () => (
  aiKnown && aiEnabled && board.board?.capabilities?.aiSummary === true
);

// 只为真正进入视口的卡片请求摘要；未进入视口的卡片不占队列。
const summaryObserver = typeof IntersectionObserver === 'function'
  ? new IntersectionObserver((records) => {
    records.forEach((record) => {
      if (!record.isIntersecting) return;
      const taskId = record.target?.dataset?.taskId;
      if (taskId && aiAvailable()) summaryQueue.enqueue(taskId);
    });
  }, { threshold: 0.2 })
  : null;

const observeCard = (element) => {
  if (summaryObserver && element?.dataset?.taskId) summaryObserver.observe(element);
};

const reobserveCards = () => {
  if (!summaryObserver) return;
  cards.forEach(({ element }) => {
    summaryObserver.unobserve(element);
    summaryObserver.observe(element);
  });
};

const PREVIEW_SCENES = {
  5: [
    { id: 1, title: '整理本周计划', sourceKey: 'manual', source: '我的', deadline: '12/04 截止', deadlineRaw: '2026-12-04T23:59:00', status: 'open', pinned: true, manual: true, action: '把这周的计划拆成可执行的小项' },
    { id: 2, title: '提交项目报告', sourceKey: 'dingtalk', source: '钉钉 · 项目群', deadline: '12/02 已过', deadlineRaw: '2026-12-02T23:59:00', status: 'open', overdue: true, origin: true, media: 1 },
    { id: 3, title: '回复重要邮件', sourceKey: 'wechat', source: '微信', deadline: '今天 截止', deadlineRaw: '2026-12-05T23:59:00', status: 'open' },
    { id: 4, title: '整理桌面文件', sourceKey: 'qq', source: 'QQ群', deadline: '今天 18:00 截止', deadlineRaw: '2026-12-05T18:00:00', status: 'open', urgent: true },
    { id: 5, title: '阅读与复盘', sourceKey: 'chaoxing', source: '学习通', deadline: '12/06 截止', deadlineRaw: '2026-12-06T23:59:00', status: 'open' },
  ],
  3: [
    { id: 11, title: '大物实验报告提交', sourceKey: 'qq', source: 'QQ群', deadline: '今天 23:59 截止', deadlineRaw: '2026-12-05T23:59:00', status: 'open', urgent: true },
    { id: 12, title: '社团招新海报定稿', sourceKey: 'wechat', source: '微信', deadline: '12/09 截止', deadlineRaw: '2026-12-09T23:59:00', status: 'open' },
    { id: 13, title: '买打印纸', sourceKey: 'manual', source: '我的', status: 'open', manual: true },
  ],
  0: [],
};

const node = (tag, className = '', text = '') => {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== '') element.textContent = text;
  return element;
};

const icon = (body) => {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.innerHTML = body;
  return svg;
};

const ICONS = {
  calendar: '<rect x="4" y="5.5" width="16" height="14" rx="2.5"/><path d="M8 3.5v4M16 3.5v4M4 10h16"/>',
  clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5v4.8l3.2 1.8"/>',
  alert: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5v5.2M12 16.2h.01"/>',
  pin: '<path d="M9 3h6l-.8 5.6 3.4 2.8-1 3.2H7.4l-1-3.2 3.4-2.8z"/><path d="M12 14.6v6.4" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>',
  check: '<path d="m5 12.5 4.2 4.2L19 7"/>',
  close: '<path d="m6 6 12 12M18 6 6 18"/>',
  edit: '<path d="M4 20h4.5L20 8.5a2.1 2.1 0 0 0-3-3L5.5 17z"/><path d="m14.5 7 3 3"/>',
  trash: '<path d="M4 7h16M9 7V4.5h6V7M6.5 7l.8 12.2A1.8 1.8 0 0 0 9.1 21h5.8a1.8 1.8 0 0 0 1.8-1.8L17.5 7M10 11v6M14 11v6"/>',
  ban: '<circle cx="12" cy="12" r="8.5"/><path d="m6.2 6.2 11.6 11.6"/>',
  chevronRight: '<path d="m9.5 6 6 6-6 6"/>',
  image: '<rect x="4" y="5.5" width="16" height="14" rx="2"/><circle cx="9" cy="10" r="1.6"/><path d="m5.5 17 4.6-4.3 3.1 2.9 2.4-2.2 2.9 3.6"/>',
  note: '<path d="M5 4h14v16H5z"/><path d="M8.5 8.5h7M8.5 12h7M8.5 15.5h4"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  star: '<path d="m12 4.2 2.4 5 5.4.7-4 3.8 1 5.4-4.8-2.6-4.8 2.6 1-5.4-4-3.8 5.4-.7z"/>',
};

const svgIcon = (name, className = '') => {
  const element = icon(ICONS[name] || ICONS.note);
  if (className) element.setAttribute('class', className);
  return element;
};

const bindEditorKeys = (element, { multiline, onSubmit, onCancel }) => {
  element.addEventListener('keydown', (event) => {
    const action = editorKeyAction(event, { multiline });
    if (!action) return;
    event.preventDefault();
    event.stopPropagation();
    if (action === 'submit') onSubmit();
    else onCancel();
  });
};

const syncEditorValidation = (element) => {
  const card = element.classList.contains('vine__card') ? element : element.closest('.vine__card');
  const draft = card?.classList.contains('vine__card--editing') ? editing : composer;
  if (!draft) return;
  const errors = draftErrors({ title: draft.title, details: draft.details });
  const titleError = element.querySelector('.vine__editor__error--title');
  const detailsError = element.querySelector('.vine__editor__error--details');
  if (titleError) {
    titleError.textContent = errors.title || '';
    titleError.hidden = !errors.title;
  }
  if (detailsError) {
    detailsError.textContent = errors.details || '';
    detailsError.hidden = !errors.details;
  }
  const submit = element.querySelector('.vine__editor__button--primary');
  if (submit) {
    submit.disabled = busy || !String(draft.title || '').trim() || Object.keys(errors).length > 0;
  }
};

function drawCrown() {
  CROWN_LEAVES.forEach((leaf, index) => {
    const wrapper = node('div', 'leaf');
    wrapper.style.left = `${anchorX() + (leaf.rotation > 0 ? 2 : -2)}px`;
    wrapper.style.top = `${leaf.y}px`;
    const rot = node('div', 'leaf__rot');
    rot.style.transform = `rotate(${leaf.rotation}deg)`;
    const image = document.createElement('img');
    image.src = `../assets/vine/leaf-${leaf.kind}.webp`;
    image.alt = '';
    image.draggable = false;
    const width = leaf.height * 2 / 3;
    image.style.cssText = `width:${width}px;height:${leaf.height}px;left:${-width / 2}px;top:${-leaf.height * .97}px;--duration:${4.5 + index * .8}s;--delay:-${index * 1.7}s`;
    rot.append(image);
    wrapper.append(rot);
    crown.append(wrapper);
  });
}

function drawStem(maxY) {
  const top = -30;
  const bottom = maxY + 20;
  const main = [];
  const twin = [];
  for (let y = top; y <= bottom; y += 5) {
    main.push(`${stemX(y).toFixed(1)},${y}`);
    twin.push(`${(stemX(y) + 4.5 * Math.sin(y / 21)).toFixed(1)},${y}`);
  }
  stem.setAttribute('height', String(bottom - top));
  stem.setAttribute('viewBox', `0 ${top} 480 ${bottom - top}`);
  stem.style.top = `${top}px`;
  stem.innerHTML = `
    <defs>
      <linearGradient id="vine-stem-gradient" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="0" y2="${Math.max(bottom, 240)}">
        <stop offset="0" stop-color="#2f6e3c"/>
        <stop offset=".5" stop-color="#36946a"/>
        <stop offset="1" stop-color="#47c4cf"/>
      </linearGradient>
    </defs>
    <path d="M${main.join(' L')}" fill="none" stroke="url(#vine-stem-gradient)" stroke-width="6" stroke-linecap="round"/>
    <path d="M${main.map((point) => {
      const [x, y] = point.split(',').map(Number);
      return `${x - 1.4},${y}`;
    }).join(' L')}" fill="none" stroke="rgba(200,255,220,.22)" stroke-width="1.4"/>
    <path d="M${twin.join(' L')}" fill="none" stroke="url(#vine-stem-gradient)" stroke-width="2" stroke-linecap="round" opacity=".75"/>`;
}

function drawLeaves(maxY) {
  const signature = String(maxY);
  if (signature === leafSignature) return;
  leafSignature = signature;
  leaves.textContent = '';
  leafLayout(maxY).forEach((leaf) => {
    const wrapper = node('div', 'leaf');
    wrapper.style.left = `${leaf.x}px`;
    wrapper.style.top = `${leaf.y}px`;
    const rot = node('div', 'leaf__rot');
    rot.style.transform = `rotate(${leaf.rotation}deg)`;
    const image = document.createElement('img');
    image.src = `../assets/vine/leaf-${leaf.kind}.webp`;
    image.alt = '';
    image.draggable = false;
    const width = leaf.height * 2 / 3;
    image.style.cssText = `width:${width}px;height:${leaf.height}px;left:${-width / 2}px;top:${-leaf.height * .97}px;--duration:${leaf.duration}s;--delay:${leaf.delay}s`;
    rot.append(image);
    wrapper.append(rot);
    leaves.append(wrapper);
  });
}

const taskById = (id) => board.tasks.find((task) => task.id === id) || null;
const canWrite = () => isWritableBoard(board.board);
const rowCount = (tasks) => tasks.length + (composer ? 1 : 0);
const pinnedCount = (tasks) => tasks.filter((task) => task.pinned).length;
const tipGeometryFor = (mode, tasks) => {
  const count = rowCount(tasks);
  if (mode === 'open' && composerElement) {
    const tailTop = cardGeometry(tasks.length).top + composerElement.offsetHeight + VINE.tail;
    return tipGeometry(mode, { taskCount: count, tailTop });
  }
  return tipGeometry(mode, { taskCount: count });
};
const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

const shortTitleOf = (task) => summaryShortTitle(summaryQueue.get(task.id)?.result);

const cardSignature = (task, writable, isEditing) => JSON.stringify([
  task.id,
  task.title,
  task.deadline,
  task.deadlineRaw,
  task.source,
  task.sourceKey,
  task.overdue,
  task.urgent,
  task.pinned,
  task.important,
  task.status,
  task.manual,
  urgencyOf(task).id,
  shortTitleOf(task),
  writable,
  isEditing,
]);

function makeCard(task, writable) {
  const tone = toneOf(task);
  const urgency = urgencyOf(task);
  const meta = sourceMeta(task);
  const card = node('article', 'vine__card');
  card.dataset.taskId = String(task.id);
  card.dataset.tone = tone;
  card.classList.toggle('is-draggable', writable && !task.pinned);
  card.setAttribute('role', 'listitem');
  card.tabIndex = 0;
  card.style.setProperty('--phase', `-${(Math.abs(Number(task.id)) * 1.3 % 7).toFixed(2)}s`);

  const tendril = document.createElementNS(SVG_NS, 'svg');
  tendril.setAttribute('class', 'vine__tendril');
  tendril.setAttribute('aria-hidden', 'true');
  card.append(tendril);

  if (task.pinned) {
    const pin = svgIcon('pin', 'vine__pin');
    card.append(pin);
  }
  const heading = node('h3', 'vine__card__title');
  const prefix = node('span', 'vine__urgency', `${urgency.label}｜`);
  prefix.dataset.urgency = urgency.id;
  heading.append(prefix, document.createTextNode(shortTitleOf(task) || task.title || '未命名待办'));
  card.append(heading);

  const chips = node('div', 'vine__card__chips');
  if (task.important) {
    const importantChip = node('span', 'vine__chip vine__chip--important');
    importantChip.append(svgIcon('star'), document.createTextNode('重要'));
    chips.append(importantChip);
  }
  const due = dueText(task);
  if (due) {
    const dueChip = node('span', 'vine__chip vine__chip--muted');
    dueChip.append(svgIcon('calendar'), document.createTextNode(due));
    dueChip.title = due;
    chips.append(dueChip);
  }
  const source = node('span', 'vine__chip vine__chip--muted', meta.label);
  source.title = meta.full;
  chips.append(source);
  card.append(chips);
  card.setAttribute('aria-label', [
    urgency.label,
    task.important ? '重要' : '',
    shortTitleOf(task) || task.title,
    due,
    meta.label,
  ].filter(Boolean).join('，'));

  if (writable) {
    const done = node('button', 'vine__done');
    done.type = 'button';
    done.title = '完成';
    done.setAttribute('aria-label', `完成：${task.title}`);
    done.append(svgIcon('check'));
    done.addEventListener('pointerdown', (event) => event.stopPropagation());
    done.addEventListener('click', (event) => {
      event.stopPropagation();
      const current = taskById(task.id);
      if (current) openConfirm(current, 'done');
    });
    card.append(done);
  }

  card.addEventListener('click', (event) => {
    if (performance.now() < suppressClickUntil || selectionIn(card)) return;
    if (event.target.closest('button, input, textarea, select, summary')) return;
    const current = taskById(task.id);
    if (current) openDetail(current.id);
  });
  card.addEventListener('keydown', (event) => {
    if (event.target !== card) return;
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      const current = taskById(task.id);
      if (current) openDetail(current.id);
    }
  });
  card.addEventListener('contextmenu', (event) => {
    event.stopPropagation();
    if (event.target.closest(CARD_TEXT) && selectionIn(card)) return;
    event.preventDefault();
    const current = taskById(task.id);
    if (current) openCardMenu(current, event.clientX, event.clientY);
  });
  card.addEventListener('pointerdown', (event) => beginCardPointer(event, task, card));
  card.addEventListener('pointermove', (event) => moveCardPointer(event, card));
  card.addEventListener('pointerup', (event) => endCardPointer(event, card));
  card.addEventListener('pointercancel', (event) => cancelCardPointer(event, card));
  card.addEventListener('lostpointercapture', (event) => cancelCardPointer(event, card));
  card.addEventListener('dragstart', (event) => event.preventDefault());
  return card;
}

function makeEditor(task) {
  const card = node('article', 'vine__card vine__card--editing');
  card.dataset.taskId = String(task.id);
  card.dataset.tone = toneOf(task);
  card.setAttribute('role', 'listitem');
  card.tabIndex = -1;
  card.style.setProperty('--phase', `-${(Math.abs(Number(task.id)) * 1.3 % 7).toFixed(2)}s`);

  const tendril = document.createElementNS(SVG_NS, 'svg');
  tendril.setAttribute('class', 'vine__tendril');
  tendril.setAttribute('aria-hidden', 'true');
  card.append(tendril);

  const editor = node('div', 'vine__editor');
  const head = node('div', 'vine__editor__head');
  head.append(node('span', '', '编辑待办'));
  const close = node('button', 'vine__editor__close');
  close.type = 'button';
  close.title = '取消编辑';
  close.setAttribute('aria-label', '取消编辑');
  close.append(svgIcon('close'));
  close.addEventListener('click', cancelEdit);
  head.append(close);
  editor.append(head);

  const title = node('input', 'vine__editor__title');
  title.type = 'text';
  title.placeholder = '要做什么？';
  title.value = editing?.title || task.title || '';
  title.setAttribute('aria-label', '待办标题');
  title.addEventListener('input', () => {
    if (!editing) return;
    editing.title = title.value;
    syncEditorValidation(editor);
  });
  bindEditorKeys(title, {
    multiline: false,
    onSubmit: () => { void submitEdit(); },
    onCancel: cancelEdit,
  });
  editor.append(title);
  const titleError = node('span', 'vine__editor__error vine__editor__error--title');
  titleError.setAttribute('role', 'alert');
  titleError.hidden = true;
  editor.append(titleError);

  const detailsLabel = node('label', 'vine__editor__label', '详细信息');
  const details = node('textarea', 'vine__editor__details');
  details.rows = 5;
  details.placeholder = '可换行填写详细信息…';
  details.value = editing?.details ?? '';
  details.setAttribute('aria-label', '详细信息');
  details.addEventListener('input', () => {
    if (!editing) return;
    editing.details = details.value;
    syncEditorValidation(editor);
    scheduleRegions();
  });
  bindEditorKeys(details, {
    multiline: true,
    onSubmit: () => { void submitEdit(); },
    onCancel: cancelEdit,
  });
  detailsLabel.append(details);
  editor.append(detailsLabel);
  const detailsError = node('span', 'vine__editor__error vine__editor__error--details');
  detailsError.setAttribute('role', 'alert');
  detailsError.hidden = true;
  editor.append(detailsError);

  const more = node('details', 'vine__editor__more');
  const summary = node('summary', 'vine__editor__summary', '截止日期与备注');
  more.append(summary);
  const fields = node('div', 'vine__editor__fields');
  const dateLabel = node('label', 'vine__editor__label', '截止日期');
  const date = node('input', 'vine__editor__date');
  date.type = 'date';
  date.value = editing?.date || dateKey(task.deadlineRaw);
  date.setAttribute('aria-label', '截止日期');
  date.addEventListener('input', () => { if (editing) editing.date = date.value; });
  dateLabel.append(date);
  const noteLabel = node('label', 'vine__editor__label', '备注');
  const note = node('textarea', 'vine__editor__note');
  note.maxLength = 500;
  note.placeholder = '补充一点细节…';
  note.value = editing?.note || task.action || '';
  note.setAttribute('aria-label', '备注');
  note.addEventListener('input', () => { if (editing) editing.note = note.value; });
  bindEditorKeys(note, {
    multiline: true,
    onSubmit: () => { void submitEdit(); },
    onCancel: cancelEdit,
  });
  noteLabel.append(note);
  fields.append(dateLabel, noteLabel);
  more.append(fields);
  more.addEventListener('toggle', scheduleRegions);
  editor.append(more);

  const actions = node('div', 'vine__editor__actions');
  const cancel = node('button', 'vine__editor__button vine__editor__button--ghost', '取消');
  cancel.type = 'button';
  cancel.addEventListener('click', cancelEdit);
  const submit = node('button', 'vine__editor__button vine__editor__button--primary', '保存修改');
  submit.type = 'button';
  submit.addEventListener('click', () => { void submitEdit(); });
  actions.append(cancel, submit);
  editor.append(actions);
  card.append(editor);
  return card;
}

function makeComposer() {
  const card = node('article', 'vine__card vine__card--composing');
  card.dataset.taskId = 'new';
  card.setAttribute('role', 'listitem');
  card.setAttribute('aria-label', '新建待办');
  card.tabIndex = -1;
  card.style.setProperty('--phase', '0s');

  const tendril = document.createElementNS(SVG_NS, 'svg');
  tendril.setAttribute('class', 'vine__tendril');
  tendril.setAttribute('aria-hidden', 'true');
  card.append(tendril);

  const form = node('form', 'vine__editor');
  const head = node('div', 'vine__editor__head');
  head.append(node('span', '', '新建待办'));
  const close = node('button', 'vine__editor__close');
  close.type = 'button';
  close.title = '取消新建';
  close.setAttribute('aria-label', '取消新建');
  close.append(svgIcon('close'));
  close.addEventListener('click', cancelComposer);
  head.append(close);
  form.append(head);

  const title = node('input', 'vine__editor__title');
  title.type = 'text';
  title.placeholder = '要做什么？';
  title.value = composer?.title || '';
  title.setAttribute('aria-label', '待办标题');
  const submit = node('button', 'vine__editor__button vine__editor__button--primary', '添加待办');
  submit.type = 'submit';
  title.addEventListener('input', () => {
    if (composer) composer.title = title.value;
    syncEditorValidation(form);
  });
  bindEditorKeys(title, {
    multiline: false,
    onSubmit: () => { void submitComposer(); },
    onCancel: cancelComposer,
  });
  form.append(title);
  const titleError = node('span', 'vine__editor__error vine__editor__error--title');
  titleError.setAttribute('role', 'alert');
  titleError.hidden = true;
  form.append(titleError);

  const detailsLabel = node('label', 'vine__editor__label', '详细信息');
  const details = node('textarea', 'vine__editor__details');
  details.rows = 5;
  details.placeholder = '可换行填写详细信息…';
  details.value = composer?.details || '';
  details.setAttribute('aria-label', '详细信息');
  details.addEventListener('input', () => {
    if (composer) composer.details = details.value;
    syncEditorValidation(form);
    scheduleRegions();
  });
  bindEditorKeys(details, {
    multiline: true,
    onSubmit: () => { void submitComposer(); },
    onCancel: cancelComposer,
  });
  detailsLabel.append(details);
  form.append(detailsLabel);
  const detailsError = node('span', 'vine__editor__error vine__editor__error--details');
  detailsError.setAttribute('role', 'alert');
  detailsError.hidden = true;
  form.append(detailsError);

  const more = node('details', 'vine__editor__more');
  more.open = !!composer?.expanded;
  more.append(node('summary', 'vine__editor__summary', '截止日期与备注'));
  const fields = node('div', 'vine__editor__fields');
  const dateLabel = node('label', 'vine__editor__label', '截止日期');
  const date = node('input', 'vine__editor__date');
  date.type = 'date';
  date.value = composer?.date || '';
  date.setAttribute('aria-label', '截止日期');
  date.addEventListener('input', () => { if (composer) composer.date = date.value; });
  dateLabel.append(date);
  const noteLabel = node('label', 'vine__editor__label', '备注');
  const note = node('textarea', 'vine__editor__note');
  note.maxLength = 500;
  note.placeholder = '补充一点细节…';
  note.value = composer?.note || '';
  note.setAttribute('aria-label', '备注');
  note.addEventListener('input', () => { if (composer) composer.note = note.value; });
  bindEditorKeys(note, {
    multiline: true,
    onSubmit: () => { void submitComposer(); },
    onCancel: cancelComposer,
  });
  noteLabel.append(note);
  fields.append(dateLabel, noteLabel);
  more.append(fields);
  more.addEventListener('toggle', () => {
    if (!composer) return;
    composer.expanded = more.open;
    render();
  });
  form.append(more);

  const actions = node('div', 'vine__editor__actions');
  const cancel = node('button', 'vine__editor__button vine__editor__button--ghost', '取消');
  cancel.type = 'button';
  cancel.addEventListener('click', cancelComposer);
  actions.append(cancel, submit);
  form.append(actions);
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void submitComposer();
  });
  card.append(form);
  return card;
}

function drawTendril(card, geometry) {
  const rx = geometry.isLeft ? geometry.width - VINE.ringInset : VINE.ringInset;
  const ry = -6;
  const sx = geometry.x - geometry.left;
  const sy = geometry.y - 14 - geometry.top;
  const side = geometry.isLeft ? -1 : 1;
  card.querySelector('.vine__tendril').innerHTML = `
    <path d="M${sx},${sy} C${sx + side * 16},${sy - 14} ${rx - side * 4},${ry - 36} ${rx},${ry - 6}" fill="none" stroke="#5db27a" stroke-width="2" stroke-linecap="round"/>
    <path d="M${sx + side * 9},${sy - 6} q${side * 7},-9 ${side * 12},-2 q${side * 3},6 ${-side * 3},6" fill="none" stroke="#5db27a" stroke-width="1.3" stroke-linecap="round"/>
    <circle cx="${rx}" cy="${ry}" r="6.5" fill="none" stroke="rgb(var(--tone))" stroke-width="2.4" style="filter:drop-shadow(0 0 3px rgb(var(--tone)))"/>`;
}

function syncActionState() {
  const writable = canWrite();
  cards.forEach(({ element }) => {
    const done = element.querySelector('.vine__done');
    if (done) done.disabled = busy || !writable;
    element.setAttribute('aria-busy', busy ? 'true' : 'false');
    if (element.classList.contains('vine__card--editing')) {
      element.querySelectorAll('input, textarea, summary, button').forEach((control) => {
        control.disabled = busy;
      });
      syncEditorValidation(element);
    }
  });
  if (composerElement) {
    composerElement.setAttribute('aria-busy', busy ? 'true' : 'false');
    composerElement.querySelectorAll('input, textarea, summary, button').forEach((control) => {
      control.disabled = busy;
    });
    syncEditorValidation(composerElement);
  }
}

function syncCards(tasks) {
  const writable = canWrite();
  const live = new Set(tasks.map((task) => task.id));
  cards.forEach((entry, id) => {
    if (live.has(id)) return;
    summaryObserver?.unobserve(entry.element);
    entry.element.remove();
    cards.delete(id);
    // 任务已从看板消失（含删除）：摘要缓存与排队项一并丢弃，不给已删任务留尾巴。
    summaryQueue.forget(id);
  });
  tasks.forEach((task, index) => {
    const isEditing = !!editing && editing.id === task.id;
    const signature = JSON.stringify([cardSignature(task, writable, isEditing), isEditing ? 'editor' : 'card']);
    let entry = cards.get(task.id);
    if (!entry || entry.signature !== signature) {
      const element = isEditing ? makeEditor(task) : makeCard(task, writable);
      if (entry) {
        summaryObserver?.unobserve(entry.element);
        entry.element.replaceWith(element);
      } else hang.append(element);
      entry = { element, signature };
      cards.set(task.id, entry);
    }
    if (!isEditing) observeCard(entry.element);
    const geometry = cardGeometry(index);
    const card = entry.element;
    card.classList.toggle('vine__card--editing', isEditing);
    if (drag?.active && drag.taskId === task.id) {
      // 拖动中的卡片跟随指针，留在原来那一侧；其余卡片按预览顺序换位。
      card.classList.add('is-dragging');
      card.setAttribute('aria-grabbed', 'true');
      return;
    }
    card.classList.remove('is-dragging');
    card.removeAttribute('aria-grabbed');
    card.classList.toggle('vine__card--left', geometry.isLeft);
    card.classList.toggle('vine__card--right', !geometry.isLeft);
    card.style.left = `${geometry.left}px`;
    card.style.top = `${geometry.top}px`;
    card.style.width = `${geometry.width}px`;
    card.style.setProperty('--in-delay', `${cardAppearDelay(index)}ms`);
    drawTendril(card, geometry);
  });

  if (composer && writable) {
    if (!composerElement) {
      composerElement = makeComposer();
      hang.append(composerElement);
    }
    const geometry = cardGeometry(tasks.length);
    composerElement.classList.toggle('vine__card--left', geometry.isLeft);
    composerElement.classList.toggle('vine__card--right', !geometry.isLeft);
    composerElement.style.left = `${geometry.left}px`;
    composerElement.style.top = `${geometry.top}px`;
    composerElement.style.width = `${geometry.width}px`;
    composerElement.style.setProperty('--in-delay', `${cardAppearDelay(tasks.length)}ms`);
    drawTendril(composerElement, geometry);
  } else if (composerElement) {
    composerElement.remove();
    composerElement = null;
  }

  // DOM 顺序也跟随看板，避免无障碍列表顺序与视觉顺序不一致；只在真的换序时移动节点。
  tasks.forEach((task, index) => {
    const card = cards.get(task.id).element;
    const current = hang.children[index];
    if (current !== card) hang.insertBefore(card, current || null);
  });
  if (composerElement) hang.append(composerElement);
  syncActionState();
}

function renderStatus() {
  status.textContent = '';
  if (machine.mode === 'hidden' || machine.mode === 'peek') {
    status.hidden = true;
    return;
  }
  if (board.error) {
    status.append(document.createTextNode(board.error));
    const retry = node('button', '', '重试');
    retry.type = 'button';
    retry.addEventListener('click', () => { void board.load(true); });
    status.append(retry);
    status.hidden = false;
    return;
  }
  if (board.loading && !board.board) {
    status.textContent = '正在读取待办…';
    status.hidden = false;
    return;
  }
  if (board.board && !supportsTaskDetails(board.board)) {
    status.textContent = TASK_DETAILS_CAPABILITY_ERROR;
    status.hidden = false;
    return;
  }
  status.hidden = true;
}

function renderScroll(contentBottom) {
  const tasks = todoTasks(board.tasks, board.order);
  const extraBottom = machine.mode === 'open' && composerElement
    ? Math.max(0, cardGeometry(tasks.length).top + composerElement.offsetHeight + VINE.tail - (openLength(rowCount(tasks)) - 6))
    : 0;
  scroll = machine.mode === 'open'
    ? clampScroll(scroll, {
      taskCount: rowCount(tasks),
      viewportHeight: window.innerHeight,
      extraBottom,
      contentBottom,
    })
    : 0;
  root.style.setProperty('--scroll', `${-scroll}px`);
}

function scheduleRegions() {
  if (regionFrame) return;
  regionFrame = requestAnimationFrame(() => {
    regionFrame = 0;
    sendRegions();
  });
}

const rectOf = (element) => {
  const rect = element.getBoundingClientRect();
  return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
};

async function sendRegions() {
  if (typeof invoke !== 'function' || !token) return;
  const statusBox = status.hidden ? null : rectOf(status);
  const tasks = todoTasks(board.tasks, board.order);
  const count = rowCount(tasks);
  const heightById = new Map([...cards].map(([id, entry]) => [id, entry.element.offsetHeight]));
  const cardHeights = tasks.map((task) => heightById.get(task.id));
  if (composerElement) cardHeights.push(composerElement.offsetHeight);
  const tipBox = tipGeometryFor(machine.mode, tasks);
  const extraInteractive = [];
  if (!detail.hidden) extraInteractive.push({ id: 'vine-detail', rect: rectOf(detail) });
  if (!menu.hidden) extraInteractive.push({ id: 'vine-menu', rect: rectOf(menu) });
  if (!confirmDialog.hidden) extraInteractive.push({ id: 'vine-confirm', rect: rectOf(confirmDialog) });
  if (toast.classList.contains('is-visible')) extraInteractive.push({ id: 'vine-toast', rect: rectOf(toast) });
  const params = layoutRegions({
    mode: machine.mode,
    taskCount: count,
    viewportHeight: window.innerHeight,
    scroll,
    cardHeights,
    statusRect: statusBox,
    extraInteractive,
    tipTop: tipBox.top,
  });
  regionQueue = regionQueue.catch(() => {}).then(async () => {
    try {
      await invoke('plugin_rpc', { token, method: 'window.setRegions', params });
    } catch (error) {
      console.warn('藤蔓交互区域上报失败', error);
    }
  });
}

function clearPeekTimers() {
  clearTimeout(peekTimer);
  clearTimeout(peekLeaveTimer);
  clearTimeout(overduePeekTimer);
  peekTimer = 0;
  peekLeaveTimer = 0;
  overduePeekTimer = 0;
}

function resetHoverState() {
  hotzoneInside = false;
  tipInside = false;
  clearPeekTimers();
}

function setMode(event) {
  const previous = machine.mode;
  machine.transition(event);
  if (previous === 'peek' || machine.mode !== 'peek') clearPeekTimers();
  if (machine.mode !== 'open') {
    cancelDrag();
    detailId = null;
    editing = null;
    composer = null;
    delete detail.dataset.taskId;
    closeConfirm();
    closeMenu();
  }
  render();
  // 生长/收回动画结束后再报一次，避免动画中间的区域与最终布局不一致。
  window.setTimeout(scheduleRegions, 850);
}

async function syncMenuVisibility() {
  if (typeof invoke !== 'function' || !token) return;
  const visible = !entryVisible;
  if (menuVisibilitySent === visible) return;
  try {
    await invoke('plugin_rpc', {
      token,
      method: 'menu.setVisible',
      params: { visible },
    });
    menuVisibilitySent = visible;
  } catch (error) {
    console.warn('藤蔓菜单显隐同步失败', error);
  }
}

async function saveVineSetting(key, value) {
  if (typeof invoke !== 'function' || !token) return;
  try {
    await call('settings.save', { [key]: value });
    try {
      publishVineSettingsChanged(window.localStorage, {
        vine_entry_visible: entryVisible,
        vine_tip_shown: tipShown,
        vine_peek_on_overdue: peekOnOverdue,
      });
    } catch (_) { /* 存储事件只是加速同步；侧车仍是权威数据源。 */ }
  } catch (error) {
    console.warn(`藤蔓设置保存失败：${key}`, error);
  }
}

function hideVine({ announce = true, persist = true, effects = true } = {}) {
  if (machine.mode !== 'stub' && machine.mode !== 'open') return;
  const rect = tip.getBoundingClientRect();
  resetHoverState();
  cancelFling();
  entryVisible = false;
  setMode('hide');
  if (effects && rect.width > 0 && rect.height > 0) spawnEntryBubbles(rect);
  if (persist) void saveVineSetting('vine_entry_visible', false);
  void syncMenuVisibility();
  if (announce && !tipShown) {
    tipShown = true;
    void saveVineSetting('vine_tip_shown', true);
    showToast('藤蔓收起来了。右键小灯笼鱼 →「种下藤蔓」，或把鼠标贴到右上角顶边停一下，就能种回来。', '', null, 5200);
  }
}

function plantVine({ announce = true, persist = true } = {}) {
  resetHoverState();
  cancelFling();
  entryVisible = true;
  if (machine.mode === 'hidden' || machine.mode === 'peek') setMode('activate');
  else render();
  if (persist) void saveVineSetting('vine_entry_visible', true);
  void syncMenuVisibility();
  if (announce) showToast('🌱 藤蔓种回来了', '', null, 1600);
  refreshBoard();
}

function applyEntryVisibility() {
  if (entryVisible) {
    if (machine.mode === 'hidden' || machine.mode === 'peek') {
      plantVine({ announce: true, persist: false });
    }
  } else if (machine.mode === 'stub' || machine.mode === 'open') {
    hideVine({ announce: true, persist: false, effects: false });
  }
}

const applyAISettings = (settings) => {
  aiEnabled = settings?.ai?.enabled === true || settings?.ai_enabled === true;
  aiKnown = true;
};

async function loadAIState() {
  if (typeof invoke !== 'function' || !token) return;
  const before = aiAvailable();
  try {
    applyAISettings(await call('ai.get'));
  } catch (_) {
    // 旧 sidecar 没有 AI 能力时保持总结区隐藏，原文与 Task 操作仍可用。
    aiEnabled = false;
    aiKnown = true;
  }
  if (detailId !== null) render();
  // AI 开关变化后让可见卡片重新走一次队列，命中缓存的不会重复请求。
  if (before !== aiAvailable()) reobserveCards();
}

async function loadVineSettings() {
  if (typeof invoke !== 'function' || !token) return;
  try {
    const settings = await call('settings.get');
    const saved = readVineSettings(settings);
    entryVisible = saved.vine_entry_visible;
    tipShown = saved.vine_tip_shown;
    peekOnOverdue = saved.vine_peek_on_overdue;
    applyAISettings(settings);
    applyEntryVisibility();
  } catch (error) {
    console.warn('藤蔓偏好读取失败，使用默认值', error);
  }
  await syncMenuVisibility();
}

function startPeek(glow = '', autoHideMs = 0) {
  if (machine.mode === 'hidden') {
    clearTimeout(peekTimer);
    clearTimeout(peekLeaveTimer);
    peekTimer = 0;
    peekLeaveTimer = 0;
    peekGlow = glow;
    setMode('peek');
  } else if (machine.mode === 'peek') {
    peekGlow = glow || peekGlow;
    render();
  } else {
    return;
  }
  clearTimeout(overduePeekTimer);
  overduePeekTimer = 0;
  if (autoHideMs > 0) {
    overduePeekTimer = setTimeout(() => {
      overduePeekTimer = 0;
      unpeek();
    }, autoHideMs);
  }
}

function unpeek() {
  if (machine.mode !== 'peek') return;
  peekGlow = '';
  clearTimeout(overduePeekTimer);
  overduePeekTimer = 0;
  setMode('leave');
}

function schedulePeekLeave() {
  clearTimeout(peekLeaveTimer);
  peekLeaveTimer = 0;
  if (machine.mode !== 'peek' || hotzoneInside || tipInside) return;
  peekLeaveTimer = setTimeout(() => {
    peekLeaveTimer = 0;
    unpeek();
  }, VINE.peekLeaveMs);
}

function handlePluginHover(event) {
  if (event.detail?.id !== 'vine-hotzone') return;
  hotzoneInside = !!event.detail.inside;
  clearTimeout(peekTimer);
  peekTimer = 0;
  if (hotzoneInside) {
    clearTimeout(peekLeaveTimer);
    peekLeaveTimer = 0;
    clearTimeout(overduePeekTimer);
    overduePeekTimer = 0;
    if (machine.mode === 'hidden') {
      peekTimer = setTimeout(() => {
        peekTimer = 0;
        if (hotzoneInside && machine.mode === 'hidden') startPeek();
      }, VINE.hotzoneDwellMs);
    }
  } else {
    schedulePeekLeave();
  }
}

const toggle = () => setMode(machine.mode === 'stub' ? 'open' : 'close');
const activateTip = () => {
  if (performance.now() < suppressFlingClickUntil) return;
  if (machine.mode === 'stub') setMode('open');
  else if (machine.mode === 'open' && canWrite() && !composer) startComposer();
  else if (machine.mode === 'peek') plantVine();
};

// 只有明确点击藤根/藤顶才会收回；失焦、截图、切窗口都不会。
const toggleFromRoot = () => {
  if (performance.now() < suppressFlingClickUntil) return;
  if (machine.mode !== 'stub' && machine.mode !== 'open') return;
  toggle();
};

function openVineMenu(x, y) {
  const actions = {
    create: () => startComposer(),
    close: () => setMode('close'),
    hide: () => hideVine(),
    plant: () => plantVine(),
  };
  const items = vineMenuItems({
    mode: machine.mode,
    writable: canWrite(),
    busy,
    composerOpen: !!composer,
  }).map((item) => ({ ...item, action: actions[item.id] }));
  openMenu(items, x, y);
}

/* ── toast / 通用右键菜单 ───────────────────────────── */

function hideToast() {
  clearTimeout(toastTimer);
  toast.classList.remove('is-visible');
  toast.setAttribute('aria-hidden', 'true');
  pendingToastAction = null;
  toastActionButton.hidden = true;
  toastActionButton.onclick = null;
  scheduleRegions();
}

function showToast(message, actionLabel = '', action = null, duration = 2600) {
  clearTimeout(toastTimer);
  toastText.textContent = message;
  pendingToastAction = action;
  toastActionButton.textContent = actionLabel || '撤销';
  toastActionButton.hidden = !action;
  toastActionButton.onclick = action ? () => {
    const run = pendingToastAction;
    hideToast();
    if (run) run();
  } : null;
  toast.classList.add('is-visible');
  toast.setAttribute('aria-hidden', 'false');
  toastTimer = setTimeout(hideToast, action ? 5200 : duration);
  scheduleRegions();
}

function closeMenu() {
  if (!menuOpen && menu.hidden) return;
  menuOpen = false;
  menu.hidden = true;
  scheduleRegions();
}

function openMenu(items, x, y, header = null) {
  menu.setAttribute('aria-label', header ? '卡片操作' : '藤蔓操作');
  menu.textContent = '';
  if (header) {
    const head = node('div', 'vine__menu__head');
    const text = node('div');
    text.append(
      node('b', 'vine__menu__title', header.title || ''),
      node('span', 'vine__menu__subtitle', header.subtitle || ''),
    );
    head.append(text);
    const close = node('button', 'vine__menu__close');
    close.type = 'button';
    close.title = '关闭';
    close.setAttribute('aria-label', '关闭菜单');
    close.append(svgIcon('close'));
    close.addEventListener('click', (event) => {
      event.stopPropagation();
      closeMenu();
    });
    head.append(close);
    menu.append(head);
  }
  items.forEach((item) => {
    if (item.separator) {
      menu.append(node('div', 'vine__menu__separator'));
      return;
    }
    const button = node('button', `vine__menu__item${item.primary ? ' vine__menu__item--primary' : ''}${item.danger ? ' vine__menu__item--danger' : ''}`);
    button.type = 'button';
    button.setAttribute('role', 'menuitem');
    button.append(svgIcon(item.icon || 'note'), node('span', '', item.label));
    button.addEventListener('click', () => {
      closeMenu();
      item.action();
    });
    menu.append(button);
  });
  menu.hidden = false;
  menuOpen = true;
  const rect = menu.getBoundingClientRect();
  const left = Math.min(Math.max(6, x), window.innerWidth - rect.width - 6);
  const top = Math.min(Math.max(6, y), window.innerHeight - rect.height - 6);
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
  scheduleRegions();
  const first = menu.querySelector('.vine__menu__item');
  if (first) setTimeout(() => first.focus(), 20);
}

function openCardMenu(task, x, y) {
  const items = cardMenuItems(task, { writable: canWrite() && !busy }).map((item) => {
    if (item.separator) return item;
    const actions = {
      detail: () => openDetail(task.id),
      done: () => openConfirm(task, 'done'),
      pin: () => { void togglePin(task); },
      important: () => { void toggleImportant(task); },
      edit: () => startEdit(task),
      ignore: () => { void performAction(task, 'dismiss'); },
      delete: () => openConfirm(task, 'delete'),
    };
    return { ...item, action: actions[item.id] };
  });
  const subtitle = [sourceMeta(task).label, dueText(task)].filter(Boolean).join(' · ');
  openMenu(items, x, y, { title: task.title, subtitle });
}

/* ── 分级确认弹层 ───────────────────────────────────── */

function closeConfirm() {
  if (!pendingConfirm && confirmDialog.hidden) return;
  pendingConfirm = null;
  confirmDialog.hidden = true;
  confirmDialog.textContent = '';
  scheduleRegions();
}

function openConfirm(task, action) {
  if (busy || !canWrite()) return;
  const current = taskById(task.id);
  if (!current) return;
  closeMenu();
  // 确认级别按整批任务决定：完成会把同标题同截止的重复消息一起处理，
  // 代表卡片不重要、批次里却藏着重要任务时，必须先输入短语才能提交。
  const batch = actionBatch(board.tasks, board.order, current, action);
  pendingConfirm = {
    taskId: current.id,
    plan: confirmPlan(current, action, batch),
    checked: false,
    typed: '',
  };
  renderConfirm();
  scheduleRegions();
  requestAnimationFrame(() => {
    const focusTarget = confirmDialog.querySelector('.vine__confirm__input')
      || confirmDialog.querySelector('.vine__confirm__checkbox')
      || confirmDialog.querySelector('.vine__confirm__button--primary');
    focusTarget?.focus();
  });
}

function renderConfirm() {
  if (!pendingConfirm) {
    closeConfirm();
    return;
  }
  const { plan } = pendingConfirm;
  confirmDialog.textContent = '';
  confirmDialog.hidden = false;
  confirmDialog.setAttribute('aria-label', plan.title);

  const head = node('div', 'vine__confirm__head');
  head.append(node('h3', 'vine__confirm__title', plan.title));
  const close = node('button', 'vine__confirm__close');
  close.type = 'button';
  close.title = plan.cancelLabel;
  close.setAttribute('aria-label', plan.cancelLabel);
  close.append(svgIcon('close'));
  close.addEventListener('click', closeConfirm);
  head.append(close);
  confirmDialog.append(head);
  confirmDialog.append(node('p', 'vine__confirm__text', plan.description));

  const submit = node('button', 'vine__confirm__button vine__confirm__button--primary', plan.confirmLabel);
  submit.type = 'button';
  pendingConfirm.submit = submit;
  const syncSubmit = () => {
    submit.disabled = busy || !confirmReady(plan, pendingConfirm);
  };
  pendingConfirm.sync = syncSubmit;

  if (plan.mode === 'phrase') {
    confirmDialog.append(node('p', 'vine__confirm__hint', plan.hint));
    const input = node('input', 'vine__confirm__input');
    input.type = 'text';
    input.value = pendingConfirm.typed;
    input.placeholder = plan.phrase;
    input.setAttribute('aria-label', plan.phrase);
    input.autocomplete = 'off';
    const mismatch = node('p', 'vine__confirm__error');
    mismatch.setAttribute('role', 'alert');
    mismatch.hidden = true;
    input.addEventListener('input', () => {
      pendingConfirm.typed = input.value;
      const ready = confirmReady(plan, pendingConfirm);
      mismatch.hidden = ready || input.value === '';
      mismatch.textContent = plan.mismatch;
      syncSubmit();
    });
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeConfirm();
        return;
      }
      if (event.key === 'Enter' && !event.isComposing && !submit.disabled) {
        event.preventDefault();
        event.stopPropagation();
        submit.click();
      }
    });
    confirmDialog.append(input, mismatch);
  } else {
    const label = node('label', 'vine__confirm__check');
    const checkbox = node('input', 'vine__confirm__checkbox');
    checkbox.type = 'checkbox';
    checkbox.checked = pendingConfirm.checked;
    checkbox.addEventListener('change', () => {
      pendingConfirm.checked = checkbox.checked;
      syncSubmit();
    });
    label.append(checkbox, node('span', '', plan.checkboxLabel));
    confirmDialog.append(label);
  }

  const actions = node('div', 'vine__confirm__actions');
  const cancel = node('button', 'vine__confirm__button', plan.cancelLabel);
  cancel.type = 'button';
  cancel.disabled = busy;
  cancel.addEventListener('click', closeConfirm);
  pendingConfirm.cancel = cancel;
  pendingConfirm.controls = Array.from(confirmDialog.querySelectorAll('input'));
  submit.addEventListener('click', () => { void runConfirmedAction(); });
  actions.append(cancel, submit);
  confirmDialog.append(actions);
  syncSubmit();
}

/** 忙碌时只改禁用态，不重建弹层，避免打断正在输入的确认短语。 */
function syncConfirmState() {
  if (!pendingConfirm) return;
  pendingConfirm.controls?.forEach((control) => { control.disabled = busy; });
  if (pendingConfirm.cancel) pendingConfirm.cancel.disabled = busy;
  pendingConfirm.sync?.();
}

async function runConfirmedAction() {
  const state = pendingConfirm;
  if (!state || busy || !canWrite()) return;
  const task = taskById(state.taskId);
  if (!task || !confirmReady(state.plan, state)) return;
  const phrase = confirmText(state.plan, state);
  closeConfirm();
  if (state.plan.action === 'delete') await deleteTask(task, { confirmText: phrase });
  else await performAction(task, 'done', { confirmText: phrase });
}

/* ── 详情 ───────────────────────────────────────────── */

const originHint = (text) => node('p', 'vine__detail__hint', text);

const loadOriginMedia = async (taskId, item) => {
  const taskKey = String(taskId);
  const mediaKey = String(item.id || '');
  const targets = () => Array.from(detail.querySelectorAll(
    `[data-origin-media-task="${taskKey}"][data-origin-media-id="${mediaKey}"]`,
  ));
  try {
    const result = await call('tasks.media', { taskId: taskKey, mediaId: mediaKey });
    if (!result || !result.dataUrl) throw new Error('图片不可用');
    targets().forEach((target) => {
      const image = document.createElement('img');
      image.className = 'vine__detail__origin-img';
      image.alt = '原文图片';
      image.loading = 'lazy';
      image.decoding = 'async';
      image.src = result.dataUrl;
      target.replaceWith(image);
    });
  } catch (_error) {
    targets().forEach((target) => {
      target.textContent = '图片不可用';
      target.classList.add('is-muted');
    });
  }
};

const renderOriginMedia = (task, item) => {
  const figure = node('figure', 'vine__detail__origin-media');
  if (!item) {
    figure.append(originHint('图片'));
    return figure;
  }
  if (item.state !== 'ready') {
    figure.append(originHint(item.reason === 'over_limit' ? '图片超出可显示大小' : '图片未缓存'));
    return figure;
  }
  const hint = originHint('图片加载中…');
  hint.dataset.originMediaTask = String(task.id);
  hint.dataset.originMediaId = String(item.id);
  figure.append(hint);
  void loadOriginMedia(task.id, item);
  return figure;
};

const loadOrigin = async (task, body, { onLoaded = () => {} } = {}) => {
  body.textContent = '';
  body.append(originHint('正在读取原文…'));
  let result;
  try {
    result = await call('tasks.origin', { taskId: String(task.id) });
  } catch (error) {
    body.textContent = '';
    body.append(originHint(`原文读取失败：${errorText(error)}`));
    body.dataset.loaded = '1';
    onLoaded();
    return;
  }
  const blocks = Array.isArray(result.blocks) ? result.blocks : [];
  const media = Array.isArray(result.media) ? result.media : [];
  const byId = new Map(media.filter((item) => item.id).map((item) => [String(item.id), item]));
  const byOrder = new Map(media.map((item) => [Number(item.order), item]));
  const used = new Set();
  body.textContent = '';
  blocks.forEach((block) => {
    if (!block || typeof block !== 'object') return;
    if (block.type === 'text' || block.type === 'card') {
      const text = String(block.text || '');
      if (!text) return;
      body.append(node(
        'p',
        `vine__detail__origin-text${block.type === 'card' ? ' vine__detail__origin-text--card' : ''}`,
        block.type === 'card' ? `[卡片] ${text}` : text,
      ));
    } else if (block.type === 'media') {
      const item = (block.id && byId.get(String(block.id))) || byOrder.get(Number(block.order));
      if (item) used.add(String(item.id));
      body.append(renderOriginMedia(task, item));
    }
  });
  media.forEach((item) => {
    if (!used.has(String(item.id))) body.append(renderOriginMedia(task, item));
  });
  if (!body.childNodes.length) body.append(originHint('没有缓存原文。'));
  body.dataset.loaded = '1';
  onLoaded();
};

const renderOriginalSource = (task, source) => {
  const section = node('section', 'vine__detail__source-section');
  const head = node('div', 'vine__detail__source-head');
  head.append(node('span', 'vine__detail__source-label', source.label || '原始消息'));
  head.append(node('time', 'vine__detail__source-time', sourceTimeLabel(source.time)));
  section.append(head);

  const content = node('div', 'vine__detail__source-content');
  const byId = new Map(source.media.map((item) => [item.id, item]));
  const byOrder = new Map(source.media.map((item) => [item.order, item]));
  const used = new Set();
  let hasContent = false;
  source.blocks.forEach((block) => {
    if (block.type === 'text' || block.type === 'card') {
      const text = String(block.text || '');
      if (!text) return;
      hasContent = true;
      content.append(node(
        'p',
        `vine__detail__origin-text${block.type === 'card' ? ' vine__detail__origin-text--card' : ''}`,
        block.type === 'card' ? `[卡片] ${text}` : text,
      ));
    } else if (block.type === 'media') {
      const item = (block.id && byId.get(block.id)) || byOrder.get(block.order);
      if (item) used.add(item.id);
      hasContent = true;
      content.append(renderOriginMedia(task, item));
    }
  });
  source.media.forEach((item) => {
    if (used.has(item.id)) return;
    hasContent = true;
    content.append(renderOriginMedia(task, item));
  });
  if (source.suppressed) content.append(originHint('这段来源与待办信息重复，已收起重复文本。'));
  else if (!hasContent) content.append(originHint('这条来源没有可显示的文本或媒体。'));
  section.append(content);
  return section;
};

const loadSources = async (task, body, { taskFieldsVisible = true, onLoaded = () => {} } = {}) => {
  body.textContent = '';
  body.append(originHint('正在读取原文…'));
  let result;
  try {
    result = await call('tasks.sources', { taskId: String(task.id) });
  } catch (error) {
    body.textContent = '';
    body.append(originHint(`原文读取失败：${errorText(error)}`));
    body.dataset.loaded = '1';
    onLoaded();
    return;
  }
  const view = originalSourceSections(task, result, { taskFieldsVisible });
  body.textContent = '';
  view.sections.forEach((source) => body.append(renderOriginalSource(task, source)));
  if (view.missingSources.length) {
    body.append(originHint(`${view.missingSources.length} 条来源消息已不可用。`));
  }
  if (view.fallbackUsed) {
    originalSourceFallbackBlocks(view, { taskFieldsVisible })
      .forEach((text) => body.append(node('p', 'vine__detail__origin-text', text)));
    // Task 字段已在本区域顶部展示时不再重复回退，只说明来源不可读。
    body.append(originHint(taskFieldsVisible
      ? '没有可读的原始消息。'
      : '没有可读原始消息，已回退到待办详细信息。'));
  } else if (!view.sections.length && !view.missingSources.length) {
    body.append(originHint('没有缓存原文。'));
  }
  body.dataset.loaded = '1';
  onLoaded();
};

/* ── 详情 AI 摘要：复用卡片队列的缓存与在途请求 ───────── */

const summaryEntry = (task) => summaryQueue.get(task.id) || {
  loading: false,
  refreshing: false,
  result: null,
  error: '',
  notice: '',
};

const refreshSummary = (task) => {
  const entry = summaryQueue.get(task.id);
  if (entry?.loading || entry?.refreshing) return;
  void summaryQueue.enqueue(task.id, { force: true });
};

const appendSummaryText = (element, text) => {
  summaryTextParts(text).forEach((part) => {
    element.append(part.time ? node('mark', 'vine__detail__ai-time', part.text) : document.createTextNode(part.text));
  });
  return element;
};

const renderAISummary = (task, state) => {
  const view = aiSummaryView({
    known: aiKnown,
    enabled: aiEnabled,
    loading: state.loading,
    refreshing: state.refreshing,
    result: state.result,
    error: state.error,
    notice: state.notice,
  });
  if (!view.visible) return null;
  const section = node('section', 'vine__detail__ai');
  section.setAttribute('aria-busy', view.loading || view.refreshing ? 'true' : 'false');
  const head = node('div', 'vine__detail__ai-head');
  head.append(node('span', 'vine__detail__ai-label', 'AI 摘要'));
  if (view.cached) head.append(node('span', 'vine__detail__ai-cache', '已缓存'));
  section.append(head);
  if (view.loading) section.append(originHint('正在生成摘要…'));
  if (view.refreshing) section.append(originHint('正在重新生成摘要…'));
  if (view.error) {
    const error = node('p', 'vine__detail__ai-error', view.error);
    error.setAttribute('role', 'alert');
    section.append(error);
  }
  if (view.cooldownHint) section.append(originHint(view.cooldownHint));
  if (view.notice) {
    const notice = node('p', 'vine__detail__ai-notice', view.notice);
    notice.setAttribute('role', 'status');
    section.append(notice);
  }
  if (view.summary) section.append(appendSummaryText(node('p', 'vine__detail__ai-summary'), view.summary));
  if (view.keyPoints.length) {
    const highlights = node('div', 'vine__detail__ai-highlights');
    highlights.append(node('h3', 'vine__detail__ai-points-label', '关键要点'));
    const list = node('ul', 'vine__detail__ai-points');
    view.keyPoints.forEach((point) => list.append(appendSummaryText(node('li'), point)));
    highlights.append(list);
    section.append(highlights);
  }
  if (view.truncationHint) section.append(originHint(view.truncationHint));
  const actions = node('div', 'vine__detail__ai-actions');
  const buttons = aiSummaryButtonState({ loading: view.loading, refreshing: view.refreshing });
  const retry = node('button', 'vine__detail__ai-button', buttons.retryLabel);
  retry.type = 'button';
  retry.disabled = buttons.retryDisabled;
  retry.addEventListener('click', () => refreshSummary(task));
  actions.append(retry);
  section.append(actions);
  return section;
};

function renderDetail(task) {
  const sameTask = detail.dataset.taskId === String(task.id);
  const previousOrigin = detail.querySelector('.vine__detail__origin-body');
  const viewState = detailRenderState({
    sameTask,
    scrollTop: detail.scrollTop,
    originHidden: previousOrigin ? previousOrigin.hidden : true,
    originLoaded: previousOrigin?.dataset.loaded === '1',
  });
  const previousOriginClone = viewState.preserveOrigin ? previousOrigin.cloneNode(true) : null;
  detail.dataset.taskId = String(task.id);
  detail.textContent = '';
  detail.hidden = false;
  const head = node('div', 'vine__detail__head');
  head.append(node('span', 'vine__detail__eyebrow', '待办详情'));
  const close = node('button', 'vine__detail__close');
  close.type = 'button';
  close.title = '关闭详情';
  close.setAttribute('aria-label', '关闭详情');
  close.append(svgIcon('close'));
  close.addEventListener('click', closeDetail);
  head.append(close);
  detail.append(head);

  // 标题：紧迫度前缀 + AI 短标题，shortTitle 尚未生成时回退原标题。
  const urgency = urgencyOf(task);
  const titleText = shortTitleOf(task)
    || String(task.title || '').replace(/\s+/g, ' ').trim()
    || '未命名待办';
  const title = node('h2', 'vine__detail__title');
  const prefix = node('span', 'vine__urgency', `${urgency.label}｜`);
  prefix.dataset.urgency = urgency.id;
  title.append(prefix);
  titleText.split(/(@[^\s，。；、,.;:：）)]+)/).forEach((part) => {
    if (!part) return;
    title.append(part.startsWith('@') ? node('span', 'vine__detail__mention', part) : document.createTextNode(part));
  });
  detail.append(title);

  // 标题下方第一段就是 AI 摘要；详情复用卡片队列的缓存与在途请求。
  const aiVisible = aiAvailable();
  if (aiVisible) {
    summaryQueue.enqueue(task.id);
    const summarySection = renderAISummary(task, summaryEntry(task));
    if (summarySection) detail.append(summarySection);
  }

  const flags = node('div', 'vine__detail__flags');
  if (task.important) flags.append(node('span', 'vine__detail__flag vine__detail__flag--important', '重要'));
  if (task.pinned) flags.append(node('span', 'vine__detail__flag vine__detail__flag--pinned', '置顶'));
  if (flags.childNodes.length) detail.append(flags);

  const info = node('div', 'vine__detail__info');
  const rawSource = task.manual ? '我的 · 自己加的' : (task.source || sourceMeta(task).label);
  const [platform, ...rest] = String(rawSource).split(' · ');
  const source = node('div', 'vine__detail__source');
  source.append(node('span', 'vine__detail__platform', platform));
  if (rest.length) source.append(node('span', 'vine__detail__source-text', rest.join(' · ')));
  info.append(source);

  const facts = node('div', 'vine__detail__facts');
  const addFact = (label, value, iconName, kind = '') => {
    const item = node('span', `vine__detail__fact${kind ? ` vine__detail__fact--${kind}` : ''}`);
    item.append(svgIcon(iconName), node('b', '', label), node('span', '', value));
    facts.append(item);
  };
  if (task.deadline) addFact('截止', dueText(task), 'clock', 'deadline');
  if (Number(task.media) > 0) addFact('图片', `${task.media} 张`, 'image');
  if (facts.childNodes.length) info.append(facts);
  detail.append(info);

  // 原文区域：完整原标题 + Details + Action + 可读 Original Source，AI 不可用时照常可看。
  const canReadSources = supportsTaskSources(board.board);
  const taskBlocks = originTextBlocks(task);
  const originSection = node('section', 'vine__detail__origin');
  const originHead = node('div', 'vine__detail__origin-head');
  originHead.append(node('span', 'vine__detail__origin-title', '原文'));
  const originToggle = node('button', 'vine__detail__origin-toggle', '展开原文');
  originToggle.type = 'button';
  originToggle.setAttribute('aria-expanded', 'false');
  originHead.append(originToggle);
  originSection.append(originHead);
  const originBody = node('div', 'vine__detail__origin-body');
  originBody.hidden = true;
  originSection.append(originBody);
  const markOriginLoaded = () => {
    originBody.dataset.loaded = '1';
    scheduleRegions();
  };
  const loadOriginBody = () => {
    if (originBody.dataset.loaded) return;
    originBody.textContent = '';
    taskBlocks.forEach((block) => {
      originBody.append(node(
        'p',
        `vine__detail__origin-text${block.kind === 'title' ? ' vine__detail__origin-text--title' : ''}`,
        block.text,
      ));
    });
    const sourceBody = node('div', 'vine__detail__origin-sources');
    originBody.append(sourceBody);
    if (canReadSources) {
      // Task 字段就在本区域顶部展示，来源文本继续与它们去重。
      void loadSources(task, sourceBody, { taskFieldsVisible: true, onLoaded: markOriginLoaded });
    } else if (task.manual) {
      markOriginLoaded();
    } else {
      void loadOrigin(task, sourceBody, { onLoaded: markOriginLoaded });
    }
  };
  const setOriginOpen = (open) => {
    originBody.hidden = !open;
    originToggle.textContent = open ? '收起原文' : '展开原文';
    originToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open) loadOriginBody();
    scheduleRegions();
  };
  originToggle.addEventListener('click', () => {
    if (performance.now() - detailOpenedAt < 300) return;
    setOriginOpen(originBody.hidden);
  });
  if (viewState.originOpen) {
    originBody.hidden = false;
    originToggle.textContent = '收起原文';
    originToggle.setAttribute('aria-expanded', 'true');
    if (previousOriginClone) {
      originBody.replaceChildren(...Array.from(previousOriginClone.childNodes, (child) => child.cloneNode(true)));
      originBody.dataset.loaded = '1';
    } else {
      loadOriginBody();
    }
  }
  detail.append(originSection);
  detail.scrollTop = viewState.scrollTop;

  if (!canWrite()) {
    detail.append(node('p', 'vine__detail__readonly', '当前是只读快照，操作不可用。'));
    return;
  }

  const actions = node('div', 'vine__detail__actions');
  const add = (label, iconName, kind, handler) => {
    const button = node('button', `vine__detail__action${kind ? ` vine__detail__action--${kind}` : ''}`);
    button.type = 'button';
    button.title = label;
    button.setAttribute('aria-label', label);
    button.append(svgIcon(iconName), node('span', '', label));
    button.disabled = busy;
    button.addEventListener('click', handler);
    actions.append(button);
  };
  if (task.status === 'done') {
    add('重新打开', 'check', 'primary', () => { void performAction(task, 'reopen'); });
  } else {
    if (!task.manual) add('忽略', 'ban', '', () => { void performAction(task, 'dismiss'); });
    add('标记完成', 'check', 'primary', () => openConfirm(task, 'done'));
  }
  if (task.manual) {
    add('编辑', 'edit', '', () => startEdit(task));
    add('删除', 'trash', 'danger', () => openConfirm(task, 'delete'));
  }
  if (actions.childNodes.length) detail.append(actions);
}

function openDetail(id) {
  if (busy) return;
  const task = taskById(id);
  if (!task) return;
  closeMenu();
  editing = null;
  detailId = id;
  detailOpenedAt = performance.now();
  detail.dataset.taskId = '';
  render();
  void loadAIState();
  requestAnimationFrame(() => detail.querySelector('.vine__detail__close')?.focus());
}

function closeDetail() {
  if (detailId === null) return;
  detailId = null;
  delete detail.dataset.taskId;
  render();
}

/* ── 原位编辑 ───────────────────────────────────────── */

const dateKey = (value) => {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (part) => String(part).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
};
const deadlineIso = (date) => (date ? `${date}T23:59:00` : '');
const todayKey = () => dateKey(new Date());
const makeRequestId = () => {
  if (window.crypto && typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID();
  return `req-${Date.now()}-${Math.random().toString(16).slice(2)}`;
};

/* ── 藤上新建 ───────────────────────────────────────── */

function startComposer() {
  if (!canWrite() || busy || composer) return;
  if (!supportsTaskDetails(board.board)) {
    showToast(TASK_DETAILS_CAPABILITY_ERROR, '', null, 5200);
    return;
  }
  if (machine.mode !== 'open') setMode('open');
  closeMenu();
  detailId = null;
  editing = null;
  composer = {
    requestId: makeRequestId(),
    title: '',
    details: '',
    date: todayKey(),
    note: '',
    expanded: false,
  };
  render();
  requestAnimationFrame(() => composerElement?.querySelector('.vine__editor__title')?.focus());
}

function cancelComposer() {
  if (busy || !composer) return;
  composer = null;
  render();
}

async function submitComposer() {
  if (!composer || busy || !canWrite()) return;
  const title = String(composer.title || '').trim();
  const details = String(composer.details ?? '');
  const errors = draftErrors({ title, details });
  if (!title) {
    showToast('先写一句要做什么');
    composerElement?.querySelector('.vine__editor__title')?.focus();
    return;
  }
  if (errors.title) {
    showToast(errors.title);
    composerElement?.querySelector('.vine__editor__title')?.focus();
    return;
  }
  if (errors.details) {
    showToast(errors.details);
    composerElement?.querySelector('.vine__editor__details')?.focus();
    return;
  }
  const draft = {
    title,
    details,
    deadline: deadlineIso(composer.date),
    note: String(composer.note || '').trim(),
  };
  const requestId = composer.requestId;
  busy = true;
  render();
  try {
    const result = await createTask({ call, draft, requestId, board: board.board });
    composer = null;
    busy = false;
    if (result && result.board) board.applyBoard(result.board);
    else await board.load(false);
    scroll = 0;
    render();
    const created = result && result.taskId != null ? taskById(result.taskId) : null;
    showToast(
      `已添加「${title}」`,
      created ? '撤销' : '',
      // 新建后的撤销删除同样要先过确认弹层。
      created ? () => openConfirm(created, 'delete') : null,
    );
  } catch (error) {
    busy = false;
    render();
    showToast(`保存失败：${errorText(error)}`);
    composerElement?.querySelector('.vine__editor__title')?.focus();
  }
}

function startEdit(task) {
  if (!canWrite() || busy || !task.manual) return;
  if (!supportsTaskDetails(board.board)) {
    showToast(TASK_DETAILS_CAPABILITY_ERROR, '', null, 5200);
    return;
  }
  closeMenu();
  detailId = null;
  editing = {
    id: task.id,
    title: task.title || '',
    details: editDetailsSnapshot(task).details,
    date: dateKey(task.deadlineRaw),
    note: task.action || '',
  };
  render();
  requestAnimationFrame(() => cards.get(task.id)?.element.querySelector('.vine__editor__title')?.focus());
}

function cancelEdit() {
  if (busy || !editing) return;
  editing = null;
  render();
}

async function submitEdit() {
  const task = editing ? taskById(editing.id) : null;
  if (!task || !editing || busy || !canWrite()) return;
  const title = String(editing.title || '').trim();
  const details = String(editing.details ?? '');
  const errors = draftErrors({ title, details });
  if (!title) {
    showToast('先写一句要做什么');
    cards.get(task.id)?.element.querySelector('.vine__editor__title')?.focus();
    return;
  }
  if (errors.title) {
    showToast(errors.title);
    cards.get(task.id)?.element.querySelector('.vine__editor__title')?.focus();
    return;
  }
  if (errors.details) {
    showToast(errors.details);
    cards.get(task.id)?.element.querySelector('.vine__editor__details')?.focus();
    return;
  }
  const draft = {
    title,
    details,
    deadline: deadlineIso(editing.date),
    note: String(editing.note || '').trim(),
  };
  const previous = editDetailsSnapshot(task);
  busy = true;
  render();
  try {
    const result = await updateTask({ call, taskId: task.id, draft, board: board.board });
    editing = null;
    busy = false;
    if (result && result.board) board.applyBoard(result.board);
    else await board.load(false);
    render();
    showToast('已更新待办', '撤销', () => { void undoEdit(task.id, previous); });
  } catch (error) {
    busy = false;
    render();
    showToast(`保存失败：${errorText(error)}`);
  }
}

async function undoEdit(taskId, previous) {
  if (busy || !canWrite()) return;
  busy = true;
  render();
  try {
    const result = await undoTaskUpdate({ call, taskId, previous, board: board.board });
    busy = false;
    if (result && result.board) board.applyBoard(result.board);
    else await board.load(false);
    render();
    showToast('已恢复修改前的内容');
  } catch (error) {
    busy = false;
    render();
    showToast(`撤销失败：${errorText(error)}`);
  }
}

/* ── 侧车动作 ───────────────────────────────────────── */

const applyResult = async (result) => {
  if (result && result.board) board.applyBoard(result.board);
  else await board.load(false);
};

async function performAction(task, action, { confirmText: phrase = '' } = {}) {
  if (busy || !canWrite()) return;
  const current = taskById(task.id);
  if (!current) return;
  const entry = cards.get(current.id);
  const card = entry?.element;
  const rect = card?.getBoundingClientRect();
  const tone = card?.dataset.tone;
  let bubbleTimer = 0;
  if (action === 'done' && card) {
    card.classList.add('is-falling');
    if (rect) {
      bubbleTimer = setTimeout(() => spawnBubbles(rect, tone), 650);
    }
  } else if (action === 'dismiss' && card) {
    card.classList.add('is-dismissing');
  }
  busy = true;
  render();
  const animationDelay = action === 'done' ? 900 : action === 'dismiss' ? 300 : 0;
  try {
    const [{ batch, result }] = await Promise.all([
      runTaskAction({
        call,
        tasks: board.tasks,
        order: board.order,
        task: current,
        action,
        confirmText: phrase,
      }),
      wait(animationDelay),
    ]);
    await applyResult(result);
    busy = false;
    render();
    if (action === 'done') {
      const ids = batch.map((item) => item.id);
      showToast('已完成', '撤销', () => { void reopenBatch(ids); });
    } else if (action === 'reopen') {
      showToast('已放回待办');
    } else if (action === 'dismiss') {
      showToast('已忽略');
    }
  } catch (error) {
    clearTimeout(bubbleTimer);
    card?.classList.remove('is-falling', 'is-dismissing');
    busy = false;
    render();
    showToast(`操作失败：${errorText(error)}`);
    try { await board.load(false); } catch (_) { /* 保留旧列表 */ }
  }
}

async function reopenBatch(ids) {
  if (busy || !canWrite()) return;
  busy = true;
  render();
  try {
    const result = await reopenTasks({ call, ids });
    await applyResult(result);
    busy = false;
    render();
    showToast('已放回待办');
  } catch (error) {
    busy = false;
    render();
    showToast(`撤销失败：${errorText(error)}`);
    try { await board.load(false); } catch (_) { /* 保留旧列表 */ }
  }
}

async function togglePin(task) {
  if (busy || !canWrite()) return;
  const current = taskById(task.id);
  if (!current) return;
  busy = true;
  render();
  try {
    const result = await setPinned({ call, task: current, pinned: !current.pinned });
    await applyResult(result);
    busy = false;
    render();
    const latest = taskById(task.id);
    const label = latest?.pinned ? '已置顶' : '已取消置顶';
    showToast(label, '撤销', () => {
      const undo = taskById(task.id);
      if (undo) void togglePin(undo);
    });
  } catch (error) {
    busy = false;
    render();
    showToast(`置顶失败：${errorText(error)}`);
  }
}

async function toggleImportant(task) {
  if (busy || !canWrite()) return;
  const current = taskById(task.id);
  if (!current) return;
  busy = true;
  render();
  try {
    const result = await setImportant({ call, task: current, important: !current.important });
    await applyResult(result);
    busy = false;
    render();
    const latest = taskById(task.id);
    const label = latest?.important ? '已标记重要' : '已取消重要';
    showToast(label, '撤销', () => {
      const undo = taskById(task.id);
      if (undo) void toggleImportant(undo);
    });
  } catch (error) {
    busy = false;
    render();
    showToast(`重要标记失败：${errorText(error)}`);
  }
}

async function deleteTask(task, { confirmText: phrase = '' } = {}) {
  if (busy || !canWrite()) return;
  const current = taskById(task.id);
  if (!current) return;
  busy = true;
  render();
  try {
    const { result } = await runTaskAction({
      call,
      tasks: board.tasks,
      order: board.order,
      task: current,
      action: 'delete',
      confirmText: phrase,
    });
    await applyResult(result);
    busy = false;
    detailId = null;
    // 卡片已删除：摘要缓存与排队项立即丢弃，即使返回的看板还没刷新也不留尾巴。
    summaryQueue.forget(current.id);
    render();
    showToast('已删除');
  } catch (error) {
    busy = false;
    render();
    showToast(`删除失败：${errorText(error)}`);
  }
}

function spawnEntryBubbles(rect) {
  const x = rect.left + rect.width / 2;
  const y = rect.top + rect.height / 2;
  for (let index = 0; index < 2; index += 1) {
    const bubble = node('span', 'vine__bubble');
    const size = 5 + Math.random() * 6;
    bubble.style.cssText = `left:${x + (Math.random() - .5) * 18}px;top:${y + (Math.random() - .5) * 8}px;width:${size}px;height:${size}px;` +
      `--bubble-color:var(--cyan);--bubble-dx:${(Math.random() - .5) * 26}px;--bubble-dy:${-(50 + Math.random() * 50)}px;--bubble-duration:${1.2 + Math.random()}s;--bubble-delay:${index * 0.08}s`;
    effects.append(bubble);
    setTimeout(() => bubble.remove(), 2400);
  }
}

function spawnBubbles(rect, tone) {
  const color = tone === 'overdue' ? 'var(--coral)' : tone === 'urgent' ? 'var(--amber)' : 'var(--cyan)';
  const x = rect.left + rect.width / 2;
  const y = rect.top + rect.height / 2 + 40;
  for (let index = 0; index < 14; index += 1) {
    const bubble = node('span', 'vine__bubble');
    const size = 4 + Math.random() * 9;
    bubble.style.cssText = `left:${x + (Math.random() - .5) * rect.width}px;top:${y + (Math.random() - .5) * 20}px;width:${size}px;height:${size}px;` +
      `--bubble-color:${color};--bubble-dx:${(Math.random() - .5) * 40}px;--bubble-dy:${-(80 + Math.random() * 140)}px;--bubble-duration:${1.2 + Math.random()}s;--bubble-delay:${Math.random() * .25}s`;
    effects.append(bubble);
    setTimeout(() => bubble.remove(), 2600);
  }
}

/** 上甩收回时从藤尖上浮的气泡，配合卡片错峰上收。 */
function spawnFlingBubbles(rect) {
  const x = rect.left + rect.width / 2;
  const y = rect.top + rect.height / 2;
  for (let index = 0; index < 10; index += 1) {
    const bubble = node('span', 'vine__bubble');
    const size = 4 + Math.random() * 8;
    bubble.style.cssText = `left:${x + (Math.random() - .5) * 60}px;top:${y + (Math.random() - .5) * 40}px;width:${size}px;height:${size}px;` +
      `--bubble-color:var(--cyan);--bubble-dx:${(Math.random() - .5) * 30}px;--bubble-dy:${-(90 + Math.random() * 140)}px;--bubble-duration:${1.1 + Math.random() * .8}s;--bubble-delay:${Math.random() * .3}s`;
    effects.append(bubble);
    setTimeout(() => bubble.remove(), 2600);
  }
}

/* ── 拖动排序 ───────────────────────────────────────── */

const releasePointer = (card, pointerId) => {
  try {
    if (card.hasPointerCapture?.(pointerId)) card.releasePointerCapture(pointerId);
  } catch (_) { /* 指针已经释放 */}
};

function beginCardPointer(event, task, card) {
  if (event.button !== 0 || machine.mode !== 'open' || !canWrite() || busy || composer || editing || drag) return;
  if (event.target.closest?.(`button, input, textarea, select, summary, ${CARD_TEXT}`)) return;
  const tasks = todoTasks(board.tasks, board.order);
  const from = tasks.findIndex((item) => item.id === task.id);
  if (from < 0) return;
  drag = {
    pointerId: event.pointerId,
    taskId: task.id,
    card,
    startY: event.clientY,
    startTop: Number.parseFloat(card.style.top) || cardTop(from),
    from,
    active: false,
    blocked: false,
    previousOrder: board.order.slice(),
  };
  try { card.setPointerCapture(event.pointerId); } catch (_) { /* 浏览器仍会派发指针事件 */}
}

function moveCardPointer(event, card) {
  if (!drag || drag.card !== card || drag.pointerId !== event.pointerId || drag.blocked) return;
  const deltaY = event.clientY - drag.startY;
  if (!drag.active) {
    if (!shouldBeginDrag(deltaY)) return;
    const current = taskById(drag.taskId);
    if (!current) {
      cancelDrag();
      return;
    }
    if (current.pinned) {
      // 保留这次按压到 pointerup：用户可能持续按住很久，点击抑制必须从
      // 松手时重新计时，而不能从刚超过阈值时计时。
      drag.blocked = true;
      nudgePinned(card);
      return;
    }
    drag.active = true;
    detailId = null;
    closeMenu();
    render();
  }

  const tasks = todoTasks(board.tasks, board.order);
  const drop = dragDropIndex({
    count: tasks.length,
    top: drag.startTop + deltaY,
    pinnedCount: pinnedCount(tasks),
  });
  drag.card.style.top = `${drop.top}px`;
  const currentIndex = tasks.findIndex((task) => task.id === drag.taskId);
  if (currentIndex < 0) {
    cancelDrag();
    return;
  }
  if (drop.index !== currentIndex) {
    const groups = todoGroups(board.tasks, board.order);
    const groupIndex = groups.findIndex((group) => group.some((task) => task.id === drag.taskId));
    if (groupIndex >= 0) {
      const [moved] = groups.splice(groupIndex, 1);
      groups.splice(drop.index, 0, moved);
      board.setOrder(groups.flatMap((group) => group.map((task) => task.id)));
    }
  }
  render();
}

function endCardPointer(event, card) {
  if (!drag || drag.card !== card || drag.pointerId !== event.pointerId) return;
  const finished = drag;
  drag = null;
  releasePointer(card, event.pointerId);
  if (finished.blocked) {
    suppressClickUntil = performance.now() + 500;
    return;
  }
  if (!finished.active) return;
  suppressClickUntil = performance.now() + 500;
  card.classList.remove('is-dragging');
  render();
  const moved = finished.previousOrder.join(',') !== board.order.join(',');
  if (moved) void persistOrder(finished.previousOrder);
}

function cancelCardPointer(event, card) {
  if (!drag || drag.card !== card || drag.pointerId !== event.pointerId) return;
  cancelDrag();
}

function cancelDrag() {
  if (!drag) return;
  const cancelled = drag;
  drag = null;
  cancelled.card.classList.remove('is-dragging');
  if (cancelled.active) board.setOrder(cancelled.previousOrder);
  releasePointer(cancelled.card, cancelled.pointerId);
  render();
}

function nudgePinned(card) {
  card.classList.remove('is-nudge');
  void card.offsetWidth;
  card.classList.add('is-nudge');
  setTimeout(() => card.classList.remove('is-nudge'), 500);
  showToast('置顶的待办固定在第一位；右键取消置顶后才能拖动', 2600);
}

async function persistOrder(previousOrder) {
  const taskIds = board.order.slice();
  busy = true;
  render();
  try {
    const result = await reorderTasks({ call, taskIds });
    busy = false;
    if (result && result.board) board.applyBoard(result.board);
    else await board.load(false);
    render();
    showToast('顺序已调整');
  } catch (error) {
    busy = false;
    board.setOrder(previousOrder);
    render();
    showToast(`顺序没保存上：${errorText(error)}`);
  }
}

/* ── 主渲染 ─────────────────────────────────────────── */

function render() {
  const tasks = todoTasks(board.tasks, board.order);
  const mode = machine.mode;
  if (detailId !== null && !taskById(detailId)) {
    detailId = null;
  }
  if (pendingConfirm && !taskById(pendingConfirm.taskId)) closeConfirm();
  if (editing && !taskById(editing.id)) editing = null;
  if (composer && !canWrite()) composer = null;
  root.dataset.mode = mode;
  root.classList.toggle('is-open', mode === 'open');
  root.classList.toggle('is-hidden', mode === 'hidden');
  root.classList.toggle('is-peek', mode === 'peek');
  root.classList.toggle('is-dragging', !!drag?.active);

  const actionLabel = mode === 'open' ? '收回待办' : '展开待办';
  topButton.hidden = mode === 'hidden' || mode === 'peek';
  topButton.setAttribute('aria-label', `藤顶：${actionLabel}`);
  topButton.title = `藤顶：${actionLabel}`;
  const tipLabel = mode === 'open'
    ? (composer ? '正在新建待办' : canWrite() ? '点击新建待办' : '藤尖')
    : mode === 'peek' ? '点击种回藤蔓' : '点击展开待办';
  tip.setAttribute('aria-label', tipLabel);
  tip.setAttribute('aria-hidden', mode === 'hidden' ? 'true' : 'false');
  tip.tabIndex = mode === 'hidden' ? -1 : 0;
  tip.title = tipLabel;
  tipPlus.hidden = !(mode === 'open' && canWrite() && !composer);
  hang.inert = mode !== 'open';
  hang.setAttribute('aria-hidden', mode === 'open' ? 'false' : 'true');
  const showEmpty = !composer && isEmptyVisible({
    mode,
    taskCount: tasks.length,
    hasBoard: !!board.board,
    error: board.error,
  });
  empty.textContent = canWrite() ? '这片海很安静 · 点藤尖新建' : '这片海很安静 · 只读快照';
  empty.setAttribute('aria-hidden', showEmpty ? 'false' : 'true');

  const count = rowCount(tasks);
  const glow = mode === 'stub' ? alertTone(tasks) : mode === 'peek' ? peekGlow : '';
  if (glow) tip.dataset.glow = glow;
  else delete tip.dataset.glow;

  const length = openLength(count);
  // 保留选区里的节点，松开选区后再补上看板或 AI 短标题更新。
  cardRenderDeferred = mode === 'open' && (textPointer?.area === hang || selectionIn(hang));
  if (!cardRenderDeferred) syncCards(tasks);
  const tipBox = tipGeometryFor(mode, tasks);
  const contentBottom = mode === 'open'
    ? Math.max(
      tipBox.top + tipBox.height,
      ...tasks.map((task, index) => {
        const height = cards.get(task.id)?.element.offsetHeight || VINE.minimumCardHeight;
        return cardGeometry(index).top + height;
      }),
      composerElement ? cardGeometry(tasks.length).top + composerElement.offsetHeight : 0,
      drag?.active ? (Number.parseFloat(drag.card.style.top) || 0) + drag.card.offsetHeight + 28 : 0,
    )
    : mode === 'stub' ? VINE.stemStub : 0;
  // 先按实测内容高度夹紧滚动，再摆放藤尖和容器，滚动上限才和真实卡片高度一致。
  renderScroll(contentBottom);
  const drawnLength = Math.max(length, tipBox.top + 20);
  drawStem(drawnLength);
  drawLeaves(drawnLength);
  tip.style.left = `${tipBox.left}px`;
  tip.style.top = `${tipBox.top - (mode === 'open' ? scroll : 0)}px`;
  tip.style.width = `${tipBox.width}px`;
  tip.style.height = `${tipBox.height}px`;
  tipImage.style.height = `${tipBox.imageHeight}px`;
  growth.style.height = `${contentBottom + (mode === 'hidden' || mode === 'peek' ? 0 : 8)}px`;
  const dragging = !!drag?.active;
  slot.classList.toggle('is-on', dragging);
  if (dragging) {
    const original = cardGeometry(drag.from);
    slot.style.left = `${original.left}px`;
    slot.style.top = `${original.top}px`;
    slot.style.width = `${original.width}px`;
  }
  empty.classList.toggle('is-on', showEmpty);
  readonly.hidden = mode !== 'open' || !board.board || board.board.writable !== false;
  renderStatus();
  const selected = detailId === null ? null : taskById(detailId);
  detailRenderDeferred = !!selected && !detail.hidden
    && detail.dataset.taskId === String(selected.id) && (textPointer?.area === detail || selectionIn(detail));
  if (!selected) detail.hidden = true;
  else if (!detailRenderDeferred) renderDetail(selected);
  syncConfirmState();
  scheduleRegions();
}

function handleBoardChange() {
  if (!board.board) {
    render();
    return;
  }
  const tasks = todoTasks(board.tasks, board.order);
  const overdueIds = new Set(tasks.filter((task) => task.overdue).map((task) => task.id));
  if (!overdueBaselineReady) {
    overdueBaselineReady = true;
  } else if (peekOnOverdue && machine.mode === 'hidden') {
    const hasNewOverdue = [...overdueIds].some((id) => !previousOverdueIds.has(id));
    if (hasNewOverdue) startPeek('coral', VINE.overduePeekMs);
  }
  previousOverdueIds = overdueIds;
  render();
}

const board = createBoardStore({ call, onChange: handleBoardChange });

function refreshBoard() {
  if (typeof invoke !== 'function' || !token) return;
  const interacting = !!editing || !!composer || !!drag || detailId !== null || menuOpen;
  if (!shouldRefreshBoard({
    mode: machine.mode,
    visibilityState: document.visibilityState,
    busy,
    interacting,
  })) return;
  void board.refreshIfIdle({ visible: true, blocked: false });
}

/* ── 事件 ───────────────────────────────────────────── */

window.addEventListener('pluginhover', handlePluginHover);
window.addEventListener('storage', (event) => {
  if (event.key !== AI_SETTINGS_SYNC_KEY) return;
  // AI 设置变化后丢弃摘要缓存，让可见卡片按新开关重新请求一次。
  summaryQueue.clear();
  void loadAIState().then(() => { reobserveCards(); });
});
window.addEventListener('pluginactivate', (event) => {
  if (event.detail?.source === 'menu') plantVine();
  else void loadVineSettings();
});

/* ── 上甩收回 ───────────────────────────────────────── */

const flingTargets = [tip, crown, stem, topButton];

const reducedMotion = () => (
  typeof window.matchMedia === 'function'
  && window.matchMedia('(prefers-reduced-motion: reduce)').matches === true
);

function clearFlingVisual() {
  root.classList.remove('is-fling-dragging', 'is-flinging');
  root.style.removeProperty('--fling-lift');
  tip.classList.remove('is-tugging');
}

function applyFlingVisual(deltaY) {
  const lift = flingLift(deltaY);
  root.style.setProperty('--fling-lift', `${lift}px`);
  root.classList.toggle('is-fling-dragging', lift > 0);
  tip.classList.add('is-tugging');
}

const releaseFlingPointer = (element, pointerId) => {
  try {
    if (element?.hasPointerCapture?.(pointerId)) element.releasePointerCapture(pointerId);
  } catch (_) { /* 指针已经释放 */}
};

function cancelFling() {
  if (!fling) return;
  const state = fling;
  fling = null;
  releaseFlingPointer(state.target, state.pointerId);
  clearFlingVisual();
}

function commitFling(outcome) {
  const rect = tip.getBoundingClientRect();
  const calm = reducedMotion();
  root.classList.remove('is-fling-dragging');
  root.classList.add('is-flinging');
  root.style.setProperty('--fling-lift', '0px');
  tip.classList.remove('is-tugging');
  if (outcome === 'collapse') setMode('close');
  else hideVine({ effects: false });
  if (!calm) {
    // 模式切换会重建卡片，所以错峰延迟要在切换之后再挂；气泡同时上浮。
    let index = 0;
    cards.forEach(({ element }) => {
      element.style.setProperty('--fling-delay', `${index * 55}ms`);
      index += 1;
    });
    if (rect.width > 0 && rect.height > 0) spawnFlingBubbles(rect);
  }
  window.setTimeout(() => {
    root.classList.remove('is-flinging');
    cards.forEach(({ element }) => element.style.removeProperty('--fling-delay'));
    scheduleRegions();
  }, calm ? 60 : 900);
}

function beginFling(event) {
  if (event.button !== 0) return;
  if (machine.mode !== 'stub' && machine.mode !== 'open') return;
  if (event.target.closest?.('input, textarea, select')) return;
  cancelFling();
  fling = {
    pointerId: event.pointerId,
    target: event.currentTarget,
    startY: event.clientY,
    lastY: event.clientY,
    lastTime: performance.now(),
    deltaY: 0,
    velocityY: 0,
    moved: false,
    captured: false,
    samples: 0,
    upwardSamples: 0,
  };
  // 普通点击不能立刻捕获指针：透明窗口在失焦/截图时可能收不到 pointerup，
  // 残留捕获会把之后的鼠标移动误判成上甩。超过拖动阈值后才捕获。
}

function moveFling(event) {
  if (!fling || fling.pointerId !== event.pointerId) return;
  // pointerup 丢失后，后续移动的 buttons 会回到 0；那不是拖动，必须取消。
  if (!flingPointerActive(event.buttons)) {
    cancelFling();
    return;
  }
  const now = performance.now();
  const deltaY = event.clientY - fling.startY;
  const stepY = event.clientY - fling.lastY;
  // 单次坐标跳变不是用户拖动：透明窗口失焦、截图工具和自动化点击都可能产生。
  if (Math.abs(stepY) > VINE.flingMaxStep) {
    cancelFling();
    return;
  }
  if (!fling.moved && Math.abs(deltaY) <= VINE.dragThreshold) return;
  if (!fling.moved) {
    fling.moved = true;
    try {
      fling.target.setPointerCapture?.(event.pointerId);
      fling.captured = true;
    } catch (_) { /* 浏览器仍会派发指针事件 */}
  }
  const elapsed = Math.max(1, now - fling.lastTime);
  fling.velocityY = stepY / elapsed;
  fling.lastY = event.clientY;
  fling.lastTime = now;
  fling.deltaY = deltaY;
  fling.samples += 1;
  if (stepY < 0) fling.upwardSamples += 1;
  applyFlingVisual(deltaY);
}

function finishFling(event, cancelled = false) {
  if (!fling || fling.pointerId !== event.pointerId) return;
  const state = fling;
  fling = null;
  if (state.captured) releaseFlingPointer(state.target, event.pointerId);
  // 松手后抑制 click，避免上甩误触发新建或展开。普通点击不抑制。
  if (state.moved || cancelled) suppressFlingClickUntil = performance.now() + 450;
  const deliberate = flingGestureReady({
    samples: state.samples,
    upwardSamples: state.upwardSamples,
  });
  const outcome = cancelled || !state.moved || !deliberate
    ? 'none'
    : flingOutcome({ mode: machine.mode, deltaY: state.deltaY, velocityY: state.velocityY });
  if (outcome === 'none') {
    clearFlingVisual();
    return;
  }
  commitFling(outcome);
}

flingTargets.forEach((target) => {
  target.addEventListener('pointerdown', beginFling);
  target.addEventListener('pointermove', moveFling);
  target.addEventListener('pointerup', (event) => finishFling(event));
  target.addEventListener('pointercancel', (event) => finishFling(event, true));
  target.addEventListener('pointerleave', () => { if (fling && !fling.moved) cancelFling(); });
  target.addEventListener('lostpointercapture', (event) => {
    if (fling?.captured) finishFling(event, true);
  });
});

tip.addEventListener('pointerenter', () => {
  if (machine.mode !== 'peek') return;
  tipInside = true;
  clearTimeout(peekLeaveTimer);
  clearTimeout(overduePeekTimer);
  peekLeaveTimer = 0;
  overduePeekTimer = 0;
});
tip.addEventListener('pointerleave', () => {
  if (machine.mode !== 'peek') return;
  tipInside = false;
  schedulePeekLeave();
});
tip.addEventListener('click', activateTip);
root.addEventListener('contextmenu', (event) => {
  const target = event.target instanceof Element ? event.target : event.target?.parentElement;
  if (!target?.closest('#vine-crown, #vine-top, #vine-stem, #vine-tip')) return;
  event.preventDefault();
  event.stopPropagation();
  openVineMenu(event.clientX, event.clientY);
});
topButton.addEventListener('click', toggleFromRoot);
crown.addEventListener('click', toggleFromRoot);
stem.addEventListener('click', toggleFromRoot);
growth.addEventListener('transitionend', scheduleRegions);

window.addEventListener('wheel', (event) => {
  if (detail.contains(event.target) || menu.contains(event.target) || confirmDialog.contains(event.target) || drag) return;
  if (machine.mode !== 'open') return;
  event.preventDefault();
  const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? window.innerHeight : 1;
  scroll += event.deltaY * unit * VINE.wheelScale;
  renderScroll();
  scheduleRegions();
}, { passive: false });

detail.addEventListener('wheel', (event) => event.stopPropagation(), { passive: true });
menu.addEventListener('wheel', (event) => event.stopPropagation(), { passive: true });
confirmDialog.addEventListener('wheel', (event) => event.stopPropagation(), { passive: true });
const resumeTextRender = () => {
  if ((cardRenderDeferred && textPointer?.area !== hang && !selectionIn(hang))
    || (detailRenderDeferred && textPointer?.area !== detail && !selectionIn(detail))) {
    scheduleRender();
  }
};
const endTextPointer = (event) => {
  if (event && textPointer?.id !== event.pointerId) return;
  textPointer = null;
  resumeTextRender();
};

window.addEventListener('resize', render);
window.addEventListener('blur', () => {
  endTextPointer();
  // 失焦只收掉进行中的指针手势；藤蔓模式、详情、菜单和草稿全部保留。
  const policy = blurActions({ dragging: !!drag, tugging: !!fling });
  if (policy.cancelDrag) cancelDrag();
  if (policy.cancelTug) cancelFling();
});
window.addEventListener('focus', refreshBoard);
document.addEventListener('visibilitychange', refreshBoard);
document.addEventListener('selectionchange', resumeTextRender);
document.addEventListener('pointerdown', (event) => {
  if (event.button === 0) {
    const target = event.target;
    if (target.closest(CARD_TEXT)) textPointer = { area: hang, id: event.pointerId };
    else if (detail.contains(target) && !target.closest('button')) textPointer = { area: detail, id: event.pointerId };
  }
  if (menuOpen && !menu.contains(event.target)) closeMenu();
}, true);
window.addEventListener('pointerup', endTextPointer, true);
window.addEventListener('pointercancel', endTextPointer, true);
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  if (drag) { cancelDrag(); return; }
  if (pendingConfirm) { closeConfirm(); return; }
  if (menuOpen) { closeMenu(); return; }
  if (composer) { cancelComposer(); return; }
  if (editing) { cancelEdit(); return; }
  if (detailId !== null) closeDetail();
});
document.addEventListener('contextmenu', (event) => {
  if (event.target.closest('input, textarea, select')) return;
  if (detail.contains(event.target) && selectionIn(detail)) return;
  if (event.defaultPrevented) return;
  event.preventDefault();
});

drawCrown();
render();

const params = new URLSearchParams(window.location.search);
const previewScene = !invoke && params.has('scene') ? PREVIEW_SCENES[params.get('scene')] : null;
if (previewScene) {
  board.applyBoard({
    ok: true,
    writable: params.get('writable') === '1',
    capabilities: { taskDetails: true, taskSources: true, aiSummary: true },
    tasks: previewScene.map((task) => ({ ...task })),
  });
  if (params.get('open') === '1') {
    void growth.offsetWidth;
    setMode('open');
  }
} else {
  void Promise.all([board.load(false), loadVineSettings(), loadAIState()]);
  if (params.get('open') === '1') {
    void growth.offsetWidth;
    setMode('open');
  }
}

if (typeof invoke === 'function' && token) {
  const boardRefreshTimer = window.setInterval(refreshBoard, VINE.boardRefreshMs);
  window.addEventListener('pagehide', () => window.clearInterval(boardRefreshTimer), { once: true });
}
