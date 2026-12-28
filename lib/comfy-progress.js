const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]/g
const BAR = /\b\d{1,3}%\|[^\r\n|]*\|\s*(\d+)\s*\/\s*(\d+)\b/g
const FINISHED = /\bPrompt executed in\b|\bProcessing interrupted\b/i

// Timestamps from /internal/logs/raw are relative to the ComfyUI host timezone.
// Do not correlate them with UTC job timestamps on a remote host of unknown timezone.
const localHosts = new Set(['localhost', '127.0.0.1', '[::1]'])

export function parseSamplingProgress(entries, createdAt, now = Date.now()) {
  if (!Array.isArray(entries) || !Number.isFinite(createdAt) || createdAt <= 0) return null
  let last = null
  for (const entry of entries) {
    const timestamp = Date.parse(entry?.t)
    if (!Number.isFinite(timestamp) || timestamp < createdAt || timestamp > now + 5000 || typeof entry.m !== 'string') continue
    for (const line of entry.m.replace(ANSI, '').split(/[\r\n]+/)) {
      // A queued job may have been submitted before the preceding job finished.
      if (FINISHED.test(line)) last = null
      for (const [, stepText, totalText] of line.matchAll(BAR)) {
        const step = Number(stepText)
        const total = Number(totalText)
        if (Number.isSafeInteger(total) && Number.isSafeInteger(step) && total > 0 && step <= total) {
          last = { step, total, ageSeconds: Math.max(0, Math.floor((now - timestamp) / 1000)) }
        }
      }
    }
  }
  return last
}

function projectJob(item) {
  const id = item?.[1]
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,120}$/.test(id)) return null
  const steps = Object.values(item[2] || {})
    .map((node) => node?.inputs?.steps)
    .filter((n) => Number.isSafeInteger(n) && n > 0)
  return { id, createdAt: item[3]?.create_time, steps }
}

/** Report only safe display fields; never return raw prompts, headers or logs to DSH clients. */
export function makeComfyProgressReader(readJson, { ttlMs = 1200 } = {}) {
  let snapshot

  async function readWorker(backend) {
    let url
    try { url = new URL(backend.url) } catch { /* legacy malformed config */ }
    const label = url?.host || 'ComfyUI'
    const offline = { label, online: false, running: 0, pending: 0, active: [] }
    if (!url) return offline
    let queuePath = '/api/queue'
    let queue
    try {
      queue = await readJson(backend, queuePath)
      if (queue === null) {
        queuePath = '/queue'
        queue = await readJson(backend, queuePath)
      }
      if (!Array.isArray(queue?.queue_running) || !Array.isArray(queue?.queue_pending)) return offline
    } catch { return offline }

    const jobs = queue.queue_running.map(projectJob).filter(Boolean)
    let progress = null
    // ComfyUI has one executor per process. Never associate terminal output when ownership is ambiguous.
    if (queue.queue_running.length === 1 && jobs.length === 1 && localHosts.has(url.hostname)) {
      const job = jobs[0]
      try {
        const createdAt = Number.isFinite(job.createdAt) ? job.createdAt : (await readJson(backend, '/api/jobs/' + encodeURIComponent(job.id)))?.create_time
        const logs = await readJson(backend, '/internal/logs/raw')
        const candidate = parseSamplingProgress(logs?.entries, createdAt)
        if (candidate) {
          const after = await readJson(backend, queuePath)
          if (Array.isArray(after?.queue_running) && Array.isArray(after?.queue_pending)) {
            queue = after
            if (after.queue_running.length === 1 && after.queue_running[0]?.[1] === job.id) progress = candidate
          }
        }
      } catch { /* the queue is still usable on versions without internal logs */ }
    }
    // The pending queue is stored as a heap. Find the first rank without exposing the queued workflow.
    const next = queue.queue_pending.reduce((best, item) => (!best || item?.[0] < best?.[0]) ? item : best, null)
    const nextSteps = projectJob(next)?.steps
    return {
      label,
      online: true,
      running: queue.queue_running.length,
      pending: queue.queue_pending.length,
      active: queue.queue_running.map(projectJob).filter(Boolean).map((job) => ({ id: job.id.slice(0, 8), steps: job.steps, progress })),
      ...(nextSteps?.length ? { nextSteps } : {}),
    }
  }

  return async function readProgress(backends) {
    // Include actual URL and key equality, so a connection edit never reuses the old snapshot.
    if (snapshot && backends.length === snapshot.backends.length && backends.every((b, i) =>
      b.url === snapshot.backends[i].url && b.apiKey === snapshot.backends[i].apiKey) &&
      (!snapshot.doneAt || Date.now() - snapshot.doneAt < ttlMs)) return snapshot.promise

    const entry = { backends, doneAt: 0 }
    entry.promise = Promise.all(backends.map(readWorker)).finally(() => { entry.doneAt = Date.now() })
    snapshot = entry
    return entry.promise
  }
}
