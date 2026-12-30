# update-radar-plugin

Yunzai 插件 · **更新雷达**：群内订阅任意来源的最新更新，自动推送到群。

不用再手动盯——GitHub 发新版、RSS 有新文章，机器人自动提醒。

## 安装

```bash
cd plugins
git clone <你的仓库地址> update-radar
cd update-radar
# 无原生依赖，无需 pnpm i
```

重启 Yunzai 即生效（插件会自动启动调度器）。

## 命令

| 命令 | 说明 |
|---|---|
| `#雷达 订阅 <目标>` | 订阅（自动识别 GitHub 仓库 / RSS 地址） |
| `#雷达 取消 <编号>` | 取消订阅 |
| `#雷达 列表` | 本群订阅列表 |
| `#雷达 状态` | 调度器与存储状态 |
| `#雷达 检查` | 立即检查一次（仅主人） |
| `#雷达 帮助` | 帮助 |

## 支持什么源

| 源 | 写法 | 例子 |
|---|---|---|
| **GitHub Release** | `owner/repo` | `#雷达 订阅 Maj-05/r1999-plugin` |
| **RSS / Atom** | 完整 URL，可加 `rss:` 前缀 | `#雷达 订阅 https://github.blog/feed/` |
| **GitHub Releases Atom** | 同上 | `#雷达 订阅 https://github.com/nodejs/node/releases.atom` |

## 特性

- **内容去重**：按来源侧唯一 ID 记录已推项，同一更新绝不重复刷屏
- **首轮不刷历史**：订阅瞬间只建立"基线"，之后**只推新内容**
- **失败指数退避**：拉取失败 1 次退 2 分钟、2 次 5 分钟、3 次 15 分钟、4 次以上 1 小时，不疯狂重试
- **按群隔离**：每个群独立订阅、独立编号
- **双存储后端**：Node 22.5+ 自动用内置 `node:sqlite`（并发安全）；老环境自动降级 JSON 文件（零依赖）
- **代理支持**：`config/system/radar.json` 里配 `proxy`，国内服务器可拉 GitHub

## 配置

`config/system/radar.json`：

```json
{
  "proxy": "http://127.0.0.1:26561",
  "timeout": 20000,
  "githubToken": "ghp_xxx"
}
```

- `proxy`：可选，拉取走代理
- `githubToken`：可选，提高 GitHub API 限额（未填也能用）

## 架构

```
index.js              入口：加载命令 + 启动调度器
apps/radar.js         命令层：#雷达 订阅/取消/列表/状态/检查
lib/store.mjs         持久化：SQLite（node:sqlite/better-sqlite3）/ JSON 双后端
lib/sources.mjs       源类型：GitHub Release、RSS/Atom（自研解析，零依赖）
lib/scheduler.mjs     调度：定时扫描、并发限制、新内容检测、指数退避
lib/http.mjs          请求：超时、代理、JSON/文本
lib/constants.mjs     前缀
tests/e2e.mjs         端到端测试（27 项）
```

## 测试

```bash
node tests/e2e.mjs
```

### RSS / Atom 文章链接（v0.2.3）

插件以订阅时填写的地址为基址，依次应用常见的 RSS（rss、channel、item、link）或 Atom（feed、entry、link）元素上的有效 `xml:base`，只展示 HTTP(S) 文章地址。不会跟随文章链接。直接调用 `parseRss(xml, feedUrl)` 时可传入基址，缺少基址时相对路径保持原样。重定向后的地址不参与解析。

标题、摘要和链接中的十进制与十六进制 XML 字符引用只解码一次。CDATA 内的引用保留原文。去重仍按旧版 GUID、链接或标题生成，基址变化不会单独触发重发。解析器仅处理常见的无前缀标签和带引号的属性，不支持任意嵌套、DTD 或外部实体。

### RSS / Atom 条件请求（v0.2.4）

同一源在不同群分别保存 ETag 和 Last-Modified。首次检查仍下载全文建立基线。之后，支持条件请求的源可用 304 表示内容未变，此时不推送，也不清除历史。正常响应不再提供验证标记时，下一轮恢复完整请求。重定向时不向目标转发条件头，跳转后的响应不保存标记。

完成基线或宿主接受推送并记录历史之后才更新标记。发送抛错或明确返回 false 时，保留原标记并按原计划退避重试。宿主接受消息不代表 QQ 已送达。旧订阅无需迁移，JSON 增加可选字段，SQLite 增加独立表。只识别常见带引号的 ETag 和标准 GMT HTTP 日期，源站需要正确维护这些标记。
