import { viaProxy } from "./proxy.mjs";
import { JSDOM, VirtualConsole } from "jsdom";
import { Readability } from "@mozilla/readability";

const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export async function fetchArticle(url, pick, minPick = 300) {
  let r;
  try {
    r = await fetch(viaProxy(url), {
      headers: { "user-agent": UA, accept: "text/html,*/*", "accept-language": "zh-CN,zh;q=0.9" },
      redirect: "follow",
      signal: AbortSignal.timeout(20000)
    });
  } catch (e) {
    return { ok: false, status: 0, url, reason: "network:" + e.message.slice(0, 40) };
  }
  const buf = Buffer.from(await r.arrayBuffer());
  if (!r.ok) return { ok: false, status: r.status, url };
  let html = decode(buf, r.headers.get("content-type") || "");
  html = stripScripts(html);
  const vc = new VirtualConsole();
  const dom = new JSDOM(html, { url, virtualConsole: vc });
  const doc = dom.window.document;
  absolutize(doc, url);
  // 正文常没有图（如经观把封面图放在正文容器外），先记下页面主图，后面补进正文
  let coverSrc = "";
  try {
    const c = doc.querySelector('.xd-xd-xd-newsimg img, .article-cover img, .cover img')
      || doc.querySelector('meta[property="og:image"]')
      || doc.querySelector('meta[name="twitter:image"]');
    if (c) coverSrc = c.tagName === "META" ? (c.getAttribute("content") || "") : (c.src || c.getAttribute("src") || "");
    if (coverSrc) coverSrc = new URL(coverSrc, url).href;
    if (coverSrc && /logo|icon|qrcode|erweima|\/ewm|share|avatar|default/i.test(coverSrc)) coverSrc = "";
  } catch {}
  // 文章真实发布时间（HBR 这类站只在 meta 里给，列表页没有）
  let artDate = "";
  try {
    const dm = doc.querySelector('meta[property="article:published_time"], meta[name="article:published_time"], meta[name="pubdate"], meta[itemprop="datePublished"], time[datetime]');
    if (dm) artDate = dm.getAttribute("content") || dm.getAttribute("datetime") || "";
  } catch {}
  // 中文站常用「日期：2026-11-30」这种行内标注（南方人物周刊等），没有 meta 时兜底
  if (!artDate) {
    const m2 = /(?:日期|发布时间|发布于|时间)[：:]\s*(20\d{2})[-/年](\d{1,2})[-/月](\d{1,2})/.exec(html);
    if (m2) artDate = `${m2[1]}-${m2[2].padStart(2, "0")}-${m2[3].padStart(2, "0")}T08:00:00+08:00`;
  }
  // 有些站（DW 这类）Readability 会挑到导航栏，允许按源指定正文容器
  let picked = null;
  if (pick) {
    for (const sel of String(pick).split(",")) {
      const node = doc.querySelector(sel.trim());
      if (node && (node.textContent || "").replace(/\s/g, "").length >= Math.min(minPick, 300)) { picked = node; break; }
    }
  }
  if (picked) {
    absolutize(picked.ownerDocument, url);
    const txt = (picked.textContent || "").replace(/[ \t]+\n/g, "\n").trim();
    const chars = txt.replace(/\s/g, "").length;
    if (chars >= minPick) {
      return {
        ok: true, status: r.status, url,
        title: (doc.querySelector("h1")?.textContent || "").trim(),
        html: withCover(sanitize(picked.innerHTML), coverSrc),
        text: txt, chars,
        date: artDate,
        imgs: (picked.innerHTML.match(/<img/g) || []).length
      };
    }
  }
  const art = new Readability(doc, { charThreshold: 200, keepClasses: false }).parse();
  const artChars = art ? art.textContent.replace(/\s/g, "").length : 0;
  if (artChars < 300) {
    const deep = deepContent(html, url);
    if (deep && deep.chars > Math.max(artChars * 2, 400)) return { ok: true, status: r.status, url, title: deep.title || art?.title || "", html: deep.html, text: deep.text, chars: deep.chars, imgs: (deep.html.match(/<img/g) || []).length };
  }
  if (!art || art.textContent.replace(/\s/g, "").length < 400) {
    const jn = await jinaFallback(url);
    if (jn && jn.chars > 400) return { ok: true, status: r.status, url, title: art?.title || "", html: jn.html, text: jn.text, chars: jn.chars, imgs: 0 };
  }
  if (!art) return { ok: false, status: r.status, url, reason: "readability-null" };
  // 列表页/栏目页冒充正文：链接文字占比过高就判废
  try {
    const box = new JSDOM(`<body>${art.content}</body>`).window.document;
    const all = (box.body.textContent || "").replace(/\s/g, "").length || 1;
    const linkTxt = [...box.querySelectorAll("a")].map(a => (a.textContent || "").replace(/\s/g, "").length).reduce((a, b) => a + b, 0);
    if (all > 200 && linkTxt / all > 0.4 && all < 4000) {
      return { ok: false, status: r.status, url, reason: "listing-page" };
    }
  } catch {}
  const text = art.textContent.replace(/[ \t]+\n/g, "\n").trim();
  // 专题/系列落地页：正文极短且无图，只剩一句导语 + 一堆链接，判废
  if (text.replace(/\s/g, "").length < 300 && !/<img/i.test(art.content)) {
    return { ok: false, status: r.status, url, reason: "hub-page" };
  }
  return {
    ok: true, status: r.status, url,
    title: art.title,
    html: withCover(sanitize(art.content), coverSrc),
    text,
    chars: text.replace(/\s/g, "").length,
    date: artDate,
    imgs: (art.content.match(/<img/g) || []).length
  };
}


function deepContent(html, base) {
  const m = /<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/i.exec(html);
  if (!m) return null;
  let j;
  try { j = JSON.parse(m[1]); } catch { return null; }
  const cands = [];
  const walk = (o, key) => {
    if (o && typeof o === "object") {
      for (const [k, v] of Object.entries(o)) walk(v, k);
    } else if (typeof o === "string" && o.length > 300 && /<p[\s>]|\n/.test(o) === false) {
      if (/content|body|html|text/i.test(key)) cands.push({ key, v: o });
    } else if (typeof o === "string" && o.length > 300 && /<p[\s>]/.test(o)) {
      cands.push({ key, v: o });
    }
  };
  walk(j, "");
  if (!cands.length) return null;
  cands.sort((a, b) => b.v.length - a.v.length);
  const best = cands[0].v;
  const doc = new JSDOM(`<div id="dc">${/^</.test(best.trim()) ? best : best.split(/\n+/).filter(Boolean).map(p => `<p>${p}</p>`).join("")}</div>`, { url: base }).window.document;
  absolutize(doc, base);
  const node = doc.querySelector("#dc");
  const text = (node.textContent || "").replace(/\s+/g, " ").trim();
  return { html: sanitize(node.innerHTML), text, chars: text.replace(/\s/g, "").length, title: "" };
}



// jina 返回的是 markdown，必须转成 HTML，否则阅读器里只剩 "![Image](url)" 和 "[标题](url)" 这样的裸文本
function mdInline(s) {
  return s
    .replace(/!\[([^\]]*)\]\(([^)\s]+)[^)]*\)/g, (m, alt, src) => `<img src="${src}" alt="${alt}">`)
    .replace(/\[([^\]]+)\]\(([^)\s]+)[^)]*\)/g, (m, t, u) => `<a href="${u}">${t}</a>`)
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
}
export function mdToHtml(md) {
  const out = [];
  let lis = [];
  const flush = () => { if (lis.length) { out.push("<ul>" + lis.map(x => `<li>${x}</li>`).join("") + "</ul>"); lis = []; } };
  for (const raw of md.split(/\n+/)) {
    const line = raw.trim();
    if (!line) continue;
    if (/^(Published Time|Warning|Markdown Content:|Title:|URL Source:|Final URL:)/i.test(line)) continue;
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) { flush(); out.push(`<h3>${mdInline(h[2])}</h3>`); continue; }
    const li = /^[*\-+]\s+(.*)$/.exec(line);
    if (li) { lis.push(mdInline(li[1])); continue; }
    flush();
    if (/^!\[/.test(line) && line.replace(/!\[[^\]]*\]\([^)]*\)/g, "").trim() === "") { out.push(mdInline(line)); continue; }
    const esc = line.replace(/</g, "&lt;").replace(/>/g, "&gt;");
    out.push(`<p>${mdInline(esc)}</p>`);
  }
  flush();
  return out.join("");
}

async function jinaFallback(url) {
  if (process.env.FT_JINA !== "1") return null;
  try {
    const r = await fetch("https://r.jina.ai/" + url, {
      headers: { accept: "text/plain", "x-respond-with": "markdown" },
      signal: AbortSignal.timeout(35000)
    });
    if (!r.ok) return null;
    const md = await r.text();
    const html = mdToHtml(md);
    const text = html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    if (!text || text.length < 80) return null;
    return { ok: true, html, text, chars: text.replace(/\s/g, "").length };
  } catch { return null; }
}

function decode(buf, ct) {
  const m = /charset=([\w-]+)/i.exec(ct);
  let enc = m ? m[1].toLowerCase() : "";
  if (!enc) {
    const head = buf.slice(0, 3000).toString("latin1");
    const m2 = /charset=["']?([\w-]+)/i.exec(head);
    enc = m2 ? m2[1].toLowerCase() : "utf-8";
  }
  if (enc === "gb2312" || enc === "gbk" || enc === "gb18030") enc = "gb18030";
  try { return new TextDecoder(enc).decode(buf); } catch { return buf.toString("utf8"); }
}

function stripScripts(html) {
  return html.replace(/<script[\s\S]*?<\/script>/gi, "").replace(/<style[\s\S]*?<\/style>/gi, "");
}

function absolutize(doc, base) {
  for (const el of doc.querySelectorAll("a[href]")) {
    try { el.setAttribute("href", new URL(el.getAttribute("href"), base).href); } catch {}
  }
  for (const el of doc.querySelectorAll("img")) {
    let src = el.getAttribute("src") || el.getAttribute("data-src") || el.getAttribute("data-original") || "";
    if (!src) { const ss = el.getAttribute("srcset") || ""; src = ss.split(",")[0].trim().split(" ")[0] || ""; }
    if (src) { try { el.setAttribute("src", new URL(src, base).href); } catch {} }
  }
}

// 正文一张图都没有时，用页面主图垫在最前面，避免阅读器里只有干巴巴的文字
export function withCover(html, coverSrc) {
  if (!coverSrc) return html;
  if (/<img/i.test(html)) return html;
  return `<p><img src="${coverSrc}" alt=""></p>` + html;
}

// 阅读器里出现「字母/标签」、巨大 logo、文末推广，都是这里没洗干净
const KILL_TAGS = "script,style,iframe,form,ins,button,noscript,svg,canvas,video,audio,picture,source,object,embed,nav,aside,footer,header,figure figcaption";
const KILL_CLASS = /(^|[-_ ])(ad|ads|advert|advertisement|banner|promo|promotion|share|sharebar|comment|comments|related|recommend|recommendation|subscribe|newsletter|qr|qrcode|appdownload|app-download|download|footer|sidebar|breadcrumb|tracking|toolbar|social|follow|popup|modal|login|paywall|hotlist)([-_ ]|$)/i;
const PROMO_TEXT = /^(广告|推广|赞助|相关阅读|相关文章|相关报道|推荐阅读|延伸阅读|热门推荐|热门文章|往期回顾|往期精彩|更多精彩|更多内容|更多文章|扫描二维码|扫码关注|关注我们|关注公众号|点击下载|下载客户端|下载APP|打开APP|打开客户端|视频推荐|猜你喜欢|责任编辑|编辑[:：]|原标题|来源[:：]|举报|分享到|版权声明|免责声明)/;

export function sanitize(html) {
  let out = String(html || "")
    .replace(/<(script|style|iframe|form|ins|button|noscript|svg|canvas|video|audio|picture|source|object|embed)[\s\S]*?<\/\1>/gi, "")
    .replace(/ on\w+="[^"]*"/gi, "");
  let root;
  try {
    const dom = new JSDOM(`<div id="ftroot">${out}</div>`);
    root = dom.window.document.getElementById("ftroot");
  } catch { return out; }
  const doc = root.ownerDocument;

  root.querySelectorAll(KILL_TAGS).forEach(n => n.remove());
  // 带埋点属性的整块基本都是导航/推荐位
  // 只删小体量的埋点块——DW 这类站会把正文段落也挂 data-tracking-name，一刀切会把整篇删空
  for (const sel of ["[data-tracking-name]", "[data-tracking]", "[role=navigation]", "[aria-hidden=true]"]) {
    root.querySelectorAll(sel).forEach(n => { if ((n.textContent || "").length < 120) n.remove(); });
  }
  root.querySelectorAll("script,style,svg,iframe").forEach(n => n.remove());

  // 按 class/id 关键词整块删（只删体量不大的块，避免误伤正文）
  for (const n of [...root.querySelectorAll("*")]) {
    const cls = (n.getAttribute("class") || "") + " " + (n.getAttribute("id") || "");
    if (cls.trim() && KILL_CLASS.test(cls) && (n.textContent || "").length < 800) n.remove();
  }

  // 纯推广文字的块：删掉它的容器，而不是只删字
  for (const n of [...root.querySelectorAll("p,div,section,li,h3,h4,span,a")]) {
    if (n.childElementCount > 2) continue;
    const t = (n.textContent || "").replace(/\s+/g, " ").trim();
    if (!t) continue;
    if (/^(跳转至|返回顶部|更多相关内容|相关话题|更多精彩|播放视频|收听音频)/.test(t) && t.length < 80) { n.remove(); continue; }
    if (PROMO_TEXT.test(t) && t.length < 60) {
      const box = n.closest("div,section,li") || n;
      if ((box.textContent || "").length < 400) box.remove();
      else n.remove();
    }
  }

  // 推荐位/话题榜：多个链接 + “焦点话题/相关阅读”这类小标题，整块删
  const RECO_HEAD = /(焦点话题|相关阅读|相关内容|更多相关内容|更多内容|猜你喜欢|热门推荐|热门文章|延伸阅读|相关链接|您可能感兴趣|最新视频|图集|音频|往期|更多)/;
  for (const n of [...root.querySelectorAll("section,div")]) {
    const as = n.querySelectorAll("a").length;
    if (as < 3) continue;
    const h = n.querySelector("h2,h3,h4");
    if (!h || !RECO_HEAD.test((h.textContent || "").trim())) continue;
    if ((n.textContent || "").length < 2000) n.remove();
  }

  // 正文里残留的字面标签/转义（"&lt;p&gt;"、瞎码字母）直接丢
  const tw = doc.createTreeWalker(root, 4 /* SHOW_TEXT */);
  const bad = [];
  while (tw.nextNode()) {
    const v = tw.currentNode.nodeValue || "";
    if (/&lt;|&gt;|&#x?[0-9a-f]{2,4};|<\/?[a-z]+[^>]*>/i.test(v)) {
      const fixed = v.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
      if (/<[a-z\/][^>]*>/i.test(fixed)) bad.push(tw.currentNode); else tw.currentNode.nodeValue = fixed;
    }
  }
  bad.forEach(n => n.parentNode && n.parentNode.removeChild(n));

  // 图片：去 logo/图标/二维码/像素，限宽，去掉写死的宽高
  for (const img of [...root.querySelectorAll("img")]) {
    const src = img.getAttribute("src") || "";
    if (!src) { img.remove(); continue; }
    if (/logo|icon|avatar|qrcode|erweima|\/ewm|pixel|1x1|spacer|blank\.|share|weixin|weibo|button|badge/i.test(src)) { img.remove(); continue; }
    const w = parseInt(img.getAttribute("width") || "0", 10);
    const h = parseInt(img.getAttribute("height") || "0", 10);
    if ((w && w < 120) || (h && h < 80)) { img.remove(); continue; }
    img.removeAttribute("width"); img.removeAttribute("height");
    img.setAttribute("style", "max-width:100%;height:auto;display:block;margin:12px auto;");
    img.setAttribute("loading", "lazy");
    img.setAttribute("referrerpolicy", "no-referrer");
  }

  // 收拾空壳
  for (const n of [...root.querySelectorAll("p,div,section,li,h2,h3,h4")]) {
    const t = (n.textContent || "").replace(/[\s\u00a0]+/g, "");
    if (!t && !n.querySelector("img")) n.remove();
  }
  out = root.innerHTML
    .replace(/&nbsp;/g, " ")
    .replace(/<p>\s*<\/p>/gi, "")
    .replace(/\n{3,}/g, "\n\n");
  return out;
}

// ---- 统一清洗：去广告块、去文末推广、修图（https/不超宽/去 logo）----
const IMG_BAD = /logo|icon|avatar|qrcode|qr-code|erweima|\/ewm|blank|placeholder|spacer|pixel|1x1|loading|share-|weixin|weibo|dashang/i;
const BLOCK_BAD = /(^|[-_])(ad|ads|adv|advert|gg|share|comment|comments|related|recommend|tuijian|footer|copyright|qrcode|qr|promo|subscribe|newsletter|download|app|hot|rank|ranking|prev|next|nav|breadcrumb|sidebar|tags?|keywords|toolbar|social)([-_]|$)/i;
const TAIL_BAD = /^(免责声明|版权声明|©|\(c\)|本文首发|本文来自|本文为|转载|责编|编辑[:：]|校对|来源[:：]|声明[:：])|扫码|二维码|关注我们|关注「|欢迎搜寻|更多深入浅出|Instagram|YouTube|Youtube|Facebook|Twitter|微博|微信公众号|订阅我们|下载.{0,6}APP|点击.{0,8}阅读原文|原文链接|未经授权|著作权|侵权|商务合作|投稿|往期回顾|热门推荐|相关阅读|责任编辑|联系邮箱[:：]|微信号[:：]|^订阅$|^收藏$|新闻中心记者/;
const httpsOk = new Map();

export async function polishHtml(html) {
  if (!html) return "";
  let dom;
  try { dom = new JSDOM(`<body>${html}</body>`); } catch { return html; }
  const doc = dom.window.document;
  // 去掉 HTML 注释（原站的“封面图轮播”之类标记）
  const walker = doc.createTreeWalker(doc.body, 128 /* NodeFilter.SHOW_COMMENT */);
  const cmts = [];
  while (walker.nextNode()) cmts.push(walker.currentNode);
  cmts.forEach(c => c.remove());
  for (const t of doc.querySelectorAll("script,style,iframe,ins,button,form,noscript,video,audio,source,object,embed,svg")) t.remove();
  for (const el of [...doc.querySelectorAll("div,section,aside,ul,ol,p,span,figure")]) {
    const cls = `${el.getAttribute("class") || ""} ${el.getAttribute("id") || ""}`;
    if (cls.trim() && BLOCK_BAD.test(cls)) el.remove();
  }
  for (const img of [...doc.querySelectorAll("img")]) {
    let src = img.getAttribute("src") || "";
    const alt = img.getAttribute("data-src") || img.getAttribute("data-original") || "";
    if ((!src || /^data:|about:blank/.test(src)) && alt) src = alt;
    if (!src) { const ss = img.getAttribute("srcset") || ""; src = ss.split(",")[0].trim().split(/\s+/)[0] || ""; }
    if (!src || /^data:|about:blank/.test(src) || IMG_BAD.test(src)) { img.remove(); continue; }
    const w = parseInt(img.getAttribute("width") || "0", 10);
    const h = parseInt(img.getAttribute("height") || "0", 10);
    if ((w && w < 120) || (h && h < 90)) { img.remove(); continue; }
    if (src.startsWith("//")) src = "https:" + src;
    if (src.startsWith("http://")) {
      const host = src.split("/")[2] || "";
      if (!httpsOk.has(host)) {
        const hurl = src.replace(/^http:/, "https:");
        let good = false;
        try {
          let r = await fetch(hurl, { method: "HEAD", headers: { "user-agent": UA }, signal: AbortSignal.timeout(6000) });
          if (!r.ok) r = await fetch(hurl, { headers: { "user-agent": UA, range: "bytes=0-1024" }, signal: AbortSignal.timeout(6000) });
          good = r.ok;
        } catch {}
        httpsOk.set(host, good);
      }
      if (httpsOk.get(host)) src = src.replace(/^http:/, "https:");
    }
    img.removeAttribute("style"); img.removeAttribute("width"); img.removeAttribute("height");
    img.setAttribute("src", src);
    img.setAttribute("alt", "");
    img.setAttribute("loading", "lazy");
    img.setAttribute("referrerpolicy", "no-referrer");
    img.setAttribute("style", "max-width:100%;height:auto;display:block;margin:12px auto;");
  }
  // 去掉文末推广/版权段：从最后一个段落往回砍，命中即删，最多砍 12 段
  const blocks = [...doc.querySelectorAll("p,h1,h2,h3,h4,h5,h6,blockquote,li,figure")];
  let killed = 0;
  for (let i = blocks.length - 1; i >= 0 && killed < 12; i--) {
    const el = blocks[i];
    if (!el.parentNode) continue;
    const txt = (el.textContent || "").replace(/\s+/g, "").trim();
    const hasImg = !!el.querySelector("img");
    if (!txt && !hasImg) { el.remove(); continue; }
    if (txt && TAIL_BAD.test(txt) && txt.length < 400) { el.remove(); killed++; continue; }
    break;
  }
  for (const p of [...doc.querySelectorAll("p,div")]) {
    if (!(p.textContent || "").trim() && !p.querySelector("img")) p.remove();
  }
  for (const el of [...doc.querySelectorAll("*")]) {
    for (const a of [...el.attributes]) {
      if (!(el.tagName === "IMG" && ["src", "alt", "style", "loading", "referrerpolicy"].includes(a.name)) && !(el.tagName === "A" && a.name === "href")) el.removeAttribute(a.name);
    }
  }
  return doc.body.innerHTML.trim();
}
