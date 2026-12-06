import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CONFIRM_PHRASE,
  CONFIRM_ACTIONS,
  confirmPlan,
  confirmReady,
  confirmText,
} from '../../ui/vine/confirm.js';
import { actionPayload } from '../../ui/task-actions.js';

const plain = { id: 1, title: '买打印纸', status: 'open', manual: true };
const important = { ...plain, id: 2, important: true };

test('完成与删除使用各自固定的确认短语', () => {
  assert.deepEqual(CONFIRM_PHRASE, { done: '我确认完成', delete: '我确认删除' });
  assert.deepEqual(CONFIRM_ACTIONS, ['done', 'delete']);
});

test('普通任务的完成与删除只需要勾选复选框', () => {
  const done = confirmPlan(plain, 'done');
  assert.equal(done.mode, 'checkbox');
  assert.equal(done.important, false);
  assert.equal(done.checkboxLabel, '确认完成这条待办');
  assert.equal(done.confirmLabel, '确认完成');
  assert.equal(done.hint, '');
  assert.equal(done.title, '完成这条待办？');

  const remove = confirmPlan(plain, 'delete');
  assert.equal(remove.mode, 'checkbox');
  assert.equal(remove.checkboxLabel, '确认删除这条待办');
  assert.equal(remove.confirmLabel, '确认删除');
  assert.equal(remove.title, '删除这条待办？');
});

test('重要任务必须输入精确短语才允许确认', () => {
  const done = confirmPlan(important, 'done');
  assert.equal(done.mode, 'phrase');
  assert.equal(done.phrase, '我确认完成');
  assert.match(done.hint, /我确认完成/);

  const remove = confirmPlan(important, 'delete');
  assert.equal(remove.mode, 'phrase');
  assert.equal(remove.phrase, '我确认删除');
  assert.match(remove.hint, /我确认删除/);
});

test('确认级别按整批任务决定：批次里藏着重要任务也要输入短语', () => {
  // 代表卡片是普通任务，批次里的重复消息却是重要任务。
  const mixed = confirmPlan(plain, 'done', [plain, important]);
  assert.equal(mixed.important, true);
  assert.equal(mixed.mode, 'phrase');
  assert.equal(confirmReady(mixed, { checked: true }), false);
  assert.equal(confirmReady(mixed, { typed: '我确认完成' }), true);
  assert.equal(confirmText(mixed, { typed: '我确认完成' }), '我确认完成');

  const allPlain = confirmPlan(plain, 'done', [plain, { ...plain, id: 3 }]);
  assert.equal(allPlain.important, false);
  assert.equal(allPlain.mode, 'checkbox');
  assert.equal(confirmText(allPlain, { checked: true }), '');

  const allImportant = confirmPlan(important, 'done', [important, { ...important, id: 4 }]);
  assert.equal(allImportant.mode, 'phrase');

  // 不传批次时退回单条任务本身的标记。
  assert.equal(confirmPlan(plain, 'done').mode, 'checkbox');
  assert.equal(confirmPlan(important, 'done').mode, 'phrase');
  assert.equal(confirmPlan(plain, 'done', []).mode, 'checkbox');
});

test('普通任务未勾选时确认按钮不可用，勾选后可用', () => {
  const plan = confirmPlan(plain, 'done');
  assert.equal(confirmReady(plan, { checked: false }), false);
  assert.equal(confirmReady(plan, { checked: true }), true);
  assert.equal(confirmReady(plan, { checked: true, typed: '我确认完成' }), true);
  assert.equal(confirmReady(plan, {}), false);
});

test('重要任务只有完整输入短语才可用，缺字、错字、多字都不行', () => {
  const plan = confirmPlan(important, 'delete');
  assert.equal(confirmReady(plan, { typed: '' }), false);
  assert.equal(confirmReady(plan, { typed: '我确认' }), false);
  assert.equal(confirmReady(plan, { typed: '我确认删' }), false);
  assert.equal(confirmReady(plan, { typed: '我确认删除这条' }), false);
  assert.equal(confirmReady(plan, { typed: '确认删除' }), false);
  assert.equal(confirmReady(plan, { checked: true }), false);
  assert.equal(confirmReady(plan, { typed: '我确认删除' }), true);
  assert.equal(confirmReady(plan, { typed: '  我确认删除  ' }), true);
});

test('重要任务的完成与删除短语不能互相替代', () => {
  const done = confirmPlan(important, 'done');
  const remove = confirmPlan(important, 'delete');
  assert.equal(confirmReady(done, { typed: '我确认删除' }), false);
  assert.equal(confirmReady(remove, { typed: '我确认完成' }), false);
  assert.equal(confirmReady(done, { typed: '我确认完成' }), true);
  assert.equal(confirmReady(remove, { typed: '我确认删除' }), true);
});

test('confirmText 只在重要任务短语匹配时给出，普通任务为空', () => {
  const plainPlan = confirmPlan(plain, 'done');
  assert.equal(confirmText(plainPlan, { checked: true }), '');
  assert.equal(confirmText(plainPlan, { checked: false }), '');

  const importantPlan = confirmPlan(important, 'delete');
  assert.equal(confirmText(importantPlan, { typed: '我确认删' }), '');
  assert.equal(confirmText(importantPlan, { typed: '我确认删除' }), '我确认删除');
  assert.equal(confirmText(null, { typed: '我确认删除' }), '');
});

test('确认短语随 tasks.action 一起提交，取消则不产生任何请求体', () => {
  const done = confirmPlan(important, 'done');
  const remove = confirmPlan(important, 'delete');
  assert.deepEqual(actionPayload(2, 'done', confirmText(done, { typed: '我确认完成' })), {
    id: '2',
    action: 'done',
    confirmText: '我确认完成',
  });
  assert.deepEqual(actionPayload(2, 'delete', confirmText(remove, { typed: '我确认删除' })), {
    id: '2',
    action: 'delete',
    confirmText: '我确认删除',
  });
  // 未确认或取消时没有短语，请求体保持旧形状。
  assert.deepEqual(actionPayload(2, 'done', confirmText(done, { typed: '' })), {
    id: '2',
    action: 'done',
  });
});

test('忽略与重新打开不走分级确认', () => {
  assert.deepEqual(actionPayload(2, 'dismiss'), { id: '2', action: 'dismiss' });
  assert.deepEqual(actionPayload(2, 'reopen'), { id: '2', action: 'reopen' });
  assert.equal(confirmPlan(important, 'dismiss').action, 'done');
});
