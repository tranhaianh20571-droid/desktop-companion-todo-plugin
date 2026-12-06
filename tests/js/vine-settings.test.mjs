import test from 'node:test';
import assert from 'node:assert/strict';

import {
  VINE_SETTING_DEFAULTS,
  VINE_SETTING_KEYS,
  isVineSettingKey,
  isVineOnlySettingsChange,
  shouldRestartCollector,
  shouldNotifyVine,
  readVineSettings,
  VINE_SETTINGS_SYNC_KEY,
  publishVineSettingsChanged,
  AI_SETTINGS_SYNC_KEY,
  publishAISettingsChanged,
  shouldRefreshManagementSettings,
} from '../../ui/vine/settings.js';

test('藤蔓设置使用契约中的三个键和默认值', () => {
  assert.deepEqual(VINE_SETTING_DEFAULTS, {
    vine_entry_visible: true,
    vine_tip_shown: false,
    vine_peek_on_overdue: false,
  });
  assert.deepEqual([...VINE_SETTING_KEYS].sort(), [
    'vine_entry_visible',
    'vine_peek_on_overdue',
    'vine_tip_shown',
  ]);
  assert.ok(VINE_SETTING_KEYS.every(isVineSettingKey));
  assert.equal(isVineSettingKey('qq_enabled'), false);
});

test('只保存藤蔓设置时不重启采集器', () => {
  assert.equal(isVineOnlySettingsChange({ vine_entry_visible: false }), true);
  assert.equal(isVineOnlySettingsChange({
    vine_entry_visible: false,
    vine_tip_shown: true,
    vine_peek_on_overdue: true,
  }), true);
  assert.equal(shouldRestartCollector({ vine_entry_visible: false }), false);
  assert.equal(shouldRestartCollector({
    vine_entry_visible: false,
    vine_peek_on_overdue: true,
  }), false);
  assert.equal(shouldRestartCollector({}), false);
});

test('藤蔓设置与采集设置混合保存时仍重启采集器', () => {
  const changes = { vine_entry_visible: false, qq_enabled: true };
  assert.equal(isVineOnlySettingsChange(changes), false);
  assert.equal(shouldRestartCollector(changes), true);
  assert.equal(shouldRestartCollector({ groups: ['123456'] }), true);
  assert.equal(shouldRestartCollector({ catchup_hours: 48 }), true);
});

test('藤蔓设置变化通知藤蔓窗口重新读取偏好', () => {
  assert.equal(shouldNotifyVine({ vine_tip_shown: true }), true);
  assert.equal(shouldNotifyVine({ vine_peek_on_overdue: true }), true);
  assert.equal(shouldNotifyVine({ qq_enabled: true }), false);
  assert.equal(shouldNotifyVine({}), false);
});

test('藤蔓设置变化可通知已打开的管理页重新读取', () => {
  const writes = [];
  const storage = { setItem: (key, value) => writes.push([key, value]) };
  assert.equal(publishVineSettingsChanged(storage, {
    vine_entry_visible: false,
    vine_tip_shown: true,
  }), true);
  assert.equal(writes.length, 1);
  assert.equal(writes[0][0], VINE_SETTINGS_SYNC_KEY);
  const signal = JSON.parse(writes[0][1]);
  assert.deepEqual(signal.settings, {
    vine_entry_visible: false,
    vine_tip_shown: true,
    vine_peek_on_overdue: false,
  });
  assert.equal(typeof signal.changedAt, 'number');
  assert.equal(publishVineSettingsChanged(null, {}), false);
});

test('AI 设置变化通知已打开的藤蔓详情重新读取总结开关', () => {
  const writes = [];
  const storage = { setItem: (key, value) => writes.push([key, value]) };
  assert.equal(publishAISettingsChanged(storage, { ai: { enabled: true }, ai_enabled: true }), true);
  assert.equal(writes[0][0], AI_SETTINGS_SYNC_KEY);
  const signal = JSON.parse(writes[0][1]);
  assert.equal(signal.enabled, true);
  assert.equal(typeof signal.changedAt, 'number');
  assert.equal(publishAISettingsChanged(null, { ai: { enabled: false } }), false);
});

test('管理页只在空闲且没有未保存修改时同步开关', () => {
  assert.equal(shouldRefreshManagementSettings({ busy: false, pendingCount: 0 }), true);
  assert.equal(shouldRefreshManagementSettings({ busy: true, pendingCount: 0 }), false);
  assert.equal(shouldRefreshManagementSettings({ busy: false, pendingCount: 1 }), false);
});

test('读取缺失或非法偏好时回退到安全默认值', () => {
  assert.deepEqual(readVineSettings({}), VINE_SETTING_DEFAULTS);
  assert.deepEqual(readVineSettings({
    vine_entry_visible: false,
    vine_tip_shown: true,
    vine_peek_on_overdue: true,
  }), {
    vine_entry_visible: false,
    vine_tip_shown: true,
    vine_peek_on_overdue: true,
  });
  assert.deepEqual(readVineSettings({
    vine_entry_visible: 'false',
    vine_tip_shown: 1,
    vine_peek_on_overdue: null,
  }), VINE_SETTING_DEFAULTS);
});
