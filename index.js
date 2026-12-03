import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const appsDir = path.join(__dirname, 'apps')

// 更新雷达 · 插件入口
// 1) 加载 apps/ 下所有命令类
// 2) 启动调度器，把新内容回调到「推送」逻辑（按订阅群号推送）

logger.info('-------------------------')
logger.info('更新雷达 载入成功!')
logger.info('-------------------------')

const files = fs.existsSync(appsDir) ? fs.readdirSync(appsDir).filter(f => f.endsWith('.js')) : []

let ret = files.map(f => import(`./apps/${f}`))
ret = await Promise.allSettled(ret)

const apps = {}
for (const i in files) {
  const name = files[i].replace('.js', '')
  if (ret[i].status !== 'fulfilled') {
    logger.error(`载入错误: ${name}`)
    logger.error(ret[i].reason)
    continue
  }
  const exps = ret[i].value
  let cls = null
  for (const k of Object.keys(exps)) {
    const v = exps[k]
    if (typeof v === 'function' && /^class\s/.test(Function.prototype.toString.call(v))) { cls = v; break }
  }
  apps[name] = cls || Object.values(exps)[0]
}

// ---- 启动调度器 ----
try {
  const { startScheduler, setOnItems } = await import('./lib/scheduler.mjs')
  const { pushItemsToGroup } = await import('./apps/radar.js')

  // 全局 bot 由 Yunzai 提供；这里延迟取，确保插件加载后 bot 已就绪
  function getBot () {
    try { return globalThis.Bot || (typeof Bot !== 'undefined' ? Bot : null) } catch (e) { return null }
  }

  setOnItems(async (sub, items) => {
    const bot = getBot()
    if (!bot) {
      logger.warn('[radar] Bot 未就绪，跳过推送 group=' + sub.groupId)
      throw new Error('Bot 未就绪')
    }
    await pushItemsToGroup(bot, sub, items)
  })

  await startScheduler()
  logger.info('[radar] 调度器已启动')
} catch (e) {
  logger.error('[radar] 调度器启动失败: ' + (e && e.stack || e))
}

export { apps }
