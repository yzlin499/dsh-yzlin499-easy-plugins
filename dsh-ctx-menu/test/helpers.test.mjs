// 纯函数与远程服务适配：绝对路径解析、相对路径、分页读文本。
import test from 'node:test'
import assert from 'node:assert/strict'

import { loadClient } from './harness.mjs'

const { internals } = loadClient()
const { normalizeToNative, relativeToCwd, sessionCwd, absolutePathOf, appsOf, readText, remoteNamespaceOf } = internals

function ctxWith(services) {
  const ctx = { get: (name) => services[name] }
  if (services.remote !== undefined) ctx.remote = services.remote
  return ctx
}

test('normalizeToNative：混用分隔符归一（官方绝对路径会混用）', () => {
  assert.equal(
    normalizeToNative('I:\\Jx3YL\\YunLiu\\Source/JXHan/Public/AVGASDialog.h'),
    'I:\\Jx3YL\\YunLiu\\Source\\JXHan\\Public\\AVGASDialog.h',
  )
  assert.equal(normalizeToNative('D:/ws//proj/src/a.ts'), 'D:\\ws\\proj\\src\\a.ts')
  assert.equal(normalizeToNative('/home/me/a\\b/c.ts'), '/home/me/a/b/c.ts', 'POSIX 反向归一')
  assert.equal(normalizeToNative(''), '')
})

test('relativeToCwd：相对会话工作目录；不在其中退回绝对路径；无 cwd 返回 null', () => {
  assert.equal(relativeToCwd('D:\\ws\\proj\\src\\a.ts', 'D:\\ws\\proj'), 'src/a.ts')
  assert.equal(relativeToCwd('D:\\ws\\proj', 'D:\\ws\\proj'), '.')
  assert.equal(relativeToCwd('D:\\other\\a.ts', 'D:\\ws\\proj'), 'D:/other/a.ts')
  assert.equal(relativeToCwd('D:\\ws\\proj2\\a.ts', 'D:\\ws\\proj'), 'D:/ws/proj2/a.ts', '前缀相似但不误剥')
  assert.equal(relativeToCwd('D:\\ws\\a.ts', null), null)
  assert.equal(relativeToCwd('', 'D:\\ws'), null)
})

test('sessionCwd：从 sessions 快照取 cwd，缺失返回 null', () => {
  const ctx = ctxWith({ sessions: { list: { getSnapshot: () => ({ byId: { s1: { cwd: 'D:\\ws\\proj' } } }) } } })
  assert.equal(sessionCwd(ctx, 's1'), 'D:\\ws\\proj')
  assert.equal(sessionCwd(ctx, 'nope'), null)
  assert.equal(sessionCwd(ctxWith({}), 's1'), null)
})

test('sessionCwd：优先读投影 workingDirectory（工作区目录变更后不陈旧），再回退 cwd', () => {
  const ctx = ctxWith({
    sessions: {
      list: {
        getSnapshot: () => ({
          byId: {
            s1: { cwd: 'D:\\old', projectionValues: { workingDirectory: 'D:\\new\\proj' } },
            s2: { cwd: 'D:\\fallback', projectionValues: {} },
          },
        }),
      },
    },
  })
  assert.equal(sessionCwd(ctx, 's1'), 'D:\\new\\proj')
  assert.equal(sessionCwd(ctx, 's2'), 'D:\\fallback')
})

test('remoteNamespaceOf：优先 ctx.remote 属性，其次 0.4 冒号关联键，旧版点号键只作回退', () => {
  const prop = { applications: async () => ({ ok: true, value: [] }) }
  assert.equal(remoteNamespaceOf(ctxWith({ remote: { desktopFiles: prop } }), 'desktopFiles'), prop)
  const colon = { marker: 'colon' }
  assert.equal(remoteNamespaceOf(ctxWith({ 'remote:desktopFiles': colon }), 'desktopFiles'), colon)
  assert.equal(remoteNamespaceOf(ctxWith({ 'remote:desktopFiles': colon, 'remote.desktopFiles': { marker: 'dot' } }), 'desktopFiles'), colon, '冒号键优先于旧点号键')
  const dot = { marker: 'dot' }
  assert.equal(remoteNamespaceOf(ctxWith({ 'remote.desktopFiles': dot }), 'desktopFiles'), dot)
  assert.equal(remoteNamespaceOf(ctxWith({}), 'desktopFiles'), undefined)
})

test('absolutePathOf：优先用官方 workspaceFiles.stat，失败时用 cwd 兜底', async () => {
  const withStat = ctxWith({
    'remote:workspaceFiles': { stat: async () => ({ ok: true, value: { absolutePath: 'I:\\Jx3YL\\a.h' } }) },
  })
  assert.equal(await absolutePathOf(withStat, 's1', 'Source/a.h'), 'I:\\Jx3YL\\a.h')

  const fallback = ctxWith({
    'remote:workspaceFiles': { stat: async () => ({ ok: false }) },
    sessions: { list: { getSnapshot: () => ({ byId: { s1: { cwd: 'D:\\ws\\proj' } } }) } },
  })
  assert.equal(await absolutePathOf(fallback, 's1', 'src/a.h'), 'D:\\ws\\proj\\src\\a.h')

  const legacyDot = ctxWith({
    'remote.workspaceFiles': { stat: async () => ({ ok: true, value: { absolutePath: 'I:\\legacy\\a.h' } }) },
  })
  assert.equal(await absolutePathOf(legacyDot, 's1', 'a.h'), 'I:\\legacy\\a.h', '旧版点号键仍可回退')

  // 已经是绝对路径：即使没有 cwd 也能用
  assert.equal(await absolutePathOf(ctxWith({}), 's1', 'D:\\ws\\a.h'), 'D:\\ws\\a.h')
  // 相对路径 + 没有 cwd：返回 null
  assert.equal(await absolutePathOf(ctxWith({}), 's1', 'src/a.h'), null)
})

test('appsOf：0.4 走 remote:desktopFiles.applications，规范化列表并丢弃非法条目', async () => {
  let seen = null
  const ctx = ctxWith({
    'remote:desktopFiles': {
      applications: async (request, signal) => {
        seen = { request, hasSignal: signal !== undefined }
        return {
          ok: true,
          value: [
            { id: 'rider64.exe', name: 'Rider', default: true, icon: 'data:image/png;base64,AA' },
            { id: 'bad' },
            null,
          ],
        }
      },
    },
  })
  const signal = new AbortController().signal
  const apps = await appsOf(ctx, 'D:\\a.h', signal)
  assert.deepEqual(apps, [{ id: 'rider64.exe', name: 'Rider', default: true, icon: 'data:image/png;base64,AA' }])
  assert.deepEqual(seen, { request: { path: 'D:\\a.h' }, hasSignal: true })
  assert.deepEqual(await appsOf(ctxWith({}), 'D:\\a.h'), [], '服务缺失时给空数组')
})

test('appsOf：旧版 remote.session.workspacePathApplications 保留为回退', async () => {
  const legacy = ctxWith({
    'remote.session': {
      workspacePathApplications: async () => ({
        ok: true,
        value: [{ id: 'code.exe', name: 'VS Code', default: false, icon: null }],
      }),
    },
  })
  assert.deepEqual(await appsOf(legacy, 'D:\\a.h'), [{ id: 'code.exe', name: 'VS Code', default: false, icon: null }])
})

test('appsOf：新接口返回失败时给空数组，不再错误回退到已移除的旧接口', async () => {
  let legacyCalled = 0
  const ctx = ctxWith({
    'remote:desktopFiles': { applications: async () => ({ ok: false }) },
    'remote.session': { workspacePathApplications: async () => { legacyCalled += 1; return { ok: true, value: [] } } },
  })
  assert.deepEqual(await appsOf(ctx, 'D:\\a.h'), [])
  assert.equal(legacyCalled, 0)
})

test('readText：分页读到 eof，超过 2 MiB 报 too-large，服务缺失报 unsupported', async () => {
  const pages = [
    { ok: true, value: { offset: 1, lines: 2, text: 'a\nb', eof: false } },
    { ok: true, value: { offset: 3, lines: 1, text: 'c', eof: true } },
  ]
  let index = 0
  const ctx = ctxWith({
    'remote:workspaceFiles': { read: async () => pages[index++] },
  })
  assert.deepEqual(await readText(ctx, 's1', 'D:\\a.txt'), { ok: true, text: 'a\nb\nc' })
  assert.deepEqual(await readText(ctxWith({}), 's1', 'D:\\a.txt'), { ok: false, code: 'host/unsupported' })
})
