// 推送前把英文标题译成中文（只在云主机侧做，KV 仍只写 1 次）
import { readFileSync, writeFileSync, existsSync, renameSync, mkdirSync } from "node:fs";
import { createHash } from "node:crypto";

const CACHE = new URL("./cache/title_zh.json", import.meta.url).pathname;
const KEY = process.env.DEBUGKEY || process.env.FT_KEY || "";
if (!KEY) throw new Error("FT_KEY missing");
const BASE = "https://rss-gateway.pages.dev/tf";
const CJK = /[\u3400-\u9FFF]/;

let cache = {};
try { if (existsSync(CACHE)) cache = JSON.parse(readFileSync(CACHE, "utf8")) || {}; } catch (e) { cache = {}; }
let dirty = false;

function decodeTitle(raw) {
  const m = raw.match(/^<!\[CDATA\[([\s\S]*?)\]\]>$/);
  if (m) return { text: m[1], cdata: true };
  const esc = raw.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'").replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&amp;/g, "&");
  return { text: esc, cdata: false };
}
function encodeTitle(text, cdata) {
  if (cdata) return "<![CDATA[" + text.replace(/]]>/g, "]]&gt;") + "]]>";
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// 标题翻译兜底顺序：网关混元（免费）→ 谷歌 gtx/Workers AI（免费）→ tokenhub（最后，额度有限）
async function one(text) {
  const q = encodeURIComponent(text);
  for (const path of ["hy", "gt", "ai", "llm"]) {
    try {
      const r = await fetch(`${BASE}/${path}?k=${KEY}&q=${q}`, { signal: AbortSignal.timeout(20000) });
      if (!r.ok) continue;
      const j = await r.json().catch(() => null);
      const out = j && j.ok && String(j.out || "").trim();
      if (out && CJK.test(out)) return out.replace(/\s+/g, " ").slice(0, 300);
    } catch (e) {}
  }
  return "";
}

async function pool(tasks, conc = 4) {
  const out = [];
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(conc, tasks.length) }, async () => {
    while (i < tasks.length) {
      const k = i++;
      out[k] = await tasks[k]();
    }
  }));
  return out;
}

export async function translateTitles(xml) {
  const titles = [...xml.matchAll(/<item>[\s\S]*?<title>([\s\S]*?)<\/title>/g)];
  const pending = [];
  for (const m of titles) {
    const { text } = decodeTitle(m[1]);
    const t = String(text).trim();
    if (!t || t.length < 3 || CJK.test(t)) continue;
    if (cache[t]) continue;
    pending.push(t);
  }
  if (pending.length) {
    // 1) 新标题优先直连 B 站免费接口（单条并发，限流 8）
    await Promise.all(pending.map(async (t) => {
      let zh = "";
      try {
        const raw = await biLimited(() => biBiliCall(BI_TITLE_SYS, "把下面的英文新闻标题翻译成简体中文，只输出译文：\n" + t, 300));
        zh = String(raw || "").trim().replace(/^["'“”]|["'“”]$/g, "");
      } catch (e) {}
      if (zh && CJK.test(zh)) { cache[t] = zh.replace(/\s+/g, " ").slice(0, 300); dirty = true; }
    }));
    // 2) B 站没翻到的走网关的免费兜底（混元→谷歌→Workers AI→tokenhub 最后）
    const rest = pending.filter(t => !cache[t]);
    if (rest.length) await pool(rest.map(t => async () => {
      const zh = await one(t);
      if (zh) { cache[t] = zh; dirty = true; }
    }), 4);
  }
  let out = xml.replace(/(<item>[\s\S]*?<title>)([\s\S]*?)(<\/title>)/g, (all, a, raw, b) => {
    const { text, cdata } = decodeTitle(raw);
    const t = String(text).trim();
    const zh = cache[t] || (CJK.test(t) ? "" : "");
    if (!zh) return all;
    return a + encodeTitle(zh, /<!\[CDATA\[/.test(raw)) + b;
  });
  if (dirty) {
    try {
      mkdirSync("cache", { recursive: true });
      const tmp = CACHE + ".tmp";
      writeFileSync(tmp, JSON.stringify(cache));
      renameSync(tmp, CACHE);
    } catch (e) {}
  }
  return out;
}
// ===== 双语正文（2026-12-20）：照搬 Sip 阅读器的段落对照设计 =====
// 选段 p/li/blockquote/h1-h4；跳过含嵌套 p/blockquote 的容器；只收 12~1800 字符、
// 中文占比 <=35%、含 [a-zA-Z]{3,} 的段落；每篇最多 60 段；译文用 .sip-bilingual-zh
// 插在原段落紧后面（样式同 Sip 注入的 CSS，内联以便阅读器直接生效）。
// 译文由网关 /tf/tr 提供（腾讯 tokenhub，hy3/deepseek 兜底），网关侧按段落做 30 天缓存。
export const BI_SLUGS = new Set([
  "apnews-latest", "bloomberg-latest", "nesslabs", "npr-news", "politico-latest",
  "reuters-breakingviews", "reuters-investigations", "reuters-latest", "reuters-markets",
  "scmp-latest", "the-atlantic-latest",
  "economist-asia", "economist-europe", "economist-finance-and-economics",
  "economist-international", "economist-leaders",
  "guardian-world", "nytimes-latest", "newyorker-magazine", "newyorker-today",
  "wsj-latest", "wsj-markets", "whitehouse-releases",
  "axios", "nesslabs-newsletter"
]);
const BI_STYLE = "display:block;margin-top:0.35em;margin-bottom:0.85em;font-size:0.88em;line-height:1.72;opacity:0.76;font-weight:400;letter-spacing:0.01em;";
const BI_MAX_BLOCKS = 60;

function biDecode(s) {
  return String(s || "")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&nbsp;/g, " ").replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}
function biPlain(html) {
  return biDecode(String(html || "").replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
}
function biEsc(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
function biFindBlocks(html) {
  const cand = [];
  const res = [/<p(?:\s[^>]*)?>[\s\S]*?<\/p>/gi, /<h[1-4](?:\s[^>]*)?>[\s\S]*?<\/h[1-4]>/gi, /<li(?:\s[^>]*)?>[\s\S]*?<\/li>/gi, /<blockquote(?:\s[^>]*)?>[\s\S]*?<\/blockquote>/gi];
  for (const re of res) {
    let m;
    while ((m = re.exec(html)) !== null) {
      const s = m.index, e = s + m[0].length;
      const tm = m[0].match(/^<([a-z0-9]+)/i);
      const tag = tm ? tm[1].toLowerCase() : "";
      if (tag === "li" || tag === "blockquote") {
        const inner0 = m[0].slice(m[0].indexOf(">") + 1, m[0].lastIndexOf("</"));
        if (/<(p|blockquote)[\s>]/i.test(inner0)) continue;
      }
      cand.push({ s, e, html: m[0] });
    }
  }
  cand.sort((a, b) => a.s - b.s);
  const out = [];
  let last = -1;
  for (const c of cand) {
    if (c.s < last) continue;
    last = c.e;
    if (out.length >= BI_MAX_BLOCKS) break;
    if (/sip-bilingual-zh/.test(c.html)) continue;
    const inner = c.html.slice(c.html.indexOf(">") + 1, c.html.lastIndexOf("</"));
    const text = biPlain(inner);
    if (text.length < 12 || text.length > 1800) continue;
    const cjk = (text.match(/[\u4e00-\u9fff]/g) || []).length;
    if (cjk / text.length > 0.35) continue;
    if (!/[a-zA-Z]{3,}/.test(text)) continue;
    out.push({ start: c.s, end: c.e, idx: out.length, text });
  }
  return out;
}

// 正文翻译主引擎：哔哩哔哩 Index-Translate 免费接口（Actions 跑在国外能直连，Cloudflare 出口会被 412 拦）。
// 实测单段并发比整批快很多（单段 2–3s，4 段并发 ~3s，4 段整批 ~10s），所以按段并发翻，全局并发上限 8。
// 结果按原文 sha1 落 cache/bi_cache.json（GitHub Actions 用 actions/cache 跨轮次保留），只翻新段落。
// 个别段落失败再退回网关 /tr（网关那侧还有免费的腾讯混元网页翻译兜底）。
const BILI_URL = "https://index-translate.bilibili.com/v1/chat/completions";
const BILI_MODEL = "index-translate-35b-a3b";
const BI_PARA_SYS = "你是专业的财经新闻译者，把英文译成简洁、准确、符合中文阅读习惯的简体中文。只输出译文，不要解释，不要保留原文。";
const BI_TITLE_SYS = "你是专业的新闻标题翻译。把英文新闻标题翻译成简洁准确的简体中文，只输出译文，不要解释。";
const BI_CONC = 8;
const BI_CACHE_PATH = "cache/bi_cache.json";
let biCache = null;
let biActive = 0;
const biQueue = [];
async function biLimited(fn) {
  if (biActive >= BI_CONC) await new Promise((r) => biQueue.push(r));
  biActive++;
  try { return await fn(); } finally { biActive--; const n = biQueue.shift(); if (n) n(); }
}
function biDiskLoad() {
  if (biCache) return biCache;
  try { biCache = JSON.parse(readFileSync(BI_CACHE_PATH, "utf8")) || {}; } catch (e) { biCache = {}; }
  return biCache;
}
function biDiskSave() {
  try { mkdirSync("cache", { recursive: true }); const tmp = BI_CACHE_PATH + ".tmp"; writeFileSync(tmp, JSON.stringify(biCache)); renameSync(tmp, BI_CACHE_PATH); } catch (e) {}
}
const biHash = (t) => createHash("sha1").update(t).digest("hex");
async function biBiliCall(sys, input, maxTok) {
  const r = await fetch(BILI_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36",
      "origin": "https://www.bilibili.com",
      "referer": "https://www.bilibili.com/",
    },
    body: JSON.stringify({ model: BILI_MODEL, stream: false, temperature: 0.2, max_tokens: maxTok, messages: [{ role: "system", content: sys }, { role: "user", content: input }] }),
    signal: AbortSignal.timeout(30000),
  });
  if (!r.ok) throw new Error("bili http " + r.status);
  const j = await r.json();
  const c = j && j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
  if (!c) throw new Error("bili empty");
  return String(c).trim();
}
async function biBiliOne(text) {
  const raw = await biLimited(() => biBiliCall(BI_PARA_SYS, "把下面的英文翻译成简体中文，只输出译文：\n" + text, Math.min(2048, 300 + text.length)));
  return String(raw || "").trim();
}
async function biWorkerTr(texts, cacheOnly) {
  const r = await fetch(`${BASE}/tr?k=${KEY}${cacheOnly ? "&cache=1" : ""}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ texts }),
    signal: AbortSignal.timeout(120000),
  });
  if (!r.ok) throw new Error("tr http " + r.status);
  const j = await r.json();
  if (!j.ok || !Array.isArray(j.outs) || j.outs.length !== texts.length) throw new Error("tr bad " + JSON.stringify(j).slice(0, 120));
  return j.outs;
}
async function biReq(texts) {
  const cache = biDiskLoad();
  const outs = texts.map((t) => cache[biHash(t)] || "");
  let uniq = Array.from(new Set(texts.filter((t, i) => !outs[i])));
  if (!uniq.length) return outs;
  const got = new Map();
  // 0) 先问网关的段落缓存：以前翻过的（包括之前走腾讯翻的那批）秒回，不重复花钱花时间
  try {
    const o0 = await biWorkerTr(uniq, true);
    uniq.forEach((t, k) => { if (o0[k] && CJK.test(o0[k])) got.set(t, o0[k]); });
    if (got.size) uniq = uniq.filter((t) => !got.has(t));
  } catch (e) {}
  // 1) 新段落：直连哔哩哔哩 Index-Translate 免费接口（按段并发，限流 8）
  if (uniq.length) {
    await Promise.all(uniq.map(async (t) => {
      let zh = "";
      for (let attempt = 0; attempt < 2 && !zh; attempt++) {
        try {
          const r = await biBiliOne(t);
          if (r && CJK.test(r)) zh = r;
        } catch (e) {}
      }
      if (zh) got.set(t, zh);
    }));
  }
  // 2) B 站个别批次失败 → 网关 /tr 兜底（免费混元网页翻译）
  const fail = uniq.filter((t) => !got.has(t));
  if (fail.length) {
    try {
      const o2 = await biWorkerTr(fail);
      fail.forEach((t, k) => { if (o2[k] && CJK.test(o2[k])) got.set(t, o2[k]); });
    } catch (e) {}
  }
  if (got.size) {
    for (const [t, zh] of got) cache[biHash(t)] = zh;
    biDiskSave();
  }
  return texts.map((t) => cache[biHash(t)] || "");
}

export async function translateBodies(slug, xml) {
  if (!BI_SLUGS.has(slug)) return xml;
  if (/sip-bilingual-zh/.test(xml)) return xml;
  const items = [...xml.matchAll(/<item>[\s\S]*?<\/item>/g)].map((m) => m[0]);
  if (!items.length) return xml;
  const ask = async (texts) => {
    let outs;
    for (let attempt = 0; attempt < 2 && !outs; attempt++) {
      try { outs = await biReq(texts); }
      catch (e) { if (attempt) console.log(slug, "bi skip", e.message.slice(0, 60)); }
    }
    return outs || null;
  };
  const biOk = (t) => {
    if (t.length < 12 || t.length > 1800) return false;
    const cjkN = (t.match(/[\u4e00-\u9fff]/g) || []).length;
    return cjkN / t.length <= 0.35 && /[a-zA-Z]{3,}/.test(t);
  };
  const out = await pool(items.map((it) => async () => {
    const m = it.match(/<content:encoded><!\[CDATA\[([\s\S]*?)\]\]><\/content:encoded>/);
    if (!m || /sip-bilingual-zh/.test(m[1])) return it;
    const html = m[1];
    const blocks = biFindBlocks(html);
    let res = html, added = 0;
    if (blocks.length) {
      const outs = await ask(blocks.map((b) => b.text));
      if (!outs) return it;
      for (let i = blocks.length - 1; i >= 0; i--) {
        const zh = String(outs[i] || "").trim();
        if (!zh || !CJK.test(zh)) continue;
        const b = blocks[i];
        const div = `\n<div class="sip-bilingual-zh" data-sip-bi-for="${b.idx}" style="${BI_STYLE}">${biEsc(zh)}</div>`;
        res = res.slice(0, b.end) + div + res.slice(b.end);
        added++;
      }
    } else {
      // 纯文本摘要（没有 p/li 等块级标签，如 scmp、newyorker-magazine 的镜像）：按行拆段，包成 <p> 再挂译文
      if (/<(p|div|li|blockquote|h[1-4])[\s>]/i.test(html)) return it;
      const lines = html.split(/\r?\n+/).map((x) => biPlain(x)).filter(biOk);
      if (!lines.length) return it;
      const outs = await ask(lines);
      if (!outs) return it;
      const parts = [];
      for (let i = 0; i < lines.length; i++) {
        const zh = String(outs[i] || "").trim();
        if (!zh || !CJK.test(zh)) continue;
        parts.push(`<p>${biEsc(lines[i])}</p>\n<div class="sip-bilingual-zh" data-sip-bi-for="${i}" style="${BI_STYLE}">${biEsc(zh)}</div>`);
        added++;
      }
      if (added) res = parts.join("\n");
    }
    if (!added) return it;
    return it.replace(m[0], "<content:encoded><![CDATA[" + res.replace(/]]>/g, "]]&gt;") + "]]></content:encoded>");
  }), 4);
  let i = 0;
  return xml.replace(/<item>[\s\S]*?<\/item>/g, () => out[i++]);
}
