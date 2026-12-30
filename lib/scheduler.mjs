import { getSource } from './sources.mjs'
import {
  initStore, storeKind, listSubs, getSub, touchSub,
  filterUnpushed, markPushed, readValidators, saveValidators
} from './store.mjs'

/**
 * 调度器
 * - 每 TICK 秒扫描一遍到期订阅（nextCheck <= now），并发受限地拉取
 * - 新内容（未推送过的）回调 onItems(sub, items)
 * - 失败指数退避：failCount 1→2min, 2→5min, 3→15min, >=4→1h
 * - 首轮不推送历史（标记已读），避免订阅时刷屏
 */

const TICK = 30
const CONCURRENCY = 3
const BACKOFF = [0, 120, 300, 900, 3600]

let timer = null
let running = false
let started = false
let onItemsCb = null
let stats = { lastRun: 0, checked: 0, pushed: 0, failed: 0 }

export function setOnItems (fn) {
  onItemsCb = fn
}

export function schedulerStats () {
  return { running, started, kind: storeKind(), ...stats }
}

let warmup = null
let generation = 0
let initializing = null

export async function startScheduler () {
  if (started) return
  const current = generation
  if (!initializing) initializing = initStore().finally(() => { initializing = null })
  await initializing
  if (current !== generation || started) return
  started = true
  running = true
  const scan = () => {
    if (current === generation) tick().catch(() => {})
  }
  timer = setInterval(scan, TICK * 1000)
  if (timer.unref) timer.unref()
  warmup = setTimeout(scan, 5000)
  if (warmup.unref) warmup.unref()
}

export function stopScheduler () {
  generation++
  rescan = false
  clearInterval(timer)
  clearTimeout(warmup)
  timer = warmup = null
  running = false
  started = false
}

// 重叠请求共用一组 worker，结束后再扫描期间新到期的订阅。
let active = null
let rescan = false
export function tick () {
  if (active) {
    rescan = true
    return active
  }
  active = drain()
  return active
}

async function drain () {
  try {
    do {
      rescan = false
      await scanDue(generation)
    } while (rescan)
  } finally {
    active = null
  }
}

async function scanDue (current) {
  const now = Math.floor(Date.now() / 1000)
  const all = listSubs()
  const due = all.filter(s => Number(s.nextCheck || 0) <= now)
  if (!due.length) return

  stats.lastRun = now
  const queue = due.slice()
  const workers = []
  for (let i = 0; i < CONCURRENCY; i++) workers.push(worker(queue, now, current))
  await Promise.all(workers)
}

async function worker (queue, now, current) {
  while (queue.length && current === generation) {
    const sub = getSub(queue.shift().id)
    if (!sub || sub.nextCheck > now) continue
    try {
      await checkOne(sub, now)
    } catch (e) {
      // 单项异常不影响其他
    }
  }
}

const inFlight = new Map()
export function checkOne (sub, now) {
  if (inFlight.has(sub.id)) return inFlight.get(sub.id)
  const job = checkSubscription(sub, now, generation).finally(() => inFlight.delete(sub.id))
  inFlight.set(sub.id, job)
  return job
}

async function checkSubscription (sub, now, current) {
  const cancelled = () => current !== generation || !getSub(sub.id)
  const skipped = { ok: false, reason: 'cancelled' }
  const src = getSource(sub.kind)
  if (!src) {
    touchSub(sub.id, { lastCheck: now, nextCheck: now + 3600, failCount: 0 })
    return { ok: false, reason: 'unknown-source' }
  }
  const first = Number(sub.lastCheck || 0) === 0
  try {
    const context = {}
    if (!first && sub.kind === 'rss') context.previous = readValidators(sub)
    const items = await src.fetch(sub.target, context)
    if (cancelled()) return skipped
    const fresh = filterUnpushed(sub.id, items)
    if (fresh.length && !first) {
      if (!onItemsCb) throw new Error('推送回调未就绪')
      await onItemsCb(sub, fresh.sort((a,b) => (a.time || 0) - (b.time || 0)))
      // 已交给宿主的发送无法撤回。成功后仍去重，但不能重建已取消订阅的记录。
      if (!getSub(sub.id)) return skipped
    }
    markPushed(sub.id, fresh.map(item => item.id))
    touchSub(sub.id, {lastCheck: now, failCount: 0, nextCheck: now + (Number(sub.interval) || 600)})
    // 仅在基线或推送及历史记录成功后提交，失败仍使用旧验证标记。
    const { previous, next } = context
    if (next && ((next.etag ?? null) !== (previous?.etag ?? null) ||
        (next.modified ?? null) !== (previous?.modified ?? null))) {
      saveValidators(sub, next)
    }
    stats.checked++
    const pushed = first ? 0 : fresh.length
    stats.pushed += pushed
    return {ok: true, pushed, first}
  } catch (e) {
    if (cancelled()) return skipped
    const failCount = Number(sub.failCount || 0) + 1
    const delay = BACKOFF[Math.min(failCount, BACKOFF.length - 1)] || 3600
    touchSub(sub.id, { lastCheck: sub.lastCheck || 0, failCount, nextCheck: now + delay })
    stats.failed++
    return { ok: false, reason: e.message, failCount, nextDelay: delay }
  }
}
