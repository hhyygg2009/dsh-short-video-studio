/** Mock-only ComfyUI pool integration test: node scripts/smoke-comfy-pool.mjs */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { normalizeAdditionalComfyUrls } from '../lib/comfy-pool.js'

const configKey = 'mock-primary-key'
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jwioAAAAASUVORK5CYII=', 'base64')
const trace = []
const serverErrors = []
const workers = []
const pairedJobs = new Set(['parallel-left', 'parallel-right'])
const pairedSubmitted = new Set()
const root = mkdtempSync(join(tmpdir(), 'svs-comfy-pool-'))

const response = (res, data, status = 200) => {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(data))
}
const readBody = async (req) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  return Buffer.concat(chunks)
}

async function startWorker(label, authorization) {
  const state = {
    label, load: 0, missing: new Set(), uploads: new Map(), jobs: new Map(), outputs: new Map(), latents: new Set(), drafts: new Set(),
  }
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.headers.authorization, authorization, `${label}: incorrect request credentials`)
      const url = new URL(req.url, 'http://mock.invalid')
      const path = url.pathname
      const event = { worker: label, path, method: req.method }
      trace.push(event)
      if (req.method === 'GET' && path === '/queue') {
        return response(res, { queue_running: [], queue_pending: Array.from({ length: state.load }, (_, i) => [i]) })
      }
      if (req.method === 'GET' && path.startsWith('/object_info/')) {
        const cls = decodeURIComponent(path.slice('/object_info/'.length))
        event.missing = state.missing.has(cls)
        const info = cls === 'OpenH3LoadRefinedLatent' ? { input: { required: { latent_file: [[...state.drafts]] } } } : {}
        return response(res, event.missing ? {} : { [cls]: info })
      }
      if (req.method === 'POST' && path === '/upload/image') {
        assert.match(req.headers['content-type'] || '', /^multipart\/form-data; boundary=/)
        const body = (await readBody(req)).toString('latin1')
        const sentName = /filename="([^"]+)"/.exec(body)?.[1]
        const session = /pool-fixture:(\w+)/.exec(body)?.[1]
        assert.ok(sentName && session, 'expected named media with its session marker')
        // Return a server-local filename; a graph using the wrong worker will be rejected below.
        const extension = sentName.endsWith('.mp4') ? 'mp4' : 'png'
        const name = `${label}-upload-${state.uploads.size + 1}.${extension}`
        state.uploads.set(name, { session, sentName, event })
        return response(res, { name, subfolder: '', type: 'input' })
      }
      if (req.method === 'POST' && path === '/prompt') {
        const { prompt } = JSON.parse((await readBody(req)).toString())
        const nodes = Object.values(prompt)
        const inputs = nodes.flatMap((n) => Object.values(n.inputs))
        const marker = inputs.find((v) => typeof v === 'string' && v.startsWith('pool-smoke:'))
        assert.ok(marker, 'graph did not contain the test prompt')
        const [, session, jobId] = marker.split(':')
        event.jobId = jobId
        const draftInput = nodes.find((n) => n.class_type === 'OpenH3LoadRefinedLatent')?.inputs.latent_file
        const refs = nodes.flatMap((n) => n.class_type === 'LoadImage' ? [n.inputs.image] : n.class_type === 'LoadVideo' ? [n.inputs.file] : [])
        assert.equal(refs.length, draftInput ? 0 : 1, 'expected one media input or a server-local draft')
        if (draftInput) assert.ok(state.drafts.has(draftInput), `${label}: draft does not exist on this worker`)
        for (const ref of refs) {
          const upload = state.uploads.get(ref)
          assert.equal(upload?.session, session, `${label}: graph references another worker/session's upload`)
          assert.equal(upload.event.jobId, undefined, 'unexpected upload reuse between test jobs')
          upload.event.jobId = jobId
        }
        assert.ok(nodes.every((n) => !state.missing.has(n.class_type)), `${label}: graph submitted without a required class`)

        // The server has received and read the complete prompt. Drop the response so the
        // client cannot know whether it enqueued; a second POST could duplicate the work.
        if (jobId === 'ambiguous') return req.socket.destroy()

        const readIndex = nodes.find((n) => n.class_type === 'MiniMaxH3MotionContextLoadLatent')?.inputs.clip_index
        const saveIndex = nodes.find((n) => n.class_type === 'MiniMaxH3MotionContextSaveLatent')?.inputs.clip_index
        if (readIndex > 0) assert.ok(state.latents.has(readIndex), `${label}: latent does not exist on this worker`)
        if (saveIndex > 0) state.latents.add(saveIndex)
        if (pairedJobs.has(jobId)) pairedSubmitted.add(jobId)
        const id = `${label}-${state.jobs.size + 1}`
        const kind = nodes.some((n) => n.class_type === 'SaveImage') ? 'images' : 'videos'
        const filename = `${jobId.startsWith('same-') ? 'worker-local-counter-1' : id}.${kind === 'images' ? 'png' : 'mp4'}`
        const signature = Buffer.from(`${label}:${jobId}`)
        const draft = nodes.some((n) => n.class_type === 'OpenH3SaveRefinedLatent') ? `${id}.safetensors` : null
        if (draft) state.drafts.add(draft)
        state.jobs.set(id, { jobId, filename, kind, draft, pollCount: 0 })
        const contents = Buffer.from(`pool-fixture:${session};`)
        const bytes = Buffer.concat(kind === 'images' ? [png, contents, signature] : [contents, signature])
        state.outputs.set(filename, { jobId, bytes })
        return response(res, { prompt_id: id })
      }
      if (req.method === 'GET' && path.startsWith('/history/')) {
        const id = path.slice('/history/'.length)
        const job = state.jobs.get(id)
        assert.ok(job, `${label}: polled another worker's prompt ${id}`)
        event.jobId = job.jobId
        job.pollCount++
        // Hold the first pair until both prompts are in flight. This detects unwanted
        // global serialization without making correctness depend on elapsed-time thresholds.
        if ((pairedJobs.has(job.jobId) && pairedSubmitted.size < pairedJobs.size) || job.pollCount < 2) return response(res, {})
        return response(res, { [id]: {
          status: { completed: true, status_str: 'success' },
          outputs: {
            '1': { [job.kind]: [{ filename: job.filename, subfolder: 'mock-output', type: 'output' }] },
            ...(job.draft ? { '2': { text: [`saved output/open_h3_latents/${job.draft}`] } } : {}),
          },
        } })
      }
      if (req.method === 'GET' && path === '/view') {
        const file = state.outputs.get(url.searchParams.get('filename'))
        assert.ok(file, `${label}: requested another worker's output`)
        assert.equal(url.searchParams.get('subfolder'), 'mock-output')
        assert.equal(url.searchParams.get('type'), 'output')
        event.jobId = file.jobId
        return res.end(file.bytes)
      }
      assert.fail(`${label}: unexpected ${req.method} ${path}`)
    } catch (error) {
      serverErrors.push(error)
      if (!res.headersSent && !res.destroyed) response(res, { error: error.message }, 500)
    }
  })
  state.stop = async () => {
    if (!server.listening) return
    await new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve())
      server.closeAllConnections()
    })
  }
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  state.url = `http://127.0.0.1:${server.address().port}`
  workers.push(state)
  return state
}

const workspace = { id: 'pool-smoke', path: root, sessionIds: ['left', 'right', 'same'] }
const ctx = {
  workspaceRegistry: {
    get: (id) => id === workspace.id ? workspace : undefined,
    list: () => [workspace],
  },
}
const projectPath = (sessionId) => join(root, 'canvas', sessionId, 'project.json')
const readNodes = (sessionId) => JSON.parse(readFileSync(projectPath(sessionId), 'utf8')).nodes
const request = (sessionId, nodeId, overrides) => ({
  workspaceId: workspace.id, sessionId, nodeId,
  capability: 'video.reference2video', implementation: 'minimax-h3-ref2v-ctx-fast', tier: 'fast',
  ref_nodes: ['ref'], ref_variant: 'single', persist_prompt: false,
  prompt: `pool-smoke:${sessionId}:${nodeId}`, title: nodeId, length: 124, ...overrides,
})
const eventsFor = (jobId) => trace.filter((event) => event.jobId === jobId)
const workerFor = (jobId) => eventsFor(jobId).find((event) => event.path === '/prompt')?.worker
const mutatingRequests = () => trace.filter((event) => event.method === 'POST')

function checkRoundTrip(result, session, jobId, { uploads = 1 } = {}) {
  const events = eventsFor(jobId)
  const worker = workerFor(jobId)
  assert.ok(worker, `${jobId}: expected a prompt submission`)
  assert.deepEqual([...new Set(events.map((event) => event.worker))], [worker], `${jobId}: split across workers`)
  assert.equal(events.filter((event) => event.path === '/upload/image').length, uploads)
  assert.equal(events.filter((event) => event.path === '/prompt').length, 1)
  assert.ok(events.filter((event) => event.path.startsWith('/history/')).length >= 2)
  assert.equal(events.filter((event) => event.path === '/view').length, 1)
  const saved = readNodes(session).find((n) => n.id === jobId)
  assert.equal(saved?.media, result.node.media)
  assert.equal(saved.params.comfyBackendId, result.node.params.comfyBackendId)
  assert.ok(result.node.params.comfyBackendId, `${jobId}: result must record the selected worker`)
  assert.ok(readFileSync(join(root, result.node.media)).subarray(-`${worker}:${jobId}`.length).equals(Buffer.from(`${worker}:${jobId}`)))
  return workers.find((state) => state.label === worker)
}

try {
  assert.deepEqual(normalizeAdditionalComfyUrls(['http://localhost:8180/', ' http://127.0.0.1:8181/ ', 'http://[::1]:8181'], 'http://127.0.0.1:8180'), ['http://127.0.0.1:8181'])
  for (const url of ['https://example.invalid', 'file:///tmp', 'http://user@localhost:8181', 'http://localhost:8181/path']) {
    assert.throws(() => normalizeAdditionalComfyUrls([url], 'http://localhost:8180'), /只接受本机/)
  }
  console.log('✓ extra URL validation rejects remote addresses, credentials and paths; loopback aliases deduplicate')
  const primary = await startWorker('primary', `Bearer ${configKey}`)
  const secondary = await startWorker('secondary')
  process.env.DSH_SVS_CONFIG = join(root, 'config.json')
  // Force sandboxed config rather than inheriting the user's real worker or real credential.
  for (const suffix of ['COMFY_URL', 'COMFY_KEY', 'POLL_MS', 'TIMEOUT_MS']) delete process.env[`DSH_SVS_${suffix}`]
  writeFileSync(process.env.DSH_SVS_CONFIG, JSON.stringify({
    baseUrl: primary.url, additionalComfyUrls: [secondary.url], apiKey: configKey, pollMs: 25, timeoutMs: 5000,
  }))
  for (const sessionId of workspace.sessionIds) {
    const dir = join('canvas', sessionId)
    const media = join(dir, 'reference.png')
    mkdirSync(join(root, dir), { recursive: true })
    writeFileSync(join(root, media), Buffer.concat([png, Buffer.from(`pool-fixture:${sessionId}`)]))
    writeFileSync(projectPath(sessionId), JSON.stringify({
      schemaVersion: 1, sessionId, settings: { aspectRatio: '16:9', flow: 'free', shotGate: 'off' },
      nodes: [{ id: 'ref', title: 'Reference', kind: 'image', media, params: {}, status: 'ready', order: 0 }],
    }))
  }

  const { _internals: { runRender, runRegenerate } } = await import('../lib/index.js')
  const run = (session, id, overrides) => runRender(ctx, request(session, id, overrides))
  const regenerate = (nodeId, video_node, handoff) => runRegenerate(ctx, {
    workspaceId: workspace.id, sessionId: 'left', nodeId, video_node, handoff, tier: 'quality',
    implementation: 'open-h3-regenerate-2k', prompt: `pool-smoke:left:${nodeId}`,
  })

  const [left, right] = await Promise.all([run('left', 'parallel-left'), run('right', 'parallel-right')])
  const owner = checkRoundTrip(left, 'left', 'parallel-left')
  const other = checkRoundTrip(right, 'right', 'parallel-right')
  assert.notEqual(owner, other, 'parallel independent sessions must distribute to idle workers')
  assert.notEqual(left.node.params.comfyBackendId, right.node.params.comfyBackendId)
  const sentNames = workers.map((worker) => [...worker.uploads.values()][0].sentName)
  assert.notEqual(...sentNames, 'same-basename reference uploads must be namespaced')
  console.log('✓ parallel sessions distribute, with per-worker uploads, auth, history, downloads, and canvas affinity')

  const [first, second] = await Promise.all([run('same', 'same-first'), run('same', 'same-second')])
  checkRoundTrip(first, 'same', 'same-first')
  checkRoundTrip(second, 'same', 'same-second')
  assert.notEqual(first.node.media, second.node.media, 'separate worker output counters must not overwrite canvas media')
  const firstView = eventsFor('same-first').find((e) => e.path === '/view')
  const secondUpload = eventsFor('same-second').find((e) => e.path === '/upload/image')
  assert.ok(trace.indexOf(firstView) < trace.indexOf(secondUpload), 'same-canvas jobs overlapped')
  assert.deepEqual(readNodes('same').map((n) => n.id), ['ref', 'same-first', 'same-second'])
  console.log('✓ same-canvas requests serialize and both result nodes survive')

  primary.missing.add('QwenImage21Cache') // fresh dependency; not cached by the chain requests
  secondary.load = 10 // would lose to primary if preflight skipped the missing class
  const beforeMissing = trace.length
  const image = await run('same', 'missing-fallback', {
    capability: 'image.image2image', implementation: 'qwen-image-21-i2i-fast', length: undefined,
  })
  const missingEvents = trace.slice(beforeMissing)
  assert.ok(missingEvents.some((e) => e.worker === primary.label && e.path === '/object_info/QwenImage21Cache' && e.missing))
  assert.ok(!missingEvents.some((e) => e.worker === primary.label && e.method === 'POST'), 'worker missing a node received a write')
  assert.equal(checkRoundTrip(image, 'same', 'missing-fallback'), secondary)
  secondary.load = 0
  console.log('✓ missing required node filters out even the least-loaded worker before uploads')

  other.load = 10
  const draft = await run('left', 'latent-draft', { tier: 'balanced', implementation: 'minimax-h3-ref2v-balanced' })
  assert.equal(checkRoundTrip(draft, 'left', 'latent-draft'), owner)
  assert.ok(owner.drafts.has(draft.node.params.latentFile), 'expected the generated draft to record its saved latent')
  other.load = 0
  owner.load = 10
  const next = await run('left', 'continuation', { continuity_from: left.node.id })
  assert.equal(checkRoundTrip(next, 'left', 'continuation'), owner)
  assert.equal(next.node.params.comfyBackendId, left.node.params.comfyBackendId)
  assert.equal(next.node.params.contextClipIndex, left.node.params.clipIndex)
  assert.equal(next.node.params.clipIndex, left.node.params.clipIndex + 1)
  console.log('✓ continuation stays on the latent owner despite the other worker being idle')

  const beforeLatent = trace.length
  const latent = await regenerate('regenerate-latent', draft.node.id, 'auto')
  assert.equal(latent.handoff, 'latent')
  assert.equal(checkRoundTrip(latent, 'left', 'regenerate-latent', { uploads: 0 }), owner)
  assert.equal(latent.node.params.comfyBackendId, draft.node.params.comfyBackendId)
  assert.ok(trace.slice(beforeLatent).some((e) => e.worker === owner.label && e.path === '/object_info/OpenH3LoadRefinedLatent'))
  const project = JSON.parse(readFileSync(projectPath('left'), 'utf8'))
  const { comfyBackendId: _origin, ...legacyParams } = draft.node.params
  project.nodes.push({ ...draft.node, id: 'legacy-draft', params: legacyParams })
  writeFileSync(projectPath('left'), JSON.stringify(project))
  const beforeUnknown = mutatingRequests().length
  await assert.rejects(regenerate('unknown-latent', 'legacy-draft', 'latent'), /handoff=latent.*所属实例未知/)
  assert.equal(mutatingRequests().length, beforeUnknown, 'forced latent with no origin must not submit or upload')
  console.log('✓ latent regeneration uses the originating worker, and forced latent rejects legacy nodes without an origin')

  // Both are up and eligible; the idle worker receives the POST and loses its response.
  const beforeAmbiguous = mutatingRequests().length
  await assert.rejects(run('same', 'ambiguous'), /comfy-submit-unknown|提交结果未知/)
  assert.deepEqual(mutatingRequests().slice(beforeAmbiguous).map(({ worker, path }) => [worker, path]), [
    [other.label, '/upload/image'], [other.label, '/prompt'],
  ], 'ambiguous submit must not replay any upload or prompt to either worker')
  assert.ok(!readNodes('same').some((n) => n.id === 'ambiguous'))
  console.log('✓ ambiguous POST is never replayed or recorded as a completed node')

  await owner.stop()
  const fallback = await run('same', 'offline-fallback')
  assert.equal(checkRoundTrip(fallback, 'same', 'offline-fallback'), other)
  const beforeOffline = mutatingRequests().length
  await assert.rejects(run('left', 'offline-continuation', { continuity_from: next.node.id }), /comfy-backend-affinity/)
  assert.equal(mutatingRequests().length, beforeOffline, 'unavailable latent owner must not fall back to another worker')
  assert.ok(!readNodes('left').some((n) => n.id === 'offline-continuation'))
  console.log('✓ offline preflight falls back for an independent job, but not for a continuation')

  const regenerated = await regenerate('regenerate-video', draft.node.id, 'auto')
  assert.equal(regenerated.handoff, 'video')
  assert.match(regenerated.handoffReason, /退回视频/)
  assert.equal(checkRoundTrip(regenerated, 'left', 'regenerate-video'), other)
  console.log('✓ auto regeneration falls back to a portable source-video upload when the draft owner is offline')

  writeFileSync(process.env.DSH_SVS_CONFIG, JSON.stringify({
    baseUrl: other.url, apiKey: other === primary ? configKey : '', pollMs: 25, timeoutMs: 5000,
  }))
  const beforeLegacy = trace.length
  const single = await run('same', 'single-instance')
  assert.equal(checkRoundTrip(single, 'same', 'single-instance'), other)
  assert.ok(trace.slice(beforeLegacy).every((e) => e.path !== '/queue'), 'single-instance mode must not require the queue endpoint')
  await assert.rejects(run('left', 'removed-continuation', { continuity_from: next.node.id }), /comfy-backend-affinity/)
  console.log('✓ legacy single-instance config works without /queue and does not inherit another worker’s latent')
} finally {
  await Promise.all(workers.map((worker) => worker.stop()))
  rmSync(root, { recursive: true, force: true })
  if (serverErrors.length) throw new AggregateError(serverErrors, 'Mock ComfyUI protocol violations')
}
