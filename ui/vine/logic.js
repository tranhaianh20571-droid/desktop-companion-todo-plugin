/** 藤蔓视图的纯几何与模式状态机；不读取 DOM、窗口或宿主状态。 */

export const VINE = Object.freeze({
  width: 480,
  rightInset: 205,
  stemStub: 8,
  firstNode: 70,
  nodeGap: 66,
  tail: 30,
  emptyLength: 34,
  leftCardWidth: 176,
  rightCardWidth: 150,
  cardReach: 22,
  cardTopOffset: 12,
  curlStubHeight: 58,
  curlOpenHeight: 96,
  curlVisibleRatio: 0.56,
  ringInset: 26,
  hotzoneWidth: 240,
  hotzoneHeight: 14,
  scrollBottomInset: 40,
  wheelScale: 0.6,
  swayDegrees: 0.8,
  dragThreshold: 5,
  tipHideThreshold: 26,
  flingDistance: 70,
  flingVelocity: 0.45,
  flingVelocityMinDistance: 24,
  flingMinSamples: 2,
  flingMinUpwardSamples: 2,
  flingMaxStep: 140,
  urgencySoonDays: 3,
  urgencyWeekDays: 7,
  hotzoneDwellMs: 500,
  peekLeaveMs: 700,
  overduePeekMs: 2600,
  boardRefreshMs: 5000,
  minimumCardHeight: 84,
});

export const VINE_MODES = Object.freeze(['stub', 'open', 'hidden', 'peek']);

/**
 * 藤蔓本体右键菜单的纯规则。动作由视图层绑定，这里只描述用户可见的菜单项，
 * 便于独立验证三种状态、只读过滤以及忙碌/新建中的兼容规则。
 */
export function vineMenuItems({
  mode,
  writable = false,
  busy = false,
  composerOpen = false,
} = {}) {
  if (mode === 'peek') {
    const items = [{ id: 'plant', label: '种下藤蔓', icon: 'chevron-right' }];
    if (writable && !busy && !composerOpen) {
      items.push({ id: 'create', label: '新建待办', icon: 'plus', primary: true });
    }
    return items;
  }
  if (mode !== 'stub' && mode !== 'open') return [];

  const items = [];
  if (writable && !busy && !composerOpen) {
    items.push({ id: 'create', label: '新建待办', icon: 'plus', primary: true });
  }
  if (mode === 'open') {
    items.push({ id: 'close', label: '收回', icon: 'close' });
  }
  items.push({ id: 'hide', label: '收起藤蔓', icon: 'close' });
  return items;
}

export const anchorX = (width = VINE.width) => width - VINE.rightInset;

export const stemX = (y, width = VINE.width) => {
  const amount = Math.min(1, Math.max(0, y) / 80);
  return anchorX(width) + 14 * Math.sin(y / 96) * amount;
};

export const nodeY = (index) => VINE.firstNode + index * VINE.nodeGap;
export const cardTop = (index) => nodeY(index) + VINE.cardTopOffset;
export const cardAppearDelay = (index) => 220 + index * 90;

/** 只有移动超过阈值才算拖动；恰好阈值仍保留单击语义。 */
export const shouldBeginDrag = (deltaY, threshold = VINE.dragThreshold) => (
  Math.abs(Number(deltaY) || 0) > threshold
);

/**
 * 根据拖动卡片的上沿计算落点。置顶组之前的挂点不可用，卡片也不能拖出
 * 首尾挂点之外；返回值里的 top 是应用了上下余量后的实际位置。
 */
export function dragDropIndex({ count, top, pinnedCount = 0 }) {
  const total = Math.max(0, Math.floor(Number(count) || 0));
  if (total === 0) return { index: 0, top: 0 };
  const last = total - 1;
  const minimum = Math.max(0, Math.min(last, Math.floor(Number(pinnedCount) || 0)));
  const requested = Number.isFinite(Number(top)) ? Number(top) : cardTop(0);
  const clampedTop = Math.max(
    cardTop(minimum) - 26,
    Math.min(cardTop(last) + 26, requested),
  );
  const index = Math.max(
    minimum,
    Math.min(last, Math.round((clampedTop - cardTop(0)) / VINE.nodeGap)),
  );
  return { index, top: clampedTop };
}

/** 忽略空白和大小写后两段文本是否相同：用于避免详情里标题和备注重复显示。 */
export const isDuplicateText = (a, b) => {
  const norm = (value) => String(value == null ? '' : value).replace(/\s+/g, '').toLowerCase();
  const left = norm(a);
  return left !== '' && left === norm(b);
};

export const textLength = (value) => Array.from(String(value ?? '')).length;

/** 标题与 Details 的长度校验；返回按字段索引的明确提示，不截断输入。 */
export function draftErrors({ title = '', details = '' } = {}) {
  const errors = {};
  const titleLength = textLength(String(title).trim());
  const detailsLength = textLength(details);
  if (titleLength > 200) errors.title = `待办标题最多 200 字（当前 ${titleLength} 字）`;
  if (detailsLength > 5000) errors.details = `详细信息最多 5000 字（当前 ${detailsLength} 字）`;
  return errors;
}

/**
 * 详情里的纯文本块按标题、Details、Action 顺序去重。Details 保留列表顺序，
 * 旧任务没有 Details 时回退到 Action；空白与大小写不参与重复判断。
 */
export function detailTextBlocks(task) {
  const entries = Array.isArray(task?.details)
    ? task.details
    : (typeof task?.details === 'string' ? [task.details] : []);
  const candidates = [...entries];
  if (task?.action) candidates.push(task.action);
  const accepted = [];
  candidates.forEach((value) => {
    if (typeof value !== 'string' || value === '') return;
    if (isDuplicateText(value, task?.title)) return;
    if (accepted.some((item) => isDuplicateText(value, item))) return;
    accepted.push(value);
  });
  return accepted;
}

/**
 * 原文区域的 Task 文本：完整原标题 + Details + Action，顺序固定且已去重。
 * 详情标题改用 AI 短标题后，原标题只在这里完整出现一次。
 */
export function originTextBlocks(task) {
  const title = typeof task?.title === 'string' ? task.title.trim() : '';
  const blocks = [];
  if (title) blocks.push({ kind: 'title', text: title });
  detailTextBlocks(task).forEach((text) => blocks.push({ kind: 'text', text }));
  return blocks;
}

/* ── 紧迫度 ─────────────────────────────────────────── */

export const URGENCY = Object.freeze({
  overdue: Object.freeze({ id: 'overdue', label: '逾期', tone: 'overdue', rank: 5 }),
  urgent: Object.freeze({ id: 'urgent', label: '紧急', tone: 'urgent', rank: 4 }),
  today: Object.freeze({ id: 'today', label: '今天截止', tone: 'today', rank: 3 }),
  soon: Object.freeze({ id: 'soon', label: '即将截止', tone: 'soon', rank: 2 }),
  week: Object.freeze({ id: 'week', label: '本周截止', tone: 'week', rank: 1 }),
  todo: Object.freeze({ id: 'todo', label: '待办', tone: 'calm', rank: 0 }),
});

export const URGENCY_SEPARATOR = '｜';

/** 截止时间按本地日历解析；只有日期时补到当天最后一刻，避免被当成 UTC 偏移。 */
export function parseDeadline(value) {
  const text = String(value == null ? '' : value).trim();
  if (!text) return null;
  const match = text.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?/);
  if (match) {
    const date = new Date(
      Number(match[1]),
      Number(match[2]) - 1,
      Number(match[3]),
      Number(match[4] ?? 23),
      Number(match[5] ?? 59),
      Number(match[6] ?? 0),
    );
    return Number.isNaN(date.getTime()) ? null : date;
  }
  const parsed = new Date(text);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

const startOfDay = (date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();

/** 截止日与今天相差的自然日；用四舍五入吸收夏令时造成的 23/25 小时误差。 */
export function deadlineDayOffset(deadline, now) {
  if (!(deadline instanceof Date) || !(now instanceof Date)) return null;
  if (Number.isNaN(deadline.getTime()) || Number.isNaN(now.getTime())) return null;
  return Math.round((startOfDay(deadline) - startOfDay(now)) / 86400000);
}

const toDate = (value) => {
  if (value instanceof Date) return value;
  if (value === undefined || value === null) return new Date();
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? new Date() : date;
};

/**
 * 紧迫度只由 overdue、urgent、deadline、status 确定性算出，不交给 AI，
 * 也不把 pinned 混进来。优先级：逾期 > 紧急 > 今天截止 > 3 天内 > 7 天内 > 待办。
 */
export function urgencyOf(task, { now = new Date() } = {}) {
  if (String(task?.status || '') === 'done') return URGENCY.todo;
  const reference = toDate(now);
  const deadline = parseDeadline(task?.deadlineRaw);
  const days = deadline ? deadlineDayOffset(deadline, reference) : null;
  if (task?.overdue === true || (days !== null && days < 0)) return URGENCY.overdue;
  if (task?.urgent === true) return URGENCY.urgent;
  if (days === 0) return URGENCY.today;
  if (days !== null && days > 0 && days <= VINE.urgencySoonDays) return URGENCY.soon;
  if (days !== null && days > VINE.urgencySoonDays && days <= VINE.urgencyWeekDays) return URGENCY.week;
  return URGENCY.todo;
}

/** 标题前的紧迫度修饰词，例如「逾期｜」。 */
export function urgencyPrefix(task, options = {}) {
  return `${urgencyOf(task, options).label}${URGENCY_SEPARATOR}`;
}

/** 卡片与详情共用的标题：紧迫度前缀 + AI 短标题，shortTitle 缺失时回退原标题。 */
export function urgencyTitle(task, { shortTitle = '', now } = {}) {
  const fallback = String(task?.title ?? '').replace(/\s+/g, ' ').trim() || '未命名待办';
  const short = String(shortTitle ?? '').replace(/\s+/g, ' ').trim();
  return `${urgencyPrefix(task, { now })}${short || fallback}`;
}

/* ── 上甩收回 ───────────────────────────────────────── */

/**
 * 上甩判定：只看向上位移与向上速度，两者任一达标即算上甩。
 * stub 上甩 → hidden（hide），open 上甩 → stub（collapse），其余状态不响应。
 */
export function flingOutcome({
  mode,
  deltaY = 0,
  velocityY = 0,
  distance = VINE.flingDistance,
  velocity = VINE.flingVelocity,
  minDistance = VINE.flingVelocityMinDistance,
} = {}) {
  if (mode !== 'stub' && mode !== 'open') return 'none';
  const up = -Number(deltaY);
  const speed = -Number(velocityY);
  if (!Number.isFinite(up) || !Number.isFinite(speed)) return 'none';
  const byDistance = up >= distance;
  const byVelocity = up >= minDistance && speed >= velocity;
  if (!byDistance && !byVelocity) return 'none';
  return mode === 'open' ? 'collapse' : 'hide';
}

/**
 * 只有真实的连续拖动才算上甩：至少两次移动样本、至少两次向上移动。
 * 单次坐标跳变（透明窗口失焦、截图工具或自动化点击）不能触发收回。
 */
export function flingGestureReady({
  samples = 0,
  upwardSamples = 0,
  minSamples = VINE.flingMinSamples,
  minUpwardSamples = VINE.flingMinUpwardSamples,
} = {}) {
  return Number(samples) >= minSamples && Number(upwardSamples) >= minUpwardSamples;
}

/** 鼠标主键或触摸仍处于按下状态；松开后的移动不能继续算作拖动。 */
export const flingPointerActive = (buttons) => (Number(buttons) & 1) === 1;

/** 上甩拖动时的整体上移量：向上最多 60px，向下只给 10px 的阻尼。 */
export const flingLift = (deltaY) => {
  const value = Number(deltaY);
  if (!Number.isFinite(value)) return 0;
  const lift = Math.max(-10, Math.min(60, -value));
  return lift === 0 ? 0 : lift; // 避免把静止位置写成 -0
};

/**
 * 失焦不再收回藤蔓：只收掉进行中的指针手势，详情、菜单和编辑/新建草稿全部保留。
 */
export function blurActions({ dragging = false, tugging = false } = {}) {
  return {
    mode: 'keep',
    detail: 'keep',
    menu: 'keep',
    drafts: 'keep',
    cancelDrag: dragging === true,
    cancelTug: tugging === true,
  };
}

/** 同一 Task 的详情重绘保留滚动与原文展开状态；切换 Task 时回到初始状态。 */
export function detailRenderState({
  sameTask = false,
  scrollTop = 0,
  originHidden = true,
  originLoaded = false,
} = {}) {
  const top = Number(scrollTop);
  return {
    scrollTop: sameTask && Number.isFinite(top) ? Math.max(0, top) : 0,
    originOpen: sameTask && originHidden === false,
    preserveOrigin: sameTask && originHidden === false && originLoaded === true,
  };
}

/** 来源时间保持 RPC 的稳定顺序，只把 ISO 时间转成详情面板使用的短文案。 */
export const sourceTimeLabel = (value) => {
  const text = String(value == null ? '' : value);
  const match = text.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})/);
  return match ? `${match[1]} ${match[2]}` : '时间未知';
};

const sourceMediaSummary = (value) => {
  if (!Array.isArray(value)) return [];
  return value.filter((item) => item && typeof item === 'object').map((item) => {
    const summary = {
      id: String(item.id || ''),
      kind: String(item.kind || ''),
      state: String(item.state || ''),
      reason: String(item.reason || ''),
      mime: String(item.mime || ''),
      size: Number(item.size) || 0,
      order: Number.isInteger(item.order) && item.order >= 0 ? item.order : 0,
    };
    return /^[0-9a-f]{64}$/i.test(summary.id) ? summary : null;
  }).filter(Boolean);
};

/**
 * 把来源列表 RPC 转成详情分段，并让 Original Source 也参与重复文本抑制。
 * 有可读来源时只展示来源；全部缺失/为空时返回 Task 字段回退，媒体始终保留。
 */
export function originalSourceSections(task, result = {}, { taskFieldsVisible = true } = {}) {
  const taskBlocks = detailTextBlocks(task);
  const accepted = taskFieldsVisible ? [...taskBlocks] : [];
  const duplicate = (value) => (
    isDuplicateText(value, task?.title)
    || accepted.some((item) => isDuplicateText(value, item))
  );
  const sections = [];
  let readableCount = 0;
  const sources = Array.isArray(result?.sources) ? result.sources : [];
  sources.forEach((source, index) => {
    if (!source || typeof source !== 'object') return;
    const text = typeof source.text === 'string' ? source.text : '';
    const originalTextBlocks = (Array.isArray(source.blocks) ? source.blocks : [])
      .filter((block) => block && (block.type === 'text' || block.type === 'card'))
      .map((block) => String(block.text || ''))
      .filter(Boolean);
    const combinedText = text || originalTextBlocks.join('\n');
    const wholeTextDuplicate = !!combinedText.trim() && duplicate(combinedText);
    const blocks = [];
    let suppressed = wholeTextDuplicate;
    let hasTextBlock = false;
    if (Array.isArray(source.blocks)) {
      source.blocks.forEach((block) => {
        if (!block || typeof block !== 'object') return;
        if (block.type === 'text' || block.type === 'card') {
          const blockText = String(block.text || '');
          if (!blockText.trim()) return;
          hasTextBlock = true;
          if (wholeTextDuplicate || duplicate(blockText)) {
            suppressed = true;
            return;
          }
          accepted.push(blockText);
          blocks.push({ type: block.type, text: blockText });
          return;
        }
        if (block.type === 'media') {
          const media = { type: 'media' };
          if (Number.isInteger(block.order) && block.order >= 0) media.order = block.order;
          if (typeof block.id === 'string' && /^[0-9a-f]{64}$/i.test(block.id)) media.id = block.id;
          blocks.push(media);
        }
      });
    }
    if (!hasTextBlock && text.trim() && !wholeTextDuplicate) {
      accepted.push(text);
      blocks.push({ type: 'text', text });
    }
    if (combinedText.trim() && !wholeTextDuplicate) accepted.push(combinedText);
    const media = sourceMediaSummary(source.media);
    const readable = source.readable === true || !!text.trim() || media.length > 0
      || blocks.some((block) => block.type === 'media');
    if (readable) readableCount += 1;
    sections.push({
      id: String(source.id || `source-${index}`),
      label: String(source.label || source.sourceName || '原始消息'),
      time: String(source.time || ''),
      blocks,
      media,
      readable,
      suppressed,
    });
  });
  const missingSources = (Array.isArray(result?.missingSources) ? result.missingSources : [])
    .filter((item) => item && typeof item === 'object')
    .map((item) => ({ id: String(item.id || ''), reason: String(item.reason || 'message_missing') }));
  const fallbackUsed = readableCount === 0;
  return {
    sections,
    missingSources,
    readableCount,
    fallbackUsed,
    fallback: fallbackUsed ? taskBlocks : [],
  };
}

/** Task 字段已在详情其他区域展示时，原文回退不再重复渲染同一段文字。 */
export function originalSourceFallbackBlocks(view, { taskFieldsVisible = true } = {}) {
  if (!view?.fallbackUsed || taskFieldsVisible || !Array.isArray(view.fallback)) return [];
  return view.fallback;
}

/** 表单键盘规则：单行 Enter 提交，多行 Enter 换行，Ctrl/Cmd + Enter 提交，Esc 取消。 */
export function editorKeyAction(event, { multiline = false } = {}) {
  if (!event || event.isComposing || event.keyCode === 229) return '';
  if (event.key === 'Escape') return 'cancel';
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) return 'submit';
  if (event.key === 'Enter' && !multiline) return 'submit';
  return '';
}

export const openLength = (taskCount) => (
  taskCount > 0 ? nodeY(taskCount - 1) + VINE.tail : VINE.emptyLength
);

export const stemLength = (mode, taskCount) => {
  if (mode === 'open') return openLength(taskCount);
  return mode === 'stub' ? VINE.stemStub : 0;
};

export function maxScroll({ taskCount, viewportHeight, extraBottom = 0, contentBottom }) {
  const tipHeight = VINE.curlOpenHeight * VINE.curlVisibleRatio;
  // 有实测内容高度时以它为上限：卡片实际高度可能超过挂点间距，只按任务数估算会让
  // 最后一张较高的卡片滚不进视口。
  const content = Number.isFinite(Number(contentBottom))
    ? Math.max(0, Number(contentBottom) + 8)
    : openLength(taskCount) + tipHeight + Math.max(0, extraBottom);
  return Math.max(0, content - (viewportHeight - VINE.scrollBottomInset));
}

export const clampScroll = (value, options) => Math.max(0, Math.min(maxScroll(options), value));

export function tipGeometry(mode, { taskCount = 0, width = VINE.width, tailTop } = {}) {
  const imageHeight = mode === 'open' ? VINE.curlOpenHeight : VINE.curlStubHeight;
  const height = imageHeight * VINE.curlVisibleRatio;
  const tipWidth = imageHeight * 2 / 3;
  const baseTop = mode === 'open' ? openLength(taskCount) - 6 : VINE.stemStub - 6;
  const openTop = Number.isFinite(tailTop) ? Math.max(baseTop, tailTop) : baseTop;
  const top = mode === 'hidden'
    ? -height - 60
    : mode === 'peek'
      ? 0
      : openTop;
  return {
    left: stemX(Math.max(0, top), width) - tipWidth / 2,
    top,
    width: tipWidth,
    height,
    imageHeight,
  };
}

export function crownGeometry(width = VINE.width) {
  return { left: anchorX(width) - 24, top: 0, width: 48, height: 40 };
}

export function cardGeometry(index, width = VINE.width) {
  const y = nodeY(index);
  const x = stemX(y, width);
  const isLeft = index % 2 === 0;
  const cardWidth = isLeft ? VINE.leftCardWidth : VINE.rightCardWidth;
  return {
    y,
    x,
    isLeft,
    width: cardWidth,
    left: isLeft ? x - VINE.cardReach - cardWidth : x + VINE.cardReach,
    top: cardTop(index),
  };
}

export const isEmptyVisible = ({ mode, taskCount, hasBoard, error = '' }) => (
  mode === 'open' && taskCount === 0 && hasBoard && !error
);

export function alertTone(tasks) {
  if (tasks.some((task) => task.overdue)) return 'coral';
  if (tasks.some((task) => task.urgent)) return 'amber';
  return '';
}

const randomAt = (index) => {
  const value = Math.sin(index * 127.1 + 311.7) * 43758.5453;
  return value - Math.floor(value);
};

export function leafLayout(maxY, width = VINE.width) {
  const leaves = [];
  for (let index = 0, y = 60; y < maxY - 10; index += 1, y += 46 + randomAt(index) * 22) {
    const side = index % 2 ? 1 : -1;
    const droop = randomAt(index + 50) > 0.72;
    const angle = droop ? 110 + randomAt(index + 7) * 40 : 18 + randomAt(index + 9) * 50;
    leaves.push({
      x: stemX(y, width) + side * 1.5,
      y,
      side,
      height: 24 + randomAt(index + 3) * 14,
      rotation: side * angle,
      kind: randomAt(index + 21) > 0.55 ? 'broad' : 'slim',
      duration: 4 + randomAt(index + 2) * 3,
      delay: -(randomAt(index + 5) * 6),
    });
  }
  return leaves;
}

export const CROWN_LEAVES = Object.freeze([
  Object.freeze({ y: -4, height: 28, rotation: 150, kind: 'slim' }),
  Object.freeze({ y: -2, height: 24, rotation: -138, kind: 'slim' }),
  Object.freeze({ y: -6, height: 20, rotation: 112, kind: 'slim' }),
]);

const hotzone = (width = VINE.width) => ({
  id: 'vine-hotzone',
  x: width - VINE.hotzoneWidth,
  y: 0,
  width: VINE.hotzoneWidth,
  height: VINE.hotzoneHeight,
});

const unionRect = (a, b) => {
  const left = Math.min(a.left, b.left);
  const top = Math.min(a.top, b.top);
  const right = Math.max(a.left + a.width, b.left + b.width);
  const bottom = Math.max(a.top + a.height, b.top + b.height);
  return { left, top, width: right - left, height: bottom - top };
};

const rotatedRect = (rect, anchor, radians) => {
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  const points = [
    [rect.left, rect.top],
    [rect.left + rect.width, rect.top],
    [rect.left, rect.top + rect.height],
    [rect.left + rect.width, rect.top + rect.height],
  ].map(([x, y]) => {
    const dx = x - anchor;
    const dy = y;
    return { left: anchor + dx * cos - dy * sin, top: dx * sin + dy * cos };
  });
  const left = Math.min(...points.map((point) => point.left));
  const top = Math.min(...points.map((point) => point.top));
  const right = Math.max(...points.map((point) => point.left));
  const bottom = Math.max(...points.map((point) => point.top));
  return { left, top, width: right - left, height: bottom - top };
};

// 整藤会持续摆动；上报两个极角的并集，避免屏幕下方的实际卡片漂出交互矩形。
const swayBounds = (rect, anchor) => {
  const radians = VINE.swayDegrees * Math.PI / 180;
  return unionRect(rotatedRect(rect, anchor, -radians), rotatedRect(rect, anchor, radians));
};

const clipRect = (rect, viewportHeight, width = VINE.width) => {
  const top = Math.max(0, rect.top);
  const bottom = Math.min(viewportHeight, rect.top + rect.height);
  if (bottom <= top || rect.left + rect.width <= 0 || rect.left >= width) return null;
  return {
    id: rect.id,
    x: Math.max(0, rect.left),
    y: top,
    width: Math.min(width, rect.left + rect.width) - Math.max(0, rect.left),
    height: bottom - top,
  };
};

const withExtraInteractive = (interactive, extraInteractive, viewportHeight, width) => {
  const result = [...interactive];
  extraInteractive.forEach(({ id, rect }) => {
    if (!rect) return;
    const clipped = clipRect({
      id,
      left: rect.left,
      top: rect.top,
      width: rect.width,
      height: rect.height,
    }, viewportHeight, width);
    if (clipped) result.push(clipped);
  });
  return result;
};

/** 与页面 CSS 像素一致的交互/悬停区域；滚动时只移动藤茎、卡片和藤尖。 */
export function layoutRegions({
  mode,
  taskCount = 0,
  viewportHeight = 1080,
  scroll = 0,
  width = VINE.width,
  cardHeights = [],
  statusRect = null,
  extraInteractive = [],
  tipTop,
} = {}) {
  const tip = tipGeometry(mode, { taskCount, width, tailTop: tipTop });
  const anchor = anchorX(width);
  if (mode === 'hidden') {
    return { interactive: [], hover: [hotzone(width)] };
  }
  if (mode === 'peek') {
    const box = swayBounds({ ...tip, id: 'vine-peek-tip' }, anchor);
    const interactive = clipRect(box, viewportHeight, width);
    return {
      interactive: withExtraInteractive(interactive ? [{ ...interactive, id: 'vine-peek-tip' }] : [], extraInteractive, viewportHeight, width),
      hover: [hotzone(width)],
    };
  }

  const crown = crownGeometry(width);
  if (mode === 'stub') {
    const box = swayBounds(unionRect(crown, tip), anchor);
    const entry = clipRect({ ...box, id: 'vine-entry' }, viewportHeight, width);
    const interactive = entry ? [entry] : [];
    if (statusRect) {
      const rect = clipRect({
        id: 'vine-status',
        left: statusRect.left - 6,
        top: statusRect.top - 6,
        width: statusRect.width + 12,
        height: statusRect.height + 12,
      }, viewportHeight, width);
      if (rect) interactive.push(rect);
    }
    return { interactive: withExtraInteractive(interactive, extraInteractive, viewportHeight, width), hover: [hotzone(width)] };
  }

  const shiftedTip = { ...tip, top: tip.top - scroll, id: 'vine-tip' };
  const tipBottom = shiftedTip.top + shiftedTip.height;
  const topBox = swayBounds({ left: anchor - 22, top: 0, width: 44, height: 40 }, anchor);
  const stemBox = swayBounds({
    left: anchor - 18,
    top: 0,
    width: 36,
    height: Math.max(0, Math.min(viewportHeight, tipBottom)),
  }, anchor);
  const interactive = [
    clipRect({ ...topBox, id: 'vine-top' }, viewportHeight, width),
    clipRect({ ...stemBox, id: 'vine-stem' }, viewportHeight, width),
  ].filter(Boolean);
  for (let index = 0; index < taskCount; index += 1) {
    const card = cardGeometry(index, width);
    const height = Math.max(VINE.minimumCardHeight, Number(cardHeights[index]) || VINE.minimumCardHeight);
    const box = swayBounds({
      left: card.left - 4,
      top: card.top - 8 - scroll,
      width: card.width + 8,
      height: height + 12,
    }, anchor);
    const rect = clipRect({ ...box, id: `vine-card-${index}` }, viewportHeight, width);
    if (rect) interactive.push(rect);
  }
  const tipBox = swayBounds(shiftedTip, anchor);
  const tipRect = clipRect({ ...tipBox, id: 'vine-tip' }, viewportHeight, width);
  if (tipRect) interactive.push(tipRect);
  if (statusRect) {
    const rect = clipRect({
      id: 'vine-status',
      left: statusRect.left - 6,
      top: statusRect.top - 6,
      width: statusRect.width + 12,
      height: statusRect.height + 12,
    }, viewportHeight, width);
    if (rect) interactive.push(rect);
  }
  return { interactive: withExtraInteractive(interactive, extraInteractive, viewportHeight, width), hover: [hotzone(width)] };
}

const TRANSITIONS = Object.freeze({
  stub: Object.freeze({ open: 'open', hide: 'hidden' }),
  open: Object.freeze({ close: 'stub', hide: 'hidden' }),
  hidden: Object.freeze({ peek: 'peek', activate: 'stub' }),
  peek: Object.freeze({ plant: 'stub', leave: 'hidden', activate: 'stub', open: 'open' }),
});

export function createModeMachine(initial = 'stub') {
  if (!VINE_MODES.includes(initial)) throw new Error(`unknown vine mode: ${initial}`);
  let mode = initial;
  return {
    get mode() { return mode; },
    transition(event) {
      const next = TRANSITIONS[mode][event];
      if (!next) throw new Error(`invalid vine transition: ${mode} -> ${event}`);
      mode = next;
      return mode;
    },
  };
}

/** 贴边窗口不会因自身出现而获得焦点，因此用轻量轮询补足焦点/可见性刷新。 */
export const shouldRefreshBoard = ({
  mode,
  visibilityState = 'visible',
  busy = false,
  interacting = false,
}) => (
  visibilityState === 'visible'
  && !busy
  && (mode === 'hidden' || mode === 'peek' || !interacting)
);
