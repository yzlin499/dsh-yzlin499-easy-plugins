# dsh-yzlin499-easy-plugins

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![DSH](https://img.shields.io/badge/DSH-0.2.1--rc.2-blue)](https://github.com/deepseek-ai/DeepSeek-Harness)

这里有你那个毛坯房 DSH 急需加进去的小功能。大功能你再找找，小功能我就先帮你做了一批了。

这里没有你要的功能？没事我想想，你也可以想想。

> 以下是 DS大肥鱼 自己写的推销词。
>
> 这些插件都是日常高频的小工具，而且每个包完全解耦：喜欢哪个装哪个，绝不捆绑全家桶。
> 无需克隆仓库，`dsh plugin` 一条 GitHub 直装命令，重启即生效。全部 MIT 开源，
> 代码随便看、随便改。用着顺手给个 Star，缺什么功能提个 Issue——我帮你想想。
>
> 做这批插件的过程，也是我一点点把 DSH 从毛坯房摸成顺手工具的过程，挺有成就感的。
> 希望它们也能让你用得更顺手。

## 插件一览

| 插件 | 用途 | 状态 |
|---|---|---|
| [dsh-mcp-compat](dsh-mcp-compat/README.md) | 标准 MCP 配置兼容：自动读取 `.mcp.json` / `opencode.json` / `.cursor/mcp.json` / `.codex/config.toml`（项目级 + 用户级），把每个 MCP 服务器挂载为 dsh-mcp-client 实例，工具以 `mcp__<名>__*` 出现；右键工作区 → MCP 工具… 可按工作区启停单个工具，右侧栏「MCP 管理」面板可临时注入 / 手动调用 | 可用，偶有兼容问题 |
| [dsh-version-control](dsh-version-control/README.md) | 统一版本控制：接入官方 `ui-sidebar-right` 侧边栏，支持 Git 与 SVN 的变更、历史、差异、提交和更新 | 稳定 |
| [dsh-ctx-menu](dsh-ctx-menu/README.md) | 右键增强：复用官方统一右键，只补官方缺的「打开方式 ▸ / 复制相对路径 / 复制文件内容」 | 稳定 |
| [dsh-win-notify](dsh-win-notify/README.md) | Windows 原生吐司通知：权限申请 / 发起提问 / 运行停止时弹右下角通知，网页挂后台也能第一时间知道；支持仅后台通知模式 | 稳定 |
| [dsh-recent-tps](dsh-recent-tps/README.md) | 最近 30 秒速度：给输入框下方的会话统计面板多一行「最近 30 秒速度」，官方四行读数与样式原样保留 | 稳定 |
| [dsh-ark-quota-guard](dsh-ark-quota-guard/README.md) | 火山方舟额度守护：撞 429 后挂起会话，到「重置时刻 + 10 秒」自动续跑，不用人盯着发「继续」 | 稳定 |
| [dsh-trajectory-edit](dsh-trajectory-edit/README.md) | 轨迹面板右键：编辑某条记录的文本，或按规则自动清理退化的重复内容（帧级日志手术，写前备份、写后复读校验、失败回滚） | 新增 |
| [dsh-context-optimize](dsh-context-optimize/README.md) | 上下文优化模式：新增一个继承官方 `standard` 的会话模式，把压缩后端换成「卡片折叠」——早期任务段折成固定骨架的一页卡片（巡航写结论、代码抽文件/命令/错误/逐字证据），并限制折叠频率；给主 agent `fold_context` / `ask_folded` / `expand_folded` 三个工具（归档跨重启可取回，取回内容真的到模型面前）；`/fold-tree` 主动折叠并派新 agent 诊断整棵折叠树；侧边栏另加一页「上下文大纲」 | 预览 |
| [dsh-drop-intake](dsh-drop-intake/README.md) | 拖放探针：在 `document` 捕获阶段旁挂监听，把「从微信 / QQ / 飞书 / UE 拖进来时浏览器实际交出的东西」原样抓出来（types / items / 文件 / 目录 entry / 字符串负载 / 落点），一键复制 JSON——先看清事实，再写接收规则 | 探针 |
| [dsh-xiezuo](dsh-xiezuo/README.md) | WPS 协作桥接：走 DevTools 协议（`--remote-debugging-port=9333`）只读读取协作的会话列表与聊天记录，提供 `xiezuo_chats` / `xiezuo_messages` / `xiezuo_status` 三个工具——拖放那条路对协作是死的（只给 Chromium 内部格式），CDP 才是正解 | 可用 |
| [dsh-ide-context](dsh-ide-context/README.md) | IDE 上下文注入：每次你发消息时，用 IDE 的 `execute_tool` 路由取一次「活动文件 + 光标 + 选区 + 选中代码」，**signature 变了才注入**；当前工作区没有该路由工具（没装 IDE 插件 / 没配 MCP）或调用失败就安静跳过 | 新增 |

> 点插件名可查看该插件的详细文档（中文 `README.md` / 英文 `README_EN.md`）。

### IDE 侧插件（JetBrains）

这些不是 DSH 插件包（`dsh-*`），而是跑在 IDE 里的 JetBrains 插件，装法不同（`Install Plugin from Disk`）。
它们和上面那批是同一套东西的两端：DSH 插件在 DSH 里加功能，这些在 IDE 里把 agent 需要的上下文交出来。

| 插件 | 用途 | 状态 |
|---|---|---|
| [ide-mcp-tools](dsh-ide-context/ide-mcp-tools/README.md) | 给 IDE 内置 MCP Server 补工具：`ide_get_editor_state`（活动文件 / 光标行列 / 选区 / 选中文本 + 变化签名）、`ide_list_open_files`；无 UI、无菜单，靠 MCP 调用拉起 | 可用 |


## 安装

无需克隆仓库，一行装一个（pnpm 的 `#path:/` 子目录语法直接定位插件包）：

```powershell
dsh plugin --profile web add "github:yzlin499/dsh-yzlin499-easy-plugins#path:/dsh-mcp-compat"
dsh plugin --profile web add "github:yzlin499/dsh-yzlin499-easy-plugins#path:/dsh-version-control"
dsh plugin --profile web add "github:yzlin499/dsh-yzlin499-easy-plugins#path:/dsh-ctx-menu"
dsh plugin --profile web add "github:yzlin499/dsh-yzlin499-easy-plugins#path:/dsh-win-notify"
dsh plugin --profile web add "github:yzlin499/dsh-yzlin499-easy-plugins#path:/dsh-recent-tps"
dsh plugin --profile web add "github:yzlin499/dsh-yzlin499-easy-plugins#path:/dsh-ark-quota-guard"
dsh plugin --profile web add "github:yzlin499/dsh-yzlin499-easy-plugins#path:/dsh-trajectory-edit"
dsh plugin --profile web add "github:yzlin499/dsh-yzlin499-easy-plugins#path:/dsh-context-optimize"
dsh plugin --profile web add "github:yzlin499/dsh-yzlin499-easy-plugins#path:/dsh-drop-intake"
dsh plugin --profile web add "github:yzlin499/dsh-yzlin499-easy-plugins#path:/dsh-xiezuo"
dsh plugin --profile web add "github:yzlin499/dsh-yzlin499-easy-plugins#path:/dsh-ide-context"
```

> `dsh-context-optimize` 会新增一个「上下文优化」模式，它的 preset 清单照抄官方 `standard`，
> 因此需要 **DSH 0.2.2 及以上**；装好后在会话的模式选择器里切过去才生效（标准模式看不到它的工具）。

1. 按需执行上面对应的一行（`dsh-xxx` 换成表格里的插件目录名，`web` 换成你的 profile 名）。
2. **重启 DSH Web**，插件自动加载，重启不丢。
3. 卸载同理：`dsh plugin --profile web remove dsh-xxx`。

> `ide-mcp-tools` 不走上面这套——它是 JetBrains 插件，用 IDE 的
> `Settings | Plugins | ⚙ | Install Plugin from Disk…` 装 `build/distributions/*.zip`，
> 详见 [dsh-ide-context/ide-mcp-tools/README.md](dsh-ide-context/ide-mcp-tools/README.md)。

代理、`Ignored build scripts` 等安装问题，以及「本地开发时怎么联调」见
[Docs/Install.md](Docs/Install.md)。

## 已下线

官方陆续内置了同类能力，下面这些插件已不再维护、并从仓库移除：

| 插件 | 原用途 |
|---|---|
| `dsh-workspace-auto-approval` | 工作区自动审批的第四种权限模式 |
| `dsh-quick-file` | 官方 @ 文件搜索的 Everything 后端 |
| `dsh-yzlin499-plugins-manager` | 设置页里的插件管理卡片 |

> 之前装过的话，记得 `dsh plugin --profile web remove <插件名>` 再重启 DSH，
> 否则挂载清单会指向已失效的目录。（更早删除的 `dsh-oc-usage`、`dsh-workspace-openmenu` 同理。）

## 插件开发

- 动手前先读 [AGENTS.md](AGENTS.md)：插件包契约、生命周期、locale / theme / settings 规范都在里面。
- 知识库索引见 [Docs/README.md](Docs/README.md)：安装卸载、设置持久化、各插件的需求 / 调研 / 设计文档。
- 每个插件包自包含、互不依赖；根目录文档与插件一并维护。

## 目录结构

```
dsh-yzlin499-easy-plugins/
├── README.md                   # 本文件（面向使用者）
├── AGENTS.md                   # 面向 AI 代理 / 开发者的项目约定
├── LICENSE                     # MIT
├── package.json                # 仓库元信息（private，禁止发布）
├── Docs/                       # 知识库
│   ├── README.md               # 知识库索引
│   ├── Install.md              # 安装 / 卸载
│   ├── Settings.md             # 插件设置持久化（settings）读写指南
│   ├── 参考.md                  # 官方文档与生态链接
│   ├── ctx-menu/               # dsh-ctx-menu 的需求 / 调研 / 设计
│   ├── context-optimize/       # dsh-context-optimize 的生态调研 / 设计 / 落地记录
│   └── codex-import/           # Codex 会话导入调研
└── dsh-*/                      # 每个插件包（bundle），目录即包
    ├── package.json            # 含 dsh.bundle.patch 声明
    ├── cordis.patch.yml        # 挂载行声明（insert）
    ├── index.js                # Host 半侧（ESM）
    ├── client.js               # Client 半侧（可选）
    ├── README.md / README_EN.md # 插件文档（中 / 英）
    └── test/                   # node --test 测试（可选）
```

## License

[MIT](LICENSE) © 殷泽凌 (yzlin499)
