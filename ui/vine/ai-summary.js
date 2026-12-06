/** 藤蔓详情 AI 展示总结的纯展示规则；不读取 DOM 或发起 RPC。 */

const textLength = (value) => Array.from(String(value ?? '')).length;

const limitText = (value, limit) => {
  const text = String(value ?? '').trim();
  if (textLength(text) <= limit) return text;
  return `${Array.from(text).slice(0, limit - 1).join('').trimEnd()}…`;
};

/** 卡片短标题的防御性上限：AI 偶尔会回长句，超出部分截断并加省略号。 */
export const SHORT_TITLE_LIMIT = 40;

/** 从 tasks.summary 响应里取短标题；缺失、空白、类型不对或总结失败都视为尚未生成。 */
export function summaryShortTitle(result) {
  if (result?.ok === false) return '';
  const value = result?.shortTitle;
  if (typeof value !== 'string') return '';
  const text = value.replace(/\s+/g, ' ').trim();
  return text ? limitText(text, SHORT_TITLE_LIMIT) : '';
}

/** 卡片与详情标题：优先 AI 短标题，尚未生成或失败时回退原标题。 */
export function displayTitle(task, result) {
  const short = summaryShortTitle(result);
  if (short) return short;
  const title = String(task?.title ?? '').replace(/\s+/g, ' ').trim();
  return title || '未命名待办';
}

const CLOCK_TIME = String.raw`(?:[01]?\d|2[0-3])[:：][0-5]\d(?:[:：][0-5]\d)?(?!\d)`;
const WRITTEN_TIME = String.raw`(?:凌晨|早上|上午|中午|下午|傍晚|晚上)[ \t]*(?:${CLOCK_TIME}|(?:\d{1,2}|[一二两三四五六七八九十]{1,3})点(?:半|\d{1,2}分)?)`;
const CALENDAR_DATE = [
  String.raw`(?<!\d)(?:\d{4}年[ \t]*)?(?:1[0-2]|0?[1-9])月[ \t]*(?:3[01]|[12]\d|0?[1-9])[日号]`,
  String.raw`(?<!\d)\d{4}[-/](?:1[0-2]|0?[1-9])[-/](?:3[01]|[12]\d|0?[1-9])(?!\d)`,
  '今天|明天|后天|今日|明日|(?:本|这|下)?(?:周|星期)[一二三四五六日天]',
].join('|');
const SCHEDULE = new RegExp(String.raw`(?:${CALENDAR_DATE})(?:[T \t]*(?:${WRITTEN_TIME}|${CLOCK_TIME}))?|${WRITTEN_TIME}|(?<![\d:：])${CLOCK_TIME}`, 'gu');

/** 只标记摘要中已经出现的日期和时间，不解释或补写截止时间。 */
export function summaryTextParts(text) {
  const parts = [];
  let offset = 0;
  for (const match of text.matchAll(SCHEDULE)) {
    if (match.index > offset) parts.push({ text: text.slice(offset, match.index), time: false });
    parts.push({ text: match[0], time: true });
    offset = match.index + match[0].length;
  }
  if (offset < text.length) parts.push({ text: text.slice(offset), time: false });
  return parts;
}

export function shouldLoadAISummary({
  known = false,
  enabled = false,
  loading = false,
  hasResult = false,
  hasError = false,
  cooldown = false,
} = {}) {
  return known && enabled && !loading && !hasResult && !hasError && !cooldown;
}

export function aiSummaryRetryFeedback({ ok = false, error = '' } = {}) {
  if (ok) return { notice: '总结已更新', error: '' };
  return {
    notice: '',
    error: `重新总结失败：${String(error || '请稍后重试')}`,
  };
}

export function aiSummaryButtonState({ loading = false, refreshing = false } = {}) {
  const busy = loading || refreshing;
  return {
    retryDisabled: busy,
    retryLabel: refreshing ? '正在总结…' : (loading ? '正在加载…' : '重新总结'),
    expandDisabled: false,
  };
}

export function aiSummaryView({
  known = true,
  enabled = true,
  loading = false,
  refreshing = false,
  result = null,
  error = '',
  notice = '',
} = {}) {
  if (!known || !enabled || result?.enabled === false) {
    return {
      visible: false,
      loading: false,
      refreshing: false,
      summary: '',
      shortTitle: '',
      keyPoints: [],
      cached: false,
      inputTruncated: false,
      truncationHint: '',
      error: '',
      notice: '',
      cooldown: false,
      retryAfterSeconds: 0,
      cooldownHint: '',
      canRetry: false,
      canExpandOriginal: false,
      disclaimer: '',
    };
  }

  const failed = result?.ok === false;
  const message = String(error || (failed ? result?.error : '') || '');
  const summary = failed ? '' : limitText(result?.summary, 200);
  const keyPoints = failed ? [] : (Array.isArray(result?.keyPoints) ? result.keyPoints : [])
    .filter((item) => typeof item === 'string' && item.trim())
    .map((item) => limitText(item, 60))
    .filter((item, index, all) => item && all.indexOf(item) === index)
    .slice(0, 3);
  const inputTruncated = result?.inputTruncated === true;
  const cooldown = failed && result?.cooldown === true;
  const rawRetryAfter = Number(result?.retryAfterSeconds);
  const retryAfterSeconds = cooldown && Number.isFinite(rawRetryAfter)
    ? Math.max(0, Math.ceil(rawRetryAfter))
    : 0;
  const retryLabel = retryAfterSeconds >= 60
    ? `${Math.ceil(retryAfterSeconds / 60)} 分钟`
    : `${retryAfterSeconds} 秒`;
  const cooldownWindow = retryAfterSeconds > 0 ? `${retryLabel}内` : '短时间内';
  return {
    visible: true,
    loading: !!loading && !result,
    refreshing: !!refreshing,
    summary,
    shortTitle: failed ? '' : summaryShortTitle(result),
    keyPoints,
    cached: !failed && result?.cached === true,
    inputTruncated,
    truncationHint: inputTruncated ? '原文较长，已截取首尾内容生成总结。' : '',
    error: message,
    notice: String(notice || ''),
    cooldown,
    retryAfterSeconds,
    cooldownHint: cooldown
      ? `上次总结失败，${cooldownWindow}不会自动重试；可点击「重新总结」立即重试。`
      : '',
    canRetry: !loading && !refreshing,
    canExpandOriginal: true,
    disclaimer: '',
  };
}
