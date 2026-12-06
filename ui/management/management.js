import {
  isVineOnlySettingsChange,
  shouldRestartCollector,
  shouldNotifyVine,
  VINE_SETTINGS_SYNC_KEY,
  publishVineSettingsChanged,
  publishAISettingsChanged,
  shouldRefreshManagementSettings,
} from '../vine/settings.js';
import {
  applyProviderPreset,
  aiSettingsChanged,
  keyBindingState,
  readAISettings,
  validateAISettings,
} from './ai-settings.js';
import { actionPayload } from '../task-actions.js';
import {
  needsConfirm,
  batchConfirmPlan,
  confirmedRequests,
  runConfirmedAction,
  actionErrorText,
} from '../confirm-flow.js';
import { createConfirmDialog } from '../confirm-dialog.js';

(() => {
  'use strict';

  const invoke = (window.__TAURI_INTERNALS__ && window.__TAURI_INTERNALS__.invoke)
    || (window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke);
  const token = window.__PLUGIN_TOKEN__;
  const $ = (id) => document.getElementById(id);
  const appState = {
    board: null,
    settings: null,
    settingsGeneration: 0,
    health: null,
    qqStatus: null,
    groupCatalog: null,
    groupCatalogLoading: false,
    migration: null,
    migrationLoaded: false,
    preflightDone: false,
    lastRun: null,
    lastApply: null,
    view: 'overview',
    filter: 'all',
    search: '',
    busy: false,
    aiBusy: false,
    aiBaseline: null,
    pendingPrefs: {},
    pendingConfirm: null,
    lastFocus: null,
    toastTimer: 0,
    closeTimer: 0,
  };

  const SOURCE_META = {
    dingtalk: { label: '钉钉', cls: 'dingtalk', color: '#2f86e8' },
    wechat: { label: '微信', cls: 'wechat', color: '#2f7d5b' },
    qq: { label: 'QQ', cls: 'qq', color: '#0f8a8a' },
    chaoxing: { label: '学习通', cls: 'chaoxing', color: '#d99a2b' },
    manual: { label: '手动', cls: 'manual', color: '#6b7bb5' },
    system: { label: '系统', cls: 'system', color: '#8a97a8' },
  };
  const STATUS_LABEL = { candidate: '待确认', open: '进行中', done: '已完成', dismissed: '已忽略', expired: '已过期' };
  const VIEW_META = {
    overview: { title: '概览', eyebrow: 'OVERVIEW' },
    onboarding: { title: '接入', eyebrow: 'GETTING STARTED' },
    tasks: { title: '待办', eyebrow: 'TASKS' },
    sources: { title: '数据源', eyebrow: 'SOURCES' },
    prefs: { title: '偏好', eyebrow: 'PREFERENCES' },
  };

  const icon = (name, className = 'icon') => `<svg class="${className}" aria-hidden="true"><use href="#i-${name}"></use></svg>`;
  const node = (tag, className = '', text = '') => {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== '') el.textContent = text;
    return el;
  };
  const setIcon = (parent, name) => { parent.innerHTML = icon(name); return parent; };

  const call = async (endpointId, params = {}) => {
    if (!invoke) throw new Error('插件桥接不可用');
    return invoke('plugin_rpc', { token, method: 'sidecar.call', params: { endpointId, params } });
  };

  const fmtTime = (value) => {
    if (!value) return '—';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return String(value);
    return date.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  };
  const fmtBytes = (value) => {
    const number = Number(value);
    if (!Number.isFinite(number) || number <= 0) return '—';
    if (number >= 1024 ** 3) return `${(number / 1024 ** 3).toFixed(1)} GB`;
    if (number >= 1024 ** 2) return `${(number / 1024 ** 2).toFixed(1)} MB`;
    return `${Math.round(number / 1024)} KB`;
  };
  const safe = (value, fallback = '—') => (value === undefined || value === null || value === '' ? fallback : String(value));

  const sourceKey = (task) => {
    const key = String(task.sourceKey || '').toLowerCase();
    return SOURCE_META[key] ? key : 'manual';
  };
  const sourceMeta = (task) => {
    const key = sourceKey(task);
    const meta = SOURCE_META[key];
    const label = String(task.source || '').split(' · ')[0] || meta.label;
    return { key, ...meta, label, full: task.source || meta.label };
  };
  const sourceChip = (task) => {
    const meta = sourceMeta(task);
    const chip = node('span', `chip chip--${meta.cls}`, meta.label);
    chip.title = meta.full;
    return chip;
  };

  const groupsOf = (board) => {
    const groups = (board && board.groups) || {};
    return {
      pinned: Array.isArray(groups.pinned) ? groups.pinned : [],
      candidates: Array.isArray(groups.candidates) ? groups.candidates : [],
      today: Array.isArray(groups.today) ? groups.today : [],
      week: Array.isArray(groups.week) ? groups.week : [],
      later: Array.isArray(groups.later) ? groups.later : [],
      done: Array.isArray(groups.done) ? groups.done : [],
    };
  };
  const allTasks = (board) => {
    if (board && Array.isArray(board.tasks)) return board.tasks;
    const groups = groupsOf(board);
    const seen = new Set();
    const result = [];
    ['candidates', 'today', 'week', 'later', 'pinned', 'done'].forEach((key) => {
      groups[key].forEach((task) => {
        if (seen.has(task.id)) return;
        seen.add(task.id);
        result.push(task);
      });
    });
    return result;
  };

  const setStatus = (kind, text) => {
    const pill = $('status-pill');
    pill.classList.remove('is-warn', 'is-bad');
    if (kind === 'warn') pill.classList.add('is-warn');
    if (kind === 'bad') pill.classList.add('is-bad');
    $('status-text').textContent = text;
    const dot = $('rail-dot');
    dot.classList.remove('is-warn', 'is-bad');
    if (kind === 'warn') dot.classList.add('is-warn');
    if (kind === 'bad') dot.classList.add('is-bad');
  };
  const setError = (message) => {
    $('error').hidden = !message;
    $('error').textContent = message || '';
  };
  const toast = (message, isError = false) => {
    clearTimeout(appState.toastTimer);
    const box = $('toast');
    box.textContent = message;
    box.classList.toggle('is-error', isError);
    box.classList.add('is-visible');
    appState.toastTimer = setTimeout(() => box.classList.remove('is-visible'), isError ? 3800 : 2300);
  };
  const setSpinning = (spinning) => {
    $('refresh').classList.toggle('is-spinning', spinning);
    $('refresh').disabled = spinning;
  };

  /* ── 分级确认 ───────────────────────────────────────── */

  /* 完成与删除必须先过分级确认弹层：普通任务勾选，重要任务输入精确短语。 */
  const confirmDialog = createConfirmDialog({
    dialog: $('confirm'),
    scrim: $('confirm-scrim'),
    prefix: 'confirm',
    icon: (name) => icon(name),
    isBusy: () => appState.busy,
    onSubmit: ({ input }) => { void runConfirmedTaskAction(input); },
    onCancel: () => { appState.pendingConfirm = null; },
  });

  const boardTasks = () => allTasks(appState.board);
  const taskById = (id) => boardTasks().find((task) => String(task.id) === String(id)) || null;
  const importantChip = () => node('span', 'chip chip--important', '重要');

  /* ── 概览 ───────────────────────────────────────────── */

  const heroCopy = (groups, stats) => {
    const open = groups.candidates.length + groups.today.length + groups.week.length + groups.later.length;
    const overdue = Number(stats.overdue) || 0;
    if (open === 0) {
      return { badge: '本机 · 已连接', tone: '', title: '海面很安静', sub: '新的群通知整理好后，会出现在这里。' };
    }
    if (overdue > 0) {
      return { badge: '需要留意', tone: 'warn', title: '先照顾逾期的事', sub: `还有 ${open} 件待办，其中 ${overdue} 件已逾期。` };
    }
    if (groups.today.length > 0) {
      return { badge: '本机 · 已连接', tone: '', title: '今天也慢慢来', sub: `今天 ${groups.today.length} 件，本周 ${groups.week.length} 件。` };
    }
    return { badge: '本机 · 已连接', tone: '', title: '海面还算平静', sub: `还有 ${open} 件待办，没有今天到期的事。` };
  };

  const renderOverview = () => {
    const board = appState.board;
    const groups = groupsOf(board);
    const stats = (board && board.stats) || {};
    if (!board) {
      $('hero-badge').textContent = '正在读取';
      $('hero-badge').className = 'badge';
      $('hero-title').textContent = '正在读取待办…';
      $('hero-sub').textContent = '数据只在本机整理，不会上传。';
      $('progress-text').textContent = '—';
      $('progress-ring').style.strokeDashoffset = '219.9';
      ['stat-today', 'stat-week', 'stat-overdue', 'stat-candidate', 'stat-open', 'stat-done', 'stat-total'].forEach((id) => { $(id).textContent = '—'; });
      $('source-bar').textContent = '';
      $('source-legend').textContent = '';
      const loading = node('li', 'mini-empty', '正在读取待办…');
      $('attention-list').textContent = '';
      $('attention-list').append(loading);
      return;
    }
    const copy = heroCopy(groups, stats);
    $('hero-badge').textContent = copy.badge;
    $('hero-badge').className = copy.tone === 'warn' ? 'badge badge--warn' : 'badge';
    $('hero-title').textContent = copy.title;
    $('hero-sub').textContent = copy.sub;
    $('stat-today').textContent = board ? String(groups.today.length) : '—';
    $('stat-week').textContent = board ? String(groups.week.length) : '—';
    $('stat-overdue').textContent = board ? String(Number(stats.overdue) || 0) : '—';
    $('stat-overdue').classList.toggle('is-warn', Number(stats.overdue) > 0);
    $('stat-candidate').textContent = board ? String(groups.candidates.length) : '—';
    $('stat-open').textContent = board ? String(groups.today.length + groups.week.length + groups.later.length) : '—';
    $('stat-done').textContent = board ? String(groups.done.length) : '—';
    $('stat-total').textContent = board ? String(Number(stats.total) || allTasks(board).length) : '—';

    const progress = board ? Math.max(0, Math.min(100, Number(board.progress) || 0)) : 0;
    $('progress-text').textContent = board ? `${progress}%` : '—';
    $('progress-ring').style.strokeDashoffset = String(219.9 * (1 - progress / 100));

    const counts = new Map();
    allTasks(board).forEach((task) => {
      const meta = sourceMeta(task);
      counts.set(meta.key, (counts.get(meta.key) || 0) + 1);
    });
    const entries = [...counts.entries()].sort((a, b) => b[1] - a[1]);
    const total = entries.reduce((sum, entry) => sum + entry[1], 0);
    const bar = $('source-bar');
    const legend = $('source-legend');
    bar.textContent = '';
    legend.textContent = '';
    if (!entries.length) {
      bar.append(node('span', 'source-bar__seg'));
      const empty = node('li', '', '还没有待办');
      empty.style.gridColumn = '1 / -1';
      legend.append(empty);
    } else {
      entries.forEach(([key, count]) => {
        const meta = SOURCE_META[key] || SOURCE_META.manual;
        const segment = node('span', 'source-bar__seg');
        segment.style.flexGrow = String(count);
        segment.style.background = meta.color;
        segment.title = `${meta.label} ${count} 件`;
        bar.append(segment);

        const item = node('li');
        const dot = node('i');
        dot.style.background = meta.color;
        item.append(dot, node('span', '', meta.label), node('b', '', String(count)));
        item.append(node('small', '', `${Math.round((count / total) * 100)}%`));
        legend.append(item);
      });
    }

    const attention = allTasks(board)
      .filter((task) => task.status !== 'done' && (task.overdue || task.urgent || task.status === 'candidate'))
      .sort((a, b) => {
        const rank = (task) => (task.overdue ? 0 : task.urgent ? 1 : 2);
        return rank(a) - rank(b);
      })
      .slice(0, 4);
    const list = $('attention-list');
    list.textContent = '';
    if (!attention.length) {
      const empty = node('li', 'mini-empty', board ? '现在没有需要额外留意的事。' : '正在读取待办…');
      list.append(empty);
      return;
    }
    attention.forEach((task) => {
      const row = node('button', 'mini-row');
      row.type = 'button';
      const dot = node('span', 'mini-row__dot');
      if (task.overdue) dot.classList.add('is-overdue');
      else if (task.urgent) dot.classList.add('is-urgent');
      else dot.classList.add('is-candidate');
      row.append(dot);
      const main = node('span', 'mini-row__main');
      main.append(node('span', 'mini-row__title', String(task.title || '未命名待办')));
      const meta = [sourceMeta(task).label, task.deadline || ''].filter(Boolean).join(' · ');
      if (meta) main.append(node('span', 'mini-row__meta', meta));
      row.append(main);
      const stateText = task.overdue ? '已逾期' : task.status === 'candidate' ? '待确认' : '紧急';
      const state = node('span', 'mini-row__state', stateText);
      if (task.overdue) state.classList.add('is-overdue');
      row.append(state);
      row.addEventListener('click', () => openTaskModal(task));
      list.append(row);
    });
  };

  /* ── 待办管理 ───────────────────────────────────────── */

  const matchesFilter = (task) => {
    switch (appState.filter) {
      case 'pending': return task.status === 'candidate';
      case 'open': return task.status === 'open';
      case 'overdue': return !!task.overdue && task.status !== 'done';
      case 'done': return task.status === 'done';
      default: return true;
    }
  };
  const matchesSearch = (task) => {
    const query = appState.search.trim().toLowerCase();
    if (!query) return true;
    const haystack = [
      task.title,
      task.source,
      task.action,
      ...(Array.isArray(task.groups) ? task.groups : []),
    ].filter(Boolean).join(' ').toLowerCase();
    return haystack.includes(query);
  };

  const renderTaskRow = (task) => {
    const row = node('article', 'task-row');
    row.dataset.id = String(task.id);
    const dot = node('span', 'task-row__dot');
    if (task.overdue && task.status !== 'done') dot.classList.add('is-overdue');
    else if (task.status === 'candidate') dot.classList.add('is-candidate');
    else if (task.status === 'done') dot.classList.add('is-done');
    row.append(dot);

    const main = node('div', 'task-row__main');
    main.append(node('span', 'task-row__title', String(task.title || '未命名待办')));
    const meta = node('span', 'task-row__meta');
    meta.append(sourceChip(task));
    if (task.important) meta.append(importantChip());
    if (task.groups && task.groups.length) meta.append(node('span', '', `· ${task.groups[0]}`));
    main.append(meta);
    row.append(main);

    const date = node('span', task.overdue && task.status !== 'done' ? 'task-row__date is-overdue' : 'task-row__date', task.deadline || '没有截止');
    row.append(date);

    const overdue = task.overdue && task.status !== 'done';
    const pill = node('span', `state-pill state-pill--${overdue ? 'overdue' : task.status === 'candidate' ? 'candidate' : task.status === 'done' ? 'done' : 'open'}`, overdue ? '已逾期' : STATUS_LABEL[task.status] || '进行中');
    row.append(pill);

    const actions = node('div', 'task-row__actions');
    const addAction = (label, action, kind) => {
      const button = node('button', kind === 'primary' ? 'mini-btn mini-btn--primary' : 'mini-btn', label);
      button.type = 'button';
      button.disabled = appState.busy;
      button.addEventListener('click', async () => {
        const ok = await taskAction(task, action, label);
        if (ok) button.blur();
      });
      actions.append(button);
    };
    if (task.status === 'candidate') {
      addAction('确认', 'confirm', 'primary');
      addAction('忽略', 'dismiss', 'ghost');
    } else if (task.status === 'open') {
      addAction('完成', 'done', 'primary');
      addAction('忽略', 'dismiss', 'ghost');
    } else if (task.status === 'done') {
      addAction('重开', 'reopen', 'primary');
    }
    const detailButton = node('button', 'mini-btn mini-btn--ghost', '详情');
    detailButton.type = 'button';
    detailButton.addEventListener('click', () => openTaskModal(task));
    actions.append(detailButton);
    row.append(actions);
    return row;
  };

  const renderTasks = () => {
    if (!appState.board) {
      $('task-table').textContent = '';
      $('task-empty').hidden = false;
      $('task-empty').querySelector('p').textContent = '正在读取待办…';
      return;
    }
    const tasks = allTasks(appState.board);
    const counts = {
      all: tasks.length,
      pending: tasks.filter((task) => task.status === 'candidate').length,
      open: tasks.filter((task) => task.status === 'open').length,
      overdue: tasks.filter((task) => task.overdue && task.status !== 'done').length,
      done: tasks.filter((task) => task.status === 'done').length,
    };
    Object.entries(counts).forEach(([key, value]) => { $(`count-${key}`).textContent = String(value); });
    document.querySelectorAll('#task-filters .filter').forEach((button) => {
      button.classList.toggle('is-active', button.dataset.filter === appState.filter);
    });
    const visible = tasks.filter((task) => matchesFilter(task) && matchesSearch(task));
    const table = $('task-table');
    table.textContent = '';
    visible.forEach((task) => table.append(renderTaskRow(task)));
    $('task-empty').hidden = visible.length > 0;
    $('task-empty').querySelector('p').textContent = tasks.length ? '没有符合条件的待办。' : '还没有待办，新的群通知会整理到这里。';
    $('nav-task-count').textContent = String(counts.all);
  };

  /* ── 数据源 ─────────────────────────────────────────── */

  const readerOf = (key) => {
    const collector = appState.health && appState.health.collector;
    if (!collector || !collector.readers) return null;
    return collector.readers[`${key}_reader`] || null;
  };

  const channelCard = ({ key, label, iconName, enabled, running, toggleKey, count, countLabel, note, tone }) => {
    const meta = SOURCE_META[key] || SOURCE_META.manual;
    const card = node('article', 'channel');
    const head = node('div', 'channel__head');
    const iconBox = node('span', 'channel__icon');
    iconBox.style.background = `${meta.color}18`;
    iconBox.style.color = meta.color;
    iconBox.innerHTML = icon(iconName);
    head.append(iconBox, node('b', '', label));
    const state = node('span', `channel__state ${enabled ? 'is-on' : 'is-off'}`, enabled ? '已启用' : '未启用');
    head.append(state);
    card.append(head);
    const countNode = node('p', 'channel__count', String(count));
    countNode.append(node('small', '', countLabel));
    card.append(countNode);
    const noteRow = node('p', 'channel__note');
    noteRow.append(node('i', tone === 'live' ? 'is-live' : tone === 'warn' ? 'is-warn' : ''));
    noteRow.append(node('span', '', note));
    card.append(noteRow);
    const action = !enabled ? 'start' : (running ? 'stop' : 'restart');
    const labels = { start: '启动', stop: '停止', restart: '重启' };
    const actions = node('div', 'channel__actions');
    const toggle = node('button', 'mini-btn', labels[action]);
    toggle.type = 'button';
    toggle.disabled = appState.busy;
    toggle.addEventListener('click', (event) => {
      event.stopPropagation();
      void toggleSource(toggleKey, action, label);
    });
    actions.append(toggle);
    card.append(actions);
    return card;
  };

  const toggleSource = async (key, action, label) => {
    if (appState.busy) return;
    appState.busy = true;
    const labels = { start: '启动', stop: '停止', restart: '重启' };
    toast(`${labels[action] || '操作'}${label}…`);
    try {
      if (action !== 'restart') {
        const saved = await call('settings.save', { [key]: action === 'start' });
        appState.settings = saved;
      }
      const result = await call('collector.restart');
      if (result && result.collector) {
        appState.health = { ...(appState.health || {}), collector: result.collector };
      }
      if (result && result.ok === false) {
        toast(`${label}未启动：${result.collector?.reason || result.error || '未知原因'}`, true);
      } else {
        toast(`${label}已${labels[action] || '操作'}`);
      }
      renderPrefs();
      renderSources();
      renderOverview();
    } catch (error) {
      toast(`${label}操作失败：${error instanceof Error ? error.message : error}`, true);
    } finally {
      appState.busy = false;
      renderSources();
    }
  };

  const renderSources = () => {
    const board = appState.board;
    const settings = appState.settings || {};
    const health = appState.health || {};
    const source = (board && board.source) || {};
    const applied = !!health.migrationApplied || source.kind === 'plugin-active';
    $('source-badge').textContent = applied ? '插件数据' : '只读快照';
    $('source-badge').className = applied ? 'badge badge--green' : 'badge badge--warn';
    $('source-name').textContent = board ? (source.label || '本机群务台') : '正在读取数据源…';
    $('source-meta').textContent = board
      ? `快照 ${fmtTime(source.snapshotAt)}${source.stale ? ' · 已过期' : ' · 最新'}${source.appVersion ? ` · v${source.appVersion}` : ''}`
      : '快照 —';

    const grid = $('channel-grid');
    grid.textContent = '';
    const dingtalkReader = readerOf('dingtalk');
    const wechatReader = readerOf('wechat');
    const chaoxingReader = readerOf('chaoxing');
    const dingtalkCount = Array.isArray(settings.dingtalk_group_whitelist) ? settings.dingtalk_group_whitelist.length : 0;
    const wechatCount = Array.isArray(settings.wechat_group_whitelist) ? settings.wechat_group_whitelist.length : 0;
    const chaoxingCount = Array.isArray(settings.chaoxing_group_whitelist) ? settings.chaoxing_group_whitelist.length : 0;
    const qqCount = Array.isArray(settings.groups) ? settings.groups.length : 0;
    const collector = health.collector || {};

    const channels = [
      {
        key: 'dingtalk', label: '钉钉', iconName: 'inbox', enabled: !!settings.dingtalk_enabled, running: !!(dingtalkReader && dingtalkReader.alive), toggleKey: 'dingtalk_enabled', count: dingtalkCount, countLabel: '个白名单群',
        note: dingtalkReader && dingtalkReader.alive ? '读取器运行中' : settings.dingtalk_enabled ? '等待读取器' : '未启用',
        tone: dingtalkReader && dingtalkReader.alive ? 'live' : settings.dingtalk_enabled ? 'warn' : '',
      },
      {
        key: 'wechat', label: '微信', iconName: 'waves', enabled: !!settings.wechat_enabled, running: !!(wechatReader && wechatReader.alive), toggleKey: 'wechat_enabled', count: wechatCount, countLabel: '个白名单群',
        note: wechatReader && wechatReader.alive ? '本机扫描运行中' : settings.wechat_enabled ? '等待读取器' : '未启用',
        tone: wechatReader && wechatReader.alive ? 'live' : settings.wechat_enabled ? 'warn' : '',
      },
      {
        key: 'chaoxing', label: '学习通', iconName: 'compass', enabled: !!settings.chaoxing_enabled, running: !!(chaoxingReader && chaoxingReader.alive), toggleKey: 'chaoxing_enabled', count: chaoxingCount, countLabel: '个白名单群',
        note: settings.chaoxing_cookie && settings.chaoxing_cookie.has_cookie ? 'Cookie 已保存' : 'Cookie 未保存',
        tone: settings.chaoxing_cookie && settings.chaoxing_cookie.has_cookie ? 'live' : '',
      },
      {
        key: 'qq', label: 'QQ', iconName: 'database', enabled: !!settings.qq_enabled, running: !!collector.onebot, toggleKey: 'qq_enabled', count: qqCount, countLabel: '个订阅群',
        note: collector.onebot ? 'OneBot 已启用' : 'OneBot 未启用',
        tone: collector.onebot ? 'live' : '',
      },
    ];
    channels.forEach((channel) => grid.append(channelCard(channel)));

    const collectorState = $('collector-state');
    const running = !!collector.running;
    collectorState.textContent = running ? '运行中' : '未运行';
    collectorState.className = `state-pill ${running ? 'state-pill--done' : 'state-pill--candidate'}`;
    const startButton = $('collector-start');
    const stopButton = $('collector-stop');
    const restartButton = $('collector-restart');
    if (startButton) startButton.disabled = appState.busy || running;
    if (stopButton) stopButton.disabled = appState.busy || !running;
    if (restartButton) restartButton.disabled = appState.busy;

    const list = $('collector-list');
    list.textContent = '';
    const addRow = (label, value, kind, small) => {
      const row = node('li', 'status-row');
      const dot = node('i', 'status-row__dot');
      if (kind) dot.classList.add(kind);
      row.append(dot, node('span', '', label), node('b', '', value));
      if (small) row.append(node('small', '', small));
      list.append(row);
    };
    const readerEntries = Object.entries(collector.readers || {});
    const aliveReaders = readerEntries.filter(([, reader]) => reader && reader.alive).length;
    addRow('采集器', running ? '运行中' : '已停止', running ? 'is-ok' : 'is-warn', fmtTime(collector.lastTick));
    addRow(
      '读取器',
      readerEntries.length ? `${aliveReaders}/${readerEntries.length} 运行` : '无独立读取器',
      readerEntries.length && aliveReaders === readerEntries.length ? 'is-ok' : 'is-warn',
      readerEntries.length && aliveReaders === readerEntries.length ? '全部正常' : readerEntries.length ? '有读取器未运行' : '',
    );
    addRow('OneBot', collector.onebot ? '已启用' : '未启用', collector.onebot ? 'is-ok' : '');
    const readers = [
      ['dingtalk', '钉钉读取器'],
      ['wechat', '微信读取器'],
      ['chaoxing', '学习通读取器'],
    ];
    [['dingtalk', '钉钉读取器'], ['wechat', '微信读取器'], ['chaoxing', '学习通读取器']].forEach(([key, label]) => {
      const reader = readerOf(key);
      if (!reader) return;
      const failed = Boolean(reader.last_error);
      const state = failed ? '异常' : reader.alive ? '运行中' : '已停止';
      const detail = failed
        ? String(reader.last_error).slice(0, 80)
        : reader.last_read_at ? fmtTime(reader.last_read_at) : (reader.scan_state || '');
      addRow(label, state, failed ? 'is-bad' : reader.alive ? 'is-ok' : 'is-warn', detail);
    });
    if (collector.lastError) addRow('最近错误', String(collector.lastError).slice(0, 60), 'is-bad');
    if (!running && !collector.onebot && !collector.readers) {
      addRow('采集器', '尚未接管', '', '');
    }
  };

  /* ── 偏好 ───────────────────────────────────────────── */

  const groupNameFor = (key, id) => {
    const groups = Array.isArray(appState.groupCatalog && appState.groupCatalog[key])
      ? appState.groupCatalog[key]
      : [];
    const found = groups.find((item) => String(item.id) === String(id));
    const name = found && String(found.name || '').trim();
    return name && name !== '未命名群' ? name : '未命名群';
  };

  const loadGroupCatalog = async () => {
    if (appState.groupCatalogLoading) return;
    appState.groupCatalogLoading = true;
    try {
      const result = await call('groups.detect');
      if (result && result.ok !== false) appState.groupCatalog = result.groups || {};
    } catch (_error) {
      /* 群名是增强信息，失败时保留手动编辑。 */
    } finally {
      appState.groupCatalogLoading = false;
      if (appState.view === 'prefs') renderPrefs();
    }
  };

  const GROUP_FIELDS = [
    ['groups', 'QQ 订阅群', '群号，每行一个'],
    ['dingtalk_group_whitelist', '钉钉白名单群', '群号，每行一个'],
    ['wechat_group_whitelist', '微信白名单群', '群名/ID，每行一个'],
    ['chaoxing_group_whitelist', '学习通白名单群', '群名，每行一个'],
  ];

  const prefRow = (key, label, hint, checked) => {
    const row = node('label', 'pref-row');
    const main = node('span', 'pref-row__main');
    main.append(node('b', '', label), node('small', '', hint));
    row.append(main);
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.className = 'switch';
    input.checked = !!checked;
    input.dataset.key = key;
    input.setAttribute('aria-label', label);
    input.addEventListener('change', updateDirty);
    row.append(input);
    return row;
  };

  const prefValues = () => {
    const values = {};
    document.querySelectorAll('#view-prefs .switch:not([data-ai-setting])').forEach((input) => { values[input.dataset.key] = input.checked; });
    values.deadline_morning = $('pref-morning').value.trim();
    values.quiet_hours = $('pref-quiet').value.trim();
    document.querySelectorAll('#view-prefs [data-group-key]').forEach((area) => {
      values[area.dataset.groupKey] = area.value.split('\n').map((item) => item.trim()).filter(Boolean);
    });
    return values;
  };

  const updateDirty = () => {
    if (!appState.settings) {
      appState.pendingPrefs = {};
      $('pref-dirty').hidden = true;
      $('pref-save').disabled = true;
      return;
    }
    const settings = appState.settings || {};
    const current = prefValues();
    const changed = {};
    Object.keys(current).forEach((key) => {
      const before = settings[key];
      if (typeof current[key] === 'boolean') {
        if (!!before !== current[key]) changed[key] = current[key];
      } else if (Array.isArray(current[key])) {
        const previous = Array.isArray(before) ? before : [];
        if (previous.join('\n') !== current[key].join('\n')) changed[key] = current[key];
      } else if (String(before ?? '') !== current[key]) {
        changed[key] = current[key];
      }
    });
    const catchupDays = Number($('pref-catchup-days').value);
    if (Number.isInteger(catchupDays) && catchupDays >= 1 && catchupDays <= 30) {
      const hours = catchupDays * 24;
      if (Number(settings.catchup_hours || 24) !== hours) changed.catchup_hours = hours;
    }
    appState.pendingPrefs = changed;
    const count = Object.keys(changed).length;
    $('pref-dirty').hidden = count === 0;
    $('pref-save').disabled = count === 0 || appState.busy;
  };

  const aiFormValues = () => ({
    ai_enabled: $('ai-enabled').checked,
    ai_provider: $('ai-provider').value,
    ai_model: $('ai-model').value.trim(),
    ai_endpoint: $('ai-endpoint').value.trim(),
    ai_timeout: Number($('ai-timeout').value),
  });

  const setAIFormValues = (values) => {
    $('ai-enabled').checked = !!values.ai_enabled;
    $('ai-provider').value = values.ai_provider;
    $('ai-model').value = values.ai_model;
    $('ai-endpoint').value = values.ai_endpoint;
    $('ai-timeout').value = String(values.ai_timeout);
  };

  const setAIMessage = (text, kind = '') => {
    const box = $('ai-message');
    box.textContent = text || '';
    box.classList.toggle('is-ok', kind === 'ok');
    box.classList.toggle('is-bad', kind === 'bad');
  };

  const updateAIProviderHint = () => {
    const ai = (appState.settings && appState.settings.ai) || {};
    const providers = Array.isArray(ai.providers) ? ai.providers : [];
    const provider = providers.find((item) => String(item.id) === $('ai-provider').value);
    $('ai-provider-hint').textContent = provider && provider.hint ? provider.hint : '';
  };

  const updateAIKeyState = () => {
    const ai = (appState.settings && appState.settings.ai) || {};
    const endpoint = $('ai-endpoint').value.trim();
    const binding = keyBindingState(ai, endpoint);
    $('ai-key-state').textContent = binding.label;
    $('ai-key-state').title = ai.hasKey && ai.keyEndpoint
      ? `密钥绑定端点：${ai.keyEndpoint}`
      : '';
    if (binding.status === 'unbound' || binding.status === 'mismatch') {
      setAIMessage('已保存的 API Key 未绑定当前端点，不会发送到该端点；请重新填写 API Key。', 'bad');
    }
  };

  const updateAIDirty = () => {
    const dirty = !!appState.aiBaseline && aiSettingsChanged(appState.aiBaseline, aiFormValues());
    $('ai-save').disabled = !dirty || appState.aiBusy || appState.busy;
  };

  const renderAISettings = () => {
    const settings = appState.settings || {};
    const ai = settings.ai || {};
    const preserve = !!appState.aiBaseline && aiSettingsChanged(appState.aiBaseline, aiFormValues());
    const values = preserve ? aiFormValues() : readAISettings(settings);
    const providers = Array.isArray(ai.providers) ? ai.providers : [];
    const select = $('ai-provider');
    select.textContent = '';
    providers.filter((item) => item.id !== 'off').forEach((provider) => {
      const option = document.createElement('option');
      option.value = String(provider.id);
      option.textContent = String(provider.name || provider.id);
      select.append(option);
    });
    if (!providers.length) {
      const option = document.createElement('option');
      option.value = values.ai_provider;
      option.textContent = values.ai_provider;
      select.append(option);
    }
    setAIFormValues(values);
    appState.aiBaseline = readAISettings(settings);
    $('ai-state-pill').textContent = values.ai_enabled ? '已开启' : '已关闭';
    $('ai-state-pill').className = values.ai_enabled ? 'state-pill state-pill--open' : 'state-pill';
    updateAIKeyState();
    $('ai-privacy').textContent = ai.privacy || '开启后，待办内容会发送到你配置的 LLM 端点；API Key 只保存在本机。';
    $('ai-migrate').hidden = !(ai.legacyKeyAvailable && !ai.hasKey);
    if (ai.platform === 'unsupported') {
      setAIMessage('当前平台不支持 DPAPI，不能保存云 API Key；仍可测试无需密钥的本机端点。', 'bad');
    } else if (ai.storageError) {
      setAIMessage(ai.storageError, 'bad');
    }
    updateAIProviderHint();
    updateAIDirty();
  };

  const setAIBusy = (busy) => {
    appState.aiBusy = busy;
    ['ai-save', 'ai-save-key', 'ai-test', 'ai-migrate'].forEach((id) => { $(id).disabled = busy; });
    ['ai-enabled', 'ai-provider', 'ai-model', 'ai-endpoint', 'ai-timeout', 'ai-api-key'].forEach((id) => { $(id).disabled = busy; });
    updateAIDirty();
  };

  const saveAISettings = async () => {
    if (appState.aiBusy || appState.busy) return;
    const validation = validateAISettings(
      aiFormValues(),
      (appState.settings && appState.settings.ai && appState.settings.ai.providers) || [],
    );
    if (!validation.ok) {
      setAIMessage(Object.values(validation.errors)[0] || 'AI 设置填写不正确', 'bad');
      return;
    }
    setAIBusy(true);
    setAIMessage('正在保存 AI 设置…');
    try {
      const result = await call('ai.save', validation.values);
      appState.settings = result;
      appState.aiBaseline = readAISettings(result);
      try { publishAISettingsChanged(window.localStorage, result); } catch (_) { /* 同步失败不影响已保存设置 */ }
      renderAISettings();
      setAIMessage('AI 设置已保存；不会重启采集器。', 'ok');
    } catch (error) {
      setAIMessage(`保存失败：${error instanceof Error ? error.message : error}`, 'bad');
    } finally {
      setAIBusy(false);
    }
  };

  const saveAIKey = async () => {
    if (appState.aiBusy || appState.busy) return;
    const apiKey = $('ai-api-key').value.trim();
    if (!apiKey) {
      setAIMessage('请先填写 API Key；留空不会清除已保存密钥。', 'bad');
      return;
    }
    setAIBusy(true);
    setAIMessage('正在加密保存 API Key…');
    try {
      const values = aiFormValues();
      const result = await call('ai.key', {
        apiKey,
        provider: values.ai_provider,
        endpoint: values.ai_endpoint,
      });
      appState.settings = result;
      $('ai-api-key').value = '';
      appState.aiBaseline = readAISettings(result);
      renderAISettings();
      setAIMessage('API Key 已加密保存，页面只保留尾号。', 'ok');
    } catch (error) {
      setAIMessage(`密钥保存失败：${error instanceof Error ? error.message : error}`, 'bad');
    } finally {
      setAIBusy(false);
    }
  };

  const testAIConnection = async () => {
    if (appState.aiBusy || appState.busy) return;
    const validation = validateAISettings(
      aiFormValues(),
      (appState.settings && appState.settings.ai && appState.settings.ai.providers) || [],
    );
    if (!validation.ok) {
      setAIMessage(Object.values(validation.errors)[0] || 'AI 设置填写不正确', 'bad');
      return;
    }
    const payload = { ...validation.values };
    const apiKey = $('ai-api-key').value.trim();
    if (apiKey) payload.apiKey = apiKey;
    setAIBusy(true);
    setAIMessage('正在测试连接；只发送固定测试短句，不发送待办内容…');
    try {
      const result = await call('ai.test', payload);
      if (result && result.ok) {
        const reply = result.reply ? ` · ${result.reply}` : '';
        setAIMessage(`连接成功 · ${result.model || ''} · ${result.seconds ?? 0} 秒${reply}`, 'ok');
      } else {
        setAIMessage(`连接失败：${(result && result.error) || '未知错误'}`, 'bad');
      }
    } catch (error) {
      setAIMessage(`连接失败：${error instanceof Error ? error.message : error}`, 'bad');
    } finally {
      setAIBusy(false);
    }
  };

  const migrateAIKey = async () => {
    if (appState.aiBusy || appState.busy) return;
    setAIBusy(true);
    setAIMessage('正在检查旧 Key；仅在插件密钥库为空时复制…');
    try {
      const result = await call('ai.migrate');
      appState.settings = result;
      appState.aiBaseline = readAISettings(result);
      renderAISettings();
      const migration = result.migration || {};
      if (migration.migrated) setAIMessage('旧 Key 已复制到插件密钥库；旧 .env 未修改。', 'ok');
      else if (migration.reason === 'already_configured') setAIMessage('插件密钥库已有 Key，未覆盖现有配置。', 'ok');
      else if (migration.reason === 'no_legacy_key') setAIMessage('旧 .env 中没有可迁移的 LLM Key。');
      else setAIMessage(`迁移失败：${migration.error || '未知错误'}`, 'bad');
    } catch (error) {
      setAIMessage(`迁移失败：${error instanceof Error ? error.message : error}`, 'bad');
    } finally {
      setAIBusy(false);
    }
  };

  const renderPrefs = () => {
    const settings = appState.settings || {};
    const sources = $('pref-sources');
    sources.textContent = '';
    sources.append(
      prefRow('dingtalk_enabled', '钉钉采集', '读取白名单群的钉钉通知', settings.dingtalk_enabled),
      prefRow('wechat_enabled', '微信采集', '扫描本机微信数据库中的白名单群', settings.wechat_enabled),
      prefRow('qq_enabled', 'QQ 采集', '读取 QQ 订阅群的 OneBot 通知', settings.qq_enabled),
      prefRow('chaoxing_enabled', '学习通采集', '读取学习通课程与作业通知', settings.chaoxing_enabled),
    );
    const vine = $('pref-vine');
    vine.textContent = '';
    vine.append(
      prefRow('vine_entry_visible', '显示藤蔓入口', '关闭后可从灯笼鱼菜单、右上角热区或这里重新打开', settings.vine_entry_visible),
      prefRow('vine_peek_on_overdue', '收起时，新逾期让藤尖探头提醒', '默认关闭；藤尖探头约 2.6 秒后缩回', settings.vine_peek_on_overdue),
    );
    const reminders = $('pref-reminders');
    reminders.textContent = '';
    reminders.append(
      prefRow('deadline_reminders_enabled', '截止提醒', '在截止时间前提醒你', settings.deadline_reminders_enabled),
      prefRow('lab_rules', '实验规则', '启用实验性的整理规则', settings.lab_rules),
    );
    const catchup = $('pref-catchup');
    catchup.textContent = '';
    catchup.append(
      prefRow('catchup_enabled', '启用历史回填', '保存并应用后，把最近 N 天的消息重新扫描一遍', settings.catchup_enabled),
    );
    $('pref-catchup-days').value = String(Math.max(1, Math.min(30, Math.round(Number(settings.catchup_hours || 24) / 24))));
    $('pref-morning').value = settings.deadline_morning || '07:30';
    $('pref-quiet').value = settings.quiet_hours || '';
    const whitelist = $('pref-whitelist');
    whitelist.textContent = '';
    GROUP_FIELDS.forEach(([key, label, hint]) => {
      const field = node('section', 'group-field');
      field.append(node('span', 'group-field__title', label));
      const selected = node('div', 'group-field__selected');
      const ids = Array.isArray(settings[key]) ? settings[key] : [];
      if (!appState.groupCatalog) {
        selected.append(node('span', 'group-field__empty', '正在识别群名…'));
      } else if (!ids.length) {
        selected.append(node('span', 'group-field__empty', '尚未选择群'));
      } else {
        ids.forEach((id) => selected.append(node('span', 'group-chip', groupNameFor(key, id))));
      }
      field.append(selected);
      const advanced = node('details', 'group-field__advanced');
      advanced.append(node('summary', '', '手动编辑群 ID'));
      const area = document.createElement('textarea');
      area.className = 'group-field__input';
      area.rows = 3;
      area.dataset.groupKey = key;
      area.value = (Array.isArray(settings[key]) ? settings[key] : []).join('\n');
      area.placeholder = '每行一个';
      area.addEventListener('input', updateDirty);
      advanced.append(area, node('small', 'group-field__hint', hint));
      field.append(advanced);
      whitelist.append(field);
    });
    renderAISettings();
    updateDirty();
  };

  const savePrefs = async () => {
    if (appState.busy || !Object.keys(appState.pendingPrefs).length) return;
    const payload = { ...appState.pendingPrefs };
    const catchupDays = Number($('pref-catchup-days').value);
    if (!Number.isInteger(catchupDays) || catchupDays < 1 || catchupDays > 30) {
      toast('回填天数需要是 1 到 30 的整数', true);
      return;
    }
    if (Number(appState.settings?.catchup_hours || 24) !== catchupDays * 24) {
      payload.catchup_hours = catchupDays * 24;
    }
    if (!/^\d{2}:\d{2}$/.test(payload.deadline_morning || '07:30')) {
      toast('提醒时间需要 HH:MM 格式', true);
      return;
    }
    if (payload.quiet_hours && !/^\d{2}:\d{2}-\d{2}:\d{2}$/.test(payload.quiet_hours)) {
      toast('免打扰需要 HH:MM-HH:MM 格式', true);
      return;
    }
    appState.busy = true;
    appState.settingsGeneration += 1;
    $('pref-save').disabled = true;
    try {
      const result = await call('settings.save', payload);
      appState.settings = result;
      try {
        publishVineSettingsChanged(window.localStorage, result);
      } catch (_) { /* 存储事件不可用时仍通过 window.open 同步藤蔓。 */ }
      if (!shouldRestartCollector(payload)) {
        toast(isVineOnlySettingsChange(payload) ? '藤蔓设置已保存' : '偏好已保存');
      } else {
        try {
          const restarted = await call('collector.restart');
          if (restarted && restarted.collector) {
            appState.health = { ...(appState.health || {}), collector: restarted.collector };
          }
          if (restarted && restarted.ok === false) {
            toast(`偏好已保存；采集未启动：${restarted.collector?.reason || restarted.error || '未知原因'}`, true);
          } else {
            toast('偏好已保存，采集已重启');
          }
        } catch (error) {
          toast(`偏好已保存，但重启采集失败：${error instanceof Error ? error.message : error}`, true);
        }
      }
      if (shouldNotifyVine(payload)) {
        try {
          await invoke('plugin_rpc', { token, method: 'window.open', params: { windowId: 'vine' } });
        } catch (error) {
          toast(`设置已保存，但藤蔓窗口未能同步：${error instanceof Error ? error.message : error}`, true);
        }
      }
      renderPrefs();
      renderSources();
      renderOverview();
    } catch (error) {
      toast(`保存失败：${error instanceof Error ? error.message : error}`, true);
    } finally {
      appState.busy = false;
      updateDirty();
    }
  };

  /* ── 迁移 ───────────────────────────────────────────── */

  const renderPairs = (target, rows) => {
    target.textContent = '';
    rows.forEach(([key, value]) => {
      target.append(node('dt', '', key), node('dd', '', safe(value)));
    });
  };

  const setMigrationMessage = (text, kind = '') => {
    const box = $('migration-message');
    box.textContent = text;
    box.classList.toggle('is-ok', kind === 'ok');
    box.classList.toggle('is-bad', kind === 'bad');
  };

  const renderMigration = () => {
    const status = appState.migration || {};
    const applied = !!status.applied;
    const hasRun = !!status.hasRun || !!appState.lastRun || applied;
    const preflightDone = appState.preflightDone || hasRun || applied;
    $('migration-badge').textContent = applied ? '已迁移' : hasRun ? '已演练' : '未迁移';
    $('migration-badge').className = applied ? 'badge badge--green' : hasRun ? 'badge' : 'badge badge--warn';
    $('migration-title').textContent = applied ? '插件数据目录是当前源' : '让插件接管本机数据';
    $('migration-sub').textContent = applied
      ? '旧安装保持冻结，可随时回滚；新数据不会被自动合并。'
      : '只复制本机数据；旧安装保持原样，可回滚。';

    const steps = { preflight: preflightDone, run: hasRun, apply: applied };
    let currentFound = false;
    document.querySelectorAll('#migration-stepper .step').forEach((step) => {
      const key = step.dataset.step;
      step.classList.toggle('is-done', !!steps[key]);
      const isCurrent = !steps[key] && !currentFound;
      if (isCurrent) currentFound = true;
      step.classList.toggle('is-current', isCurrent);
    });

    const applyButton = $('migration-apply');
    applyButton.disabled = applied || appState.busy;
    applyButton.textContent = applied ? '已正式迁移' : '正式迁移…';
    $('migration-rollback').disabled = appState.busy || (!applied && !hasRun);
    $('migration-preflight').disabled = appState.busy;
    $('migration-run').disabled = appState.busy;
    $('migration-status').disabled = appState.busy;

    const details = $('migration-details');
    if (status.hasRun || applied) {
      const counts = status.counts || {};
      const checks = status.checks || {};
      const activeLabel = status.active === 'migrated' ? '插件数据副本' : status.active === 'baseline' ? '旧快照' : '—';
      renderPairs(details, [
        ['状态', status.state === 'applied' ? '已正式迁移' : status.state || (applied ? '已迁移' : '已演练')],
        ['活动数据', activeLabel],
        ['最近演练', status.runId || '—'],
        ['待办总数', counts.total ?? '—'],
        ['旧库未变', checks.legacyUnchanged === true ? '是' : checks.legacyUnchanged === false ? '否' : '—'],
        ['合并', checks.merged ? '是' : '否'],
        ['说明', status.note || status.error || '—'],
      ]);
      $('migration-details-wrap').hidden = false;
    } else {
      details.textContent = '';
      $('migration-details-wrap').hidden = true;
    }
  };

  const loadMigrationStatus = async () => {
    appState.busy = true;
    setMigrationMessage('正在读取迁移状态…');
    renderMigration();
    try {
      appState.migration = await call('migration.status');
      appState.migrationLoaded = true;
      setMigrationMessage(appState.migration.applied
        ? '当前使用插件数据目录（已正式迁移）。'
        : appState.migration.hasRun ? '已读取最近一次迁移记录。' : '还没有迁移演练记录。', appState.migration.applied ? 'ok' : '');
      renderMigration();
    } catch (error) {
      setMigrationMessage(`读取状态失败：${error instanceof Error ? error.message : error}`, 'bad');
    } finally {
      appState.busy = false;
      renderMigration();
    }
  };

  const runPreflight = async () => {
    appState.busy = true;
    setMigrationMessage('正在预检…');
    renderMigration();
    try {
      const pre = await call('migration.preflight');
      appState.preflightDone = true;
      appState.migration = { ...(appState.migration || {}), applied: !!pre.applied };
      const counts = pre.counts || {};
      const byStatus = counts.byStatus || {};
      renderPairs($('migration-details'), [
        ['可运行', pre.canRun ? '是' : '否'],
        ['源', (pre.source && pre.source.installName) || '旧群务台'],
        ['旧程序版本', (pre.source && pre.source.appVersion) || '—'],
        ['待办总数', counts.total ?? '—'],
        ['待确认', byStatus.candidate ?? 0],
        ['未完成', byStatus.open ?? 0],
        ['已完成', byStatus.done ?? 0],
        ['媒体文件', pre.blobs ?? 0],
        ['磁盘可用', fmtBytes(pre.disk && pre.disk.freeBytes)],
        ['预计需要', fmtBytes(pre.disk && pre.disk.estimatedNeedBytes)],
        ['旧服务 8765/8766', JSON.stringify(pre.legacyPorts || { '8766': !!pre.legacyPortListening })],
        ['已正式迁移', pre.applied ? '是（插件数据为当前源）' : '否'],
        ['可正式迁移', pre.applied ? '不需要（已完成）' : (pre.canApply ? '是（旧服务已停止）' : '否（需先停止旧服务）')],
        ['说明', pre.note || pre.error || ''],
      ]);
      $('migration-details-wrap').hidden = false;
      setMigrationMessage(pre.applied ? '已正式迁移：插件数据目录是当前源。' : pre.canRun ? '预检通过，可以开始演练。' : (pre.error || '预检未通过。'), pre.canRun || pre.applied ? 'ok' : 'bad');
    } catch (error) {
      setMigrationMessage(`预检失败：${error instanceof Error ? error.message : error}`, 'bad');
    } finally {
      appState.busy = false;
      renderMigration();
    }
  };

  const runMigration = async () => {
    appState.busy = true;
    setMigrationMessage('演练中：复制、校验、启动沙箱、回滚…');
    renderMigration();
    try {
      const result = await call('migration.run');
      appState.lastRun = result;
      appState.preflightDone = true;
      const baseline = (result.baseline && result.baseline.counts) || {};
      const migrated = (result.migrated && result.migrated.counts) || {};
      const checks = result.checks || {};
      const baselineBlobs = result.baseline && result.baseline.blobs;
      const migratedBlobs = result.migrated && result.migrated.blobs;
      const sandboxM = (result.sandbox && result.sandbox.migrated && result.sandbox.migrated.stats) || {};
      const sandboxB = (result.sandbox && result.sandbox.baseline && result.sandbox.baseline.stats) || {};
      renderPairs($('migration-details'), [
        ['状态', result.state === 'passed' ? '通过' : (result.state || '未运行')],
        ['活动数据', result.active === 'migrated' ? '迁移副本' : result.active === 'baseline' ? '旧快照' : '未设置'],
        ['演练编号', result.runId || '—'],
        ['待办（旧/迁移）', `${baseline.total ?? '—'} / ${migrated.total ?? '—'}`],
        ['最大 ID（旧/迁移）', `${baseline.maxId ?? '—'} / ${migrated.maxId ?? '—'}`],
        ['媒体（旧/迁移）', `${baselineBlobs ?? '—'} / ${migratedBlobs ?? '—'}`],
        ['旧库未变', checks.legacyUnchanged === true ? '是' : checks.legacyUnchanged === false ? '否（旧服务仍在运行）' : '未知'],
        ['新数据保留', checks.newDataPreserved ? '是' : '—'],
        ['合并', checks.merged ? '是' : '否'],
        ['沙箱看板（迁移/旧）', `${sandboxM.total ?? '—'} / ${sandboxB.total ?? '—'}`],
        ['说明', result.note || result.error || ''],
      ]);
      $('migration-details-wrap').hidden = false;
      setMigrationMessage('演练完成，已回滚到旧快照；迁移副本保留但不合并。', 'ok');
      appState.migration = { ...(appState.migration || {}), hasRun: true, applied: false, state: result.state, active: result.active, runId: result.runId, checks, counts: migrated };
    } catch (error) {
      setMigrationMessage(`演练失败：${error instanceof Error ? error.message : error}`, 'bad');
    } finally {
      appState.busy = false;
      renderMigration();
    }
  };

  const applyMigration = async () => {
    appState.busy = true;
    setMigrationMessage('正式迁移中：冷快照、校验、沙箱启动…');
    renderMigration();
    try {
      const pre = await call('migration.preflight');
      if (pre.applied) {
        setMigrationMessage('已经正式迁移，无需重复执行。', 'ok');
        return;
      }
      if (!pre.canApply) {
        setMigrationMessage(pre.error || '旧服务仍在运行或磁盘不足，不能正式迁移。', 'bad');
        return;
      }
      const result = await call('migration.apply', { confirm: 'MIGRATE' });
      appState.lastApply = result;
      appState.migrationLoaded = false;
      const counts = result.counts || {};
      const activeData = result.activeData || {};
      const checks = result.checks || {};
      const sandbox = (activeData.sandbox && activeData.sandbox.stats) || {};
      renderPairs($('migration-details'), [
        ['状态', result.state === 'applied' ? '已正式迁移' : (result.state || '未运行')],
        ['活动数据', result.active || '—'],
        ['迁移编号', result.runId || '—'],
        ['待办总数', counts.total ?? '—'],
        ['最大 ID', counts.maxId ?? '—'],
        ['媒体文件', result.blobs ?? '—'],
        ['沙箱看板', sandbox.total ?? '—'],
        ['旧库未变', checks.legacyUnchanged ? '是' : '—'],
        ['旧服务已停', checks.legacyStopped ? '是' : '—'],
        ['合并', checks.merged ? '是' : '否'],
        ['插件数据路径', activeData.path || '—'],
        ['说明', result.note || result.error || ''],
      ]);
      $('migration-details-wrap').hidden = false;
      setMigrationMessage('正式迁移完成：插件数据目录已成为唯一新源。', 'ok');
      appState.migration = await call('migration.status').catch(() => ({ hasRun: true, applied: true, active: 'migrated', state: 'applied', runId: result.runId, counts, checks }));
      appState.migrationLoaded = true;
      await loadAll(false);
    } catch (error) {
      setMigrationMessage(`正式迁移失败：${error instanceof Error ? error.message : error}`, 'bad');
    } finally {
      appState.busy = false;
      renderMigration();
    }
  };

  const rollbackMigration = async () => {
    appState.busy = true;
    setMigrationMessage('正在回滚到旧快照…');
    renderMigration();
    try {
      const result = await call('migration.rollback');
      if (result.restartLegacy) {
        setMigrationMessage('已回滚到旧数据源；请重新启动旧群务台服务。', 'ok');
      } else {
        setMigrationMessage('已回滚到旧快照，新数据仍保留在插件目录。', 'ok');
      }
      appState.migrationLoaded = false;
      appState.migration = await call('migration.status').catch(() => null);
      appState.migrationLoaded = true;
      await loadAll(false);
    } catch (error) {
      setMigrationMessage(`回滚失败：${error instanceof Error ? error.message : error}`, 'bad');
    } finally {
      appState.busy = false;
      renderMigration();
    }
  };

  /* ── 弹窗 ───────────────────────────────────────────── */

  const closeModal = () => {
    $('modal-scrim').classList.remove('is-open');
    $('modal').classList.remove('is-open');
    $('modal').setAttribute('aria-hidden', 'true');
    clearTimeout(appState.closeTimer);
    const target = appState.lastFocus;
    appState.lastFocus = null;
    if (target && document.contains(target)) setTimeout(() => target.focus({ preventScroll: true }), 30);
  };

  const openModal = (badge, build) => {
    appState.lastFocus = document.activeElement;
    $('modal-badge').textContent = badge;
    $('modal-badge').className = 'badge';
    const body = $('modal-body');
    body.textContent = '';
    build(body);
    $('modal-scrim').classList.add('is-open');
    $('modal').classList.add('is-open');
    $('modal').setAttribute('aria-hidden', 'false');
    setTimeout(() => {
      const target = $('modal').querySelector('.modal__input')
        || $('modal').querySelector('.button--primary')
        || $('modal').querySelector('button');
      if (target) target.focus();
    }, 40);
  };

  const modalMeta = (body, rows) => {
    const list = node('dl', 'modal__meta');
    rows.forEach(([key, value]) => {
      list.append(node('dt', '', key), node('dd', '', safe(value)));
    });
    body.append(list);
  };

  const openTaskModal = (task) => {
    openModal(STATUS_LABEL[task.status] || '待办', (body) => {
      const title = node('h2', 'modal__title', String(task.title || '未命名待办'));
      title.id = 'modal-title';
      body.append(title, node('p', 'modal__source', sourceMeta(task).full));
      if (task.important) {
        const flags = node('p', 'modal__flags');
        flags.append(importantChip());
        body.append(flags);
      }
      const block = node('section', 'modal__block');
      block.append(node('h4', '', '要做的事'));
      block.append(node('p', '', task.action ? String(task.action) : '没有额外说明，按标题处理就好。'));
      body.append(block);
      const rows = [
        ['截止', task.deadline || '没有截止时间'],
        ['状态', `${STATUS_LABEL[task.status] || '进行中'}${task.overdue && task.status !== 'done' ? ' · 已逾期' : ''}`],
      ];
      if (task.important) rows.push(['重要', '已标记为重要，完成前需要输入确认短语']);
      if (task.status === 'candidate' && typeof task.confidence === 'number') rows.push(['置信度', `${Math.round(task.confidence * 100)}%`]);
      if (Array.isArray(task.groups) && task.groups.length) rows.push(['分组', task.groups.join(' · ')]);
      if (Number(task.media) > 0) rows.push(['图片', `${Number(task.media)} 张`]);
      modalMeta(body, rows);
      if (!appState.board || !appState.board.writable) {
        body.append(node('p', 'modal__copy', '当前是只读快照，操作不可用。'));
        return;
      }
      const actions = node('div', 'modal__actions');
      const add = (label, action, kind) => {
        const button = node('button', `button button--${kind}`, label);
        button.type = 'button';
        button.disabled = appState.busy;
        button.addEventListener('click', async () => {
          const ok = await taskAction(task, action, label, { fromModal: true });
          if (ok) closeModal();
        });
        actions.append(button);
      };
      if (task.status === 'candidate') {
        add('确认加入待办', 'confirm', 'primary');
        add('忽略', 'dismiss', 'ghost');
      } else if (task.status === 'open') {
        add('标记完成', 'done', 'primary');
        add('忽略', 'dismiss', 'ghost');
      } else if (task.status === 'done') {
        add('重新打开', 'reopen', 'primary');
      }
      if (actions.childNodes.length) body.append(actions);
    });
  };

  const confirmMigration = (kind) => {
    const isApply = kind === 'apply';
    openModal(isApply ? '正式迁移' : '回滚', (body) => {
      const title = node('h2', 'modal__title', isApply ? '确认正式迁移' : '确认回滚到旧快照');
      title.id = 'modal-title';
      body.append(title);
      body.append(node('p', 'modal__copy', isApply
        ? '正式迁移会把旧数据冷复制为插件唯一数据源。旧安装保持原样，可回滚。'
        : '回滚只会把读取源切回旧快照；插件目录中的新数据会保留，不会自动合并。'));
      body.append(node('p', 'modal__warn', isApply
        ? '请确认旧群务台已经停止；输入 MIGRATE 才会继续。'
        : '如果旧服务需要恢复，回滚后请重新启动旧群务台。'));
      let input = null;
      if (isApply) {
        input = document.createElement('input');
        input.className = 'modal__input';
        input.type = 'text';
        input.placeholder = 'MIGRATE';
        input.autocomplete = 'off';
        input.setAttribute('aria-label', '输入 MIGRATE 确认正式迁移');
        body.append(input);
      }
      const actions = node('div', 'modal__actions');
      const cancel = node('button', 'button button--ghost', '取消');
      cancel.type = 'button';
      cancel.addEventListener('click', closeModal);
      const confirm = node('button', `button ${isApply ? 'button--primary' : 'button--danger'}`, isApply ? '确认正式迁移' : '确认回滚');
      confirm.type = 'button';
      confirm.addEventListener('click', () => {
        if (isApply && (!input || input.value.trim() !== 'MIGRATE')) {
          toast('请输入 MIGRATE 后再继续', true);
          if (input) input.focus();
          return;
        }
        closeModal();
        void (isApply ? applyMigration() : rollbackMigration());
      });
      actions.append(cancel, confirm);
      body.append(actions);
    });
  };

  /* ── 任务动作与加载 ─────────────────────────────────── */

  const setTaskButtonsBusy = (busy) => {
    document.querySelectorAll('#view-tasks .mini-btn, #view-overview .mini-row, #modal .button').forEach((button) => {
      if (busy) button.setAttribute('disabled', 'disabled');
      else button.removeAttribute('disabled');
    });
  };

  /** 打开分级确认：只按当前这一条判定，重要任务要求精确短语，否则勾选即可。 */
  const openTaskConfirm = (task, action, label, fromModal = false) => {
    if (appState.busy || !appState.board || !appState.board.writable) return false;
    const current = taskById(task.id) || task;
    const { plan } = batchConfirmPlan({ task: current, action, batch: [current] });
    const opened = confirmDialog.open(plan);
    appState.pendingConfirm = opened ? { taskId: current.id, action, label, fromModal } : null;
    return opened;
  };

  /** 弹层里点了确认：提交瞬间再按最新看板预检一次，不通过就一个请求都不发。 */
  const runConfirmedTaskAction = async (input) => {
    const pending = appState.pendingConfirm;
    appState.pendingConfirm = null;
    if (!pending) return;
    const task = taskById(pending.taskId);
    if (!task) return;
    const ok = await taskAction(task, pending.action, pending.label, { input, fromModal: pending.fromModal });
    if (ok && pending.fromModal) closeModal();
  };

  const taskAction = async (task, action, label, { input = null, fromModal = false } = {}) => {
    if (appState.busy || !appState.board || !appState.board.writable) return false;
    const current = taskById(task.id) || task;
    const confirmed = needsConfirm(action);
    // 完成与删除没有确认输入就不执行：列表与详情入口都只能先弹确认弹层。
    // 管理页保持单条语义：只预检当前这一条，不把重复消息拉进来。
    const prepared = confirmed
      ? confirmedRequests({ task: current, action, input: input || {}, batch: [current] })
      : null;
    if (confirmed && (!prepared.ready || !prepared.requests.length)) {
      openTaskConfirm(current, action, label, fromModal);
      return false;
    }
    appState.busy = true;
    setTaskButtonsBusy(true);
    confirmDialog.sync();
    toast(`${label}…`);
    try {
      let result = null;
      if (confirmed) {
        const outcome = await runConfirmedAction({
          call,
          task: current,
          action,
          input,
          batch: [current],
        });
        if (!outcome.sent) {
          // 提交瞬间这条任务变成了重要：重新确认，不发任何请求。
          appState.busy = false;
          setTaskButtonsBusy(false);
          toast('需要重新确认', true);
          openTaskConfirm(current, action, label, fromModal);
          return false;
        }
        result = outcome.result;
      } else {
        result = await call('tasks.action', actionPayload(current.id, action));
      }
      if (result && result.ok === false) throw result;
      if (result && result.board) appState.board = result.board;
      else appState.board = await call('tasks.list');
      renderOverview();
      renderTasks();
      renderSources();
      toast(`已${label}`);
      return true;
    } catch (error) {
      toast(`${label}失败：${actionErrorText(error, { action })}`, true);
      try {
        appState.board = await call('tasks.list');
        renderOverview();
        renderTasks();
      } catch (_) { /* 保留原列表 */ }
      return false;
    } finally {
      appState.busy = false;
      setTaskButtonsBusy(false);
      confirmDialog.sync();
    }
  };

  const renderHealth = () => {
    const grid = $('health-grid');
    if (!grid) return;
    const collector = (appState.health && appState.health.collector) || {};
    const qq = appState.qqStatus || {};
    const reader = (key) => {
      const readers = collector.readers || {};
      return readers[`${key}_reader`] || null;
    };
    const readerState = (key, label) => {
      const item = reader(key);
      if (!item) return { label, value: '未启用', tone: 'is-warn', detail: '没有读取器实例' };
      if (item.last_error) return { label, value: '异常', tone: 'is-bad', detail: String(item.last_error).slice(0, 70) };
      return item.alive
        ? { label, value: '运行中', tone: 'is-ok', detail: item.last_read_at ? `最近 ${fmtTime(item.last_read_at)}` : (item.scan_state || '') }
        : { label, value: '已停止', tone: 'is-warn', detail: '可在数据源单独启动' };
    };
    const items = [
      {
        label: 'NapCat',
        value: !qq.installed ? '未安装' : qq.running ? '运行中' : '已安装 · 未运行',
        tone: !qq.installed ? 'is-bad' : qq.running ? 'is-ok' : 'is-warn',
        detail: qq.installed ? (qq.qrAvailable ? '二维码可用' : '暂无二维码') : '可在一键接入中安装',
      },
      {
        label: '采集器',
        value: collector.running ? '运行中' : '已停止',
        tone: collector.running ? 'is-ok' : 'is-warn',
        detail: collector.lastError ? String(collector.lastError).slice(0, 70) : '',
      },
      {
        label: 'QQ / OneBot',
        value: collector.onebot ? '已启用' : '未启用',
        tone: collector.onebot ? 'is-ok' : 'is-warn',
        detail: qq.installed ? '由 NapCat 提供' : '需要先安装/启动 NapCat',
      },
      readerState('dingtalk', '钉钉'),
      readerState('wechat', '微信'),
      readerState('chaoxing', '学习通'),
    ];
    grid.textContent = '';
    items.forEach((item) => {
      const row = node('div', 'health-item');
      const dot = node('i', `health-item__dot ${item.tone || ''}`);
      const body = node('div', 'health-item__body');
      body.append(node('b', '', item.label), node('span', '', `${item.value}${item.detail ? ' · ' + item.detail : ''}`));
      row.append(dot, body);
      grid.append(row);
    });
  };

  const renderAll = () => {
    const board = appState.board;
    const groups = groupsOf(board);
    const stats = (board && board.stats) || {};
    const open = groups.candidates.length + groups.today.length + groups.week.length + groups.later.length;
    $('nav-task-count').textContent = board ? String(allTasks(board).length) : '—';
    $('rail-source-label').textContent = board && board.source && board.source.label ? board.source.label : '本机数据';
    $('rail-snapshot').textContent = board && board.source ? `快照 ${fmtTime(board.source.snapshotAt)}` : '读取中…';
    $('stat-today').textContent = board ? String(groups.today.length) : '—';
    $('stat-week').textContent = board ? String(groups.week.length) : '—';
    renderOverview();
    renderOnboarding();
    renderHealth();
    renderTasks();
    if (appState.settings) renderPrefs();
    renderSources();
    if (board) {
      const stale = !!(board.source && board.source.stale);
      setStatus(stale ? 'warn' : 'ok', stale ? '快照过期' : (board.writable ? '已连接 · 可操作' : '只读 · 已连接'));
    }
  };

  const loadAll = async (force = false) => {
    setSpinning(true);
    setStatus('warn', force ? '刷新中…' : '读取中…');
    setError('');
    const settingsGeneration = ++appState.settingsGeneration;
    try {
      if (force) {
        try { await call('snapshot.refresh'); } catch (_) { /* 仍读旧快照 */ }
      }
      const [board, settings, health, qqStatus] = await Promise.all([
        call('tasks.list'),
        call('settings.get').catch(() => null),
        call('health').catch(() => null),
        call('login.qq.status').catch(() => null),
      ]);
      appState.board = board;
      if (settingsGeneration === appState.settingsGeneration) {
        appState.settings = settings || appState.settings;
      }
      appState.health = health || appState.health;
      appState.qqStatus = qqStatus || appState.qqStatus;
      renderAll();
    } catch (error) {
      setStatus('bad', '连接失败');
      setError(`读取管理数据失败：${error instanceof Error ? error.message : error}`);
      if (!appState.board) {
        renderOverview();
        renderTasks();
      }
    } finally {
      setSpinning(false);
    }
  };

  const refreshSettingsIfIdle = async () => {
    if (!shouldRefreshManagementSettings({
      busy: appState.busy,
      pendingCount: Object.keys(appState.pendingPrefs).length,
    })) return;
    const generation = ++appState.settingsGeneration;
    try {
      const settings = await call('settings.get');
      if (!settings || generation !== appState.settingsGeneration) return;
      if (!shouldRefreshManagementSettings({
        busy: appState.busy,
        pendingCount: Object.keys(appState.pendingPrefs).length,
      })) return;
      appState.settings = settings;
      if (appState.view === 'prefs') renderPrefs();
    } catch (_) {
      /* 聚焦同步失败时保留当前值，下次聚焦或手动刷新再试。 */
    }
  };

  /* ── 导航 ───────────────────────────────────────────── */

  const renderOnboarding = () => {
    const grid = $('onboarding-grid');
    if (!grid) return;
    const settings = appState.settings || {};
    const collector = (appState.health && appState.health.collector) || {};
    const reader = (key) => {
      const readers = collector.readers || {};
      return readers[`${key}_reader`] || null;
    };
    const cards = [
      {
        label: 'QQ',
        live: !!collector.onebot,
        state: collector.onebot ? 'OneBot 已启用' : '未启用',
        method: '先在 NapCat 完成 QQ 扫码登录；插件通过 OneBot 接收群消息。',
        note: '登录后回数据源启动采集；群号可在群管理里检测并勾选。',
      },
      {
        label: '钉钉',
        live: !!(reader('dingtalk') && reader('dingtalk').alive),
        state: reader('dingtalk') && reader('dingtalk').alive ? '读取器运行中' : settings.dingtalk_enabled ? '等待读取器' : '未启用',
        method: '保持 Windows 钉钉桌面端登录；插件只读本机数据库，不需要扫码。',
        note: '登录后启用钉钉采集，再检测群。',
      },
      {
        label: '微信',
        live: !!(reader('wechat') && reader('wechat').alive),
        state: reader('wechat') && reader('wechat').alive ? '读取器运行中' : settings.wechat_enabled ? '等待读取器' : '未启用',
        method: '保持 Windows 微信桌面端登录；插件只读本机数据库。',
        note: '首次使用需要数据库密钥；密钥只保存在本机插件数据目录。',
      },
      {
        label: '学习通',
        live: !!(settings.chaoxing_cookie && settings.chaoxing_cookie.has_cookie),
        state: settings.chaoxing_cookie && settings.chaoxing_cookie.has_cookie ? 'Cookie 已保存' : '未登录',
        method: '在浏览器登录学习通，复制 Cookie 后保存；插件用它读取课程和作业。',
        note: 'Cookie 失效时重新登录学习通再更新。',
      },
    ];
    const runLogin = async (button, label, work) => {
      if (appState.busy) return;
      appState.busy = true;
      button.disabled = true;
      try {
        await work();
        toast(`${label}已更新`);
      } catch (error) {
        toast(`${label}失败：${error instanceof Error ? error.message : error}`, true);
      } finally {
        appState.busy = false;
        if (button.isConnected) button.disabled = false;
      }
    };
    grid.textContent = '';
    cards.forEach((card) => {
      const box = node('article', 'onboarding-card');
      const head = node('div', 'onboarding-card__head');
      head.append(node('b', '', card.label));
      const state = node('span', `onboarding-card__state${card.live ? ' is-live' : ''}`, card.state);
      head.append(state);
      box.append(head, node('p', '', card.method), node('small', '', card.note));
      if (card.label === 'QQ') {
        const controls = node('div', 'login-controls');
        const qr = node('div', 'login-qr');
        const hint = node('p', 'login-hint', '点一键安装会下载/安装 NapCat、配置并启动到扫码页。');
        const progress = node('p', 'login-hint');
        const status = node('p', 'login-hint', '正在检查 NapCat 安装/运行状态…');
        const actions = node('div', 'login-actions');
        const setup = node('button', 'button button--primary', '一键安装并启动 NapCat');
        setup.type = 'button';
        const qrButton = node('button', 'button button--ghost', '显示登录二维码');
        qrButton.type = 'button';
        const download = node('button', 'button button--ghost', '下载页');
        download.type = 'button';
        const check = node('button', 'button button--ghost', '检查 NapCat 状态');
        check.type = 'button';
        let timer = 0;
        let confirmButton = null;
        const showQr = async () => {
          const result = await call('login.qq.qr');
          qr.textContent = '';
          if (!result || result.ok === false) {
            hint.textContent = result && result.error ? result.error : '未找到二维码';
            return;
          }
          const image = document.createElement('img');
          image.alt = 'QQ 登录二维码';
          image.src = result.dataUrl;
          qr.append(image);
          hint.textContent = '用手机 QQ 扫码；完成后回数据源刷新状态。';
          progress.textContent = '';
        };
        const poll = async () => {
          clearTimeout(timer);
          try {
            const result = await call('login.qq.setup.status');
            const job = (result && result.job) || {};
            const done = Number(job.downloaded_bytes) || 0;
            const total = Number(job.total_bytes) || 0;
            const percent = total ? ` ${Math.min(100, Math.round(done / total * 100))}%` : '';
            progress.textContent = job.note ? String(job.note) + percent : '';
            if (job.running) {
              setup.disabled = true;
              timer = setTimeout(() => { void poll(); }, 1000);
              return;
            }
            setup.disabled = false;
            if (job.result && job.result.ok) {
              await showQr();
              await checkQq();
              return;
            }
            if (job.sha256 && !confirmButton) {
              hint.textContent = '首次安装需要确认下载包指纹。';
              confirmButton = node('button', 'button button--ghost', '确认指纹并继续安装');
              confirmButton.type = 'button';
              confirmButton.title = String(job.sha256);
              confirmButton.addEventListener('click', () => {
                confirmButton.disabled = true;
                void startSetup(String(job.sha256));
              });
              actions.append(confirmButton);
              return;
            }
            if (job.error) hint.textContent = String(job.error);
          } catch (error) {
            hint.textContent = `读取安装进度失败：${error instanceof Error ? error.message : error}`;
          }
        };
        const checkQq = async () => {
          try {
            const result = await call('login.qq.status');
            if (!result || result.ok === false) {
              status.textContent = `NapCat 状态检查失败：${result && result.error ? result.error : '未知错误'}`;
              return;
            }
            status.textContent = [
              `NapCat：${result.installed ? '已安装' : '未安装'}`,
              result.running ? '运行中' : '未运行',
              result.qrAvailable ? '二维码可用' : '无二维码',
            ].join(' · ');
          } catch (error) {
            status.textContent = `NapCat 状态检查失败：${error instanceof Error ? error.message : error}`;
          }
        };
        const startSetup = async (acceptSha256 = '') => {
          setup.disabled = true;
          hint.textContent = '正在启动 NapCat 安装…';
          progress.textContent = '';
          try {
            const result = await call('login.qq.setup', acceptSha256 ? { acceptSha256 } : {});
            if (!result || result.ok === false) throw new Error(result && result.error ? result.error : '无法启动安装');
            setup.disabled = true;
            void poll();
          } catch (error) {
            setup.disabled = false;
            hint.textContent = `启动安装失败：${error instanceof Error ? error.message : error}`;
          }
        };
        setup.addEventListener('click', () => { void startSetup(); });
        check.addEventListener('click', () => { void checkQq(); });
        qrButton.addEventListener('click', () => { void runLogin(qrButton, 'QQ 二维码', showQr); });
        download.addEventListener('click', () => {
          void runLogin(download, 'NapCat 下载页', async () => {
            const result = await call('login.qq.download');
            if (!result || result.ok === false) throw new Error(result && result.error ? result.error : '无法打开下载页');
          });
        });
        actions.append(setup, check, qrButton, download);
        controls.append(actions, qr, hint, progress, status);
        box.append(controls);
        void checkQq();
      } else if (card.label === '微信') {
      } else if (card.label === '微信') {
        const controls = node('div', 'login-controls');
        const key = document.createElement('input');
        key.className = 'login-input';
        key.type = 'password';
        key.autocomplete = 'off';
        key.placeholder = '微信数据库密钥（64 位十六进制，可留空保持原值）';
        key.setAttribute('aria-label', '微信数据库密钥');
        const dir = document.createElement('input');
        dir.className = 'login-input';
        dir.type = 'text';
        dir.value = settings.wechat_dir || '';
        dir.placeholder = '微信数据目录（可选，例如 D:\Wechat files）';
        dir.setAttribute('aria-label', '微信数据目录');
        const button = node('button', 'button button--ghost', '保存微信登录');
        button.type = 'button';
        button.addEventListener('click', () => {
          void runLogin(button, '微信登录', async () => {
            const result = await call('login.wechat', {
              key: key.value.trim(),
              dir: dir.value.trim(),
              clearDir: !dir.value.trim(),
            });
            if (!result || result.ok === false) throw new Error(result && result.error ? result.error : '保存失败');
            await call('collector.restart');
            await loadAll(false);
          });
        });
        controls.append(key, dir, button);
        box.append(controls);
      } else if (card.label === '学习通') {
        const controls = node('div', 'login-controls');
        const auto = node('button', 'button button--ghost', '自动读取浏览器 Cookie');
        auto.type = 'button';
        auto.addEventListener('click', () => {
          void runLogin(auto, '学习通登录', async () => {
            const result = await call('login.chaoxing.auto');
            if (!result || result.ok === false) {
              const detail = result && (result.next_step || result.error) ? (result.next_step || result.error) : '请在浏览器登录学习通后重试';
              throw new Error(detail);
            }
            await call('collector.restart');
            await loadAll(false);
          });
        });
        const manual = node('details', 'login-manual');
        manual.append(node('summary', '', '手动粘贴 Cookie'));
        const cookie = document.createElement('textarea');
        cookie.className = 'login-input login-input--area';
        cookie.rows = 2;
        cookie.placeholder = '粘贴完整的学习通 Cookie（不会显示已保存内容）';
        cookie.setAttribute('aria-label', '学习通 Cookie');
        const button = node('button', 'button button--ghost', '保存并验证 Cookie');
        button.type = 'button';
        button.addEventListener('click', () => {
          void runLogin(button, '学习通登录', async () => {
            if (!cookie.value.trim()) throw new Error('请先粘贴 Cookie');
            const result = await call('login.chaoxing', { cookie: cookie.value.trim() });
            if (!result || result.ok === false) throw new Error(result && result.error ? result.error : '校验失败');
            await call('collector.restart');
            await loadAll(false);
          });
        });
        manual.append(cookie, button);
        controls.append(auto, manual);
        box.append(controls);
      } else if (card.label === '钉钉') {
        const controls = node('div', 'login-actions');
        const button = node('button', 'button button--ghost', '刷新登录状态');
        button.type = 'button';
        button.addEventListener('click', () => { void loadAll(false); });
        controls.append(button);
        box.append(controls);
      }
      grid.append(box);
    });
  };

  const setView = (view, updateHash = true) => {
    if (!VIEW_META[view]) view = 'overview';
    appState.view = view;
    document.querySelectorAll('.rail__item').forEach((button) => {
      button.classList.toggle('is-active', button.dataset.view === view);
    });
    document.querySelectorAll('.view').forEach((section) => {
      section.hidden = section.id !== `view-${view}`;
    });
    $('view-title').textContent = VIEW_META[view].title;
    $('view-eyebrow').textContent = VIEW_META[view].eyebrow;
    $('view-scroll').scrollTop = 0;
    if (updateHash) {
      try { history.replaceState(null, '', `#${view}`); } catch (_) { /* 自定义协议下忽略 */ }
    }
    if (view === 'overview') renderOverview();
    if (view === 'onboarding') renderOnboarding();
    if (view === 'tasks') renderTasks();
    if (view === 'sources') renderSources();
    if (view === 'prefs') {
      renderPrefs();
      if (!appState.groupCatalog && !appState.groupCatalogLoading) void loadGroupCatalog();
    }
  };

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

  const openGroupPicker = (groups) => {
    openModal('已有群', (body) => {
      const title = node('h2', 'modal__title', '选择已有的群');
      title.id = 'modal-title';
      body.append(title);
      body.append(node('p', 'modal__copy', '勾选要采集的群，应用后会写回群管理文本框；仍需点「保存并应用」才会生效。'));
      const picker = node('div', 'group-picker');
      GROUP_FIELDS.forEach(([key, label]) => {
        const list = Array.isArray(groups[key]) ? groups[key] : [];
        const section = node('section', 'group-picker__section');
        section.append(node('h4', '', `${label}（${list.length}）`));
        if (!list.length) {
          section.append(node('p', 'group-picker__empty', '未检测到群，可在下方手动填写。'));
        } else {
          const rows = node('div', 'group-picker__list');
          list.forEach((item) => {
            const row = node('label', 'group-picker__row');
            const input = document.createElement('input');
            input.type = 'checkbox';
            input.value = String(item.id);
            input.checked = !!item.selected;
            input.dataset.groupSource = key;
            const main = node('span', 'group-picker__main');
            main.append(node('b', '', String(item.name && item.name !== '未命名群' ? item.name : '未命名群')));
            row.append(input, main);
            rows.append(row);
          });
          section.append(rows);
        }
        picker.append(section);
      });
      body.append(picker);
      const actions = node('div', 'modal__actions');
      const cancel = node('button', 'button button--ghost', '取消');
      cancel.type = 'button';
      cancel.addEventListener('click', closeModal);
      const apply = node('button', 'button button--primary', '应用选择');
      apply.type = 'button';
      apply.addEventListener('click', () => {
        GROUP_FIELDS.forEach(([key]) => {
          const values = [...picker.querySelectorAll(`input[data-group-source="${key}"]:checked`)]
            .map((input) => input.value);
          const area = document.querySelector(`#pref-whitelist [data-group-key="${key}"]`);
          if (area) area.value = values.join('\n');
        });
        updateDirty();
        closeModal();
        toast('已写回群列表，点「保存并应用」生效');
      });
      actions.append(cancel, apply);
      body.append(actions);
    });
  };

  const detectGroups = async () => {
    if (appState.busy) return;
    appState.busy = true;
    $('group-detect').disabled = true;
    try {
      const result = await call('groups.detect');
      if (!result || result.ok === false) throw new Error(result && result.error ? result.error : '检测失败');
      appState.groupCatalog = result.groups || {};
      renderPrefs();
      openGroupPicker(result.groups || {});
    } catch (error) {
      toast(`检测群失败：${error instanceof Error ? error.message : error}`, true);
    } finally {
      appState.busy = false;
      $('group-detect').disabled = false;
    }
  };

  /* ── 事件 ───────────────────────────────────────────── */

  const collectorControl = async (action) => {
    if (appState.busy) return;
    const labels = { start: '启动', stop: '停止', restart: '重启' };
    appState.busy = true;
    toast(`${labels[action] || '操作'}采集中…`);
    try {
      const result = await call(`collector.${action}`);
      if (result && result.collector) {
        appState.health = { ...(appState.health || {}), collector: result.collector };
      }
      if (result && result.ok === false) {
        toast(`采集未启动：${result.collector?.reason || result.error || '未知原因'}`, true);
      } else {
        toast(`采集已${labels[action] || '操作'}`);
      }
    } catch (error) {
      toast(`采集操作失败：${error instanceof Error ? error.message : error}`, true);
    } finally {
      appState.busy = false;
      renderSources();
    }
  };

  $('onboarding-refresh').addEventListener('click', () => { void loadAll(false); });
  $('onboarding-sources').addEventListener('click', () => setView('sources'));
  $('onboarding-groups').addEventListener('click', () => {
    setView('prefs');
    setTimeout(() => $('pref-whitelist')?.scrollIntoView({ block: 'center' }), 60);
  });
  $('group-detect').addEventListener('click', () => { void detectGroups(); });
  $('health-check').addEventListener('click', () => {
    toast('正在检查全部状态…');
    void loadAll(false).then(() => toast('状态已刷新'));
  });
  $('collector-check').addEventListener('click', () => {
    toast('正在检查采集器状态…');
    void loadAll(false).then(() => toast('状态已刷新'));
  });
  $('collector-start').addEventListener('click', () => { void collectorControl('start'); });
  $('collector-stop').addEventListener('click', () => { void collectorControl('stop'); });
  $('collector-restart').addEventListener('click', () => { void collectorControl('restart'); });

  document.querySelectorAll('.rail__item').forEach((button) => {
    button.addEventListener('click', () => setView(button.dataset.view));
  });
  $('refresh').addEventListener('click', () => { void loadAll(true); });
  $('attention-all').addEventListener('click', () => setView('tasks'));
  document.querySelectorAll('#task-filters .filter').forEach((button) => {
    button.addEventListener('click', () => {
      appState.filter = button.dataset.filter;
      renderTasks();
    });
  });
  $('task-search').addEventListener('input', (event) => {
    appState.search = event.target.value;
    renderTasks();
  });
  $('refresh-snapshot').addEventListener('click', async () => {
    $('refresh-snapshot').disabled = true;
    try {
      await call('snapshot.refresh');
      await loadAll(false);
      toast('快照已刷新');
    } catch (error) {
      toast(`刷新快照失败：${error instanceof Error ? error.message : error}`, true);
    } finally {
      $('refresh-snapshot').disabled = false;
    }
  });
  $('pref-save').addEventListener('click', () => { void savePrefs(); });
  $('ai-provider').addEventListener('change', () => {
    const providers = (appState.settings && appState.settings.ai && appState.settings.ai.providers) || [];
    setAIFormValues(applyProviderPreset(aiFormValues(), $('ai-provider').value, providers));
    updateAIProviderHint();
    updateAIKeyState();
    updateAIDirty();
  });
  ['ai-enabled', 'ai-model', 'ai-endpoint', 'ai-timeout'].forEach((id) => {
    $(id).addEventListener('input', () => {
      $('ai-state-pill').textContent = $('ai-enabled').checked ? '已开启' : '已关闭';
      $('ai-state-pill').className = $('ai-enabled').checked ? 'state-pill state-pill--open' : 'state-pill';
      if (id === 'ai-endpoint') updateAIKeyState();
      updateAIDirty();
    });
  });
  $('ai-save').addEventListener('click', () => { void saveAISettings(); });
  $('ai-save-key').addEventListener('click', () => { void saveAIKey(); });
  $('ai-test').addEventListener('click', () => { void testAIConnection(); });
  $('ai-migrate').addEventListener('click', () => { void migrateAIKey(); });
  $('pref-morning').addEventListener('input', updateDirty);
  $('pref-catchup-days').addEventListener('input', updateDirty);
  $('pref-quiet').addEventListener('input', updateDirty);
  $('modal-close').addEventListener('click', closeModal);
  $('modal-scrim').addEventListener('click', closeModal);
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && $('modal').classList.contains('is-open')) {
      event.preventDefault();
      closeModal();
    }
  });
  document.addEventListener('contextmenu', (event) => {
    const target = event.target;
    if (target && target.closest && target.closest('input, textarea')) return;
    event.preventDefault();
  });
  window.addEventListener('storage', (event) => {
    if (event.key === VINE_SETTINGS_SYNC_KEY) void refreshSettingsIfIdle();
  });
  window.addEventListener('focus', () => { void refreshSettingsIfIdle(); });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void refreshSettingsIfIdle();
  });

  const initialView = (() => {
    const hash = String(window.location.hash || '').replace(/^#/, '');
    return VIEW_META[hash] ? hash : 'overview';
  })();
  renderOverview();
  renderTasks();
  renderPrefs();
  renderSources();
  setView(initialView, false);
  void loadAll(false);
})();
