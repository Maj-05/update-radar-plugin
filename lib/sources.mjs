import { httpJson, httpText, loadConfig } from './http.mjs'

/**
 * 源类型注册表
 * 每个源实现：
 *   id      唯一标识（订阅里存 kind）
 *   name    展示名
 *   match   从用户输入推断（用于 #雷达 订阅 自动识别）
 *   fetch   (target, ctx) => Promise<Item[]>
 * Item 结构：{ id, title, desc, url, time }  time = 秒级时间戳
 */

/** GitHub 仓库 Release：target = "owner/repo" */
const github = {
  id: 'github',
  name: 'GitHub Release',
  match (t) {
    return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(String(t || '').trim())
  },
  async fetch (target) {
    const repo = String(target).trim()
    const conf = loadConfig()
    const headers = { Accept: 'application/vnd.github+json' }
    if (conf.githubToken) headers.Authorization = 'Bearer ' + conf.githubToken
    let list
    try {
      list = await httpJson('https://api.github.com/repos/' + repo + '/releases?per_page=10', { headers })
    } catch (e) {
      if (e.status === 404) return []
      throw e
    }
    if (!Array.isArray(list)) return []
    return list.map(r => ({
      id: String(r.id),
      title: (r.tag_name || '') + (r.name ? ' ' + r.name : ''),
      desc: String(r.body || '').slice(0, 300),
      url: r.html_url || ('https://github.com/' + repo + '/releases'),
      time: Math.floor(new Date(r.published_at || r.created_at || Date.now()).getTime() / 1000)
    }))
  }
}

/** 通用 RSS / Atom：target = 完整 feed URL 或 "rss:https://..." */
const rss = {
  id: 'rss',
  name: 'RSS/Atom 订阅源',
  match (t) {
    return /^(rss:|https?:\/\/)/i.test(String(t || '').trim())
  },
  async fetch (target) {
    const url = String(target).trim().replace(/^rss:/i, '')
    const xml = await httpText(url)
    return parseRss(xml)
  }
}

/** 极简 RSS/Atom 解析（不引依赖，容错优先） */
export function parseRss (xml) {
  const text = String(xml || '')
  const items = []
  const isAtom = /<feed[\s>]/i.test(text)
  const blocks = isAtom
    ? (text.match(/<entry[\s>][\s\S]*?<\/entry>/gi) || [])
    : (text.match(/<item[\s>][\s\S]*?<\/item>/gi) || [])
  for (const block of blocks) {
    const title = pickTag(block, 'title')
    const link = isAtom ? atomLink(block) : xmlLink(pickTag(block, 'link'))
    const guid = isAtom ? pickTag(block, 'id') : pickTag(block, 'guid')
    const desc = pickTag(block, 'description') || pickTag(block, 'summary') || pickTag(block, 'content')
    const dateStr = pickTag(block, 'pubDate') || pickTag(block, 'updated') || pickTag(block, 'published') || pickTag(block, 'dc:date')
    const time = dateStr ? Math.floor(new Date(dateStr).getTime() / 1000) : 0
    if (!title && !link) continue
    items.push({
      id: String(guid || link || title).slice(0, 200),
      title: stripTags(title || '(无标题)').slice(0, 120),
      desc: stripTags(desc || '').slice(0, 300),
      url: link || '',
      time: isNaN(time) ? 0 : time
    })
  }
  return items
}

function pickTag (block, tag) {
  const re = new RegExp('<' + tag + '[^>]*>([\\s\\S]*?)<\\/' + tag + '>', 'i')
  const m = block.match(re)
  return m ? m[1] : ''
}

function xmlLink (value) {
  const text = value.trim()
  const literal = text.match(/^<!\[CDATA\[([\s\S]*?)\]\]>$/)
  if (literal) return literal[1].trim()
  const entities = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>' }
  return text.replace(/&(amp|quot|apos|lt|gt);/g, (_, key) => entities[key])
}

function atomLink (block) {
  let fallback = ''
  for (const [tag] of block.matchAll(/<link\s[^>]*>/gi)) {
    const attrs = new Map()
    for (const [, key, , value] of tag.matchAll(/\s([:\w.-]+)\s*=\s*(["'])([\s\S]*?)\2/g)) {
      attrs.set(key.toLowerCase(), value)
    }
    const href = xmlLink(attrs.get('href') || '')
    if (!href) continue
    // Atom defaults an omitted rel to alternate (the human-readable article).
    if (!attrs.has('rel') || attrs.get('rel') === 'alternate') return href
    fallback ||= href
  }
  return fallback
}

export function stripTags (s) {
  return String(s || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
}

export const SOURCES = [github, rss]

export function getSource (kind) {
  return SOURCES.find(s => s.id === kind) || null
}

/** 根据用户输入猜源类型；返回 {kind, target} 或 null */
export function detectSource (input) {
  const t = String(input || '').trim()
  if (!t) return null
  for (const s of SOURCES) {
    if (s.match(t)) return { kind: s.id, target: t }
  }
  return null
}
