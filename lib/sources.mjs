import { httpJson, httpFetch, loadConfig } from './http.mjs'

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
  async fetch (target, context = {}) {
    const url = String(target).trim().replace(/^rss:/i, '')
    const previous = validators(context.previous)
    const headers = {}
    if (previous.etag) headers['If-None-Match'] = previous.etag
    if (previous.modified) headers['If-Modified-Since'] = previous.modified
    const conditional = !!(previous.etag || previous.modified)
    let response = await httpFetch(url, { headers, redirect: conditional ? 'manual' : 'follow' })
    // 不将源站验证标记转发给重定向目标。
    if (conditional && [301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel()
      response = await httpFetch(url)
    } else if (conditional && response.status === 304) {
      context.next = responseValidators(response, previous)
      return []
    }
    if (response.status !== 200) {
      await response.body?.cancel()
      throw new Error('RSS HTTP ' + response.status)
    }
    const xml = await response.text()
    const items = parseRss(xml, url)
    if (!items.length && !/<(rss|feed|rdf:RDF)\b[^>]*(?:\/>|>[\s\S]*?<\/\1\s*>)/i.test(xml)) {
      throw new Error('未识别的 RSS/Atom 响应')
    }
    context.next = responseValidators(response)
    return items
  }
}

function validators (value) {
  const etag = value?.etag
  const modified = value?.modified
  return {
    etag: typeof etag === 'string' && /^(?:W\/)?"[\x21\x23-\x7e]{0,1024}"$/.test(etag) ? etag : null,
    modified: typeof modified === 'string' && Number.isFinite(Date.parse(modified)) &&
      new Date(modified).toUTCString() === modified ? modified : null
  }
}

function responseValidators (response, previous = {}) {
  const headers = response.headers
  if (response.redirected || /\bno-store\b/i.test(headers.get('cache-control'))) return {}
  const next = validators({ etag: headers.get('etag'), modified: headers.get('last-modified') })
  return { etag: next.etag || previous.etag, modified: next.modified || previous.modified }
}

/** 极简 RSS/Atom 解析（不引依赖，容错优先） */
export function parseRss (xml, feedUrl) {
  const text = String(xml || '')
  const items = []
  const isAtom = /<feed[\s>]/i.test(text)
  const blocks = isAtom
    ? (text.match(/<entry[\s>][\s\S]*?<\/entry>/gi) || [])
    : (text.match(/<item[\s>][\s\S]*?<\/item>/gi) || [])
  const header = text.split(/<(?:entry|item)[\s>]/i, 1)[0].replace(/<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>/g, '')
  const root = isAtom ? header.match(/<feed(?=[\s>])[^>]*>/i) : header.match(/<rss(?=[\s>])[^>]*>/i)
  let base = withBase(httpUrl(feedUrl), root?.[0])
  if (!isAtom) base = withBase(base, header.match(/<channel(?=[\s>])[^>]*>/i)?.[0])
  for (const block of blocks) {
    // v0.2.2 的 ID 和收录条件也用于旧订阅。展示层的修正不能改变这些键。
    const oldTitle = pickTag(block, 'title', true)
    const link = isAtom ? atomLink(block) : xmlLink(pickTag(block, 'link', true))
    const guid = pickTag(block, isAtom ? 'id' : 'guid', true)
    if (!oldTitle && !link) continue
    const itemBase = withBase(base, block.match(/^[^>]*>/)?.[0])
    const title = pickTag(block, 'title')
    const desc = pickTag(block, 'description') || pickTag(block, 'summary') || pickTag(block, 'content')
    const dateStr = pickTag(block, 'pubDate') || pickTag(block, 'updated') || pickTag(block, 'published') || pickTag(block, 'dc:date')
    const time = dateStr ? Math.floor(new Date(dateStr).getTime() / 1000) : 0
    items.push({
      id: String(guid || link || oldTitle).slice(0, 200),
      title: stripTags(title || '(无标题)').slice(0, 120),
      desc: stripTags(desc || '').slice(0, 300),
      url: articleUrl(block, isAtom, itemBase),
      time: isNaN(time) ? 0 : time
    })
  }
  return items
}

function pickTag (block, tag, legacy = false) {
  if (!legacy) tag += '(?=[\\s>])'
  const re = new RegExp('<' + tag + '[^>]*>([\\s\\S]*?)<\\/' + tag + '>', 'i')
  const m = block.match(re)
  return m ? m[1] : ''
}

function decodeXml (text, numeric = true) {
  const entities = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>' }
  return text.replace(/&(amp|quot|apos|lt|gt|#\d+|#x[\da-fA-F]+);/g, (raw, key) => {
    if (key[0] !== '#') return entities[key]
    if (!numeric) return raw
    const n = key[1] === 'x' ? parseInt(key.slice(2), 16) : Number(key.slice(1))
    // XML 1.0 Char，非法引用保留原文。
    if ([9, 10, 13].includes(n) || (n >= 32 && n <= 0xd7ff) ||
        (n >= 0xe000 && n <= 0xfffd) || (n >= 0x10000 && n <= 0x10ffff)) {
      return String.fromCodePoint(n)
    }
    return raw
  })
}

function xmlLink (value, numeric = false) {
  const text = value.trim()
  const literal = text.match(/^<!\[CDATA\[([\s\S]*?)\]\]>$/)
  return literal ? literal[1].trim() : decodeXml(text, numeric)
}

function attributes (tag = '') {
  const attrs = new Map()
  for (const [, key, , value] of tag.matchAll(/\s([:\w.-]+)\s*=\s*(["'])([\s\S]*?)\2/g)) {
    attrs.set(key.toLowerCase(), value)
  }
  return attrs
}

function httpUrl (value, base) {
  if (!value) return
  try {
    const url = new URL(value, base)
    if (['http:', 'https:'].includes(url.protocol)) return url
  } catch {}
}

function withBase (base, tag) {
  const raw = attributes(tag).get('xml:base')
  return raw && httpUrl(decodeXml(raw), base) || base
}

function articleUrl (block, atom, base) {
  const clean = block.replace(/<!--[\s\S]*?-->/g, '')
  let href, tag
  if (atom) {
    const selected = atomLink(clean.replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, ''), true)
    if (!selected) return ''
    href = selected.href
    tag = selected.tag
  } else {
    const links = clean.matchAll(/<!\[CDATA\[[\s\S]*?\]\]>|(<link(?=[\s>])[^>]*>)([\s\S]*?)<\/link>/gi)
    const match = Array.from(links).find(m => m[1])
    if (!match) return ''
    tag = match[1]
    href = xmlLink(match[2], true)
  }
  const parent = withBase(base, tag)
  if (!href || /[\x00-\x1f]/.test(href)) return ''
  // 无基址时兼容 parseRss(xml) 的相对路径输出。
  if (!parent && !/^[a-z][\w+.-]*:/i.test(href.trim())) return href
  return httpUrl(href, parent)?.href || ''
}

function atomLink (block, display = false) {
  let fallback = ''
  for (const [tag] of block.matchAll(/<link\s[^>]*>/gi)) {
    const attrs = attributes(tag)
    const href = xmlLink(attrs.get('href') || '', display)
    const result = display ? { href, tag } : href
    if (!href) continue
    // Atom defaults an omitted rel to alternate (the human-readable article).
    if (!attrs.has('rel') || attrs.get('rel') === 'alternate') return result
    fallback ||= result
  }
  return fallback
}

export function stripTags (s) {
  return String(s || '')
    .split(/(<!\[CDATA\[[\s\S]*?\]\]>)/g)
    .map((part, i) => i % 2
      ? part.slice(9, -3).replace(/<[^>]+>/g, '')
      : decodeXml(part.replace(/<[^>]+>/g, '')))
    .join('')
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
