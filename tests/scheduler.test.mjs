import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

async function fixture (t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'radar-clock-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  fs.cpSync(new URL('../lib', import.meta.url), path.join(dir, 'lib'), { recursive: true })
  const load = name => import(pathToFileURL(path.join(dir, 'lib', name + '.mjs')))
  const s = await load('scheduler')
  const db = await load('store')
  const { SOURCES } = await load('sources')
  const timers = new Map()
  for (const type of ['Timeout', 'Interval']) {
    t.mock.method(globalThis, 'set' + type, (fn, ms) => {
      const handle = {}
      timers.set(handle, { fn, ms })
      return handle
    })
    t.mock.method(globalThis, 'clear' + type, handle => timers.delete(handle))
  }
  t.after(s.stopScheduler)
  const calls = []
  const sent = []
  let release
  const gate = new Promise(resolve => { release = resolve })
  SOURCES.push({ id: 'mock', async fetch (target) {
    calls.push(target)
    await gate
    return [{ id: 'update' }]
  } })
  s.setOnItems(sub => sent.push(sub.groupId))
  function add (groupId, nextCheck = 0) {
    const sub = db.addSub({ groupId, kind: 'mock', target: groupId, interval: 600 })
    db.touchSub(sub.id, { lastCheck: 1, nextCheck })
    return sub.id
  }
  return { s, db, timers, add, calls, sent, release }
}

test('concurrent starts install one pair of timers', async t => {
  const { s, timers } = await fixture(t)
  await Promise.all([s.startScheduler(), s.startScheduler()])
  assert.deepEqual([...timers.values()].map(x => x.ms).sort((a,b) => a-b), [5000, 30000])
})

test('stop during initialization prevents late start', async t => {
  const { s, timers } = await fixture(t)
  const starting = s.startScheduler()
  s.stopScheduler()
  await starting
  assert.equal(timers.size, 0)
  assert.equal(s.schedulerStats().started, false)
})

test('stop clears warmup and interval, restart works', async t => {
  const { s, timers } = await fixture(t)
  await s.startScheduler()
  s.stopScheduler()
  assert.equal(timers.size, 0)
  await s.startScheduler()
  assert.equal(timers.size, 2)
})

test('overlap when more subscriptions become due stays within three workers', async t => {
  const { s, db, add, calls, release, sent } = await fixture(t)
  await s.startScheduler()
  const later = ['a','b','c'].map(g => add(g, 4000000000))
  for (const g of ['d','e','f']) add(g)
  const first = s.tick()
  for (const id of later) db.touchSub(id, { nextCheck: 0 })
  const second = s.tick()
  const peak = calls.length
  release()
  await Promise.all([first, second])
  assert.equal(peak, 3)
  assert.equal(new Set(sent).size, 6)
  assert.equal(calls.length, 6)
})

test('stop discards pending fetches and queue, manual tick still works', async t => {
  const { s, add, calls, release, sent } = await fixture(t)
  await s.startScheduler()
  for (const g of ['a','b','c','d']) add(g)
  const job = s.tick()
  s.stopScheduler()
  release()
  await job
  assert.deepEqual(sent, [])
  assert.equal(calls.length, 3)
  await s.tick()
  assert.equal(sent.length, 4)
})

test('cancel while fetching or queued does not deliver or restore history', async t => {
  const { s, db, add, calls, release, sent } = await fixture(t)
  await s.startScheduler()
  const ids = ['a','b','c','d'].map(g => add(g))
  const job = s.tick()
  db.removeSub('a', ids[0])
  db.removeSub('d', ids[3])
  release()
  await job
  assert.deepEqual(sent.sort(), ['b','c'])
  assert.equal(calls.length, 3)
  assert.equal(db.filterUnpushed(ids[0], [{ id: 'update' }]).length, 1)
})

test('cancel after handoff does not recreate delivery records', async t => {
  const { s, db, add, release } = await fixture(t)
  await s.startScheduler()
  const id = add('a')
  let handedOff = false
  s.setOnItems(async () => {
    handedOff = true
    db.removeSub('a', id)
  })
  release()
  await s.tick()
  assert.equal(handedOff, true)
  assert.equal(db.filterUnpushed(id, [{ id: 'update' }]).length, 1)
})
