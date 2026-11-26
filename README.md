# 待办插件 · 桌面伙伴

桌面伙伴（desktop-companion，Tauri 2 桌宠）的待办插件。把 QQ / 钉钉 / 微信 / 学习通的消息在本机整理成待办，显示在桌宠上方的一列卡片里。

> 桌面伙伴宿主本身尚未公开，本仓库目前只是插件源码，可以独立打包；安装需要本机已运行兼容的宿主。
>
> 当前版本 **0.9.58**，清单 `schemaVersion 1`，宿主要求 `engines.pet >=0.1.0, <0.2.0`。

## 功能

- **待办弹层**：桌宠右键菜单 →「待办」，在鲸鱼上方展开 232×462 的卡片列表，首屏 4 条。支持拖动排序、右键新建/编辑、置顶、完成、忽略、删除。
- **待办管理**：桌宠设置页 →「待办管理」，独立窗口里查看概览、接入状态、数据源和偏好。
- **本机采集**：插件自带 sidecar，随桌宠常驻（`lifecycle: pet`），不打开弹层时也在采集。
- **消息源**：QQ（经 NapCat / OneBot）、钉钉、微信、学习通。

所有数据留在本机，不上传。

## 目录

```
plugin.json              清单：贡献的菜单项、设置行、窗口、sidecar 与端点白名单
bin/                     本机程序（sidecar、采集器、迁移、排序）
ui/                      待办弹层与管理页
runtime/noticehub/       运行时（来自 notice-hub，见 NOTICE.md）
runtime/qq_digest.py     运行时（来自 notice-hub）
runtime/_vendor/         第三方依赖，不入库，由 build.py 安装
build.py                 打包脚本
requirements.txt         打包时安装的第三方依赖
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

包内只放程序代码和 `LICENSE`、`NOTICE.md`，不含任何用户数据。

## 安装

桌宠右键 →「插件商店」→「从本地 zip 安装」，填入 zip 路径。

本地安装的包标记为「未验证」，可以正常使用弹层和管理页；但宿主只允许**官方包**使用 `lifecycle: pet` 常驻采集。要启用常驻采集，需要在宿主侧把包登记为官方包：把 zip 放进宿主的 `src-tauri/resources/`，并在 `src-tauri/src/plugin_store.rs` 更新版本常量与内嵌路径。

## 接入规范

清单里的 `contributes` 决定插件在桌宠界面上出现什么。

### 菜单

```json
"menu": { "label": "待办", "icon": "ui/icon.svg", "order": 10 }
```

| 字段 | 说明 |
|---|---|
| `label` | 菜单文字，默认取插件 `name` |
| `icon` | 包内 png/svg 路径，不超过 64 KiB；缺省用宿主默认图标 |
| `order` | 排序，越小越靠前，默认 100 |

图标是图片，不随悬停变色，颜色需画在文件里。只有贡献了窗口的插件才会出现在菜单里。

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
  { "id": "management", "title": "待办 · 管理", "ui": "ui/management/index.html", "width": 1000, "height": 700 }
]
```

`role: "popup"` 是贴在桌宠上方的无边框透明置顶窗；不写 `role` 是普通窗口。菜单点击默认打开第一个窗口。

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

`sidecar.call` 只能走清单 `sidecar.endpoints` 里声明的端点。

### sidecar

`.py` 文件由宿主用 `python.exe` 启动。参数可用占位符 `${port}`、`${logFile}`、`${dataDir}`、`${pluginId}`。启动后：

1. 从 stdin 第一行读令牌；
2. 在 `127.0.0.1:${port}` 提供 `health.path`，校验请求头 `X-Token`，约 5 秒内需通过健康检查；
3. 监听 stdin，收到 `shutdown` 后优雅退出，宽限 10 秒。

数据写入 `${dataDir}`，卸载插件时保留。

## 许可

[PolyForm Noncommercial License 1.0.0](LICENSE)，仅限非商业用途。

`runtime/` 下的运行时代码来自 [ExpertKT/notice-hub](https://github.com/ExpertKT/notice-hub)，版权归原作者。来源版本与本地修改清单见 [NOTICE.md](NOTICE.md)。再分发本仓库或其构建产物时，请保留 `LICENSE` 与 `NOTICE.md`。
