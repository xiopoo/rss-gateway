# rss-gateway

复利书房的全文 RSS 抓取端。构建好的 feed 推送到 `rss-gateway.pages.dev`（Cloudflare Worker + D1），在 NetNewsWire 里阅读。

## 跑什么

| 源 | 在哪跑 | 频率 |
| --- | --- | --- |
| 行业深度研报 `em-yanbao`、公司深度研报 `em-yanbao-company` | 本仓库 · GitHub Actions | 每天 21:10 由 rss-cron 敲门；GitHub 自带 18:30 schedule 兜底 |
| 自选池公告与纪要 `mywatch` | 本仓库 · GitHub Actions | 北京 06:40 / 12:40 / 16:40 / 18:40 / 20:40 / 22:40 |
| 自选池券商研报 `mywatch-report` | 本仓库 · GitHub Actions | 同上（跟着 mywatch 一起跑） |
| 南方人物周刊、晚点 | Cloudflare Worker（边缘抓取） | 按需，带缓存 |
| 其余英文源 / 中文源 | Worker 读取 D1 或直接透传上游 | — |

本仓库只负责研报这类"重活"：要下 PDF、要解析文本，Worker 的内存和 CPU 顶不住。

## 公告与纪要：只用东财一条源

定时在 GitHub Actions（`.github/workflows/mywatch.yml`），由 Cloudflare 的 rss-cron 在北京时间 06:40 / 12:40 / 16:40 / 18:40 / 20:40 / 22:40 敲门，workflow 自带的 6 小时 schedule 只做兜底。一轮读取全部有效同步码及各自名单，把股票合并成全集只抓一次，再按每个同步码过滤生成各自的 `mywatch`（公告/纪要）和 `mywatch-report`（A 股东财研报，最近 30 天、每只最多 8 条），各自写入网关 D1 的 `mywatch-<hash>` / `mywatch-report-<hash>` 行；空名单用户也会写一份合法空 RSS。新增或停用同步码不需要改 workflow，下一轮自动生效。本地只在临时排查时手跑：`FT_KEY=<key> WATCH_TOKEN=<owner 同步码> bash tools/push-watch.sh`。

自选名单**不在这个仓库里写死**：每次运行时用管理员码（就是 owner 同步码）`GET /tf/admin/watch` 读取全部有效同步码（接口只返回 token/备注/数量/状态等摘要，不返回完整名单），再逐个 `GET /tf/watch?token=` 取有效码的名单；名单在看板或网关 KV 的 `watch:<同步码>` 里维护。`WATCH_TOKEN`（owner 同步码，同时是管理员码）和 `FT_KEY` 存在 GitHub Secrets，不要写进仓库或日志。A 股公告和纪要全走东方财富，不再查巨潮；研报走 `reportapi.eastmoney.com/report/list`（`qType=0&code=<6位>`）；港股/美股没有稳定免费研报源，研报 feed 里跳过，公告继续走披露易 / SEC。

### 接口

- 列表：`np-anotice-stock.eastmoney.com/api/security/ann`，一次可查几十个代码，带 `begin_time`/`end_time` 按日期卡窗口，必须带 `referer: https://data.eastmoney.com/`。`column`、`f_node` 这类筛选参数没用。
- 详情：`np-cnotice-stock.eastmoney.com/api/content/ann`——**不要用**，见下面第一条坑。
- 公告 PDF：`https://pdf.dfcfw.com/pdf/H2_<art_code>_1.pdf`，art_code 来自列表，直接拼，别绕详情接口。

### 踩过的坑

1. **详情接口在 GitHub 机房会断**。`np-cnotice` 从 runner 上跑会 ECONNRESET，代码里一条失败整条公告就丢。2026-12-12 实测：同一天只出 35 条公告、2 条纪要（国内网络是 52 条、12 条）。改成用 art_code 直拼 PDF 后，runner 上 12 个地址 12 个都能下，整轮出 78 条、12 条纪要、42 秒，和国内跑的一致。
2. **feed 存在 KV 里带 TTL，过期就 404**。原来 TTL 是 86400 秒（1 天），正好等于一天一推的间隔，Actions 排队晚几分钟就会出现空窗，NetNewsWire 那边就是一条都刷不出来。2026-12-12 把 `_worker.js` 第 39 行的 `expirationTtl` 从 86400 改成 259200（3 天），Cloudflare 上的 `_worker.js` 同步改。以后调推送频率不用再担心这条。
3. **定时不要放本地电脑，也不要放云主机**。本机 launchd 机器一关就停；云主机是容器，休眠 9 小时后 cron 进程没了、时间也跳着走，实测就因此断更。定制都在 Actions。
4. **单次耗时和超时上限**。公开仓 Actions 不扣分钟数，但单次运行有 45 分钟超时上限；改频率前先看一轮实际耗时，别让任务卡在超时取消上。
5. **巨潮那条路已经废了**。按公司逐家查巨潮，请求量翻倍会触发 403 空 body 限流，等几分钟、带 cookie、换 UA 都救不回来；而且巨潮的 `tabName=relation` 只覆盖深市，沪市公司一条都没有。所以整体改东财，别回头。
6. **改了排版逻辑线上没变，八成是缓存**。把缓存 key 前缀往上抬一位（`ir2-` → `ir3-`）就能破。

### 判定与窗口

判定是不是纪要只看两件事：`columns` 里带"调研"，或者标题里有"投资者关系活动 / 调研活动 / 特定对象调研"。是纪要就走问答排版，其余走要点摘录加 PDF 链接。公告回看 4 天（`WATCH_DAYS`），纪要回看 30 天（`IR_DAYS`），入列时纪要排在前面。所以某天没跑成，第二天也能补回来。

### 纪要正文怎么排出来的

三个函数，按顺序跑，都在这一个文件里，没有第二份实现：

- `irFlat(text)` 清底稿：把被 PDF 拆成三行的"（1）（2）"先粘回去；删页眉公司名（删的时候顺带吃掉紧跟的页码行）；删 `n/m` 和"第 n 页"
- `irFormat(text)` 切问答：先从"投资者关系活动主要内容介绍 / 会议内容 / 互动交流"这类标签处起头，再从"问答环节 / 互动交流环节"往后取正文。四种写法都认——`问题N：…答：…`、`Q：…A：…`、`1、问题？答：…`、没有"答"字就按第一个问号切。切不出来就退 `irForm`
- `irForm(flat)` 兜底：只有栏目没有问答的记录表，按"编号 / 类别 / 参与单位 / 时间 / 地点 / 接待人员 / 主要内容"切段竖排

PDF 下载和文本抽取统一走 `pdfUrlText(url, key)`，缓存 24 小时；正文拆行重排走 `pdfReflow(text)`，研报和公告共用。所以以后加新源，直接 `import { irFormat } from './engine.mjs'`，别再写一套。排出来的正文写在 `content:encoded`，摘要字段截三百字，NetNewsWire 列表里也能看到第一问。

已知边角：扫描件 PDF 抽不出文字，只能给链接；一个问句里带两个问号的（美的就有一条），首问会在第一个问号处切开。

## 密钥

推送网关和读自选名单需要两个密钥，存在 GitHub Secrets 里：

- `FT_KEY`：网关推送用的 debug key（`rss-gateway.pages.dev/tf/push?k=` 后面那串）
- `WATCH_TOKEN`：owner 同步码，同时作为管理员码用于 `GET /tf/admin/watch`（只在服务端使用，不写进前端）；不再单独保存 `WATCH_ADMIN_KEY`

代码里从 `process.env` 读取，不写进仓库；`README`、日志里也不要出现具体值。

## 缓存

`cache/` 存的是 PDF 解析出的正文，key 是研报的 `infoCode`，有效期 72 小时。

有缓存时第二次运行约 5 秒；没有缓存要重新下载 30 份 PDF，约 70 秒。workflow 用 `actions/cache` 保存，key 带 `run_id`、`restore-keys` 命中最近一次，所以缓存能一直往下滚。

## 保活

GitHub 会在仓库 60 天无提交后自动禁用定时任务。`keepalive.yml` 每月 1 号提交一次心跳文件，避免被停。

## 本地跑

```bash
npm ci --omit=dev
FT_KEY=<key> FT_NO_PROXY=1 node push.mjs em-yanbao
```

`FT_NO_PROXY=1` 表示不走网关代理，直接连源站；在境外网络（Actions、VPS）上跑就是这个值。
