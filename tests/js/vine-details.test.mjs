import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createPayload,
  updatePayload,
  undoUpdatePayload,
  editDetailsSnapshot,
  createTask,
  updateTask,
  supportsTaskDetails,
  supportsTaskSources,
  TASK_DETAILS_CAPABILITY_ERROR,
} from '../../ui/task-actions.js';
import {
  detailTextBlocks,
  originTextBlocks,
  originalSourceSections,
  originalSourceFallbackBlocks,
  sourceTimeLabel,
  draftErrors,
  editorKeyAction,
  detailRenderState,
} from '../../ui/vine/logic.js';

test('藤蔓新建 payload 保留 Details 原始换行和空行，旧弹层 payload 形状不变', () => {
  const details = '第一行\n\n第三行\n第四行\n第五行';
  assert.deepEqual(createPayload({ title: '  标题  ', details, note: ' 备注 ' }, 'req-1'), {
    summary: '标题',
    deadline: '',
    note: '备注',
    requestId: 'req-1',
    details: [details],
  });
  assert.deepEqual(createPayload({ title: '旧弹层', note: '旧备注' }, 'req-2'), {
    summary: '旧弹层',
    deadline: '',
    note: '旧备注',
    requestId: 'req-2',
  });
});

test('藤蔓编辑与撤销 payload 都显式提交 Details，避免旧 sidecar 静默丢内容', () => {
  const details = '一\n二\n\n四';
  assert.deepEqual(updatePayload(7, { title: ' 新标题 ', details, note: '备注' }), {
    taskId: 7,
    summary: '新标题',
    deadline: '',
    note: '备注',
    details: [details],
  });
  assert.deepEqual(undoUpdatePayload(7, { summary: '旧标题', deadline: '', note: '', details }), {
    taskId: 7,
    summary: '旧标题',
    deadline: '',
    note: '',
    details: [details],
  });
});

test('编辑旧任务时 Details 回退展示 Action，已有 Details 时优先保留', () => {
  assert.equal(editDetailsSnapshot({ title: '旧任务', action: '原行动项', details: [] }).details, '原行动项');
  assert.equal(editDetailsSnapshot({ title: '新任务', action: '备注', details: ['一\n二'] }).details, '一\n二');
  const longAction = '行'.repeat(500);
  assert.equal(editDetailsSnapshot({ title: '长行动项', action: longAction, details: [] }).details, longAction);
});

test('详情按标题、Details、Action 顺序忽略空白和大小写去重', () => {
  assert.deepEqual(detailTextBlocks({
    title: '标题',
    details: [' 标 题 ', '细节\n\n第二段', '细节 第二段'],
    action: '行动项',
  }), ['细节\n\n第二段', '行动项']);
  assert.deepEqual(detailTextBlocks({ title: '旧任务', details: [], action: '旧行动项' }), ['旧行动项']);
  assert.deepEqual(detailTextBlocks({ title: '只有标题', details: [], action: '只有标题' }), []);
  const longTitle = '相'.repeat(200);
  assert.deepEqual(detailTextBlocks({ title: longTitle, details: [], action: longTitle }), []);
});

test('来源分段保留 RPC 的稳定顺序，并显示来源与时间', () => {
  const view = originalSourceSections({ title: '汇总', details: [], action: '' }, {
    sources: [
      { id: 'b', label: 'QQ · 二群', time: '2026-12-06T10:20:00', text: '第二条', readable: true },
      { id: 'a', label: '钉钉 · 一群', time: '2026-12-06T09:05:00', text: '第一条', readable: true },
    ],
    missingSources: [],
  });
  assert.deepEqual(view.sections.map((item) => item.id), ['b', 'a']);
  assert.deepEqual(view.sections.map((item) => item.label), ['QQ · 二群', '钉钉 · 一群']);
  assert.equal(sourceTimeLabel(view.sections[0].time), '2026-12-06 10:20');
  assert.equal(sourceTimeLabel(''), '时间未知');
  assert.equal(sourceTimeLabel('not-a-time'), '时间未知');
  assert.equal(view.fallbackUsed, false);
  assert.deepEqual(view.fallback, []);
});

test('Original Source 与标题、Details、Action 及其他来源重复时只保留一次文本', () => {
  const mediaId = 'a'.repeat(64);
  const view = originalSourceSections({
    title: '标题',
    details: ['细节'],
    action: '行动',
  }, {
    sources: [
      {
        id: 'one',
        label: 'QQ · 一群',
        text: '新原文',
        readable: true,
        blocks: [
          { type: 'text', text: ' 标 题 ' },
          { type: 'text', text: '新原文' },
          { type: 'media', order: 0, id: mediaId },
        ],
        media: [{ id: mediaId, kind: 'image', state: 'ready', order: 0 }],
      },
      { id: 'two', label: 'QQ · 二群', text: '细节', readable: true },
      { id: 'three', label: 'QQ · 三群', text: '新 原文', readable: true },
    ],
    missingSources: [],
  });
  assert.deepEqual(view.sections[0].blocks, [
    { type: 'text', text: '新原文' },
    { type: 'media', order: 0, id: mediaId },
  ]);
  assert.equal(view.sections[0].suppressed, true);
  assert.deepEqual(view.sections[1].blocks, []);
  assert.equal(view.sections[1].suppressed, true);
  assert.deepEqual(view.sections[2].blocks, []);
  assert.equal(view.sections[2].suppressed, true);
  assert.equal(view.readableCount, 3);
  assert.equal(view.fallbackUsed, false);
});

test('AI 总结区隐藏 Details/Action 时，原文中的同文不会被误去重', () => {
  const task = { title: '标题', details: ['详细内容'], action: '行动内容' };
  const result = {
    sources: [
      { id: 'title', label: 'QQ · 一群', text: '标题', readable: true },
      { id: 'details', label: 'QQ · 二群', text: '详细内容', readable: true },
      { id: 'action', label: 'QQ · 三群', text: '行动内容', readable: true },
    ],
    missingSources: [],
  };
  const view = originalSourceSections(task, result, { taskFieldsVisible: false });
  assert.deepEqual(view.sections[0].blocks, []);
  assert.deepEqual(view.sections[1].blocks, [{ type: 'text', text: '详细内容' }]);
  assert.deepEqual(view.sections[2].blocks, [{ type: 'text', text: '行动内容' }]);
});

test('原文缺失回退在 Task 字段已展示时不重复渲染，隐藏时才显示', () => {
  const task = { title: '标题', details: ['详细内容'], action: '行动内容' };
  const view = originalSourceSections(task, { sources: [], missingSources: [] });
  assert.equal(view.fallbackUsed, true);
  assert.deepEqual(view.fallback, ['详细内容', '行动内容']);
  assert.deepEqual(originalSourceFallbackBlocks(view, { taskFieldsVisible: true }), []);
  assert.deepEqual(originalSourceFallbackBlocks(view, { taskFieldsVisible: false }), ['详细内容', '行动内容']);
});

test('一个来源拆成多个文本块时，另一来源的合并文本也视为重复', () => {
  const view = originalSourceSections({ title: '标题', details: [], action: '' }, {
    sources: [
      {
        id: 'split',
        label: 'QQ · 一群',
        text: '第一段\n第二段',
        readable: true,
        blocks: [{ type: 'text', text: '第一段' }, { type: 'text', text: '第二段' }],
      },
      { id: 'combined', label: 'QQ · 二群', text: '第一段\n第二段', readable: true },
    ],
    missingSources: [],
  });
  assert.deepEqual(view.sections[0].blocks, [
    { type: 'text', text: '第一段' },
    { type: 'text', text: '第二段' },
  ]);
  assert.deepEqual(view.sections[1].blocks, []);
  assert.equal(view.sections[1].suppressed, true);
});

test('来源全部缺失或为空时回退 Task 字段，并保留缺失标记', () => {
  const task = { title: '旧任务', details: [], action: '旧行动项' };
  const missing = originalSourceSections(task, {
    sources: [],
    missingSources: [{ id: 'gone', reason: 'message_missing' }],
  });
  assert.equal(missing.fallbackUsed, true);
  assert.deepEqual(missing.fallback, ['旧行动项']);
  assert.deepEqual(missing.missingSources, [{ id: 'gone', reason: 'message_missing' }]);

  const empty = originalSourceSections(task, {
    sources: [{ id: 'empty', label: 'QQ · 一群', text: ' \n ', readable: false }],
    missingSources: [],
  });
  assert.equal(empty.sections.length, 1);
  assert.equal(empty.fallbackUsed, true);
  assert.deepEqual(empty.fallback, ['旧行动项']);
});

test('来源只有媒体块时仍展示消息表补充文本，不丢失可读原文', () => {
  const mediaId = 'c'.repeat(64);
  const view = originalSourceSections({ title: '标题', details: [], action: '' }, {
    sources: [{
      id: 'media-only-blocks',
      label: 'QQ · 一群',
      text: '媒体消息的补充说明',
      readable: true,
      blocks: [{ type: 'media', order: 0, id: mediaId }],
      media: [{ id: mediaId, kind: 'image', state: 'ready', order: 0 }],
    }],
    missingSources: [],
  });
  assert.deepEqual(view.sections[0].blocks, [
    { type: 'media', order: 0, id: mediaId },
    { type: 'text', text: '媒体消息的补充说明' },
  ]);
});

test('来源文本重复被抑制时仍保留媒体，只读旧 sidecar 会回退既有原文入口', () => {
  const mediaId = 'b'.repeat(64);
  const view = originalSourceSections({ title: '图片说明', details: [], action: '' }, {
    sources: [{
      id: 'media',
      label: 'QQ · 一群',
      text: '图片说明',
      readable: true,
      blocks: [
        { type: 'text', text: '图片说明' },
        { type: 'media', order: 0, id: mediaId },
      ],
      media: [{ id: mediaId, kind: 'image', state: 'ready', order: 0 }],
    }],
    missingSources: [],
  });
  assert.deepEqual(view.sections[0].blocks, [{ type: 'media', order: 0, id: mediaId }]);
  assert.equal(view.sections[0].suppressed, true);
  assert.equal(supportsTaskSources({ capabilities: { taskSources: true } }), true);
  assert.equal(supportsTaskSources({ capabilities: { taskDetails: true } }), false);
});

test('同一任务重绘保留详情滚动和原文展开状态，切换任务时重置', () => {
  assert.deepEqual(detailRenderState({
    sameTask: true, scrollTop: 180, originHidden: false, originLoaded: true,
  }), {
    scrollTop: 180,
    originOpen: true,
    preserveOrigin: true,
  });
  assert.deepEqual(detailRenderState({
    sameTask: true, scrollTop: 180, originHidden: false, originLoaded: false,
  }), {
    scrollTop: 180,
    originOpen: true,
    preserveOrigin: false,
  });
  assert.deepEqual(detailRenderState({ sameTask: true, scrollTop: 90, originHidden: true }), {
    scrollTop: 90,
    originOpen: false,
    preserveOrigin: false,
  });
  assert.deepEqual(detailRenderState({ sameTask: false, scrollTop: 180, originHidden: false }), {
    scrollTop: 0,
    originOpen: false,
    preserveOrigin: false,
  });
});

test('标题 200 字与 Details 5000 字是边界，超出时返回明确提示且不截断', () => {
  assert.deepEqual(draftErrors({ title: '题'.repeat(200), details: '详'.repeat(5000) }), {});
  const errors = draftErrors({ title: '题'.repeat(201), details: '详'.repeat(5001) });
  assert.match(errors.title, /200 字/);
  assert.match(errors.details, /5000 字/);
  assert.equal('详'.repeat(5001).length, 5001);
});

test('表单键盘规则保证多行 Enter 换行、Ctrl/Cmd + Enter 提交、Esc 取消', () => {
  assert.equal(editorKeyAction({ key: 'Enter' }, { multiline: true }), '');
  assert.equal(editorKeyAction({ key: 'Enter', ctrlKey: true }, { multiline: true }), 'submit');
  assert.equal(editorKeyAction({ key: 'Enter', metaKey: true }, { multiline: true }), 'submit');
  assert.equal(editorKeyAction({ key: 'Enter' }, { multiline: false }), 'submit');
  assert.equal(editorKeyAction({ key: 'Escape' }, { multiline: true }), 'cancel');
  assert.equal(editorKeyAction({ key: 'Enter', isComposing: true }, { multiline: false }), '');
});

test('新 UI 检测到旧 sidecar 能力不足时阻止创建和更新 RPC', async () => {
  const oldBoard = { writable: true };
  assert.equal(supportsTaskDetails(oldBoard), false);
  assert.equal(supportsTaskDetails({ capabilities: { taskDetails: true } }), true);
  let calls = 0;
  const call = async () => { calls += 1; return { ok: true }; };
  const draft = { title: '标题', details: '一\n二' };

  assert.throws(
    () => createTask({ call, draft, board: oldBoard }),
    new RegExp(TASK_DETAILS_CAPABILITY_ERROR),
  );
  assert.throws(
    () => updateTask({ call, taskId: 1, draft, board: oldBoard }),
    new RegExp(TASK_DETAILS_CAPABILITY_ERROR),
  );
  assert.equal(calls, 0);

  await createTask({ call, draft, board: { capabilities: { taskDetails: true } } });
  await updateTask({ call, taskId: 1, draft, board: { capabilities: { taskDetails: true } } });
  assert.equal(calls, 2);
});

test('原文区域先给完整原标题，再给去重后的 Details 与 Action', () => {
  assert.deepEqual(originTextBlocks({
    title: '  整理本周计划 ',
    details: ['第一段', ' 整理本周计划 ', '第二段'],
    action: '第一段',
  }), [
    { kind: 'title', text: '整理本周计划' },
    { kind: 'text', text: '第一段' },
    { kind: 'text', text: '第二段' },
  ]);
  assert.deepEqual(originTextBlocks({ title: '只有标题', details: [], action: '' }), [
    { kind: 'title', text: '只有标题' },
  ]);
  assert.deepEqual(originTextBlocks({ title: '旧任务', details: [], action: '旧行动项' }), [
    { kind: 'title', text: '旧任务' },
    { kind: 'text', text: '旧行动项' },
  ]);
  assert.deepEqual(originTextBlocks({ title: '', details: ['细节'], action: '' }), [
    { kind: 'text', text: '细节' },
  ]);
  assert.deepEqual(originTextBlocks({ title: '甲', details: ['甲'], action: '甲' }), [
    { kind: 'title', text: '甲' },
  ]);
  assert.deepEqual(originTextBlocks(null), []);
});

test('详情标题改用短标题后，原文仍与完整原标题、Details、Action 去重', () => {
  const task = { title: '整理本周计划', details: ['第一段'], action: '行动项' };
  const view = originalSourceSections(task, {
    sources: [
      { id: 'title', label: 'QQ · 一群', text: '整理本周计划', readable: true },
      { id: 'details', label: 'QQ · 二群', text: '第一段', readable: true },
      { id: 'action', label: 'QQ · 三群', text: '行动项', readable: true },
      { id: 'fresh', label: 'QQ · 四群', text: '群里补充的新内容', readable: true },
    ],
    missingSources: [],
  }, { taskFieldsVisible: true });

  assert.deepEqual(view.sections[0].blocks, []);
  assert.equal(view.sections[0].suppressed, true);
  assert.deepEqual(view.sections[1].blocks, []);
  assert.deepEqual(view.sections[2].blocks, []);
  assert.deepEqual(view.sections[3].blocks, [{ type: 'text', text: '群里补充的新内容' }]);
  assert.equal(view.fallbackUsed, false);
  assert.deepEqual(originTextBlocks(task).map((block) => block.text), ['整理本周计划', '第一段', '行动项']);
});

test('原文顶部已展示 Task 字段时不再重复渲染回退块', () => {
  const task = { title: '整理本周计划', details: ['第一段'], action: '行动项' };
  const view = originalSourceSections(task, { sources: [], missingSources: [] }, { taskFieldsVisible: true });
  assert.equal(view.fallbackUsed, true);
  assert.deepEqual(originalSourceFallbackBlocks(view, { taskFieldsVisible: true }), []);
  assert.deepEqual(originTextBlocks(task).map((block) => block.kind), ['title', 'text', 'text']);
});

test('原文区域的媒体与来源顺序不受新结构影响', () => {
  const mediaId = 'd'.repeat(64);
  const task = { title: '图片说明', details: [], action: '' };
  const view = originalSourceSections(task, {
    sources: [{
      id: 'media',
      label: 'QQ · 一群',
      text: '图片说明',
      readable: true,
      blocks: [
        { type: 'text', text: '图片说明' },
        { type: 'media', order: 0, id: mediaId },
      ],
      media: [{ id: mediaId, kind: 'image', state: 'ready', order: 0 }],
    }],
    missingSources: [],
  }, { taskFieldsVisible: true });
  assert.deepEqual(view.sections[0].blocks, [{ type: 'media', order: 0, id: mediaId }]);
  assert.deepEqual(originTextBlocks(task), [{ kind: 'title', text: '图片说明' }]);
});
