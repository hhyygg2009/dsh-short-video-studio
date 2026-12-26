import { createHash } from 'node:crypto'

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]'])

/** Extra workers are unauthenticated local origins, never destinations for the primary key. */
export function normalizeAdditionalComfyUrls(value, primary) {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new Error('additionalComfyUrls 必须是地址数组')
  const seen = new Set([workerKey(primary)])
  return value.flatMap((raw) => {
    let url
    try { if (typeof raw === 'string') url = new URL(raw.trim()) } catch { /* invalid URL */ }
    if (!url || !['http:', 'https:'].includes(url.protocol) || !LOOPBACK.has(url.hostname) ||
        url.username || url.password || url.search || url.hash || url.pathname !== '/') {
      throw new Error('additionalComfyUrls 只接受本机 HTTP(S) 服务地址，例如 http://127.0.0.1:8181（不含路径、凭据或查询参数）')
    }
    const key = workerKey(url.origin)
    if (seen.has(key)) return []
    seen.add(key)
    return [url.origin]
  })
}

function workerKey(value) {
  try {
    const url = new URL(value)
    if (LOOPBACK.has(url.hostname) && url.pathname === '/' && !url.search && !url.hash) {
      return `${url.protocol}//loopback:${url.port || (url.protocol === 'https:' ? '443' : '80')}`
    }
  } catch { /* legacy baseUrl */ }
  return value
}

export function comfyBackends(cfg) {
  const create = (url, apiKey, primary) => ({
    url, apiKey, primary,
    id: createHash('sha256').update(workerKey(url)).digest('hex'),
  })
  return [create(cfg.baseUrl, cfg.apiKey, true),
    ...normalizeAdditionalComfyUrls(cfg.additionalComfyUrls, cfg.baseUrl).map((url) => create(url, '', false))]
}

/** Pick once per operation. A reservation covers uploads, queue/prompt and all downloads. */
export class ComfyPool {
  #active = new Map()
  #last = ''

  async reserve(backends, { affinity, probe, signal } = {}) {
    signal?.throwIfAborted()
    const candidates = affinity ? backends.filter((b) => b.id === affinity) : backends
    if (!candidates.length) throw new Error('comfy-backend-affinity: 源素材所属 ComfyUI 实例已不在配置中；不会切到其他实例读取服务端 latent')
    // Preserve the single-endpoint contract: no extra /queue request when there is no pool.
    const results = backends.length === 1
      ? candidates.map((backend) => ({ backend, load: 0 }))
      : await Promise.all(candidates.map(async (backend) => ({ backend, ...await probe(backend) })))
    signal?.throwIfAborted()
    const available = results.filter((r) => Number.isFinite(r.load))
    if (!available.length) {
      const detail = results.map((r) => `${r.backend.url}: ${r.reason || '不可用'}`).join('；')
      throw new Error(`${affinity ? 'comfy-backend-affinity: 源实例不可用，不会换卡续接' : 'comfy-no-worker: 无可用 ComfyUI 实例'}（${detail}）`)
    }
    const previous = backends.findIndex((b) => b.id === this.#last)
    const rotation = (b) => (backends.indexOf(b) - previous - 1 + backends.length) % backends.length
    const score = (r) => Math.max(r.load, this.#active.get(r.backend.id) || 0)
    available.sort((a, b) => score(a) - score(b) || rotation(a.backend) - rotation(b.backend))
    const backend = available[0].backend
    this.#last = backend.id
    this.#active.set(backend.id, (this.#active.get(backend.id) || 0) + 1)
    let released = false
    return { backend, release: () => {
      if (released) return
      released = true
      const count = this.#active.get(backend.id) - 1
      if (count) this.#active.set(backend.id, count)
      else this.#active.delete(backend.id)
    } }
  }
}
