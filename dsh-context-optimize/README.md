# dsh-context-optimize —— 上下文优化模式

给 DSH 增加一个新的**会话模式**（agent preset）：`上下文优化`。它继承官方
`ptc`（智能体 / PTC）模式的全部插件，只把**压缩后端**换掉——历史不再被压成一段
官方八段摘要，而是折成**一页卡片**，卡片可以问、可以展开，原文取回得到。
主 agent 在 PTC 根下通过 `run_code` 程序里的 `tools.fold_context` /
`tools.ask_folded` / `tools.expand_folded` 使用折叠工具，返回值用 `inspect(...)` 查看。

> 状态：**v0.7.0**。0.7.0 跟进 DSH `0.4.1-alpha.1`：官方默认会话模式改为 `ptc`
> （智能体模式，`run_code` 程序化调用工具），标准模式改名为传统模式且不再是默认。
> 本模式改为**直接继承官方 `ptc.patch.yml`**（不再继承 `standard`）：新增
> `tool-registry-ptc` 与 `tool-cua`（`exposedTool: cua`），折叠工具改为在
> `run_code` 里调用 `tools.*` 并用 `inspect(...)` 输出；压缩准入同时统计 PTC
> 嵌套工具调用事件 `tool/ptc-dispatch-start`。
>
> 0.6.4 跟进 DSH `0.4.0-alpha.2` 的压缩压力公式变化：官方改为
> `threshold = floor(min(W × thresholdRatio, W − headroomTokens))`（**不再扣请求输出上限**），
> 官方默认改为 `0.9 / 32768`，并新增「未配置 `summarizationProvider` 时，触发阈值之上必须留够
> `minSummaryTokens` 摘要输出」的校验。本包显式传 `0.25 / 65536`，阈值仍为 `min(W×25%, W−64K)`
> （1,048,576 窗口 → 262,144 tok），并已在 1M/256K、1M/384K、128K/64K、80K/16K 上通过真实官方
> 引擎的阈值与摘要空间探测；`check:compaction` 哨兵也已升级覆盖这两项。
>
> 0.6.3 修复 DSH `0.4.0-alpha.1` 的压缩后端兼容：官方移除了 `compactionRetries`（未知键会让
> 引擎实例化抛错），并新增 `retainTail`（默认 `false` 会让 `retainRatio` 失效）。本包不再传旧键、
> 固定 `retainTail: true` 保住原始尾部语义。
>
> 0.6.2 把自动折叠水位从当时官方默认的 80% 降到 **25%**，保留近期约 16% 原文；
> 对 1M 窗口（输出预留 256K~384K）约 262K tok 就折。侧边栏「上下文大纲」会显示自动折叠水位、
> 触发来源和步数闸门。
>
> 0.6.0 的主线是「让取回是真的」：模型的可见内容、
> 会话归属、跨重启的归档、改口后的约束都修过一遍；卡片加了「结论」与「逐字证据」；
> 新增 `/fold-tree` 命令，主动折一次并派一个新 agent 诊断整棵折叠树。
> 详见 [实现-v0.6-取回与诊断](../Docs/context-optimize/实现-v0.6-取回与诊断.md)。

## 兼容性（DSH 升级后先看这里）

本插件声明的是一个 **agent preset**，里面逐行列出官方 `ptc`（智能体）模式的插件。
DSH 把某个包改名 / 删除后，这一行就成了死引用，而失败方式**极其安静**：

- 「上下文优化」从模式选择器里彻底消失；
- 宿主侧插件列表仍报 `context-optimize-host` / `preset-context-optimize` 两行 `active`；
- `dsh --dump-config` 也照样把旧包名原样打出来。

**0.6.0 及之前就踩过一次**：DSH `0.2.3-alpha.2` 把 `@deepseek-ai/dsh-tool-office`
改名为 `@deepseek-ai/dsh-tool-document`，preset 里还是旧名字，整个模式消失。

`0.6.1` 的修法（对照 DSH `0.3.0-rc.1` 的 `standard.patch.yml`）：

| 行 | 改了什么 |
|---|---|
| `tool-document` | 由旧名 `tool-office` / `@deepseek-ai/dsh-tool-office` 改为 `@deepseek-ai/dsh-tool-document`（`office_*` 工具随之变 `document_*`） |
| `tool-cordis` | **新增**：官方 standard 自带 `cordis_inspect`（运行时自省服务 / 事件 / 插槽契约），本模式之前漏了 |
| `tool-fs` | **去掉** `applyPatch: false`：官方 `0.2.3-alpha.2` 起 `applyPatch` 默认取 `edit` 的值，写死 `false` 会让本模式少一个 `apply_patch` 工具 |

**0.7.0 对齐 DSH `0.4.1-alpha.1` 的 `ptc.patch.yml`**：

| 项 | 变化 |
|---|---|
| 基座 | 从官方 `standard` 改为 `ptc`（智能体模式）：`tool-registry-ptc` 新增，模型直接工具只剩 `run_code`；不再挂 native 工具根 |
| `tool-cua` | 新增，`config.exposedTool: cua`（PTC 程序里是 `tools.cua`；传统模式才是直接工具 `cua_run_code`） |
| 折叠工具 | `fold_context` / `ask_folded` / `expand_folded` 作为 PTC program bindings，通过 `await tools.<name>({...})` 调用并用 `inspect(...)` 输出；`output.render` 内容由 `inspect` 展示 |
| 准入闸门 | `minToolStepsBetweenFolds` 同时统计 `tool/call`（含外层 `run_code`）与 `tool/ptc-dispatch-start`（程序内 `tools.*` 调用） |
| `tool-plugin-manager` / `tool-plugin-market` | 官方 `ptc` 按 `profileContext` 条件启用；静态 preset 固定 `disabled: false`（Web/Desktop 均有 `profileContext`） |

升级 DSH 后请跑一遍哨兵（会自己用 Electron 重新拉起，因为 `app.asar` 只有 Electron 的 fs 读得到）：

```powershell
cd dsh-context-optimize
npm run check:preset     # 逐条解析 preset 插件名 + 与官方 ptc.patch.yml 对照行 id / tool-cua 配置
npm run check:compaction # 用真实官方 BasicCompactionEngine 实例化，核对配置键、retainTail、压力阈值与摘要输出空间规则
```

DSH `0.4.0-alpha.2` 起官方压力公式为 `floor(min(W × thresholdRatio, W − headroomTokens))`
（不再扣输出上限 `O`），官方默认 `thresholdRatio 0.9` / `headroomTokens 32768`；未配置
`summarizationProvider` 时，触发阈值之上必须给摘要留够 `minSummaryTokens` 输出。本包显式
`0.25 / 65536`：官方解析出 `maxTokens = 65536`、`minSummaryTokens = 16384`，典型窗口均通过。

> 已知差异：本 preset 的 `skill-filesystem` **没有**配 `customSkillDirs`，
> 所以 DSH 自带的那批技能（`dsh-doc`、`dsh-upgrade-plugin` 等）在这个模式里不可见。
> 原因是官方那一行用 `!!js` + `baseUrl` 求值，跨 bundle 求值会失败、反而让模式消失；
> 这里宁可少一批技能也不让模式挂掉。要补齐请改 `cordis.patch.yml` 并实测组合。

## 为什么要它

官方压缩（`@deepseek-ai/dsh-compaction-basic`）做的是：token 压力上来 → 把最旧的
一段平衡区间交给模型 → 产出一份八段式 Markdown 摘要 → 用一条 `user/message`
就地替换那段历史。它很稳，但有两个问题：

1. **摘要不可导航**：折完之后是一整块散文，模型只能读，不能"翻页"。
2. **触发只看水位**：压得太早，刚聊完的任务被折；压得太晚，窗口已经吃紧。

本模式的做法：

- **卡片替代摘要**：固定骨架（做了什么 / 结论 / 原始请求 / 证据 / 涉及文件 / 命令 /
  错误 / 未闭合 / 死路 / 取回），模型扫一眼就知道"这段干过什么、卡在哪"。
- **巡航写卡**：折叠时用一次**低思考档**的模型调用产出「做了什么 + 结论 + 未闭合」，
  文件 / 命令 / 错误 / 证据行全部由**代码确定性抽取**，不交给模型编。
- **折叠准入**：首次折叠放行；之后必须"又连续做了若干个工具步"才允许再折
  （默认 3），避免走一步折一下。

## 安装

**Desktop 客户端（本机是这种）**：打开「插件」页 → 用插件管理器安装，目标填本目录的绝对路径
（本地联调）或 GitHub 子目录规格：

```
github:yzlin499/dsh-yzlin499-easy-plugins#path:/dsh-context-optimize
```

**dsh web**（`--profile web` 只对 web 配置有效，Desktop 由应用自身管理，CLI 的 `--dump-config`
会被拒绝）：

```powershell
dsh plugin --profile web add "github:yzlin499/dsh-yzlin499-easy-plugins#path:/dsh-context-optimize"
```

安装后**重启 DSH**，在会话的模式选择器里会出现「上下文优化」。
（只改 `cordis.patch.yml` 的挂载行可以热应用；**改 JS 代码必须重启**，ESM 模块缓存是进程级的。）

## 使用

1. 新建会话 → 切到「上下文优化」模式（继承官方 PTC 智能体模式，工具在 `run_code` 程序里调用）。
2. 正常干活。token 压力上来时，历史里的早期任务段会被折成一页卡片。
3. `/compact` 仍然可用（官方命令，走同一个后端）。
4. `/fold-tree [关注点]` 主动折一次，并派一个新 agent 诊断整棵折叠树（见下）。

## `/fold-tree`：主动折叠 + 折叠树诊断

```
/fold-tree
/fold-tree 有没有重复折叠
```

顺序固定：**先主动折一次，再摊开整棵树，最后派一个新 agent 诊断**。

- **折叠**：调官方 `compactNow`（安全选区 + 完整事务）。即使上下文还在水位以下也真的会折；
  没有可折的安全区间时如实告诉你，不影响后面的诊断。
- **摊开**：整个会话的折叠段（`sp_` id / seq 区间 / 被遮蔽 token / 归档地址 / 卡片正文）
  + 当前上下文规模 + 约束账本。超过 60K 字符按新到旧截断，并写明省略了几段。
- **诊断**：起一个**没有历史包袱**的新 agent（spawn provider，结果回到当前会话）。
  它只看得到卡片，正好模拟"未来的模型"。提示词要求它逐项检查：
  卡片结论与证据是否一致、哪些事实只在归档里、死路是否误标、后出现的卡片是否在重复更早的卡片、
  约束有没有冲突。**只诊断**：不改代码、不折叠、不写文件。

为什么用新命令而不是改 `/compact`：`/compact` 是官方语义（折一次、报数量），
不该被塞进"派子 agent"这种重动作。

## 约束账本（v0.5 起，v0.6 修）

用户说过的「必须 / 不要 / 只许」这类句子会被**逐字**记进账本，挂在**系统提示词**里
（surface 第 0 号节点，官方压缩永远遮蔽不到它，所以它**永不折叠**）。

- 抽取是确定性的：正则触发词 + 切句；`<system-reminder>` / `<referenced-sessions>` /
  `<compacted-summary>` 这些注入块**不算**用户原话；
- **不自动作废任何一条**：同一句话被重说时，把它的轮次与时间戳更新为最新（所以
  「必须用 pwsh → 必须用 bash → 必须用 pwsh」最后生效的是 pwsh）；主题相近的条目在渲染时
  互相标注「冲突时以较新的一条为准」，由模型判断，代码不做仲裁（相似 ≠ 否定）；
- 渲染**最新在前**，超预算先省略更早的（至少保留 4 条），并写出省略了几条、分别在第几轮；
- 账本按会话落盘在 `~/.dsh/storages/context-optimize/ledger/<session>.json`，重启后可恢复；
- 侧栏接口的 `ledger` 字段能看到注册状态与各会话条数。

依据：[Lost in Context Compaction](https://arxiv.org/abs/2608.11242)（用户连带约束在压缩时最易消失）、
[U-Fold](https://aclanthology.org/2026.findings-acl.897/)（折叠丢的是细粒度约束，原话必须逐字保留）。

## 模式提示词（想微调就改这个 md）

模式给模型的说明**不在代码里**，而在 [`prompts/fold-mode.md`](prompts/fold-mode.md)：

- 插件启动时读这个文件，注册成**系统提示词的一段**（order 紧跟 persona 之后，名字
  `context-optimize:fold-mode`）；
- 想改措辞 / 加规则 / 换语言，直接编辑这个 md，然后重载或重装插件；
- 文件为空 → 不注册（本模式的折叠提示词退化成只有 PTC 默认提示词）；
- 是否注册成功看侧栏接口的 `prompt` 字段：`{"loaded":true,"order":…,"chars":…}`。

## 主 agent 的三个折叠工具（PTC 里通过 `run_code` 调用）

在 PTC 模式下模型只能直接调用 `run_code`；这三个工具是程序里的绑定，用
`await tools.<name>({...})` 调用，并用 `inspect(...)` 把返回值输出到模型可见的输出里（没有参数也要传 `{}`）：

```ts
const r = await tools.ask_folded({ spanId: 'sp_xxxxxxxx', question: '当时报了什么错？' }); inspect(r)
const p = await tools.expand_folded({ spanId: 'sp_xxxxxxxx', offset: 0, limit: 6000 }); inspect(p)
inspect(await tools.fold_context({}))
```

| 工具 | 作用 | 什么时候用 |
|---|---|---|
| `tools.fold_context` | 请求把最早一段历史折成卡片（**下一步**生效） | 连续做了很多工具调用、上下文明显变长时 |
| `tools.ask_folded` | 向某段折叠提问，返回结论 / 置信度 / 还需要什么 | **首选**：便宜，且不把原文灌回上下文 |
| `tools.expand_folded` | 取回该段的归档原文（可 `offset`/`limit` 分段） | ask 问不出来时的兜底 |

三件事在这一版被当作硬约束：

1. **原文必须真的到模型面前。** 宿主契约里 `output.render()` 的返回值就是模型能看到的
   全部内容（"Pure projection … to Native/model content"）；PTC 下 `inspect(...)` 展示的
   正是这份 render 内容，同时绑定也返回结构化字段（`text` / `answer` / `message`）。
   0.5.0 只吐了「以下是…（0–24 / 24 字）」，取回等于没做。
2. **会话归属只认 `exec.agent`。** 拿不到就明确失败，绝不回退到"最近活跃会话"
   （那会读错归档、把折叠排进别的会话）。
3. **跨重启可读回。** 归档 = 内存 + `~/.dsh/storages/context-optimize/spans/<session>/`
   （`index.json` + `<spanId>.txt`，单段上限 40 万字）；内存里没有就回落磁盘，
   两边都没有才说「没有这段折叠」。

另外：

- `ask_folded` 只喂「卡片 + 按问题关键词摘出的归档片段」给一次低思考档调用，
  **不会**把整段原文灌回主上下文；关键词一个都不命中时会明说「归档里没有出现这些问题关键词」，
  而不是拿开头 1500 字假装有料；模型空回答一律 `ok=false` + `confidence: low`。
- `expand_folded` 是把原文**返回到工具结果**里，不是就地还原历史。就地还原
  （对卡片节点再 `replace` 一次）要单独验证 Session 的追加/替换 API，排在后续版本。
- `fold_context` 只排队：工具执行中没有合法窗口改 surface，真正折叠发生在下一步的
  `agent/pre-step`；这时会走官方 `context-overflow` 分支（内部就是
  `selectCompactableRange(…, 0)` + `compactRegion`），所以**水位以下也真折**。
  30 秒内重复调用会被拒绝（防抖）。

## 界面：侧边栏「上下文大纲」

装好后**侧边栏多一页「上下文大纲」**（通过 `dsh-better-sidebar` 的 `ctx.betterSidebar.registerTab`
注册，和你现在侧栏里的其它页同一套 API）：

- 顶部一行汇总：`已折叠 N 段 · X tok · Y 节点`，下面标明自动折叠水位
  （默认约 25%）与保留比例（约 16%）；
- 下面是一条竖轴，每次折叠一个节点：`48.2K tok · 546 节点 · 20:31`，并标注触发来源
  （压力触发 / 溢出恢复）；
- 底部是闸门倒计时：`距下次可折还需 N 个工具步`，或者 `现在可折（已过 N 个工具步）`。

数据来自本插件 Host 半侧的 `GET /context-optimize/outline?session=<id>` —— 也就是
压缩后端自己记下的折叠历史（`CompactionResult.shadowedTokenCount` / `shadowedSeqs`），
**不是**客户端估算。拿不到的数字显示 `—`。

- 这一页会**先判断会话当前模式**：只有「上下文优化」模式才显示大纲；其它模式只显示
  「当前模式：<id>」+ 一句说明（Host 从会话头文件的 `agentPreset` 判定，读不到就按非优化模式处理）。
- 没装 `dsh-better-sidebar` 时这一页不挂载（已去掉输入框 dock 的回退）。
- 客户端半侧不走 HMR（除非同时跑 `pnpm run dev:web`），装完 / 改完**刷新一次页面**。

## 工作原理

```
agent/pre-step ──> 压力检查（本包默认 W×0.25，保留近期 16%）　或　下一步兑现 fold_context 的排队
                     │
                     ├─ 折叠准入闸门：距上次折叠 ≥3 个工具步？（首折 / 主动请求放行）
                     │
                     ├─ 选区（官方：最旧的一段「平衡」区间，节点 0 系统提示词永不遮蔽）
                     │
                     ├─ 拆掉官方拼在输入前的系统提示词，只归档真正的对话区
                     │
                     ├─ 巡航调用（低思考档）→ 一句话结论 + 结论条目 + 未闭合
                     │
                     ├─ 代码抽取（文件 / 命令 / 错误 / 逐字证据 / 死路）+ 模板渲染成卡片
                     │
                     ├─ 归档落盘（index.json + 正文），先写盘再渲染「取回」段
                     │
                     └─ compaction/summary → replace user/message → compaction/end
                              ↑ 只有 end 没有 error，才把这一段转正、才上防抖锁
```

- **继承而不是重写**：事务、`compaction/start|summary|end` 锁语义、tool-pair 平衡
  校验、checkpoint source 全部复用官方 `BasicCompactionEngine`，只覆盖
  `compactIfNeeded`（准入 + 主动折叠）与 `summarize`（卡片）。
- **两段式登记**：`summarize()` 只把这一段挂起；宿主的 `compaction/end` 没有 error
  才转正。宿主拒稿（选区变了 / 卡片不比原文小 / 提交失败）时，账本与磁盘都不显示"已折叠"。
- **卡片预算硬约束**：超过 400 估算 token 就按固定顺序丢细节（文件 → 命令 → 结论截断 →
  证据减半），丢掉的细节留在「取回」段；卡头的 token 是真实估算（CJK 按 1.5 字符/token），
  不再写死 `~0.4K`。
- **复用官方事件词汇**：仍然写 `compaction/*`，所以官方 `/compact`、上下文面板、
  工具结果修剪器（`toolResultPruner`）照常工作。
- **失败降级**：巡航调用失败/被取消/截断时，退化为「没有一句话结论」的确定性卡片，
  绝不因为写卡失败而卡住整轮。

## 配置

在 `cordis.patch.yml` 的 `context-optimize-compaction` 行上：

| 字段 | 默认 | 含义 |
|---|---|---|
| `thresholdRatio` | `0.25` | 自动折叠水位（占上下文窗口比例）；官方 `0.4.0-alpha.2` 默认 `0.9`，本包默认 25% |
| `retainRatio` | `0.16` | 近期逐字保留比例（相对 `W - 输出预留`）；沿用官方默认。0.4 起官方 `retainTail` 默认 `false` 会让它失效，本插件固定传 `retainTail: true` 保持原始尾部语义 |
| `headroomTokens` | `65536` | 压力余量（窗口顶部保持空闲的 token 数）；官方 `0.4.0-alpha.2` 默认 `32768`，本包沿用旧默认 `65536`（也决定官方摘要 `maxTokens`，改动后请跑 `check:compaction`） |
| `minToolStepsBetweenFolds` | `3` | 距上次折叠至少多少个工具步才允许再折；`0` 关闭闸门 |
| `cruiseProvider` / `cruiseModel` | `''` | 写卡用的路由；留空跟随当前请求路由 |
| `maxTokens` | `2000` | 卡片输出上限（卡片本身应远小于它） |
| `cardBudgetTokens` | `400` | 卡片渲染预算；超了按固定顺序丢细节 |
| `locale` | `zh` | 卡片语言：`zh` / `en` |
| `retrievalTools` | `true` | 是否渲染「取回」段（有 `tools.ask_folded` / `tools.expand_folded` 工具才有意义） |
| `persist` | `true` | 是否写磁盘归档；`false` 只留进程内存（测试用） |
| `spansRoot` | `''` | 归档根目录；留空按 `DSH_HOME` 推导 |

自动折叠走官方 `BasicCompactionEngine` 的 pressure 路径；本包把
`thresholdRatio` / `retainRatio` / `headroomTokens` 与 `retainTail: true` 传给官方引擎。
DSH `0.4.0-alpha.1` 起压力阈值公式为 `floor(min(W × thresholdRatio, W − headroomTokens))`，
**不再扣除请求输出上限**。本包显式 `0.25 / 65536`，所以 1,048,576 窗口（无论输出预留 256K 还是
384K）都在 262,144 tok 触发，131,072 窗口在 32,768 tok 触发；更小窗口（W < 87,381）由
`W − 65536` 决定。

DSH `0.4.0-alpha.1` 起官方移除了 `compactionRetries`（未知键会让压缩后端实例化失败），
并新增 `retainTail`（默认 `false` 时 `retainRatio` 不生效、近期对话改为引用文本）。
本包不再暴露 `compactionRetries`，并固定 `retainTail: true`。

DSH `0.4.0-alpha.2` 又给官方引擎加了摘要输出空间校验：没有配置 `summarizationProvider` 时，
触发阈值之上留给摘要的输出必须 ≥ `minSummaryTokens`。官方 `maxTokens` 默认跟随本包传入的
`headroomTokens`（65536），`minSummaryTokens` 默认 `min(16384, maxTokens)` = 16384，因此默认配置在
典型窗口上都通过（哨兵会逐一探测 1M/256K、1M/384K、128K/64K、80K/16K）。若把 `headroomTokens`
调得很小，需要同步调低 `thresholdRatio`，或显式配置 `maxTokens` / `minSummaryTokens`（官方规则：
由低于约 21846 的 headroom 决定阈值时，`maxTokens` 或 `minSummaryTokens` 不得超过它的四分之三）。
升级后请运行 `npm run check:compaction`：它会用真实官方 `BasicCompactionEngine` 实例化并探测
压力阈值与摘要输出空间规则。

## 已知限制

- `expand_folded` 是「读回到工具结果」，不是就地还原历史（见上）。
- 选区仍是官方的「最旧平衡区间」，不是按任务段（episode）边界。按 episode 选段
  需要精确遍历 surface 事件，排在后续版本。
- 归档只在**折叠时**发生，而官方 `tool-result-pruner` 先一步把长输出裁成了
  4K 头 + 1K 尾。所以「隐藏旧输出后还能取回原样」这件事，必须把留证提前到
  工具结果落地那一刻——这是下一版（L1 观察瘦身）的前置条件。
- 内存只留最近 32 段（磁盘索引与正文不受限）；归档丢了不影响会话本身。

## 路线图

- **v0.7（P2）**：L1 观察瘦身（工具结果落地即留证，再隐藏旧的、长的、已用完的输出）+
  阶段卡与折叠前交接检查（全上下文计划 vs 只给卡片计划，对比缺失实体）。
- **评测**：三臂配对 — A 官方标准压缩 / B +可恢复的旧输出隐藏 / C +阶段卡与交接检查；
  同一模型、同一仓库快照、同一会话前缀，逐任务看谁做成、谁做错。

## 设计文档

- [实现-v0.6-取回与诊断.md](../Docs/context-optimize/实现-v0.6-取回与诊断.md)
- [实现-v0.6.2-高频自动折叠.md](../Docs/context-optimize/实现-v0.6.2-高频自动折叠.md)
- [审核-v0.5.0-折叠架构与更新建议.md](../Docs/context-optimize/审核-v0.5.0-折叠架构与更新建议.md)
- [设计-v0.5-四层与交接检查.md](../Docs/context-optimize/设计-v0.5-四层与交接检查.md)
- [设计-分层折叠与巡航.md](../Docs/context-optimize/设计-分层折叠与巡航.md)
- [调研-官方上下文机制.md](../Docs/context-optimize/调研-官方上下文机制.md)

## License

[MITNC-1.0](../LICENSE)
