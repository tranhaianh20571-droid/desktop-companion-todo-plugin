# 待办插件领域术语

本仓库把群通知、规则消息和手动输入整理为可追踪的待办，并通过藤蔓视图展示。

## Language

**Task（待办）**:
由原始消息或手动输入形成的一项可追踪事项。
_Avoid_: item, record

**Task Title（待办标题）**:
Task 的原始短标题，作为 AI 短标题不可用时的展示回退和原文的一部分。
_Avoid_: summary text, headline

**AI Short Title（AI 短标题）**:
为卡片生成的约 10 字派生标题，只概括事项，不替代 Task Title 或 Original Source。
_Avoid_: task title, summary, raw title

**Urgency（紧迫度）**:
根据逾期、紧急状态和截止时间确定性计算的展示等级；置顶和重要标记不参与。
_Avoid_: priority, pinned, importance

**Important（重要标记）**:
用户对 Task 的保护标记；重要 Task 完成或删除时必须输入动作对应的确认短语。
_Avoid_: urgent, pinned, importance

**Confirmation（分级确认）**:
完成或删除前的保护步骤；普通 Task 使用复选框，重要 Task 使用精确短语。
_Avoid_: alert, prompt

**Explicit Collapse（显式收回）**:
只有点击藤根、上甩藤尖或使用菜单时才触发的藤蔓收回；失焦和截图不触发。
_Avoid_: auto close, blur collapse

**Action（行动项）**:
Task 中简短说明“需要做什么”的文字，不等于完整原文。
_Avoid_: note, description, body

**Details（详细信息）**:
Task 的结构化补充事实列表；手动待办可在其中保存保留换行的纯文本详细内容。
_Avoid_: raw text, content body

**Original Source（原始来源）**:
与 Task 关联的一条或多条原始消息；手动 Task 没有外部原始消息。
_Avoid_: evidence, source text

**Digest（群摘要）**:
采集器对一批消息进行整理后生成的摘要与行动项集合，不是单条 Task 的展示总结。
_Avoid_: task summary, AI summary

**AI Display Summary（AI 展示总结）**:
为单条 Task 按需生成的可选摘要与关键信息，只用于详情展示，不替代 Original Source 或 Task 字段。
_Avoid_: digest, task title, generated content

**Summary Cache（总结缓存）**:
AI Display Summary 的持久派生数据，按数据源、Task、内容、模型和提示词版本区分。
_Avoid_: task cache, digest archive

**Read-only Snapshot（只读快照）**:
迁移完成前由 sidecar 定期重建的本地数据副本；可以查看和缓存展示总结，但不能修改 Task。
_Avoid_: active database, read-only database

**Vine（藤蔓视图）**:
挂在屏幕右边缘的待办入口与列表视图。
_Avoid_: popup, jellyfish carousel
