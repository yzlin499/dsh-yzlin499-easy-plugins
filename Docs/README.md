# Docs —— 项目知识库

本目录与根目录 [README.md](../README.md)（面向使用者）、[AGENTS.md](../AGENTS.md)（面向开发者 / AI 代理）
分工互补：**README 讲怎么用，AGENTS 讲怎么改，Docs 讲怎么装、怎么配、为什么这么设计。**

## 快速入口

| 文件 | 内容 |
|---|---|
| [Install.md](Install.md) | 安装 / 卸载、本地联调（`link:` 方式）、常见安装问题；IDE 侧 JetBrains 插件的构建与安装 |
| [Settings.md](Settings.md) | 插件配置持久化：官方 `ctx.settings` 机制、历史白名单坑、Host + Client 正确姿势、设置卡片 UI 规范 |
| [参考.md](参考.md) | 官方文档与插件生态链接 |
| [../dsh-ide-context/ide-mcp-tools/README.md](../dsh-ide-context/ide-mcp-tools/README.md) | IDE 侧 JetBrains 插件：给 IDE 内置 MCP Server 补编辑器状态工具（非 DSH 插件包） |

## 深度文档（按主题归档）

### ctx-menu —— 右键增强插件

已落地为插件 [`dsh-ctx-menu`](../dsh-ctx-menu/README.md)。三篇文档是同一条链路：
**需求 → 调研 → 设计**。

| 文件 | 内容 |
|---|---|
| [需求-右键优化.md](ctx-menu/需求-右键优化.md) | 使用场景、硬约束（不破坏官方菜单、不抢「选中文本 → 复制」）、待定项 |
| [调研-右键插件.md](ctx-menu/调研-右键插件.md) | 全量扫描官方 `app.asar`：右键相关代码分布、可复用锚点、官方插槽 |
| [设计-右键优化.md](ctx-menu/设计-右键优化.md) | 捕获阶段接管、锚点表、动作表、自绘与官方菜单双入口方案 |

### codex-import —— 把 Codex 会话导入 DSH（尚未实现）

| 文件 | 内容 |
|---|---|
| [调研-导入Codex会话.md](codex-import/调研-导入Codex会话.md) | **决策篇**：本机实测、方案对比、回写能力，结论是「优先复用现成插件」 |
| [调研-导入Codex会话-Codex本地存储格式.md](codex-import/调研-导入Codex会话-Codex本地存储格式.md) | **数据格式篇**：rollout / sqlite / 索引结构、转换映射表、注入正则、陷阱清单 |
| [调研-导入Codex会话-外部生态附录.md](codex-import/调研-导入Codex会话-外部生态附录.md) | **生态篇**：官方 `resume` / `fork` / app-server 通道、ACP 判定、同类迁移工具 |

### remote-access —— 远程访问公司 / 另一台机器的 DSH（调研，未落地插件）

问题：「人在家里，用家里的 DSH 连公司那台 DSH」。结论是**不需要为此写插件**——本体 CLI 已能
被远程浏览器访问，缺的只是网络打通；生态里另有一整类第三方远程访问插件可选。

| 文件 | 内容 |
|---|---|
| [调研-DSH本体远程访问能力.md](remote-access/调研-DSH本体远程访问能力.md) | **本体篇**：实测 `--help` / asar、`0.0.0.0` 被拒绝、强制 token + cookie 鉴权与 Host/Origin 栅栏、三条路线（VPN / 隧道 / SSH 转发）、为什么不建议为此写插件 |
| [调研-远程访问插件-生态.md](remote-access/调研-远程访问插件-生态.md) | **生态篇**：`ctx.remote.*` 与「远程机器」的两义辨析、awesome 目录 3730 条里筛出的候选、逐个验真（通道 / 两端要装什么 / 鉴权 / 是否过第三方中转）与安全风险清单 |
| [调研-桌面客户端作为被远程访问端.md](remote-access/调研-桌面客户端作为被远程访问端.md) | **桌面客户端篇**：桌面 App 起服务的链路、token 只进内存（`WeakMap`）不可外取、`--profile desktop` 被 CLI 硬拒、cookie 绑 authority、ssh -L 实测 401 与两条绕法、`webserver` / `connection` 行 schema |

### plugin-market-installed —— 官方「发现」页加「已安装置顶 / 更新标记」（调研，未落地插件）

问题：官方发现页（实验性插件市场）里分不清哪些已安装、哪些有更新。A/B 分别验证 UI 侧与 Host 侧可行性，
C 做外部生态与方案设计，D/E/F 对社区「市场 / 更新」类插件做源码验真与排序。结论均记录在各自文末。

| 文件 | 内容 |
|---|---|
| [调研-A-发现页UI.md](plugin-market-installed/调研-A-发现页UI.md) | **UI 侧**：发现页没有可扩展的 slot 挂点；分类 chip 行来自索引文档而非常量——决定了"只能旁路实现" |
| [调研-B-Host与更新检查.md](plugin-market-installed/调研-B-Host与更新检查.md) | **Host / 数据侧**：`installation.status` 的更新信息只在"市场索引里有该包"时才成立 |
| [调研-C-外部生态与方案设计.md](plugin-market-installed/调研-C-外部生态与方案.md) | **生态 + 方案**：外部同类能力盘点与落地形态设计 |
| [调研-D-99galaxy市场插件验真.md](plugin-market-installed/调研-D-99galaxy市场插件验真.md) | 对 `@99galaxy/dsh-plugin-market` v1.1.1 逐行验真，判断能否直接替代需求 |
| [调研-E-更新类插件验真.md](plugin-market-installed/调研-E-更新类插件验真.md) | 三个「更新检查 / 自动更新」类社区插件源码验真 |
| [调研-F-市场类插件全扫与排序.md](plugin-market-installed/调研-F-市场类插件全扫与排序.md) | 官方索引 3730 条里 58 个 market 类，按「已安装 + 可更新 + 一键升级」能力排序 |

### context-optimize —— 上下文优化模式（已落地 `dsh-context-optimize`）

问题：「DSH 上下文优化」有哪些插件、机制各是什么、值不值得自己做。结论是**生态已按机制分成六类、
每类 5～30 个实现**，真正的空位在「确定性 + 可逆 + 缓存友好 + 零模型调用」四件套同时成立。
**结论已落地为插件** [`dsh-context-optimize`](../dsh-context-optimize/README.md)（「上下文优化」会话模式）。

| 文件 | 内容 |
|---|---|
| [调研-上下文优化插件生态.md](context-optimize/调研-上下文优化插件生态.md) | **生态篇**：目录入口、`zman406986` 全部仓库与 CREMATOR「随时焚化」机制拆解、六类插件分类地图（压缩后端 / 结果瘦身 / 观测审计 / 交接换窗 / 阈值配置 / 按需披露）、8 个横向对比、空位分析与 A/B/C 三条路线 |
| [设计-分层折叠与巡航.md](context-optimize/设计-分层折叠与巡航.md) | **设计篇**：分层折叠 + 巡航标注 + 询问子 agent 的设计讨论稿。含三方覆盖度判定、DSH 六条硬约束（surface 只有 replace、tool pair 原子性、单压缩后端、开放轮次、pre-step 改不了历史、子 agent 读不到折叠区）、episode 折叠单元与固定卡片格式、置换式展开、询问的两轮回路、三阶段落地顺序 |
| [调研-官方上下文机制.md](context-optimize/调研-官方上下文机制.md) | **官方机制篇**：官方「召回」的三种实义（`recall` 形态的 session-reference 跨会话引用 / session-query 的 FTS5 全文召回 / spill 落盘读回）、官方压缩的完整机制（`compaction/*` 事务、三个入口、四个触发点、阈值公式与默认值、八段式摘要模板、pruner 与 image offload、KV cache 影响、已知限制），以及其它上下文机制全景（表层与日志、系统提示词组装、上下文形态词表、token 计量、技能按需披露、子 agent 继承、inbox 抢占）与对折叠插件的 7 条影响 |
| [实现-v0.2-落地记录.md](context-optimize/实现-v0.2-落地记录.md) | **落地篇**：实际做出什么、与设计稿的 4 处偏差（`expand` 未做就地还原、`fold` 不吞自身调用、巡航只写卡不选段、询问实现成一次直接调用）、踩过的 3 个坑（preset 多挂一行会让模式消失、抄官方的 `!!js` 会失败、侧栏服务要 `inject` 不能 `get`）、验证到哪一步与 v0.3 候选 |
| [调研-折叠的学术与工业现状.md](context-optimize/调研-折叠的学术与工业现状.md) | **学术对标篇**：Context Folding（ICML 2026，含 FoldGRPO）/ U-Fold（ACL 2026，折叠的两大失败模式）/ AgentFold / RAPTOR / ACON / MemGPT 五条主线；为什么大厂选「压缩 + 召回」而不是「可逆折叠」的五条理由（保真度无法验证、取回需训练、压缩会抹掉治理约束、子 agent 隔离等价且不改历史、长上下文摊薄边际收益）；折叠的 6 类已知故障与我们的现状对照；差异化只剩什么、以及继续做要先补的三件验证 |
| [设计-v0.5-四层与交接检查.md](context-optimize/设计-v0.5-四层与交接检查.md) | **v0.5 设计篇**：论文校准后的修订——大段折叠保留但必须配「**折叠前交接检查**」（全上下文计划 vs 只给卡片计划，对比缺失实体）；四层结构（原始日志 / 观察瘦身 / 阶段卡 / 检查点）；五条不变量（叶子不朽、地址稳定、事实块只复制不重写、约束账本免疫、每次压缩留 verified 标记）；落地五步与每步验收；三臂评测与四个指标 |
| [审核-v0.5.0-折叠架构与更新建议.md](context-optimize/审核-v0.5.0-折叠架构与更新建议.md) | 2026-11-30 审核，修订早期调研对盈利动机和训练必要性的判断，给出 0.5.0 的取回、会话归属、约束缺陷及阶段卡评测条件 |
| [实现-v0.6-取回与诊断.md](context-optimize/实现-v0.6-取回与诊断.md) | **0.6.0 落地篇**：把审核六条逐条对宿主源码核对（render 契约 / summarize 早于提交 / `exec.agent` 归属 / 改口去重 / 低水位空转）并全部修掉；补上它没写的四条（系统提示词污染归档、归档晚于裁剪器、spanId 含时间、账本无序列）；卡片升 v2（结论 + 逐字证据 + 真 token 预算）；新增 `/fold-tree` 主动折叠并派新 agent 诊断整棵折叠树 |

### drop-intake —— 把其它 app 的拖放内容接进 DSH（探针已落地 `dsh-drop-intake`）

问题：「从微信 / QQ / 飞书 / UE 拖一段内容进 DSH」到底能不能用、能拿到什么。结论是**先别写接收规则，
先做探针**——官方 `installDocumentDropEvents` 只认 `Files` 与 `application/x-dsh-file` 两种负载，
其余一律放行给浏览器，没有任何地方能看见真实内容；在不知道对方给的是 `text/plain`、`text/html`
还是自定义 MIME 之前，任何接收规则都是猜的。

**探针已落地为插件** [`dsh-drop-intake`](../dsh-drop-intake/README.md)（右下角小胶囊布防 → 拖东西进来 →
面板列出 types / items / 文件 / 目录 entry / 字符串负载 / 落点 → 一键复制 JSON）。
接收规则（富文本转 Markdown、图片转附件、链接抓正文、路径还原文件）等探针拿到真实负载后再定。

| 文件 | 内容 |
|---|---|
| [dsh-drop-intake/README.md](../dsh-drop-intake/README.md) | 探针的用途、安装、使用、工作原理与已知限制（含「捕获阶段旁挂、不 stopPropagation」的取舍） |
| [dsh-xiezuo/README.md](../dsh-xiezuo/README.md) | **结论篇**：协作的拖放只给 Chromium 内部格式、内容根本不在里面；改走 CDP（`--remote-debugging-port=9333`）读 DOM，提供 `xiezuo_chats` / `xiezuo_messages` / `xiezuo_status` 三个只读工具 |

## 写作约定

- 深度文档是**带日期的快照**：记录当时的 DSH 版本、实测数据与结论，不随代码演进回改。
  结论变化时新增一篇文档，并在本索引里标注取代关系，别直接改写历史。
- 文档里提到已下线的插件（如 `dsh-quick-file`、`dsh-yzlin499-plugins-manager`）属于历史事实，
  保留原样即可；面向使用者的「已下线」清单在根 [README.md](../README.md)。
- 新增主题目录后同步更新本索引（约定见 [AGENTS.md](../AGENTS.md)「文档维护」）。
