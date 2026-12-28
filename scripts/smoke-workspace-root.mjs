/**
 * 冒烟：工作区目录解析 —— 兼容新旧两种 DSH workspace registry 结构。
 *
 * 背景：DSH 新版工作区注册表按环境记录目录（workspace 记录只有 defaultEnvironmentId，
 * 目录在 environments 表的 resources[0].path，官方读取入口 environments.mainDirectory(id)），
 * 不再有 workspace.path。插件若只读 w.path 会拿到 undefined，path.join 抛
 * 「path argument must be of type string」，导致所有画布工具与 comfy_generate_* 全部报错。
 *
 * 用法：node scripts/smoke-workspace-root.mjs
 */
import { strict as assert } from 'node:assert'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _internals } from '../lib/index.js'

const { workspaceRootPath } = _internals

let passed = 0
function ok(cond, name) {
  assert.ok(cond, name)
  passed++
  console.log('  ok -', name)
}

const root = mkdtempSync(join(tmpdir(), 'svs-ws-root-'))
const sid = 'session-test-1'

// ---- 旧版：workspace 记录自带 path ----
console.log('# 旧版 registry（w.path）')
{
  const legacy = { id: 'ws-1', path: root, title: 'legacy', sessionIds: [sid] }
  ok(workspaceRootPath({}, legacy) === root, 'w.path 直接返回')
  ok(workspaceRootPath({ workspaceRegistry: {} }, legacy) === root, '无 environments 时仍走 w.path')
}

// ---- 新版：workspace 记录只有 defaultEnvironmentId，目录在环境表 ----
console.log('# 新版 registry（environments.mainDirectory / resources[0].path）')
{
  const envId = 'env-1'
  const env = {
    id: envId,
    resources: [{ kind: 'dir', path: root }],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }
  const envStore = {
    mainDirectory: (id) => {
      if (id !== envId) throw new Error('no environment has the id ' + id)
      return env.resources[0].path
    },
    get: (id) => (id === envId ? env : undefined),
  }
  const ctx = { workspaceRegistry: { environments: envStore } }
  const modern = { id: 'ws-2', title: 'modern', defaultEnvironmentId: envId, sessionIds: [sid] }
  ok(workspaceRootPath(ctx, modern) === root, 'mainDirectory(envId) 返回目录')

  // 只有 get（无 mainDirectory）时回退 resources[0].path
  const ctxGetOnly = { workspaceRegistry: { environments: { get: envStore.get } } }
  ok(workspaceRootPath(ctxGetOnly, modern) === root, '无 mainDirectory 时回退 resources[0].path')

  // 环境记录缺失：返回 undefined（调用方按 404 处理，而不是 path.join 崩溃）
  const orphan = { id: 'ws-3', title: 'orphan', defaultEnvironmentId: 'env-missing', sessionIds: [sid] }
  ok(workspaceRootPath(ctx, orphan) === undefined, '环境缺失时返回 undefined 而非抛错')

  // 两者都没有：undefined
  ok(workspaceRootPath({}, { id: 'ws-4', sessionIds: [sid] }) === undefined, '既无 path 也无 envId → undefined')
  ok(workspaceRootPath(ctx, undefined) === undefined, 'w 为 undefined → undefined')
}

// ---- 回归：还原「path.join(undefined)」崩溃场景，确认不会发生 ----
console.log('# 回归：w 仅有 defaultEnvironmentId 时，resolveFromQuery 不再 join(undefined)')
{
  const envId = 'env-9'
  const modern = { id: 'ws-9', title: 'm', defaultEnvironmentId: envId, sessionIds: [sid] }
  const ctx = {
    workspaceRegistry: {
      get: (id) => (id === 'ws-9' ? modern : undefined),
      list: () => [modern],
      environments: { mainDirectory: () => root },
    },
  }
  // 用与 resolveSessionRoot 相同的推导逻辑验证路径有效、可 join
  const p = workspaceRootPath(ctx, modern)
  ok(typeof p === 'string' && p.length > 0, '解析出非空字符串路径')
  ok(join(p, 'canvas', sid).startsWith(root), '可安全 path.join 出画布目录')
}

console.log(`\n通过 ${passed} 项`)
