# 待办插件 · 桌面伙伴

桌面伙伴（desktop-companion，Tauri 2 桌宠）的待办插件。把 QQ / 钉钉 / 微信 / 学习通的消息在本机整理成待办，显示在屏幕右上角垂下的藤蔓上。

> 桌面伙伴宿主本身尚未公开，本仓库目前只是插件源码，可以独立打包；安装需要本机已运行兼容的宿主。
>
> 当前版本 **0.12.4**，清单 `schemaVersion 1`，宿主要求 `engines.pet >=0.1.1, <0.2.0`。

## 功能

- **藤蔓入口**：屏幕右上角垂下短藤，点藤尖展开全部待办；支持新建/编辑、置顶、完成、忽略、删除和拖动排序。
- **AI 短标题与紧迫度**：可见卡片按需生成约 10 字的 AI 短标题，并按逾期、紧急和截止时间在标题前显示紧迫度修饰词；未生成或失败时回退原标题。
- **重要标记**：待办可标记为「重要」，标记保存在插件自有表里；重要待办完成或删除时，服务端强制要求输入「我确认完成」/「我确认删除」。
- **分级确认**：藤蔓、旧弹层和管理页的既有完成/删除入口都必须先确认；普通待办勾选确认，重要待办输入精确短语。
- **AI 展示总结**：详情标题下先显示紧凑摘要和最多三条关键信息，原文统一放在「原文」区按需展开；支持缓存复用和手动重新总结。
- **浏览态复制**：卡片标题和标签、详情里的摘要与原文可直接拖选复制，无需进入编辑；从卡片空白处拖动仍可排序。摘要里的日期和时间用暖金色标出，关键要点集中展示，已有缓存无需重生成。
- **多行 Details**：新建和编辑待办都有始终可见的详细信息区，按纯文本保存换行；旧待办没有 Details 时回退展示原有 Action。
- **藤蔓右键菜单**：按收拢、展开和探头状态显示新建、收回、收起或种回操作；卡片右键仍使用原有任务菜单。
- **显式收回**：失焦、截图和切换窗口不会自动收回或丢失草稿；只有点击藤根/藤顶、上甩藤尖或使用右键菜单才收回。
- **收起与找回**：右键「收起藤蔓」后，可从灯笼鱼菜单「种下藤蔓」、右上角顶边热区或管理页开关找回来。
- **待办管理**：桌宠设置页 →「待办管理」，独立窗口里查看概览、接入状态、数据源、AI 设置和偏好。
- **本机采集**：插件自带 sidecar，随桌宠常驻（`lifecycle: pet`），不打开藤蔓时也在采集。
- **消息源**：QQ（经 NapCat / OneBot）、钉钉、微信、学习通。

## AI 展示总结

1. 打开「待办管理」→「偏好」→「AI 展示总结」。
2. 选择服务商预设或填写自定义 OpenAI 兼容端点，再填写模型和超时时间。
3. 需要云服务时保存 API Key，并先点「测试连接」；本机 Ollama 不需要 Key。
4. 开启「启用 AI 展示总结」并保存。之后只为进入视口的卡片串行生成短标题与摘要；详情打开时复用同一缓存。

展示总结只影响藤蔓详情，不改变采集器现有的 Digest 模型、提示词或推送行为。总结输入优先使用自动待办的全部可读 Original Source，读不到时回退到 Task 字段；手动待办直接使用标题、Action 和 Details。输入超过 8000 字时保留首尾并提示已截断；模型输出固定为 `{shortTitle, summary, keyPoints}`：短标题约 6–12 个中文字符、最多 14 个字符并去掉首尾标点，摘要不超过 200 字，关键信息最多三条且每条不超过 60 字。`summary` 与 `keyPoints` 的总长度必须短于输入原文，输入很短时允许摘要为空、关键信息为空；`shortTitle` 始终有值、不参与这个预算，模型漏字段时由原始 Task Title 确定性兜底（去 @提及、URL、首尾标点和秘密值，截到约 10–12 字），不会让整次总结失败。任何字段都不复述密码、密钥、验证码、Token、API Key 等秘密值。单次展示总结请求最长 20 秒，失败后 5 分钟内不自动重试，但可手动「重新总结」。

总结缓存保存在插件数据目录的独立 SQLite 缓存库中，不写 Task 表或只读快照。关闭 AI 后只隐藏总结并保留缓存；原文、Task 字段、模型、端点或提示词版本变化时缓存自动失效。只读快照允许查看和缓存总结，但不能修改 Task。

## 重要标记

- 看板任务对象返回 `important: boolean`；只读快照没有持久标记时恒为 `false`。
- 标记保存在插件自有表 `plugin_todo_flags`（`bin/todo_flags.py`），不复用上游 `importance` / `pinned` / `urgent`，不升 `SCHEMA_VERSION`，也不写 legacy 源库或只读快照。
- `tasks.important`（`POST /api/tasks/important`）只允许 active/writable 数据源。
- `tasks.action` 允许可选 `confirmText`；目标待办 `important` 为真且动作是 `done` / `delete` 时，服务端要求 `confirmText` 精确等于 `我确认完成` / `我确认删除`，缺失或不匹配返回 `409` 与 `confirmationRequired: true`。这是服务端判定，UI 勾选确认不能替代；普通待办不受影响。
- 待办删除后标记随之清理。

完整契约见 [`docs/rpc.md`](docs/rpc.md)。

## 隐私边界

待办与采集数据默认留在本机，不上传。管理页的「AI 展示总结」默认关闭；开启后，待办标题、行动项、详细信息和可读原始消息会发送到你配置的 LLM 端点，用于生成藤蔓详情中的展示总结。管理页「测试连接」只发送固定测试短句，不发送待办内容。

API Key 使用 Windows DPAPI 加密保存在插件数据目录的独立密钥库中，不进入普通 `settings.json`、日志、看板 RPC 或插件包。密钥绑定保存时的端点；切换到其他端点时不会误发凭据。非 Windows 平台拒绝以明文保存云 API Key。旧 `.env` 中的 LLM Key 只会在插件密钥库为空时复制，不会删除或修改原文件，因此不会影响采集器原有配置。

## 多行 Details

- 标题最多 200 字，Details 最多 5000 字；超出时在输入旁提示，不静默截断。
- Details 使用纯文本 `pre-wrap` 展示，保留段落和空行，不引入 Markdown 或富文本。
- Enter 正常换行，Ctrl/Cmd + Enter 提交，Esc 取消；截止日期与备注继续可折叠。
- 看板任务对象返回 `details: string[]`，元素内部换行原样保留。
- 创建和更新 RPC 接收可选 `details`；更新时省略表示保留原值，传 `[]` 表示清空。
- 旧客户端继续只提交 `note`，行为不变；新客户端同时提交 `details` 和 `note`。
- 旧 Task 没有 Details 时回退展示 Action，下次编辑保存时再写入 Details，不批量迁移旧数据。

完整的请求与响应契约见 [`docs/rpc.md`](docs/rpc.md)。

## 藤蔓右键菜单

| 当前状态 | 菜单项 |
| --- | --- |
| `stub`（收拢） | 新建待办、收起藤蔓 |
| `open`（展开） | 新建待办、收回、收起藤蔓 |
| `peek`（探头） | 种下藤蔓、新建待办 |

只读模式不显示「新建待办」。右键目标只包括顶簇、藤茎和藤尖，透明空白区域不触发菜单。

## 目录

```
plugin.json              清单：贡献的菜单项、设置行、窗口、sidecar 与端点白名单
bin/                     本机程序（sidecar、采集器、迁移、排序、AI 设置与密钥库）
ui/                      藤蔓入口、待办弹层与管理页
runtime/noticehub/       运行时（来自 notice-hub，见 NOTICE.md）
runtime/qq_digest.py     运行时（来自 notice-hub）
runtime/_vendor/         第三方依赖，不入库，由 build.py 安装
build.py                 打包脚本
requirements.txt         打包时安装的第三方依赖
tests/                   单元测试，不进插件包
docs/rpc.md              插件 sidecar RPC 契约
docs/adr/                领域架构决策
GLOSSARY.md              领域术语
AGENTS.md                仓库协作约定
docs/agents/             issue tracker、triage 与领域文档约定
```

## 打包

需要 Python 3.11+。

```bash
python build.py
```

产出 `dist/todo-real-<版本>.zip`，版本号取自 `plugin.json`。`runtime/_vendor/` 从 `requirements.txt` 安装后一起打进包里，所以**本机不需要预装这些依赖**，宿主用哪个 `python.exe` 都能跑。

离线或需要可复现时，从本地 wheel 目录安装，不访问网络：

```bash
python build.py --find-links path/to/wheels
```

只复用已经安装好的 `runtime/_vendor/` 时：

```bash
python build.py --no-deps
```

包内包含程序代码、运行时 README 以及 `LICENSE`、`NOTICE.md`，不含 `tests/`、`docs/` 等开发文件，也不含用户数据、日志或密钥。

## 运行测试

需要 Python 3.11+，以及 `runtime/_vendor/` 里的第三方依赖（侧车模块一导入就会用到；打包时 `build.py` 会自动安装，只想跑测试可以照同样方式装一次：`python -m pip install -r requirements.txt --target runtime/_vendor`）。

```bash
python -m unittest discover -s tests -t .
node --test "tests/js/**/*.test.mjs"
git diff --check
```

测试放在仓库根目录的 `tests/` 包里，不进插件包（`build.py` 只打包 `bin/`、`ui/`、`runtime/`）。`ui/` 下的东西都会被打进包，所以测试不要放进 `ui/`。侧车测试只用系统临时目录里现造的数据目录，不读写本机真实的 active 数据目录。藤蔓布局、模式状态机、入口偏好和共享看板规则使用 Node 内置测试运行器，不需要安装依赖。

## 安装与官方发布

桌宠右键 →「插件商店」→「从本地 zip 安装」，填入 zip 路径。

本地安装的包标记为「未验证」，可以正常打开藤蔓和管理页；但宿主只允许**官方包**使用 `lifecycle: pet` 常驻采集和 `autostart` 自动打开藤蔓。官方发布时，把构建产物复制到宿主仓库的 `official/todo-0.12.4.zip`，使用宿主现有脚本签名并校验：

```bash
# 在宿主仓库执行；SIGNING_KEY 指向仓库外的私钥 JSON，不要在命令或日志中打印内容
SIGNING_KEY=/path/to/signing-key.json node scripts/sign-packages.mjs
SIGNING_KEY=/path/to/signing-key.json node scripts/sign-packages.mjs --check
```

签名覆盖 zip 的原始字节，生成同名的 `.sig` 文件。发布前确认没有测试 sidecar 占用插件目录；安装后通过 `plugin.info` 确认版本为 `0.12.4`、来源为官方且 `integrity` 为 `ok`，再确认 WebView 加载的是新包内的 `ui/vine/` 资源。升级安装会保留插件数据目录中的 Task、偏好、密钥和总结缓存；验收时还应确认原有 Task 数量与内容不变、采集器正常，以及桌面快捷方式仍指向正确宿主和程序。

## 接入规范

清单里的 `contributes` 决定插件在桌宠界面上出现什么。

### 菜单

```json
"menu": { "label": "种下藤蔓", "icon": "ui/icon-vine.png", "order": 10, "hidden": true, "window": "vine" }
```

| 字段 | 说明 |
|---|---|
| `label` | 菜单文字，默认取插件 `name` |
| `icon` | 包内 png/svg 路径，不超过 64 KiB；缺省用宿主默认图标 |
| `order` | 排序，越小越靠前，默认 100 |
| `hidden` | 是否默认隐藏，默认 `false`；运行时可用 `menu.setVisible` 修改 |
| `window` | 点击后打开的窗口 id，必须是本插件已声明的窗口 |

图标是图片，不随悬停变色，颜色需画在文件里。只有贡献了窗口的插件才会出现在菜单里。「种下藤蔓」只在藤蔓收起时显示，点击已打开的藤蔓窗口会收到 `pluginactivate`。

### 设置页

```json
"settings": [
  { "label": "待办管理", "icon": "ui/icon-management.svg", "window": "management", "order": 10 }
]
```

每一项是设置页的一行，点击后收起浮层并打开 `window` 指向的窗口。`window` 必须是本插件在 `windows` 里声明过的 id，否则宿主拒绝安装。

### 窗口

```json
"windows": [
  { "id": "popup", "title": "待办", "role": "popup", "width": 268, "height": 462 },
  { "id": "management", "title": "待办 · 管理", "ui": "ui/management/index.html", "width": 1000, "height": 700 },
  { "id": "vine", "title": "藤蔓待办", "ui": "ui/vine/index.html", "role": "edge", "autostart": true, "width": 480 }
]
```

`role: "popup"` 是贴在桌宠上方的无边框透明置顶窗；不写 `role` 是普通窗口。`role: "edge"` 是贴在主显示器右上角的透明置顶窗，默认整窗点击穿透，页面通过 `window.setRegions` 上报交互区域和悬停热区；`autostart: true` 只对官方且完整性校验通过的包生效。菜单点击默认打开第一个窗口。

### 与宿主通信

插件窗口跑在独立 webview 里，只能调用 `plugin_rpc` 一个命令。宿主打开窗口时注入 `window.__PLUGIN_TOKEN__`：

```js
const invoke = window.__TAURI_INTERNALS__.invoke;
invoke('plugin_rpc', {
  token: window.__PLUGIN_TOKEN__,
  method: 'sidecar.call',
  params: { endpointId: 'tasks.list', params: {} },
});
```

`sidecar.call` 只能走清单 `sidecar.endpoints` 里声明的端点。插件侧车的 AI 设置、总结、来源列表与 Details 契约见 [`docs/rpc.md`](docs/rpc.md)。

### sidecar

`.py` 文件由宿主用 `python.exe` 启动。参数可用占位符 `${port}`、`${logFile}`、`${dataDir}`、`${pluginId}`。启动后：

1. 从 stdin 第一行读令牌；
2. 在 `127.0.0.1:${port}` 提供 `health.path`，校验请求头 `X-Token`，约 5 秒内需通过健康检查；
3. 监听 stdin，收到 `shutdown` 后优雅退出，宽限 10 秒。

数据写入 `${dataDir}`，卸载插件时保留。

## 许可

[PolyForm Noncommercial License 1.0.0](LICENSE)，仅限非商业用途。

`runtime/` 下的运行时代码来自 [ExpertKT/notice-hub](https://github.com/ExpertKT/notice-hub)，版权归原作者。来源版本与本地修改清单见 [NOTICE.md](NOTICE.md)。再分发本仓库或其构建产物时，请保留 `LICENSE` 与 `NOTICE.md`。
