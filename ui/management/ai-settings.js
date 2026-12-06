/** 管理页 AI 设置的纯逻辑；不访问 DOM，也不保存秘密。 */

export const AI_SETTING_DEFAULTS = Object.freeze({
  ai_enabled: false,
  ai_provider: 'deepseek',
  ai_model: 'deepseek-flash',
  ai_endpoint: 'https://api.deepseek.com/chat/completions',
  ai_timeout: 20,
});

export const AI_SETTING_KEYS = Object.freeze(Object.keys(AI_SETTING_DEFAULTS));

export const isAISettingKey = (key) => AI_SETTING_KEYS.includes(key);

export function readAISettings(source) {
  const value = source && typeof source === 'object' ? source : {};
  const nested = value.ai && typeof value.ai === 'object' ? value.ai : {};
  const pick = (key, fallback) => {
    if (Object.prototype.hasOwnProperty.call(value, key)) return value[key];
    if (Object.prototype.hasOwnProperty.call(nested, key)) return nested[key];
    return fallback;
  };
  const rawProvider = pick('ai_provider', nested.provider);
  const rawModel = pick('ai_model', nested.model);
  const rawEndpoint = pick('ai_endpoint', nested.endpoint);
  const rawTimeout = pick('ai_timeout', nested.timeout);
  return {
    ai_enabled: typeof pick('ai_enabled', nested.enabled) === 'boolean'
      ? pick('ai_enabled', nested.enabled)
      : AI_SETTING_DEFAULTS.ai_enabled,
    ai_provider: rawProvider === undefined || rawProvider === null
      ? AI_SETTING_DEFAULTS.ai_provider
      : String(rawProvider),
    ai_model: rawModel === undefined || rawModel === null
      ? AI_SETTING_DEFAULTS.ai_model
      : String(rawModel),
    ai_endpoint: rawEndpoint === undefined || rawEndpoint === null
      ? AI_SETTING_DEFAULTS.ai_endpoint
      : String(rawEndpoint),
    ai_timeout: rawTimeout === undefined || rawTimeout === null
      ? AI_SETTING_DEFAULTS.ai_timeout
      : Number(rawTimeout),
  };
}

export function applyProviderPreset(values, providerId, providers) {
  const current = readAISettings(values);
  const list = Array.isArray(providers) ? providers : [];
  const preset = list.find((item) => String(item.id) === String(providerId));
  if (!preset) return { ...current, ai_provider: String(providerId || '') };
  return {
    ...current,
    ai_provider: String(preset.id),
    ai_endpoint: String(preset.endpoint || current.ai_endpoint),
    ai_model: String(preset.model || current.ai_model),
  };
}

export function validateAISettings(values, providers) {
  const current = readAISettings(values);
  const errors = {};
  const list = Array.isArray(providers) ? providers : [];
  const provider = list.find((item) => String(item.id) === current.ai_provider);
  if (!provider || current.ai_provider === 'off') errors.ai_provider = '请选择受支持的 AI 服务商';
  if (!current.ai_model.trim()) errors.ai_model = '请填写模型名';
  else if (current.ai_model.length > 200) errors.ai_model = '模型名不能超过 200 字';
  try {
    const endpoint = new URL(current.ai_endpoint);
    if (!['http:', 'https:'].includes(endpoint.protocol)) throw new Error('protocol');
    if (endpoint.username || endpoint.password) errors.ai_endpoint = '端点地址不能包含账号或密码';
  } catch (_) {
    errors.ai_endpoint = '端点要以 http:// 或 https:// 开头';
  }
  if (!Number.isInteger(current.ai_timeout) || current.ai_timeout < 5 || current.ai_timeout > 120) {
    errors.ai_timeout = '超时必须是 5 到 120 秒的整数';
  }
  return { ok: Object.keys(errors).length === 0, errors, values: current };
}

export function aiSettingsChanged(previous, next) {
  const before = readAISettings(previous);
  const after = readAISettings(next);
  return AI_SETTING_KEYS.some((key) => before[key] !== after[key]);
}

export function keyTailLabel(hasKey, keyTail) {
  if (!hasKey) return '未配置密钥';
  const tail = String(keyTail || '');
  return tail ? `已配置 · 尾号 ${tail}` : '已配置 · 尾号不可用';
}

export function keyBindingState(keyState, currentEndpoint) {
  const state = keyState && typeof keyState === 'object' ? keyState : {};
  if (!state.hasKey) return { status: 'missing', label: '未配置密钥' };
  if (!state.keyEndpoint) return { status: 'unbound', label: '已配置 · 未绑定端点' };
  if (String(state.keyEndpoint) !== String(currentEndpoint || '')) {
    return { status: 'mismatch', label: '已配置 · 绑定其他端点' };
  }
  return { status: 'ok', label: keyTailLabel(true, state.keyTail) };
}
