// Offline client contract smoke: no browser, React rendering, host or ComfyUI needed.
// Run: node scripts/smoke-comfy-progress-client.mjs
import assert from 'node:assert/strict'

let client
globalThis.window = { __ModuleLoader__: { load: (mod) => { client = mod } } }
await import('../lib/client.js')
assert.equal(client.id, 'dsh-short-video-studio')
const { __comfyProgress: { readComfyProgress, comfyTaskStatus, createComfyProgressStore, registerComfyProgress } } = client.factory(() => ({}))

// The native slot registration does not depend on session props. Bilingual strings are owned
// by a Client locale namespace whose registration can be disposed by the Client context.
const slot = 'conversation.composer.dock'
let mounted
let dictionary
const effects = []
const unregister = () => { mounted = undefined }
const dispose = registerComfyProgress({
  get(name) {
    assert.equal(name, 'locale')
    return { register(namespace, languages) { dictionary = { namespace, languages }; return () => { dictionary = undefined } } }
  },
  effect(setup) { effects.push(setup()) },
  slots: {
    inject(name, install) { assert.equal(name, slot); return install() },
    register(options, component) { mounted = { options, component }; return unregister },
  },
})
assert.equal(mounted.options.name, slot)
assert.equal(mounted.options.id, 'svs-comfy-progress')
assert.equal(mounted.options.locale, dictionary.namespace)
assert.equal(typeof mounted.component, 'function')
assert.equal(dictionary.languages.zh.title, 'ComfyUI 队列')
assert.match(dictionary.languages.zh.samplingDone, /任务仍在运行/)
assert.match(dictionary.languages.en.samplingDone, /job still running/)
assert.equal(dictionary.languages.zh.waiting, '等待运行')
assert.equal(dictionary.languages.zh.next, '下个任务计划 {steps} 步')
assert.deepEqual(Object.keys(dictionary.languages.zh), Object.keys(dictionary.languages.en))
dispose()
effects.forEach((cleanup) => cleanup())
assert.equal(mounted, undefined)
assert.equal(dictionary, undefined)
console.log('  ✓ Native composer dock registration, bilingual labels and disposal')

const snapshot = (...workers) => ({ ok: true, workers })
const on = (label, running, pending, active = [], nextSteps) => ({ label, online: true, running, pending, active, nextSteps })
const w0 = '127.0.0.1:8180'
const w1 = '127.0.0.1:8181'
const idle = on(w0, 0, 0)
const offline = { ...on(w1, 1, 2), online: false }
const sample = { id: 'abcdefgh', steps: [8, 2, null, '4', 0], progress: { step: 7, total: 8, ageSeconds: 20 } }
const working = on(w0, 1, 2, [sample])
const waiting = on(w1, 0, 1, [], [4])

assert.deepEqual(readComfyProgress(snapshot(idle, offline)), [])
assert.deepEqual(readComfyProgress(snapshot(null, { label: w0, online: null, running: 3 })), [])
assert.deepEqual(readComfyProgress({ ok: false }), [])
const work = readComfyProgress(snapshot(working, waiting))
assert.deepEqual(work.map((worker) => [worker.label, worker.running, worker.pending]), [[w0, 1, 2], [w1, 0, 1]])
assert.deepEqual(work[0].active[0].steps, [8, 2])
assert.deepEqual(work[0].active[0].progress, { step: 7, total: 8, ageSeconds: 20 })
assert.equal(comfyTaskStatus(work[0].active[0].progress), 'lastSampling')
assert.equal(comfyTaskStatus({ step: 1, total: 8, ageSeconds: 0 }), 'sampling')
assert.equal(comfyTaskStatus({ step: 8, total: 8, ageSeconds: 20 }), 'samplingDone')
assert.deepEqual(work[1].active, [])
assert.deepEqual(work[1].nextSteps, [4])
const bad = readComfyProgress(snapshot(on(w0, 2, null, [
  { ...sample, progress: null }, { ...sample, progress: { step: 9, total: 8 } },
])))[0]
assert.equal(bad.pending, null)
assert.deepEqual(bad.active.map((job) => job.progress), [null, null])
assert.equal(comfyTaskStatus(bad.active[0].progress), 'noProgress')
console.log('  ✓ Idle/offline omitted, both worker labels and totals preserved, no fake sampling progress')

const timers = new Map()
const requests = []
let seq = 0
const store = createComfyProgressStore({
  request(url, options) {
    return new Promise((resolve, reject) => {
      requests.push({ url, options, resolve, reject })
      options.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    })
  },
  schedule(run, delay) { const id = ++seq; timers.set(id, { run, delay }); return id },
  cancel(id) { timers.delete(id) },
})
function fire(delay) {
  assert.deepEqual([...timers.values()].map((task) => task.delay), [delay])
  const [[id, { run }]] = timers
  timers.delete(id)
  run()
}
const settle = () => new Promise((resolve) => setImmediate(resolve))
const respond = async (index, data) => {
  requests[index].resolve({ ok: true, json: async () => data })
  await settle()
}

let firstUpdates = 0
let secondUpdates = 0
const unmountFirst = store.subscribe(() => { firstUpdates++ })
const unmountSecond = store.subscribe(() => { secondUpdates++ })
assert.equal(requests.length, 1)
assert.equal(requests[0].url, '/dsh-short-video-studio/api/comfy-progress')
assert.equal(requests[0].options.cache, 'no-store')
assert.deepEqual(store.getSnapshot(), [])
await respond(0, snapshot(working, waiting))
assert.equal(store.getSnapshot().length, 2)
assert.deepEqual([firstUpdates, secondUpdates], [1, 1])
fire(2000)
unmountFirst()
assert.equal(requests[1].options.signal.aborted, false)
requests[1].reject(new Error('temporarily unreachable'))
await settle()
assert.deepEqual(store.getSnapshot(), [])
assert.deepEqual([firstUpdates, secondUpdates], [1, 2])
fire(4000)
await respond(2, snapshot(idle, offline))
fire(4000)
fire(6000)
await settle()
assert.equal(requests[3].options.signal.aborted, true)
fire(4000)
unmountSecond()
await settle()
assert.equal(requests[4].options.signal.aborted, true)
assert.equal(timers.size, 0)
assert.deepEqual(store.getSnapshot(), [])

const unmountRemount = store.subscribe(() => {})
assert.equal(requests.length, 6)
await respond(5, snapshot(waiting))
assert.equal(store.getSnapshot()[0].pending, 1)
unmountRemount()
assert.equal(timers.size, 0)
assert.deepEqual(store.getSnapshot(), [])
console.log('  ✓ Shared polling, active/idle cadence, recovery, timeout and last-unmount cleanup')
