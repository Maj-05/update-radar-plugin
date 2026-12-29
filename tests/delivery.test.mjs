import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

test('group delivery, retry and scoped cancellation', async t => {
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
