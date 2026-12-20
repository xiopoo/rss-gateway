import { buildFeed, sourceList, buildAllWatchFeeds } from "./engine.mjs";
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { translateTitles, translateBodies } from "./translate.mjs";

const WLOG = process.env.FT_WLOG || new URL("./kv-writes.log", import.meta.url).pathname;
const DAILY_BUDGET = Number(process.env.KV_BUDGET || 50000); // 存储已迁到 D1（10 万行/天），预算只是防跑飞的保险
function writesToday() {
  try {
    const d = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10); // 北京时间
    const lines = readFileSync(WLOG, "utf8").trim().split("\n");
    let n = 0;
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i]) continue;
      if (lines[i].slice(0, 10) === d) n++;
      else if (lines[i].slice(0, 10) < d) break;
    }
    return n;
  } catch (e) { return 0; }
}
if (writesToday() >= DAILY_BUDGET) { console.log(`今日 KV 写入已用 ${writesToday()} 次，达到预算 ${DAILY_BUDGET}，本轮跳过（防超额）`); process.exit(0); }
const sig = s => createHash("sha1").update(String(s).replace(/<lastBuildDate>[\s\S]*?<\/lastBuildDate>/g, "").replace(/\s+/g, "")).digest("hex");

const KEY = process.env.DEBUGKEY || process.env.FT_KEY || "";
if (!KEY) throw new Error("FT_KEY missing");
const BASE = "https://rss-gateway.pages.dev/tf";
const only = process.argv.slice(2);
const INLINE_SLUGS = new Set(["mywatch", "mywatch-report", "em-yanbao", "em-yanbao-company", "cls-telegraph", "cninfo-gg", "wallstreetcn-live", "reuters-latest", "reuters-markets", "cna-headlines", "zaobao-latest", "wsj-latest", "wsj-markets", "nytimes-latest", "economist-asia", "economist-europe", "economist-finance-and-economics", "economist-leaders", "economist-international", "bloomberg-latest", "scmp-latest", "ftchinese-all", "politico-latest", "hackernews-top", "newyorker-magazine", "douban-top250", "wikipedia-good", "nesslabs", "whitehouse-releases", "zhihu-latest", "rfi-latest", "kyodo-latest", "gushiwen-daily", "guardian-world"]);
const TITLE_ONLY = new Set(["zhihu-latest", "douban-top250", "hackernews-top"]);
// 逐篇正文下限：低于此字数的条目直接丢弃（不是整批判定）
const EACH_MIN = { "eeo-jingjiguanchabao": 900, "nfzm": 400 };
function dropShortItems(xml, min) {
  let dropped = 0;
  const out = xml.replace(/<item>[\s\S]*?<\/item>/g, (m) => {
    const c = (m.match(/<content:encoded><!\[CDATA\[([\s\S]*?)\]\]><\/content:encoded>/) || m.match(/<description><!\[CDATA\[([\s\S]*?)\]\]><\/description>/) || [])[1] || "";
    const len = c.replace(/<[^>]+>/g, "").replace(/\s/g, "").length;
    if (len < min) { dropped++; return ""; }
    return m;
  });
  return { xml: out, dropped };
}
const MINCHAR_MAP = { "mywatch": 0, "mywatch-report": 0, "thepaper-latest": 250, "cls-telegraph": 0, "cninfo-gg": 0, "nhkworld-zh": 200, "cnbeta-all": 200, "chosun-all": 200, "kcna-cn": 120, "eeo-jingjiguanchabao": 150, "reuters-investigations": 150 };
if (only[0] === "--stats") {
  const lines = (await import("node:fs")).readFileSync(WLOG, "utf8").split("\n").filter(Boolean);
  const today = new Date().toISOString().slice(0, 10);
  const t = lines.filter(l => l.startsWith(today));
  const bySlug = {};
  for (const l of t) { const k = l.split(" ")[1]; bySlug[k] = (bySlug[k] || 0) + 1; }
  console.log(`今日（${today}）KV 写入 ${t.length} 次，涉及 ${Object.keys(bySlug).length} 个源`);
  console.log(Object.entries(bySlug).sort((a, b) => b[1] - a[1]).slice(0, 15).map(([k, v]) => `  ${k} ${v}`).join("\n"));
  const d = {};
  for (const l of lines) { const k = l.slice(0, 10); d[k] = (d[k] || 0) + 1; }
  console.log("最近 7 天：");
  console.log(Object.entries(d).sort().slice(-7).map(([k, v]) => `  ${k} ${v} 次`).join("\n"));
  process.exit(0);
}
// 已回退到 feed.quanwenrss.com 的源：本机不再抓、不再写 KV，等服务恢复后由原订阅直接取。
const RETIRED = new Set(["edn-yaowen", "hbrchina-latest", "joongang-latest", "xueqiu-cn", "newyorker-magazine", "thepaper-latest", "chosun-all", "zhihu-latest", "xinhua-gj", "abcnews-latest", "hackernews-top", "nesslabs", "kcna-cn", "sputnik-latest", "cls-telegraph", "wallstreetcn-live"]);
const WATCH_SLUGS = new Set(["mywatch", "mywatch-report"]);
const wantWatch = only.some((s) => WATCH_SLUGS.has(s));
const slugs = (only.length ? only : sourceList().filter(s => !RETIRED.has(s))).filter((s) => !WATCH_SLUGS.has(s));

/* 多用户自选 feed：全局只抓一次，按同步码过滤生成各自 mywatch / mywatch-report，写入 D1 哈希行 */
async function pushWatchFeeds() {
  const feeds = await buildAllWatchFeeds(BASE);
  if (!feeds.length) { console.log("watch feeds: 0 feeds"); return; }
  let next = 0;
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (next < feeds.length) {
      const f = feeds[next++];
      const slug = f.slug;
      const xml = f.xml;
      const nItems = (xml.match(/<item>/g) || []).length;
      try {
        const r = await fetch(`${BASE}/push?k=${KEY}&slug=${slug}`, {
          method: "POST",
          headers: { "content-type": "application/xml" },
          body: xml,
        });
        const j = await r.json().catch(() => ({}));
        if (r.ok && j.ok) {
          try { appendFileSync(WLOG, `${new Date().toISOString()} ${slug} bytes=${xml.length}\n`); } catch (e) {}
        }
        console.log(`${slug.padEnd(30)} ${f.kind.padEnd(17)} items=${String(nItems).padEnd(3)} codes=${String(f.codes).padEnd(3)} bytes=${String(xml.length).padEnd(7)} ${j.ok ? "OK" : JSON.stringify(j)}`);
      } catch (e) {
        console.log(slug.padEnd(30), "ERR", String(e.message || e).slice(0, 80));
      }
    }
  }));
}
if (wantWatch) {
  try { await pushWatchFeeds(); }
  catch (e) { console.log("watch feeds ERR", String(e && e.message || e).slice(0, 100)); }
}

for (const slug of slugs) {
  const t0 = Date.now();
  for (let attempt = 0; attempt < 2; attempt++) {
  try {
    let xml = await buildFeed(slug, BASE);
    if (!xml) { console.log(slug, "skip (unknown)"); continue; }
    if (EACH_MIN[slug]) { const r0 = dropShortItems(xml, EACH_MIN[slug]); if (r0.dropped) { xml = r0.xml; console.log(`${slug} 逐篇剔除短稿 ${r0.dropped} 条`); } }
    try { xml = await translateTitles(xml); } catch (e) { console.log(slug, "translate ERR", e.message.slice(0,60)); }
    try { xml = await translateBodies(slug, xml); } catch (e) { console.log(slug, "bi ERR", e.message.slice(0,60)); }
    const nItems = (xml.match(/<item>/g) || []).length;
    if (nItems === 0) { console.log(`${slug.padEnd(24)} 跳过（0 条，不覆盖 KV 已有内容）`); continue; }
    const lens = [...xml.matchAll(/<content:encoded><!\[CDATA\[([\s\S]*?)\]\]><\/content:encoded>/g)]
      .map(m => m[1].replace(/<[^>]+>/g, "").replace(/\s/g, "").length).sort((a, b) => a - b);
    const median = lens.length ? lens[Math.floor(lens.length / 2)] : 0;
    const fb = (xml.match(/<!--ft-fallback-->/g) || []).length;
    const okRatio = 1 - fb / nItems;
    const MINCHAR = Number(process.env.MINCHAR || MINCHAR_MAP[slug] || 400);
    const needMedian = !INLINE_SLUGS.has(slug);
    const strict = !INLINE_SLUGS.has(slug) && !TITLE_ONLY.has(slug);
    if (strict && (okRatio < 0.5 || (needMedian && median < MINCHAR))) {
      console.log(`${slug.padEnd(24)} 跳过（正文命中 ${(okRatio * 100).toFixed(0)}%、中位 ${median} 字，判定未拿到全文，不覆盖 KV）`);
      continue;
    }
    let cur = "";
    let ageSec = 1e9;
    try {
      const g = await fetch(`${BASE}/feed/${slug}.xml?k=${KEY}&src=kv&r=${Math.random()}&token=${encodeURIComponent(process.env.WATCH_TOKEN || "")}`, { headers: { "user-agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(20000) });
      if (g.ok) {
        cur = await g.text();
        const a = Number(g.headers.get("x-ft-age"));
        if (!isNaN(a)) ageSec = a;
      }
    } catch (e) {}
    // 内容没变也要定期重写一次：D1 里的 at 是“最后一次跑到”的时间，
    // 状态页靠它区分“跑了但没新内容”和“根本没跑”。超过 12 小时没写入就刷新一次。
    if (!process.env.FORCE && cur && sig(cur) === sig(xml) && ageSec < 43200) {
      console.log(`${slug.padEnd(24)} 内容未变（${nItems} 条），距上次写入 ${Math.round(ageSec/60)} 分钟，跳过`);
      continue;
    }
    const r = await fetch(`${BASE}/push?k=${KEY}&slug=${slug}`, {
      method: "POST",
      headers: { "content-type": "application/xml" },
      body: xml
    });
    const j = await r.json().catch(() => ({}));
    const items = (xml.match(/<item>/g) || []).length;
    if (r.ok && j.ok) { try { appendFileSync(WLOG, `${new Date().toISOString()} ${slug} bytes=${xml.length}\n`); } catch (e) {} }
    console.log(`${slug.padEnd(24)} http=${r.status} items=${items} bytes=${xml.length} ${j.ok ? "OK" : JSON.stringify(j)} ${Date.now() - t0}ms`);
  } catch (e) {
    if (attempt === 0 && /fetch failed|timeout|ECONN/i.test(e.message)) {
      await new Promise(r => setTimeout(r, 3000));
      continue;
    }
    console.log(slug.padEnd(24), "ERR", e.message.slice(0, 80));
  }
  break;
  }
}