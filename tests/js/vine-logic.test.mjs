import test from 'node:test';
import assert from 'node:assert/strict';

import {
  VINE,
  anchorX,
  stemX,
  nodeY,
  cardTop,
  cardAppearDelay,
  openLength,
  stemLength,
  tipGeometry,
  crownGeometry,
  cardGeometry,
  alertTone,
  isEmptyVisible,
  leafLayout,
  CROWN_LEAVES,
  maxScroll,
  clampScroll,
  layoutRegions,
  createModeMachine,
  vineMenuItems,
  shouldRefreshBoard,
  shouldBeginDrag,
  dragDropIndex,
  isDuplicateText,
  flingOutcome,
  flingGestureReady,
  flingPointerActive,
  flingLift,
  blurActions,
} from '../../ui/vine/logic.js';

test('藤锚点距右边 205px，首个挂点和卡片坐标遵循原型', () => {
  assert.equal(VINE.width, 480);
  assert.equal(anchorX(), 275);
  assert.equal(stemX(0), 275);
  assert.equal(nodeY(0), 70);
  assert.equal(nodeY(4), 334);
  assert.equal(cardTop(0), 82);
  assert.equal(cardTop(4), 346);
  assert.deepEqual([0, 1, 2, 3, 4].map(cardAppearDelay), [220, 310, 400, 490, 580]);

  const left = cardGeometry(0);
  assert.equal(left.isLeft, true);
  assert.equal(left.width, 176);
  assert.equal(left.left, stemX(70) - 22 - 176);
  assert.equal(left.top, 82);

  const right = cardGeometry(1);
  assert.equal(right.isLeft, false);
  assert.equal(right.width, 150);
  assert.equal(right.left, stemX(136) + 22);
  assert.equal(right.top, 148);
});

test('5 条、3 条和空场景的藤长与藤尖尺寸正确', () => {
  assert.equal(openLength(5), 364);
  assert.equal(openLength(3), 232);
  assert.equal(openLength(0), 34);

  const stub = tipGeometry('stub', { taskCount: 5 });
  assert.equal(stub.imageHeight, 58);
  assert.equal(stub.height, 58 * 0.56);
  assert.equal(stub.width, 58 * 2 / 3);
  assert.equal(stub.top, 2);

  const open = tipGeometry('open', { taskCount: 5 });
  assert.equal(open.imageHeight, 96);
  assert.equal(open.height, 96 * 0.56);
  assert.equal(open.top, 358);
  assert.equal(open.top + open.height, 411.76);
});

test('展开的高卡片会把藤尖和可滚动范围推到卡片下方', () => {
  const tip = tipGeometry('open', { taskCount: 6, tailTop: 700 });
  assert.equal(tip.top, 700);
  assert.equal(tip.left, stemX(700) - tip.width / 2);

  const regions = layoutRegions({ mode: 'open', taskCount: 6, viewportHeight: 900, tipTop: 700 });
  const tipRect = regions.interactive.find((rect) => rect.id === 'vine-tip');
  assert.ok(tipRect.y <= 700);
  assert.ok(tipRect.y + tipRect.height >= 700 + tip.height);

  const base = maxScroll({ taskCount: 6, viewportHeight: 720 });
  const expanded = maxScroll({ taskCount: 6, viewportHeight: 720, extraBottom: 300 });
  assert.equal(base, 0);
  assert.ok(Math.abs(expanded - 103.76) < 1e-9);
});

test('滚动上限按实测内容高度计算，较高的末张卡片也能完整滚进视口', () => {
  // 5 条待办、视口 400px：末张卡片实测底边 420.24px，比按任务数估算的藤尾更低。
  const estimate = maxScroll({ taskCount: 5, viewportHeight: 400, contentBottom: 420.24 });
  assert.ok(Math.abs(estimate - 68.24) < 1e-9);
  assert.ok(Math.abs(clampScroll(1000, { taskCount: 5, viewportHeight: 400, contentBottom: 420.24 }) - 68.24) < 1e-9);
  // 滚到底时末张卡片底边 420.24 - 68.24 = 352，落在视口内（400 - 40 内边距）
  assert.ok(420.24 - estimate <= 360);
  // 没有实测高度时退回按任务数与藤尖估算，保持旧行为。
  const fallback = maxScroll({ taskCount: 5, viewportHeight: 400 });
  assert.ok(fallback < estimate);
  assert.equal(clampScroll(-5, { taskCount: 5, viewportHeight: 400, contentBottom: 420.24 }), 0);
});

test('标题与备注忽略空白和大小写后相同即视为重复', () => {
  assert.equal(isDuplicateText('近期二号门通知', '近期二号门通知'), true);
  assert.equal(isDuplicateText('近期 二号门\n通知', '近期二号门通知'), true);
  assert.equal(isDuplicateText('Men', 'men'), true);
  assert.equal(isDuplicateText('近期二号门通知', '近期二号门通知（补充）'), false);
  assert.equal(isDuplicateText('', ''), false);
  assert.equal(isDuplicateText(null, undefined), false);
  assert.equal(isDuplicateText('有内容', ''), false);
});

test('收拢入口覆盖藤尖、顶簇及整藤摆动的极角', () => {
  const tip = tipGeometry('stub');
  const crown = crownGeometry();
  const regions = layoutRegions({ mode: 'stub', taskCount: 5, viewportHeight: 1080 });
  assert.equal(regions.interactive.length, 1);
  const entry = regions.interactive[0];
  assert.equal(entry.id, 'vine-entry');
  assert.ok(entry.x <= Math.min(crown.left, tip.left));
  assert.ok(entry.x + entry.width >= Math.max(crown.left + crown.width, tip.left + tip.width));
  assert.ok(entry.y <= 0);
  assert.ok(entry.y + entry.height >= 40);
  assert.ok(entry.width < 60 && entry.height < 50);
  assert.deepEqual(regions.hover, [{ id: 'vine-hotzone', x: 240, y: 0, width: 240, height: 14 }]);
});

test('展开区域包含藤顶、藤茎、每张卡片和藤尖', () => {
  const regions = layoutRegions({ mode: 'open', taskCount: 5, viewportHeight: 1080 });
  assert.deepEqual(regions.interactive.map((rect) => rect.id), [
    'vine-top',
    'vine-stem',
    'vine-card-0',
    'vine-card-1',
    'vine-card-2',
    'vine-card-3',
    'vine-card-4',
    'vine-tip',
  ]);
  const card = cardGeometry(0);
  const cardRect = regions.interactive[2];
  assert.ok(cardRect.x <= card.left - 4);
  assert.ok(cardRect.y <= card.top - 8);
  assert.ok(cardRect.x + cardRect.width >= card.left + card.width + 4);
  assert.ok(cardRect.y + cardRect.height >= card.top + 84 + 4);
  assert.ok(cardRect.width >= card.width + 8);
  assert.ok(cardRect.height >= 96);
  const tipRect = regions.interactive.at(-1);
  assert.ok(tipRect.y <= 358);
  assert.ok(tipRect.y + tipRect.height >= 411.76);
});

test('滚动后区域随内容移动并裁剪到窗口内', () => {
  const options = { taskCount: 5, viewportHeight: 400 };
  assert.ok(Math.abs(maxScroll(options) - 57.76) < 1e-9);
  assert.ok(Math.abs(clampScroll(100, options) - 57.76) < 1e-9);
  assert.equal(clampScroll(-10, options), 0);

  const regions = layoutRegions({ mode: 'open', taskCount: 5, viewportHeight: 300, scroll: 100 });
  const first = regions.interactive.find((rect) => rect.id === 'vine-card-0');
  assert.equal(first.y, 0);
  assert.ok(first.height > 70 && first.height < 80);
  const tip = regions.interactive.find((rect) => rect.id === 'vine-tip');
  assert.ok(tip.y < 258 && tip.y > 250);
  assert.ok(tip.y + tip.height >= 300);
  assert.ok(regions.interactive.every((rect) => rect.x >= 0 && rect.y >= 0 && rect.width >= 0 && rect.height >= 0));
});

test('隐藏与探头模式只上报热区和探出的藤尖', () => {
  assert.deepEqual(layoutRegions({
    mode: 'hidden',
    viewportHeight: 800,
    extraInteractive: [{ id: 'vine-toast', rect: { left: 0, top: 700, width: 200, height: 40 } }],
  }), {
    interactive: [],
    hover: [{ id: 'vine-hotzone', x: 240, y: 0, width: 240, height: 14 }],
  });
  const peek = layoutRegions({ mode: 'peek', viewportHeight: 800 });
  assert.equal(peek.interactive.length, 1);
  assert.equal(peek.interactive[0].id, 'vine-peek-tip');
  assert.equal(peek.hover[0].id, 'vine-hotzone');
});

test('藤蔓本体右键菜单按收拢、展开、探头状态显示对应操作', () => {
  const labels = (options) => vineMenuItems(options).map((item) => item.label);
  assert.deepEqual(labels({ mode: 'stub', writable: true }), ['新建待办', '收起藤蔓']);
  assert.deepEqual(labels({ mode: 'open', writable: true }), ['新建待办', '收回', '收起藤蔓']);
  assert.deepEqual(labels({ mode: 'peek', writable: true }), ['种下藤蔓', '新建待办']);
  assert.deepEqual(vineMenuItems({ mode: 'hidden', writable: true }), []);
});

test('只读藤蔓菜单保留查看状态操作但隐藏新建待办', () => {
  for (const mode of ['stub', 'open', 'peek']) {
    const items = vineMenuItems({ mode, writable: false });
    assert.equal(items.some((item) => item.id === 'create'), false);
  }
  assert.deepEqual(vineMenuItems({ mode: 'stub', writable: false }).map((item) => item.id), ['hide']);
  assert.deepEqual(vineMenuItems({ mode: 'open', writable: false }).map((item) => item.id), ['close', 'hide']);
  assert.deepEqual(vineMenuItems({ mode: 'peek', writable: false }).map((item) => item.id), ['plant']);
});

test('忙碌或新建中沿用既有规则，不重复提供新建入口', () => {
  for (const mode of ['stub', 'open', 'peek']) {
    for (const state of [{ busy: true }, { composerOpen: true }]) {
      const items = vineMenuItems({ mode, writable: true, ...state });
      assert.equal(items.some((item) => item.id === 'create'), false);
    }
  }
});

test('模式状态机支持展开、收起、探头与三种找回入口', () => {
  const machine = createModeMachine();
  assert.equal(machine.mode, 'stub');
  assert.equal(machine.transition('open'), 'open');
  assert.equal(machine.transition('close'), 'stub');
  assert.throws(() => machine.transition('close'), /invalid vine transition/);

  machine.transition('hide');
  assert.equal(machine.mode, 'hidden');
  assert.equal(machine.transition('peek'), 'peek');
  assert.equal(machine.transition('leave'), 'hidden');
  assert.equal(machine.transition('activate'), 'stub');

  machine.transition('hide');
  machine.transition('peek');
  assert.equal(machine.transition('plant'), 'stub');

  machine.transition('hide');
  machine.transition('peek');
  assert.equal(machine.transition('activate'), 'stub');
});

test('隐藏时藤尖完全移出屏幕，探头时从顶边露出半截', () => {
  const hidden = tipGeometry('hidden');
  const peek = tipGeometry('peek');
  const stub = tipGeometry('stub');
  assert.ok(hidden.top + hidden.height < 0);
  assert.equal(peek.top, 0);
  assert.equal(peek.height, VINE.curlStubHeight * VINE.curlVisibleRatio);
  assert.equal(stub.top, 2);
  assert.equal(stemLength('stub', 5), VINE.stemStub);
  assert.equal(stemLength('hidden', 5), 0);
  assert.equal(stemLength('peek', 5), 0);
});

test('收起手势与热区停留/离开/逾期提醒使用约定时长', () => {
  assert.equal(VINE.tipHideThreshold, 26);
  assert.equal(VINE.hotzoneDwellMs, 500);
  assert.equal(VINE.peekLeaveMs, 700);
  assert.equal(VINE.overduePeekMs, 2600);
});

test('收起时也定时刷新看板，编辑或忙碌时不会打断用户', () => {
  assert.equal(VINE.boardRefreshMs, 5000);
  assert.equal(shouldRefreshBoard({ mode: 'hidden', visibilityState: 'visible' }), true);
  assert.equal(shouldRefreshBoard({ mode: 'peek', visibilityState: 'visible' }), true);
  assert.equal(shouldRefreshBoard({ mode: 'hidden', visibilityState: 'hidden' }), false);
  assert.equal(shouldRefreshBoard({ mode: 'hidden', visibilityState: 'visible', busy: true }), false);
  assert.equal(shouldRefreshBoard({ mode: 'open', visibilityState: 'visible', interacting: true }), false);
  assert.equal(shouldRefreshBoard({ mode: 'stub', visibilityState: 'visible' }), true);
});

test('拖动必须超过 5px，恰好 5px 仍按单击处理', () => {
  assert.equal(VINE.dragThreshold, 5);
  assert.equal(shouldBeginDrag(0), false);
  assert.equal(shouldBeginDrag(5), false);
  assert.equal(shouldBeginDrag(-5), false);
  assert.equal(shouldBeginDrag(6), true);
  assert.equal(shouldBeginDrag(-6), true);
});

test('拖动落点不能越过最后一个置顶，并就近落到挂点', () => {
  const lower = dragDropIndex({ count: 5, pinnedCount: 2, top: -100 });
  assert.equal(lower.index, 2);
  assert.equal(lower.top, cardTop(2) - 26);

  const middle = dragDropIndex({ count: 5, pinnedCount: 2, top: cardTop(2) + VINE.nodeGap / 2 });
  assert.equal(middle.index, 3);
  assert.equal(middle.top, cardTop(2) + VINE.nodeGap / 2);

  const upper = dragDropIndex({ count: 5, pinnedCount: 2, top: 10000 });
  assert.equal(upper.index, 4);
  assert.equal(upper.top, cardTop(4) + 26);
});

test('没有置顶时可落到第一张，全部置顶时落点保持在末尾', () => {
  assert.equal(dragDropIndex({ count: 3, pinnedCount: 0, top: -100 }).index, 0);
  assert.equal(dragDropIndex({ count: 3, pinnedCount: 3, top: -100 }).index, 2);
});

test('逾期优先于紧急，紧急优先于无光', () => {
  assert.equal(alertTone([{ urgent: true }]), 'amber');
  assert.equal(alertTone([{ urgent: true }, { overdue: true }]), 'coral');
  assert.equal(alertTone([{ pinned: true }]), '');
  assert.equal(alertTone([]), '');
});

test('顶端三片叶与沿藤叶布局是确定性的', () => {
  assert.equal(CROWN_LEAVES.length, 3);
  assert.deepEqual(CROWN_LEAVES.map((leaf) => leaf.height), [28, 24, 20]);
  const first = leafLayout(364);
  assert.ok(first.length > 3);
  assert.deepEqual(leafLayout(364), first);
  assert.ok(first.every((leaf) => leaf.height >= 24 && leaf.height <= 38));
});

test('屏幕底部的卡片和藤尖区域覆盖整藤摆动造成的位移', () => {
  const options = { mode: 'open', taskCount: 20, viewportHeight: 1080 };
  const scroll = maxScroll(options);
  const regions = layoutRegions({ ...options, scroll });
  const card = cardGeometry(19);
  const cardRect = regions.interactive.find((rect) => rect.id === 'vine-card-19');
  const tipRect = regions.interactive.find((rect) => rect.id === 'vine-tip');
  assert.ok(cardRect.x <= card.left - 4);
  assert.ok(cardRect.x + cardRect.width >= card.left + card.width + 4);
  assert.ok(cardRect.width >= card.width + 8 + 20);
  assert.ok(tipRect.width >= 64 + 20);
});

test('卡片区域使用实测高度，错误面板的重试也可交互', () => {
  const normal = layoutRegions({ mode: 'open', taskCount: 1, viewportHeight: 800 });
  const tall = layoutRegions({
    mode: 'open',
    taskCount: 1,
    viewportHeight: 800,
    cardHeights: [132],
    statusRect: { left: 95, top: 104, width: 360, height: 42 },
  });
  const normalCard = normal.interactive.find((rect) => rect.id === 'vine-card-0');
  const tallCard = tall.interactive.find((rect) => rect.id === 'vine-card-0');
  assert.ok(tallCard.height >= normalCard.height + 40);
  const status = tall.interactive.find((rect) => rect.id === 'vine-status');
  assert.ok(status);
  assert.ok(status.x <= 95 && status.y <= 104);
  assert.ok(status.x + status.width >= 455 && status.y + status.height >= 146);
  const stubError = layoutRegions({
    mode: 'stub',
    viewportHeight: 800,
    statusRect: { left: 95, top: 104, width: 360, height: 42 },
  });
  assert.ok(stubError.interactive.some((rect) => rect.id === 'vine-status'));
});

test('空状态只在已成功读取且无错误时显示', () => {
  assert.equal(isEmptyVisible({ mode: 'open', taskCount: 0, hasBoard: true }), true);
  assert.equal(isEmptyVisible({ mode: 'open', taskCount: 0, hasBoard: false }), false);
  assert.equal(isEmptyVisible({ mode: 'open', taskCount: 0, hasBoard: true, error: '读取失败' }), false);
  assert.equal(isEmptyVisible({ mode: 'stub', taskCount: 0, hasBoard: true }), false);
  assert.equal(isEmptyVisible({ mode: 'open', taskCount: 1, hasBoard: true }), false);
});

test('详情、菜单和撤销提示打开后加入交互区域并裁剪到窗口内', () => {
  const regions = layoutRegions({
    mode: 'open',
    taskCount: 1,
    viewportHeight: 800,
    extraInteractive: [
      { id: 'vine-detail', rect: { left: 12, top: 54, width: 244, height: 420 } },
      { id: 'vine-menu', rect: { left: 250, top: 700, width: 180, height: 220 } },
      { id: 'vine-toast', rect: { left: -20, top: 760, width: 300, height: 40 } },
    ],
  });
  const detail = regions.interactive.find((rect) => rect.id === 'vine-detail');
  const menu = regions.interactive.find((rect) => rect.id === 'vine-menu');
  const toast = regions.interactive.find((rect) => rect.id === 'vine-toast');
  assert.deepEqual(detail, { id: 'vine-detail', x: 12, y: 54, width: 244, height: 420 });
  assert.equal(menu.y, 700);
  assert.equal(menu.y + menu.height, 800);
  assert.equal(toast.x, 0);
  assert.equal(toast.width, 280);
  assert.equal(toast.y + toast.height, 800);
});

test('上甩阈值集中在 logic.js，位移与向上速度任一达标即算上甩', () => {
  assert.equal(VINE.flingDistance, 70);
  assert.equal(VINE.flingVelocity, 0.45);
  assert.equal(VINE.flingVelocityMinDistance, 24);
});

test('单次坐标跳变不算上甩，必须有连续向上的拖动样本', () => {
  assert.equal(VINE.flingMinSamples, 2);
  assert.equal(VINE.flingMinUpwardSamples, 2);
  assert.equal(VINE.flingMaxStep, 140);
  assert.equal(flingGestureReady({ samples: 0, upwardSamples: 0 }), false);
  assert.equal(flingGestureReady({ samples: 1, upwardSamples: 1 }), false);
  assert.equal(flingGestureReady({ samples: 2, upwardSamples: 1 }), false);
  assert.equal(flingGestureReady({ samples: 2, upwardSamples: 2 }), true);
  assert.equal(flingGestureReady({ samples: 5, upwardSamples: 3 }), true);
  assert.equal(flingPointerActive(1), true);
  assert.equal(flingPointerActive(3), true);
  assert.equal(flingPointerActive(0), false);
  assert.equal(flingPointerActive(undefined), false);
});

test('stub 上甩收起藤蔓，open 上甩收回成 stub，其余状态不响应', () => {
  assert.equal(flingOutcome({ mode: 'stub', deltaY: -80, velocityY: 0 }), 'hide');
  assert.equal(flingOutcome({ mode: 'open', deltaY: -80, velocityY: 0 }), 'collapse');
  assert.equal(flingOutcome({ mode: 'stub', deltaY: -30, velocityY: -0.6 }), 'hide');
  assert.equal(flingOutcome({ mode: 'open', deltaY: -30, velocityY: -0.6 }), 'collapse');
  assert.equal(flingOutcome({ mode: 'hidden', deltaY: -300, velocityY: -5 }), 'none');
  assert.equal(flingOutcome({ mode: 'peek', deltaY: -300, velocityY: -5 }), 'none');
  assert.equal(flingOutcome({}), 'none');
});

test('向下拖、位移不足或速度不够都不算上甩', () => {
  assert.equal(flingOutcome({ mode: 'open', deltaY: 80, velocityY: 1 }), 'none');
  assert.equal(flingOutcome({ mode: 'stub', deltaY: -10, velocityY: 0 }), 'none');
  assert.equal(flingOutcome({ mode: 'open', deltaY: -69, velocityY: 0 }), 'none');
  assert.equal(flingOutcome({ mode: 'open', deltaY: -10, velocityY: -3 }), 'none');
  assert.equal(flingOutcome({ mode: 'open', deltaY: -23, velocityY: -0.45 }), 'none');
  assert.equal(flingOutcome({ mode: 'open', deltaY: -30, velocityY: -0.44 }), 'none');
  assert.equal(flingOutcome({ mode: 'stub', deltaY: Number.NaN, velocityY: 0 }), 'none');
});

test('上甩阈值可以按调用方覆盖', () => {
  assert.equal(flingOutcome({ mode: 'stub', deltaY: -40, velocityY: 0, distance: 30 }), 'hide');
  assert.equal(flingOutcome({ mode: 'open', deltaY: -20, velocityY: -0.2, velocity: 0.1, minDistance: 15 }), 'collapse');
});

test('上甩拖动的上移量向上最多 60px，向下只有 10px 阻尼', () => {
  assert.equal(flingLift(0), 0);
  assert.equal(flingLift(-30), 30);
  assert.equal(flingLift(-500), 60);
  assert.equal(flingLift(40), -10);
  assert.equal(flingLift(Number.NaN), 0);
});

test('失焦不再收回藤蔓：模式、详情、菜单和草稿全部保留', () => {
  assert.deepEqual(blurActions(), {
    mode: 'keep',
    detail: 'keep',
    menu: 'keep',
    drafts: 'keep',
    cancelDrag: false,
    cancelTug: false,
  });
  assert.deepEqual(blurActions({ dragging: true, tugging: true }), {
    mode: 'keep',
    detail: 'keep',
    menu: 'keep',
    drafts: 'keep',
    cancelDrag: true,
    cancelTug: true,
  });
  assert.equal(blurActions({ dragging: true }).cancelDrag, true);
  assert.equal(blurActions({ tugging: true }).cancelTug, true);
  assert.equal(blurActions({ dragging: false, tugging: false }).mode, 'keep');
});
