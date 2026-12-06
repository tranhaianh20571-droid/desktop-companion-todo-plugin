import {
  createRpc,
  createBoardStore,
  activeTasks as listActiveTasks,
  orderedActive as orderActiveTasks,
  todoGroups as groupTodos,
  todoTasks as listTodoTasks,
  sourceMeta,
  dueText,
  toneOf,
  TONE_LABEL,
  errorText,
} from './todo-shared.js';
import {
  runTaskAction,
  editSnapshot,
  updatePayload,
  undoUpdatePayload,
  setPinned,
  reopenTasks as reopenTaskBatch,
} from './task-actions.js';
import {
  needsConfirm,
  batchConfirmPlan,
  confirmedRequests,
  runConfirmedAction,
  actionFailure,
  actionErrorText,
} from './confirm-flow.js';
import { createConfirmDialog } from './confirm-dialog.js';

(() => {
  const invoke = (window.__TAURI_INTERNALS__ && window.__TAURI_INTERNALS__.invoke)
    || (window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke);
  const token = window.__PLUGIN_TOKEN__;
  const { call } = createRpc({ invoke, token });
  const $ = (id) => document.getElementById(id);
  const icon = (name, className = 'icon') => `<svg class="${className}" aria-hidden="true"><use href="#i-${name}"></use></svg>`;
  const node = (tag, className = '', text = '') => {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== '') element.textContent = text;
    return element;
  };
  const SVG_NS = 'http://www.w3.org/2000/svg';

  const state = {
    view: 'list',
    selectedId: null,
    composer: null,
    composerDate: '',
    busy: false,
    ringIndex: 0,
    ringTasks: [],
    ringPointer: null,
    suppressClick: false,
    toastTimer: 0,
    toastAction: null,
    menuOpen: false,
  };

  const panel = $('todo-panel');
  const shell = $('popup-shell');
  const listView = $('list-view');
  const detailView = $('detail-view');
  const jellySea = $('jelly-sea');
  const jellyRing = $('jelly-ring');
  const jellyCount = $('jelly-count');
  const cardScroll = $('card-scroll');
  const composer = $('composer');
  const ctxMenu = $('ctx-menu');
  const toast = $('toast');
  const toastText = $('toast-text');
  const toastAction = $('toast-action');

  /* 完成与删除必须先过分级确认弹层：普通任务勾选，重要任务输入精确短语。 */
  let pendingConfirm = null;
  const confirmDialog = createConfirmDialog({
    dialog: $('todo-confirm'),
    scrim: $('todo-confirm-scrim'),
    prefix: 'todo-confirm',
    icon: (name) => icon(name),
    isBusy: () => state.busy,
    onSubmit: ({ input }) => { void runConfirmed(input); },
    onCancel: () => { pendingConfirm = null; },
  });

  const board = createBoardStore({
    call,
    onChange: () => {
      const list = listTodoTasks(board.tasks, board.order);
      const front = state.ringTasks[state.ringIndex];
      const keep = front ? list.findIndex((task) => task.id === front.id) : -1;
      state.ringIndex = keep >= 0 ? keep : Math.min(state.ringIndex, Math.max(0, list.length - 1));
      render();
    },
    onFirstBoard: () => { cardScroll.scrollTop = 0; },
  });

  const taskById = (id) => board.tasks.find((task) => task.id === id) || null;
  const activeTasks = () => listActiveTasks(board.tasks);
  const orderedActive = () => orderActiveTasks(board.tasks, board.order);
  const todoGroups = () => groupTodos(board.tasks, board.order);
  const todoTasks = () => listTodoTasks(board.tasks, board.order);
  const makeRequestId = () => {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID();
    return `req-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  };
  const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

  /* ── toast / menu ───────────────────────────────────── */

  const hideToast = () => {
    clearTimeout(state.toastTimer);
    toast.classList.remove('is-visible');
    state.toastAction = null;
    toastAction.hidden = true;
    toastAction.onclick = null;
  };
  const showToast = (message, actionLabel = '', action = null) => {
    clearTimeout(state.toastTimer);
    toastText.textContent = message;
    state.toastAction = action;
    toastAction.textContent = actionLabel;
    toastAction.hidden = !action;
    toastAction.onclick = action ? () => {
      const run = state.toastAction;
      hideToast();
      if (run) run();
    } : null;
    toast.classList.add('is-visible');
    state.toastTimer = setTimeout(hideToast, action ? 5200 : 2600);
  };

  const closeMenu = () => {
    ctxMenu.classList.remove('is-open');
    ctxMenu.setAttribute('aria-hidden', 'true');
    state.menuOpen = false;
    setTimeout(() => { if (!state.menuOpen) ctxMenu.hidden = true; }, 150);
  };

  const openMenu = (items, x, y, header = null) => {
    ctxMenu.textContent = '';
    if (header) {
      const head = node('div', 'ctx-menu__label');
      head.append(node('b', '', header.title || ''), node('span', '', header.subtitle || ''));
      const close = node('button', 'ctx-menu__close');
      close.type = 'button';
      close.title = '关闭';
      close.setAttribute('aria-label', '关闭菜单');
      close.innerHTML = icon('close');
      close.addEventListener('click', (event) => {
        event.stopPropagation();
        closeMenu();
      });
      head.append(close);
      ctxMenu.append(head);
    }
    items.forEach((item) => {
      if (item.separator) {
        ctxMenu.append(node('div', 'ctx-menu__sep'));
        return;
      }
      const button = node('button', `ctx-menu__item${item.primary ? ' is-primary' : ''}${item.danger ? ' is-danger' : ''}`);
      button.type = 'button';
      button.setAttribute('role', 'menuitem');
      if (item.icon) button.innerHTML = icon(item.icon);
      button.append(node('span', '', item.label));
      button.addEventListener('click', () => {
        closeMenu();
        item.action();
      });
      ctxMenu.append(button);
    });
    ctxMenu.hidden = false;
    ctxMenu.classList.add('is-open');
    ctxMenu.setAttribute('aria-hidden', 'false');
    state.menuOpen = true;
    const rect = ctxMenu.getBoundingClientRect();
    const left = Math.min(Math.max(6, x), window.innerWidth - rect.width - 6);
    const top = Math.min(Math.max(6, y), window.innerHeight - rect.height - 6);
    ctxMenu.style.left = `${left}px`;
    ctxMenu.style.top = `${top}px`;
    const first = ctxMenu.querySelector('.ctx-menu__item');
    if (first) setTimeout(() => first.focus(), 20);
  };

  const openPanelMenu = (x, y) => {
    const writable = !!(board.board && board.board.writable);
    const items = [];
    if (writable) items.push({ label: '新建待办', icon: 'plus', primary: true, action: () => openComposer('create') });
    items.push({ label: '刷新待办', icon: 'refresh', action: () => { void board.load(true); } });
    items.push({ separator: true });
    items.push({ label: '管理待办（在设置中）', icon: 'sliders', action: () => showToast('管理入口在设置 → 待办管理') });
    openMenu(items, x, y, { title: '待办面板', subtitle: '右键空白处 · 新建' });
  };

  const openJellyMenu = (task, x, y) => {
    const items = [{ label: '打开详情', icon: 'chevron-right', action: () => openDetail(task.id) }];
    if (board.board && board.board.writable) {
      items.push({ label: '标记完成', icon: 'check', primary: true, action: () => { void doAction(task, 'done'); } });
      items.push({ label: task.pinned ? '取消置顶' : '置顶', icon: 'pin', action: () => { void togglePin(task); } });
      const list = todoTasks();
      const index = list.findIndex((item) => item.id === task.id);
      if (list.length > 1) {
        items.push({ separator: true });
        if (index > 0) items.push({ label: '往前排', icon: 'chevron-left', action: () => { void moveTask(task, -1); } });
        if (index < list.length - 1) items.push({ label: '往后排', icon: 'chevron-right', action: () => { void moveTask(task, 1); } });
      }
      items.push({ separator: true });
      if (task.manual) {
        items.push({ label: '编辑', icon: 'edit', action: () => openComposer('edit', task.id) });
        items.push({ label: '删除', icon: 'trash', danger: true, action: () => { void doAction(task, 'delete'); } });
      } else {
        items.push({ label: '忽略', icon: 'close', action: () => { void doAction(task, 'dismiss'); } });
      }
    }
    const subtitle = [task.important ? '重要' : '', sourceMeta(task).label, dueText(task)].filter(Boolean).join(' · ');
    openMenu(items, x, y, { title: task.title, subtitle });
  };

  /* ── data / render ──────────────────────────────────── */

  /* 弹层常驻时看板会落后：重新可见或获得焦点时静默同步一次。 */
  const refreshIfIdle = () => board.refreshIfIdle({
    visible: document.visibilityState === 'visible',
    blocked: state.busy || state.composer || state.menuOpen || state.ringPointer || state.view === 'detail' || pendingConfirm,
  });

  const syncHeader = () => {
    const sub = $('panel-sub');
    if (!board.board) {
      sub.textContent = '';
      return;
    }
    const list = todoTasks();
    const overdue = list.filter((task) => task.overdue).length;
    sub.textContent = list.length ? `${list.length} 条待办${overdue ? ` · ${overdue} 逾期` : ''}` : '没有待办';
  };

  const setReadOnly = () => {
    const writable = !!(board.board && board.board.writable) && !state.busy;
    $('panel-add').disabled = !writable;
    $('readonly-banner').hidden = !board.board || board.board.writable;
    $('empty-add').hidden = !writable;
  };

  const render = () => {
    syncHeader();
    setReadOnly();
    confirmDialog.sync();
    if (!board.board) {
      listView.hidden = false;
      detailView.hidden = true;
      clearRing();
      $('loading').hidden = !board.loading;
      $('error').hidden = !board.error;
      $('error-text').textContent = board.error || '';
      $('empty').hidden = true;
      composer.hidden = true;
      return;
    }
    const selected = state.view === 'detail' && state.selectedId !== null ? taskById(state.selectedId) : null;
    if (selected) {
      listView.hidden = true;
      detailView.hidden = false;
      renderDetail(selected);
    } else {
      state.view = 'list';
      state.selectedId = null;
      listView.hidden = false;
      detailView.hidden = true;
      renderList();
    }
  };

  const renderList = () => {
    const tasks = todoTasks();
    state.ringTasks = tasks;
    $('loading').hidden = !board.loading || board.tasks.length > 0;
    $('error').hidden = !board.error;
    $('error-text').textContent = board.error || '';
    const canAdd = !!(board.board && board.board.writable) && !state.busy;
    if ((board.loading || board.error) && !board.tasks.length) {
      clearRing();
      $('empty').hidden = true;
      $('empty-add').hidden = true;
      syncComposer();
      return;
    }
    if (!tasks.length) {
      clearRing();
      $('empty').hidden = !!state.composer;
      $('empty-add').hidden = !canAdd;
      if (board.board && !board.board.writable) {
        $('empty-title').textContent = '当前是只读快照';
        $('empty-copy').textContent = '迁移完成后才能新建和排序待办。';
      } else {
        $('empty-title').textContent = '这片海很安静';
        $('empty-copy').textContent = '右键空白处，新建一条自己的待办。';
      }
    } else {
      $('empty').hidden = true;
      renderRing();
    }
    syncComposer();
  };

  /* ── 水母轮 ─────────────────────────────────────────── */

  // 环上的落点：正前一只最清楚，左右两只侧身半隐，后方一只只剩剪影。
  const POSES = {
    front: { x: 0, y: 54, z: 0, turn: 0, scale: 1, opacity: 1 },
    right: { x: 80, y: -10, z: -90, turn: 24, scale: .68, opacity: .82 },
    left: { x: -80, y: -10, z: -90, turn: -24, scale: .68, opacity: .82 },
    back: { x: 0, y: -94, z: -170, turn: 0, scale: .54, opacity: .5 },
    hidden: { x: 0, y: -104, z: -230, turn: 0, scale: .4, opacity: 0 },
  };
  const poseOf = (offset, count) => {
    const index = ((offset % count) + count) % count;
    if (index === 0) return 'front';
    if (count === 2) return 'back';
    if (index === 1) return 'right';
    if (index === count - 1) return 'left';
    if (index === 2 && count >= 4) return 'back';
    return 'hidden';
  };
  const mixPose = (from, to, amount) => {
    const pose = {};
    Object.keys(from).forEach((key) => { pose[key] = from[key] + (to[key] - from[key]) * amount; });
    return pose;
  };
  const placeJelly = (element, pose) => {
    element.style.transform = `translate(-50%, -50%) translate3d(${pose.x.toFixed(1)}px, ${pose.y.toFixed(1)}px, ${pose.z.toFixed(1)}px) rotateY(${pose.turn.toFixed(1)}deg) scale(${pose.scale.toFixed(3)})`;
    element.style.opacity = pose.opacity.toFixed(3);
    // 文字只在游到正前方附近时才变实，转动途中两只水母的字不会叠在一起。
    element.style.setProperty('--focus', Math.max(0, Math.min(1, 1 + pose.z / 50)).toFixed(2));
  };

    const toneOf = (task) => (task.overdue ? 'overdue' : task.urgent ? 'urgent' : task.pinned ? 'pinned' : 'calm');
  // 触手：[类型, 起点 x, 长度比例]。口腕粗而淡，细触手长而亮。
  const TENTACLES = [
    ['thin', 20, .72], ['thin', 38, .92], ['arm', 64, .9], ['arm', 78, 1],
    ['arm', 92, .84], ['thin', 118, .96], ['thin', 136, .76],
  ];
  const TENTACLE_PATH = {
    thin: 'M0 0 C 5 12 -5 24 0 36 S 5 58 0 70',
    arm: 'M0 0 C 7 10 -7 22 0 32 S 8 52 0 64',
  };

  const ringElements = new Map();
  const jellySignature = (task) => [
    task.title, task.deadline, task.overdue, task.urgent, task.pinned, task.important,
    !!(board.board && board.board.writable),
  ].join('|');

  const buildTentacles = () => {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('class', 'jelly__tentacles');
    svg.setAttribute('viewBox', '0 0 156 96');
    svg.setAttribute('aria-hidden', 'true');
    TENTACLES.forEach(([kind, x, length]) => {
      const path = document.createElementNS(SVG_NS, 'path');
      path.setAttribute('class', `jelly__tentacle jelly__tentacle--${kind}`);
      path.setAttribute('d', TENTACLE_PATH[kind]);
      path.setAttribute('transform', `translate(${x} 0) scale(1 ${length})`);
      svg.append(path);
    });
    return svg;
  };

  const buildJelly = (task, signature) => {
    const id = task.id;
    const meta = sourceMeta(task);
    const tone = toneOf(task);
    const due = dueText(task);
    const jelly = node('article', `jelly jelly--${tone}`);
    jelly.dataset.taskId = String(id);
    jelly.dataset.signature = signature;
    jelly.style.setProperty('--phase', `-${((Math.abs(Number(id)) * 1.37) % 5.6).toFixed(2)}s`);
    jelly.setAttribute('role', 'listitem');
    jelly.setAttribute('aria-label', [TONE_LABEL[tone], task.important ? '重要' : '', task.title, meta.label, due].filter(Boolean).join('，'));

    const body = node('div', 'jelly__body');
    body.append(buildTentacles());
    const bell = node('div', 'jelly__bell');
    const line = node('p', 'jelly__meta');
    if (TONE_LABEL[tone]) line.append(node('span', 'jelly__tone', TONE_LABEL[tone]));
    if (task.important) line.append(node('span', 'jelly__important', '重要'));
    const source = node('span', 'jelly__source', meta.label);
    source.dataset.source = meta.cls;
    source.title = meta.full;
    line.append(source);
    if (due) line.append(node('span', 'jelly__due', due));
    const nudge = node('span', 'jelly__nudge');
    nudge.setAttribute('aria-hidden', 'true');
    nudge.append(node('i'), node('i'));
    bell.append(line, node('h3', 'jelly__title', task.title), nudge);
    body.append(bell);

    if (board.board && board.board.writable) {
      const done = node('button', 'jelly__done');
      done.type = 'button';
      done.innerHTML = icon('check');
      done.title = '完成';
      done.setAttribute('aria-label', `完成：${task.title}`);
      done.addEventListener('pointerdown', (event) => event.stopPropagation());
      done.addEventListener('click', (event) => {
        event.stopPropagation();
        const current = taskById(id);
        if (current && !state.suppressClick) void doAction(current, 'done');
      });
      body.append(done);
    }
    jelly.append(body);

    jelly.addEventListener('click', () => {
      if (state.suppressClick || !jelly.classList.contains('is-front')) return;
      openDetail(id);
    });
    jelly.addEventListener('keydown', (event) => {
      if (event.target !== jelly) return;
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        openDetail(id);
      } else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault();
        rotateRing(event.key === 'ArrowRight' ? 1 : -1);
      }
    });
    jelly.addEventListener('pointerdown', (event) => startRingDrag(event, jelly));
    return jelly;
  };

  const clearRing = () => {
    ringElements.clear();
    jellyRing.textContent = '';
    jellySea.hidden = true;
  };

  const syncRing = () => {
    const count = state.ringTasks.length;
    if (!count) return;
    const pointer = state.ringPointer;
    const progress = pointer && pointer.dragging ? pointer.progress : 0;
    const step = progress < 0 ? 1 : -1;
    const amount = Math.min(1, Math.abs(progress));
    ringElements.forEach((jelly) => {
      const offset = Number(jelly.dataset.offset);
      const name = poseOf(offset, count);
      let pose = POSES[name];
      if (amount && count > 1) pose = mixPose(pose, POSES[poseOf(offset - step, count)], amount);
      else if (amount) pose = { ...pose, x: progress * 36, turn: progress * 12 };
      placeJelly(jelly, pose);
      const front = name === 'front';
      jelly.classList.toggle('is-front', front);
      jelly.dataset.pose = name;
      jelly.tabIndex = front ? 0 : -1;
      jelly.inert = !front;
      if (front) jelly.removeAttribute('aria-hidden');
      else jelly.setAttribute('aria-hidden', 'true');
      const done = jelly.querySelector('.jelly__done');
      if (done) done.disabled = state.busy;
    });
    jellyRing.classList.toggle('has-many', count > 1);
    jellyCount.hidden = count < 2;
    jellyCount.textContent = `${state.ringIndex + 1} / ${count}`;
  };

  const renderRing = () => {
    const tasks = state.ringTasks;
    const count = tasks.length;
    if (!count || state.composer) {
      clearRing();
      return;
    }
    const firstShow = jellySea.hidden;
    jellySea.hidden = false;
    state.ringIndex = ((state.ringIndex % count) + count) % count;
    // 只放环上可见的 4 只，加上两侧各一只候场的（透明），拖动时才有东西转进来。
    const wanted = new Map();
    [0, 1, -1, 2, -2, 3].forEach((offset) => {
      const index = ((state.ringIndex + offset) % count + count) % count;
      if (!wanted.has(tasks[index].id)) wanted.set(tasks[index].id, { task: tasks[index], offset: index - state.ringIndex });
    });
    ringElements.forEach((jelly, id) => {
      if (wanted.has(id)) return;
      jelly.remove();
      ringElements.delete(id);
    });
    wanted.forEach(({ task, offset }, id) => {
      let jelly = ringElements.get(id);
      const signature = jellySignature(task);
      if (!jelly || jelly.dataset.signature !== signature) {
        const next = buildJelly(task, signature);
        if (jelly) {
          next.style.transform = jelly.style.transform;
          next.style.opacity = jelly.style.opacity;
          jelly.replaceWith(next);
        } else {
          placeJelly(next, POSES.hidden);
          jellyRing.append(next);
        }
        jelly = next;
        ringElements.set(id, jelly);
      }
      jelly.dataset.offset = String(offset);
    });
    if (firstShow) jellyRing.classList.add('no-motion');
    void jellyRing.offsetWidth;
    syncRing();
    if (firstShow) requestAnimationFrame(() => jellyRing.classList.remove('no-motion'));
  };

  const rotateRing = (step) => {
    const count = state.ringTasks.length;
    if (count < 2 || state.ringPointer) return;
    const hadFocus = jellyRing.contains(document.activeElement);
    state.ringIndex = ((state.ringIndex + step) % count + count) % count;
    renderRing();
    if (hadFocus) {
      const front = jellyRing.querySelector('.jelly.is-front');
      if (front) front.focus({ preventScroll: true });
    }
  };

  const startRingDrag = (event, jelly) => {
    if (event.button !== 0 || state.composer || !jelly.classList.contains('is-front')) return;
    if (event.target.closest('button')) return;
    closeMenu();
    state.ringPointer = {
      pointerId: event.pointerId,
      jelly,
      startX: event.clientX,
      startY: event.clientY,
      lastX: event.clientX,
      lastAt: performance.now(),
      velocity: 0,
      progress: 0,
      dragging: false,
    };
    try { jelly.setPointerCapture(event.pointerId); } catch (_) { /* 兼容 */ }
  };

  const finishRingDrag = (pointer, settle) => {
    state.ringPointer = null;
    try { pointer.jelly.releasePointerCapture(pointer.pointerId); } catch (_) { /* 兼容 */ }
    if (!pointer.dragging) return;
    jellyRing.classList.remove('is-dragging');
    panel.classList.remove('is-ring-dragging');
    if (settle && state.ringTasks.length > 1) {
      const projected = pointer.progress + Math.max(-.4, Math.min(.4, pointer.velocity * .2));
      if (Math.abs(projected) > .3) state.ringIndex += projected < 0 ? 1 : -1;
    }
    renderRing();
    setTimeout(() => { state.suppressClick = false; }, 60);
  };

  const onRingPointerMove = (event) => {
    const pointer = state.ringPointer;
    if (!pointer || event.pointerId !== pointer.pointerId) return;
    const dx = event.clientX - pointer.startX;
    const dy = event.clientY - pointer.startY;
    if (!pointer.dragging) {
      if (Math.abs(dx) < 6 || Math.abs(dx) < Math.abs(dy)) return;
      pointer.dragging = true;
      state.suppressClick = true;
      jellyRing.classList.add('is-dragging');
      panel.classList.add('is-ring-dragging');
    }
    event.preventDefault();
    const limit = state.ringTasks.length > 1 ? 1 : .22;
    pointer.progress = Math.max(-limit, Math.min(limit, dx / 110));
    const now = performance.now();
    if (now > pointer.lastAt) pointer.velocity = (event.clientX - pointer.lastX) / (now - pointer.lastAt);
    pointer.lastX = event.clientX;
    pointer.lastAt = now;
    syncRing();
  };

  const onRingPointerUp = (event) => {
    const pointer = state.ringPointer;
    if (!pointer || event.pointerId !== pointer.pointerId) return;
    if (pointer.dragging) event.preventDefault();
    finishRingDrag(pointer, true);
  };

  const onRingPointerCancel = (event) => {
    const pointer = state.ringPointer;
    if (!pointer || event.pointerId !== pointer.pointerId) return;
    finishRingDrag(pointer, false);
  };

  /* ── detail ────────────────────────────────────────── */

  let detailOpenedAt = 0;

  const openDetail = (id) => {
    if (state.busy) return;
    state.composer = null;
    state.view = 'detail';
    state.selectedId = id;
    detailOpenedAt = performance.now();
    render();
    setTimeout(() => {
      const back = document.querySelector('.detail-back');
      if (back) back.focus();
    }, 30);
  };

  const closeDetail = () => {
    state.view = 'list';
    state.selectedId = null;
    render();
  };

  const originHint = (text) => node('p', 'detail-origin__hint', text);

  const loadOriginMedia = async (taskId, item, placeholder) => {
    try {
      const result = await call('tasks.media', { taskId: String(taskId), mediaId: item.id });
      if (!result || !result.dataUrl) throw new Error('图片不可用');
      const image = document.createElement('img');
      image.className = 'detail-origin__img';
      image.alt = '原文图片';
      image.loading = 'lazy';
      image.decoding = 'async';
      image.src = result.dataUrl;
      placeholder.replaceWith(image);
    } catch (_error) {
      placeholder.textContent = '图片不可用';
      placeholder.classList.add('is-muted');
    }
  };

  const renderOriginMedia = (task, item) => {
    const figure = node('figure', 'detail-origin__media');
    if (!item) {
      figure.append(originHint('图片'));
      return figure;
    }
    if (item.state !== 'ready') {
      figure.append(originHint(item.reason === 'over_limit' ? '图片超出可显示大小' : '图片未缓存'));
      return figure;
    }
    const hint = originHint('图片加载中…');
    figure.append(hint);
    void loadOriginMedia(task.id, item, hint);
    return figure;
  };

  const loadOrigin = async (task, body) => {
    body.textContent = '';
    body.append(originHint('正在读取原文…'));
    let result;
    try {
      result = await call('tasks.origin', { taskId: String(task.id) });
    } catch (error) {
      body.textContent = '';
      body.append(originHint(`原文读取失败：${errorText(error)}`));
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
          block.type === 'card' ? 'detail-origin__text detail-origin__card' : 'detail-origin__text',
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
  };

  const renderDetail = (task) => {
    detailView.textContent = '';
    detailView.scrollTop = 0;
    const back = node('button', 'detail-back');
    back.type = 'button';
    back.innerHTML = `${icon('arrow-left')}<span>返回待办</span>`;
    back.addEventListener('click', closeDetail);
    detailView.append(back);
    const title = node('h2', 'detail-title');
    String(task.title || '').split(/(@[^\s，。；、,.;:：）)]+)/).forEach((part) => {
      if (!part) return;
      title.append(part.startsWith('@') ? node('span', 'mention', part) : document.createTextNode(part));
    });
    detailView.append(title);

    const flags = node('div', 'detail-flags');
    if (task.status !== 'done' && task.overdue) flags.append(node('span', 'card-status card-status--overdue', '逾期'));
    else if (task.status !== 'done' && task.urgent) flags.append(node('span', 'card-status card-status--urgent', '紧急'));
    if (task.pinned) flags.append(node('span', 'card-status card-status--pinned', '置顶'));
    if (task.important) flags.append(node('span', 'card-status card-status--important', '重要'));
    if (flags.childNodes.length) detailView.append(flags);

    const info = node('section', 'detail-info');
    const rawSource = task.manual ? '我的 · 自己加的' : (task.source || sourceMeta(task).label);
    const [platform, ...rest] = String(rawSource).split(' · ');
    const sourceLine = node('p', 'detail-source');
    sourceLine.append(node('span', 'detail-source__platform', platform));
    if (rest.length) sourceLine.append(node('span', 'detail-source__text', rest.join(' · ')));
    info.append(sourceLine);

    const facts = node('div', 'detail-facts');
    const addFact = (label, value, iconName) => {
      const item = node('span', 'fact');
      if (iconName) item.innerHTML = icon(iconName);
      item.append(node('b', 'fact__label', label), node('span', 'fact__value', value));
      facts.append(item);
    };
    if (task.deadline) addFact('截止', dueText(task), 'clock');
    if (Number(task.media) > 0) addFact('图片', `${task.media} 张`, 'image');
    if (facts.childNodes.length) info.append(facts);
    detailView.append(info);

    if (task.origin) {
      const section = node('section', 'detail-origin');
      const toggle = node('button', 'detail-origin__toggle');
      toggle.type = 'button';
      const label = Number(task.media) > 0 ? '展开原文（含图片）' : '展开原文';
      toggle.textContent = label;
      const body = node('div', 'detail-origin__body');
      body.hidden = true;
      toggle.addEventListener('click', () => {
        // The card click that opened this detail can land on the newly
        // rendered button in WebView2; ignore that first synthetic hit.
        if (performance.now() - detailOpenedAt < 300) return;
        if (body.hidden) {
          body.hidden = false;
          toggle.textContent = '收起原文';
          if (!body.dataset.loaded) {
            body.dataset.loaded = '1';
            void loadOrigin(task, body);
          }
        } else {
          body.hidden = true;
          toggle.textContent = label;
        }
      });
      section.append(toggle, body);
      detailView.append(section);
    }

    if (!board.board || !board.board.writable) {
      detailView.append(node('p', 'detail__note', '当前是只读快照，操作不可用。'));
      return;
    }

    const actions = node('div', 'detail-actions');
    const add = (label, kind, iconName, handler) => {
      const button = node('button', `btn action-icon action-icon--${kind}`);
      button.type = 'button';
      button.setAttribute('aria-label', label);
      button.innerHTML = icon(iconName);
      button.append(node('span', 'action-icon__tip', label));
      button.disabled = state.busy;
      button.addEventListener('click', handler);
      actions.append(button);
    };
    if (task.status === 'done') {
      add('重新打开', 'primary', 'undo', () => { void doAction(task, 'reopen'); });
    } else {
      add('忽略', 'ghost', 'ban', () => { void doAction(task, 'dismiss'); });
      add('标记完成', 'primary', 'check', () => { void doAction(task, 'done'); });
    }
    if (task.manual) {
      add('编辑', 'ghost', 'edit', () => openComposer('edit', task.id));
      add('删除', 'danger', 'trash', () => { void doAction(task, 'delete'); });
    }
    if (actions.childNodes.length) detailView.append(actions);
    detailView.scrollTop = 0;
  };

  /* ── composer ──────────────────────────────────────── */

  const dateKey = (value) => {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '';
    const pad = (part) => String(part).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  };
  const todayKey = () => dateKey(new Date());
  const deadlineIso = (date) => (date ? `${date}T23:59:00` : '');

  const syncComposer = () => {
    if (!state.composer) {
      composer.hidden = true;
      return;
    }
    const editing = state.composer.mode === 'edit' ? taskById(state.composer.id) : null;
    composer.hidden = false;
    composer.classList.remove('is-invalid');
    $('composer-label').textContent = editing ? '编辑待办' : '新建待办';
    $('composer-submit').textContent = editing ? '保存修改' : '添加待办';
    $('composer-title').value = editing ? editing.title : '';
    $('composer-note').value = editing ? (editing.action || '') : '';
    if (editing) state.composerDate = dateKey(editing.deadlineRaw);
    $('composer-date').value = state.composerDate;
    $('composer-date-clear').classList.toggle('is-active', !state.composerDate);
    $('composer-submit').disabled = !$('composer-title').value.trim();
  };

  const openComposer = (mode, id = null) => {
    if (!board.board || !board.board.writable || state.busy) return;
    const task = id !== null ? taskById(id) : null;
    if (mode === 'edit' && (!task || !task.manual)) return;
    state.view = 'list';
    state.selectedId = null;
    state.composerDate = todayKey();
    state.composer = { mode, id, requestId: makeRequestId() };
    render();
    cardScroll.scrollTop = 0;
    setTimeout(() => { $('composer-title').focus(); }, 30);
  };

  const closeComposer = () => {
    if (state.busy) return;
    state.composer = null;
    render();
  };

  const submitComposer = async () => {
    if (!state.composer || state.busy || !board.board || !board.board.writable) return;
    const title = $('composer-title').value.trim();
    if (!title) {
      composer.classList.add('is-invalid');
      $('composer-title').focus();
      showToast('先写一句要做什么');
      return;
    }
    const note = $('composer-note').value.trim();
    const deadline = deadlineIso(state.composerDate);
    const editing = state.composer.mode === 'edit' ? taskById(state.composer.id) : null;
    state.busy = true;
    $('composer-submit').disabled = true;
    try {
      if (editing) {
        const previous = editSnapshot(editing);
        const result = await call('tasks.update', updatePayload(editing.id, {
          title,
          deadline,
          note,
        }));
        state.busy = false;
        state.composer = null;
        board.applyBoard(result.board);
        showToast('已更新待办', '撤销', () => { void undoUpdate(editing.id, previous); });
      } else {
        const requestId = state.composer.requestId;
        const result = await call('tasks.create', { summary: title, deadline, note, requestId });
        state.busy = false;
        state.composer = null;
        board.applyBoard(result.board);
        const created = taskById(result.taskId);
        showToast(`已添加「${title}」`, created ? '撤销' : '', created ? () => { void doAction(created, 'delete'); } : null);
      }
    } catch (error) {
      state.busy = false;
      $('composer-submit').disabled = !$('composer-title').value.trim();
      showToast(`保存失败：${errorText(error)}`);
    }
  };

  const undoUpdate = async (taskId, previous) => {
    if (state.busy || !board.board || !board.board.writable) return;
    state.busy = true;
    try {
    const result = await call('tasks.update', undoUpdatePayload(taskId, previous));
      state.busy = false;
      board.applyBoard(result.board);
      showToast('已恢复修改前的内容');
    } catch (error) {
      state.busy = false;
      showToast(`撤销失败：${errorText(error)}`);
    }
  };

  /* ── actions ───────────────────────────────────────── */

  const ACTION_TOAST = { reopen: '已放回待办', confirm: '已加入待办', dismiss: '已忽略', delete: '已删除' };

  /** 打开分级确认：整批里有重要任务时要求精确短语，否则勾选即可。 */
  const openConfirm = (task, action) => {
    if (state.busy || !board.board || !board.board.writable) return false;
    const current = taskById(task.id);
    if (!current) return false;
    closeMenu();
    const { plan } = batchConfirmPlan({ tasks: board.tasks, order: board.order, task: current, action });
    const opened = confirmDialog.open(plan);
    pendingConfirm = opened ? { taskId: current.id, action } : null;
    return opened;
  };

  /** 弹层里点了确认：提交瞬间再按最新看板预检一次整批，不通过就一个请求都不发。 */
  const runConfirmed = async (input) => {
    const pending = pendingConfirm;
    pendingConfirm = null;
    if (!pending) return;
    const task = taskById(pending.taskId);
    if (!task) return;
    await doAction(task, pending.action, input);
  };

  const doAction = async (task, action, input = null) => {
    if (state.busy || !board.board || !board.board.writable) return;
    const current = taskById(task.id) || task;
    const confirmed = needsConfirm(action);
    // 完成与删除没有确认输入就不执行：所有入口都只能先弹确认弹层。
    const prepared = confirmed
      ? confirmedRequests({ tasks: board.tasks, order: board.order, task: current, action, input: input || {} })
      : null;
    if (confirmed && (!prepared.ready || !prepared.requests.length)) {
      openConfirm(current, action);
      return;
    }
    const leaves = action === 'done' || action === 'dismiss';
    const jelly = leaves && state.view === 'list' ? ringElements.get(current.id) : null;
    state.busy = true;
    if (jelly) jelly.classList.add('is-leaving');
    syncRing();
    try {
      const swimAway = jelly ? wait(460) : null;
      let result = null;
      let batch = prepared ? prepared.batch : [];
      if (confirmed) {
        const outcome = await runConfirmedAction({
          call,
          tasks: board.tasks,
          order: board.order,
          task: current,
          action,
          input,
        });
        if (!outcome.sent) {
          // 提交瞬间批次里多了重要任务：撤销动画并重新确认，不发任何请求。
          state.busy = false;
          if (jelly) jelly.classList.remove('is-leaving');
          syncRing();
          openConfirm(current, action);
          return;
        }
        batch = outcome.batch;
        result = outcome.result;
      } else {
        // 同一件事的重复消息一起处理，免得完成一只又冒出一只一样的。
        const outcome = await runTaskAction({
          call,
          tasks: board.tasks,
          order: board.order,
          task: current,
          action,
        });
        batch = outcome.batch;
        result = outcome.result;
      }
      const failure = actionFailure(result);
      if (failure) throw failure;
      if (swimAway) await swimAway;
      state.busy = false;
      if (leaves) {
        state.view = 'list';
        state.selectedId = null;
      }
      if (result && result.board) board.applyBoard(result.board);
      else await board.load(false);
      if (action === 'done') {
        const ids = batch.map((item) => item.id).filter((id) => taskById(id));
        showToast('已完成', ids.length ? '撤销' : '', ids.length ? () => { void reopenTasks(ids); } : null);
      } else if (ACTION_TOAST[action]) {
        showToast(ACTION_TOAST[action]);
      }
    } catch (error) {
      state.busy = false;
      if (jelly) jelly.classList.remove('is-leaving');
      showToast(`操作失败：${actionErrorText(error, { action })}`);
      try { await board.load(false); } catch (_) { /* 保留旧列表 */ }
    }
  };

  const reopenTasks = async (ids) => {
    if (state.busy || !board.board || !board.board.writable) return;
    state.busy = true;
    try {
      const result = await reopenTaskBatch({ call, ids });
      state.busy = false;
      if (result && result.board) board.applyBoard(result.board);
      else await board.load(false);
      showToast(ACTION_TOAST.reopen);
    } catch (error) {
      state.busy = false;
      showToast(`撤销失败：${errorText(error)}`);
      try { await board.load(false); } catch (_) { /* 保留旧列表 */ }
    }
  };

  const togglePin = async (task) => {
    if (state.busy || !board.board || !board.board.writable) return;
    state.busy = true;
    try {
      const result = await setPinned({ call, task, pinned: !task.pinned });
      state.busy = false;
      board.applyBoard(result.board);
      const current = taskById(task.id);
      showToast(current && current.pinned ? '已置顶' : '已取消置顶', current ? '撤销' : '', current ? () => { void togglePin(current); } : null);
    } catch (error) {
      state.busy = false;
      showToast(`置顶失败：${errorText(error)}`);
    }
  };

  const persistOrder = async (previousOrder) => {
    state.busy = true;
    try {
      const result = await call('tasks.reorder', { taskIds: board.order });
      state.busy = false;
      if (result && result.board) board.applyBoard(result.board);
    } catch (error) {
      state.busy = false;
      board.setOrder(previousOrder);
      render();
      showToast(`顺序没保存上：${errorText(error)}`);
    }
  };

  const moveTask = async (task, direction) => {
    if (state.busy || !board.board || !board.board.writable) return;
    const list = todoTasks();
    const index = list.findIndex((item) => item.id === task.id);
    const target = list[index + direction];
    if (index < 0 || !target) return;
    const previousOrder = board.order.slice();
    const order = orderedActive().map((item) => item.id);
    const from = order.indexOf(task.id);
    const to = order.indexOf(target.id);
    [order[from], order[to]] = [order[to], order[from]];
    board.setOrder(order);
    state.ringIndex = index + direction;
    render();
    await persistOrder(previousOrder);
  };

  /* ── window ────────────────────────────────────────── */

  const closeWindow = () => {
    if (invoke) {
      invoke('plugin_rpc', { token, method: 'window.close' }).catch(() => {});
    } else {
      shell.classList.add('is-closed');
    }
  };

  /* ── events ────────────────────────────────────────── */

  $('composer-date').addEventListener('input', () => {
    state.composerDate = $('composer-date').value || '';
    $('composer-date-clear').classList.toggle('is-active', !state.composerDate);
  });
  $('composer-date-clear').addEventListener('click', () => {
    state.composerDate = '';
    $('composer-date').value = '';
    $('composer-date-clear').classList.add('is-active');
  });

  $('composer-title').addEventListener('input', () => {
    composer.classList.remove('is-invalid');
    $('composer-submit').disabled = !$('composer-title').value.trim();
  });
  $('composer-title').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      void submitComposer();
    }
  });
  composer.addEventListener('submit', (event) => {
    event.preventDefault();
    void submitComposer();
  });
  $('composer-cancel').addEventListener('click', closeComposer);
  $('composer-close').addEventListener('click', closeComposer);

  $('panel-add').addEventListener('click', () => openComposer('create'));
  $('panel-close').addEventListener('click', closeWindow);
  $('empty-add').addEventListener('click', () => openComposer('create'));
  $('retry').addEventListener('click', () => { void board.load(true); });

  panel.addEventListener('contextmenu', (event) => {
    if (event.target.closest('input, textarea')) return;
    event.preventDefault();
    event.stopPropagation();
    const jelly = event.target.closest('.jelly');
    if (jelly) {
      const task = taskById(Number(jelly.dataset.taskId));
      if (task) openJellyMenu(task, event.clientX, event.clientY);
    } else {
      openPanelMenu(event.clientX, event.clientY);
    }
  });

  let lastWheelAt = 0;
  panel.addEventListener('wheel', (event) => {
    if (!jellySea.hidden && state.view === 'list' && !state.composer) {
      event.preventDefault();
      const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
      const now = performance.now();
      if (Math.abs(delta) < 4 || now - lastWheelAt < 320) return;
      lastWheelAt = now;
      rotateRing(delta > 0 ? 1 : -1);
      return;
    }
    const target = state.view === 'detail' && !detailView.hidden ? detailView : cardScroll;
    if (target === cardScroll && event.target.closest('#card-scroll')) return;
    target.scrollBy({ top: event.deltaY, behavior: 'smooth' });
    event.preventDefault();
  }, { passive: false });
  document.addEventListener('wheel', (event) => { if (event.ctrlKey) event.preventDefault(); }, { passive: false });
  document.addEventListener('keydown', (event) => {
    if ((event.ctrlKey || event.metaKey) && ['+', '-', '=', '0'].includes(event.key)) event.preventDefault();
  });
  let lastButtonClickAt = -1000;
  document.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target.closest('button') : null;
    if (!target) return;
    // 确认弹层内部不做连点去抖：勾选后紧接着点确认不该被吞掉。
    if (confirmDialog.contains(target)) return;
    const now = performance.now();
    if (now - lastButtonClickAt < 300) {
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
    lastButtonClickAt = now;
  }, true);
  document.addEventListener('pointerdown', (event) => {
    if (state.menuOpen && !ctxMenu.contains(event.target)) closeMenu();
  }, true);
  document.addEventListener('pointermove', onRingPointerMove);
  document.addEventListener('pointerup', onRingPointerUp);
  document.addEventListener('pointercancel', onRingPointerCancel);
  window.addEventListener('focus', () => { void refreshIfIdle(); });
  document.addEventListener('visibilitychange', () => { void refreshIfIdle(); });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    if (state.menuOpen) { closeMenu(); return; }
    if (state.composer) { closeComposer(); return; }
    if (state.view === 'detail') closeDetail();
  });
  document.addEventListener('contextmenu', (event) => {
    if (event.target.closest('input, textarea')) return;
    if (event.defaultPrevented) return;
    event.preventDefault();
  });

  void board.load(false);
})();
