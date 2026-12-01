// 对着**正在运行的** WPS 协作跑一次端到端：不启动 DSH，直接调工具。
//   node test/live.mjs
// 协作没开时全部用例会跳过（不是失败）。
import { apply } from '../index.js'

const tools = []
const ctx = {
  get: (name) => (name === 'tools' ? { register: (definition) => { tools.push(definition); return () => {} } } : undefined),
  effect: (run) => run(),
}

apply(ctx)

const byName = (name) => tools.find((tool) => tool.name === name)

const status = await byName('xiezuo_status').execute({})
console.log('── xiezuo_status ──')
console.log(JSON.stringify(status, null, 2))

if (status.reachable !== true) {
  console.log('\n协作没开（或没带 --remote-debugging-port），跳过后续用例。')
  process.exit(0)
}

const chats = await byName('xiezuo_chats').execute({})
console.log('\n── xiezuo_chats ──')
console.log(`共 ${chats.count} 个会话，前 5 个：`)
for (const chat of chats.chats.slice(0, 5)) {
  console.log(`  · ${chat.name}  [${chat.time}]  ${chat.preview.slice(0, 40)}`)
}

const messages = await byName('xiezuo_messages').execute({ limit: 5 })
console.log('\n── xiezuo_messages (limit 5) ──')
console.log(`chatId=${messages.chatId}  count=${messages.count}`)
for (const message of messages.messages) {
  const when = new Date(message.ts ?? 0).toISOString()
  console.log(`  [${when}] ${message.sender || '(未知)'}: ${message.text.slice(0, 60).replace(/\n/gu, ' ⏎ ')}`)
}

if (messages.count === 0) {
  console.error('\n✖ 一条消息都没读到 —— 检查协作当前是否停在消息页。')
  process.exit(1)
}
console.log('\n✔ 端到端通过')
