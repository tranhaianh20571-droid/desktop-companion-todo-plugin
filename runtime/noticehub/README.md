# noticehub 运行时

本目录是 [ExpertKT/notice-hub](https://github.com/ExpertKT/notice-hub) 的运行时快照，由待办插件的 sidecar 加载。上游版本、本地修改与许可说明见仓库根目录的 [`NOTICE.md`](../../NOTICE.md)。

本仓库只包含插件需要的运行时代码，不包含上游的启动器、测试或打包脚本。代码按功能分布在以下目录：

| 子包 | 用途 |
| --- | --- |
| `web/` | 基于标准库 `http.server` 的 HTTP 服务、接口与页面静态资源 |
| `receivers/` | QQ / OneBot、微信、钉钉、学习通等消息接收端 |
| `qq/` | NapCat 接入、托管与配对 |
| `ingest/` | 消息抽取、归纳与附件处理 |
| `delivery/` | 出站投递与调度 |
| `floatball/` | Windows 悬浮球 |
| `update/` | 版本检查、下载与就地更新 |
| `remote/` | 公网通道与托管动作 |
| `platform/` | 配置、日志、重试、版本号等底座 |
| `domain/`、`application/`、`ports/`、`infrastructure/`、`adapters/`、`bootstrap/` | 实体、用例、协议、存储、适配器与 CLI 装配 |

两套目录组织目前并存：同一件事在两边都有入口时，以实际 import 链为准。消息链大致为 `receivers/` → `ingest/` → `application/` → `infrastructure/sqlite/`，HTTP 入口为 `web/webapp.py` 与 `web/routes.py`。

常见改动：

- 加接口：在 `web/routes.py` 注册路由，业务逻辑放 `application/`。
- 支持新平台：在 `receivers/` 增加接收端，产出相同的 `MessageEvent`。
- 改库表：检查 `infrastructure/sqlite/store.py` 与 `deliveries.py`，并同步插件侧迁移逻辑。
- 改页面：编辑 `web/web_static/page.html` 与 `web/web_static/js/`。
