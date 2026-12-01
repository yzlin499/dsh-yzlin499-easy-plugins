# dsh-drop-intake

> 拖放探针：把「从微信 / QQ / 飞书 / UE 拖进 DSH 的东西」原样抓出来。

DSH 官方的拖放接收只认两种负载 —— 操作系统文件（`dataTransfer.types` 含 `Files`）和 DSH
自己内部拖图（`application/x-dsh-file`）。其余一律放行给浏览器，**没有任何地方能看见
到底收到了什么**。

于是「从别的 app 拖一段聊天记录进来」这件事，在写接收规则之前是纯猜的：微信给的是
`text/plain` 还是 `text/html`？飞书会不会塞一个自定义 MIME？UE 拖出来的是资产路径还是
空？没人知道。

本插件就是这个**探针**：在 `document` 的捕获阶段旁挂一套拖放监听，把浏览器实际交给
DSH 的 `DataTransfer` 原样抓出来，列在右下角的面板里，一键复制成 JSON。

**先看清事实，再写接收规则。** 这是第一阶段。

## 安装

```powershell
dsh plugin --profile web add "github:yzlin499/dsh-yzlin499-easy-plugins#path:/dsh-drop-intake"
```

装完**重启 DSH Web**（或刷新页面），右下角出现一颗「拖放探针」小胶囊。

卸载：

```powershell
dsh plugin --profile web remove dsh-drop-intake
```

## 使用

1. 点右下角 **「拖放探针」** 胶囊 —— 变强调色 = 已布防。
2. 从任意 app 往 DSH 里拖东西（微信聊天记录、QQ 消息、飞书文档、UE 资产、浏览器选区、
   Explorer 文件……）。
3. 面板会列出浏览器实际收到的全部内容：
   - **types** —— `dataTransfer.types` 全量（`Files` 会高亮）
   - **items** —— 每一项的 `kind` / `type` / `getAsFile()` 的文件名与大小 /
     `webkitGetAsEntry()` 是文件还是目录
   - **files** —— `dataTransfer.files` 列表
   - **字符串负载** —— `text/plain`、`text/html`、`text/uri-list`、`DownloadURL`、
     以及任何自定义 MIME 的原文（超长会截断并标注总长）
   - **落点** —— 拖到了哪个元素、在不在输入框内、`effectAllowed` / `dropEffect`
   - **原始 JSON** —— 折叠区里，可整段复制
4. 点 **「复制 JSON」** 把结果贴回来，就能据此确定接收规则。

再点一次胶囊 = 撤防，DSH 恢复原样。

### 两个开关

| 开关 | 作用 |
|---|---|
| **布防**（点胶囊） | 关掉时插件完全不干预，只是挂在页面上 |
| **拦截默认行为** | 开启（默认）时 `preventDefault()`。不拦的话，拖一个链接进来 Electron 窗口会被整个导航走，探针还没看清页面就没了。关掉则只观察、不干预 |

布防状态存在 `localStorage`，刷新页面后保持。

## 工作原理

```
document 捕获阶段 ──► 探针（本插件）
                        │  只观察，不 stopPropagation
                        ▼
document 冒泡阶段 ──► 官方 installDocumentDropEvents
                        │  只认 Files / application/x-dsh-file
                        ▼
                     InputBar.intakeFiles ──► 上传 / 附件
```

- **捕获阶段**是关键：`document` 上的捕获监听先于冒泡监听执行，所以官方那条链路还没跑，
  探针就已经拿到了原始负载。**不 `stopPropagation`** —— 官方该收的照样收，文件拖放的
  结果完全不变。
- **`over` 与 `drop` 两个阶段分开记**：浏览器对它们的约束不同。`dragenter` / `dragover`
  只有 `types` 和 `items` 的元信息可读，`getData()` 在保护模式下返回空串（规范行为，
  不是 bug）；只有 `drop` 阶段才拿得到真正的字符串负载。
- **安全**：面板里所有外来内容一律走 `textContent`，绝不 `innerHTML` —— 拖进来的 HTML
  是不可信数据，只当字符串看。
- **可逆**：所有监听、DOM、定时器都在 `ctx.effect` 的清理函数里撤掉，插件卸载后页面上
  不留任何痕迹。

## 已知限制

- 探针只能看见**浏览器**收到的内容。UE 这类用 OLE 拖放的 app，如果 Chromium 根本没把它
  转成 `DataTransfer`，探针也看不见 —— 那说明这条路本身走不通，需要换方案（剪贴板、
  文件路径、或者 UE 侧导出）。
- 跨进程 / 跨权限的拖放（例如从提权窗口拖到非提权窗口）会被 Windows UIPI 直接拦掉，
  浏览器收不到任何事件。
- 超长字符串负载会截断预览（默认 2000 字符），但「原始 JSON」里也是截断后的版本 ——
  需要全文请调大 `DEFAULT_MAX_PREVIEW_CHARS`。

## 实测结论（2026-12-01）

用探针实测了三个来源，结论写在这里，免得后人重走一遍：

| 来源 | 浏览器侧 `types` | 原生 OLE 侧 | 判定 |
|---|---|---|---|
| **WPS 协作** | `[]` | `DragContext` / `DragImageBits` / `chromium/x-renderer-taint` | ❌ **死路**。三个全是 Chromium 内部记账数据（`DragImageBits` 就是拖动时跟随鼠标的那张缩略图），**没有任何标准格式**。协作是 Electron 应用，页面在 `dragstart` 时没调 `setData()`，Chromium 不会把私有格式暴露给接收方 |
| **微信** | `["Files"]` | — | ⚠️ 能抓，但给的是 `聊天记录_20261201_095807.zip`（**467 字节**）—— 装不下任何聊天记录，里面是指向本地存储的指针/清单 |
| **QQ** | — | — | ❌ 拖不动 |

**所以「协作」的接收规则不用写了，那条路本身不存在。** 正解是走 DevTools 协议 —— 协作启动带
`--remote-debugging-port=9333`，整个页面 DOM 和 Vuex store 都能直接读，见
[`dsh-xiezuo`](../dsh-xiezuo/README.md)。

## 配套工具

`tools/` 下是排查用的原生工具，不随插件加载：

| 文件 | 用途 |
|---|---|
| [OleDropProbe.cs](tools/OleDropProbe.cs) | 原生 OLE 拖放探针（`IDropTarget` + `OleInitialize`），枚举 `IDataObject` 的全部 `FORMATETC` 并 dump 字节 |
| [build.ps1](tools/build.ps1) | 用 Windows 自带 `csc` 编译上面的探针，不需要 .NET SDK |
| [clipboard-probe.ps1](tools/clipboard-probe.ps1) | 剪贴板格式探针：`EnumClipboardFormats` + 每个格式的字节 dump |
| [cdp.ps1](tools/cdp.ps1) | 极简 CDP 客户端（`ClientWebSocket`），在任意 Electron 应用的调试端口上求值 |

> **`OleDropProbe` 的 v1 有个真 bug**：它用 WinForms 的 `DragEventArgs.Data`，那是个托管包装，
> 原始的 `FORMATETC` 表在包装那一步就丢了，于是出现「`GetFormats()` 列出 3 个格式，
> `EnumFormatEtc` 却枚举到 0 个」的自相矛盾。v2 改成原生 `IDropTarget`。
> 另外 `IEnumFORMATETC.Next` 返回的是 HRESULT（`S_OK` = **0** 不是 1），写成 `== 1` 会一次都进不去。

## 下一步

探针跑完、拿到真实负载之后，会补上**接收规则**（同一插件包的后续版本）：

- 富文本 → 转 Markdown 插入输入框
- 图片（`image/png` 二进制 / data URI / 网页 `<img>`）→ 图片附件
- 链接（`text/uri-list`）→ 抓正文或转 `@` 引用
- 纯文本路径 → 还原成文件附件

> 微信那个 467 字节的 zip 是另一条独立线索：需要解包看里面的指针，再顺着找到本地存储的真实记录。

## License

MIT
