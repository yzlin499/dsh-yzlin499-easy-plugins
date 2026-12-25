// Host 半侧对 DSH 0.4 的兼容回归：webStartup.trustedHosts 与独立配置文件。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply, inject, readPersistedConfig, trustedHostsOf, writePersistedConfig } from '../index.js'

test('inject 不再硬依赖 0.4 已移除的 webRuntime', () => {
  assert.deepEqual(inject, ['webServer', 'sessions'])
  assert.equal(inject.includes('webRuntime'), false)
  assert.equal(inject.includes('webStartup'), false, 'webStartup 是可选取值，由 trustedHostsOf 探测')
})

test('trustedHostsOf：0.4 读 webStartup.trustedHosts，旧版回退 webRuntime', () => {
  const startupCtx = {
    get(name) {
      if (name === 'webStartup') return { trustedHosts: ['app.example', 'proxy.example:8443'] }
      return undefined
    },
  }
  assert.deepEqual(trustedHostsOf(startupCtx), ['app.example', 'proxy.example:8443'])

  const legacyCtx = {
    get(name) {
      if (name === 'webRuntime') return { trustedHosts: ['legacy.example'] }
      return undefined
    },
  }
  assert.deepEqual(trustedHostsOf(legacyCtx), ['legacy.example'])
})

test('trustedHostsOf：服务缺失、字段非数组或 get 抛错时返回空数组', () => {
  assert.deepEqual(trustedHostsOf({ get: () => undefined }), [])
  assert.deepEqual(trustedHostsOf({ get: () => ({ trustedHosts: 'bad' }) }), [])
  assert.deepEqual(trustedHostsOf({ get: () => { throw new Error('inactive context') } }), [])
  assert.deepEqual(trustedHostsOf({}), [])
})

test('独立配置：写入 <DSH_HOME>/version-control.json 并原子落盘，读取时去除首尾空白', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-vc-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = root
  try {
    assert.deepEqual(readPersistedConfig(), { svnExecutable: '' }, '文件不存在时返回默认值')
    writePersistedConfig({ svnExecutable: '  C:\\Tools\\svn.exe  ' })
    const saved = JSON.parse(readFileSync(join(root, 'version-control.json'), 'utf8'))
    assert.deepEqual(saved, { version: 1, svnExecutable: 'C:\\Tools\\svn.exe' })
    assert.deepEqual(readPersistedConfig(), { svnExecutable: 'C:\\Tools\\svn.exe' })

    writeFileSync(join(root, 'version-control.json'), '{broken', 'utf8')
    assert.deepEqual(readPersistedConfig(), { svnExecutable: '' }, '损坏文件回退默认值')
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(root, { recursive: true, force: true })
  }
})

test('apply：没有 webRuntime / settings.register 的 0.4 环境下仍能注册 API 与配置路由', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-vc-apply-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = root
  try {
    const routes = []
    const ctx = {
      get(name) {
        if (name === 'webStartup') return { trustedHosts: ['app.example'] }
        return undefined // 新环境没有 webRuntime；settings 也没有 register，旧值迁移直接跳过
      },
      effect(run) {
        const disposer = run()
        return () => { if (typeof disposer === 'function') disposer() }
      },
      sessions: { get: () => undefined },
      webServer: {
        register(route) {
          routes.push(route)
          return () => {}
        },
      },
    }
    await apply(ctx)
    assert.deepEqual(routes.map((route) => route.path), ['/version-control/api', '/version-control/config'])
    assert.equal(routes.every((route) => route.kind === 'prefix'), true)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(root, { recursive: true, force: true })
  }
})
