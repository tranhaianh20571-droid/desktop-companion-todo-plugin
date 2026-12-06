"""LLM 服务商预设。

管理页、运行时设置 API 与插件 sidecar 共用同一份预设，避免接口地址和模型名
在多处漂移。这里只放非秘密配置，不读取环境变量，也不发起网络请求。
"""

from __future__ import annotations

from typing import Any

LLM_PROVIDERS: list[dict[str, Any]] = [
    {
        "id": "deepseek",
        "name": "DeepSeek（推荐，最便宜）",
        "hint": "按量付费：输入约 ¥1、输出约 ¥4 每百万字，一个月一般不到一块钱；能读图。",
        "endpoint": "https://api.deepseek.com/chat/completions",
        "model": "deepseek-flash",
        "vision_model": "deepseek-flash",
        "key_url": "https://platform.deepseek.com/api_keys",
        "key_steps": [
            "打开 platform.deepseek.com，用手机号注册并登录",
            "左侧点「API keys」，再点「创建 API key」",
            "复制弹出的那一串 sk- 开头的字符，粘到下面的「钥匙」里",
        ],
        "needs_key": True,
    },
    {
        "id": "zhipu",
        "name": "智谱 GLM（免费）",
        "hint": "glm-4.7-flash 和能看图的 glm-4.6v-flash 都是 ¥0，长期免费，注册就能用。",
        "endpoint": "https://open.bigmodel.cn/api/paas/v4/chat/completions",
        "model": "glm-4.7-flash",
        "vision_model": "glm-4.6v-flash",
        "key_url": "https://open.bigmodel.cn/usercenter/apikeys",
        "key_steps": [
            "打开 open.bigmodel.cn，用手机号注册并登录",
            "进「API Keys」页面，复制默认那串钥匙",
            "粘到下面；模型名已经替你填好了",
        ],
        "needs_key": True,
    },
    {
        "id": "aliyun_bailian",
        "name": "阿里云百炼（通义千问，送 100 万字）",
        "hint": "新人送 100 万字（90 天内有效，仅北京地域），之后约 ¥0.8/百万字；读图最准。",
        "endpoint": "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions",
        "model": "qwen3.8-flash",
        "vision_model": "qwen3.8-flash",
        "key_url": "https://bailian.console.aliyun.com/?apiKey=1",
        "key_steps": [
            "打开阿里云百炼控制台，用支付宝或淘宝账号登录",
            "点右上角「API-KEY」→「创建我的 API-KEY」",
            "复制 sk- 开头的字符，粘到下面",
        ],
        "needs_key": True,
    },
    {
        "id": "siliconflow",
        "name": "硅基流动（免费模型）",
        "hint": "模型广场里有标价 ¥0 的模型（GLM-5.3-Flash），免费还能读图片。",
        "endpoint": "https://api.siliconflow.cn/v1/chat/completions",
        "model": "zai-org/GLM-5.3-Flash",
        "vision_model": "zai-org/GLM-5.3-Flash",
        "key_url": "https://cloud.siliconflow.cn/account/ak",
        "key_steps": [
            "打开 cloud.siliconflow.cn，注册并登录",
            "左侧「API 密钥」→「新建 API 密钥」",
            "复制 sk- 开头的字符，粘到下面",
        ],
        "needs_key": True,
    },
    {
        "id": "moonshot",
        "name": "月之暗面 Kimi",
        "hint": "按量付费，约 ¥1.1/百万字输入。中文长文读得准。",
        "endpoint": "https://api.moonshot.cn/v1/chat/completions",
        "model": "kimi-k2.6",
        "vision_model": "kimi-k2.6",
        "key_url": "https://platform.kimi.com/",
        "key_steps": [
            "打开 platform.kimi.com，用手机号注册并登录",
            "进「API Key 管理」，新建一个",
            "复制 sk- 开头的字符，粘到下面",
        ],
        "needs_key": True,
    },
    {
        "id": "ollama",
        "name": "本机跑的 Ollama（免费，但要显卡）",
        "hint": "完全免费、断网也能用，只花电费；要有显卡，速度比云服务慢。",
        "endpoint": "http://127.0.0.1:11434/v1/chat/completions",
        "model": "qwen3:8b",
        "vision_model": "",
        "key_url": "https://ollama.com/download",
        "key_steps": [
            "先装 Ollama（点下面链接），装完在命令行执行 ollama pull qwen3:8b",
            "本机模型不用钥匙，直接点「保存并测试」",
        ],
        "needs_key": False,
    },
    {
        "id": "custom",
        "name": "其它（自己填接口地址）",
        "hint": "任何大模型服务都行，地址以 /v1/chat/completions 结尾即可。",
        "endpoint": "",
        "model": "",
        "vision_model": "",
        "key_url": "",
        "key_steps": [],
        "needs_key": True,
    },
    {
        "id": "off",
        "name": "不接 AI（只记录原始消息）",
        "hint": "不调用模型。群里消息只归档，不出摘要。",
        "endpoint": "",
        "model": "",
        "vision_model": "",
        "key_url": "",
        "key_steps": [],
        "needs_key": False,
    },
]

LLM_PROVIDER_BY_ID: dict[str, dict[str, Any]] = {
    str(item["id"]): item for item in LLM_PROVIDERS
}


def get_llm_provider(provider_id: str) -> dict[str, Any] | None:
    return LLM_PROVIDER_BY_ID.get(str(provider_id))


def provider_for_endpoint(endpoint: str) -> str:
    """按当前接口地址反推用户选的是哪一家；认不出来就是 custom。"""
    target = str(endpoint or "").strip().lower().rstrip("/")
    for item in LLM_PROVIDERS:
        preset = str(item.get("endpoint") or "").strip().lower().rstrip("/")
        if preset and preset == target:
            return str(item["id"])
    return "custom"
