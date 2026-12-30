import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

async function host (t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'radar-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  for (const name of ['apps', 'lib', 'package.json', 'index.js']) {
    fs.cpSync(new URL('../' + name, import.meta.url), path.join(dir, name), { recursive: true })
  }
  const load = name => import(pathToFileURL(path.join(dir, name)))
  globalThis.plugin = class {
    constructor (options) { Object.assign(this, options) }
    reply (text) { return text }
  }
  globalThis.logger = { info () {}, error () {}, warn () {} }
  t.mock.method(globalThis, 'setTimeout', () => null)
  t.mock.method(globalThis, 'setInterval', () => ({}))
  const { apps } = await load('index.js')
  const scheduler = await load('lib/scheduler.mjs')
  t.after(scheduler.stopScheduler)
  const store = await load('lib/store.mjs')
  t.diagnostic(store.storeKind())
  if (process.env.RADAR_TEST_BACKEND) assert.equal(store.storeKind(), process.env.RADAR_TEST_BACKEND)
  function command (group, msg) {
    const radar = new apps.radar()
    radar.e = { group_id: group, msg }
    return radar[radar.rule.find(rule => new RegExp(rule.reg).test(msg)).fnc]()
  }
  return { command, scheduler, store, load }
}

test('group delivery, retry and scoped cancellation', async t => {
  const { command, scheduler, store, load } = await host(t)
  const sent = []
  let fail = true
  globalThis.Bot = {
    pickGroup: group => ({
      async sendMsg (msg) {
        if (group === 1 && fail) throw new Error('mock failure')
        sent.push([group, msg])
      }
    })
  }
  const feed = [{ id: 'old', title: 'history' }]
  const { getSource } = await load('lib/sources.mjs')
  getSource('github').fetch = async () => feed.slice()
  for (const group of [1, 2]) {
    assert.match(await command(group, '#雷达 订阅 demo/project'), /已建立基线/)
  }
  assert.equal(sent.length, 0)
  async function check () {
    for (const sub of store.listSubs()) store.touchSub(sub.id, { nextCheck: 0 })
    await Promise.all([scheduler.tick(), command(1, '#雷达 检查'), scheduler.tick()])
  }
  feed.push({ id: 'new', title: 'release' })
  await check()
  assert.equal(store.listSubs(1)[0].failCount, 1)
  assert.deepEqual(sent, [[2, '【demo/project】更新\nrelease']])
  fail = false
  await check()
  await check()
  assert.deepEqual(sent.map(([group]) => group), [2, 1])

  const id = store.listSubs(1)[0].id
  const cancel = '#雷达 取消 ' + id
  assert.match(await command(2, cancel), /没有找到/)
  await check()
  assert.equal(sent.length, 2, 'rejected cancellation must preserve history')

  if (store.storeKind() === 'sqlite') {
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(path.join(store.DATA_DIR, 'radar.db'))
    try {
      db.exec("CREATE TRIGGER interrupt BEFORE DELETE ON pushed BEGIN SELECT RAISE(ABORT, 'interrupted'); END")
      await assert.rejects(command(1, cancel), /interrupted/)
      db.exec('DROP TRIGGER interrupt')
      assert.equal(store.listSubs(1).length, 1)
      assert.equal(store.filterUnpushed(id, feed).length, 0)
    } finally { db.close() }
  } else {
    const file = path.join(store.DATA_DIR, 'radar.json')
    const before = fs.readFileSync(file, 'utf8')
    const rename = t.mock.method(fs, 'renameSync', () => { throw new Error('interrupted') })
    store.touchSub(id, { nextCheck: 42 })
    assert.equal(rename.mock.callCount(), 1)
    rename.mock.restore()
    assert.equal(fs.readFileSync(file, 'utf8'), before)
    await check()
    assert.equal(sent.length, 2)
    assert.equal(JSON.parse(fs.readFileSync(file)).subs.length, 2)
  }
  assert.match(await command(1, cancel), /已取消/)
  assert.equal(store.listSubs(1).length, 0)
  assert.equal(store.filterUnpushed(id, feed).length, 2)
  assert.equal(store.listSubs(2).length, 1)
})

test('conditional RSS checks commit only after this group accepts delivery', async t => {
  const { command, store } = await host(t)
  const url = 'https://example.invalid/news'
  const date = 'Tue, 15 Nov 1994 12:45:26 GMT'
  const requests = []
  const sent = []
  let fail = true
  globalThis.Bot = {
    pickGroup: group => ({
      async sendMsg (msg) {
        if (fail && group === 1) return false
        sent.push([group, msg])
      }
    })
  }
  const old = '<item><title>old</title></item>'
  const fresh = '<item><title>new</title></item>'
  let xml = '<rss>' + old + '</rss>'
  let status = 200
  let headers = { ETag: 'W/"one"', 'Last-Modified': date }
  t.mock.method(globalThis, 'fetch', async (target, init) => {
    const h = new Headers(init.headers)
    requests.push([target, h.get('if-none-match'), h.get('if-modified-since')])
    return new Response(status === 304 ? null : xml, { status, headers })
  })
  const row = group => store.listSubs(group)[0]
  async function check (group) {
    store.touchSub(row(group).id, { nextCheck: 0 })
    const before = requests.length
    await command(1, '#雷达 检查')
    assert.equal(requests.length, before + 1)
    return requests.at(-1)
  }
  for (const group of [1, 2]) {
    assert.match(await command(group, '#雷达 订阅 ' + url), /已建立基线/)
    assert.deepEqual(requests.at(-1), [url, null, null])
  }
  status = 304
  headers = { ETag: '"same"' }
  assert.deepEqual(await check(1), [url, 'W/"one"', date])
  assert.equal(row(1).failCount, 0)
  assert.deepEqual(store.filterUnpushed(row(1).id, [{ id: 'old' }]), [])
  assert.deepEqual(sent, [])

  status = 200
  xml = '<rss>' + old + fresh + '</rss>'
  headers = { ETag: '"two"' }
  assert.deepEqual(await check(1), [url, '"same"', date])
  assert.equal(row(1).failCount, 1)
  assert.deepEqual(await check(2), [url, 'W/"one"', date])
  fail = false
  assert.deepEqual(await check(1), [url, '"same"', date])
  assert.deepEqual(sent.map(([g]) => g), [2, 1])
  assert.ok(sent.every(([, msg]) => msg.includes('new') && !msg.includes('old')))
  status = 503
  headers = { ETag: '"error"' }
  assert.deepEqual(await check(1), [url, '"two"', null])
  assert.equal(row(1).failCount, 1)
  status = 304
  headers = {}
  assert.deepEqual(await check(1), [url, '"two"', null])
  assert.equal(row(1).failCount, 0)
  status = 200
  headers = { 'Last-Modified': date, ETag: 'invalid' }
  await check(1)
  headers = {}
  assert.deepEqual(await check(1), [url, null, date])
  status = 304
  assert.deepEqual(await check(1), [url, null, null])
  assert.equal(row(1).failCount, 1)
  assert.equal(sent.length, 2)
})

test('bad first responses cannot create a baseline; validators survive reload and stay on origin', async t => {
  const { command, store } = await host(t)
  const url = 'https://example.invalid/feed'
  const feed = '<feed><entry><title>history</title></entry></feed>'
  const sequence = [
    [304, null], [200, '<html>offline</html>'], [200, feed],
    [302, null], [200, feed, true], [200, feed]
  ]
  const requests = []
  t.mock.method(globalThis, 'fetch', async (_, init) => {
    requests.push([init.redirect, new Headers(init.headers).get('if-none-match')])
    const [status, body, redirected] = sequence.shift()
    const response = new Response(body, { status, headers: { ETag: '"ok"' } })
    if (redirected) Object.defineProperty(response, 'redirected', { value: true })
    return response
  })
  const row = () => store.listSubs(1)[0]
  async function check () {
    store.touchSub(row().id, { nextCheck: 0 })
    await command(1, '#雷达 检查')
  }
  await command(1, '#雷达 订阅 ' + url)
  assert.equal(row().lastCheck, 0)
  await check()
  assert.equal(row().failCount, 2)
  assert.equal(row().lastCheck, 0)
  await check()
  assert.equal(row().failCount, 0)
  assert.deepEqual(requests, Array(3).fill(['follow', null]))
  const reopened = await import(pathToFileURL(path.resolve(store.DATA_DIR, '../../lib/store.mjs')).href + '?reload')
  await reopened.initStore()
  assert.equal(reopened.readValidators(row()).etag, '"ok"')
  assert.equal(reopened.readValidators({ ...row(), target: url + '2' }), null)
  await check()
  await check()
  assert.deepEqual(requests.slice(3), [['manual', '"ok"'], ['follow', null], ['follow', null]])
  assert.equal(row().failCount, 0)
  const removed = row()
  await command(1, '#雷达 取消 ' + removed.id)
  assert.equal(store.readValidators(removed), null)
})
