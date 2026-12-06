# Task 详细信息与 AI 展示总结的归属

Status: accepted

Task 的 `summary` 继续作为标题，`action` 继续作为简短行动项，`details` 复用为结构化补充事实列表，并允许手动待办在其中保存保留换行的纯文本详细信息。单条 Task 的 AI 展示总结不写入 Task 表，而是保存在 sidecar 独立的持久缓存中；缓存按数据源、Task、内容哈希、模型和提示词版本区分。这样既保留原始数据语义，也避免只读快照每 3 秒重建时丢失缓存或误改任务。

插件的 AI 配置只驱动藤蔓详情的按需总结，不改变采集器现有的 Digest 生成行为。API Key 使用 Windows DPAPI 加密保存；旧 `.env` Key 只复制到插件密钥库，在采集器仍可能使用它时保留原行。自动 Task 优先使用全部可读 Original Source 生成总结，读不到时回退到 Task 字段；手动 Task 直接使用 Task 字段。
