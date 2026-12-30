import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

// 更新雷达 · 持久化层
// 双后端：宿主有 better-sqlite3 / node:sqlite 用 SQLite，否则降级 JSON 文件（零原生依赖）
// 结构：subs=[订阅], pushed={subKey:[已推itemId]} 用于去重

export const DATA_DIR = path.resolve(__dirname, '..', 'resources', 'store')
const JSON_FILE = path.join(DATA_DIR, 'radar.json')
const SQLITE_FILE = path.join(DATA_DIR, 'radar.db')

const MAX_PUSHED_KEEP = 200
const STATE_VERSION = 1

let state = null
let dirty = false

function emptyState () {
  return { version: STATE_VERSION, subs: [], pushed: {}, seq: 0 }
}

function nowSec () {
  return Math.floor(Date.now() / 1000)
}

function logErr (msg) {
  if (logger && logger.error) logger.error(msg)
}

// ---- JSON 后端 ----
function jsonLoad () {
  fs.mkdirSync(DATA_DIR, { recursive: true })
  if (!fs.existsSync(JSON_FILE)) return emptyState()
  try {
    const raw = JSON.parse(fs.readFileSync(JSON_FILE, 'utf8'))
    if (!raw || typeof raw !== 'object') return emptyState()
    if (!Array.isArray(raw.subs)) raw.subs = []
    if (!raw.pushed || typeof raw.pushed !== 'object') raw.pushed = {}
    if (typeof raw.seq !== 'number') raw.seq = 0
    return raw
  } catch (e) {
    logErr('[radar] JSON 载入失败: ' + e.message)
    return emptyState()
  }
}

function jsonSave () {
  if (!dirty) return
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true })
    const tmp = JSON_FILE + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(state), 'utf8')
    fs.renameSync(tmp, JSON_FILE)
    dirty = false
  } catch (e) {
    logErr('[radar] JSON 保存失败: ' + e.message)
  }
}

// ---- SQLite 后端（可选，失败自动忽略） ----
let sqliteDb = null

async function tryOpenSqlite () {
  const makers = [
    { id: 'better-sqlite3', make: (m) => new m(SQLITE_FILE) },
    { id: 'node:sqlite', make: (m) => new m.DatabaseSync(SQLITE_FILE) }
  ]
  for (const c of makers) {
    try {
      const m = await import(c.id)
      const db = c.make(m.default || m)
      db.exec('CREATE TABLE IF NOT EXISTS subs (id INTEGER PRIMARY KEY AUTOINCREMENT, groupId TEXT, kind TEXT, target TEXT, label TEXT, interval INTEGER, lastCheck INTEGER, failCount INTEGER, nextCheck INTEGER, createdAt INTEGER)')
      db.exec('CREATE TABLE IF NOT EXISTS pushed (subKey TEXT, itemId TEXT, PRIMARY KEY(subKey, itemId))')
      db.exec('CREATE TABLE IF NOT EXISTS rss_validators (subId INTEGER PRIMARY KEY, target TEXT, etag TEXT, modified TEXT)')
      sqliteDb = db
      return db
    } catch (e) { /* 尝试下一个 */ }
  }
  return null
}

function sqlRun (sql, params) {
  if (!sqliteDb) return null
  try { return sqliteDb.prepare(sql).all(...(params || [])) } catch (e) { logErr('[radar] sql: ' + e.message); return null }
}

function sqlGet (sql, params) {
  const rows = sqlRun(sql, params)
  return rows && rows.length ? rows[0] : null
}

// ---- 统一对外 API ----
export async function initStore () {
  if (state || sqliteDb) return state
  fs.mkdirSync(DATA_DIR, { recursive: true })
  const db = await tryOpenSqlite()
  if (db) return state
  state = jsonLoad()
  return state
}

export function storeKind () {
  return sqliteDb ? 'sqlite' : 'json'
}

export function getSub (id) {
  if (sqliteDb) return sqlGet('SELECT * FROM subs WHERE id = ?', [Number(id)])
  return state?.subs.find(s => s.id === Number(id))
}

export function listSubs (groupId) {
  if (sqliteDb) {
    const sql = groupId ? 'SELECT * FROM subs WHERE groupId = ? ORDER BY id' : 'SELECT * FROM subs ORDER BY id'
    return sqlRun(sql, groupId ? [String(groupId)] : []) || []
  }
  const subs = state ? state.subs : []
  return groupId ? subs.filter(s => String(s.groupId) === String(groupId)) : subs.slice()
}

export function addSub (sub) {
  const createdAt = nowSec()
  const base = {
    groupId: String(sub.groupId),
    kind: sub.kind,
    target: sub.target,
    label: sub.label || sub.target,
    interval: Number(sub.interval) || 600,
    lastCheck: 0,
    failCount: 0,
    nextCheck: 0,
    createdAt
  }
  if (sqliteDb) {
    sqliteDb.prepare('INSERT INTO subs (groupId, kind, target, label, interval, lastCheck, failCount, nextCheck, createdAt) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(base.groupId, base.kind, base.target, base.label, base.interval, 0, 0, 0, createdAt)
    return sqlGet('SELECT * FROM subs ORDER BY id DESC LIMIT 1')
  }
  state.seq = (state.seq || 0) + 1
  const row = Object.assign({ id: state.seq }, base)
  state.subs.push(row)
  dirty = true
  jsonSave()
  return row
}

export function removeSub (groupId, id) {
  if (sqliteDb) {
    // 仅在本群订阅确实被删除时清理去重记录，两项变更一起提交。
    sqliteDb.exec('BEGIN IMMEDIATE')
    try {
      const { changes } = sqliteDb.prepare('DELETE FROM subs WHERE id = ? AND groupId = ?')
        .run(Number(id), String(groupId))
      if (changes) {
        sqliteDb.prepare('DELETE FROM rss_validators WHERE subId = ?').run(Number(id))
        sqliteDb.prepare('DELETE FROM pushed WHERE subKey = ?').run(String(Number(id)))
      }
      sqliteDb.exec('COMMIT')
      return changes > 0
    } catch (e) {
      if (sqliteDb.isTransaction !== false && sqliteDb.inTransaction !== false) sqliteDb.exec('ROLLBACK')
      throw e
    }
  }
  const idx = state.subs.findIndex(s => s.id === Number(id) && String(s.groupId) === String(groupId))
  if (idx < 0) return false
  state.subs.splice(idx, 1)
  delete state.pushed[String(id)]
  dirty = true
  jsonSave()
  return true
}

export function touchSub (id, patch) {
  if (sqliteDb) {
    const cur = sqlGet('SELECT * FROM subs WHERE id = ?', [Number(id)])
    if (!cur) return null
    const next = Object.assign({}, cur, patch)
    sqliteDb.prepare('UPDATE subs SET lastCheck=?, failCount=?, nextCheck=? WHERE id=?')
      .run(next.lastCheck || 0, next.failCount || 0, next.nextCheck || 0, Number(id))
    return next
  }
  const row = state.subs.find(s => s.id === Number(id))
  if (!row) return null
  Object.assign(row, patch)
  dirty = true
  jsonSave()
  return row
}

/** 批量过滤：返回 items 中尚未推送过的（按 itemId 去重） */
export function filterUnpushed (subKey, items) {
  const key = String(subKey)
  if (sqliteDb) {
    const rows = sqlRun('SELECT itemId FROM pushed WHERE subKey = ?', [key]) || []
    const seen = new Set(rows.map(r => String(r.itemId)))
    return items.filter(it => !seen.has(String(it.id)))
  }
  const seen = new Set((state.pushed[key] || []).map(String))
  return items.filter(it => !seen.has(String(it.id)))
}

export function markPushed (subKey, itemIds) {
  const key = String(subKey)
  const ids = (itemIds || []).map(String)
  if (!ids.length) return
  if (sqliteDb) {
    const stmt = sqliteDb.prepare('INSERT OR IGNORE INTO pushed (subKey, itemId) VALUES (?,?)')
    for (const id of ids) stmt.run(key, id)
    return
  }
  const arr = state.pushed[key] || []
  for (const id of ids) if (!arr.includes(id)) arr.push(id)
  if (arr.length > MAX_PUSHED_KEEP) arr.splice(0, arr.length - MAX_PUSHED_KEEP)
  state.pushed[key] = arr
  dirty = true
  jsonSave()
}

// 每个订阅分别确认，避免同一源在其他群推送成功后跳过本群重试。
export function readValidators (sub) {
  const saved = sqliteDb
    ? sqlGet('SELECT * FROM rss_validators WHERE subId = ?', [sub.id])
    : getSub(sub.id)?.validators
  return saved?.target === sub.target ? saved : null
}

export function saveValidators (sub, validators) {
  const { etag, modified } = validators
  if (sqliteDb) {
    if (!etag && !modified) {
      sqliteDb.prepare('DELETE FROM rss_validators WHERE subId = ?').run(sub.id)
    } else {
      sqliteDb.prepare('INSERT OR REPLACE INTO rss_validators (subId, target, etag, modified) VALUES (?, ?, ?, ?)')
        .run(sub.id, sub.target, etag || null, modified || null)
    }
    return
  }
  const row = getSub(sub.id)
  if (!row) return
  if (etag || modified) row.validators = { target: sub.target, etag, modified }
  else delete row.validators
  dirty = true
  jsonSave()
}

export function resetPushed (subKey) {
  saveValidators({ id: Number(subKey) }, {})
  const key = String(subKey)
  if (sqliteDb) {
    sqliteDb.prepare('DELETE FROM pushed WHERE subKey = ?').run(key)
    return
  }
  delete state.pushed[key]
  dirty = true
  jsonSave()
}


