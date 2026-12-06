import test from 'node:test';
import assert from 'node:assert/strict';

import {
  VINE,
  URGENCY,
  URGENCY_SEPARATOR,
  parseDeadline,
  deadlineDayOffset,
  urgencyOf,
  urgencyPrefix,
  urgencyTitle,
} from '../../ui/vine/logic.js';

const NOW = new Date(2026, 11, 6, 10, 0, 0); // 2026-12-06 10:00 本地时间
const at = (days, time = '23:59:00') => {
  const date = new Date(2026, 11, 6 + days, 23, 59, 0);
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${time}`;
};
const base = { status: 'open' };

test('紧迫度优先级固定为 逾期 > 紧急 > 今天截止 > 3 天内 > 7 天内 > 待办', () => {
  assert.deepEqual(
    ['overdue', 'urgent', 'today', 'soon', 'week', 'todo'].map((id) => URGENCY[id].id),
    ['overdue', 'urgent', 'today', 'soon', 'week', 'todo'],
  );
  assert.deepEqual(
    ['overdue', 'urgent', 'today', 'soon', 'week', 'todo'].map((id) => URGENCY[id].label),
    ['逾期', '紧急', '今天截止', '即将截止', '本周截止', '待办'],
  );
  assert.equal(URGENCY.overdue.rank > URGENCY.urgent.rank, true);
  assert.equal(URGENCY.urgent.rank > URGENCY.today.rank, true);
  assert.equal(URGENCY.today.rank > URGENCY.soon.rank, true);
  assert.equal(URGENCY.soon.rank > URGENCY.week.rank, true);
  assert.equal(URGENCY.week.rank > URGENCY.todo.rank, true);
  assert.equal(VINE.urgencySoonDays, 3);
  assert.equal(VINE.urgencyWeekDays, 7);
});

test('逾期标记优先于紧急标记，紧急优先于截止时间', () => {
  assert.equal(urgencyOf({ ...base, overdue: true, urgent: true }, { now: NOW }), URGENCY.overdue);
  assert.equal(urgencyOf({ ...base, urgent: true, deadlineRaw: at(0) }, { now: NOW }), URGENCY.urgent);
  assert.equal(urgencyOf({ ...base, overdue: true, deadlineRaw: at(5) }, { now: NOW }), URGENCY.overdue);
});

test('截止时间按自然日给出今天、三天内、七天内与待办', () => {
  assert.equal(urgencyOf({ ...base, deadlineRaw: at(0) }, { now: NOW }), URGENCY.today);
  assert.equal(urgencyOf({ ...base, deadlineRaw: at(1) }, { now: NOW }), URGENCY.soon);
  assert.equal(urgencyOf({ ...base, deadlineRaw: at(3) }, { now: NOW }), URGENCY.soon);
  assert.equal(urgencyOf({ ...base, deadlineRaw: at(4) }, { now: NOW }), URGENCY.week);
  assert.equal(urgencyOf({ ...base, deadlineRaw: at(7) }, { now: NOW }), URGENCY.week);
  assert.equal(urgencyOf({ ...base, deadlineRaw: at(8) }, { now: NOW }), URGENCY.todo);
  assert.equal(urgencyOf({ ...base }, { now: NOW }), URGENCY.todo);
  assert.equal(urgencyOf({ ...base, deadlineRaw: 'not-a-date' }, { now: NOW }), URGENCY.todo);
});

test('没有逾期标记但截止日已过同样算逾期', () => {
  assert.equal(urgencyOf({ ...base, deadlineRaw: at(-1) }, { now: NOW }), URGENCY.overdue);
  assert.equal(urgencyOf({ ...base, deadlineRaw: at(-30) }, { now: NOW }), URGENCY.overdue);
});

test('已完成任务不再显示任何紧迫度', () => {
  assert.equal(urgencyOf({ status: 'done', overdue: true, deadlineRaw: at(-2) }, { now: NOW }), URGENCY.todo);
  assert.equal(urgencyOf({ status: 'candidate', deadlineRaw: at(0) }, { now: NOW }), URGENCY.today);
});

test('置顶不参与紧迫度计算', () => {
  assert.equal(urgencyOf({ ...base, pinned: true }, { now: NOW }), URGENCY.todo);
  assert.equal(urgencyOf({ ...base, pinned: true, deadlineRaw: at(2) }, { now: NOW }), URGENCY.soon);
  assert.equal(urgencyOf({ ...base, pinned: true, overdue: true }, { now: NOW }), URGENCY.overdue);
});

test('重要标记同样不改变紧迫度', () => {
  assert.equal(urgencyOf({ ...base, important: true }, { now: NOW }), URGENCY.todo);
  assert.equal(urgencyOf({ ...base, important: true, deadlineRaw: at(0) }, { now: NOW }), URGENCY.today);
});

test('紧迫度只由输入决定，同一输入重复计算结果一致', () => {
  const task = { ...base, urgent: false, deadlineRaw: at(2) };
  const first = urgencyOf(task, { now: NOW });
  const second = urgencyOf(task, { now: NOW });
  assert.equal(first, second);
  assert.equal(first.id, 'soon');
});

test('截止时间按本地日历解析，只有日期时补到当天最后一刻', () => {
  const parsed = parseDeadline('2026-12-06');
  assert.equal(parsed.getFullYear(), 2026);
  assert.equal(parsed.getMonth(), 11);
  assert.equal(parsed.getDate(), 6);
  assert.equal(parsed.getHours(), 23);
  assert.equal(parsed.getMinutes(), 59);
  assert.equal(parseDeadline(''), null);
  assert.equal(parseDeadline(null), null);
  assert.equal(parseDeadline('不是时间'), null);
  assert.equal(deadlineDayOffset(parseDeadline(at(2)), NOW), 2);
  assert.equal(deadlineDayOffset(parseDeadline(at(-1)), NOW), -1);
  assert.equal(deadlineDayOffset(null, NOW), null);
});

test('标题前缀是紧迫度文案加全角竖线', () => {
  assert.equal(URGENCY_SEPARATOR, '｜');
  assert.equal(urgencyPrefix({ ...base, overdue: true }, { now: NOW }), '逾期｜');
  assert.equal(urgencyPrefix({ ...base, urgent: true }, { now: NOW }), '紧急｜');
  assert.equal(urgencyPrefix({ ...base, deadlineRaw: at(0) }, { now: NOW }), '今天截止｜');
  assert.equal(urgencyPrefix({ ...base, deadlineRaw: at(2) }, { now: NOW }), '即将截止｜');
  assert.equal(urgencyPrefix({ ...base, deadlineRaw: at(6) }, { now: NOW }), '本周截止｜');
  assert.equal(urgencyPrefix({ ...base }, { now: NOW }), '待办｜');
});

test('卡片与详情标题用紧迫度前缀加短标题，缺短标题时回退原标题', () => {
  const task = { ...base, title: '整理本周计划', deadlineRaw: at(0) };
  assert.equal(urgencyTitle(task, { now: NOW }), '今天截止｜整理本周计划');
  assert.equal(urgencyTitle(task, { shortTitle: '周计划梳理', now: NOW }), '今天截止｜周计划梳理');
  assert.equal(urgencyTitle(task, { shortTitle: '   ', now: NOW }), '今天截止｜整理本周计划');
  assert.equal(urgencyTitle(task, { shortTitle: '  多  余  空白 ', now: NOW }), '今天截止｜多 余 空白');
  assert.equal(urgencyTitle({ ...base, title: '' }, { now: NOW }), '待办｜未命名待办');
  assert.equal(urgencyTitle({ ...base, title: '甲', overdue: true }, { shortTitle: '乙', now: NOW }), '逾期｜乙');
});
