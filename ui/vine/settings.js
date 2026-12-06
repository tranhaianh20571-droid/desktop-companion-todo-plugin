/** 藤蔓入口偏好：与侧车 settings.json 使用同一组键。 */

export const VINE_SETTING_DEFAULTS = Object.freeze({
  vine_entry_visible: true,
  vine_tip_shown: false,
  vine_peek_on_overdue: false,
});

export const VINE_SETTING_KEYS = Object.freeze(Object.keys(VINE_SETTING_DEFAULTS));
export const VINE_SETTINGS_SYNC_KEY = 'desktop-companion.todo.vine-settings';
export const AI_SETTINGS_SYNC_KEY = 'desktop-companion.todo.ai-settings';

const vineSettingKeys = new Set(VINE_SETTING_KEYS);

export const isVineSettingKey = (key) => vineSettingKeys.has(key);

export const isVineOnlySettingsChange = (changes) => {
  const keys = Object.keys(changes || {});
  return keys.length > 0 && keys.every(isVineSettingKey);
};

export const shouldRestartCollector = (changes) => (
  Object.keys(changes || {}).some((key) => !isVineSettingKey(key))
);

export const shouldNotifyVine = (changes) => (
  Object.keys(changes || {}).some(isVineSettingKey)
);

export function readVineSettings(settings) {
  const source = settings && typeof settings === 'object' ? settings : {};
  const readBoolean = (key) => (
    typeof source[key] === 'boolean' ? source[key] : VINE_SETTING_DEFAULTS[key]
  );
  return {
    vine_entry_visible: readBoolean('vine_entry_visible'),
    vine_tip_shown: readBoolean('vine_tip_shown'),
    vine_peek_on_overdue: readBoolean('vine_peek_on_overdue'),
  };
}

export function publishVineSettingsChanged(storage, settings) {
  if (!storage || typeof storage.setItem !== 'function') return false;
  storage.setItem(VINE_SETTINGS_SYNC_KEY, JSON.stringify({
    settings: readVineSettings(settings),
    changedAt: Date.now(),
  }));
  return true;
}

export function publishAISettingsChanged(storage, settings) {
  if (!storage || typeof storage.setItem !== 'function') return false;
  const enabled = settings?.ai?.enabled === true || settings?.ai_enabled === true;
  storage.setItem(AI_SETTINGS_SYNC_KEY, JSON.stringify({ enabled, changedAt: Date.now() }));
  return true;
}

export const shouldRefreshManagementSettings = ({ busy = false, pendingCount = 0 } = {}) => (
  !busy && pendingCount === 0
);
