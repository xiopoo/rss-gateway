import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
import { viaProxy } from "./proxy.mjs";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { fetchArticle, sanitize, polishHtml } from "./extract.mjs";

const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const ROOT = path.dirname(new URL(import.meta.url).pathname);
const CACHE = path.join(ROOT, "cache");
fs.mkdirSync(CACHE, { recursive: true });

// 判断是否为站点首页/栏目根页（不是文章）
function isRootPage(u) {
  try {
    const x = new URL(u);
    const p = x.pathname.replace(/\/+$/, "");
    if (p === "") return true;
    if (/^\/[a-z]{2}(-[a-z]{2})?$/i.test(p)) return true;
    if (/^\/(chinese|zh|cn|en|de|world|china|news)$/i.test(p)) return true;
    const seg = p.split("/").filter(Boolean);
    if (seg.length <= 1 && /([?&]maca=|\/index\.html?$)/.test(u)) return true;
    return false;
  } catch { return false; }
}

const FT_KEY = process.env.FT_KEY || process.env.DEBUGKEY || "";
const ftProxy = u => `https://rss-gateway.pages.dev/tf/ftfetch?k=${FT_KEY}&raw=1&u=${encodeURIComponent(u)}`;

async function raw(url, opt = {}) {
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await fetch(url, {
        headers: {
          "user-agent": UA,
          accept: "text/html,application/json,*/*",
          "accept-language": "zh-CN,zh;q=0.9",
          ...(opt.headers || {})
        },
        method: opt.method || "GET",
        body: opt.body,
        signal: AbortSignal.timeout(25000)
      });
      return { status: r.status, text: await r.text() };
    } catch (e) {
      lastErr = e;
      await new Promise(r => setTimeout(r, 700 * (attempt + 1)));
    }
  }
  throw lastErr;
}

const BAD_TITLE = /论坛|年会|启动仪式|颁奖|峰会|在一起，向未来|宣传活动|正式启动|印发《|分享会|披露|主力资金|主力净流|减持|卖出|买入|增持|内部人交易|裁员|薪酬|信贷协议|委托声明|回购方案|激励计划|控糖时代|三季报|年报|季报|业绩预告|中标|签订|订单|股东大会|持股变动|股权激励|大宗交易|龙虎榜|涨停|跌停|机构调研|评级|目标价|招股|上市公告|要约收购|重组进展|人事变动|任命|辞职|离任|新任|换届/;
const SOURCES = {
  "bjnews-24h": {
    title: "新京报 · 24小时", site: "https://www.bjnews.com.cn/", limit: 20,
    async index() {
      const { text } = await raw("https://www.bjnews.com.cn/");
      const seen = new Set(), out = [];
      for (const m of text.matchAll(/href="(https?:\/\/[^"]*?detail\/(\d{13,})\.html)"/g)) {
        if (seen.has(m[2])) continue;
        seen.add(m[2]);
        out.push({ id: m[2], url: m[1] });
        if (out.length >= 40) break;
      }
      return out;
    }
  },
  "thepaper-latest": {
    title: "澎湃新闻 · 最新", site: "https://m.thepaper.cn/", limit: 20,
    async index() {
      const { text } = await raw("https://m.thepaper.cn/");
      const seen = new Set(), out = [];
      for (const m of text.matchAll(/newsDetail_forward_(\d+)/g)) {
        if (seen.has(m[1])) continue;
        seen.add(m[1]);
        out.push({ id: m[1], url: "https://m.thepaper.cn/newsDetail_forward_" + m[1] });
        if (out.length >= 40) break;
      }
      return out;
    }
  },
  "36kr-latest": {
    // 官方 feed 直接给全文（description 里是 <p> 正文），不再抓文章页：
    // 36kr 的 WAF 对机房 IP 一律返回"安全检测"页，沙箱和洛杉矶 VPS 都抓不到正文（2026-12-08 实测）
    title: "36氪 · 最新", site: "https://36kr.com/", limit: 20,
    async index() {
      const { text } = await raw("https://www.36kr.com/feed");
      const out = [];
      for (const m of text.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
        const b = m[1];
        const u = (/<link>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/link>/.exec(b) || [])[1] || "";
        const t = (/<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/.exec(b) || [])[1] || "";
        const d = (/<pubDate>([\s\S]*?)<\/pubDate>/.exec(b) || [])[1] || "";
        const desc = (/<description>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/description>/.exec(b) || [])[1] || "";
        const link = u.trim();
        if (!/^https?:\/\/(www\.)?36kr\.com\/p\//.test(link)) continue;
        const html = desc.trim();
        const plain = html.replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
        if (plain.length < 300) continue;
        out.push({
          id: link.replace(/\?.*$/, ""),
          url: link.replace(/\?.*$/, ""),
          title: t.replace(/<!\[CDATA\[|\]\]>/g, "").trim(),
          pub: d.replace(/\s+/g, " ").trim(),
          art: { ok: true, html, text: plain, chars: plain.length, title: t.trim(), imgs: [], date: d }
        });
        if (out.length >= 20) break;
      }
      return out;
    }
  },
  "eeo-jingjiguanchabao": {
    gver: "h3",
    title: "经济观察报", site: "https://www.eeo.com.cn/", limit: 20, conc: 2, gap: 200,
    // 自建：栏目页取 /YYYY/MMDD/<id>.shtml，日期从 URL 反推，正文取 div.xx_boxsing
    pick: "div.xx_boxsing",
    minPick: 500,
    async index() {
      const seen = new Set(), out = [];
      for (const page of ["https://www.eeo.com.cn/", "https://www.eeo.com.cn/jg/tuijian/jingjiguanchabao/"]) {
        let text = "";
        try { text = (await raw(page)).text; } catch (e) { continue; }
        for (const m of text.matchAll(/https?:\/\/www\.eeo\.com\.cn\/(\d{4})\/(\d{2})(\d{2})\/(\d+)\.shtml/g)) {
          const [, y, mo2, d, id] = m;
          if (seen.has(id)) continue;
          // 只要 10 天内的稿，挡掉首页挂着的活动页/旧专题
          const t = Date.parse(`${y}-${mo2}-${d}T08:00:00+08:00`);
          if (!(Date.now() - t < 10 * 864e5)) continue;
          seen.add(id);
          out.push({ id: "eeo:" + id, url: `http://www.eeo.com.cn/${y}/${mo2}${d}/${id}.shtml`, pub: `${y}-${mo2}-${d}T08:00:00+08:00` });
          if (out.length >= 30) return out;
        }
      }
      return out;
    }
  },
  // HBR：官网 hbrchina.org 已下线、feeds.hbr.org 走 CF 525，改抓 hbr.org 主站
  // 付费墙只放前几百字（摘要级），标题为英文，由推送端翻译
  "hbrchina-latest": {
    gver: "h4",
    title: "哈佛商业评论", site: "https://hbr.org/", limit: 18, conc: 2, gap: 250,
    async index() {
      const seen = new Set(), out = [];
      const pages = [
        "https://hbr.org/the-latest",
        "https://hbr.org/topic/leadership",
        "https://hbr.org/topic/strategy",
        "https://hbr.org/topic/innovation",
        "https://hbr.org/topic/technology"
      ];
      for (const pg of pages) {
        let html = "";
        try {
          const r = await fetch(viaProxy(pg), { headers: { "user-agent": UA, accept: "text/html,*/*", "accept-language": "en-US,en;q=0.9" }, signal: AbortSignal.timeout(25000) });
          if (r.ok) html = await r.text();
        } catch (e) { continue; }
        for (const m of html.matchAll(/href="(\/20\d{2}\/\d{2}\/[a-z0-9][a-z0-9-]{5,})"/g)) {
          const id = m[1].slice(1);
          if (seen.has(id)) continue;
          seen.add(id);
          out.push({ id, url: "https://hbr.org" + m[1] });
          if (out.length >= 26) break;
        }
      }
      return out;
    }
  },
  "ifanr-latest": {
    title: "爱范儿", site: "https://www.ifanr.com/", limit: 20,
    async index() {
      const { text } = await raw("https://www.ifanr.com/feed");
      const out = [];
      for (const m of text.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
        const b = m[1];
        const u = (/<link>([\s\S]*?)<\/link>/.exec(b) || [])[1] || "";
        const t = (/<title>([\s\S]*?)<\/title>/.exec(b) || [])[1] || "";
        const d = (/<pubDate>([\s\S]*?)<\/pubDate>/.exec(b) || [])[1] || "";
        const id = (/<guid[^>]*>([\s\S]*?)<\/guid>/.exec(b) || [])[1] || u;
        if (u && !/^https?:\/\/[^/]+\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?$/.test(u.trim())) out.push({ id, url: u, title: t.replace(/<!\[CDATA\[|\]\]>/g, "").trim(), pub: d });
      }
      return out.slice(0, 25);
    }
  },
  "guokr-science": {
    title: "果壳 · 科学人", site: "https://www.guokr.com/", limit: 20,
    async index() {
      const { text } = await raw("https://www.guokr.com/feed/science/");
      const out = [];
      for (const m of text.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
        const b = m[1];
        const u = (/<link>([\s\S]*?)<\/link>/.exec(b) || [])[1] || "";
        const t = (/<title>([\s\S]*?)<\/title>/.exec(b) || [])[1] || "";
        const d = (/<pubDate>([\s\S]*?)<\/pubDate>/.exec(b) || [])[1] || "";
        const id = (/<guid[^>]*>([\s\S]*?)<\/guid>/.exec(b) || [])[1] || u;
        if (u && !/^https?:\/\/[^/]+\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?$/.test(u.trim())) out.push({ id, url: u, title: t.replace(/<!\[CDATA\[|\]\]>/g, "").trim(), pub: d });
      }
      return out.slice(0, 25);
    }
  }
};


const FEEDS = {"jfjb-yw": "https://www.81.cn/rss.xml", "nhkworld-zh": "https://www3.nhk.or.jp/rss/news/cat0.xml", "rci-zh-hans-latest": "https://www.rcinet.ca/zh/feed/", "sputnik-latest": "https://sputniknews.cn/export/rss2/archive/index.xml", "chosun-all": "https://www.chosun.com/arc/outboundfeeds/rss/?outputType=xml", "rfi-latest": "https://www.rfi.fr/cn/rss", "dw-latest": "https://rss.dw.com/rdf/rss-chi-all", "cnbeta-all": "https://www.cnbeta.com.tw/backend.php", "nikkei-latest": "https://cn.nikkei.com/rss", "zaobao-latest": "https://www.zaobao.com.sg/rss/realtime/china", "nytimes-cn": "https://cn.nytimes.com/rss/", "innomad": "https://innomad.io/rss", "qiushi-yw": "http://www.qstheory.cn/rss/qstheory.xml", "edn-yaowen": "https://www.ednchina.com/rss", "kyodo-latest": "https://china.kyodonews.net/rss/all.xml", "joongang-latest": "https://cn.joongang.co.kr/rss", "cna-headlines": "https://www.cna.com.tw/rss/aall.aspx"};

function feedSource(slug, feed, title, site, limit) {
  return {
    title, site: site || feed, limit: limit || 15,
    async index() {
      const { text } = await raw(viaProxy(feed));
      const out = [];
      for (const m of text.matchAll(/<item[\s\S]*?<\/item>/g)) {
        const b = m[0];
        const u = (/<link>([\s\S]*?)<\/link>/.exec(b) || [])[1] || "";
        const t = (/<title>([\s\S]*?)<\/title>/.exec(b) || [])[1] || "";
        const d = (/<pubDate>([\s\S]*?)<\/pubDate>/.exec(b) || [])[1] || "";
        const g = (/<guid[^>]*>([\s\S]*?)<\/guid>/.exec(b) || [])[1] || u;
        const desc = (/<description>([\s\S]*?)<\/description>/.exec(b) || [])[1] || "";
        const link = u.replace(/<!\[CDATA\[|\]\]>/g, "").trim();
        if (!link || !/^https?:/.test(link)) continue;
        if (isRootPage(link)) continue; // 首页/栏目根页，不是文章
        out.push({
          id: ((g.replace(/<!\[CDATA\[|\]\]>/g, "").trim()) || link).replace(/#\S*$/, ""),
          url: link,
          title: t.replace(/<!\[CDATA\[|\]\]>/g, "").trim(),
          pub: d,
          summary: desc.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim()
        });
        if (out.length >= (limit || 15)) break;
      }
      return out;
    }
  };
}

const FEED_TITLES = {"jfjb-yw": ["解放军报 · 要闻", "http://www.81.cn/"], "nhkworld-zh": ["NHK 华语", "https://www3.nhk.or.jp/nhkworld/zh/"], "rci-zh-hans-latest": ["加拿大国际广播 · 中文", "https://www.rcinet.ca/zh/"], "sputnik-latest": ["俄罗斯卫星通讯社 · 中文", "https://sputniknews.cn/"], "chosun-all": ["朝鲜日报 · 中文", "https://cnnews.chosun.com/"], "rfi-latest": ["法广 · 中文", "https://www.rfi.fr/cn/"], "dw-latest": ["德国之声 · 中文", "https://www.dw.com/zh/"], "cnbeta-all": ["cnBeta", "https://www.cnbeta.com.tw/"], "nikkei-latest": ["日经中文网", "https://cn.nikkei.com/"], "zaobao-latest": ["联合早报 · 中国即时", "https://www.zaobao.com.sg/"], "nytimes-cn": ["纽约时报中文网", "https://cn.nytimes.com/"], "innomad": ["Innomad", "https://innomad.io/"], "qiushi-yw": ["求是网 · 要闻", "http://www.qstheory.cn/"], "edn-yaowen": ["EDN 电子技术设计 · 要闻", "https://www.ednchina.com/"], "kyodo-latest": ["共同社 · 中文", "https://china.kyodonews.net/"], "joongang-latest": ["中央日报 · 中文", "https://cn.joongang.co.kr/"], "cna-headlines": ["中央社 · 头条", "https://www.cna.com.tw/"], "hbrchina-latest": ["哈佛商业评论", "https://hbr.org/"]};

const PICK_RULES = {};
for (const [slug, feed] of Object.entries(FEEDS)) {
  if (SOURCES[slug]) continue;
  const meta = FEED_TITLES[slug] || [slug, feed];
  SOURCES[slug] = feedSource(slug, feed, meta[0], meta[1]);
  if (PICK_RULES[slug]) SOURCES[slug].pick = PICK_RULES[slug];
}
// 纽约时报中文网：官方总源一次给 20 条（默认 15 会砍掉末尾几篇），正文在 .article-body 里
SOURCES["nytimes-cn"] = feedSource("nytimes-cn", "https://cn.nytimes.com/rss/", "纽约时报中文网", "https://cn.nytimes.com/", 20);
SOURCES["nytimes-cn"].pick = ".article-body";
SOURCES["nytimes-cn"].sortByPub = true;
SOURCES["nytimes-cn"].gvOverride = "";


// RSSHub 等源把 HTML 转义后塞进 description，必须还原，否则阅读器里显示的是 &lt;p&gt; 这种字面标签
function unescHtml(x) {
  let t = String(x || "");
  if (!/&lt;|&gt;|&quot;|&#\d+;/.test(t)) return t;
  return t
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'")
    .replace(/&#x27;/gi, "'").replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

// ---- 直接用第三方现成源自带的正文（RSSHub / feedburner 等），不再回抓原站 ----
function feedSourceInline(slug, feed, title, site, limit, minArt) {
  return {
    title, site: site || feed, limit: limit || 15,
    async index() {
      const { text } = await raw(viaProxy(feed));
      const out = [];
      for (const m of text.matchAll(/<item[\s\S]*?<\/item>/g)) {
        const b = m[0];
        const u = (/<link>([\s\S]*?)<\/link>/.exec(b) || [])[1] || "";
        const t = (/<title>([\s\S]*?)<\/title>/.exec(b) || [])[1] || "";
        const d = (/<pubDate>([\s\S]*?)<\/pubDate>/.exec(b) || [])[1] || "";
        const raw = ((/<content:encoded>([\s\S]*?)<\/content:encoded>/.exec(b) || /<description>([\s\S]*?)<\/description>/.exec(b) || [])[1] || "").replace(/^<!\[CDATA\[/, "").replace(/\]\]>$/, "").trim();
        // 有些源（雪球）是「CDATA 里再转义一层」，解一次还不够
        let dh = raw;
        for (let i = 0; i < 3 && /&lt;|&gt;/.test(dh); i++) dh = unescHtml(dh);
        // 华尔街见闻等站点用飞书文档发稿，段落带 data-path-to-node / p-rc_* 之类的编辑器属性，去掉
        dh = dh.replace(/\s(?:data-path-to-node|data-block-id|data-node-id|data-lark-html-role)="[^"]*"/gi, "")
               .replace(/\sid="p-rc_[^"]*"/gi, "")
               .replace(/\sdir="(?:ltr|rtl)"/gi, "");
        dh = dh.replace(/^<!\[CDATA\[/, "").replace(/\]\]>$/, "").trim();
        // WordPress 系 feed 的 link 里 & 常写成 &#038;（Ness Labs 等），不解码会被再转义成 &amp;#038; 把链接弄坏
        const link = u.replace(/<!\[CDATA\[|\]\]>/g, "").replace(/&amp;/g, "&").replace(/&#0*38;|&#x0*26;/gi, "&").trim();
        if (!link || !/^https?:/.test(link)) continue;
        // 上游自带的 guid 优先原样沿用，用于和直通/镜像层保持同一套 id（见 rawGuid）
        const gi = (((/<guid[^>]*>([\s\S]*?)<\/guid>/.exec(b) || [])[1]) || "").replace(/<!\[CDATA\[|\]\]>/g, "").trim();
        const flat = strip(dh);
        const chars = flat.replace(/\s/g, "").length;
        out.push({
          id: link, url: link, guid: gi || link,
          title: t.replace(/<!\[CDATA\[|\]\]>/g, "").trim(),
          pub: d,
          summary: flat.slice(0, 300),
          art: chars >= (minArt || 500) ? { ok: true, html: dh, text: flat, chars, title: "", imgs: 0 } : undefined
        });
        if (out.length >= (limit || 15)) break;
      }
      return out;
    }
  };
}
SOURCES["huxiu-tech"] = Object.assign(feedSourceInline("huxiu-tech", ftProxy("https://hub.slarker.me/huxiu/article"), "虎嗅 · 最新", "https://www.huxiu.com/", 20), { gver: "h2" });
SOURCES["zaobao-latest"] = Object.assign(feedSourceInline("zaobao-latest", "https://hub.slarker.me/zaobao/realtime/china", "联合早报 · 中国即时", "https://www.zaobao.com.sg/", 20), { gver: "h2", keepAll: true });
SOURCES["guokr-science"] = Object.assign(feedSourceInline("guokr-science", "https://hub.slarker.me/guokr/scientific", "果壳 · 科学人", "https://www.guokr.com/", 15), { gver: "h2" });
// 雪球官方只剩这一个热帖 RSS（/hots/topic/rss），个股短帖流走 JSON API 被阿里 WAF 拦
// rawGuid：网关对这条源还有一层 override 直通上游，直通给出的 guid 是裸链接。
// 引擎侧必须沿用同一套 guid，否则 KV 新鲜/过期交替时，同一批文章会被阅读器当成新文章重复入库。
SOURCES["xueqiu-hots"] = Object.assign(feedSourceInline("xueqiu-hots", "https://xueqiu.com/hots/topic/rss", "雪球 · 热帖", "https://xueqiu.com/", 20, 600), { rawGuid: true });
// 历史遗留的同源别名：内容与 xueqiu-hots 完全一致，仅在旧客户端仍订阅时才用，不要新建订阅
SOURCES["xueqiu-hot"] = Object.assign(feedSourceInline("xueqiu-hot", "https://xueqiu.com/hots/topic/rss", "雪球 · 热门", "https://xueqiu.com/", 20, 600), { rawGuid: true });
SOURCES["cna-headlines"] = Object.assign(feedSourceInline("cna-headlines", "https://feeds.feedburner.com/rsscna/mainland", "中央社 · 两岸", "https://www.cna.com.tw/", 20), { gver: "h2" });

SOURCES["reuters-latest"] = { title: "路透社 · 世界", site: "https://www.reuters.com/world/", limit: 20, mirror: "https://feed.quanwenrss.com/feed/reuters-latest.xml" };
SOURCES["reuters-markets"] = { title: "路透社 · 市场", site: "https://www.reuters.com/markets/", limit: 12, mirror: "https://feed.quanwenrss.com/feed/reuters-markets.xml" };
SOURCES["wallstreetcn-live"] = Object.assign(feedSourceInline("wallstreetcn-live", "https://hub.slarker.me/wallstreetcn/live/global", "华尔街见闻 · 快讯", "https://wallstreetcn.com/live/global", 30, 60), { gver: "h2" });
SOURCES["wallstreetcn-news"] = Object.assign(feedSourceInline("wallstreetcn-news", "https://hub.slarker.me/wallstreetcn/news/global", "华尔街见闻 · 资讯", "https://wallstreetcn.com/news/global", 20), { gver: "h2" });
const CVER = "v10";
function cpath(id) { return path.join(CACHE, crypto.createHash("sha1").update(CVER + ":" + String(id)).digest("hex") + ".json"); }
function cget(id, ttl = 72) {
  try {
    const j = JSON.parse(fs.readFileSync(cpath(id), "utf8"));
    if (Date.now() - j.at < ttl * 3600e3) return j;
  } catch {}
  return null;
}
function cset(id, v) { try { fs.writeFileSync(cpath(id), JSON.stringify({ ...v, at: Date.now() })); } catch {} }

const esc = s => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const strip = h => String(h ?? "").replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
const SITE_NAME = /(新京报|经济观察网|经济观察报|澎湃新闻|36氪|南方周末|财联社|第一财经|界面新闻|果壳|爱范儿|新华网|人民网|央视网)/;

function cleanTitle(t) {
  let s = String(t ?? "").replace(/\s+/g, " ").trim();
  s = s.replace(/\s*[_|｜]\s*[^_|｜]{2,18}$/g, "");
  s = s.replace(/\s+[-—–]\s+[^-—–]{2,18}$/g, m => (SITE_NAME.test(m) ? "" : m));
  return s.trim();
}

function rfc822(t) {
  if (!t) return new Date().toUTCString();
  const d = new Date(typeof t === "number" ? t : t);
  if (isNaN(d.getTime())) return new Date().toUTCString();
  // 未来日期（HBR 这类把下一期排期写成 datePublished）会在阅读器里永远置顶，压到当前时间之前
  const cap = Date.now() - 60e3;
  return new Date(Math.min(d.getTime(), cap)).toUTCString();
}

// 发布时间去并列：同一批文章时间戳完全相同时，阅读器没有确定的先后，
// Mac 和 iPhone 会各按自己的内部顺序排，表现为"两端顺序不一样"。
// 这里给并列的第 2 条起逐条挪 1 秒：优先往后挪（不跨日、不动日期），
// 会撞到"当前时间"时改为往前挪。每源最多调 600 秒，超出就放弃（不折腾）。
function dedupePubDates(xml) {
  const cap = Date.now() - 120e3;
  const used = new Set();
  return String(xml).replace(/<pubDate>([\s\S]*?)<\/pubDate>/g, (m, s) => {
    const t0 = Date.parse(String(s).trim());
    if (isNaN(t0)) return m;
    let t = t0;
    if (used.has(t)) {
      let k = 1;
      while (k <= 600) {
        const f = t0 + k * 1000;
        if (f <= cap && !used.has(f)) { t = f; break; }
        const b = t0 - k * 1000;
        if (!used.has(b)) { t = b; break; }
        k++;
      }
    }
    used.add(t);
    return t === t0 ? m : `<pubDate>${new Date(t).toUTCString()}</pubDate>`;
  });
}

// 发布时间固化：部分源（如南方人物周刊）列表页不给日期，原先 pubDate 会退化成"本轮抓取时间"，
// 结果每轮整批文章都被阅读器当成刚发布的新文章，反复出现、反复置顶。
// 这里把"首次见到这篇的时间"记进本地表，之后永远复用，保证 pubDate 稳定。
const PUBMAP = path.join(CACHE, "pub_map.json");
let pubMap = {};
try { pubMap = JSON.parse(fs.readFileSync(PUBMAP, "utf8")) || {}; } catch (e) { pubMap = {}; }
let pubDirty = false;
function stablePub(slug, id) {
  const k = slug + ":" + String(id ?? "").replace(/#\S*$/, "");
  if (!pubMap[k]) { pubMap[k] = Date.now(); pubDirty = true; }
  return pubMap[k];
}
function savePubMap() {
  if (!pubDirty) return;
  try { fs.writeFileSync(PUBMAP, JSON.stringify(pubMap)); pubDirty = false; } catch (e) { }
}

// guid 固化：同一篇文章只认一个 guid。
// 背景：xueqiu-hots 这类源在网关上有两条产线——KV 里的引擎版（guid 带 slug 前缀）
// 和 override 直通上游（guid 是裸链接）。KV 过期回落到直通时，同一批文章因为 guid
// 变了被阅读器当新文章再存一遍，6 小时一轮，重复越攒越多。
// rawGuid 的源改为直接沿用上游 guid，并用「去协议/去 www/去 query」的规范键锁死首次值，
// 防止上游偶尔在 www 前缀上抖动造成新的重复。
const GUIDMAP = path.join(CACHE, "guid_map.json");
let guidMap = {};
try { guidMap = JSON.parse(fs.readFileSync(GUIDMAP, "utf8")) || {}; } catch (e) { guidMap = {}; }
let guidDirty = false;
function canonKey(slug, it) {
  let s = String(it.guid || it.url || it.id || "").trim();
  s = s.replace(/^https?:\/\//i, "").replace(/^www\./i, "").replace(/[?#].*$/, "").replace(/\/+$/, "");
  return slug + ":" + s;
}
function stableGuid(slug, it) {
  const k = canonKey(slug, it);
  const raw = String(it.guid || it.url || it.id || "").trim();
  if (!guidMap[k]) { guidMap[k] = raw; guidDirty = true; }
  return guidMap[k];
}
function saveGuidMap() {
  if (!guidDirty) return;
  try { fs.writeFileSync(GUIDMAP, JSON.stringify(guidMap)); guidDirty = false; } catch (e) { }
}


// 原样转发上游全文源（用于付费墙源：内容取自 quanwenrss，只截取前 N 条以控制体积）
async function buildMirror(slug, s, baseUrl) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 120000);
  let xml = "";
  try {
    const r = await fetch(s.mirror, { headers: { "user-agent": "Mozilla/5.0 (compatible; rss-zh/1.0)", accept: "application/rss+xml, application/xml;q=0.9, */*;q=0.8" }, signal: ctrl.signal });
    if (!r.ok) throw new Error("http " + r.status);
    xml = await r.text();
  } finally { clearTimeout(timer); }
  const rawItems = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].map(m => m[1]).slice(0, s.limit || 12);
  const esc = t => String(t).replace(/&(?!amp;|lt;|gt;|quot;|#\d+;|#x[0-9a-fA-F]+;)/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const built = rawItems.map((it, i) => {
    const g = (it.match(/<guid[^>]*>([\s\S]*?)<\/guid>/) || [])[1] || (it.match(/<link>([\s\S]*?)<\/link>/) || [])[1] || String(i);
    let body = it.replace(/<guid[\s\S]*?<\/guid>/, "").replace(/<\/item>\s*$/, "");
    if (s.mdFix) {
      // 上游漏出来的 markdown / 导航目录在这里统一转成正常 HTML
      body = body.replace(/<content:encoded><!\[CDATA\[([\s\S]*?)\]\]><\/content:encoded>/g,
        (m, c) => "<content:encoded><![CDATA[" + s.mdFix(c) + "]]></content:encoded>");
      const txt = strip((body.match(/<content:encoded><!\[CDATA\[([\s\S]*?)\]\]><\/content:encoded>/) || [])[1] || "");
      if (txt.length < (s.minBody || 150)) return "";
    }
    return "<item><guid isPermaLink=\"false\">" + esc(slug + ":" + g.trim()) + "</guid>" + body + "</item>";
  }).filter(Boolean).join("\n");
  const out = '<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:media="http://search.yahoo.com/mrss/">\n<channel>\n<title>' + esc(s.title || slug) + '</title>\n<link>' + esc(s.site || s.mirror) + '</link>\n<description>' + esc(s.title || slug) + '（全文转发）</description>\n<language>zh-cn</language>\n<lastBuildDate>' + new Date().toUTCString() + '</lastBuildDate>\n<atom:link href="' + esc((baseUrl || "") + "/tf/feed/" + slug + ".xml") + '" rel="self" type="application/rss+xml"/>\n' + built + "\n</channel>\n</rss>";
  return dedupePubDates(out);
}

export async function buildFeed(slug, baseUrl) {
  const s = SOURCES[slug];
  if (!s) return null;
  if (s.buildXml) return await s.buildXml(slug, baseUrl);
  if (s.mirror) return await buildMirror(slug, s, baseUrl);
  // gvOverride 允许某个源沿用历史 guid 前缀，避免改了源定义后阅读器把同一篇文章当成新条目
  const gv = s.gvOverride !== undefined ? s.gvOverride : ":" + (s.gvp || "f2") + "-" + (s.gver || "h4");
  const idx = (await s.index()).slice(0, s.limit || 20);
  const items = [];
  const queue = [...idx];
  const conc = Number(s.conc || 3);
  const gap = Number(s.gap || 0);
  await Promise.all(Array.from({ length: conc }, async () => {
    while (queue.length) {
      const it = queue.shift();
      if (!it) break;
      if (gap) await new Promise(r => setTimeout(r, gap));
      let art = it.art || cget(it.id);
      if (!art) {
        const a = await fetchArticle(it.url, s.pick, s.minPick);
        art = a.ok
          ? { ok: true, html: a.html, text: a.text, chars: a.chars, title: a.title, imgs: a.imgs, date: a.date }
          : { ok: false, chars: 0 };
        if (art.ok && (art.chars || 0) >= 400) cset(it.id, art);
      }
      items.push({ ...it, art });
    }
  }));
  // 上游列表页常把同一篇文章给两遍（专题卡+正文卡），按链接和标题各去一次重
  const seenID = new Set(), seenTT = new Set();
  const uniq = items.filter(it => {
    const k = String(it.id || it.url || "").trim();
    const t = String(it.title || "").replace(/\s+/g, "");
    if (k && seenID.has(k)) return false;
    if (t.length > 8 && seenTT.has(t)) return false;
    if (k) seenID.add(k);
    if (t.length > 8) seenTT.add(t);
    return true;
  });
  // 正文命中黑词（智讯尾注、登录框、导航）的条目直接剔除
  if (s.skipText) {
    const re = new RegExp(s.skipText);
    for (let i = uniq.length - 1; i >= 0; i--) {
      const a = uniq[i].art;
      if (a && a.ok && a.text && re.test(a.text)) uniq.splice(i, 1);
    }
  }
  // 官方源常按编辑推荐排序（纽约时报中文网首条是 3 号的评论），这类源按发布时间倒序输出
  const ordered = (s.sortByPub && uniq.every(it => it.pub && !isNaN(Date.parse(it.pub))))
    ? uniq.slice().sort((a, b) => Date.parse(b.pub) - Date.parse(a.pub))
    : uniq;
  // 活动稿/软文混进列表页（经观首页常有），与新闻无关，整条不发
  const JUNK_TITLE = /分享会|论坛|峰会|启动仪式|颁奖|在一起，向未来|宣传活动|正式启动|印发《|揭牌|签约仪式|发布会现场/;
  const noJunk = s.allowJunkTitle ? ordered : ordered.filter(it => !JUNK_TITLE.test(String(it.title || it.art?.title || "")));
  // 短残条（专题页/活动页/图片说明）一律不放进正文位，宁可少几条也不要“只有链接”的条目
  const clean = s.dropPat ? noJunk.filter(it => !(it.art && it.art.ok && s.dropPat.test(it.art.html || ""))) : noJunk;
  const strong = clean.filter(it => it.art && it.art.ok && (it.art.chars || 0) >= 800);
  const mid = clean.filter(it => it.art && it.art.ok && (it.art.chars || 0) >= 350);
  const fin = s.keepAll ? ordered.slice(0, s.limit || 20)
    : strong.length >= 4 ? strong
    : (mid.length >= 4 ? mid
      : clean.slice().sort((a, b) => (b.art?.chars || 0) - (a.art?.chars || 0)).slice(0, 8));
  const polishedRaw = await Promise.all(fin.map(it => it.art?.ok ? polishHtml(it.art.html) : Promise.resolve("")));
  // 最后一道闸：正文里只要出现站点模板/登录框/markdown 专题页痕迹，整条不发布
  const JUNK_HTML = /!\[Image|点击报名按钮|<p>\s*#{2,}\s|用户名登录|还没有账号|\*\s{2,}\[(推荐|要闻聚焦|开篇)\]|扫码关注|下载客户端/;
  const keepIdx = fin.map((it, i) => (JUNK_HTML.test(polishedRaw[i] || "") ? -1 : i)).filter(i => i >= 0);
  const finKeep = keepIdx.map(i => fin[i]);
  const polished = keepIdx.map(i => polishedRaw[i]);
  const body = finKeep.map((it, bi) => {
    let title = cleanTitle(it.title || it.art?.title || strip(it.art?.text || "").slice(0, 60));
    if (s.titleSuffix) title = title.replace(new RegExp("\\s*" + s.titleSuffix + "\\s*$"), "").trim();
    let content = it.art?.ok ? polished[bi] : "";
    if (content && s.post) content = s.post(content, title, it);
    const summary = (it.summary || (it.art?.ok ? it.art.text.slice(0, 180) : "")).replace(/\s+/g, " ").trim();
    const guidVal = s.rawGuid ? stableGuid(slug, it) : (slug + gv + ":" + String(it.id).replace(/#\S*$/, ""));
    return `    <item>
      <title>${esc(title)}</title>
      <link>${esc(it.url)}</link>
      <guid isPermaLink="false">${esc(guidVal)}</guid>
      <pubDate>${rfc822(it.pub || (it.art && it.art.date) || stablePub(slug, it.id))}</pubDate>
      <description>${esc(summary.slice(0, 300))}</description>
      <content:encoded><![CDATA[${content || "<!--ft-fallback--><p>" + esc(summary) + "</p>"}]]></content:encoded>
    </item>`;
  }).join("\n");
  savePubMap();
  saveGuidMap();
  const self = `${baseUrl || "http://127.0.0.1:8787"}/${slug}.xml`;
  return dedupePubDates(`<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:media="http://search.yahoo.com/mrss/">
  <channel>
    <title>${esc(s.title)}</title>
    <link>${esc(s.site)}</link>
    <description>${esc(s.title)} 全文 RSS（自建）</description>
    <language>zh-cn</language>
    <lastBuildDate>${new Date().toUTCString()}</lastBuildDate>
    <atom:link href="${esc(self)}" rel="self" type="application/rss+xml"/>
${body}
  </channel>
</rss>
`);
}


// ================= 2026-12-06 补源：把冻结/失效的源接回可更新的上游 =================
// 原生 RSS（含付费墙媒体，保留其自带的摘要/正文，不再回抓，避免被判"未拿到全文"）
const RSS_ADD = {
  "wsj-latest": ["https://feeds.content.dowjones.io/public/rss/RSSWorldNews", "华尔街日报 · 头版", "https://www.wsj.com/"],
  "wsj-markets": ["https://feeds.content.dowjones.io/public/rss/RSSMarketsMain", "华尔街日报 · 市场与金融", "https://www.wsj.com/"],
  "nytimes-latest": ["https://rss.nytimes.com/services/xml/rss/nyt/HomePage.xml", "纽约时报 · 最新", "https://www.nytimes.com/"],
  "economist-asia": ["https://www.economist.com/asia/rss.xml", "经济学人 · 亚洲", "https://www.economist.com/asia"],
  "economist-europe": ["https://www.economist.com/europe/rss.xml", "经济学人 · 欧洲", "https://www.economist.com/europe"],
  "economist-finance-and-economics": ["https://www.economist.com/finance-and-economics/rss.xml", "经济学人 · 金融与经济", "https://www.economist.com/finance-and-economics"],
  "economist-leaders": ["https://www.economist.com/leaders/rss.xml", "经济学人 · 社论", "https://www.economist.com/leaders"],
  "economist-international": ["https://www.economist.com/international/rss.xml", "经济学人 · 国际", "https://www.economist.com/international"],
  "bloomberg-latest": ["https://feeds.bloomberg.com/markets/news.rss", "彭博 · 市场", "https://www.bloomberg.com/"],
  "ftchinese-all": ["http://www.ftchinese.com/rss/news", "FT中文网 · 今日焦点", "https://www.ftchinese.com/"],
  "politico-latest": ["https://rss.politico.com/politics-news.xml", "Politico · 政治", "https://www.politico.com/"],
  "hackernews-top": ["https://hnrss.org/frontpage", "Hacker News · 首页", "https://news.ycombinator.com/"],
  "nesslabs": ["https://nesslabs.com/feed", "Ness Labs", "https://nesslabs.com/"],
  "newyorker-magazine": ["https://www.newyorker.com/feed/magazine/rss", "纽约客 · 杂志", "https://www.newyorker.com/magazine"],
  "whitehouse-releases": ["https://www.whitehouse.gov/presidential-actions/feed/", "白宫 · 行政令与公告", "https://www.whitehouse.gov/"],
  "ftchinese-all2": ["", "", ""]
};
delete RSS_ADD["ftchinese-all2"];
for (const [slug, [feed, title, site]] of Object.entries(RSS_ADD)) {
  SOURCES[slug] = Object.assign(feedSourceInline(slug, feed, title, site, 20, 50), { gver: "h2", keepAll: true });
}

// 共同社：旧 all.xml 已 404，换 news.xml
SOURCES["kyodo-latest"] = Object.assign(
  feedSourceInline("kyodo-latest", "https://china.kyodonews.net/rss/news.xml", "共同社 · 中文", "https://china.kyodonews.net/", 20, 50),
  { gver: "h2", keepAll: true });

// 新华社 · 国际：用新华网官方 XML，回抓正文
SOURCES["xinhua-gj"] = feedSource("xinhua-gj", "https://www.news.cn/world/news_world.xml", "新华社 · 国际", "https://www.news.cn/world/", 20);

// 求是网：站内 RSS 停在 2014 年，改抓首页 20261201/<hash>/c.html 结构
// NHK 华语：官网 JSON 接口，文章页是 JS 渲染，正文用接口里的 description
SOURCES["nhkworld-zh"] = {
  title: "NHK 华语", site: "https://www3.nhk.or.jp/nhkworld/zh/", limit: 12,
  async index() {
    const { text } = await raw(viaProxy("https://www3.nhk.or.jp/nhkworld/data/zh/news/all.json"));
    let d; try { d = JSON.parse(text); } catch (e) { return []; }
    const out = [];
    for (const x of (d.data || [])) {
      if (!x.page_url || !x.title) continue;
      const desc = String(x.description || "").replace(/\s+/g, " ").trim();
      out.push({
        id: x.id || x.page_url,
        url: "https://www3.nhk.or.jp" + x.page_url,
        title: x.title,
        pub: x.public_at ? new Date(Number(x.public_at)).toUTCString() : "",
        summary: desc.slice(0, 300),
        art: desc.length >= 350 ? { ok: true, html: "<p>" + desc + "</p>", text: desc, chars: desc.length, title: "", imgs: 0 } : undefined
      });
      if (out.length >= 12) break;
    }
    return out;
  }
};

SOURCES["qiushi-yw"] = {
  title: "求是网 · 要闻", site: "https://www.qstheory.cn/", limit: 20,
  async index() {
    const { text } = await raw("https://www.qstheory.cn/");
    const seen = new Set(), out = [];
    for (const m of text.matchAll(/href="(20\d{6})\/([a-f0-9]{16,})\/c\.html"/g)) {
      const url = `https://www.qstheory.cn/${m[1]}/${m[2]}/c.html`;
      if (seen.has(url)) continue;
      seen.add(url);
      out.push({ id: m[2], url });
      if (out.length >= 25) break;
    }
    return out;
  }
};

// 知乎日报：首页 story 列表
SOURCES["zhihu-latest"] = {
  title: "知乎日报 · 今日热文", site: "https://daily.zhihu.com/", limit: 15, keepAll: true,
  async index() {
    const { text } = await raw("https://daily.zhihu.com/");
    const seen = new Set(), out = [];
    for (const m of text.matchAll(/href="\/story\/(\d+)"[^>]*>[\s\S]{0,300}?<span class="title">([^<]+)<\/span>/g)) {
      if (seen.has(m[1])) continue;
      seen.add(m[1]);
      const title = m[2].replace(/&amp;/g, "&").trim();
      out.push({ id: m[1], url: "https://daily.zhihu.com/story/" + m[1], title, summary: title });
      if (out.length >= 15) break;
    }
    return out;
  }
};

// 豆瓣 Top250：榜单页（条目本身没正文，靠标题与条目页信息）
SOURCES["douban-top250"] = {
  title: "豆瓣电影 Top250", site: "https://movie.douban.com/top250", limit: 25, keepAll: true,
  async index() {
    const { text } = await raw("https://movie.douban.com/top250");
    const out = [];
    for (const blk of text.split('<div class="item">').slice(1)) {
      const id = (/subject\/(\d+)\//.exec(blk) || [])[1];
      const rank = (/<em>(\d+)<\/em>/.exec(blk) || [])[1] || "";
      const title = (/<span class="title">([^<]+)<\/span>/.exec(blk) || [])[1] || "";
      const en = (/<span class="title">&nbsp;\/&nbsp;([^<]+)<\/span>/.exec(blk) || [])[1] || "";
      const rating = (/<span class="rating_num"[^>]*>([\d.]+)<\/span>/.exec(blk) || [])[1] || "";
      const cnt = (/<span>(\d+)人评价<\/span>/.exec(blk) || [])[1] || "";
      const quote = (/<span class="inq">([^<]+)<\/span>/.exec(blk) || [])[1] || "";
      const img = (/<img[^>]+src="([^"]+)"/.exec(blk) || [])[1] || "";
      if (!id || !title) continue;
      const info = [rank ? `第 ${rank} 名` : "", en ? `原题 ${en.trim()}` : "", rating ? `评分 ${rating}（${cnt}人评价）` : "", quote].filter(Boolean).join("　");
      out.push({
        id, url: "https://movie.douban.com/subject/" + id + "/",
        title: `${rank ? rank + ". " : ""}${title.trim()}`,
        summary: info,
        art: { ok: true, html: `<p>${img ? `<img src="${img}" />` : ""}${info}</p>`, text: info, chars: info.length + 20, title: title.trim(), imgs: img ? 1 : 0 }
      });
      if (out.length >= 25) break;
    }
    return out;
  }
};

// 古诗文网：已迁到古文岛 m.guwendao.net，条目为 /shiwenv_xxx.aspx
SOURCES["gushiwen-daily"] = {
  title: "古诗文网 · 每日诗文", site: "https://m.guwendao.net/", limit: 10,
  async index() {
    const { text } = await raw("https://m.guwendao.net/");
    const seen = new Set(), out = [];
    for (const m of text.matchAll(/href="(\/shiwenv_[a-f0-9]+\.aspx)"/g)) {
      if (seen.has(m[1])) continue;
      seen.add(m[1]);
      out.push({ id: m[1], url: "https://m.guwendao.net" + m[1] });
      if (out.length >= 10) break;
    }
    return out;
  }
};

// 中文维基 · 优良条目：抓首页"优良条目"区块里的条目链接
SOURCES["wikipedia-good"] = {
  title: "中文维基百科 · 优良条目", site: "https://zh.wikipedia.org/wiki/Wikipedia:%E9%A6%96%E9%A1%B5", limit: 5, keepAll: true,
  async index() {
    const { text } = await raw(viaProxy("https://zh.wikipedia.org/wiki/Wikipedia:%E9%A6%96%E9%A1%B5"));
    const anchor = text.indexOf("mp-tga");
    const seg = anchor > 0 ? text.slice(anchor, anchor + 6000) : text;
    const names = [];
    for (const m of seg.matchAll(/href="\/wiki\/([^"#:]+)"/g)) {
      const name = m[1];
      if (names.includes(name) || /^(Special|Wikipedia|Help|Portal|Template|File|Category)/.test(name)) continue;
      names.push(name);
      if (names.length >= 5) break;
    }
    const out = [];
    for (const name of names) {
      let intro = "";
      try {
        const r = await raw(viaProxy(`https://zh.wikipedia.org/api/rest_v1/page/summary/${name}`));
        const j = JSON.parse(r.text);
        intro = (j.extract || "").trim();
      } catch {}
      const url = "https://zh.wikipedia.org/wiki/" + name;
      out.push({
        id: name, url, title: decodeURIComponent(name.replace(/_/g, " ")),
        summary: intro,
        art: intro ? { ok: true, html: `<p>${esc(intro)}</p>`, text: intro, chars: intro.length + 20, title: "", imgs: 0 } : undefined
      });
    }
    return out;
  }
};


// 法广：列表 RSS 正常，但详情页抽取命中 0%，改用 RSS 自带摘要
SOURCES["rfi-latest"] = Object.assign(
  feedSourceInline("rfi-latest", "https://www.rfi.fr/cn/rss", "法广 · 中文", "https://www.rfi.fr/cn/", 20, 50),
  { gver: "h2", keepAll: true });


// 2026-12-22 卫报：官网上游 RSS 只给摘要（每条 400-1400 字符、句尾带 …），改走 quanwenrss 全文镜像
SOURCES["guardian-world"] = { title: "卫报 · 国际", site: "https://www.theguardian.com/world", limit: 20, mirror: "https://feed.quanwenrss.com/feed/guardian-world.xml" };


// NPR News：官方 RSS 只给标题+摘要，正文回抓文章页；feed 里的导航块不进入正文
SOURCES["npr-news"] = Object.assign(
  feedSource("npr-news", "https://feeds.npr.org/1001/rss.xml", "NPR News", "https://www.npr.org/", 20),
  {
    post(html, title) {
      // 正文开头常把标题再念一遍（NPR 用 h4 包一层），标题在阅读器里已单独显示，去掉这层重复
      const norm = t => String(t || "").replace(/\s+/g, " ").trim().toLowerCase();
      const t = norm(title).slice(0, 60);
      if (!t) return html;
      const head = html.slice(0, 800);
      const m = /<h[1-6][^>]*>([\s\S]*?)<\/h[1-6]>/.exec(head);
      if (m && norm(m[1].replace(/<[^>]+>/g, "")).startsWith(t)) {
        return html.replace(m[0], "");
      }
      return html;
    }
  });

export const sourceList = () => Object.keys(SOURCES);

if (process.argv[1] && process.argv[1].endsWith("engine.mjs") && (process.env.SERVE || process.argv.includes("--serve"))) {
  const mem = new Map();
  const server = http.createServer(async (req, res) => {
    const m = /^\/([\w-]+)\.xml/.exec(req.url || "");
    const host = req.headers.host || "127.0.0.1:8787";
    if (!m) {
      res.writeHead(200, { "content-type": "text/plain;charset=utf-8", "cache-control": "no-store" });
      res.end("sources: " + sourceList().join(", "));
      return;
    }
    const slug = m[1];
    const hit = mem.get(slug);
    if (hit && Date.now() - hit.at < 300e3) {
      res.writeHead(200, { "content-type": "application/rss+xml; charset=utf-8", "cache-control": "public, max-age=300" });
      res.end(hit.xml);
      return;
    }
    try {
      const xml = await buildFeed(slug, "http://" + host);
      if (!xml) { res.writeHead(404); res.end("no such source"); return; }
      mem.set(slug, { at: Date.now(), xml });
      res.writeHead(200, { "content-type": "application/rss+xml; charset=utf-8", "cache-control": "public, max-age=300" });
      res.end(xml);
    } catch (e) {
      res.writeHead(500, { "content-type": "text/plain;charset=utf-8" });
      res.end("error: " + e.message);
    }
  });
  const port = +(process.env.PORT || 8787);
  server.listen(port, "0.0.0.0", () => console.log("ft-engine on :" + port));
}
// ---------- API 型源：财联社电报 ----------
function clsSign(params) {
  const q = Object.keys(params).sort().map(k => `${k}=${params[k]}`).join("&");
  return crypto.createHash("md5").update(crypto.createHash("sha1").update(q).digest("hex")).digest("hex");
}
async function clsIndex() {
  const params = { app: "CailianpressWeb", category: "", lastTime: "", last_time: "", os: "web", refresh_type: "1", rn: "25", sv: "7.7.5" };
  const q = Object.keys(params).sort().map(k => `${k}=${params[k]}`).join("&");
  const url = `https://www.cls.cn/v1/roll/get_roll_list?${q}&sign=${clsSign(params)}`;
  const r = await fetch(url, {
    headers: { "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0 Safari/537.36", referer: "https://www.cls.cn/telegraph" },
    signal: AbortSignal.timeout(20000)
  });
  const j = await r.json();
  const list = (j && j.data && j.data.roll_data) || [];
  return list.map(it => {
    const body = String(it.content || it.brief || "").trim();
    const paras = body.split(/\n+/).map(x => x.trim()).filter(Boolean).map(x => `<p>${esc(x)}</p>`).join("");
    const tags = (it.subjects || []).map(x => x.subject_name).filter(Boolean).slice(0, 3);
    const html = paras + (tags.length ? `<p><em>相关板块：${esc(tags.join("、"))}</em></p>` : "");
    return {
      id: "cls:" + it.id,
      url: it.shareurl || `https://www.cls.cn/detail/${it.id}`,
      title: String(it.title || (body ? body.slice(0, 40) : "")).trim(),
      pub: Number(it.ctime || 0) * 1000 || Date.now(),
      summary: body.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").slice(0, 300),
      art: { ok: true, html, text: body, chars: body.replace(/\s/g, "").length, title: "", imgs: 0 }
    };
  });
}

// 公告只留要点：去掉抬头/保证段/落款/目录/释义，按重要度挑选正文段落
function briefAnnouncement(paras, title) {
  const T = String(title || "").replace(/\s/g, "");
  const RISK_HEAD = /^(重要内容提示|重要提示|风险提示|特别提示|重大风险提示)[:：]?\s*/;
  const risks = [];
  const cut = (p, max) => {
    const n = p.replace(/\s/g, "").length;
    if (n <= max) return p;
    const m = p.match(new RegExp("^[\\s\\S]{0," + max + "}[。！？]"));
    return m ? m[0] : p.slice(0, max) + "……";
  };
  // 抬头被 glue 进正文时（表头+标题+保证段粘成一坨），整块砍掉
  const stripLedger = p => {
    const looksLedger =
      /^\s*(证券代码|股票代码|转债代码|债券代码|证券简称|股票简称|转债简称|公告编号|编号)[:：]/.test(p) ||
      /(^|[^0-9])(证券代码|股票代码|转债代码)[:：]/.test(p) ||
      /(^|[^0-9])\d{6}\s*(证券简称|股票简称)/.test(p);
    if (!looksLedger) return p;
    let t = p;
    const m = t.match(/^[\s\S]{0,300}?(?:董事会|监事会)?(?:及)?全体(?:董事|成员)保证[^。！？]{0,180}[。！？]/) ||
              t.match(/^[\s\S]{0,260}?保证[^。！？]{0,180}[。！？]/);
    if (m) t = t.slice(m[0].length);
    else t = t.replace(/^[\s\S]{0,200}?(公告编号|编号)[:：]\s*[^\s，。]{0,24}/, "");
    // 抬头后紧跟标题：直接把标题切出来，让 isMeta 判掉
    if (T) {
      const hp = t.indexOf(T.slice(0, 12));
      if (hp > 0 && hp < 80) t = t.slice(hp);
    }
    // 砍完还粘着标题碎片 + “重要内容提示：” 的，切到提示之后
    t = t.replace(/^[\s\S]{0,150}?(重要内容提示|重要提示|风险提示)[:：]\s*/, "");
    return t.trim();
  };
  // 段首粘着的“保证”句直接剥掉，别让它拖累整段
  const stripWarranty = p => p
    .replace(/^[^。！？]{0,24}保证[^。！？]{0,140}[。！？]/, "")
    .replace(/^(重要内容提示|重要提示|风险提示|特别提示)[:：]\s*/, "")
    .trim();
  const isMeta = p => {
    const t = p.replace(/\s/g, "");
    if (!t) return true;
    if (/^(证券代码|证券简称|公告编号)[:：]/.test(t)) return true;
    if (T && (t === T || (t.includes(T.slice(0, 18)) && t.length <= T.length + 30))) return true;
    if (/^(本公司|公司|上市公司)[^。]{0,40}保证/.test(t) && /披露|公告内容/.test(t)) return true;
    if (/^(特此公告|附件|备查文件|上网公告附件|释义|目录|释\s*义)/.test(t)) return true;
    if (/^[^\s]{0,20}(董事会|监事会|股东大会)\s*$/.test(t)) return true;
    if (/^\S{0,24}\d{4}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日\s*$/.test(t)) return true;
    if (/^(单位[:：]|注[:：]|资料来源)/.test(t)) return true;
    return false;
  };
  const isRiskBlock = t => {
    const nRisk = (t.match(/风险/g) || []).length;
    return (RISK_HEAD.test(t) && nRisk >= 1) || nRisk >= 3;
  };
  const grabRisks = t => {
    const re = /(\d|[一二三四五六七八九十])[、.．]\s*([^：:，。；]{2,24})[：:]/g;
    let m;
    while ((m = re.exec(t))) {
      const k = m[2].replace(/^[、\s]+/, "").trim();
      if (k.length >= 2 && k.length <= 24 && !/^(单位|注|说明)$/.test(k)) risks.push(k);
    }
  };
  const dropWarrantyAnywhere = p => p
    .replace(/[^。！？]{0,30}(董事会|监事会)?(及)?全体(董事|成员)保证[^。！？]{0,180}[。！？]/g, "")
    .replace(/^\s*[。，]/, "")
    .trim();
  const KEY = /(交易|收购|出售|转让|增资|投资|股权|股份|资产|标的|对方|对价|定价|价格|金额|万元|亿元|欧元|美元|比例|注册资本|支付|募集|发行|减持|增持|回购|质押|担保|诉讼|仲裁|业绩|预增|预减|净利润|营业收入|亏损|影响|审议|通过|生效|交割|终止|中止|完成|签署|协议|合同|基金|合伙)/;
  const cands = [];
  paras.forEach((raw, idx) => {
    let p = stripWarranty(stripLedger(raw));
    if (isMeta(p)) return;
    p = dropWarrantyAnywhere(p);
    if (isMeta(p)) return;
    const flat = p.replace(/\s/g, "");
    if (isRiskBlock(flat)) { grabRisks(flat); return; }   // 风险提示整块收成一行标题，不占正文
    const n = flat.length;
    if (n < 40) return;
    let sc = 0;
    if (KEY.test(p)) sc += 2;
    if (idx < 6) sc += 2;
    if (n >= 80) sc += 1;
    if (/(独立意见|核查意见|结论|综上|摘要|概述|主要内容|本次交易概况|方案要点)/.test(p)) sc += 3;
    if ((p.match(/\d/g) || []).length >= 12) sc += 2;
    if (/(不承担|免责|假设|声明与承诺|本独立财务顾问)/.test(p)) sc -= 3;
    if (/(风险|不确定性)/.test(p)) sc -= 1;
    cands.push({ idx, p, sc, n });
  });
  const chosen = [];
  let total = 0;
  for (const c of [...cands].sort((x, y) => y.sc - x.sc || x.idx - y.idx)) {
    if (chosen.length >= 6) break;
    if (total + c.n > 1400) continue;
    chosen.push(c); total += c.n;
  }
  chosen.sort((x, y) => x.idx - y.idx);
  const out = chosen.map(c => cut(c.p, 700));
  const uniqRisks = [...new Set(risks)].slice(0, 6);
  if (out.join("").replace(/\s/g, "").length < 200) return { out: [], risks: uniqRisks };
  return { out, risks: uniqRisks };
}

// ---------- API 型源：巨潮资讯 上市公司公告 ----------
const CNINFO_KEYS = ["业绩预告","业绩快报","预增","预减","扭亏","减持","增持","回购","中标","重大合同","重组","收购","重大资产","停牌","复牌","立案","处罚","问询","退市","分红","权益分派","股权激励","定增","向特定对象","质押","担保","诉讼","仲裁","关联交易","实际控制人","控制权","计提","减值","中止","终止"];
// 公告类 PDF：把硬换行的行流还原成段落（中文不插空格，标题行/条款行单独成段）
function pdfReflow(t) {
  const rawSrc = String(t || "").split(/\r?\n/);
  let lines = [];
  const freq = new Map();
  const keep = [];
  for (const x of rawSrc) {
    const l = x.replace(/\s+$/, "").replace(/^\s+/, "");
    if (!l) continue;
    if (/^第\s*\d+\s*页/.test(l)) continue;
    if (/^[-—–]\s*\d+\s*[-—–]$/.test(l)) continue;   // 页眉页码 - 1 -
    keep.push(l);
  }
  for (let k = 0; k < keep.length; k++) {
    const l = keep[k];
    if (/^\d{1,3}$/.test(l)) {
      const prev = keep[k - 1] || "", next = keep[k + 1] || "";
      // “第26号”“(3)”这类是被拆开的正文数字，不能当页码删
      if (/[第（(]$/.test(prev) || /^[号条款项章节年月日%％）)、，。]/.test(next)) { lines.push(l); continue; }
      continue;
    }
    lines.push(l);
    if (l.length <= 40) freq.set(l, (freq.get(l) || 0) + 1);
  }
  // 每页重复出现的页眉/页脚，只保留第一次（只认真正的页眉，避免误删正文短行）
  const isHeaderish = l => /^(证券代码|证券简称|公告编号)[:：]/.test(l) || /^第\s*\d+\s*页/.test(l) || (/有限公司$/.test(l) && l.length <= 22);
  const rep = new Set([...freq].filter(([l, n]) => n >= 3 && isHeaderish(l)).map(([l]) => l));
  const seenRep = new Set();
  lines = lines.filter(l => {
    if (!rep.has(l)) return true;
    if (seenRep.has(l)) return false;
    seenRep.add(l); return true;
  });

  // 抬头：证券代码行 + 公司名 + 标题（到“本公司…保证”之前）
  const head = [];
  let i = 0;
  for (; i < lines.length && i < 10; i++) {
    if (/^(本公司|本公司董事会|公司及董事会|董事会及全体董事|全体董事)/.test(lines[i])) break;
    head.push(lines[i]);
  }
  const out = [];
  if (head.length) {
    const codeLine = head.find(l => /^证券代码[:：]/.test(l));
    if (codeLine) {
      const parts = codeLine
        .replace(/^证券代码[:：]\s*/, "").split(/(?=证券简称[:：]|公告编号[:：])/);
      out.push("证券代码：" + (parts[0] || "").trim());
      for (const pt of parts.slice(1)) out.push(pt.trim());
      head.splice(head.indexOf(codeLine), 1);
    }
    const titleRaw = head.join("");
    if (titleRaw) {
      const tkey = titleRaw.replace(/\s/g, "").slice(0, 24);
      if (tkey.length >= 10) {
        let first = false;
        lines = lines.filter(l => {
          if (l.replace(/\s/g, "").slice(0, 24) !== tkey) return true;
          if (first) { first = false; return true; }
          return false;
        });
      }
    }
    if (titleRaw) out.push(titleRaw.replace(/([a-z])([A-Z])/g, "$1 $2"));
  }

  // 正文：按句读/条款号断段，行间不插空格
  const HEAD = /^(第[一二三四五六七八九十百]+[章节]|[一二三四五六七八九十]+、|[（(][一二三四五六七八九十\d]+[)）]|附件[:：]|特此公告|上网公告附件|备查文件|重要内容提示|风险提示)/;
  const isHead = l => HEAD.test(l);
  const cjk = /[\u4e00-\u9fa5]/;
  const glue = (a, b) => {
    if (!a) return b;
    if (!b) return a;
    const x = a.slice(-1), y = b[0];
    if (cjk.test(x) && cjk.test(y)) return a + b;
    if (cjk.test(x) && /[，。；：、？！）》”]/.test(y)) return a + b;
    if (/[（《“]/.test(x) && cjk.test(y)) return a + b;
    if (/[A-Za-z0-9]/.test(x) && /[A-Za-z0-9]/.test(y)) return a + b; // 拉丁词被行尾切断
    if (/[%)）]/.test(x) && cjk.test(y)) return a + b;
    if (cjk.test(x) && /[A-Za-z0-9(]/.test(y)) return a + b;
    return a + b;
  };
  let cur = "";
  for (; i < lines.length; i++) {
    const l = lines[i];
    if (isHead(l)) { if (cur) { out.push(cur); cur = ""; } out.push(l); continue; }
    if (!cur) { cur = l; continue; }
    if (/^(本公司|公司)(及)?(董事会)?及?全体董事/.test(cur) && /[。]$/.test(cur)) { out.push(cur); cur = l; continue; }
    if (/[。！？]$/.test(cur) && cur.replace(/\s/g, "").length >= 120) { out.push(cur); cur = l; continue; }
    cur = glue(cur, l);
    if (/[。！？]$/.test(cur) && /^[^\u4e00-\u9fa5]/.test(l) === false && cur.length > 400) { out.push(cur); cur = ""; }
  }
  if (cur) out.push(cur);

  // 空格修整：中文之间、中文与全角标点之间不留空格；英文驼峰重新断开
  return out.map(x => x
    .replace(/([\u4e00-\u9fa5])\s+([\u4e00-\u9fa5])/g, "$1$2")
    .replace(/([\u4e00-\u9fa5])\s+([，。；：、？！》）】”])/g, "$1$2")
    .replace(/([（《“‘])\s+([\u4e00-\u9fa5])/g, "$1$2")
    .replace(/([A-Za-z])(GmbH|AG|S\.A\.|SA|Ltd|Inc|Corp|PLC)\b/g, "$1 $2")
    .replace(/([A-Z]{3,})([A-Z][a-z]{2,})/g, "$1 $2")
    .replace(/([a-z]{3,})([A-Z][a-z]{2,})/g, "$1 $2")
    .replace(/([a-z]{3,})([A-Z]\.)/g, "$1 $2")
    .replace(/(New|Topco|Midco|Holdco|Bidco|Ignition|Capital)(?=[A-Z][a-z])/g, "$1 ")
    .replace(/\s{2,}/g, " ")
    .trim()
  ).filter(x => x && x.replace(/\s/g, "").length > 1 && !/(\.{4,}|…{2,})\s*\d+\s*$/.test(x));
}

async function cninfoIndex() {
  // 深沪两市全量公告按时间倒序，翻 3 页（180 条）再筛，避免只看到最新一屏
  const list = [];
  const seen = new Set();
  for (const pageNum of ["1", "2", "3"]) {
    const body = new URLSearchParams({
      pageNum, pageSize: "60", column: "szse", tabName: "fulltext", plate: "", stock: "", searchkey: "",
      secid: "", category: "", trade: "", seDate: "", sortName: "", sortType: "", isHLtitle: "true"
    });
    try {
      const r = await fetch("http://www.cninfo.com.cn/new/hisAnnouncement/query", {
        method: "POST",
        headers: {
          "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0 Safari/537.36",
          "content-type": "application/x-www-form-urlencoded; charset=UTF-8",
          referer: "http://www.cninfo.com.cn/new/disclosure/stock",
          "x-requested-with": "XMLHttpRequest"
        },
        body: body.toString(),
        signal: AbortSignal.timeout(20000)
      });
      const j = await r.json();
      for (const a of (j.announcements || [])) {
        if (!a || seen.has(a.announcementId)) continue;
        seen.add(a.announcementId);
        list.push(a);
      }
    } catch (e) {}
  }
  // 报告书/核查意见等长文档类公告不适合做要点摘录，直接排除，把名额让给"事项类"公告
  const DOC_LIKE = /(独立财务顾问报告|法律意见书|审计报告|资产评估报告|验资报告|保荐|核查意见|年度报告|半年度报告|季度报告|募集说明书|上市公告书|受托管理|信用评级报告|报告书|意见)/;
  const picked = list
    .filter(a => !DOC_LIKE.test(String(a.announcementTitle || "")))
    .filter(a => CNINFO_KEYS.some(k => String(a.announcementTitle || "").includes(k)));
  const use = (picked.length >= 5 ? picked : list.filter(a => !DOC_LIKE.test(String(a.announcementTitle || "")))).slice(0, 20);
  const out = [];
  for (const a of use) {
    const title = `${a.secName}（${a.secCode}）${a.announcementTitle}`;
    const pdf = a.adjunctUrl ? "http://static.cninfo.com.cn/" + a.adjunctUrl : "";
    let text = "";
    if (pdf) {
      try {
        const pr = await fetch(pdf, { headers: { "user-agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(25000) });
        if (pr.ok) {
          const buf = Buffer.from(await pr.arrayBuffer());
          if (buf.length < 3.5e6) {
            const { text: t } = await docExtract(buf);
            text = t;
          }
        }
      } catch (e) {}
    }
    const br = text ? briefAnnouncement(pdfReflow(text), a.announcementTitle) : { out: [], risks: [] };
    const brief = br.out;
    const head = `<p><strong>${esc(a.secName)} ${esc(a.secCode)}</strong>　${esc(a.announcementTitle)}</p>` +
      `<p>公告时间：${esc(new Date(Number(a.announcementTime)).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" }))}` +
      (pdf ? `　<a href="${esc(pdf)}">查看公告原文（PDF）</a>` : "") + `</p>` +
      `<p><em>以下为要点摘录，全文请点上方的原文链接。</em></p>`;
    let bodyHtml;
    if (brief.length) {
      bodyHtml = brief.map(x => `<p>${esc(x)}</p>`).join("");
      if (br.risks.length) bodyHtml += `<p><em>公告列示风险：${esc(br.risks.join("、"))}（详见原文）。</em></p>`;
      // 尾注不写进正文：要点已在上面，原文链接在头部
    } else {
      bodyHtml = text ? `<p>（该公告正文以表格/附件为主，自动摘录不足，请查看原文 PDF）</p>` : `<p>（正文为 PDF，未取到文本）</p>`;
    }
    const foot = "";
    out.push({
      id: "cninfo:" + a.announcementId,
      url: pdf || "http://www.cninfo.com.cn/",
      title,
      pub: Number(a.announcementTime) || Date.now(),
      summary: (brief[0] ? brief[0].slice(0, 300) : a.announcementTitle),
      art: { ok: true, html: head + bodyHtml + foot, text: a.announcementTitle + "\n" + brief.join("\n"), chars: (a.announcementTitle + brief.join("")).replace(/\s/g, "").length, title: "", imgs: 0 }
    });
  }
  return out;
}

SOURCES["cls-telegraph"] = { title: "财联社 · 电报", site: "https://www.cls.cn/telegraph", limit: 25, index: clsIndex };
SOURCES["cninfo-gg"] = { title: "巨潮 · 上市公司公告（重大事项）", site: "http://www.cninfo.com.cn/", limit: 20, gvp: "f8", index: cninfoIndex };

// ---- 东方财富 · 券商研报（策略/行业），取 PDF 全文，太薄的丢掉 ----
function pdfClean(t) {
  const raw = String(t || "").split(/\r?\n/).map(l => l.replace(/\s+$/, "").trim());
  const junk = /执业证书|证书编号|@[\w.]+\.[a-z]{2,}|敬请参阅|请务必参阅|请务必阅读|信息披露|法律声明|免责声明|Table_|研究助理|分析师|联系人[:：]|电话[:：]|地址[:：]|证券研究报告|邮编|总机|基础数据|相关研究报告|内容目录|图表目录|资料来源|投资评级|分析师声明|重要声明|证券投资咨询业务|^S0980\d+|^\d{2,3}-\d{6,}|^\d+\s*\/\s*\d+$|^\d{1,3}$/;
  const lines = raw.filter(l => l && !junk.test(l) && !/^\d{1,4}$/.test(l) && !/^第?\s*\d+\s*页/.test(l));
  const cnt = new Map();
  for (const l of lines) if (l.length <= 40) cnt.set(l, (cnt.get(l) || 0) + 1);
  const drop = new Set([...cnt].filter(([, n]) => n >= 3).map(([l]) => l));
  // PDF 是硬换行：把句子接回去，遇到句号/分号或明显的标题行才断段
  const paras = [];
  let cur = "";
  const isHead = l => /^(一|二|三|四|五|六|七|八|九|十)[、.．]/.test(l) || /^\d+[、.．]\s*\S/.test(l) || /^[（(][一二三四五六七八九十\d]+[)）]/.test(l) || (l.length <= 18 && !/[，。；：、]$/.test(l));
  for (const l of lines) {
    if (drop.has(l)) continue;
    const ends = /[。！？；：!?;:]$/.test(l) || /[”"』】）)]$/.test(l);
    if (!cur) { cur = l; }
    else if (isHead(l)) { paras.push(cur); cur = l; }
    else if (/[。！？!?]$/.test(cur) && cur.length > 40) { paras.push(cur); cur = l; }
    else if (cur.length + l.length < 400) { cur += l; }
    else { paras.push(cur); cur = l; }
    if (ends && cur.length > 80) { paras.push(cur); cur = ""; }
  }
  if (cur) paras.push(cur);
  // 砍掉 PDF 尾部“分析师声明/重要声明/免责声明”整段
  const END = /^(分析师声明|重要声明|免责声明|投资评级|证券投资咨询业务的说明|特别声明|评级说明)/;
  let tailAt = -1;
  for (let i = Math.floor(paras.length * 0.3); i < paras.length; i++) {
    if (END.test(paras[i].trim())) { tailAt = i; break; }
  }
  if (tailAt > 0) paras.length = tailAt;
  // 砍掉封面/页眉：从“核心观点/摘要/投资要点”开始才是正文
  const BODY = /核心观点|报告摘要|投资要点|内容摘要|摘要[:：]/;
  for (let i = 0; i < Math.min(15, paras.length); i++) {
    if (BODY.test(paras[i])) { if (i > 0) paras.splice(0, i); break; }
  }
  const seen = new Set();
  const TOC = /(\.{3,}|…{2,})\s*\d+\s*$/;
  return paras.map(x => x.replace(/\s{2,}/g, " ").trim())
    .filter(x => x.length > 1 && !TOC.test(x) && !seen.has(x.slice(0, 30)) && (seen.add(x.slice(0, 30)), true));
}

async function emReport(type, pageSize, days, pageNo = 1) {
  const end = new Date();
  const begin = new Date(Date.now() - days * 864e5);
  const fmt = d => d.toISOString().slice(0, 10);
  const u = `https://reportapi.eastmoney.com/report/list?pageSize=${pageSize}&qType=${type}&pageNo=${pageNo}` +
    `&beginTime=${fmt(begin)}&endTime=${fmt(end)}&p=${pageNo}&pageNum=${pageNo}&pageNumber=${pageNo}`;
  const r = await fetch(u, {
    headers: { "user-agent": UA, referer: "https://data.eastmoney.com/report/" },
    signal: AbortSignal.timeout(20000)
  });
  if (!r.ok) return [];
  const j = await r.json().catch(() => ({}));
  return Array.isArray(j.data) ? j.data : [];
}


// 东财研报的 publishDate 只到天（永远是 00:00:00），但 infoCode 里编进了真实发布时刻：
// AP + yyyymmdd + HHMMSS + 序号，例如 AP202612091832533824 → 2026-12-09 18:32:53（北京时间）。
// 不取这个时刻的话，同一天几十篇研报的时间戳完全相同，阅读器里没法稳定排序（Mac 和手机顺序会不一致）。
function emInfoTime(infoCode) {
  const m = /^[A-Za-z]{2}(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})/.exec(String(infoCode || "").trim());
  if (!m) return 0;
  const [, y, mo, d, h, mi, se] = m;
  if (+h > 23 || +mi > 59 || +se > 59 || +mo < 1 || +mo > 12 || +d < 1 || +d > 31) return 0;
  const t = Date.parse(`${y}-${mo}-${d}T${h}:${mi}:${se}+08:00`);
  return isNaN(t) ? 0 : t;
}

// 研报只留正文：砍掉封面页/目录/分析师名单与文末免责声明
function trimReport(text) {
  let ps = String(text || "").split(/\n+/).map(x => x.trim()).filter(Boolean);
  const startRe = /^(核心观点|主要观点|观点|摘要|内容摘要|投资要点|报告正文|正文|本周观点|一周观点|投资策略|策略观点)/;
  const endRe = /^(免责声明|分析师声明|评级说明|法律声明|特别声明|风险提示及?免责|重要声明|免责条款)/;
  const coverRe = /^(《.*》|相关研究|评级|目标价|收盘价|报告日期|发布日期|本公司具备|首次覆盖|增持|买入|中性|推荐|维持|上调|下调)/;
  let k = 0;
  while (k < ps.length && (ps[k].length < 48 || coverRe.test(ps[k]))) k++;
  if (k > 0 && k < ps.length * 0.5) ps = ps.slice(k);
  const si = ps.findIndex(x => startRe.test(x));
  if (si > 0 && si < ps.length * 0.5) ps = ps.slice(si);
  const ei = ps.findIndex((x, i) => i > ps.length * 0.5 && (endRe.test(x) || /^.{0,60}(免责|声明|不构成投资建议|不承担任何责任)/.test(x)));
  if (ei > 0) ps = ps.slice(0, ei);
  return ps.filter(x => !/^(图表?\s*\d+|目录|请务必阅读|证券研究报告$)/.test(x) && x.length > 1);
}


// 研报排版：去掉图表目录/caption、地址栏、相关报告推荐；合并 PDF 硬换行；短标题升 h3；丢弃重复段落
function ybFormat(paras) {
  const isJunk = (t) => (
    /^(请(务必)?(阅读|参阅)|证券研究报告|行业研究|公司研究|研究部|免责声明)/.test(t) ||
    /^[（(]?[图表]\s*\d+([-.—]\d+)?[)）]?\s*[:：]?\s*[^。]{0,24}$/.test(t) ||
    /^《[^》]{2,40}》\s*[—\-–]{1,3}\s*\d{4}[-/]\d{1,2}[-/]\d{1,2}/.test(t) ||
    /^(深圳|上海|北京|广州)市?\S{0,18}(路|街|大道|大厦|广场|中心|层)\S{0,20}$/.test(t) ||
    /^(研报原文页|下载 PDF|相关研究|相关报告|往期回顾|目\s*录|CONTENTS)$/i.test(t) ||
    /^[图表]\s*[:：]/.test(t) ||
    /^\d{1,3}$/.test(t)
  );
  // 表格被拍平后的行：词多、句号少、数字多
  const isTableRow = (t) => {
    if (/[。！？]/.test(t)) return false;
    const toks = t.split(/\s{1,}|\t/).filter(Boolean);
    if (toks.length < 5) return false;
    const digits = (t.match(/[\d,.%]+/g) || []).length;
    return digits >= 3 || toks.length >= 8;
  };
  const headingLike = (t) => {
    if (t.length > 22 || /[。！？]/.test(t)) return false;
    if (/^([一二三四五六七八九十]+[、.．]|（[一二三四五六七八九十]+）|\d+(\.\d+)?[、.．])/.test(t)) return true;
    if (/^(投资要点|核心观点|内容摘要|摘要|正文|风险提示|盈利预测|估值|投资建议|结论|观点|事件|点评|周度观察|多资产图景|行业跟踪|公司跟踪|行情回顾|市场回顾)/.test(t)) return true;
    // 短标题行：无句读、不以数字/单位结尾
    return t.length <= 14 && !/[,，、；;：:（）()\d]/.test(t) && !/(元|亿|股|%|年|月|日|点)$/.test(t);
  };
  let lines = [];
  let inToc = false;
  for (let raw of paras) {
    let t = raw.replace(/^[⚫●■◆▪·•✓✔※]+\s*/, "").trim();
    if (!t) continue;
    if (/^目\s*录$/i.test(t)) { inToc = true; continue; }
    if (inToc) { if (t.length > 120) inToc = false; else continue; }
    if (isJunk(t) || isTableRow(t)) continue;
    const prev = lines[lines.length - 1];
    const startsNew = /^[—\-]{2}/.test(t) ||
      /^([一二三四五六七八九十]+[、.．]|（[一二三四五六七八九十]+）|\d+(\.\d+)?[、.．]\s?|[⚫●■◆▪])/.test(raw.trim()) ||
      headingLike(t);
    const prevOpen = prev && !/[。！？；：”"』）)]$/.test(prev) && prev.length > 30;
    if (prevOpen && !startsNew) lines[lines.length - 1] = prev + t;
    else lines.push(t.replace(/^[—\-]{2}\s*/, ""));
  }
  const norm = (t) => t.replace(/\s/g, "");
  const kept = lines.filter((t, i) => {
    const n = norm(t);
    if (n.length < 20) return true;
    return !lines.some((o, j) => j !== i && norm(o).length > n.length * 1.2 && norm(o).includes(n));
  });
  // 标题过多说明这篇是图表堆砌型（PDF 每格文字都被当成短行），此时整篇按段落渲染更好读
  const headCount = kept.filter(headingLike).length;
  const useHead = kept.length >= 6 && headCount <= kept.length * 0.35;
  return kept.map(t => (useHead && headingLike(t)) ? `<h3>${esc(t.replace(/[：:]$/, ""))}</h3>` : `<p>${esc(t)}</p>`).join("");
}
// ---- 东方财富 · 研报（行业深度 / 个股深度）----
// 口径（2026-12-09 定）：只留券商深度，页数门槛 25 页（实测 30 天 199 份，25 页是深度体例的拐点）。
const YB_NOISE = /(周报|晨会|日报|跟踪|周观察|周度|月报|半月|快评|点评|快报|本周|上周|月度|第[一二三四五六七八九十\d]+[期周]|策略会)/;
const YB_BROKER = /(证券|招银国际|浦银国际|中银国际|交银国际|建银国际|工银国际|农银国际|国泰君安国际|海通国际|中信建投国际|兴证国际|光大证券国际)/;
const YB_DEEPWORD = /(年度策略|投资策略|策略报告|年度展望|深度报告|深度研究|深度：|专题|展望|研究框架|行业研究|行业报告)/;
const YB_PRODUCT = /(ETF|交易型开放式|指数基金|联接基金|基金产品|代销)/;
// 个股研报里专有的滚动稿：新股申购、各类点评、调研纪要
const YB_COMP_NOISE = /(新股申购|新股研究|申购报告|上市公告|点评|快评|事件|跟踪|预告|股东大会|投资者关系|评级调整|更新报告|调研纪要|业绩说明会|路演)/;

// 下载 PDF 取"真实页数"+清洗正文；同一份 PDF 72 小时内只解析一次。
// 页数核验是这条管线的底线：东财标的 30 页实际 5 页的情况不少，只能靠真文件说话。
async function emPdfMeta(url, cacheKey) {
  if (cacheKey) {
    const hit = cget(cacheKey);
    if (hit && hit.text && hit.pages) return hit;
  }
  let pages = 0, text = "";
  try {
    const pr = await fetch(url, { headers: { "user-agent": UA }, signal: AbortSignal.timeout(30000) });
    if (pr.ok) {
      const buf = Buffer.from(await pr.arrayBuffer());
      if (buf.length < 30e6) {
        const { text: raw, pages: pg } = await docExtract(buf);
        pages = pg;
        text = trimReport(pdfClean(raw).join("\n")).join("\n");
      }
    }
  } catch (e) {}
  if (cacheKey && (text || pages)) cset(cacheKey, { text, pages });
  return { pages, text };
}

async function emYanbaoIndex(opts = {}) {
  const company = !!opts.company;
  // 行业用 qType=1，个股用 qType=0；7 天窗口最多翻 4 页
  const type = company ? 0 : 1;
  const all = [];
  for (let p = 1; p <= 4; p++) {
    const list = await emReport(type, 100, 7, p);
    if (!list || !list.length) break;
    all.push(...list);
    if (list.length < 100) break;
  }
  const seen = new Set();
  const cand = [];
  for (const x of all) {
    if (!x || !x.infoCode || seen.has(x.infoCode)) continue;
    seen.add(x.infoCode);
    const t = String(x.title || "");
    const org = String(x.orgSName || x.orgName || "");
    const declared = Number(x.attachPages || 0);
    if (!YB_BROKER.test(org)) continue;                   // 咨询/智库/协会/政府/事务所一律不要
    if (YB_NOISE.test(t)) continue;                       // 周报、晨会、跟踪、月报这类滚动稿
    if (YB_PRODUCT.test(t)) continue;                     // ETF/基金产品报告冒充行业深度
    if (company && YB_COMP_NOISE.test(t)) continue;       // 个股的申购报告/点评/调研纪要
    if (declared < 25) continue;                          // 声明页数就不到 25 的，连下载都省了
    // 时间戳：publishDate 只到天（永远是 00:00:00），infoCode 里编了入库时刻（AP+yyyymmdd+HHMMSS+流水号）。
    // 有精确时刻就用它；没有就落在当天中午。同秒并列的在下面 out 阶段逐条前移 1 秒，保证唯一。
    const dayTs = Date.parse(String(x.publishDate).slice(0, 10) + "T00:00:00+08:00") || 0;
    const precise = emInfoTime(x.infoCode);
    const seq = String(x.infoCode || "").replace(/^[A-Za-z]{2}/, "");
    const ts = precise > dayTs ? precise : (dayTs ? dayTs + 12 * 3600e3 : 0);
    cand.push({ x, t, org, declared, ts, seq });
  }
  cand.sort((a, b) => b.ts - a.ts || String(b.seq).localeCompare(String(a.seq)));
  const usedTs = new Set();
  const out = [];
  let dropped = 0;
  for (const c of cand) {
    if (out.length >= 40) break;
    const x = c.x, t = c.t, org = c.org, ts = c.ts;
    const pdfUrl = `https://pdf.dfcfw.com/pdf/H3_${x.infoCode}_1.pdf`;
    const meta = await emPdfMeta(pdfUrl, "em:" + x.infoCode);
    // 真实页数核验：以 PDF 为准，声明够而实际不够的一律不收
    const pages = meta.pages || c.declared;
    if (pages < 25) { dropped++; continue; }
    const ind = String(x.industryName || "").trim();
    const stock = String(x.stockName || "").trim();
    const code = String(x.stockCode || "").trim();
    const subj = company && stock ? `${stock}${code ? `（${code}）` : ""} ` : "";
    const head = `<p><strong>${esc(org)}</strong>　${esc(company ? (ind || stock) : ind)}　${pages} 页　${esc(String(x.publishDate || "").slice(0, 10))}　` +
      `<a href="${pdfUrl}">研报原文 PDF</a></p>`;
    let bodyHtml = "";
    let text = meta.text || "";
    const chars = text.replace(/\s/g, "").length;
    if (chars >= 400) {
      let paras = text.split(/\n+/).map(s => s.trim()).filter(Boolean);
      const startRe = /^(核心观点|投资要点|主要观点|观点|摘要|内容摘要|报告要点|投资策略|年度策略|核心结论|正文|事件点评)/;
      const si = paras.findIndex(y => startRe.test(y));
      if (si > 0 && si < paras.length * 0.6) paras = paras.slice(si);
      const ei = paras.findIndex(y => /免责声明|分析师承诺|评级说明|评级体系|法律声明|特别声明|本公司具备|证券投资咨询业务资格|邮政编码|作者保证报告|投资评级说明/.test(y));
      if (ei > 3) paras = paras.slice(0, ei);
      paras = paras.slice(0, 90);
      let acc = 0, cut = paras.length;
      for (let k = 0; k < paras.length; k++) {
        acc += paras[k].replace(/\s/g, "").length;
        if (acc > 2600) { cut = k + 1; break; }
      }
      paras = paras.slice(0, cut);
      const h = ybFormat(paras);
      if (h.replace(/<[^>]+>/g, "").replace(/\s/g, "").length >= 200) bodyHtml = h;
    }
    const tail = `<p><em>以上为核心观点摘录，图表与完整数据见上方 PDF。</em></p>`;
    const html = head + (bodyHtml || `<p>（该报告以图表/数据为主，文本摘录不足，请直接看 PDF）</p>`) + tail;
    const plain = (bodyHtml ? bodyHtml.replace(/<[^>]+>/g, "") : t).replace(/\s+/g, " ").trim();
    // 同秒并列的逐条前移 1 秒，让 40 条时间戳互不相同（阅读器排序才有确定先后）
    let pubTs = ts || Date.now();
    while (usedTs.has(pubTs)) pubTs -= 1000;
    usedTs.add(pubTs);
    out.push({
      id: "em:" + x.infoCode,
      url: `https://data.eastmoney.com/report/info/${x.infoCode}.html`,
      title: `${org}·${pages}页：${subj}${t}`,
      pub: pubTs,
      summary: (ind ? ind + "｜" : "") + (subj ? subj : "") + t,
      art: { ok: true, html, text: plain, chars: html.replace(/<[^>]+>/g, "").replace(/\s/g, "").length, title: "", imgs: 0 }
    });
  }
  if (dropped) console.log(`[研报${company ? "·公司" : "·行业"}] 声明 20 页以上但实际不足，剔除 ${dropped} 条`);
  return out;
}

SOURCES["em-yanbao"] = { gvp: "y1", gver: "h1", title: "东方财富 · 行业深度研报", site: "https://data.eastmoney.com/report/", limit: 40, keepAll: true, index: () => emYanbaoIndex() };
SOURCES["em-yanbao-company"] = { gvp: "y1", gver: "h1", title: "东方财富 · 公司深度研报", site: "https://data.eastmoney.com/report/", limit: 40, keepAll: true, index: () => emYanbaoIndex({ company: true }) };

// ---- 南方周末：首页取 /contents/<id>，Readability 取全文 ----
async function nfzmIndex() {
  const { text } = await raw("https://www.infzm.com/");
  const seen = new Set(), out = [];
  for (const m of text.matchAll(/href="(?:\/contents\/)(\d+)/g)) {
    const id = m[1];
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ id: "nfzm:" + id, url: "https://www.infzm.com/contents/" + id });
    if (out.length >= 30) break;
  }
  return out;
}
SOURCES["nfzm"] = { title: "南方周末", site: "https://www.infzm.com/", limit: 15, conc: 2, gap: 300, index: nfzmIndex };

// ---- 南方人物周刊：首页取 /article/<id> ----
async function nfpeopleIndex() {
  const { text } = await raw("https://www.nfpeople.com/");
  const seen = new Set(), out = [];
  for (const m of text.matchAll(/href="(?:https?:\/\/www\.nfpeople\.com)?\/article\/(\d+)/g)) {
    const id = m[1];
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ id: "nfp:" + id, url: "https://www.nfpeople.com/article/" + id });
    if (out.length >= 30) break;
  }
  return out;
}
SOURCES["nfpeople"] = { title: "南方人物周刊", site: "https://www.nfpeople.com/", limit: 15, conc: 2, gap: 300, titleSuffix: "~\\s*南方人物周刊", index: nfpeopleIndex };




// ---- 晚点 LatePost：首页取 id，再向后递增探测，避免首页漏稿 ----
async function lpArticle(id) {
  const url = "https://www.latepost.com/news/dj_detail?id=" + id;
  const { status, text } = await raw(url);
  if (status !== 200) return null;
  const tm = /<title>([^<]*)<\/title>/.exec(text);
  if (!tm) return null;
  const dm = /(20\d{2})\/(\d{1,2})\/(\d{1,2})/.exec(text);
  const pub = dm ? new Date(Number(dm[1]), Number(dm[2]) - 1, Number(dm[3]), 12, 0).getTime() : Date.now();
  const art = await fetchArticle(url);
  if (!art || !art.ok || (art.chars || 0) < 400) return null;
  return { id: "lp:" + id, url, title: tm[1].trim(), pub, art };
}
async function lpIndex() {
  const { text } = await raw("https://www.latepost.com/");
  const home = new Set();
  for (const m of text.matchAll(/dj_detail\?id=(\d+)/g)) home.add(Number(m[1]));
  const max = home.size ? Math.max(...home) : 0;
  const cand = new Set(home);
  for (let i = 1; i <= 8; i++) if (max) cand.add(max + i);
  const ids = [...cand].sort((a, b) => b - a).slice(0, 16);
  const out = [];
  for (const id of ids) { try { const a = await lpArticle(id); if (a) out.push(a); } catch (e) {} }
  out.sort((a, b) => b.pub - a.pub);
  return out;
}
SOURCES["lp-latest"] = { title: "晚点 LatePost", site: "https://www.latepost.com/", limit: 12, index: lpIndex };

export { SOURCES, pdfReflow, irFormat };


// ================= 朝中社 · 中文（KCNA）=================
// 官网只有 http 可通，https 握手失败；稿件普遍短于 300 字，不能走通用正文判废逻辑，
// 这里自带解析：列表拿标题+日期，正文取 <article> 里的段落，按纯文本重建，避免 august_name 之类的别名标签。
async function kcnaIndex() {
  const base = "http://kcna.kp";
  const listUrl = base + "/cn/article/list/6a47505ba5268fd7749c0fe11e4b24b4";
  const { text } = await raw(listUrl);
  const out = [], seen = new Set();
  const re = /<a href="\/cn\/article\/detail\/([0-9a-f]{32})"[^>]*>([\s\S]*?)<\/a>\s*<span><nobr>\s*\[?([\d.]{6,12})\]?\s*<\/nobr>/g;
  for (const m of text.matchAll(re)) {
    const id = m[1];
    if (seen.has(id)) continue;
    seen.add(id);
    const title = strip(m[2]).replace(/^[-·•\s]+/, "");
    if (!title || title.length < 4) continue;
    const d = m[3].replace(/[\[\]]/g, "").replace(/\.$/, "").split(".").map(x => x.trim());
    const pub = d.length >= 3 ? new Date(Number(d[0]), Number(d[1]) - 1, Number(d[2]), 9, 0).toUTCString() : "";
    out.push({ id, url: base + "/cn/article/detail/" + id, title, pub });
    if (out.length >= 15) break;
  }
  // 正文：逐篇取 <article> 里的段落
  const queue = [...out];
  await Promise.all(Array.from({ length: 2 }, async () => {
    while (queue.length) {
      const it = queue.shift();
      try {
        const { text: h } = await raw(it.url);
        const seg = (/<article>([\s\S]*?)<\/article>/.exec(h) || [])[1] || "";
        const ps = [...seg.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/g)]
          .map(x => strip(x[1])).filter(x => x.length > 12);
        if (!ps.length) continue;
        const txt = ps.join("\n");
        it.art = { ok: true, html: ps.map(p => `<p>${esc(p)}</p>`).join(""), text: txt, chars: txt.replace(/\s/g, "").length, title: it.title, imgs: 0 };
        it.summary = txt.replace(/\s+/g, " ").slice(0, 200);
      } catch {}
    }
  }));
  return out;
}
SOURCES["kcna-cn"] = {
  title: "朝中社 · 中文", site: "http://kcna.kp/cn", limit: 15, conc: 2,
  keepAll: true, gver: "h1", gvp: "f9", index: kcnaIndex
};


// ================= 朝鲜日报 · 中文版（cnnews.chosun.com）=================
// 原来配的是韩国母站 www.chosun.com 的韩文 RSS，阅读器里出来一片韩文。
// 中文版是老的 ASP 站，没有 RSS，按栏目列表解析，正文走通用提取。
async function chosunCnIndex() {
  const base = "https://cnnews.chosun.com";
  const out = [], seen = new Set();
  for (const cate of ["C01", "C08"]) {
    let text = "";
    try { text = (await raw(ftProxy(base + "/client/news/lst.asp?cate=" + cate))).text; } catch { continue; }
    for (const blk of text.split('<li class="articleListPassNews_m">').slice(1)) {
      const m = /viw\.asp\?nNewsNumb=(\d+)/.exec(blk);
      const t = /<strong>([\s\S]*?)<\/strong>/.exec(blk);
      const d = /(\d{4}-\d{2}-\d{2})/.exec(blk);
      const p = /<p>([\s\S]*?)<\/p>/.exec(blk);
      if (!m || !t) continue;
      const id = m[1];
      if (seen.has(id)) continue;
      seen.add(id);
      const title = strip(t[1]);
      if (title.length < 5) continue;
      out.push({
        id, url: base + "/client/news/viw.asp?nNewsNumb=" + id,
        title,
        pub: d ? d[1] + "T09:00:00+08:00" : "",
        summary: p ? strip(p[1]).slice(0, 200) : ""
      });
    }
  }
  out.sort((a, b) => (b.pub || "").localeCompare(a.pub || ""));
  return out.slice(0, 20);
}
SOURCES["chosun-all"] = {
  title: "朝鲜日报 · 中文", site: "https://cnnews.chosun.com/", limit: 20, conc: 3,
  index: chosunCnIndex, keepAll: true, gver: "h3"
};

// 付费墙大源（quanwenrss 全文，文件 1MB+，NWT 直连拉不动）：转发前 12-15 条
SOURCES["nytimes-latest"] = { title: "纽约时报 · 最新", site: "https://www.nytimes.com/", limit: 10, mirror: "https://feed.quanwenrss.com/feed/nytimes-latest.xml" };
SOURCES["bloomberg-latest"] = { title: "彭博 · 市场", site: "https://www.bloomberg.com/", limit: 15, mirror: "https://feed.quanwenrss.com/feed/bloomberg-latest.xml" };
SOURCES["morganstanley-global"] = { title: "摩根士丹利 · 研究", site: "https://www.morganstanley.com/", limit: 10, mirror: "https://feed.quanwenrss.com/feed/morganstanley-global.xml" };

// —— 中文源走网关统一清洗 ——
// 上游正文里常漏出 markdown（![Image](url)、###标题）、抓取残留（Final URL:）和整段导航目录（*   [文字](url)）
const MD_CLEAN = (h) => {
  let s = String(h || "");
  // —— 纯文本/markdown 源先按行清（NHK 抓失败页、cnBeta 未转义的 # 标题都在这一层）——
  const lines = s.split(/\r?\n/).map(x => x.trim());
  const out = [];
  let skipNav = false;
  for (let ln of lines) {
    if (!ln) continue;
    if (/^Final URL:/i.test(ln)) { skipNav = true; continue; }         // 抓取失败页头
    if (/^\*\s{2,}\[/.test(ln)) { skipNav = true; continue; }         // 站内导航列表
    if (skipNav && /^\*\s{2,}\[/.test(ln)) continue;
    if (/^\*\s{2,}\[/.test(ln)) continue;
    if (/^(扫码关注|下载客户端|点击报名按钮|用户名登录|还没有账号)/.test(ln)) continue;
    if (/^#{1,6}\s+/.test(ln)) { out.push("<h3>" + esc(ln.replace(/^#{1,6}\s+/, "")) + "</h3>"); skipNav = false; continue; }
    ln = ln.replace(/\[!\s*\[Image[^\]]*\]\(\s*([^)\s]+)[^)]*\)\]\([^)]*\)/g, '<img src="$1"/>');
    ln = ln.replace(/!\[Image[^\]]*\]\(\s*([^)\s]+)[^)]*\)/g, '<img src="$1"/>');
    ln = ln.replace(/\[(\d+\s*条评论|评论|阅读原文)\]\(\s*[^)\s]+\s*\)/g, "");
    ln = ln.replace(/^(?:\d{2,4}年)?\d{1,2}月\d{1,2}日\s+\d{1,2}:\d{2}\s+/g, "");
    ln = ln.replace(/\s*次阅读\s*稿源[:：]\s*/g, " · 来源：");
    if (/^<\/?(p|div|h\d|img|ul|ol|li|table|tr|td|section|figure)[\s>/]/.test(ln)) out.push(ln);
    else out.push("<p>" + ln + "</p>");
  }
  s = out.join("");
  s = s.replace(/<p>\s*Final URL:[\s\S]*?<\/p>/gi, "");
  s = s.replace(/<p>\s*\*\s{2,}[\s\S]*?<\/p>/gi, "");
  s = s.replace(/<p>\s*(?:<br\s*\/?>\s*)*<\/p>/gi, "");
  return s;
};
SOURCES["nhkworld-zh"] = { title: "NHK WORLD-JAPAN（中文）·新闻", site: "https://www3.nhk.or.jp/nhkworld/zh/", limit: 20, mirror: "https://feed.quanwenrss.com/feed/nhkworld-zh.xml", mdFix: MD_CLEAN, minBody: 200 };
SOURCES["cnbeta-all"] = { title: "cnBeta · 全部资讯", site: "https://www.cnbeta.com.tw/", limit: 20, mirror: "https://feed.quanwenrss.com/feed/cnbeta-all.xml", mdFix: MD_CLEAN, minBody: 200 };
SOURCES["huxiu-world"] = { title: "虎嗅 · 国际热点", site: "https://www.huxiu.com/", limit: 15, mirror: "https://feed.quanwenrss.com/feed/huxiu-world.xml", mdFix: MD_CLEAN, minBody: 200 };
SOURCES["huxiu-finance"] = { title: "虎嗅 · 金融财经", site: "https://www.huxiu.com/", limit: 15, mirror: "https://feed.quanwenrss.com/feed/huxiu-finance.xml", mdFix: MD_CLEAN, minBody: 200 };
SOURCES["huxiu-tech"] = { title: "虎嗅 · 前沿科技", site: "https://www.huxiu.com/", limit: 15, mirror: "https://feed.quanwenrss.com/feed/huxiu-tech.xml", mdFix: MD_CLEAN, minBody: 200 };
SOURCES["huxiu-business"] = { title: "虎嗅 · 商业消费", site: "https://www.huxiu.com/", limit: 15, mirror: "https://feed.quanwenrss.com/feed/huxiu-business.xml", mdFix: MD_CLEAN, minBody: 200 };

// 外文 quanwenrss 源统一走网关：mirror 取全文 → 腾讯翻标题 → 写 KV
SOURCES["wsj-latest"] = { title: "华尔街日报 · 头版", site: "https://www.wsj.com/", limit: 15, mirror: "https://feed.quanwenrss.com/feed/wsj-latest.xml" };
SOURCES["wsj-markets"] = { title: "华尔街日报 · 市场与金融", site: "https://www.wsj.com/", limit: 12, mirror: "https://feed.quanwenrss.com/feed/wsj-markets.xml" };
SOURCES["economist-asia"] = { title: "经济学人 · 亚洲", site: "https://www.economist.com/asia", limit: 10, mirror: "https://feed.quanwenrss.com/feed/economist-asia.xml" };
SOURCES["economist-europe"] = { title: "经济学人 · 欧洲", site: "https://www.economist.com/europe", limit: 10, mirror: "https://feed.quanwenrss.com/feed/economist-europe.xml" };
SOURCES["economist-finance-and-economics"] = { title: "经济学人 · 金融与经济", site: "https://www.economist.com/finance-and-economics", limit: 10, mirror: "https://feed.quanwenrss.com/feed/economist-finance-and-economics.xml" };
SOURCES["economist-international"] = { title: "经济学人 · 国际", site: "https://www.economist.com/international", limit: 10, mirror: "https://feed.quanwenrss.com/feed/economist-international.xml" };
SOURCES["economist-leaders"] = { title: "经济学人 · 社论", site: "https://www.economist.com/leaders", limit: 10, mirror: "https://feed.quanwenrss.com/feed/economist-leaders.xml" };
SOURCES["newyorker-today"] = { title: "纽约客 · 今日", site: "https://www.newyorker.com/", limit: 8, mirror: "https://feed.quanwenrss.com/feed/newyorker-today.xml" };
// 2026-12-22 纽约客杂志：官网 magazine/rss 只给一两句导语（约 130 字符），改走 quanwenrss 全文镜像（漫画类条目本身无正文）
SOURCES["newyorker-magazine"] = { title: "纽约客 · 杂志", site: "https://www.newyorker.com/magazine", limit: 20, mirror: "https://feed.quanwenrss.com/feed/newyorker-magazine.xml" };
SOURCES["the-atlantic-latest"] = { title: "大西洋月刊 · 最新", site: "https://www.theatlantic.com/", limit: 8, mirror: "https://feed.quanwenrss.com/feed/the-atlantic-latest.xml" };

// 2026-12-22 南华早报：官网上游 RSS 只给约 500 字符的预览（句尾带 …），改回 quanwenrss 全文镜像
SOURCES["scmp-latest"] = { title: "南华早报 · 中国", site: "https://www.scmp.com/", limit: 20, mirror: "https://feed.quanwenrss.com/feed/scmp-latest.xml" };

// 南方周末：官网付费墙只给预览，改走 quanwenrss 全文（免费稿全文，付费稿仍是预览）
SOURCES["nfzm"] = { title: "南方周末", site: "https://www.infzm.com/", limit: 15, mirror: "https://feed.quanwenrss.com/feed/nfzm-latest.xml" };

// 2026-12-07 P0：AP / Reuters 两个专栏改为网关翻标题（quanwenrss 仍在更新）
SOURCES["apnews-latest"] = { title: "AP News Latest", site: "https://apnews.com/", limit: 20, mirror: "https://feed.quanwenrss.com/feed/apnews-latest.xml" };
SOURCES["reuters-breakingviews"] = { title: "Reuters Breakingviews", site: "https://www.reuters.com/breakingviews/", limit: 12, mirror: "https://feed.quanwenrss.com/feed/reuters-breakingviews.xml" };
SOURCES["reuters-investigations"] = { title: "Reuters Investigations", site: "https://www.reuters.com/investigates/", limit: 10, mirror: "https://feed.quanwenrss.com/feed/reuters-investigations.xml" };

// 2026-12-22 Axios：原来走网关直通（只翻标题、正文没有段落双语），改走 quanwenrss 全文镜像进双语流水线
SOURCES["axios"] = { title: "Axios", site: "https://www.axios.com/", limit: 30, mirror: "https://feed.quanwenrss.com/feed/axios.xml" };

// 2026-12-22 Ness Labs 通讯：quanwenrss 没有这个源，直接吃官网 newsletter 订阅 feed（自带全文），补上段落双语
SOURCES["nesslabs-newsletter"] = Object.assign(
  feedSourceInline("nesslabs-newsletter", "https://nesslabs.com/feed?post_type=newsletter", "Ness Labs", "https://nesslabs.com/", 10, 50),
  { gver: "h2", keepAll: true });

// ================= 自选池：多用户同步码，名单从网关管理员接口读取 =================
// 每个有效同步码对应一份名单；每轮合并去重后按股票抓一次，再按各自名单过滤生成独立 feed。
// 管理员码就是 owner 同步码，环境变量 WATCH_TOKEN（GitHub Actions secret）；日志里不打印同步码和管理员密钥。
const WATCH_DAYS = Number(process.env.WATCH_DAYS || 4);
const IR_DAYS = Number(process.env.IR_DAYS || 30);
const REPORT_DAYS = Number(process.env.REPORT_DAYS || 30);
const REPORT_PER_STOCK = Number(process.env.REPORT_PER_STOCK || 8);
const WATCH_BASE = String(process.env.RSS_GATEWAY || "https://rss-gateway.pages.dev/tf").replace(/\/+$/, "");
const WATCH_TOKEN_RE = /^flw_[a-z0-9]{12,32}$/;
function watchCodeKey(raw) {
  const s = String(raw || "").trim();
  if (/^\d{6}$/.test(s)) return s;
  if (/^\d{4,5}$/.test(s)) return s.padStart(5, "0");
  const m = /^us([0-9A-Za-z.]+)$/i.exec(s);
  if (m) return "us" + m[1].replace(/\.(oq|n|o|a|us|p)$/i, "").toUpperCase();
  return "";
}
function watchPoolFromItems(items) {
  const pool = { a: [], hk: [], us: [] };
  const seen = new Set();
  for (const raw of (Array.isArray(items) ? items : [])) {
    const key = watchCodeKey(raw && raw.code);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const name = String((raw && raw.name) || key).trim();
    const grp = String((raw && raw.grp) || "").trim();
    if (/^\d{6}$/.test(key)) pool.a.push({ code: key, name, grp });
    else if (/^\d{5}$/.test(key)) pool.hk.push({ code: key, name, grp });
    else if (/^us[A-Z0-9.]{1,12}$/.test(key)) {
      const ticker = key.slice(2).replace(/\./g, "");
      pool.us.push({ ticker, code: "us" + ticker, name, grp });
    }
  }
  return pool;
}
let _watchAccountsPromise = null;
async function watchAccounts() {
  if (_watchAccountsPromise) {
    try { return await _watchAccountsPromise; } catch (e) { _watchAccountsPromise = null; throw e; }
  }
  _watchAccountsPromise = (async () => {
    /* 管理员码就是 owner 同步码（secret WATCH_TOKEN）；如旧环境仍有 WATCH_ADMIN_KEY 也兼容 */
    const adminKey = String(process.env.WATCH_ADMIN_KEY || process.env.WATCH_TOKEN || "").trim();
    if (!adminKey) throw new Error("WATCH_TOKEN missing");
    const r = await fetch(WATCH_BASE + "/admin/watch", {
      headers: { "user-agent": UA, accept: "application/json", "x-admin-key": adminKey },
      signal: AbortSignal.timeout(25000),
    });
    if (!r.ok) throw new Error("watch admin list " + r.status);
    const j = await r.json();
    const rawCodes = Array.isArray(j && j.codes) ? j.codes : [];

    const accounts = [];
    for (const c of rawCodes) {
      if (!c || c.active === false) continue;
      const token = String(c.token || "").trim();
      if (!WATCH_TOKEN_RE.test(token)) continue;
      let items = null;
      if (Array.isArray(c.items)) {
        items = c.items;
      } else {
        /* admin list 不再返回完整名单；按有效同步码逐个取名单（日志不打印同步码） */
        const wr = await fetch(WATCH_BASE + "/watch?token=" + encodeURIComponent(token), {
          headers: { "user-agent": UA, accept: "application/json" },
          signal: AbortSignal.timeout(25000),
        });
        if (!wr.ok) {
          console.log("watch account fetch failed: status " + wr.status);
          continue;
        }
        const wj = await wr.json();
        items = Array.isArray(wj && wj.items) ? wj.items : [];
      }
      const pool = watchPoolFromItems(items);
      const allCodes = new Set([...pool.a, ...pool.hk, ...pool.us].map(w => w.code));
      const aCodes = new Set(pool.a.map(w => w.code));
      accounts.push({
        token,
        hash: crypto.createHash("sha256").update(token).digest("hex").slice(0, 12),
        name: String(c.name || ""),
        pool,
        allCodes,
        aCodes,
        count: items.length,
      });
    }
    console.log("watch accounts: " + accounts.length + " active");
    return accounts;
  })();
  try { return await _watchAccountsPromise; } catch (e) { _watchAccountsPromise = null; throw e; }
}

let _watchPoolPromise = null;
async function watchPool() {
  if (_watchPoolPromise) {
    try { return await _watchPoolPromise; } catch (e) { _watchPoolPromise = null; throw e; }
  }
  _watchPoolPromise = (async () => {
    const accounts = await watchAccounts();
    const pool = { a: [], hk: [], us: [] };
    const seen = new Set();
    for (const acct of accounts) {
      for (const w of [...acct.pool.a, ...acct.pool.hk, ...acct.pool.us]) {
        if (seen.has(w.code)) continue;
        seen.add(w.code);
        if (/^\d{6}$/.test(w.code)) pool.a.push(w);
        else if (/^\d{5}$/.test(w.code)) pool.hk.push(w);
        else pool.us.push(w);
      }
    }
    console.log("watch pool: " + pool.a.length + " A / " + pool.hk.length + " HK / " + pool.us.length + " US");
    return pool;
  })();
  try { return await _watchPoolPromise; } catch (e) { _watchPoolPromise = null; throw e; }
}
const cstDay = ms => new Date(ms + 8 * 3600e3).toISOString().slice(0, 10);
const cstYmd = ms => cstDay(ms).replace(/-/g, "");

// ---- A股：全部走东财转载（一次请求按日期窗口拉整个池子，支持 begin_time/end_time；每天沪深公告都在里面）----
const EM_LIST = "https://np-anotice-stock.eastmoney.com/api/security/ann";
function emIsIR(x) {
  const cols = (x.columns || []).map(c => c.column_name || "").join("|");
  return /调研/.test(cols) || /投资者关系活动|调研活动|特定对象调研/.test(String(x.title || ""));
}
async function emList(codes, begin, end) {
  const rows = [];
  for (let pi = 1; pi <= 8; pi++) {
    const u = EM_LIST + "?sr=-1&page_size=100&page_index=" + pi + "&ann_type=A&client_source=web&stock_list=" + codes.join(",") + "&begin_time=" + begin + "&end_time=" + end;
    const r = await raw(u, { headers: { referer: "https://data.eastmoney.com/" } });
    if (r.status !== 200) throw new Error("EM" + r.status);
    const j = JSON.parse(r.text);
    const arr = (j.data && j.data.list) || [];
    rows.push(...arr);
    if (arr.length < 100) break;
    await new Promise(z => setTimeout(z, 500));
  }
  return rows;
}
// 公告 PDF 地址直接由 art_code 拼出来，不再走详情接口。
// 详情接口 np-cnotice 从 GitHub runner 上会 ECONNRESET，一失败整条就被丢掉：
// 2026-12-12 实测同一天只出 35 条公告、2 条纪要（云主机上是 52 条、12 条）。
// 拼出来的 pdf.dfcfw.com/pdf/H2_<art_code>_1.pdf 在 runner 上 12/12 都能下。
function emPdfUrl(artCode) {
  return artCode ? "https://pdf.dfcfw.com/pdf/H2_" + artCode + "_1.pdf" : "";
}
// 公告发布时间。
// 东财的 notice_date 只有日期、且一律是 00:00:00，真实时刻在 display_time / eiTime 里，
// 形如 "2026-12-15 07:44:36:869"（最后一段是毫秒，用冒号隔开，不是标准时间格式）。
// 以前直接用 notice_date：12-14 傍晚发的公告被标成 12-15 00:00，再按 UTC 解析又多偏 8 小时，
// 同一天十几条挤在同一个时间点，看不出哪条是刚发的，排也排不出先后。
function emPub(x) {
  const raw = String(x.display_time || x.eiTime || "");
  const m = raw.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:[:.](\d{1,3}))?/);
  if (m) {
    const ms = Date.parse(m[1] + "-" + m[2] + "-" + m[3] + "T" + m[4] + ":" + m[5] + ":" + m[6] + "+08:00");
    if (!isNaN(ms)) return ms;
  }
  const nd = String(x.notice_date || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (nd) {
    const ms = Date.parse(nd[1] + "-" + nd[2] + "-" + nd[3] + "T00:00:00+08:00");
    if (!isNaN(ms)) return ms;
  }
  return Date.now();
}

async function emAItems() {
  const pool = (await watchPool()).a;
  if (!pool.length) return [];
  const byCode = new Map(pool.map(w => [w.code, w]));
  const codes = pool.map(w => w.code);
  const now = Date.now();
  const rows = [];
  try { rows.push(...await emList(codes, cstDay(now - WATCH_DAYS * 86400e3), cstDay(now))); }
  catch (e) { console.log("em ann", e.message.slice(0, 40)); }
  try {
    for (const x of await emList(codes, cstDay(now - IR_DAYS * 86400e3), cstDay(now))) if (emIsIR(x)) rows.push(x);
  } catch (e) { }
  const map = new Map();
  for (const x of rows) if (x && x.art_code) map.set(x.art_code, x);
  const list = [...map.values()].sort((a, b) => String(b.notice_date).localeCompare(String(a.notice_date))).slice(0, 140);
  const out = [];
  for (const x of list) {
    const rawCode = (x.codes && x.codes[0] && x.codes[0].stock_code) || "";
    const code = watchCodeKey(rawCode);
    const w = byCode.get(code);
    if (!w) continue;
    const rawTitle = String(x.title || "");
    const clean = rawTitle.replace(/^[^:：]{2,8}[:：]\s*/, "");
    const rel = emIsIR(x) && !/通知|提示性|关于召开/.test(rawTitle);
    if (!rel && A_NOISE.test(clean)) continue;
    const pdf = emPdfUrl(x.art_code);
    if (!pdf) continue;
    const text = await pdfUrlText(pdf, "em" + x.art_code).catch(() => "");
    let html = "", qa = 0;
    if (rel) {
      const fmt = text ? irFormat(text) : null;
      if (fmt) { html = fmt.html; qa = fmt.qa; }
    } else {
      let paras = [], risks = [];
      if (text) { try { const br = briefAnnouncement(pdfReflow(text), clean); paras = br.out || []; risks = br.risks || []; } catch (e) { } }
      html = paras.map(z => "<p>" + esc(z) + "</p>").join("");
      if (risks.length) html += "<p><em>公告列示风险：" + esc(risks.join("、")) + "（详见原文）。</em></p>";
      if (!html) html = text ? "<p>（正文以表格/附件为主，自动摘录不足，请查看原文 PDF）</p>" : "<p>（正文为 PDF，未取到文本）</p>";
    }
    const when = new Date(emPub(x));
    const head = "<p><strong>" + esc(w.name) + " " + esc(w.code) + "</strong>　" + (rel ? "【纪要】" : "") + esc(clean) + "</p>" +
      "<p>公告时间：" + esc(isNaN(when.getTime()) ? "" : when.toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })) +
      "　<a href=\"" + esc(pdf) + "\">查看原文 PDF</a></p>" +
      (rel ? "<p><em>纪要正文由原文 PDF 自动整理" + (qa ? "，共 " + qa + " 组问答" : "") + "；原文点上方链接。</em></p>"
        : "<p><em>要点摘录，全文点上方原文链接。</em></p>");
    out.push({
      id: "ema:" + x.art_code,
      code: w.code,
      url: pdf,
      title: w.name + " " + w.code + " · " + (rel ? "【纪要】" : "") + clean,
      pub: when.getTime() || Date.now(),
      summary: clean,
      html: head + (rel && !html ? "<p>（记录表为简表，问答部分在附件会议记录里，点原文 PDF 看）</p>" : html)
    });
    await new Promise(z => setTimeout(z, 250));
  }
  return out;
}


// 东财/巨潮部分链接后缀是 .pdf，实际回传的是 Word（zip/docx）：pdf-parse 解不了，会抽到空文本。
// docx 就是 zip，这里读本地头找到 word/document.xml，用内置 zlib 解压，按段落取 <w:t> 文字，不引第三方解压包。
function docxText(buf) {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let off = 0;
  while (off + 30 <= buf.length) {
    if (buf[off] !== 0x50 || buf[off + 1] !== 0x4b || buf[off + 2] !== 0x03 || buf[off + 3] !== 0x04) break;
    const method = view.getUint16(off + 8, true);
    const compSize = view.getUint32(off + 18, true);
    const nameLen = view.getUint16(off + 26, true);
    const extraLen = view.getUint16(off + 28, true);
    const name = buf.slice(off + 30, off + 30 + nameLen).toString("utf8");
    const dataStart = off + 30 + nameLen + extraLen;
    const data = buf.slice(dataStart, dataStart + compSize);
    if (name === "word/document.xml") {
      const xml = method === 8 ? zlib.inflateRawSync(data).toString("utf8") : data.toString("utf8");
      const paras = xml.split(/<w:p[ >]/).slice(1).map(p =>
        [...p.matchAll(/<w:t[^>]*>([\s\S]*?)<\/w:t>/g)].map(m => m[1]).join("")
      ).filter(Boolean);
      return paras.join("\n")
        .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"');
    }
    off = dataStart + compSize;
  }
  return "";
}

// 按文件真实类型（魔数）抽正文，而不是只看后缀：%PDF 走 pdf-parse，PK(zip) 走 docx。
async function docExtract(buf) {
  const head = buf.slice(0, 5).toString("latin1");
  if (head.startsWith("PK")) return { text: docxText(buf), pages: 0 };
  if (!head.startsWith("%PDF")) return { text: "", pages: 0 };
  const pdfParse = require("pdf-parse");
  const d = await pdfParse(buf);
  const text = String(d.text || "").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  return { text, pages: Number(d.numpages || 0) };
}

// 下载并抽取 PDF 文本，同一份公告只抽一次
async function pdfUrlText(url, key) {
  const hit = cget("pdft-" + key, 24 * 60);
  if (hit && hit.text !== undefined) return hit.text;
  const pdf = url;
  let text = "";
  if (pdf) {
    try {
      const pr = await fetch(pdf, { headers: { "user-agent": UA }, signal: AbortSignal.timeout(25000) });
      if (pr.ok) {
        const buf = Buffer.from(await pr.arrayBuffer());
        if (buf.length < 3.5e6) {
          const { text: t } = await docExtract(buf);
          text = t;
        }
      }
    } catch (e) { }
  }
  cset("pdft-" + key, { text });
  return text;
}
// 纪要（调研记录表/会议记录）排版：PDF 抽出的文本先按问答切开，再还原成"问题 + 答"的正文
function irFlat(text) {
  // PDF 会把"（1）（2）"这种拆成三行，先粘回去，免得后面把括号里的序号当页码删掉
  const norm = String(text || "").replace(/[（(]\s*\n\s*(\d{1,2})\s*\n\s*[）)]/g, "（$1）");
  const lines = norm.replace(/\r/g, "").split(/\n+/).map(x => x.trim()).filter(Boolean);
  const keep = [];
  for (let i = 0; i < lines.length; i++) {
    const x = lines[i];
    if (/^[\u4e00-\u9fa5（）()·]{2,20}(股份有限公司|有限责任公司|有限公司)\d?$/.test(x)) {
      // 页眉的公司名，顺带把紧跟的页码一起吃掉
      if (i + 1 < lines.length && /^\d{1,3}$/.test(lines[i + 1])) i++;
      continue;
    }
    if (/^\d{1,3}\s*\/\s*\d{1,3}$/.test(x)) continue;
    if (/^第\s*\d+\s*页/.test(x)) continue;
    keep.push(x);
  }
  // 行与行之间留空格而不是直接黏死：否则段首序号（如“1.请问…”）前面黏着上一句的汉字，
  // 下面按序号切问答时会被“序号前须是标点/空白”的规则误判成正文里的小数点，第一条问答被漏掉。
  return keep.join(" ").replace(/^\s*\d{1,3}\s*\/\s*\d{1,3}/, "").replace(/^第\s*\d+\s*页/, "");
}
// 简表（只有栏目没有问答）：按固定栏目切开，横排字段竖过来
function irForm(flat) {
  const labels = ["编号", "投资者关系活动类别", "参与单位名称及人员姓名", "时间", "地点", "上市公司接待人员", "投资者关系活动主要内容介绍", "附件清单"];
  const pos = [];
  let from = 0;
  for (const lb of labels) {
    const i = flat.indexOf(lb, from);
    if (i >= 0) { pos.push({ lb, i }); from = i + lb.length; }
  }
  if (pos.length < 3) return "";
  pos.sort((a, b) => a.i - b.i);
  let html = "";
  for (let k = 0; k < pos.length; k++) {
    const seg = flat.slice(pos[k].i + pos[k].lb.length, k + 1 < pos.length ? pos[k + 1].i : flat.length).trim();
    if (!seg) continue;
    html += "<p><strong>" + esc(pos[k].lb) + "</strong>　" + esc(seg.slice(0, 400)) + "</p>";
  }
  return html;
}
function irFormat(text) {
  const flat = irFlat(text);
  if (!flat || flat.length < 40) return null;
  let meta = "", body = flat;
  const cut = flat.search(/(会议内容|投资者关系活动主要内容介绍|主要内容介绍|互动交流)/);
  if (cut > 20) {
    meta = flat.slice(0, cut);
    body = flat.slice(cut).replace(/^(?:会议内容|投资者关系活动主要内容介绍|主要内容介绍|互动交流)[:：]?/, "");
  }
  // 有的记录表写成"问题1：… 回答：…"，先把问答环节之前的开场白摘出去
  const qaSec = body.search(/问答环节|互动交流环节|交流环节/);
  if (qaSec > 40) body = body.slice(qaSec);
  const qas = [];
  let marks = [];
  if ((body.match(/问题\d*[:：]/g) || []).length) {
    const segs = body.split(/(?=问题\d*[:：])/);
    let n = 0;
    for (const seg of segs) {
      const x = seg.trim(); if (!/^问题\d*[:：]/.test(x)) continue;
      const m2 = x.match(/^问题\d*[:：]([\s\S]*?)(?:回答|回复|答|答复)[:：]([\s\S]*)$/);
      if (m2 && m2[2].trim()) qas.push({ n: ++n, q: m2[1].trim(), a: m2[2].trim().slice(0, 2400) });
    }
  } else if ((body.match(/Q\d*[:：]/g) || []).length) {
    // Q：… A：… 这种
    const segs = body.split(/(?=Q\d*[:：])/);
    let n = 0;
    for (const seg of segs) {
      const x = seg.trim(); if (!/^Q\d*[:：]/.test(x)) continue;
      const m2 = x.match(/^Q\d*[:：]([\s\S]*?)A\d*[:：]([\s\S]*)$/);
      if (m2) qas.push({ n: ++n, q: m2[1].trim(), a: m2[2].trim().slice(0, 2400) });
    }
  } else {
    const re = /(\d{1,2})(?:、|\.(?!\d))/g;
    let m;
    while ((m = re.exec(body))) {
      const i = m.index, prev = body.slice(Math.max(0, i - 1), i);
      if (i > 0 && !/[。！？：；）】\s]/.test(prev)) continue;
      if (Number(m[1]) > 40) continue;
      marks.push({ i, n: m[1], s: i + m[0].length });
    }
    for (let k = 0; k < marks.length; k++) {
      const seg = body.slice(marks[k].s, k + 1 < marks.length ? marks[k + 1].i : body.length).trim();
      if (!seg) continue;
      const m3 = seg.match(/^([\s\S]*?)(?:答|回复|答复)[:：]([\s\S]*)$/);
      if (m3) { if (m3[2].trim()) qas.push({ n: marks[k].n, q: m3[1].trim(), a: m3[2].trim().slice(0, 2400) }); continue; }
      const qi = seg.search(/[？?]/);
      if (qi > 2 && qi < 180) {
        const q = seg.slice(0, qi + 1).trim(), a = seg.slice(qi + 1).trim();
        if (a) qas.push({ n: marks[k].n, q, a: a.slice(0, 2400) });
      }
    }
  }
  const src = meta && meta.length > 20 ? meta : flat;
  const grab = (label) => {
    const x = src.match(new RegExp("(?:" + label + ")[:：]\\s*([\\s\\S]{2,60}?)(?=地点|会议地点|召开方式|会议方式|投资者|参加人员|接待人员|上市公司接待人员|会议内容|时间|编号|$)", ""));
    return x ? x[1].trim() : "";
  };
  const bits = [];
  const tv = grab("时间"); if (tv) bits.push("时间 " + tv);
  const lv = grab("地点|会议地点"); if (lv) bits.push("地点 " + lv);
  const wv = grab("召开方式|会议方式"); if (wv) bits.push("方式 " + wv);
  const iv = grab("投资者|参与单位名称及人员姓名"); if (iv) bits.push("参与 " + iv);
  const rv = grab("参加人员|接待人员|上市公司接待人员"); if (rv) bits.push("接待 " + rv);
  let html = bits.length ? "<p><em>" + esc(bits.join(" ｜ ").slice(0, 260)) + "</em></p>" : "";
  if (qas.length) {
    for (const q of qas) {
      if (q.q) html += "<p><strong>" + esc(q.n + "、 " + q.q) + "</strong></p>";
      if (q.a) html += "<p>" + esc(q.a) + "</p>";
      if (html.length > 24000) break;
    }
  } else {
    const form = irForm(flat);
    if (form) html += form;
    else for (let i = 0; i < flat.length && i < 9000; i += 320) html += "<p>" + esc(flat.slice(i, i + 320)) + "</p>";
  }
  return { html, chars: flat.length, qa: qas.length };
}

// ---- 港股：披露易。先拿 stockId，再按日期取公告；月报表/翌日披露这类固定格式全部挡掉 ----
const HK_NOISE = /月報表|月报表|翌日披露|證券變動|证券变动|股份發行人的證券|股份发行人的证券|董事名單及其角色|董事名单及其角色|代表委任|委任代表|回條|回条|致非登記|致非登记|致登記股東|致登记股东|會議資料|会议资料/;
// A股只挡两类：一是制度/会议这类与经营无关的文本，二是律师意见、核查意见这类附件。报表、报告书、事件类一律放行。
const A_NOISE = /工作细则|管理制度|议事规则|章程|会议资料|会议材料|独立董事候选人|独立董事提名人|董事会秘书|证券事务代表|法律意见书|核查意见|保荐|验资|审计机构|会计师事务所|投资者关系活动|调研|翌日披露|月报表|关于召开.*(会|会议)的通知|会议通知/;
async function hkStockId(code) {
  const cache = cget("hkex-ids", 24 * 30) || { map: {} };
  const map = cache.map || {};
  const key = String(Number(code));
  if (map[key]) return map[key];
  try {
    const r = await raw("https://www1.hkexnews.hk/search/prefix.do?callback=cb&lang=ZH&type=A&name=" + encodeURIComponent(key) + "&market=SEHK", { headers: { referer: "https://www1.hkexnews.hk/search/titlesearch.xhtml" } });
    // 补全接口会一次给多个候选（同号段还有窝轮、衍生品），必须按五位代码精确对上，不能取第一个
    const body = (r.text.match(/^[^(]*\(([\s\S]*)\)/) || [])[1] || r.text;
    let info = [];
    try { info = (JSON.parse(body).stockInfo) || []; } catch (e) { }
    const want = String(code).padStart(5, "0");
    const hit = info.find(x => String(x.code) === want) || info[0];
    if (hit && hit.stockId) { map[key] = Number(hit.stockId); cset("hkex-ids", { map }); return map[key]; }
  } catch (e) { }
  return null;
}
async function watchHKItems() {
  const pool = (await watchPool()).hk;
  if (!pool.length) return [];
  const d0 = cstYmd(Date.now() - (WATCH_DAYS - 1) * 86400e3), d1 = cstYmd(Date.now());
  const items = [];
  const queue = [...pool];
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (queue.length) {
      const w = queue.shift();
      if (!w) break;
      const sid = await hkStockId(w.code);
      if (!sid) { console.log("hk id miss", w.code); continue; }
      try {
        const u = "https://www1.hkexnews.hk/search/titleSearchServlet.do?sortDir=0&sortByOptions=DateTime&category=0&market=SEHK&stockId=" + sid +
          "&documentType=-1&fromDate=" + d0 + "&toDate=" + d1 + "&title=&searchType=0&t1code=-2&t2Gcode=-2&t2code=-2&rowRange=100&lang=ZH";
        const r = await raw(u, { headers: { referer: "https://www1.hkexnews.hk/search/titlesearch.xhtml" } });
        const j = JSON.parse(r.text);
        for (const x of (JSON.parse(j.result || "[]"))) {
          const title = String(x.TITLE || "").replace(/\s+/g, " ").trim();
          if (!title || HK_NOISE.test(title)) continue;
          const dm = String(x.DATE_TIME || "").match(/^(\d{2})\/(\d{2})\/(\d{4})\s+(\d{2}):(\d{2})/);
          const pub = dm ? Date.parse(dm[3] + "-" + dm[2] + "-" + dm[1] + "T" + dm[4] + ":" + dm[5] + ":00+08:00") : Date.now();
          const link = x.FILE_LINK ? (String(x.FILE_LINK).startsWith("http") ? x.FILE_LINK : "https://www1.hkexnews.hk" + x.FILE_LINK) : "https://www.hkexnews.hk/";
          const html = "<p><strong>" + esc(w.name) + " " + esc(w.code) + "</strong>　" + esc(title) + "</p>" +
            "<p>披露时间：" + esc(dm ? dm[3] + "-" + dm[2] + "-" + dm[1] + " " + dm[4] + ":" + dm[5] : "") +
            "　<a href=\"" + esc(link) + "\">港交所公告原文（PDF）</a></p>" +
            "<p><em>港交所公告以 PDF 原文为准，本条只给标题和链接。</em></p>";
          items.push({ id: "hkex:" + (x.NEWS_ID || link), code: w.code, url: link, title: w.name + "（" + w.code + "）" + title, pub, summary: title, html });
        }
      } catch (e) { console.log("hkex", w.code, e.message.slice(0, 50)); }
      await new Promise(r => setTimeout(r, 150));
    }
  }));
  return items;
}

// ---- 中概美股：SEC EDGAR，只留定期报告和不定期重大事项 ----
const SEC_KEEP = /^(6-K|20-F|10-K|10-Q|8-K|DEF 14A)\b/i;
async function secCiks() {
  const hit = cget("sec-ciks", 24 * 7);
  if (hit && hit.map) return hit.map;
  const r = await fetch("https://www.sec.gov/files/company_tickers.json", { headers: { "user-agent": "fulilab research contact@fulilab.com", accept: "application/json" } });
  const j = await r.json();
  const map = {};
  for (const k of Object.keys(j)) map[j[k].ticker] = j[k].cik_str;
  cset("sec-ciks", { map });
  return map;
}
async function watchUSItems() {
  const pool = (await watchPool()).us;
  if (!pool.length) return [];
  let ciks = {};
  try { ciks = await secCiks(); } catch (e) { console.log("sec cik", e.message.slice(0, 50)); return []; }
  const items = [];
  for (const w of pool) {
    const cik = ciks[w.ticker];
    if (!cik) { console.log("cik miss", w.ticker); continue; }
    try {
      const u = "https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=" + String(cik).padStart(10, "0") + "&type=&dateb=&owner=include&count=40&output=atom";
      const r = await fetch(u, { headers: { "user-agent": "fulilab research contact@fulilab.com" }, signal: AbortSignal.timeout(45000) });
      const xml = await r.text();
      for (const m of xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)) {
        const e = m[1];
        const title = (e.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || "";
        const form = title.split(/\s+-\s+/)[0].trim();
        if (!SEC_KEEP.test(form)) continue;
        const link = (e.match(/<link[^>]*href="([^"]+)"/) || [])[1] || "";
        const upd = (e.match(/<updated>([\s\S]*?)<\/updated>/) || [])[1] || "";
        const pub = Date.parse(upd) || Date.now();
        if (Date.now() - pub > WATCH_DAYS * 86400e3) continue;
        const html = "<p><strong>" + esc(w.name) + " " + esc(w.ticker) + "</strong>　" + esc(form) + "</p>" +
          "<p>提交时间：" + esc(upd.replace("T", " ").slice(0, 16)) + "　<a href=\"" + esc(link) + "\">SEC 原文</a></p>" +
          "<p><em>美股以 SEC 原件为准，本条只给表格类型和链接。</em></p>";
        items.push({ id: "sec:" + link, code: w.code, url: link, title: w.name + "（" + w.ticker + "）" + form, pub, summary: form, html });
      }
    } catch (e) { console.log("sec", w.ticker, e.message.slice(0, 50)); }
    await new Promise(r => setTimeout(r, 200));
  }
  return items;
}

async function watchIndex() {
  const res = await Promise.allSettled([emAItems(), watchHKItems(), watchUSItems()]);
  const items = [];
  for (const r of res) if (r.status === "fulfilled") items.push(...r.value);
  // 同一家公司同一天把同一条公告发两遍（繁简/中英各一份）是常态，按"公司+标题"去重，留最新那条
  const seen = new Map();
  for (const it of items) {
    const k = String(it.title || "").replace(/[（(][^）)]*[）)]/g, "").replace(/[\s·]+/g, "").slice(0, 40);
    const prev = seen.get(k);
    if (!prev || (it.pub || 0) > (prev.pub || 0)) seen.set(k, it);
  }
  const uniq = [...seen.values()];
  uniq.sort((x, y) => (y.pub || 0) - (x.pub || 0));
  return uniq;
}
function renderWatchFeed(kind, items, baseUrl) {
  const s = SOURCES[kind] || {};
  const descLim = kind === "mywatch" ? 300 : 400;
  const body = (items || []).map(it => "    <item>\n" +
    "      <title>" + esc(it.title) + "</title>\n" +
    "      <link>" + esc(it.url) + "</link>\n" +
    "      <guid isPermaLink=\"false\">" + esc(kind === "mywatch" ? ("mywatch:w1:" + it.id) : String(it.id)) + "</guid>\n" +
    "      <pubDate>" + rfc822(it.pub) + "</pubDate>\n" +
    "      <description>" + esc(String(it.summary || "").slice(0, descLim)) + "</description>\n" +
    "      <content:encoded><![CDATA[" + String(it.html || "").replace(/]]>/g, "]]&gt;") + "]]></content:encoded>\n" +
    "    </item>").join("\n");
  const self = (baseUrl || "https://rss-gateway.pages.dev") + "/feed/" + kind + ".xml";
  const generator = (items && items.length) ? "" : "\n<generator>fulilab rss-gateway watch</generator>";
  return '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:atom="http://www.w3.org/2005/Atom">\n' +
    "<channel>\n<title>" + esc(s.title) + "</title>\n<link>" + esc(s.site) + "</link>\n" +
    "<description>" + esc(s.title) + "</description>\n<language>zh-cn</language>\n" +
    "<lastBuildDate>" + new Date().toUTCString() + "</lastBuildDate>\n" +
    '<atom:link href="' + esc(self) + '" rel="self" type="application/rss+xml"/>\n' +
    body + generator + "\n</channel>\n</rss>\n";
}
SOURCES["mywatch"] = {
  title: "自选池 · 公司公告", site: "https://rss-gateway.pages.dev", limit: 120,
  index: async () => []
};

// ---- 自选池研报：只抓 A 股，东财个股研报接口；每只最近 30 天最多 8 条 ----
function reportPubTs(x) {
  const info = String((x && x.infoCode) || "");
  const t = emInfoTime(info);
  if (t) return t;
  // 有的 infoCode 末两位像秒但超过 59，用前四位 HHMM 兜底
  const m = /^[A-Za-z]{2}(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?/.exec(info);
  if (m) {
    const hh = +m[4], mi = +m[5], ss = m[6] && +m[6] < 60 ? +m[6] : 0;
    if (hh < 24 && mi < 60) {
      const ts = Date.parse(`${m[1]}-${m[2]}-${m[3]}T${String(hh).padStart(2, "0")}:${String(mi).padStart(2, "0")}:${String(ss).padStart(2, "0")}+08:00`);
      if (!isNaN(ts)) return ts;
    }
  }
  const d = String((x && x.publishDate) || "").slice(0, 10);
  return Date.parse(d + "T00:00:00+08:00") || 0;
}
async function emStockReports(w, begin, end) {
  const u = "https://reportapi.eastmoney.com/report/list?industryCode=*&pageSize=100&industry=*&rating=&ratingChange=" +
    "&beginTime=" + begin + "&endTime=" + end + "&pageNo=1&qType=0&code=" + encodeURIComponent(w.code) + "&p=1&pageNum=1";
  const r = await fetch(u, {
    headers: { "user-agent": UA, referer: "https://data.eastmoney.com/report/", accept: "application/json" },
    signal: AbortSignal.timeout(15000),
  });
  if (!r.ok) throw new Error("reportapi " + r.status);
  const j = await r.json().catch(() => ({}));
  const arr = Array.isArray(j && j.data) ? j.data : [];
  const uniq = new Map();
  for (const x of arr) if (x && x.infoCode) uniq.set(String(x.infoCode), x);
  const list = [...uniq.values()].sort((a, b) => reportPubTs(b) - reportPubTs(a)).slice(0, REPORT_PER_STOCK);
  return list.map(x => {
    const infoCode = String(x.infoCode || "").trim();
    const title = String(x.title || "").trim();
    const org = String(x.orgSName || x.orgName || "机构").trim();
    const rating = String(x.emRatingName || x.sRatingName || x.ratingName || "").trim();
    const targetRaw = x.indvAimPriceT != null ? String(x.indvAimPriceT).trim() : (x.targetPrice != null ? String(x.targetPrice).trim() : "");
    const target = (targetRaw && targetRaw !== "0") ? targetRaw : "";
    const day = String(x.publishDate || "").slice(0, 10);
    const pub = reportPubTs(x) || Date.now();
    const pdf = (typeof x.pdfUrl === "string" && /^https?:/.test(x.pdfUrl)) ? x.pdfUrl : "https://pdf.dfcfw.com/pdf/H3_" + infoCode + "_1.pdf";
    const page = "https://data.eastmoney.com/report/info/" + infoCode + ".html";
    const headTitle = w.name + " " + w.code + " · " + org + (rating ? "（" + rating + "）" : "") + "：" + title;
    const summary = "评级 " + (rating || "未评级") + "｜目标价 " + (target || "—") + "｜" + day + "｜" + org + "｜" + title;
    const html = "<p><strong>" + esc(w.name) + " " + esc(w.code) + "</strong>　" + esc(org) + (rating ? "（" + esc(rating) + "）" : "") + "</p>" +
      "<p><strong>" + esc(title) + "</strong></p>" +
      "<p>评级：" + esc(rating || "未评级") + "　目标价：" + esc(target || "未给出") + "　发布日期：" + esc(day) + "</p>" +
      "<p><a href=\"" + esc(pdf) + "\">研报原文 PDF</a>　<a href=\"" + esc(page) + "\">东财页面</a></p>" +
      "<p><em>研报观点归原机构所有，本条目只做汇总。</em></p>";
    return { id: "mywatch-report:" + infoCode, code: w.code, url: pdf, title: headTitle, pub, summary, html };
  });
}
async function watchReportIndex() {
  const pool = await watchPool();
  if (!pool.a.length) return [];
  const now = Date.now();
  const begin = cstDay(now - REPORT_DAYS * 86400e3);
  const end = cstDay(now);
  const out = [];
  const queue = [...pool.a];
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (queue.length) {
      const w = queue.shift();
      if (!w) break;
      try {
        const rows = await emStockReports(w, begin, end);
        out.push(...rows);
      } catch (e) {
        console.log("report", w.code, String(e.message || e).slice(0, 60));
      }
      await new Promise(r => setTimeout(r, 120));
    }
  }));
  const seen = new Set();
  return out.filter(x => {
    const k = String(x.id);
    if (seen.has(k)) return false;
    seen.add(k);
    return x.pub >= now - (REPORT_DAYS + 1) * 86400e3;
  }).sort((a, b) => (b.pub || 0) - (a.pub || 0));
}
SOURCES["mywatch-report"] = {
  title: "自选池 · 券商研报", site: "https://data.eastmoney.com/report/", limit: 400,
  index: async () => []
};
/* 生成全部有效同步码的公告/研报 feed：全局只抓一次，再按各自名单过滤；空名单也写合法空 RSS。 */
export async function buildAllWatchFeeds(baseUrl) {
  const accounts = await watchAccounts();
  if (!accounts.length) { console.log("watch feeds: 没有有效同步码，本轮跳过"); return []; }
  const pool = await watchPool();
  let annAll = [];
  let repAll = [];
  try { annAll = await watchIndex(); } catch (e) { console.log("watch ann ERR", String(e.message || e).slice(0, 80)); }
  try { repAll = await watchReportIndex(); } catch (e) { console.log("watch report ERR", String(e.message || e).slice(0, 80)); }
  const annAItems = annAll.filter(x => String(x.id || "").startsWith("ema:")).length;
  const annGuard = pool.a.length > 0 && annAItems === 0;
  const repGuard = pool.a.length > 0 && repAll.length === 0;
  if (annGuard) console.log("mywatch 全局 A股 0 条（疑似限流），有 A 股的同步码本轮不覆盖");
  if (repGuard) console.log("mywatch-report 全局 30 天内 0 条（疑似抓取失败），有 A 股的同步码本轮不覆盖");
  const sortSlice = (items, limit) => [...items].sort((a, b) => (b.pub || 0) - (a.pub || 0)).slice(0, limit);
  const out = [];
  for (const acct of accounts) {
    if (!(annGuard && acct.pool.a.length)) {
      const list = sortSlice(annAll.filter(it => acct.allCodes.has(watchCodeKey(it.code))), SOURCES["mywatch"].limit || 120);
      out.push({ kind: "mywatch", slug: "mywatch-" + acct.hash, hash: acct.hash, count: list.length, codes: acct.allCodes.size, xml: renderWatchFeed("mywatch", list, baseUrl) });
    } else {
      console.log("mywatch-" + acct.hash + " 跳过（A股 0 条，疑似限流）");
    }
    if (!(repGuard && acct.pool.a.length)) {
      const list = sortSlice(repAll.filter(it => acct.aCodes.has(watchCodeKey(it.code))), SOURCES["mywatch-report"].limit || 400);
      out.push({ kind: "mywatch-report", slug: "mywatch-report-" + acct.hash, hash: acct.hash, count: list.length, codes: acct.aCodes.size, xml: renderWatchFeed("mywatch-report", list, baseUrl) });
    } else {
      console.log("mywatch-report-" + acct.hash + " 跳过（30 天内 0 条，疑似抓取失败）");
    }
  }
  return out;
}
