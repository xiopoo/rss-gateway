// 准点叫醒 GitHub Actions 跑两个抓取任务。
// 只负责触发：抓取、PDF 抽取、写 D1 仍在 GitHub Actions 里干。
// 起因：这个私有仓库的 GitHub schedule 实测只兑现约 1/4 的事件、时间还乱飘，
// 靠它准点不了，用 CF 的 cron 当闹钟（实测设 03:45，03:45:02 就跑了）。
// 每个 cron 对应一个 workflow，靠 event.cron 分辨是哪一班。
const REPO = "xiopoo/rss-gateway";

const JOBS = {
  // 自选池公告与纪要：北京时间 06:40 / 12:40 / 22:40
  "40 22,4,14 * * *": "mywatch.yml",
  // 日常源（路透、WSJ、经济学人等镜像源）：北京时间 07:40 / 13:40 / 19:40 / 01:40。
  // 这些源网关走回上游，但上游快照要经过 push 才有筛选（每源 20 条）和翻译，
  // 之前一天只推一次，实测 WSJ 能落后 22 小时，所以四小时一班。
  "40 23,5,11,17 * * *": "sources.yml",
};

async function dispatch(env, workflow) {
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

async function run(env, workflow, why) {
  const rec = { at: new Date().toISOString(), why, workflow, status: 0, body: "" };
  try {
    const r = await dispatch(env, workflow);
    rec.status = r.status;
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