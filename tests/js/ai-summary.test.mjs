import test from 'node:test';
import assert from 'node:assert/strict';

import {
  aiSummaryView,
  aiSummaryButtonState,
  aiSummaryRetryFeedback,
  shouldLoadAISummary,
  summaryShortTitle,
  displayTitle,
  SHORT_TITLE_LIMIT,
} from '../../ui/vine/ai-summary.js';

const cachedResult = {
  ok: true,
  enabled: true,
  summary: '一段中文展示总结',
  keyPoints: ['要点一', '要点二'],
  cached: true,
  generatedAt: '2026-12-06T10:00:00',
  inputTruncated: false,
};

test('关闭 AI 时总结区隐藏且不会自动加载', () => {
  const view = aiSummaryView({ enabled: false, loading: false, result: cachedResult });
  assert.equal(view.visible, false);
  assert.equal(shouldLoadAISummary({ known: true, enabled: false }), false);
});

test('总结区首次打开显示加载状态，缓存命中直接展示内容', () => {
  const loading = aiSummaryView({ enabled: true, known: true, loading: true });
  assert.equal(loading.visible, true);
  assert.equal(loading.loading, true);
  assert.equal(loading.summary, '');

  const cached = aiSummaryView({ enabled: true, known: true, result: cachedResult });
  assert.equal(cached.visible, true);
  assert.equal(cached.loading, false);
  assert.equal(cached.summary, '一段中文展示总结');
  assert.deepEqual(cached.keyPoints, ['要点一', '要点二']);
  assert.equal(cached.cached, true);
  assert.equal(cached.truncationHint, '');
});

test('输入截断时显示明确提示，不展示固定免责声明', () => {
  const view = aiSummaryView({
    enabled: true,
    known: true,
    result: { ...cachedResult, inputTruncated: true },
  });
  assert.equal(view.inputTruncated, true);
  assert.match(view.truncationHint, /截取首尾/);
  assert.equal(view.disclaimer, '');
});

test('总结失败仍可展开原文并允许手动重试', () => {
  const view = aiSummaryView({
    enabled: true,
    known: true,
    result: { ok: false, enabled: true, error: '总结生成失败，请稍后重试', inputTruncated: true },
  });
  assert.equal(view.visible, true);
  assert.equal(view.error, '总结生成失败，请稍后重试');
  assert.equal(view.inputTruncated, true);
  assert.match(view.truncationHint, /截取首尾/);
  assert.equal(view.canExpandOriginal, true);
  assert.equal(view.canRetry, true);
});

test('自动加载每个任务只触发一次，手动重试不受已有结果阻止', () => {
  assert.equal(shouldLoadAISummary({ known: true, enabled: true }), true);
  assert.equal(shouldLoadAISummary({ known: true, enabled: true, loading: true }), false);
  assert.equal(shouldLoadAISummary({ known: true, enabled: true, hasResult: true }), false);
  assert.equal(shouldLoadAISummary({ known: true, enabled: true, hasError: true }), false);
  assert.equal(shouldLoadAISummary({ known: true, enabled: true, cooldown: true }), false);
  assert.equal(shouldLoadAISummary({ known: false, enabled: true }), false);
});

test('失败冷却显示剩余时间与手动重试入口，不隐藏原文', () => {
  const view = aiSummaryView({
    enabled: true,
    known: true,
    result: {
      ok: false,
      enabled: true,
      error: '连接超时，请检查网络或端点地址',
      cooldown: true,
      retryAfterSeconds: 300,
    },
  });
  assert.equal(view.visible, true);
  assert.equal(view.error, '连接超时，请检查网络或端点地址');
  assert.equal(view.cooldown, true);
  assert.equal(view.retryAfterSeconds, 300);
  assert.match(view.cooldownHint, /5 分钟内不会自动重试/);
  assert.match(view.cooldownHint, /重新总结/);
  assert.equal(view.canRetry, true);
  assert.equal(view.canExpandOriginal, true);
  assert.deepEqual(aiSummaryButtonState({ loading: false, refreshing: false }), {
    retryDisabled: false,
    retryLabel: '重新总结',
    expandDisabled: false,
  });
});

test('手动重试成功和失败都有明确反馈', () => {
  assert.deepEqual(aiSummaryRetryFeedback({ ok: true }), {
    notice: '总结已更新',
    error: '',
  });
  const succeeded = aiSummaryView({
    enabled: true,
    known: true,
    result: { ...cachedResult, cached: false },
    notice: aiSummaryRetryFeedback({ ok: true }).notice,
  });
  assert.equal(succeeded.notice, '总结已更新');
  assert.equal(succeeded.error, '');
  assert.deepEqual(aiSummaryRetryFeedback({ ok: false, error: '请求被限流或额度不足，请稍后重试' }), {
    notice: '',
    error: '重新总结失败：请求被限流或额度不足，请稍后重试',
  });
  const failed = aiSummaryView({
    enabled: true,
    known: true,
    error: aiSummaryRetryFeedback({ ok: false, error: '连接超时' }).error,
  });
  assert.match(failed.error, /^重新总结失败：/);
  assert.equal(failed.canExpandOriginal, true);
});

test('重新总结按钮在加载和刷新时禁用并显示对应文案', () => {
  assert.deepEqual(aiSummaryButtonState({ loading: true, refreshing: false }), {
    retryDisabled: true,
    retryLabel: '正在加载…',
    expandDisabled: false,
  });
  assert.deepEqual(aiSummaryButtonState({ loading: false, refreshing: true }), {
    retryDisabled: true,
    retryLabel: '正在总结…',
    expandDisabled: false,
  });
  assert.deepEqual(aiSummaryButtonState({ loading: false, refreshing: false }), {
    retryDisabled: false,
    retryLabel: '重新总结',
    expandDisabled: false,
  });
});

test('展示层防御性限制关键信息为三条且每条不超过六十字', () => {
  const view = aiSummaryView({
    enabled: true,
    known: true,
    result: {
      ...cachedResult,
      summary: '摘'.repeat(240),
      keyPoints: ['一'.repeat(70), '二'.repeat(70), '三'.repeat(70), '四'.repeat(70)],
    },
  });
  assert.equal(Array.from(view.summary).length, 200);
  assert.equal(view.keyPoints.length, 3);
  assert.ok(view.keyPoints.every((item) => Array.from(item).length <= 60));
});

test('短标题缺失、空白、类型不对或总结失败时都回退原标题', () => {
  assert.equal(summaryShortTitle(null), '');
  assert.equal(summaryShortTitle({}), '');
  assert.equal(summaryShortTitle({ shortTitle: '   ' }), '');
  assert.equal(summaryShortTitle({ shortTitle: 123 }), '');
  assert.equal(summaryShortTitle({ ok: false, shortTitle: '周计划' }), '');
  assert.equal(summaryShortTitle({ shortTitle: '  周计划  ' }), '周计划');

  assert.equal(displayTitle({ title: '整理本周计划' }, { shortTitle: '周计划' }), '周计划');
  assert.equal(displayTitle({ title: '整理本周计划' }, null), '整理本周计划');
  assert.equal(displayTitle({ title: '整理本周计划' }, { ok: false, shortTitle: '周计划' }), '整理本周计划');
  assert.equal(displayTitle({ title: '  整理  本周计划 ' }, null), '整理 本周计划');
  assert.equal(displayTitle({ title: '' }, null), '未命名待办');
});

test('短标题超长时截断并加省略号', () => {
  const short = summaryShortTitle({ shortTitle: '标'.repeat(SHORT_TITLE_LIMIT + 10) });
  assert.equal(Array.from(short).length, SHORT_TITLE_LIMIT);
  assert.ok(short.endsWith('…'));
  assert.equal(summaryShortTitle({ shortTitle: '标'.repeat(SHORT_TITLE_LIMIT) }).length, SHORT_TITLE_LIMIT);
});

test('总结视图同时给出短标题，失败或关闭时不给出', () => {
  const ready = aiSummaryView({
    enabled: true,
    known: true,
    result: { ...cachedResult, shortTitle: '周计划' },
  });
  assert.equal(ready.shortTitle, '周计划');

  const failed = aiSummaryView({
    enabled: true,
    known: true,
    result: { ok: false, error: '总结生成失败', shortTitle: '周计划' },
  });
  assert.equal(failed.shortTitle, '');

  const hidden = aiSummaryView({ enabled: false, result: { ...cachedResult, shortTitle: '周计划' } });
  assert.equal(hidden.shortTitle, '');
});
