// 端到端功能验证（不依赖 Yunzai 运行时）
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const mod = (rel) => import(pathToFileURL(path.join(ROOT, rel)).href)

globalThis.logger = {
  info: (...a) => console.log('[INFO]', ...a),
  warn: (...a) => console.log('[WARN]', ...a),
  error: (...a) => console.log('[ERROR]', ...a)
}

let pass = 0
let fail = 0
function ok (cond, name, extra) {
  if (cond) { pass++; console.log('  PASS ' + name) } else { fail++; console.log('  FAIL ' + name + (extra !== undefined ? ' => ' + extra : '')) }
}

// ---------- 1. RSS 解析 ----------
console.log('')
console.log('[1] RSS/Atom parsing')
const { parseRss, detectSource, SOURCES } = await mod('lib/sources.mjs')

const rssXml = '<?xml version="1.0"?><rss><channel>' +
  '<item><title>Release 1.0</title><link>https://x.com/a</link><guid>g1</guid>' +
  '<description>desc one</description><pubDate>Mon, 25 Nov 2026 10:00:00 GMT</pubDate></item>' +
  '<item><title>Release 1.1</title><link>https://x.com/b</link><guid>g2</guid>' +
  '<description><![CDATA[<b>rich</b> text]]></description><pubDate>Tue, 26 Nov 2026 10:00:00 GMT</pubDate></item>' +
  '</channel></rss>'
const items = parseRss(rssXml)
ok(items.length === 2, 'parse 2 items', items.length)
ok(items[0].id === 'g1' && items[0].title === 'Release 1.0', 'id/title ok', items[0].title)
ok(items[1].desc === 'rich text', 'CDATA + tag strip ok', items[1].desc)
ok(items[0].time > 0, 'pubDate parsed', items[0].time)

const atomXml = '<feed xmlns="http://www.w3.org/2005/Atom"><entry>' +
  '<title>Atom entry</title><id>a1</id><link href="https://y.com/1"/>' +
  '<summary>summary text</summary><updated>2026-11-27T10:00:00Z</updated></entry></feed>'
const atomItems = parseRss(atomXml)
ok(atomItems.length === 1 && atomItems[0].url === 'https://y.com/1', 'atom parsed', atomItems.length)

// ---------- 2. detect source ----------
console.log('')
console.log('[2] source detection')
ok(detectSource('Maj-05/r1999-plugin')?.kind === 'github', 'github owner/repo')
ok(detectSource('https://example.com/feed.xml')?.kind === 'rss', 'https url => rss')
ok(detectSource('rss:https://a.com/rss')?.kind === 'rss', 'rss: prefix')
ok(detectSource('') === null, 'empty => null')

// ---------- 3. store CRUD ----------
console.log('')
console.log('[3] store: subscribe CRUD + dedup')
const storeMod = await mod('lib/store.mjs')
console.log('  DATA_DIR = ' + storeMod.DATA_DIR)
await storeMod.initStore()
const sub1 = storeMod.addSub({ groupId: 'g1001', kind: 'github', target: 'Maj-05/r1999-plugin', interval: 60 })
ok(sub1 && sub1.id > 0, 'addSub returns row', JSON.stringify(sub1))
ok(storeMod.listSubs('g1001').length === 1, 'list by group = 1')
ok(storeMod.listSubs('g9999').length === 0, 'other group = 0')

const sub2 = storeMod.addSub({ groupId: 'g1001', kind: 'rss', target: 'https://a.com/feed', interval: 60 })
ok(storeMod.listSubs('g1001').length === 2, 'after second add = 2', sub2.id)

const fakeItems = [{ id: 'x1' }, { id: 'x2' }, { id: 'x1' }]
const un1 = storeMod.filterUnpushed(sub1.id, fakeItems)
ok(un1.length === 3, 'before mark: 3 fresh', un1.length)
storeMod.markPushed(sub1.id, ['x1', 'x2'])
const un2 = storeMod.filterUnpushed(sub1.id, fakeItems)
ok(un2.length === 0, 'after mark: 0 (all pushed)', un2.length)
const un3 = storeMod.filterUnpushed(sub1.id, [{ id: 'x3' }])
ok(un3.length === 1, 'new id detected', un3.length)

storeMod.touchSub(sub1.id, { lastCheck: 12345, failCount: 2, nextCheck: 99999 })
const t1 = storeMod.listSubs('g1001').find(s => s.id === sub1.id)
ok(t1 && t1.lastCheck === 12345 && t1.failCount === 2, 'touchSub applied', t1 && t1.failCount)

ok(storeMod.removeSub('g1001', sub2.id) === true, 'removeSub ok')
ok(storeMod.listSubs('g1001').length === 1, 'after remove = 1')
ok(storeMod.removeSub('g1001', 99999) === false, 'remove missing = false')

// ---------- 4. scheduler checkOne ----------
console.log('')
console.log('[4] scheduler checkOne (first-run baseline + dedup + backoff)')
const schMod = await mod('lib/scheduler.mjs')
const pushed = []
schMod.setOnItems((sub, its) => { pushed.push({ subId: sub.id, n: its.length }) })

SOURCES.push({
  id: 'fake',
  name: 'Fake',
  match: () => false,
  fetch: async () => [
    { id: 'n1', title: 'T1', desc: '', url: 'u1', time: 1000 },
    { id: 'n2', title: 'T2', desc: '', url: 'u2', time: 2000 }
  ]
})
const fakeSub = storeMod.addSub({ groupId: 'g1001', kind: 'fake', target: 'whatever', interval: 60 })
const now = Math.floor(Date.now() / 1000)

const r1 = await schMod.checkOne(fakeSub, now)
ok(r1.first === true && r1.pushed === 0, 'first run marks baseline, no push', JSON.stringify(r1))
ok(pushed.length === 0, 'no push callback on first run')

await schMod.checkOne(fakeSub, now + 1)
SOURCES[SOURCES.length - 1].fetch = async () => [
  { id: 'n1', title: 'T1', desc: '', url: 'u1', time: 1000 },
  { id: 'n2', title: 'T2', desc: '', url: 'u2', time: 2000 },
  { id: 'n3', title: 'T3', desc: '', url: 'u3', time: 3000 }
]
const subRefreshed = storeMod.listSubs('g1001').find(s => s.id === fakeSub.id)
const r2 = await schMod.checkOne(subRefreshed, now + 2)
ok(r2.pushed === 1, 'incremental: exactly 1 new', JSON.stringify(r2))
ok(pushed.length === 1 && pushed[0].n === 1, 'push callback fired once with 1 item')

SOURCES[SOURCES.length - 1].fetch = async () => { throw new Error('boom') }
const sub2b = storeMod.listSubs('g1001').find(s => s.id === fakeSub.id)
const r3 = await schMod.checkOne(sub2b, now + 3)
ok(r3.ok === false && r3.failCount === 1, 'failCount +1', r3.failCount)
ok(r3.nextDelay === 120, 'first backoff = 120s', r3.nextDelay)

// ---------- 5. cleanup ----------
console.log('')
console.log('[5] cleanup test data')
storeMod.removeSub('g1001', fakeSub.id)
storeMod.removeSub('g1001', sub1.id)
ok(storeMod.listSubs('g1001').length === 0, 'test subs cleaned')

console.log('')
console.log('========== RESULT: ' + pass + ' passed / ' + fail + ' failed ==========')
if (fail > 0) process.exit(1)
