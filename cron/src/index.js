// 准点叫醒 GitHub Actions 跑抓取任务（mywatch / sources / yanbao）。
// 只负责触发：抓取、PDF 抽取、写 D1 仍在 GitHub Actions 里干。
// 起因：GitHub 自带的 schedule 实测只兑现一部分、时间还乱飘（2026-12-21 写 12:17 UTC 的
// mywatch 拖到 15:19 UTC 才跑，写 10:30 UTC 的 yanbao 干脆没来），靠它准点不了，
// 用 CF 的 cron 当闹钟（实测设 03:45，03:45:02 就跑）。仓库后来从私有改公开，
// Actions 不再扣分钟（单次上限 45 分钟），但 schedule 不靠谱这件事没变，闹钟还得留着。
// 每个 cron 对应一个 workflow，靠 event.cron 分辨是哪一班。
const REPO = "xiopoo/rss-gateway";

const JOBS = {
  // 自选池公告与纪要：北京时间 06:40 / 12:40 / 16:40 / 18:40 / 20:40 / 22:40。
  // 2026-12-16 按公告实际发布时间分布重排（自选池 23 只 A 股，11 月以来 374 条公告，
  // 按东财 display_time 统计）：15 点前 1%，16 点 8%，17 点 20%，18 点 41%，
  // 18:30 54%，19 点 65%，19:30 82%，20 点 86%，20:30 90%，21 点 99%。
  // 原来是 06:40 / 12:40 / 22:40，傍晚这波公告（占九成）要干等到 22:40 才进来，
  // 所以收盘后加密到 16:40 / 18:40 / 20:40，最后一班 22:40 收尾。
  "40 22,4,8,10,12,14 * * *": "mywatch.yml",
  // 日常源（路透、WSJ、经济学人等镜像源）：北京时间 07:40 / 13:40 / 19:40 / 01:40。
  // 这些源网关走回上游，但上游快照要经过 push 才有筛选（每源 20 条）和翻译，
  // 之前一天只推一次，实测 WSJ 能落后 22 小时，所以四小时一班。
  "40 23,5,11,17 * * *": "sources.yml",
  // 深度研报（东财行业+公司）：北京时间 21:10。
  // 原来只靠 GitHub schedule（北京 18:30），2026-12-21 那班没兑现，两个研报源停在 12-20；
  // 补一班 CF cron 当闹钟，GitHub 那班留着当第二发。
  "10 13 * * *": "yanbao.yml",
};

async function dispatchOnce(env, workflow) {
  const res = await fetch(
    `https://api.github.com/repos/${REPO}/actions/workflows/${workflow}/dispatches`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${env.GITHUB_TOKEN}`,
        accept: "application/vnd.github+json",
        "user-agent": "rss-cron",
        "content-type": "application/json",
      },
      body: JSON.stringify({ ref: "main" }),
    },
  );
  return { status: res.status, body: (await res.text()).slice(0, 300) };
}

// 只在“可能是抖动”的情况下重试：网络失败、429、5xx。
// 401/403/404 是 token 或仓库本身的问题，重试没意义，直接记下来。
function retryable(status) {
  return status === 0 || status === -1 || status === 429 || status >= 500;
}

// 2026-12-15：11:40 UTC 那一班 GitHub 的 dispatch 返回 500，一次就把整班
// （路透/WSJ/经济学人/今日话题共 20 个源）丢了，撑到下一班 4 小时后才补。
// 这里补上重试：最多 3 次，退避 2s / 4s。GitHub 的 5xx 基本都是抖动，重试就好。
async function dispatch(env, workflow) {
  let rec = { status: 0, body: "" };
  for (let i = 0; i < 3; i++) {
    try {
      rec = await dispatchOnce(env, workflow);
    } catch (e) {
      rec = { status: -1, body: String((e && e.message) || e).slice(0, 200) };
    }
    if (!retryable(rec.status)) return { ...rec, tries: i + 1 };
    if (i < 2) await new Promise((r) => setTimeout(r, 2000 * (i + 1)));
  }
  return { ...rec, tries: 3 };
}

async function run(env, workflow, why) {
  const rec = { at: new Date().toISOString(), why, workflow, status: 0, tries: 0, body: "" };
  try {
    const r = await dispatch(env, workflow);
    rec.status = r.status;
    rec.tries = r.tries || 0;
    rec.body = r.body;
  } catch (e) {
    rec.status = -1;
    rec.body = String((e && e.message) || e).slice(0, 200);
  }
  if (env.KV) {
    try {
      await env.KV.put("cron:last", JSON.stringify(rec));
      const prev = (await env.KV.get("cron:log", "json")) || [];
      prev.unshift(rec);
      await env.KV.put("cron:log", JSON.stringify(prev.slice(0, 40)));
    } catch (e) {}
  }
  return rec;
}

export default {
  async scheduled(event, env, ctx) {
    const wf = JOBS[event.cron] || "mywatch.yml";
    ctx.waitUntil(run(env, wf, "cron:" + (event.cron || "")));
  },
  // 手动踢一脚：/?key=TRIGGER_KEY&wf=sources.yml
  // 看历史：/?key=TRIGGER_KEY&peek=1
  async fetch(request, env) {
    const url = new URL(request.url);
    const key = url.searchParams.get("key");
    if (!env.TRIGGER_KEY || key !== env.TRIGGER_KEY) {
      return new Response("not found", { status: 404 });
    }
    if (url.searchParams.get("peek")) {
      const last = (await env.KV.get("cron:last", "json")) || null;
      const log = (await env.KV.get("cron:log", "json")) || [];
      return new Response(JSON.stringify({ last, log }, null, 1) + "\n", {
        headers: { "content-type": "application/json; charset=utf-8" },
      });
    }
    const wf = url.searchParams.get("wf") || "mywatch.yml";
    const r = await run(env, wf, "manual");
    return new Response(`${wf} -> ${r.status} ${r.body}\n`);
  },
};