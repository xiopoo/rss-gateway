# rss-cron

给两个抓取任务当闹钟的 Cloudflare Worker。

| cron（UTC） | workflow | 北京时间 |
| --- | --- | --- |
| `40 22,4,14 * * *` | `mywatch.yml` | 06:40 / 12:40 / 22:40 |
| `40 23,5,11,17 * * *` | `sources.yml` | 07:40 / 13:40 / 19:40 / 01:40 |

`sources.yml` 那班是全仓库最重的活（25 个源拉取 + 翻译，单次约 6 分钟），
四小时一班是为了把镜像源的新鲜度压进 4 小时内——之前一天一班，实测 WSJ 落后 22 小时。

## 为什么需要它

`mywatch.yml` 里写了 GitHub 的 schedule，但这个仓库的定时器实测只兑现约 1/4
的事件，时间还乱飘（写 14:10 UTC，实际 05:00 UTC 才跑）。结果就是当天盘后的公告要
拖到次日中午才进 feed。Cloudflare 的 cron 基本分秒不差，所以拿它每天定点敲门，
真正的抓取和写 D1 还是 GitHub Actions 干。

## 部署

在部署目录里跑：

```sh
npx wrangler deploy
echo "<github token>" | npx wrangler secret put GITHUB_TOKEN
echo "<随便一串口令>" | npx wrangler secret put TRIGGER_KEY
```

两个 secret：

- `GITHUB_TOKEN`：要有 `workflow` 权限，用来调 workflow_dispatch
- `TRIGGER_KEY`：手动触发时的口令，没有就 404

## 手动踢一脚

```sh
curl "https://<worker 域名>/?key=<TRIGGER_KEY>"                    # 默认踢 mywatch
curl "https://<worker 域名>/?key=<TRIGGER_KEY>&wf=sources.yml"    # 踢日常源
curl "https://<worker 域名>/?key=<TRIGGER_KEY>&peek=1"            # 看最近的触发记录
```

注意 `workers.dev` 在国内直连不通，这两条命令得在境外机器上跑。cron 本身走
Cloudflare 内网调度，不受影响。

## 排查

每次触发（定时的和手动的）都会写进 KV：`cron:last` 是最近一次，`cron:log` 是最近 40 条。
`status` 是 GitHub 返回码，`204` 表示点着了。云主机上看：

```sh
npx wrangler kv key get --namespace-id <KV_NAMESPACE_ID> --remote "cron:last"
```

判读：

- 没有 `cron:last`：定时器根本没被调用。先看部署时间——CF 免费版 cron 部署后要等传播，
  紧邻的时间点会被跳过，等下一班即可。再不行用 `GET /accounts/<id>/workers/scripts/rss-cron/schedules`
  确认 cron 挂着，用 GraphQL `workersInvocationsAdaptive` 看有没有调用。
- `status: 401`：`GITHUB_TOKEN` 失效了（重新 `gh auth login` 后原来的 gho_ token 可能被撤），
  重新 `secret put` 一次。
- `status: 204` 但 feed 没更新：问题在 GitHub Actions 那边，去仓库看那一次 run 的日志。

## 已知坑

免费版 cron 部署后要等传播完成才生效，刚部署时最近的那个时间点会被直接跳过。
实测：部署 40 秒后的点没跑，部署 16 分钟后的点准时跑了（03:45:02）。所以不要用
"部署后一分钟的点"来验收，留 15 分钟以上。
