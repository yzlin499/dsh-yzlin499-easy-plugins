// 崩溃回归哨兵。host 进程里「未处理的 promise rejection / 未捕获异常」是致命的：
// dsh 会打 `fatal load failure` 并把整个桌面端带崩。dsh-mcp-compat 曾因此在被
// 禁用 / 重载的窗口里把 host 打崩 6 次：
//   cannot get required service "tools" in inactive context
//     at refreshRestrictions (index.js)  <- 裸读 ctx.tools.schemas()
//     at sync (index.js)                 <- fire-and-forget 的异步任务，抛出即 rejection
// 这里按源码静态断言两条铁律，防止下次改回去（宁可测试失败，也不要静默带崩桌面端）。
import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'

const SRC = readFileSync(new URL('../index.js', import.meta.url), 'utf8')
const RAW = SRC.split(/\r?\n/)
const codeLines = () => RAW.map((line, i) => ({ no: i + 1, line })).filter(({ line }) => !line.trimStart().startsWith('//'))
// try 也可以写在上一两行的跨行形式（`try {` 换行再调用）
const opensTryRightAbove = (no) => RAW.slice(Math.max(0, no - 3), no - 1).some((line) => line.trimEnd().endsWith('try {'))

test('ctx.tools.schemas() 只在受保护的作用域里被读取', () => {
  const offenders = codeLines().filter(({ no, line }) => {
    if (!line.includes('ctx.tools.schemas(')) return false
    // currentSchemas 里的那一行自己就包在 try 里（上面几行），按签名放行
    if (/^\s*return ctx\.tools\.schemas\(\)\s*$/.test(line)) return false
    // 其它地方必须与 try 同一行（`try { schemas = ctx.tools.schemas() } catch {}` 这种），
    // 或者紧跟在跨行的 `try {` 后面
    return !(line.includes('try') || opensTryRightAbove(no))
  })
  assert.equal(
    offenders.length,
    0,
    '裸读 ctx.tools.schemas() 会在 inactive context 里抛错，把 host 带崩。请改走 currentSchemas()，或放进 try 里。违规行：\n' +
      offenders.map(({ no, line }) => `${no}: ${line.trim()}`).join('\n'),
  )
})

test('fire-and-forget 的异步入口都经 detach 收口', () => {
  // 这些形态曾经直接 `void xxx()`：一旦 reject 就是未处理的 rejection，host 退出。
  const needles = [
    'void (async',
    'void reconnectServers(',
    'void ensureHostForward(',
    'void disposeAll(',
    'void releaseForwarding(',
    'void reconcileTrackedPorts(',
    'void hostListenerState(',
  ]
  const offenders = []
  for (const { no, line } of codeLines()) {
    for (const needle of needles) {
      if (line.includes(needle)) offenders.push(`${no}: ${line.trim()}`)
    }
  }
  assert.equal(
    offenders.length,
    0,
    '这些都是不会有人 await 的异步调用，请写成 detach(标签, promise)，别用裸 void。违规行：\n' + offenders.join('\n'),
  )
})

test('sync / reconnectServers 自己兜住异常', () => {
  // 它们的调用方都是 fire-and-forget（定时器、看门狗、effect），自身必须有 catch。
  for (const header of ['const sync = async (force = false) => {', 'const reconnectServers = async (names) => {']) {
    const start = SRC.indexOf(header)
    assert.ok(start >= 0, `找不到 ${header}（若函数签名改了，请同步更新本哨兵）`)
    const end = SRC.indexOf('\n  const ', start)
    const body = SRC.slice(start, end === -1 ? undefined : end)
    assert.ok(/\} catch \(e\) \{/.test(body), `${header} 里缺少 catch：抛出就会变成未处理的 rejection`)
  }
})
