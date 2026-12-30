import { rulePrefix } from '../lib/constants.mjs'
import {
  initStore, listSubs, addSub, removeSub, storeKind
} from '../lib/store.mjs'
import { detectSource, getSource, SOURCES } from '../lib/sources.mjs'
import { checkOne, schedulerStats, tick } from '../lib/scheduler.mjs'
import { reloadConfig } from '../lib/http.mjs'

/** 订阅：把新内容发到订阅所在群 */
export async function pushItemsToGroup (bot, sub, items) {
  const groupId = sub.groupId
  try {
    const msg = items.map(it => {
      const t = it.time ? new Date(it.time * 1000).toLocaleString('zh-CN', { hour12: false }) : ''
      const head = '【' + sub.label + '】更新'
      return [head, it.title, it.desc ? it.desc.slice(0, 120) : '', t, it.url].filter(Boolean).join('\n')
    }).join('\n\n---\n\n')
    const msgApi = bot && bot.pickGroup ? bot.pickGroup(Number(groupId)) : null
    let result
    if (msgApi && msgApi.sendMsg) {
      result = await msgApi.sendMsg(msg)
    } else if (bot && bot.pickFriend) {
      result = await bot.pickFriend(Number(groupId)).sendMsg(msg)
    } else throw new Error("消息接口未就绪")
    if (result === false) throw new Error('宿主拒绝发送')
  } catch (e) {
    if (logger && logger.error) logger.error('[radar] 推送失败 group=' + groupId + ': ' + e.message)
    throw e
  }
}

export class Radar extends plugin {
  constructor () {
    super({
      name: '更新雷达',
      dsc: '订阅 GitHub Release / RSS / 网页更新并自动推送',
      event: 'message',
      priority: 500,
      rule: [
        { reg: '^#雷达\\s*(订阅|add)\\s+(.+)$', fnc: 'subscribe' },
        { reg: '^#雷达\\s*(取消|删除|unsub)\\s*(\\d*)$', fnc: 'unsubscribe' },
        { reg: '^#雷达\\s*(列表|list)$', fnc: 'list' },
        { reg: '^#雷达\\s*(检查|check)$', fnc: 'check', permission: 'master' },
        { reg: '^#雷达\\s*(状态|status)$', fnc: 'status' },
        { reg: '^#雷达\\s*(帮助|help|)$', fnc: 'help' }
      ]
    })
  }

  async subscribe () {
    const groupId = this.e.group_id || this.e.user_id
    const raw = String(this.e.msg || '').replace(/^#雷达\s*(订阅|add)\s+/, '').trim()
    const det = detectSource(raw)
    if (!det) {
      return this.reply(
        '无法识别订阅目标。支持：\n' +
        '· GitHub 仓库：`#雷达 订阅 Maj-05/r1999-plugin`\n' +
        '· RSS/Atom：`#雷达 订阅 https://example.com/feed.xml`\n' +
        '· 也可指定：`#雷达 订阅 rss:https://...`'
      )
    }
    const src = getSource(det.kind)
    // 已存在？
    const exists = listSubs(groupId).find(s => s.kind === det.kind && s.target === det.target)
    if (exists) return this.reply('已经订阅过：' + exists.label + '（编号 ' + exists.id + '）')

    const row = addSub({ groupId, kind: det.kind, target: det.target, label: det.target, interval: 600 })
    // 立刻跑一次以建立基线（不推送历史）
    try {
      const r = await checkOne(row, Math.floor(Date.now() / 1000))
      const tail = r && r.first ? '（已建立基线，之后有新内容才推送）' : ''
      return this.reply('订阅成功（编号 ' + row.id + '）\n类型：' + src.name + '\n目标：' + det.target + '\n检查周期：10 分钟' + tail)
    } catch (e) {
      return this.reply('订阅已创建（编号 ' + row.id + '），但首次检查失败：' + e.message)
    }
  }

  async unsubscribe () {
    const groupId = this.e.group_id || this.e.user_id
    const id = String(this.e.msg || '').replace(/^#雷达\s*(取消|删除|unsub)\s*/, '').trim()
    if (!id) return this.reply('用法：`#雷达 取消 编号`（编号见 `#雷达 列表`）')
    const ok = removeSub(groupId, id)
    return this.reply(ok ? '已取消订阅 #' + id : '没有找到编号 #' + id)
  }

  async list () {
    const groupId = this.e.group_id || this.e.user_id
    const subs = listSubs(groupId)
    if (!subs.length) return this.reply('本群还没有订阅。用 `#雷达 订阅 <GitHub仓库或RSS地址>` 添加。')
    const lines = subs.map(s => {
      const src = getSource(s.kind)
      const last = s.lastCheck ? new Date(s.lastCheck * 1000).toLocaleString('zh-CN', { hour12: false }) : '未检查'
      return '#' + s.id + ' [' + (src ? src.name : s.kind) + '] ' + s.label + '\n    上次检查：' + last + (s.failCount ? '（连续失败 ' + s.failCount + ' 次）' : '')
    })
    return this.reply('本群订阅（' + subs.length + ' 个）：\n' + lines.join('\n'))
  }

  async check () {
    const now = Math.floor(Date.now() / 1000)
    const subs = listSubs()
    if (!subs.length) return this.reply('没有任何订阅')
    await tick()
    return this.reply('已触发检查（' + subs.length + ' 个订阅）')
  }

  async status () {
    const st = schedulerStats()
    const subs = listSubs()
    return this.reply(
      '【更新雷达状态】\n' +
      '调度器：' + (st.running ? '运行中' : '已停止') + '\n' +
      '存储后端：' + st.kind + '\n' +
      '全量订阅：' + subs.length + ' 个\n' +
      '本次统计：检查 ' + st.checked + '，推送 ' + st.pushed + '，失败 ' + st.failed
    )
  }

  async help () {
    return this.reply(
      '【更新雷达】群内订阅任意来源，有更新自动推送\n\n' +
      '#雷达 订阅 <目标>   —— 订阅（GitHub 仓库 owner/repo，或 RSS/Atom 地址）\n' +
      '#雷达 取消 <编号>   —— 取消订阅\n' +
      '#雷达 列表          —— 本群订阅\n' +
      '#雷达 状态          —— 调度器状态\n' +
      '#雷达 检查          —— 立即检查（仅主人）\n\n' +
      '支持源：' + SOURCES.map(s => s.name).join(' / ')
    )
  }
}
