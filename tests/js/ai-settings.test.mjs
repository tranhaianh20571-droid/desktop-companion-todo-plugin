import test from 'node:test';
import assert from 'node:assert/strict';

import {
  AI_SETTING_DEFAULTS,
  AI_SETTING_KEYS,
  aiSettingsChanged,
  applyProviderPreset,
  isAISettingKey,
  keyBindingState,
  keyTailLabel,
  readAISettings,
  validateAISettings,
} from '../../ui/management/ai-settings.js';

const providers = [
  {
    id: 'deepseek',
    name: 'DeepSeek',
    endpoint: 'https://api.deepseek.com/chat/completions',
    model: 'deepseek-flash',
    needs_key: true,
  },
  {
    id: 'ollama',
    name: 'Ollama',
    endpoint: 'http://127.0.0.1:11434/v1/chat/completions',
    model: 'qwen3:8b',
    needs_key: false,
  },
  { id: 'custom', name: 'Custom', endpoint: '', model: '', needs_key: true },
];

test('AI 设置默认关闭，并使用约定的五个非秘密字段', () => {
  assert.deepEqual(AI_SETTING_DEFAULTS, {
    ai_enabled: false,
    ai_provider: 'deepseek',
    ai_model: 'deepseek-flash',
    ai_endpoint: 'https://api.deepseek.com/chat/completions',
    ai_timeout: 20,
  });
  assert.deepEqual([...AI_SETTING_KEYS].sort(), [
    'ai_enabled',
    'ai_endpoint',
    'ai_model',
    'ai_provider',
    'ai_timeout',
  ]);
  assert.ok(AI_SETTING_KEYS.every(isAISettingKey));
  assert.equal(isAISettingKey('apiKey'), false);
});

test('读取设置时兼容顶层字段与侧车返回的 ai 嵌套状态', () => {
  assert.deepEqual(readAISettings({}), AI_SETTING_DEFAULTS);
  assert.deepEqual(readAISettings({
    ai: {
      enabled: true,
      provider: 'ollama',
      model: 'qwen3:8b',
      endpoint: 'http://127.0.0.1:11434/v1/chat/completions',
      timeout: 30,
      hasKey: false,
      keyTail: '',
    },
  }), {
    ai_enabled: true,
    ai_provider: 'ollama',
    ai_model: 'qwen3:8b',
    ai_endpoint: 'http://127.0.0.1:11434/v1/chat/completions',
    ai_timeout: 30,
  });
});

test('切换服务商会填入预设端点和模型', () => {
  const values = { ...AI_SETTING_DEFAULTS, ai_model: 'my-model', ai_endpoint: 'https://old.example/v1' };
  assert.deepEqual(applyProviderPreset(values, 'ollama', providers), {
    ai_enabled: false,
    ai_provider: 'ollama',
    ai_model: 'qwen3:8b',
    ai_endpoint: 'http://127.0.0.1:11434/v1/chat/completions',
    ai_timeout: 20,
  });
});

test('自定义服务商保留用户已填写的端点和模型', () => {
  const values = {
    ...AI_SETTING_DEFAULTS,
    ai_provider: 'deepseek',
    ai_model: 'my-model',
    ai_endpoint: 'https://llm.example/v1/chat/completions',
  };
  assert.deepEqual(applyProviderPreset(values, 'custom', providers), {
    ...values,
    ai_provider: 'custom',
  });
});

test('超时只接受 5 到 120 秒的整数', () => {
  for (const timeout of [5, 20, 120]) {
    const result = validateAISettings({ ...AI_SETTING_DEFAULTS, ai_timeout: timeout }, providers);
    assert.equal(result.ok, true);
  }
  for (const timeout of [4, 121, 5.5, Number.NaN]) {
    const result = validateAISettings({ ...AI_SETTING_DEFAULTS, ai_timeout: timeout }, providers);
    assert.equal(result.ok, false);
    assert.ok(result.errors.ai_timeout);
  }
});

test('端点校验拒绝非 HTTP 地址和 URL 内嵌账号密码', () => {
  for (const endpoint of ['file:///tmp/model', 'not-a-url', 'https://user:password@example.com/v1']) {
    const result = validateAISettings({ ...AI_SETTING_DEFAULTS, ai_endpoint: endpoint }, providers);
    assert.equal(result.ok, false);
    assert.ok(result.errors.ai_endpoint);
  }
  const result = validateAISettings({
    ...AI_SETTING_DEFAULTS,
    ai_endpoint: 'https://llm.example/v1/chat/completions',
  }, providers);
  assert.equal(result.ok, true);
});

test('模型名与服务商为空时给出可理解的错误', () => {
  const result = validateAISettings({
    ...AI_SETTING_DEFAULTS,
    ai_provider: 'off',
    ai_model: '',
  }, providers);
  assert.equal(result.ok, false);
  assert.ok(result.errors.ai_provider);
  assert.ok(result.errors.ai_model);
});

test('AI 设置脏状态只比较五个非秘密字段', () => {
  assert.equal(aiSettingsChanged(AI_SETTING_DEFAULTS, { ...AI_SETTING_DEFAULTS }), false);
  assert.equal(aiSettingsChanged(AI_SETTING_DEFAULTS, { ...AI_SETTING_DEFAULTS, ai_timeout: 21 }), true);
  assert.equal(aiSettingsChanged(AI_SETTING_DEFAULTS, {
    ...AI_SETTING_DEFAULTS,
    hasKey: true,
    keyTail: '1234',
  }), false);
});

test('密钥状态只展示尾号，不伪造短密钥尾号', () => {
  assert.equal(keyTailLabel(false, ''), '未配置密钥');
  assert.equal(keyTailLabel(true, '7890'), '已配置 · 尾号 7890');
  assert.equal(keyTailLabel(true, ''), '已配置 · 尾号不可用');
});

test('密钥绑定状态区分未配置、未绑定、跨端点和匹配', () => {
  const endpoint = 'https://llm.example/v1/chat/completions';
  assert.deepEqual(keyBindingState({ hasKey: false }, endpoint), {
    status: 'missing',
    label: '未配置密钥',
  });
  assert.deepEqual(keyBindingState({ hasKey: true, keyTail: '7890' }, endpoint), {
    status: 'unbound',
    label: '已配置 · 未绑定端点',
  });
  assert.deepEqual(keyBindingState({
    hasKey: true,
    keyTail: '7890',
    keyEndpoint: 'https://other.example/v1/chat/completions',
  }, endpoint), {
    status: 'mismatch',
    label: '已配置 · 绑定其他端点',
  });
  assert.deepEqual(keyBindingState({
    hasKey: true,
    keyTail: '7890',
    keyEndpoint: endpoint,
  }, endpoint), {
    status: 'ok',
    label: '已配置 · 尾号 7890',
  });
});
