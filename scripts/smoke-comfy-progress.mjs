import assert from 'node:assert/strict'
import test from 'node:test'
import { makeComfyProgressReader, parseSamplingProgress } from '../lib/comfy-progress.js'

const start = Date.now() - 60_000
const log = (offset, m) => ({ t: new Date(start + offset * 1000).toISOString(), m })
const display = (step, total) => `\r ${Math.floor(step * 100 / total)}%|██| ${step}/${total} [00:20<?, ?it/s]`
const workers = [{ url: 'http://127.0.0.1:8180', apiKey: 'secret' }, { url: 'http://127.0.0.1:8181', apiKey: '' }]
const row = (id, steps = 8) => [0, id, { 1: { inputs: { steps, text: 'private prompt' } }, 2: { inputs: { steps: ['3', 0] } } }, { create_time: start }]
const queue = (running = [], pending = []) => ({ queue_running: running, queue_pending: pending })

test('progress parser accepts CR-updated samplers and rejects a previous job', () => {
  const old = [log(-60, display(20, 20)), log(1, display(8, 8)), log(2, 'Prompt executed in 120 seconds')]
  assert.equal(parseSamplingProgress(old, start, start + 10_000), null)
  const entries = [...old, log(3, `\x1b[32m${display(2, 8)}${display(3, 8)}\x1b[0m`)]
  assert.deepEqual(parseSamplingProgress(entries, start, start + 10_000), { step: 3, total: 8, ageSeconds: 7 })
  assert.equal(parseSamplingProgress(entries, undefined), null)
})

test('configured workers stay separate; expose only projected progress and counts', async () => {
  const calls = []
  const read = makeComfyProgressReader(async (worker, path) => {
    calls.push([worker.url, path])
    if (worker === workers[0]) return path === '/api/queue'
      ? queue([row('owned-8180-running')], [row('queued')])
      : { entries: [log(5, display(6, 8))], unrelated: 'private log' }
    return queue([], [row('waiting')])
  }, { ttlMs: 5000 })

  const [a, b] = await Promise.all([read(workers), read(workers)])
  assert.equal(a, b)
  assert.equal(a.length, 2)
  assert.equal(a[0].label, '127.0.0.1:8180')
  assert.equal(a[0].running, 1)
  assert.equal(a[0].pending, 1)
  assert.deepEqual(a[0].active[0].steps, [8])
  assert.equal(a[0].active[0].progress.step, 6)
  assert.equal(a[0].active[0].id, 'owned-81')
  assert.deepEqual(a[1], { label: '127.0.0.1:8181', online: true, running: 0, pending: 1, active: [], nextSteps: [8] })
  assert.equal(calls.filter(([, path]) => path === '/internal/logs/raw').length, 1)
  assert.doesNotMatch(JSON.stringify(a), /secret|private prompt|private log|owned-8180-running/)
})

test('if the job changes while reading logs, do not apply its predecessor’s bar', async () => {
  let inspections = 0
  const read = makeComfyProgressReader(async (_, path) => path === '/api/queue'
    ? queue([row(++inspections === 1 ? 'previous' : 'next', inspections === 1 ? 8 : 10)])
    : { entries: [log(5, display(8, 8))] })
  const [result] = await read([workers[0]])
  assert.deepEqual(result.active, [{ id: 'next', steps: [10], progress: null }])
})

test('missing internal logs, older queue routes, and offline instances degrade separately', async () => {
  const read = makeComfyProgressReader(async (worker, path) => {
    if (worker === workers[1]) throw new Error('offline')
    if (path === '/queue') return queue([row('running', 4)])
    return null
  })
  const [old, offline] = await read(workers)
  assert.deepEqual(old.active, [{ id: 'running', steps: [4], progress: null }])
  assert.deepEqual(offline, { label: '127.0.0.1:8181', online: false, running: 0, pending: 0, active: [] })
})
