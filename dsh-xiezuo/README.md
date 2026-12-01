# dsh-xiezuo

> 把 WPS 协作（xiezuo）的聊天记录接进 DSH —— 走 DevTools 协议，只读。

## 为什么是这个方案

「从协作里把聊天记录拖进 DSH」这件事，实测三条通道：

| 通道 | 结果 |
|---|---|
| **拖放** | ❌ 只给 Chromium 内部格式（`DragContext` / `DragImageBits` / `chromium/x-renderer-taint`），**一个标准格式都没有**。内容根本不在里面 —— 不是 DSH 接不住，是协作没给 |
| **剪贴板** | ⚠️ 取决于应用实现，且私有格式只有原应用能解 |
| **CDP** | ✅ 协作是 Electron 应用，启动带 `--remote-debugging-port=9333`，整个页面 DOM 和 Vuex store 都能直接读 |

所以本插件走 CDP：连 `http://127.0.0.1:9333`，找到消息页 target，在页面里跑提取表达式，把聊天记录取回来。

> 拖放那条路的完整取证过程见 [`dsh-drop-intake`](../dsh-drop-intake/README.md)（探针 + 原生 OLE 探针）。

## 安装

```powershell
dsh plugin --profile desktop add "github:yzlin499/dsh-yzlin499-easy-plugins#path:/dsh-xiezuo"
```

装完**重启 DSH**。

卸载：

```powershell
dsh plugin --profile desktop remove dsh-xiezuo
```

## 前置条件

协作必须**带调试端口启动**。如果它默认没开，用下面的方式起：

```powershell
# 方式一：命令行参数
& "E:\Program Files\xiezuo\xiezuo.exe" --remote-debugging-port=9333

# 方式二：环境变量（Electron 应用通用）
$env:ELECTRON_EXTRA_LAUNCH_ARGS = "--remote-debugging-port=9333"
```

验证端口是否开着：

```powershell
Invoke-RestMethod http://127.0.0.1:9333/json/version
```

返回 `Browser: Chrome/xxx` 就说明通了。

换端口：设环境变量 `DSH_XIEZUO_CDP_PORT`。

## 提供的工具

### `xiezuo_messages`

读取当前会话里**已渲染**的聊天记录。

| 参数 | 类型 | 说明 |
|---|---|---|
| `limit` | integer | 最多返回多少条（默认 50，上限 500），取最后 N 条 |
| `targetHint` | string | 页面 url / 标题片段，用于在多个窗口里定位消息页（默认自动挑 `#/messages`） |

返回：

```json
{
  "ok": true,
  "source": "wps-xiezuo@127.0.0.1:9333",
  "chatId": "93666160",
  "count": 5,
  "messages": [
    {
      "cid": "d447994405d947a6a37279d9b4e0d242",
      "chatId": "93666160",
      "ts": 1796048510605,
      "time": "昨天 22:33",
      "sender": "王浩轩",
      "senderUid": "100017061513",
      "text": "现在语音用的是他们的这个工具生成"
    }
  ]
}
```

### `xiezuo_chats`

列出左侧会话列表里**已渲染**的会话（名称 / 时间 / 最后一条预览），用于先定位要读哪个会话。

### `xiezuo_status`

检查调试端口是否可用，并列出可访问的页面 target。协作没开、或没带端口启动时，用它先定位问题。

## 工作原理

```
DSH Host ──fetch /json──► 127.0.0.1:9333
         ◄──targets──────
         ──WebSocket───► 消息页 target
         ──Runtime.evaluate(提取表达式)──►
         ◄──JSON 字符串─────────────────
         ──normalizeMessages（去重 / 截断）──► 工具结果
```

**为什么读 DOM 而不是 Vuex store**：store 里的 `msg.msgOutlines` 只有消息**索引**（`msgid` / `cid` / `ctime` / `seq` / `msgType` / `sender`），正文不在里面 —— 正文是渲染时才拼进 DOM 的。而 `.message-item` 的 DOM 里同时有：

- `.display-name` —— 发送者昵称
- `.message-time-split[content]` —— 时间分隔（「昨天 22:33」）
- `.__dev_tips__` —— 调试信息，带 `cid` / 会话 id / 时间戳 / uid
- `.message-body-content pre` —— 正文

所以按 DOM 抓，拿到的就是用户眼前看到的那份。

`parseDevTips` 在 Node 侧和页面侧是**同一个函数**（用 `String()` 注入页面表达式），保证两边口径一致 —— 有测试断言这一点。

## 安全边界

- **只连 127.0.0.1**，只读：不点任何按钮、不改任何状态、不发消息。
- **只取「当前已渲染」的消息** —— 虚拟滚动之外的历史需要先把列表滚上去，v0.1.0 不代劳（那会改变用户的滚动位置）。
- 去重是必要的：同一条消息可能同时出现在主列表和「回复」预览里，按 `cid` 去重。

## 已知限制

- 协作没开调试端口时，三个工具都会返回明确的错误（`xiezuo_status` 返回 `reachable: false` 而不是抛异常）。
- 跨窗口：如果开了多个协作窗口，用 `targetHint` 指定；默认挑 `#/messages` 那个。
- 图片 / 文件消息只拿到占位文本（如 `[图片]`），不下载二进制。

## License

MIT
