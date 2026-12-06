# 出处与许可说明

本仓库由两部分组成，许可不同，请分别对待。

## 1. 本仓库自己编写的部分

以下目录和文件由本仓库作者编写：

- `bin/`（sidecar、采集器、迁移、排序、AI 设置与密钥库）
- `ui/`（藤蔓入口、待办弹层、管理页、图标）
- `plugin.json`、`build.py`、`requirements.txt`、`README.md`
- `AGENTS.md`、`GLOSSARY.md`、`docs/`

这些代码采用 [PolyForm Noncommercial License 1.0.0](LICENSE)（与下述运行时保持一致），
仅供非商业用途使用、修改和分发。

## 2. 来自 notice-hub 的运行时代码

`runtime/noticehub/` 与 `runtime/qq_digest.py` 是 [ExpertKT/notice-hub](https://github.com/ExpertKT/notice-hub)
的拷贝，版权归原作者所有，按 [PolyForm Noncommercial License 1.0.0](LICENSE) 授权。
本仓库根目录的 `LICENSE` 即上游许可证全文，未作改动。

- **上游版本**：`main` 分支提交 [`6c061ae`](https://github.com/ExpertKT/notice-hub/commit/6c061aeb90053a563b8fddbb5a97f606f6435e60)（2026-11-16）
- **拷贝范围**：上游 `noticehub/` 包与 `qq_digest.py`，未包含其网页前端入口、托盘启动器、测试与打包脚本
- **本地修改**（均未回传上游）。相对上述提交：

  修改的 16 个文件：

  - `noticehub/README.md`
  - `noticehub/application/ingest.py`、`schedule.py`
  - `noticehub/delivery/service.py`
  - `noticehub/infrastructure/sqlite/store.py`
  - `noticehub/ingest/summarizer.py`
  - `noticehub/qq/bot.py`、`napcat_admin.py`
  - `noticehub/receivers/dingtalk_receiver.py`、`receiver.py`、`wechat_receiver.py`
  - `noticehub/web/inbox.py`、`webapp.py`、`web_static/README.md`、`web_static/page.html`
  - `qq_digest.py`

  新增的文件（本仓库编写）：

  - `noticehub/application/source_blocks.py`、`source_media.py`、`source_media_fetch.py`、`task_source_view.py`、`task_sources.py`
  - `noticehub/platform/llm_presets.py`、`task_display_summary.py`
  - `noticehub/receivers/media_intake.py`

  其余文件与上游提交逐字节相同。

 PolyForm Noncommercial 要求：再分发时须附带许可证全文或其链接，并说明做过修改。
如果您再分发本仓库或其构建产物，请保留本文件与 `LICENSE`。

## 3. 第三方依赖

`runtime/_vendor/` 下的第三方包（`qq-botpy`、`aiohttp`、`APScheduler` 等）**不在本仓库中**，
由 `build.py` 在打包时从 `requirements.txt` 安装。它们各自适用自己的许可证，
打包产物中会保留各包自带的 `*.dist-info` 许可文件。
