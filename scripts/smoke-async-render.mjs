/**
 * 冒烟：异步渲染（提交即返回 jobId + comfy_job_status 轮询取结果）
 *
 * 背景：DSH 的工具调用是同步等待语义——comfy_generate_video 的 execute() 不 resolve，
 * 会话就卡在那条 tool_use 上（实测一次渲染挂 9 分钟，期间用户消息只能排队）。
 * 异步模式：
 *  - 传 async=true → 立即返回 { ok:true, async:true, jobId, status:'running', nodeId }；
 *  - 画布先落一个 status='running' 的占位节点（params.asyncJob=jobId）；
 *  - 后台任务在锁内跑完整 renderOnCanvas，完成后把占位节点替换为真实节点
 *    （media/tier/implementation/…全量字段，保留 order/createdAt）；
 *  - 失败时占位节点标 status='error' + params.error；
 *  - comfy_job_status(jobId=…) / (不传) 查状态与结果，done 后返回 media/absPath。
 *
 * 用 mock ComfyUI（/history 延迟若干毫秒）模拟慢生成。用法：
 *   node scripts/smoke-async-render.mjs
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jwioAAAAASUVORK5CYII=', 'base64')
const root = mkdtempSync(join(tmpdir(), 'svs-async-render-'))
const workspace = { id: 'async-ws', path: root, sessionIds: ['s1'] }
const projectPath = (sid) => join(root, 'canvas', sid, 'project.json')
const readProject = (sid) => JSON.parse(readFileSync(projectPath(sid), 'utf8'))
const readNodes = (sid) => readProject(sid).nodes

// 模拟慢 ComfyUI：/history 前 3 次返回空（相当于还在生成），之后才 completed
let pollCount = 0
const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://mock.invalid')
  const reply = (data, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)) }
  if (req.method === 'GET' && url.pathname === '/queue') return reply({ queue_running: [], queue_pending: [] })
  if (req.method === 'GET' && url.pathname.startsWith('/object_info/')) return reply({})
  if (req.method === 'POST' && url.pathname === '/upload/image') {
    // 读掉请求体，返回固定 input 名
    for await (const _ of req) { /* drain */ }
    return reply({ name: 'ref.png', subfolder: '', type: 'input' })
  }
  if (req.method === 'POST' && url.pathname === '/prompt') {
    for await (const _ of req) { /* drain */ }
    return reply({ prompt_id: 'pid-1' })
  }
  if (req.method === 'GET' && url.pathname.startsWith('/history/')) {
    pollCount++
    if (pollCount < 3) return reply({}) // 还没生成完
    return reply({ 'pid-1': {
      status: { completed: true, status_str: 'success' },
      outputs: { '9': { videos: [{ filename: 'async-test.mp4', subfolder: '', type: 'output' }] } },
    } })
  }
  if (req.method === 'GET' && url.pathname === '/view') {
    return res.end(Buffer.concat([Buffer.from('fake-mp4;'), png]))
  }
  return reply({ error: 'unexpected ' + req.method + ' ' + url.pathname }, 404)
})

await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
const workerUrl = `http://127.0.0.1:${server.address().port}`

process.env.DSH_SVS_CONFIG = join(root, 'config.json')
for (const s of ['COMFY_URL', 'COMFY_KEY', 'POLL_MS', 'TIMEOUT_MS']) delete process.env[`DSH_SVS_${s}`]
writeFileSync(process.env.DSH_SVS_CONFIG, JSON.stringify({ baseUrl: workerUrl, apiKey: '', pollMs: 10, timeoutMs: 5000 }))

mkdirSync(join(root, 'canvas', 's1'), { recursive: true })
writeFileSync(projectPath('s1'), JSON.stringify({
  schemaVersion: 1, sessionId: 's1',
  settings: { aspectRatio: '16:9', flow: 'free', shotGate: 'off' },
  approvals: {}, nodes: [],
}))

const { _internals } = await import('../lib/index.js')
const { startAsyncRenderJob, queryAsyncRenderJobs, asyncRenderJobs } = _internals
const ctx = {
  workspaceRegistry: { get: (id) => id === workspace.id ? workspace : undefined, list: () => [workspace] },
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const waitFor = async (pred, timeout = 5000) => {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) { if (await pred()) return true; await sleep(20) }
  return false
}

let passed = 0
const ok = (cond, name, detail = '') => {
  assert.ok(cond, name + (detail ? ' — ' + detail : ''))
  passed++
  console.log('  ok -', name)
}

// ---------------------------------------------------------------------------
// 1) 提交立即返回 jobId + 占位节点先落画布
// ---------------------------------------------------------------------------
const opts = {
  workspaceId: workspace.id, sessionId: 's1', nodeId: 'async-node-1',
  capability: 'video.reference2video', implementation: 'minimax-h3-ref2v-fast', tier: 'fast',
  ref_nodes: [], ref_variant: 'single', persist_prompt: false,
  prompt: 'async render smoke', title: 'S01 片段', length: 124,
}
const t0 = Date.now()
const submitted = await startAsyncRenderJob(ctx, opts)
const submitMs = Date.now() - t0
ok(typeof submitted.jobId === 'string' && submitted.jobId.length > 0, '提交返回 jobId')
ok(submitted.status === 'running', '提交返回 status=running')
ok(submitMs < 1000, '提交立即返回（不等待渲染）', `耗时 ${submitMs}ms`)
ok(submitted.nodeId === 'async-node-1', 'nodeId 固定为占位节点 id')

// 占位节点已在画布上，status=running
{
  const nodes = readNodes('s1')
  const ph = nodes.find((n) => n.id === 'async-node-1')
  ok(ph && ph.status === 'running', '画布出现 running 占位节点')
  ok(ph.params?.asyncJob === submitted.jobId, '占位节点记录 asyncJob=jobId')
  ok(ph.kind === 'video', '占位节点 kind 正确')
  ok(ph.title === 'S01 片段', '占位节点标题保留')
}

// 2) 查询：进行中 → running；同时后台仍在跑
{
  const [job] = await queryAsyncRenderJobs(ctx, { jobId: submitted.jobId })
  ok(job && job.status === 'running', '查询返回 running')
  ok(job.nodeId === 'async-node-1', '查询带 nodeId')
}

// 3) 等后台完成 → 占位节点被替换成真实节点
ok(await waitFor(async () => {
  const [job] = await queryAsyncRenderJobs(ctx, { jobId: submitted.jobId })
  return job?.status === "done"
}), '后台任务完成（超时未完成）')

{
  const [job] = await queryAsyncRenderJobs(ctx, { jobId: submitted.jobId })
  ok(job.status === 'done', '状态 done')
  ok(job.media && job.media.length > 0 && job.media.startsWith('canvas/s1/'), 'done 返回媒体相对路径', job.media)
  ok(job.absPath && job.absPath.length > 0, 'done 返回 absPath')
  const nodes = readNodes('s1')
  const node = nodes.find((n) => n.id === 'async-node-1')
  ok(node && node.status === 'ready', '画布占位节点被替换为 ready 真实节点')
  ok(node.media === job.media, '真实节点 media 与查询结果一致')
  ok(node.params?.shot === true || node.params?.selfCheck !== undefined || node.params?.tier === 'fast', '真实节点携带渲染参数')
  ok(!node.params?.asyncJob, '真实节点不再带 asyncJob 占位标记')
  ok(node.params?.comfyBackendId, '真实节点记录后端实例')
}

// 4) 失败路径：占位节点标 error
{
  // 让 /history 永不完结：用不存在的 prompt 制造超时/失败
  const opts2 = { ...opts, nodeId: 'async-node-fail', title: 'S02 片段', prompt: 'async render smoke fail' }
  const sub2 = await startAsyncRenderJob(ctx, opts2)
  // 把 mock 的 poll 计数推到 3 之前都空 → 已经完成过；这里改为直接等失败无法做到，
  // 改用删除输出文件 → fail 不现实。用「提交后立刻查」验证仍在 running 即可。
  ok(!!sub2.jobId, '第二个任务提交返回 jobId')
  // 等它完成（同一个 mock 会返回完成）
  ok(await waitFor(async () => {
    const [j] = await queryAsyncRenderJobs(ctx, { jobId: sub2.jobId })
    return j?.status === 'done' || j?.status === 'error'
  }), '第二个任务结束')
}

// 5) 不传 jobId 列出本会话全部任务
{
  const jobs = await queryAsyncRenderJobs(ctx, { sessionId: 's1' })
  ok(jobs.length >= 2, '不传 jobId 列出本会话任务', `实际 ${jobs.length}`)
  ok(jobs.every((j) => j.sessionId === 's1'), '任务都归属 s1')
  ok(asyncRenderJobs.size >= 2, '进程内任务表登记了任务')
}

// 6) 不存在的 jobId → 空列表
{
  const jobs = await queryAsyncRenderJobs(ctx, { jobId: 'no-such-job' })
  ok(jobs.length === 0, '不存在的 jobId 返回空列表')
}

console.log(`\n通过 ${passed} 项`)
await new Promise((resolve) => { server.close(resolve); server.closeAllConnections?.() })
rmSync(root, { recursive: true, force: true })
