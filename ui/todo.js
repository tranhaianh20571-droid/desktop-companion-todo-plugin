(() => {
  'use strict';

  const invoke = (window.__TAURI_INTERNALS__ && window.__TAURI_INTERNALS__.invoke)
    || (window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke);
  const token = window.__PLUGIN_TOKEN__;
  const $ = (id) => document.getElementById(id);
  const icon = (name, className = 'icon') => `<svg class="${className}" aria-hidden="true"><use href="#i-${name}"></use></svg>`;
  const node = (tag, className = '', text = '') => {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== '') element.textContent = text;
    return element;
  };

  const SOURCE = {
    chaoxing: { label: '学习通', cls: 'chaoxing' },
    dingtalk: { label: '钉钉', cls: 'dingtalk' },
    qq: { label: 'QQ', cls: 'qq' },
    wechat: { label: '微信', cls: 'wechat' },
    manual: { label: '我的', cls: 'my' },
    system: { label: '系统', cls: 'manual' },
  };
  const GROUP_LABEL = {
    candidates: '待确认',
    today: '今天',
    week: '本周',
    later: '以后',
    pinned: '置顶',
    done: '已完成',
  };

  const state = {
    board: null,
    tasks: [],
    order: [],
    filter: 'active',
    view: 'list',
    selectedId: null,
    composer: null,
    composerDate: '',
    confirmDeleteId: null,
    busy: false,
    loading: true,
    error: '',
    pointer: null,
    suppressClick: false,
    toastTimer: 0,
    toastAction: null,
    menuOpen: false,
    firstBoard: true,
  };

  const panel = $('todo-panel');
  const shell = $('popup-shell');
  const listView = $('list-view');
  const detailView = $('detail-view');
  const cardList = $('card-list');
  const cardScroll = $('card-scroll');
  const composer = $('composer');
  const ctxMenu = $('ctx-menu');
  const toast = $('toast');
  const toastText = $('toast-text');
  const toastAction = $('toast-action');

  const call = async (endpointId, params = {}) => {
    if (!invoke) throw new Error('插件桥接不可用');
    return invoke('plugin_rpc', { token, method: 'sidecar.call', params: { endpointId, params } });
  };

  const taskById = (id) => state.tasks.find((task) => task.id === id) || null;
  const activeTasks = () => state.tasks.filter((task) => task.status !== 'done');
  const pendingTasks = () => state.tasks.filter((task) => task.status === 'candidate');
  const openTasks = () => state.tasks.filter((task) => task.status === 'open');
  const doneTasks = () => state.tasks.filter((task) => task.status === 'done');
  const orderedActive = () => {
    const active = activeTasks();
    const map = new Map(active.map((task) => [task.id, task]));
    const result = state.order.map((id) => map.get(id)).filter(Boolean);
    active.forEach((task) => {
      if (!state.order.includes(task.id)) result.push(task);
    });
    return result;
  };
  const listForFilter = () => {
    if (state.filter === 'done') return doneTasks();
    if (state.filter === 'pending') return orderedActive().filter((task) => task.status === 'candidate');
    return orderedActive().filter((task) => task.status === 'open');
  };
  const sourceMeta = (task) => {
    const key = String(task.sourceKey || '').toLowerCase();
    const fallback = String(task.source || '').split(' · ')[0] || '其他';
    return { ...(SOURCE[key] || { label: fallback, cls: 'manual' }), key, full: task.source || fallback };
  };
  const groupLabel = (task) => GROUP_LABEL[task.group] || (task.manual ? '我的' : '待办');
  const fmtNow = () => new Date().toISOString();
  const makeRequestId = () => {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID();
    return `req-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  };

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
    const writable = !!(state.board && state.board.writable);
    const items = [];
    if (writable) items.push({ label: '新建待办', icon: 'plus', primary: true, action: () => openComposer('create') });
    items.push({ label: '刷新待办', icon: 'refresh', action: () => { void load(true); } });
    items.push({ separator: true });
    items.push({ label: '管理待办（在设置中）', icon: 'sliders', action: () => showToast('管理入口在设置 → 待办管理') });
    openMenu(items, x, y, { title: '待办面板', subtitle: '右键空白处 · 新建' });
  };

  const openCardMenu = (task, x, y) => {
    const meta = sourceMeta(task);
    const items = [{ label: '打开详情', icon: 'chevron-right', action: () => openDetail(task.id) }];
    if (state.board && state.board.writable) {
      if (task.status === 'candidate') {
        items.push({ label: '确认加入待办', icon: 'check', primary: true, action: () => { void doAction(task, 'confirm'); } });
      } else if (task.status === 'open') {
        items.push({ label: '标记完成', icon: 'check', primary: true, action: () => { void doAction(task, 'done'); } });
      } else if (task.status === 'done') {
        items.push({ label: '重新打开', icon: 'undo', primary: true, action: () => { void doAction(task, 'reopen'); } });
      }
      if (task.status !== 'done') {
        items.push({ label: task.pinned ? '取消置顶' : '置顶', icon: 'pin', action: () => { void togglePin(task); } });
      }
      if (task.manual) {
        items.push({ label: '编辑', icon: 'edit', action: () => openComposer('edit', task.id) });
        items.push({ label: '删除', icon: 'trash', danger: true, action: () => openDeleteConfirm(task.id) });
      } else if (task.status === 'done') {
        items.push({ label: '删除', icon: 'trash', danger: true, action: () => openDeleteConfirm(task.id) });
      } else if (task.status === 'open' || task.status === 'candidate') {
        items.push({ label: '忽略', icon: 'close', action: () => { void doAction(task, 'dismiss'); } });
      }
    }
    openMenu(items, x, y, { title: task.title, subtitle: `${meta.label} · ${groupLabel(task)}` });
  };

  /* ── data / render ──────────────────────────────────── */

  const applyBoard = (board) => {
    state.board = board;
    state.tasks = Array.isArray(board.tasks) ? board.tasks : [];
    state.order = state.tasks.filter((task) => task.status !== 'done').map((task) => task.id);
    state.loading = false;
    state.error = '';
    render();
    if (state.firstBoard) {
      state.firstBoard = false;
      cardScroll.scrollTop = 0;
    }
  };

  const load = async (force = false) => {
    state.loading = true;
    state.error = '';
    render();
    try {
      if (force) {
        try { await call('snapshot.refresh'); } catch (_) { /* 仍读旧快照 */ }
      }
      applyBoard(await call('tasks.list'));
    } catch (error) {
      state.loading = false;
      state.error = `读取待办失败：${error instanceof Error ? error.message : error}`;
      render();
    }
  };

  /* 弹层常驻时看板会落后：重新可见或获得焦点时静默同步一次。 */
  const refreshIfIdle = async () => {
    if (document.visibilityState !== 'visible') return;
    if (!state.board || state.busy || state.loading || state.composer || state.menuOpen) return;
    if (state.view === 'detail') return;
    try {
      applyBoard(await call('tasks.list'));
    } catch (_) {
      /* 保留当前看板，等用户手动刷新 */
    }
  };

  const syncDock = () => {
    const pending = pendingTasks().length;
    const active = openTasks().length;
    const done = doneTasks().length;
    const total = active + done;
    const percent = total ? Math.round(done / total * 100) : 0;
    $('count-active').textContent = `${active} 件已确认待办`;
    $('count-pending').textContent = `${pending} 件等待确认`;
    $('count-done').textContent = `${done} 件已完成`;
    const overdue = openTasks().filter((task) => task.overdue).length;
    const sub = state.filter === 'pending'
      ? `${pending} 条待确认`
      : state.filter === 'done'
        ? `${done} 条已完成 · ${percent}%`
        : `${active} 条待办${overdue ? ` · ${overdue} 逾期` : ''}`;
    const subNode = $('panel-sub');
    if (subNode) subNode.textContent = sub;
    const progressText = `还剩 ${active} / ${total} 项`;
    $('progress-value').textContent = progressText;
    $('progress-bar').setAttribute('stroke-dasharray', `${percent} 100`);
    $('progress-bar').style.opacity = percent ? '1' : '0';
    $('progress-track').setAttribute('aria-valuenow', String(percent));
    $('progress-track').setAttribute('aria-valuetext', `${progressText}，已完成 ${percent}%`);
    document.querySelectorAll('#filters .filter').forEach((button) => {
      const selected = button.dataset.filter === state.filter;
      button.classList.toggle('is-active', selected);
      button.setAttribute('aria-pressed', String(selected));
    });
  };

  const setReadOnly = () => {
    const writable = !!(state.board && state.board.writable) && !state.busy;
    $('panel-add').disabled = !writable;
    $('readonly-banner').hidden = !state.board || state.board.writable;
    $('empty-add').hidden = !writable || state.filter === 'done';
  };

  const render = () => {
    syncDock();
    setReadOnly();
    if (!state.board) {
      listView.hidden = false;
      detailView.hidden = true;
      cardList.textContent = '';
      $('loading').hidden = !state.loading;
      $('error').hidden = !state.error;
      $('error-text').textContent = state.error || '';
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
    const tasks = listForFilter();
    cardList.textContent = '';
    $('loading').hidden = !state.loading || state.tasks.length > 0;
    $('error').hidden = !state.error;
    $('error-text').textContent = state.error || '';
    const isDone = state.filter === 'done';
    const canAdd = !!(state.board && state.board.writable) && !state.busy;
    if (state.loading && !state.tasks.length) {
      $('empty').hidden = true;
      $('empty-add').hidden = true;
      syncComposer();
      return;
    }
    if (state.error && !state.tasks.length) {
      $('empty').hidden = true;
      $('empty-add').hidden = true;
      syncComposer();
      return;
    }
    if (!tasks.length) {
      $('empty').hidden = false;
      $('empty-add').hidden = !canAdd || isDone;
      if (isDone) {
        $('empty-title').textContent = '还没有完成的事';
        $('empty-copy').textContent = '完成一件事，就少一份惦记。';
      } else if (state.filter === 'pending') {
        $('empty-title').textContent = '没有待确认的事';
        $('empty-copy').textContent = '群消息整理好后，需要确认的会出现在这里。';
      } else if (state.filter === 'active' && activeTasks().some((task) => task.status === 'candidate')) {
        $('empty-title').textContent = '待办里没有已确认的事';
        $('empty-copy').textContent = '待确认的消息在「待确认」里，确认后会进入这里。';
      } else if (state.board && !state.board.writable) {
        $('empty-title').textContent = '当前是只读快照';
        $('empty-copy').textContent = '迁移完成后才能新建和排序待办。';
      } else {
        $('empty-title').textContent = '这一列很安静';
        $('empty-copy').textContent = '右键空白处，新建一条自己的待办。';
      }
    } else {
      $('empty').hidden = true;
      tasks.forEach((task) => cardList.append(renderCard(task)));
    }
    syncComposer();
  };

  /* ── cards ─────────────────────────────────────────── */

  const renderCard = (task) => {
    const meta = sourceMeta(task);
    const classes = ['task-card'];
    if (task.status === 'candidate') classes.push('task-card--candidate');
    if (task.status === 'done') classes.push('task-card--done');
    if (task.overdue && task.status !== 'done') classes.push('task-card--overdue');
    if (task.manual) classes.push('task-card--my');
    const card = node('article', classes.join(' '));
    card.dataset.id = String(task.id);
    card.tabIndex = 0;
    card.setAttribute('role', 'listitem');
    card.setAttribute('aria-label', `打开详情：${task.title}`);

    const top = node('div', 'task-card__top');
    top.append(node('h3', 'task-card__title', task.title));
    if (task.status !== 'done') {
      const priority = task.overdue ? ['逾期', 'overdue']
        : task.urgent ? ['紧急', 'urgent']
        : task.status === 'candidate' ? ['待确认', 'candidate']
        : task.pinned ? ['置顶', 'pinned'] : null;
      if (priority) top.append(node('span', `card-status card-status--${priority[1]}`, priority[0]));
    }
    card.append(top);

    const metaRow = node('div', 'task-card__meta');
    const source = node('span', 'task-card__source', meta.label);
    source.dataset.source = meta.cls;
    source.title = meta.full;
    metaRow.append(source);
    if (task.deadline) metaRow.append(node('span', 'task-card__due', String(task.deadline).replace(/\s*截止$/, '')));
    if (Number(task.media) > 0) {
      const media = node('span', 'task-card__attachment');
      media.innerHTML = icon('image');
      media.title = `${task.media} 张图片`;
      media.setAttribute('role', 'img');
      media.setAttribute('aria-label', media.title);
      metaRow.append(media);
    }
    const foot = node('div', 'task-card__foot');
    foot.append(metaRow);
    const actions = node('div', 'task-card__actions');
    if (state.board && state.board.writable && task.status !== 'done') {
      const label = task.status === 'candidate' ? '确认' : '完成';
      const quick = node('button', 'card-action');
      quick.type = 'button';
      quick.innerHTML = icon('check');
      quick.title = label;
      quick.setAttribute('aria-label', `${label}：${task.title}`);
      quick.disabled = state.busy;
      quick.addEventListener('click', (event) => {
        event.stopPropagation();
        void doAction(task, task.status === 'candidate' ? 'confirm' : 'done');
      });
      actions.append(quick);
    } else if (state.board && state.board.writable && task.status === 'done') {
      const reopen = node('button', 'card-action');
      reopen.type = 'button';
      reopen.innerHTML = icon('undo');
      reopen.title = '重新打开';
      reopen.setAttribute('aria-label', `重新打开：${task.title}`);
      reopen.disabled = state.busy;
      reopen.addEventListener('click', (event) => {
        event.stopPropagation();
        void doAction(task, 'reopen');
      });
      actions.append(reopen);
    }
    foot.append(actions);
    card.append(foot);

    card.addEventListener('click', () => {
      if (state.suppressClick) return;
      openDetail(task.id);
    });
    card.addEventListener('keydown', (event) => {
      if (event.target === card && (event.key === 'Enter' || event.key === ' ')) {
        event.preventDefault();
        openDetail(task.id);
      }
    });
    card.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      event.stopPropagation();
      openCardMenu(task, event.clientX, event.clientY);
    });
    if (state.board && state.board.writable && state.filter !== 'done' && !state.busy && !state.composer) {
      card.addEventListener('pointerdown', (event) => {
        if (state.busy) return;
        if (event.button !== 0) return;
        if (event.target.closest('button, input, textarea')) return;
        const rect = card.getBoundingClientRect();
        state.pointer = {
          id: task.id,
          card,
          pointerId: event.pointerId,
          startX: event.clientX,
          startY: event.clientY,
          offsetX: event.clientX - rect.left,
          offsetY: event.clientY - rect.top,
          dragging: false,
          ghost: null,
          slot: null,
        };
        try { card.setPointerCapture(event.pointerId); } catch (_) { /* 兼容 */ }
        closeMenu();
      });
    }
    return card;
  };

  /* ── detail ────────────────────────────────────────── */

  let detailOpenedAt = 0;

  const openDetail = (id) => {
    if (state.busy) return;
    state.composer = null;
    state.confirmDeleteId = null;
    state.view = 'detail';
    state.selectedId = id;
    detailOpenedAt = performance.now();
    render();
    setTimeout(() => {
      const back = document.querySelector('.detail-back');
      if (back) back.focus();
    }, 30);
  };

  const openDeleteConfirm = (id) => {
    state.composer = null;
    state.confirmDeleteId = id;
    state.view = 'detail';
    state.selectedId = id;
    render();
  };

  const closeDetail = () => {
    state.view = 'list';
    state.selectedId = null;
    state.confirmDeleteId = null;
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
      body.append(originHint(`原文读取失败：${error instanceof Error ? error.message : error}`));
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
    if (task.status === 'candidate') flags.append(node('span', 'card-status card-status--candidate', '待确认'));
    if (task.status !== 'done' && task.overdue) flags.append(node('span', 'card-status card-status--overdue', '逾期'));
    else if (task.status !== 'done' && task.urgent) flags.append(node('span', 'card-status card-status--urgent', '紧急'));
    if (task.pinned) flags.append(node('span', 'card-status card-status--pinned', '置顶'));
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
    if (task.deadline) addFact('截止', String(task.deadline).replace(/\s*截止$/, ''), 'clock');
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

    if (state.confirmDeleteId === task.id) {
      const warning = node('section', 'detail-block detail-block--danger');
      warning.append(node('h4', '', '删除这条待办？'));
      warning.append(node('p', '', '删除后无法恢复，也不会删除群聊里的原消息。'));
      const actions = node('div', 'detail-actions');
      const cancel = node('button', 'btn btn--ghost', '取消');
      cancel.type = 'button';
      cancel.addEventListener('click', () => { state.confirmDeleteId = null; render(); });
      const confirm = node('button', 'btn btn--danger', '确认删除');
      confirm.type = 'button';
      confirm.disabled = state.busy;
      confirm.addEventListener('click', () => { void doAction(task, 'delete'); });
      actions.append(cancel, confirm);
      warning.append(actions);
      detailView.append(warning);
      return;
    }

    if (!state.board || !state.board.writable) {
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
    if (task.status === 'candidate') {
      add('忽略', 'ghost', 'ban', () => { void doAction(task, 'dismiss'); });
      add('确认加入待办', 'primary', 'check', () => { void doAction(task, 'confirm'); });
    } else if (task.status === 'open') {
      add('忽略', 'ghost', 'ban', () => { void doAction(task, 'dismiss'); });
      add('标记完成', 'primary', 'check', () => { void doAction(task, 'done'); });
    } else if (task.status === 'done') {
      add('重新打开', 'primary', 'undo', () => { void doAction(task, 'reopen'); });
    }
    if (task.manual) {
      add('编辑', 'ghost', 'edit', () => openComposer('edit', task.id));
      add('删除', 'danger', 'trash', () => openDeleteConfirm(task.id));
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
    if (!state.board || !state.board.writable || state.busy) return;
    const task = id !== null ? taskById(id) : null;
    if (mode === 'edit' && (!task || !task.manual)) return;
    state.filter = 'active';
    state.view = 'list';
    state.selectedId = null;
    state.confirmDeleteId = null;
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
    if (!state.composer || state.busy || !state.board || !state.board.writable) return;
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
        const previous = { summary: editing.title, deadline: editing.deadlineRaw, note: editing.action || '' };
        const result = await call('tasks.update', {
          taskId: editing.id,
          summary: title,
          deadline,
          note,
        });
        state.busy = false;
        state.composer = null;
        applyBoard(result.board);
        showToast('已更新待办', '撤销', () => { void undoUpdate(editing.id, previous); });
      } else {
        const requestId = state.composer.requestId;
        const result = await call('tasks.create', { summary: title, deadline, note, requestId });
        state.busy = false;
        state.composer = null;
        applyBoard(result.board);
        const created = taskById(result.taskId);
        showToast(`已添加「${title}」`, created ? '撤销' : '', created ? () => { void doAction(created, 'delete'); } : null);
      }
    } catch (error) {
      state.busy = false;
      $('composer-submit').disabled = !$('composer-title').value.trim();
      showToast(`保存失败：${error instanceof Error ? error.message : error}`);
    }
  };

  const undoUpdate = async (taskId, previous) => {
    if (state.busy || !state.board || !state.board.writable) return;
    state.busy = true;
    try {
      const result = await call('tasks.update', {
        taskId,
        summary: previous.summary,
        deadline: previous.deadline || '',
        note: previous.note || '',
      });
      state.busy = false;
      applyBoard(result.board);
      showToast('已恢复修改前的内容');
    } catch (error) {
      state.busy = false;
      showToast(`撤销失败：${error instanceof Error ? error.message : error}`);
    }
  };

  /* ── actions ───────────────────────────────────────── */

  const doAction = async (task, action) => {
    if (state.busy || !state.board || !state.board.writable) return;
    state.busy = true;
    state.confirmDeleteId = null;
    try {
      const result = await call('tasks.action', { id: String(task.id), action });
      state.busy = false;
      if (result && result.board) applyBoard(result.board);
      else await load(false);
      if (action === 'done') {
        const current = taskById(task.id);
        showToast('已完成', current ? '撤销' : '', current ? () => { void doAction(current, 'reopen'); } : null);
      } else if (action === 'reopen') {
        showToast('已重新打开');
      } else if (action === 'confirm') {
        showToast('已加入待办');
      } else if (action === 'dismiss') {
        showToast('已忽略');
      } else if (action === 'delete') {
        showToast('已删除');
      }
    } catch (error) {
      state.busy = false;
      showToast(`操作失败：${error instanceof Error ? error.message : error}`);
      try { await load(false); } catch (_) { /* 保留旧列表 */ }
    }
  };

  const togglePin = async (task) => {
    if (state.busy || !state.board || !state.board.writable) return;
    state.busy = true;
    try {
      const result = await call('tasks.pin', { taskId: task.id, pinned: !task.pinned });
      state.busy = false;
      applyBoard(result.board);
      const current = taskById(task.id);
      showToast(current && current.pinned ? '已置顶' : '已取消置顶', current ? '撤销' : '', current ? () => { void togglePin(current); } : null);
    } catch (error) {
      state.busy = false;
      showToast(`置顶失败：${error instanceof Error ? error.message : error}`);
    }
  };

  const persistOrder = async (previousOrder) => {
    state.busy = true;
    try {
      const result = await call('tasks.reorder', { taskIds: state.order });
      state.busy = false;
      if (result && result.board) applyBoard(result.board);
    } catch (error) {
      state.busy = false;
      state.order = previousOrder;
      render();
      showToast(`顺序没保存上：${error instanceof Error ? error.message : error}`);
    }
  };

  /* ── drag: live reflow ─────────────────────────────── */

  const visibleCards = () => [...cardList.querySelectorAll('.task-card')]
    .filter((card) => !card.classList.contains('is-dragging'));

  const animateShift = (beforeTops) => {
    beforeTops.forEach((top, element) => {
      if (!element.isConnected) return;
      const next = element.getBoundingClientRect().top;
      const delta = top - next;
      if (Math.abs(delta) < .5) return;
      element.getAnimations().forEach((animation) => animation.cancel());
      element.animate(
        [{ transform: `translateY(${delta}px)` }, { transform: 'translateY(0)' }],
        { duration: 170, easing: 'cubic-bezier(.2,.7,.2,1)' },
      );
    });
  };

  const startPointerDrag = (pointer) => {
    pointer.dragging = true;
    state.suppressClick = true;
    const rect = pointer.card.getBoundingClientRect();
    const others = visibleCards().filter((card) => card !== pointer.card);
    const beforeTops = new Map(others.map((card) => [card, card.getBoundingClientRect().top]));
    const slot = node('div', 'drag-slot');
    slot.style.height = `${rect.height}px`;
    pointer.slot = slot;

    const ghost = pointer.card.cloneNode(true);
    ghost.classList.add('drag-ghost');
    ghost.classList.remove('is-dragging');
    ghost.removeAttribute('tabindex');
    ghost.style.width = `${rect.width}px`;
    ghost.style.height = `${rect.height}px`;
    ghost.style.left = `${rect.left}px`;
    ghost.style.top = `${rect.top}px`;
    document.body.append(ghost);
    pointer.ghost = ghost;

    pointer.card.classList.add('is-dragging');
    requestAnimationFrame(() => animateShift(beforeTops));
  };

  const placeSlotBefore = (pointer, target) => {
    if (!pointer.slot) return;
    const cards = visibleCards();
    const beforeTops = new Map(cards.map((card) => [card, card.getBoundingClientRect().top]));
    if (target) target.before(pointer.slot);
    else cardList.append(pointer.slot);
    requestAnimationFrame(() => animateShift(beforeTops));
  };

  const updateDropFromPoint = (pointer, clientY) => {
    if (!pointer.slot) return;
    const cards = visibleCards();
    let target = null;
    for (const card of cards) {
      const rect = card.getBoundingClientRect();
      if (clientY < rect.top + rect.height / 2) {
        target = card;
        break;
      }
    }
    const placed = pointer.slot.parentNode === cardList;
    if (placed) {
      const next = pointer.slot.nextElementSibling;
      if (target === next) return;
      if (!target && !next) return;
    }
    placeSlotBefore(pointer, target);
  };

  const finishPointerDrag = (pointer) => {
    const placed = pointer.slot && pointer.slot.parentNode === cardList;
    let targetId = null;
    if (placed) {
      const next = pointer.slot.nextElementSibling;
      if (next && next.classList.contains('task-card')) targetId = next.dataset.id;
    }
    const previousOrder = state.order.slice();
    state.order = state.order.filter((id) => id !== pointer.id);
    if (targetId) {
      const index = state.order.indexOf(Number(targetId));
      if (index >= 0) state.order.splice(index, 0, pointer.id);
      else state.order.push(pointer.id);
    } else if (placed) {
      state.order.push(pointer.id);
    } else {
      state.order = previousOrder;
    }
    pointer.card.classList.remove('is-dragging');
    if (pointer.ghost) pointer.ghost.remove();
    if (pointer.slot) pointer.slot.remove();
    render();
    if (state.order.join('|') !== previousOrder.join('|')) void persistOrder(previousOrder);
  };

  const onPointerMove = (event) => {
    const pointer = state.pointer;
    if (!pointer || event.pointerId !== pointer.pointerId) return;
    if (!pointer.dragging) {
      if (Math.hypot(event.clientX - pointer.startX, event.clientY - pointer.startY) < 5) return;
      startPointerDrag(pointer);
    }
    event.preventDefault();
    if (pointer.ghost) {
      pointer.ghost.style.left = `${event.clientX - pointer.offsetX}px`;
      pointer.ghost.style.top = `${event.clientY - pointer.offsetY}px`;
    }
    updateDropFromPoint(pointer, event.clientY);
    const rect = cardScroll.getBoundingClientRect();
    if (event.clientY < rect.top + 28) cardScroll.scrollTop -= 12;
    else if (event.clientY > rect.bottom - 28) cardScroll.scrollTop += 12;
  };

  const onPointerUp = (event) => {
    const pointer = state.pointer;
    if (!pointer || event.pointerId !== pointer.pointerId) return;
    if (pointer.dragging) {
      event.preventDefault();
      finishPointerDrag(pointer);
      setTimeout(() => { state.suppressClick = false; }, 80);
    }
    try { pointer.card.releasePointerCapture(pointer.pointerId); } catch (_) { /* 兼容 */ }
    state.pointer = null;
  };

  const onPointerCancel = (event) => {
    const pointer = state.pointer;
    if (!pointer || event.pointerId !== pointer.pointerId) return;
    pointer.card.classList.remove('is-dragging');
    if (pointer.ghost) pointer.ghost.remove();
    if (pointer.slot) pointer.slot.remove();
    state.pointer = null;
    state.suppressClick = false;
    render();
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

  document.querySelectorAll('#filters .filter').forEach((button) => {
    button.addEventListener('click', () => {
      if (state.busy) return;
      state.filter = button.dataset.filter;
      state.composer = null;
      state.view = 'list';
      state.selectedId = null;
      state.confirmDeleteId = null;
      render();
      cardScroll.scrollTop = 0;
    });
  });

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
  document.querySelectorAll('.dock-item').forEach((item) => {
    const reset = () => item.classList.remove('tip-dismissed');
    item.addEventListener('pointerleave', reset);
    item.addEventListener('focusout', reset);
  });
  $('empty-add').addEventListener('click', () => openComposer('create'));
  $('retry').addEventListener('click', () => { void load(true); });

  panel.addEventListener('contextmenu', (event) => {
    if (event.target.closest('input, textarea')) return;
    event.preventDefault();
    event.stopPropagation();
    const card = event.target.closest('.task-card');
    if (card) {
      const task = taskById(Number(card.dataset.id));
      if (task) openCardMenu(task, event.clientX, event.clientY);
    } else {
      openPanelMenu(event.clientX, event.clientY);
    }
  });

  panel.addEventListener('wheel', (event) => {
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
  document.addEventListener('pointermove', onPointerMove);
  document.addEventListener('pointerup', onPointerUp);
  document.addEventListener('pointercancel', onPointerCancel);
  window.addEventListener('focus', () => { void refreshIfIdle(); });
  document.addEventListener('visibilitychange', () => { void refreshIfIdle(); });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    const tip = document.querySelector('.dock-item:not(.tip-dismissed):is(:hover, :has(:focus-visible))');
    if (tip) { tip.classList.add('tip-dismissed'); return; }
    if (state.menuOpen) { closeMenu(); return; }
    if (state.composer) { closeComposer(); return; }
    if (state.confirmDeleteId) { state.confirmDeleteId = null; render(); return; }
    if (state.view === 'detail') closeDetail();
  });
  document.addEventListener('contextmenu', (event) => {
    if (event.target.closest('input, textarea')) return;
    if (event.defaultPrevented) return;
    event.preventDefault();
  });

  void load(false);
})();
