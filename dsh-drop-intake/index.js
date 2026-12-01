// ═══════════════════════════════════════════════════════════════════════════
// dsh-drop-intake — Host 半侧（ESM 模块，由 cordis loader 挂载）
//
// 空实现：本插件没有 Host 侧状态、没有设置、没有路由。
// 全部工作都在 Client 半侧（client.js）——在 document 的**捕获阶段**旁挂一套
// 拖放监听，把浏览器实际交给 DSH 的 DataTransfer 原样抓出来。
// 保留这个文件是因为 bundle 契约要求挂载行的 `main` 是一个可加载模块。
// ═══════════════════════════════════════════════════════════════════════════

export const name = 'drop-intake'

export function apply() {}
