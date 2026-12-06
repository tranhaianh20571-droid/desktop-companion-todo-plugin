# 待办插件 sidecar RPC 契约

本文记录待办插件在宿主 `sidecar.call` 之下新增或扩展的 Task Details、Original Source 与 AI Display Summary 契约。完整的端点白名单、HTTP 方法和超时时间以仓库根目录 [`plugin.json`](../plugin.json) 为准；宿主通用 RPC 与错误信封见桌面伙伴宿主的插件契约文档。

## 调用方式

```js
const invoke = window.__TAURI_INTERNALS__.invoke;

const result = await invoke('plugin_rpc', {
  token: window.__PLUGIN_TOKEN__,
  method: 'sidecar.call',
  params: {
    endpointId: 'tasks.summary',
    params: { taskId: '123', force: false },
  },
});
```

- 所有请求都由宿主转发到本机 sidecar，页面不能直接访问外网。
- 端点只接受清单中声明的 `endpointId`。
- 业务成功响应通常是 JSON 对象；参数或资源错误使用非 2xx，宿主透出 `{ "error": "..." }`。
- Task ID 在 RPC 参数中通常写成字符串，sidecar 会规范为正整数。
- API Key 只允许出现在 `ai.key` 或 `ai.test` 的请求参数中；任何响应、日志和看板数据都不得返回完整 Key。

## 能力与兼容

`tasks.list` 返回的看板包含：

```json
{
  "capabilities": {
    "taskDetails": true,
    "taskSources": true,
    "aiSummary": true
  }
}
```

新 UI 在创建或更新前检查 `taskDetails`，在读取来源前检查 `taskSources`，在加载总结前检查 `aiSummary`。能力缺失表示 sidecar 过旧，应提示升级插件，不能出现“保存成功但 Details 丢失”。

只读快照与正常数据源使用相同响应结构，区别由看板顶层 `readOnly`、`writable` 和 `source` 表达。只读快照允许调用 `tasks.sources` 与 `tasks.summary`；总结只写独立缓存，不经过 Task 写入门禁。

## Task Details

### `tasks.list` · `GET /api/board`

返回看板与 `tasks` 列表。每个 Task 新增：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `details` | `string[]` | 结构化 Details；元素内部的 `\n`、空行和段落原样保留。旧 Task 没有 Details 时为 `[]`。 |
| `action` | `string` | 简短 Action，继续按既有单行语义归一化。 |
| `title` | `string` | Task Title，继续按既有单行语义归一化。 |
| `important` | `boolean` | 插件自有「重要」标记；只读快照没有持久标记时恒为 `false`。 |

看板顶层同时返回 `capabilities`、`readOnly`、`writable`、`mode`、`source`、`groups`、`tasks` 和统计信息。

## 重要标记

`important` 保存在插件自有表 `plugin_todo_flags` 中，不复用上游 `tasks.importance` /
`pinned` / `urgent`，也不改动旧库 schema 或 `PRAGMA user_version`。标记只写入插件活动库：
legacy 源库与只读快照从不写入，没有这张表时一律返回 `false`。待办被删除时标记随之清理。

### `tasks.important` · `POST /api/tasks/important`

请求：

```json
{ "taskId": 123, "important": true }
```

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `taskId` | 是 | Task ID，字符串或正整数。 |
| `important` | 是 | 必须是布尔值；`false` 取消标记并删除该行。 |

响应：

```json
{
  "ok": true,
  "taskId": 123,
  "important": true,
  "board": { "tasks": [{ "id": 123, "important": true }] }
}
```

- 只允许 active/writable 数据源；只读快照返回 `409` 与 `readOnly: true`。
- 待办不存在返回 `400`；`important` 不是布尔值返回 `400`。

### `tasks.action` · `POST /api/tasks/{id}`

请求在原有 `action` 之外允许可选的 `confirmText`：

```json
{ "action": "done", "confirmText": "我确认完成" }
```

- 当目标 Task `important` 为 `true` 且 `action` 是 `done` / `delete` 时，服务端强制要求
  `confirmText` 精确等于 `我确认完成` / `我确认删除`。这是服务端判定，UI 勾选确认不能替代。
- 缺失或不匹配时返回 `409`：

```json
{
  "ok": false,
  "confirmationRequired": true,
  "expectedConfirmation": "我确认完成",
  "error": "这条待办已标记为重要，done 前请先输入「我确认完成」确认"
}
```

- 普通（未标记重要）的任务完成与删除不要求 `confirmText`，行为不变。

### `tasks.create` · `POST /api/tasks/create`

请求：

```json
{
  "summary": "整理发布清单",
  "details": ["第一行\n\n第三行"],
  "note": "折叠备注",
  "deadline": "",
  "requestId": "unique-request-id"
}
```

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `summary` | 是 | Task Title，最多 200 字；保存时归一化为单行。 |
| `details` | 否 | `string[]`，多个元素保留列表边界，元素内部保留换行；拼接后长度最多 5000 字。新客户端显式提交，省略时创建空 Details。 |
| `note` | 否 | 折叠备注，写入 Action，继续按既有单行语义处理。 |
| `deadline` | 否 | ISO 截止时间；空字符串表示清除。 |
| `requestId` | 否 | 幂等请求标识，最多 128 字。 |

响应：

```json
{
  "ok": true,
  "taskId": 123,
  "duplicate": false,
  "task": { "id": 123, "title": "整理发布清单", "details": ["第一行\n\n第三行"], "action": "折叠备注" },
  "board": { "capabilities": { "taskDetails": true }, "tasks": [] }
}
```

重复的 `requestId` 返回已有 Task，并将 `duplicate` 设为 `true`。

### `tasks.update` · `POST /api/tasks/update`

请求字段与创建相同，但必须额外提供 `taskId`，无需 `requestId`：

```json
{
  "taskId": 123,
  "summary": "整理发布清单",
  "details": ["第一行\n\n第三行"],
  "note": "折叠备注",
  "deadline": ""
}
```

- 省略 `details` 表示保留原有 Details，兼容旧客户端。
- 显式传 `details: []` 表示清空 Details。
- 新 UI 同时提交 `details` 和 `note`，避免旧 sidecar 静默丢内容。
- 只能更新手动 Task；自动 Task 返回参数错误。
- 响应结构与创建相同，但不含 `duplicate`。

## Original Source 列表

### `tasks.sources` · `POST /api/tasks/sources`

请求：

```json
{ "taskId": "123" }
```

响应：

```json
{
  "ok": true,
  "taskId": 123,
  "sources": [
    {
      "id": "stable-source-id",
      "source": "qq",
      "sourceName": "QQ",
      "group": "项目群",
      "label": "QQ · 项目群",
      "time": "2026-12-06T10:00:00+08:00",
      "text": "原始消息文本",
      "blocks": [{ "type": "text", "text": "原始消息文本" }],
      "media": [],
      "readable": true
    }
  ],
  "missingSources": [{ "id": "removed-source-id", "reason": "message_missing" }],
  "sourceCount": 2,
  "readableCount": 1,
  "fallbackUsed": false,
  "fallback": {
    "title": "Task 标题",
    "action": "行动项",
    "details": ["详细信息"]
  }
}
```

- `sources` 只包含仍存在的消息，按时间再按来源标识稳定排序。
- `missingSources` 单独标记已被清理的悬空关联，不伪造原文。
- `sourceCount` 包含存在与缺失的来源；`readableCount` 只计算有可读文本或媒体元数据的来源。
- 没有任何可读来源时 `fallbackUsed` 为 `true`，调用方应使用 `fallback` 中的 Task 字段。
- 手动 Task 没有外部来源，直接返回空 `sources` 和 Task 字段回退。
- `media` 只含元数据；需要图片内容时继续调用既有 `tasks.media` RPC。
- 本 RPC 在只读快照中可用。

## AI Display Summary

### `tasks.summary` · `POST /api/tasks/summary`

请求：

```json
{ "taskId": "123", "force": false }
```

`force` 必须是布尔值，默认 `false`。`true` 表示绕过有效缓存并手动重新生成。

成功或可展示状态：

```json
{
  "ok": true,
  "enabled": true,
  "taskId": 123,
  "shortTitle": "整理发布清单",
  "summary": "一段不超过 200 字的中文摘要",
  "keyPoints": ["关键信息一", "关键信息二"],
  "cached": false,
  "generatedAt": "2026-12-06T10:00:00+08:00",
  "inputTruncated": false,
  "error": "",
  "errorCode": "",
  "cooldown": false,
  "retryAfterSeconds": 0
}
```

关闭 AI 时仍返回 `ok: true`，但 `enabled: false`，总结字段为空，前端隐藏总结区并继续展示原文。

失败状态使用 `ok: false`，并带有可展示的 `error`、稳定的 `errorCode`、是否处于 `cooldown` 以及 `retryAfterSeconds`。常见错误码包括 `summary_busy`、`timeout`、`rate_limit`、`provider_error`、`http_error`、`invalid_response`、`missing_api_key`、`secret_unavailable` 和 `empty_input`。

行为约束：

- 自动 Task 优先使用全部可读 Original Source；读不到时回退到标题、Action 和 Details。
- 手动 Task 直接使用标题、Action 和 Details。
- 输入最多 8000 字，超出时保留首尾并返回 `inputTruncated: true`。
- 模型输出固定为 `{"shortTitle","summary","keyPoints"}`；`summary` 缺失或 `keyPoints` 不是数组仍视为 `invalid_response`。
- `shortTitle` 约 6–12 个中文字符、最多 14 个 Unicode 字符，首尾标点会被去掉；应概括事项而不是重复原文。
- `shortTitle` 始终有值、不参与「短于原文」的预算：模型漏字段、给出空白或清洗后为空时，由原始 Task Title 确定性兜底（去掉 @提及、URL、首尾标点和秘密值，压缩空白，截到约 10–12 字）；Task Title 也不可用时退回摘要首句，最后退回固定文案 `待办事项`。缺 `shortTitle` 不会让整次总结失败。
- 输出为中文，摘要不超过 200 字，关键信息最多三条且每条不超过 60 字。
- `summary` 与 `keyPoints` 的总长度必须短于输入原文：输入很短时先丢关键信息，再把摘要压成一句，最后允许 `summary: ""` 与 `keyPoints: []`，不为凑结构写得比原文更长。
- 任何字段都不得复述密码、密钥、验证码、Token、API Key 等秘密值：provider 密钥与常见凭据形态会被确定性地替换成 `***`，只留下「包含密钥/验证码」这类类型描述；脱敏先于截断，兜底短标题同样脱敏。
- 单次请求最长 20 秒；同一 sidecar 同时最多生成一个总结。
- 失败不写缓存，5 分钟内不自动重试；`force: true` 可立即手动重试。
- 缓存键覆盖数据源身份、Task 稳定标识、完整输入哈希、Task 字段哈希、模型与端点身份、提示词版本；缓存行新增 `short_title` 列，旧提示词版本的缓存行在读取前被清除。
- 缓存位于插件数据目录的独立 SQLite 库，不写 Task 表或只读快照；关闭 AI 后保留缓存。
- 本 RPC 在只读快照中可用，且不会修改 Task。

## AI 设置

### `ai.get` · `GET /api/ai/settings`

无请求参数。返回管理页设置，其中 AI 字段同时提供顶层兼容字段和嵌套的 `ai` 状态：

```json
{
  "ok": true,
  "ai_enabled": false,
  "ai_provider": "deepseek",
  "ai_model": "deepseek-flash",
  "ai_endpoint": "https://api.deepseek.com/chat/completions",
  "ai_timeout": 20,
  "ai": {
    "enabled": false,
    "provider": "deepseek",
    "model": "deepseek-flash",
    "endpoint": "https://api.deepseek.com/chat/completions",
    "timeout": 20,
    "hasKey": false,
    "keyTail": "",
    "keyProvider": "",
    "keyEndpoint": "",
    "legacyKeyAvailable": false,
    "platform": "windows",
    "storageError": "",
    "providers": [],
    "privacy": "隐私说明…"
  }
}
```

`providers` 只包含非秘密预设。`hasKey`、`keyTail`、`keyProvider` 和 `keyEndpoint` 用于展示密钥状态；响应不包含完整 Key。

### `ai.save` · `POST /api/ai/settings`

请求只接受以下白名单字段，可全部或部分提交：

```json
{
  "ai_enabled": true,
  "ai_provider": "deepseek",
  "ai_model": "deepseek-flash",
  "ai_endpoint": "https://api.deepseek.com/chat/completions",
  "ai_timeout": 20
}
```

- `ai_enabled` 必须是布尔值。
- `ai_provider` 使用管理页预设 ID；插件展示总结不接受采集器的 `off` 预设，关闭请使用 `ai_enabled: false`。
- `ai_model` 最多 200 字。
- `ai_endpoint` 必须是 `http://` 或 `https://`，不能包含账号或密码。
- `ai_timeout` 是 5 到 120 的整数；展示总结实际单次请求仍封顶 20 秒。
- 切换服务商且未显式提交端点或模型时，同步填入该预设的默认值。
- 响应为更新后的完整设置，并增加 `saved` 字段列出实际写入的键。

### `ai.key` · `POST /api/ai/key`

请求：

```json
{
  "apiKey": "user-supplied-secret",
  "provider": "deepseek",
  "endpoint": "https://api.deepseek.com/chat/completions"
}
```

Key 使用 Windows DPAPI 加密后写入独立密钥库，并绑定当前端点；服务商 ID 会随密钥保存并展示，但不参与读取授权校验。响应为更新后的完整设置，加上：

```json
{
  "hasKey": true,
  "keyTail": "7890",
  "keyProvider": "deepseek",
  "keyEndpoint": "https://api.deepseek.com/chat/completions",
  "saved": ["ai_api_key"]
}
```

短 Key 不暴露尾号；任何情况下都不返回完整 Key。切换端点后，旧 Key 不会被发送到新端点，管理页会提示重新填写。非 Windows 平台拒绝保存云 API Key。

### `ai.test` · `POST /api/ai/test`

请求可包含 `ai.save` 的白名单字段，以及可选的 `apiKey`：

```json
{
  "ai_provider": "deepseek",
  "ai_model": "deepseek-flash",
  "ai_endpoint": "https://api.deepseek.com/chat/completions",
  "ai_timeout": 20,
  "apiKey": "user-supplied-secret"
}
```

测试使用当前表单值但不保存设置，只发送固定短句，不发送任何 Task 内容。成功响应：

```json
{
  "ok": true,
  "model": "deepseek-flash",
  "endpoint": "https://api.deepseek.com/chat/completions",
  "reply": "已连通",
  "seconds": 0.8
}
```

失败响应包含 `ok: false` 和脱敏后的 `error`，不回显 Key 或 provider 原始响应。

### `ai.migrate` · `POST /api/ai/migrate`

无请求参数。仅在插件密钥库为空时，从旧 `.env` 的规范 LLM Key 字段复制到 DPAPI 密钥库；不删除或修改 `.env`，因此不影响采集器。响应为完整设置，并增加：

```json
{
  "migration": {
    "ok": true,
    "migrated": true,
    "reason": "migrated"
  }
}
```

`reason` 还可能为 `already_configured`、`no_legacy_key`、`invalid_legacy_endpoint`、`dpapi_unavailable` 或 `secret_store_error`。失败时 `migration.ok` 为 `false`，并带有不含秘密值的 `error`。
