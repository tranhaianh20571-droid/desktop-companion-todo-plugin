"""插件 AI 展示总结设置、密钥迁移与连接测试。

插件设置与 Collector 的 ``.env`` 配置分离：这里只读写插件数据目录中的非秘密
设置和 DPAPI 密钥库，旧 ``.env`` 仅被读取，永远不会被修改。
"""

from __future__ import annotations

import os
import threading
import time
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from urllib.parse import urlparse

from noticehub.platform.config import DEFAULT_DASHSCOPE_ENDPOINT
from noticehub.platform.llm_presets import (
    LLM_PROVIDERS,
    get_llm_provider,
    provider_for_endpoint,
)
from secret_repository import (
    DpapiSecretRepository,
    DpapiUnavailableError,
    SecretBindingError,
    SecretRepositoryError,
)

AI_SETTING_DEFAULTS: dict[str, Any] = {
    "ai_enabled": False,
    "ai_provider": "deepseek",
    "ai_model": "deepseek-flash",
    "ai_endpoint": "https://api.deepseek.com/chat/completions",
    "ai_timeout": 20,
}
AI_SETTING_KEYS = frozenset(AI_SETTING_DEFAULTS)
LEGACY_LLM_KEY_FIELDS = (
    "NOTICEHUB_LLM_API_KEY",
    "QQ_DIGEST_LLM_API_KEY",
    "DASHSCOPE_API_KEY",
)
LEGACY_LLM_ENDPOINT_FIELDS = (
    "NOTICEHUB_LLM_ENDPOINT",
    "QQ_DIGEST_LLM_ENDPOINT",
)
AI_PRIVACY_TEXT = (
    "隐私说明：开启后，待办标题、行动项、详细信息和可读原始消息会发送到你配置的 LLM 端点，"
    "用于生成展示总结。API Key 只保存在本机 Windows DPAPI 密钥库中；关闭后不会发起请求。"
)
_SECRET_WRITE_LOCK = threading.Lock()


def secret_path(data_dir: Path) -> Path:
    return Path(data_dir) / "secrets" / "llm-api-key.json"


def secret_repository(data_dir: Path) -> DpapiSecretRepository:
    return DpapiSecretRepository(secret_path(data_dir))


def public_providers() -> list[dict[str, Any]]:
    """返回管理页需要的非秘密预设。"""
    fields = (
        "id",
        "name",
        "hint",
        "endpoint",
        "model",
        "key_url",
        "key_steps",
        "needs_key",
    )
    return [
        {field: item.get(field) for field in fields}
        for item in LLM_PROVIDERS
    ]


def validate_ai_setting(key: str, value: Any) -> tuple[bool, str, object]:
    if key == "ai_enabled":
        return (True, "", value) if isinstance(value, bool) else (
            False,
            "ai_enabled 必须是布尔值",
            None,
        )
    if key == "ai_provider":
        provider = get_llm_provider(str(value or ""))
        if provider is None or provider.get("id") == "off":
            return False, "请选择受支持的 AI 服务商", None
        return True, "", str(provider["id"])
    if key == "ai_model":
        if not isinstance(value, str) or not value.strip():
            return False, "AI 模型不能为空", None
        model = value.strip()
        if len(model) > 200 or any(ord(char) < 32 for char in model):
            return False, "AI 模型必须是 200 字以内文本", None
        return True, "", model
    if key == "ai_endpoint":
        if not isinstance(value, str) or not value.strip():
            return False, "AI 端点不能为空", None
        endpoint = value.strip()
        if len(endpoint) > 2000:
            return False, "AI 端点地址太长", None
        try:
            parsed = urlparse(endpoint)
        except ValueError:
            return False, "AI 端点地址格式不正确", None
        if parsed.scheme not in ("http", "https") or not parsed.hostname:
            return False, "AI 端点要以 http:// 或 https:// 开头", None
        if parsed.username is not None or parsed.password is not None:
            return False, "AI 端点地址不能包含账号或密码", None
        return True, "", endpoint
    if key == "ai_timeout":
        if isinstance(value, bool) or not isinstance(value, int) or not 5 <= value <= 120:
            return False, "AI 超时必须在 5 到 120 秒之间", None
        return True, "", value
    return False, f"{key} 不支持", None


def apply_ai_settings(settings: dict[str, Any], changes: dict[str, Any]) -> dict[str, Any]:
    """合并 AI 设置；切换预设时同步填入默认端点和模型。"""
    merged = dict(settings)
    for key, value in changes.items():
        if key in AI_SETTING_KEYS:
            merged[key] = value
    if "ai_provider" in changes:
        provider = get_llm_provider(str(changes.get("ai_provider") or "")) or {}
        if "ai_endpoint" not in changes:
            merged["ai_endpoint"] = provider.get("endpoint") or merged.get(
                "ai_endpoint", AI_SETTING_DEFAULTS["ai_endpoint"]
            )
        if "ai_model" not in changes:
            merged["ai_model"] = provider.get("model") or merged.get(
                "ai_model", AI_SETTING_DEFAULTS["ai_model"]
            )
    if merged.get("ai_enabled"):
        for key in ("ai_provider", "ai_model", "ai_endpoint", "ai_timeout"):
            ok, error, _cleaned = validate_ai_setting(key, merged.get(key))
            if not ok:
                raise ValueError(error)
    return merged


def _read_legacy_llm_config(env_file: Path | None) -> tuple[str, str]:
    """读取旧 Key 与端点，字段优先级与运行时 Settings 完全一致。"""
    if env_file is None or not Path(env_file).is_file():
        return "", DEFAULT_DASHSCOPE_ENDPOINT
    try:
        text = Path(env_file).read_text(encoding="utf-8-sig", errors="replace")
    except OSError:
        return "", DEFAULT_DASHSCOPE_ENDPOINT
    values: dict[str, str] = {}
    watched = set(LEGACY_LLM_KEY_FIELDS) | set(LEGACY_LLM_ENDPOINT_FIELDS)
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        key = key.strip()
        if key in watched:
            values[key] = value.strip().strip("\"'")

    # bootstrap.settings 使用 env_value：新名存在时哪怕为空也不再回退旧名，
    # 随后才回退无前缀的 DASHSCOPE_API_KEY。
    if "NOTICEHUB_LLM_API_KEY" in values:
        api_key = values.get("NOTICEHUB_LLM_API_KEY", "").strip() or values.get(
            "DASHSCOPE_API_KEY", ""
        ).strip()
    else:
        api_key = values.get("QQ_DIGEST_LLM_API_KEY", "").strip() or values.get(
            "DASHSCOPE_API_KEY", ""
        ).strip()

    if "NOTICEHUB_LLM_ENDPOINT" in values:
        endpoint = values.get("NOTICEHUB_LLM_ENDPOINT", "").strip()
    else:
        endpoint = values.get("QQ_DIGEST_LLM_ENDPOINT", "").strip()
    return api_key, endpoint or DEFAULT_DASHSCOPE_ENDPOINT


def _read_legacy_llm_key(env_file: Path | None) -> str:
    return _read_legacy_llm_config(env_file)[0]


def legacy_key_available(legacy: SimpleNamespace | None) -> bool:
    return bool(_read_legacy_llm_key(getattr(legacy, "env_file", None)))


def migrate_legacy_llm_key(
    data_dir: Path, legacy: SimpleNamespace | None
) -> dict[str, object]:
    """仅当插件密钥库为空时复制旧 Key；不删除或改写旧 ``.env``。"""
    with _SECRET_WRITE_LOCK:
        repository = secret_repository(data_dir)
        try:
            if repository.has_key():
                return {
                    "ok": True,
                    "migrated": False,
                    "reason": "already_configured",
                }
        except SecretRepositoryError as error:
            return {
                "ok": False,
                "migrated": False,
                "reason": "secret_store_error",
                "error": str(error),
            }
        legacy_key, legacy_endpoint = _read_legacy_llm_config(
            getattr(legacy, "env_file", None)
        )
        if not legacy_key:
            return {"ok": True, "migrated": False, "reason": "no_legacy_key"}
        ok, _error, legacy_endpoint = validate_ai_setting(
            "ai_endpoint", legacy_endpoint
        )
        if not ok:
            return {
                "ok": False,
                "migrated": False,
                "reason": "invalid_legacy_endpoint",
                "error": "旧 .env 的 LLM 端点地址无效，未迁移 Key",
            }
        try:
            repository.save(
                legacy_key,
                provider=provider_for_endpoint(str(legacy_endpoint)),
                endpoint=str(legacy_endpoint),
            )
        except DpapiUnavailableError as error:
            return {
                "ok": False,
                "migrated": False,
                "reason": "dpapi_unavailable",
                "error": str(error),
            }
        except (SecretRepositoryError, ValueError) as error:
            return {
                "ok": False,
                "migrated": False,
                "reason": "secret_store_error",
                "error": str(error),
            }
        return {"ok": True, "migrated": True, "reason": "migrated"}


def save_api_key(data_dir: Path, payload: dict[str, Any]) -> dict[str, object]:
    if not isinstance(payload, dict):
        raise ValueError("密钥参数必须是 JSON 对象")
    if set(payload) - {"apiKey", "provider", "endpoint"}:
        raise ValueError("密钥参数不支持额外字段")
    api_key = payload.get("apiKey")
    if not isinstance(api_key, str) or not api_key.strip():
        raise ValueError("API Key 不能为空")
    ok, error, provider = validate_ai_setting("ai_provider", payload.get("provider"))
    if not ok:
        raise ValueError(error)
    ok, error, endpoint = validate_ai_setting("ai_endpoint", payload.get("endpoint"))
    if not ok:
        raise ValueError(error)
    with _SECRET_WRITE_LOCK:
        repository = secret_repository(data_dir)
        state = repository.save(api_key, provider=str(provider), endpoint=str(endpoint))
    return {"ok": True, **state}


def ai_state(
    data_dir: Path, settings: dict[str, Any], legacy: SimpleNamespace | None
) -> dict[str, Any]:
    try:
        key_state = secret_repository(data_dir).public_state()
        storage_error = ""
    except SecretRepositoryError as error:
        key_state = {"hasKey": secret_path(data_dir).is_file(), "keyTail": ""}
        storage_error = str(error)
    return {
        "enabled": bool(settings.get("ai_enabled")),
        "provider": str(settings.get("ai_provider") or ""),
        "model": str(settings.get("ai_model") or ""),
        "endpoint": str(settings.get("ai_endpoint") or ""),
        "timeout": int(settings.get("ai_timeout") or 20),
        **key_state,
        "legacyKeyAvailable": legacy_key_available(legacy),
        "platform": "windows" if os.name == "nt" else "unsupported",
        "storageError": storage_error,
        "providers": public_providers(),
        "privacy": AI_PRIVACY_TEXT,
    }


def _friendly_llm_error(error: Exception, api_key: str) -> str:
    text = str(error) or error.__class__.__name__
    if api_key:
        text = text.replace(api_key, "***")
    low = text.lower()
    status = getattr(error, "status", 0)
    try:
        status = int(status or 0)
    except (TypeError, ValueError):
        status = 0
    if status == 401 or "401" in low or "unauthorized" in low or "invalid api key" in low:
        return "API Key 无效或已失效，请重新填写"
    if status == 403 or "403" in low or "forbidden" in low:
        return "服务商拒绝了请求，请检查账号状态或权限"
    if status == 404 or "404" in low or ("model" in low and "not found" in low):
        return "服务商不认识该模型或端点，请检查模型名和接口地址"
    if status == 429 or "429" in low or "rate limit" in low or "quota" in low:
        return "请求被限流或额度不足，请稍后重试"
    if status >= 500:
        return "服务商暂时不可用，请稍后重试"
    if isinstance(error, TimeoutError) or "timed out" in low or "timeout" in low or "超时" in text:
        return "连接超时，请检查网络或端点地址"
    if "connection refused" in low or "10061" in text or "连接" in text:
        return "无法连接到端点，请检查网络和接口地址"
    # 未知异常可能来自 provider 响应体，不能把原始文本透传到页面或日志。
    return "服务商返回异常，请稍后重试"


def test_ai_connection(
    data_dir: Path,
    settings: dict[str, Any],
    payload: dict[str, Any] | None = None,
) -> dict[str, object]:
    """用固定短提示测试当前表单；不保存表单，也不发送任何任务内容。"""
    if payload is None:
        payload = {}
    if not isinstance(payload, dict):
        return {"ok": False, "error": "测试参数必须是 JSON 对象"}
    allowed = set(AI_SETTING_KEYS) | {"apiKey"}
    if set(payload) - allowed:
        return {"ok": False, "error": "测试参数不支持额外字段"}

    changes: dict[str, Any] = {}
    for key in AI_SETTING_KEYS:
        if key in payload:
            ok, error, cleaned = validate_ai_setting(key, payload[key])
            if not ok:
                return {"ok": False, "error": error}
            changes[key] = cleaned
    try:
        candidate = apply_ai_settings(settings, changes)
    except ValueError as error:
        return {"ok": False, "error": str(error)}

    provider = get_llm_provider(str(candidate.get("ai_provider") or "")) or {}
    supplied_key = payload.get("apiKey")
    if supplied_key is not None and not isinstance(supplied_key, str):
        return {"ok": False, "error": "API Key 格式不正确"}
    api_key = str(supplied_key or "").strip()
    if not api_key and provider.get("needs_key"):
        try:
            api_key = secret_repository(data_dir).read_for_endpoint(
                str(candidate.get("ai_endpoint") or "")
            )
        except SecretBindingError as error:
            return {"ok": False, "error": str(error)}
        except SecretRepositoryError as error:
            return {"ok": False, "error": str(error)}
    if provider.get("needs_key") and not api_key:
        return {"ok": False, "error": "尚未配置 API Key，请先保存密钥"}
    if not provider.get("needs_key"):
        api_key = ""

    import qq_digest

    started = time.monotonic()
    try:
        reply = qq_digest.chat_completion(
            [{"role": "user", "content": "只回复三个字：已连通"}],
            api_key,
            str(candidate.get("ai_model") or ""),
            str(candidate.get("ai_endpoint") or ""),
            int(candidate.get("ai_timeout") or 20),
            max_tokens=16,
            retries=0,
            backoff=0.0,
            backend="ollama" if provider.get("id") == "ollama" else "openai",
        )
    except Exception as error:  # noqa: BLE001 - 页面需要可理解的失败
        return {
            "ok": False,
            "error": _friendly_llm_error(error, api_key),
            "model": str(candidate.get("ai_model") or ""),
            "endpoint": str(candidate.get("ai_endpoint") or ""),
        }
    safe_reply = " ".join(str(reply or "").split())
    if api_key:
        safe_reply = safe_reply.replace(api_key, "***")
    return {
        "ok": True,
        "model": str(candidate.get("ai_model") or ""),
        "endpoint": str(candidate.get("ai_endpoint") or ""),
        "reply": safe_reply[:120],
        "seconds": round(time.monotonic() - started, 1),
    }
