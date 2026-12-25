# DSH 插件配置持久化（settings）读写指南

> 结论先行：**Host 侧用官方 `ctx.settings` 注册命名空间并读写 `~/.dsh/settings.yaml`，
> Client 侧设置卡片注册进官方 `settings.plugin.item`（keyed 插槽，以该命名空间为键）**。
> 卡片的数据读写可走插件自己的 HTTP 路由（由 Host 转发读写），也可直接使用
> `settingsScope`——从 0.1.0-rc.7 起官方已移除 WEB_SETTINGS_NAMESPACES 白名单，
> 第三方命名空间对 Web 侧同样可用（见第 2 节）。
>
> 本仓库现成实现：`dsh-win-notify`（开关型，最简单）、`dsh-mcp-compat`（多字段 + 勾选项目级扫描来源）。
>
> **DSH 0.4.0-alpha.1 现状提醒（2026-12-25）**：当前官方 `settings` 服务（`SettingsForms`）只提供
> `describe` / `update` / `replace` / `mutate`，**没有 `register()`**；`dsh-win-notify`、
> `dsh-mcp-compat`、`dsh-version-control` 已改用插件自己的 JSON 文件持久化（`<DSH_HOME>/*.json`），
> 设置卡片仍注册到 `plugins.bundle.config`。下文关于 `ctx.settings.register` / `scope.get/update`
> 的写法是 0.2/0.3 时代的历史指南，留作参考，新插件不要直接照抄。

## 1. 官方 settings 是什么

DSH 的配置持久化走 `ctx.settings` 服务（官方 `dsh-settings-file`，`dsh-base` 组合里的
`id: settings` 那行）。它把用户配置存成一份按 namespace 分节的 YAML 文档：

```
位置：$DSH_HOME/settings.yaml        （默认 ~/.dsh/settings.yaml，与 ui-theme、locale 同文件）
格式：namespace: { 字段: 值 }         （官方 comment-preserving 增量写入，保留注释）
机制：schema 默认值 → 组合 base → 用户分节，三层解析
```

官方文档：<https://raw.githubusercontent.com/deepseek-ai/deepseek-harness/master/docs/subsystems/settings.zh.md>

插件侧只需要命名空间 + schemastery schema；读用 `scope.get()`，写用
`scope.update(patch)` / `replace()` / `mutate()`。

## 2. 关键坑（历史）：前端 settingsScope 曾对第三方插件不可用

`ctx.settings.register()` 是 Host 侧进程内注册，**任何插件都能成功注册**。
旧版（< 0.1.0-rc.7）的 Client 侧 `ctx.settingsScope`（浏览器 → `/api/settings.*` RPC）
曾受官方 `dsh-host-apiproxy` 的**硬编码白名单**控制：

```js
// 旧版 node_modules/@deepseek-ai/dsh-host-apiproxy/lib/types/api-proxy.js
const WEB_SETTINGS_NAMESPACES = [
    'agent-loop', 'shell', 'locale', 'permission', 'ui-conversation', 'ui-theme', 'web-search-deepseek',
];
```

- 不在白名单内的命名空间：`settings.describe` 查不到 → Client 的
  `snap.status === "unavailable"`（显示「设置不可用（内存模式）」）；
  `set()` 静默成功但不落盘。
- **该白名单从 0.1.0-rc.7 起已被删除**：`settings.describe` 现在返回**所有**已注册命名空间，
  第三方命名空间对 Web 侧照常可用，`settingsScope.bind({ namespace })` 可直接读写。

### 排查方法（复现 unavailable 时）

```js
// Host 侧动态诊断：命名空间是否注册成功
settings.describe().map(d => d.ns)          // 能看到 '<你的插件命名空间>' → Host 侧 OK

// Client 侧诊断：isLoopback 与 snapshot
const conn = ctx.get('connection')
conn.isLoopback                              // true = loopback，官方 settings 才可用
const scope = ctx.settingsScope.bind({ namespace: '<你的插件命名空间>' })
scope.getSnapshot()                          // load 后正常拿到 value/user/revision
```

## 3. 推荐架构：Client 走插件路由，Host 用官方 settings

把「传输通道」换成插件自己的 webServer 路由，**落盘仍由官方 `ctx.settings` 完成**：

```
浏览器设置卡片
   │  fetch POST /<插件>/config          ← 插件自己的 webServer 路由（唯一改动点）
   ▼
Host 路由 handler
   │  await scope.update({ ... })        ← 官方 ctx.settings 的 SettingsScope
   ▼
官方 dsh-settings-file 服务
   │  comment-preserving leaf-level diff + 写锁
   ▼
~/.dsh/settings.yaml（<ns>: { 字段: 值 }）
```

### Host 半侧（index.js）

以 `dsh-win-notify` 为蓝本（完整文件见 `dsh-win-notify/index.js`）：

```js
export const name = 'win-notify'
export const inject = ['settings', 'webServer', 'loader']

const NS = 'dsh-win-notify'
const DEFAULTS = { enabled: true, notifyApproval: true, notifyQuestion: true, notifyDone: true, mode: 'always' }

export async function apply(ctx) {
  // ── 持久化设置（settings 不可用时回退内存态）──
  let scope = null
  let memConfig = { ...DEFAULTS }
  try {
    const mod = await ctx.loader.import('@deepseek-ai/schemastery')   // 也可 vendor 相对引入
    const z = mod && mod.default ? mod.default : mod
    scope = ctx.settings.register(NS, z.object({
      enabled: z.boolean().default(true),
      notifyApproval: z.boolean().default(true),
      notifyQuestion: z.boolean().default(true),
      notifyDone: z.boolean().default(true),
      mode: z.string().default('always'),
    }))
  } catch (e) {
    console.log('[win-notify] settings 注册失败，回退内存态:', String(e?.message || e))
  }

  const readConfig = () => {
    if (scope) {
      try {
        const v = scope.get()
        if (v && typeof v === 'object') return { ...DEFAULTS, ...v }
      } catch (e) {
        console.log('[win-notify] settings 读取失败，回退内存态:', String(e?.message || e))
      }
    }
    return { ...memConfig }
  }

  ctx.webServer.register({
    kind: 'prefix',
    path: '/win-notify',                 // 路由前缀；fiber 卸载时自动注销
    handler: async (req, res) => {
      const url = new URL(req.url, 'http://localhost')
      if (url.pathname === '/win-notify/config' && req.method === 'GET') {
        sendJson(res, readConfig())
        return
      }
      // POST：局部合并后写盘
      const next = { ...readConfig(), ...patch }
      if (scope) await scope.update(next)
      else Object.assign(memConfig, next)   // 内存回退：重启即丢，但功能不炸
      sendJson(res, { ok: true, ...readConfig() })
    },
  })
}
```

要点：
- **`z.natural()`** 才是 schemastery 的整数类型（非负整数）；`z.number().integer()` 是
  zod 的 API，在 schemastery 里会抛 `z.number(...).integer is not a function`。
- `z.string()` 做枚举时自己在路由里校验取值（如 `mode` 只接受 `'always' | 'background'`），
  别指望 schema 拦。
- `register` 是 fiber 级副作用，插件卸载自动注销，无需手动清理。
- `register` 本身**不落盘**，只有 `scope.update()` / `replace()` / `mutate()` 才写文件。
- **一定要写内存回退**：settings 服务缺失或注册失败时插件仍能跑，只是不持久化。

### Client 半侧（client.js）

```js
const inject = ['slots']                  // 不需要 settingsScope！

function SettingsCard() {
  const [cfg, setCfg] = React.useState({ ...DEFAULTS, status: '' })

  React.useEffect(() => {
    fetch('/win-notify/config')           // GET 读
      .then(r => r.json())
      .then(d => setCfg(s => ({ ...s, ...d })))
      .catch(() => setCfg(s => ({ ...s, status: '读取失败' })))
  }, [])

  const save = () => {
    fetch('/win-notify/config', {         // POST 写（走插件路由 → Host scope.update）
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(cfg),
    })
      .then(r => r.json())
      .then(d => setCfg(s => ({ ...s, status: d.ok ? '已保存' : (d.error || '保存失败') })))
      .catch(() => setCfg(s => ({ ...s, status: '保存失败' })))
  }
  // …渲染表单
}
```

- `package.json` 的 `dsh.client.inject` 里**不要**再写 `settingsScope`。
- 卡片照旧注册进官方 `settings.plugin.item` 插槽（keyed，见下节「设置卡片 UI 规范」）。

### 设置卡片 UI 规范（`plugins.bundle.config`）

> **槽位已换**：`settings.plugin.item` 在 DSH 0.1.7（插件设置搬到「设置 → 插件」的
> 插件页）之后就**不存在了**。继续往它注册不会报错、也不会渲染——插件列表里一切正常，
> 就是看不到卡片。当前槽位是 **`plugins.bundle.config`**（keyed，以 bundle 的
> **包名**为 key），由 `Slots.listSubTree` 的 `requestedRoot.available` 可验证。

插件设置统一进「设置 → 插件」的插件详情页，渲染在**说明与组件列表之间**
（`view: 'page'`）。**不要自建 `settings.section` 标签页。**

- **配对机制**：Host 侧注册命名空间（`ctx.settings.register(ns, schema)`，或官方
  `installSettingsSection`），插件页按 bundle 包名把卡片挂到对应详情页。
- **注册**：

  ```js
  ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
    name: 'plugins.bundle.config',
    key: '<bundle 包名>',          // 只认 key，没有 id / order / label
  }, SettingsCard))
  ```

  卡片组件自包含、自行拉取 / 保存配置，**不依赖其它插件**。
- **owner props**：`{ view: 'summary' | 'page', form?: ConfigPageForm }`。
  - `view: 'summary'` —— 插件列表里的一行话（纯文本 / 内联节点）；
  - `view: 'page'` —— 完整表单（带保存控件）。
  组件里请**先按 view 分流再跑 hooks**（summary 直接 return 一行文本）。
- **卡片外壳对齐官方 PluginCard**：
  - `.pc-card{border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-3);border-radius:12px;overflow:hidden}`
  - 可折叠头部（名称 + 描述 + CSS 边框下箭头 `rotate(45deg)`，展开翻转 225deg），
    **默认闭合**
  - 展开区 `.pc-body{border-top:1px solid var(--dsw-alias-border-l2);padding:14px 16px}`
- **无设置项的插件不加卡片**（避免空卡）。
- 现成实现：`dsh-mcp-compat`（多字段 + 勾选扫描来源）、`dsh-win-notify` /
  `dsh-version-control`（开关 / 单字段 + 打开配置文件）。

## 4. 落盘验证

```powershell
# 读写后检查
Get-Content ~/.dsh/settings.yaml
# → dsh-win-notify:
#     enabled: true
#     notifyApproval: true
#     mode: background
# 且其它官方段（ui-theme、locale…）及注释原样保留（官方 diff 写入的表现）
```

## 5. 现状与展望

- **0.1.0-rc.7 起**：官方已移除 WEB_SETTINGS_NAMESPACES 白名单，`settings.describe`
  返回所有已注册命名空间，`settingsScope` 对第三方命名空间可用。
- 本仓库插件保持「Client 走自身路由、Host 用 ctx.settings」的架构（历史惯性，
  功能上完全等价）；新插件的设置卡片可直接用 `settingsScope` 直连，更省事。
- 无论哪种方式，**卡片注册都必须带 `key: <命名空间>`**（keyed 插槽契约）。
