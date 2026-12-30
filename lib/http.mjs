import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const CONFIG_FILE = path.resolve(__dirname, '..', 'config', 'system', 'radar.json')

// 可选配置：代理、超时、GitHub token（提高 API 限额）
let cfg = null

export function loadConfig () {
  if (cfg) return cfg
  cfg = {}
  try {
    if (fs.existsSync(CONFIG_FILE)) cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) || {}
  } catch (e) { cfg = {} }
  return cfg
}

export function reloadConfig () {
  cfg = null
  return loadConfig()
}

/**
 * 带超时的 fetch，走配置代理（undici 的 dispatcher 在 Node 里可用 ProxyAgent）
 * 返回 Response；错误由调用方捕获
 */
export async function httpFetch (url, opts = {}) {
  const conf = loadConfig()
  const timeout = Number(conf.timeout || 20000)
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeout)
  try {
    const headers = Object.assign({ 'User-Agent': 'Yunzai-UpdateRadar/0.2 (+github.com/Maj-05)' }, opts.headers || {})
    const init = Object.assign({}, opts, { headers, signal: ctrl.signal, redirect: opts.redirect || 'follow' })
    if (conf.proxy && !init.dispatcher) {
      try {
        const { ProxyAgent } = await import('undici')
        init.dispatcher = new ProxyAgent(conf.proxy)
      } catch (e) { /* 没装 undici 就用直连 */ }
    }
    return await fetch(url, init)
  } finally {
    clearTimeout(timer)
  }
}

export async function httpJson (url, opts = {}) {
  const r = await httpFetch(url, opts)
  if (!r.ok) {
    const err = new Error('HTTP ' + r.status + ' ' + url)
    err.status = r.status
    throw err
  }
  return await r.json()
}

export async function httpText (url, opts = {}) {
  const r = await httpFetch(url, opts)
  if (!r.ok) {
    const err = new Error('HTTP ' + r.status + ' ' + url)
    err.status = r.status
    throw err
  }
  return await r.text()
}
