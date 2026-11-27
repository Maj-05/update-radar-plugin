// 完整流程模拟：订阅 → 首轮基线 → 上游新增 → 推送消息内容
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const mod = (rel) => import(pathToFileURL(path.join(ROOT, rel)).href)

globalThis.logger = { info: () => {}, warn: () => {}, error: (...a) => console.log('[ERR]', ...a) }

let pass = 0, fail = 0
const ok = (c, n, e) => { if (c) { pass++; console.log('  PASS ' + n) } else { fail++; console.log('  FAIL ' + n + (e !== undefined ? ' => ' + e : '')) } }

const storeMod = await mod('lib/store.mjs')
const schMod = await mod('lib/scheduler.mjs')
const { SOURCES } = await mod('lib/sources.mjs')

await storeMod.initStore()

// 模拟一个"上游版本控制"：fetcher 返回当前 release 列表
let upstreamReleases = [
  { id: 'r1', title: 'v1.0.0', desc: 'first', url: 'https://u/1', time: 1000 }
]
SOURCES.push({
  id: 'sim',
  name: 'Sim',
  match: () => false,
  fetch: async () => upstreamReleases.slice()
})

console.log('[FLOW] 1. 群 g777 订阅 sim 源')
const sub = storeMod.addSub({ groupId: 'g777', kind: 'sim', target: 'sim-repo', interval: 60 })
ok(sub.id > 0, '订阅创建')

console.log('[FLOW] 2. 首轮检查（建立基线，不该推送）')
const pushedMsgs = []
schMod.setOnItems(async (s, items) => { pushedMsgs.push({ group: s.groupId, items: items.map(x => x.title) }) })
const r1 = await schMod.checkOne(storeMod.listSubs('g777')[0], Math.floor(Date.now() / 1000))
ok(r1.first === true, '首轮标记 baseline')
ok(pushedMsgs.length === 0, '首轮无推送')

console.log('[FLOW] 3. 上游发布 v1.1.0 新版本')
upstreamReleases = [
  { id: 'r2', title: 'v1.1.0', desc: 'new feature', url: 'https://u/2', time: 2000 },
  { id: 'r1', title: 'v1.0.0', desc: 'first', url: 'https://u/1', time: 1000 }
]
const r2 = await schMod.checkOne(storeMod.listSubs('g777')[0], Math.floor(Date.now() / 1000) + 1)
ok(r2.pushed === 1, '增量推进 1 条', r2.pushed)
ok(pushedMsgs.length === 1, '推送回调触发')
ok(pushedMsgs[0] && pushedMsgs[0].group === 'g777', '推送到正确的群', JSON.stringify(pushedMsgs[0]))
ok(pushedMsgs[0].items[0] === 'v1.1.0', '推送的是新版本 v1.1.0')

console.log('[FLOW] 4. 再次检查（无变化，不该重复推送）')
const r3 = await schMod.checkOne(storeMod.listSubs('g777')[0], Math.floor(Date.now() / 1000) + 2)
ok(r3.pushed === 0, '无新内容不重复推送', r3.pushed)
ok(pushedMsgs.length === 1, '推送次数仍为 1')

console.log('[FLOW] 5. 另一群 g888 独立订阅（互不影响）')
const sub2 = storeMod.addSub({ groupId: 'g888', kind: 'sim', target: 'sim-repo', interval: 60 })
const r4 = await schMod.checkOne(storeMod.listSubs('g888')[0], Math.floor(Date.now() / 1000) + 3)
ok(r4.first === true, 'g888 首轮也是 baseline（独立去重）')
ok(pushedMsgs.length === 1, 'g888 首轮不推送')

// 消息格式模拟（复用 apps/radar.js 的 pushItemsToGroup 格式）
console.log('[FLOW] 6. 推送消息格式')
const fmt = (label, items) => items.map(it => {
  const t = it.time ? new Date(it.time * 1000).toLocaleString('zh-CN', { hour12: false }) : ''
  return ['【' + label + '】更新', it.title, it.desc ? it.desc.slice(0, 120) : '', t, it.url].filter(Boolean).join('\n')
}).join('\n\n---\n\n')
const sample = fmt('sim-repo', [{ id: 'r2', title: 'v1.1.0', desc: 'new feature', url: 'https://u/2', time: 2000 }])
ok(sample.includes('【sim-repo】更新'), '消息含标题头')
ok(sample.includes('v1.1.0'), '消息含版本号')
ok(sample.includes('https://u/2'), '消息含链接')
console.log('  --- 示例消息 ---')
console.log(sample.split('\n').map(l => '  | ' + l).join('\n'))

// 清理
storeMod.removeSub('g777', sub.id)
storeMod.removeSub('g888', sub2.id)

console.log('')
console.log('========== FLOW RESULT: ' + pass + ' passed / ' + fail + ' failed ==========')
process.exit(fail > 0 ? 1 : 0)
