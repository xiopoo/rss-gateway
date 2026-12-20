const KEY = process.env.FT_KEY || process.env.DEBUGKEY || "";
const BASE = process.env.FT_PROXY || "https://rss-gateway.pages.dev/tf/ftfetch";
export const FOREIGN = [
  "nhk.or.jp", "rcinet.ca", "rfi.fr", "dw.com", "nikkei.com",
  "zaobao.com.sg", "nytimes.com", "kyodonews.net", "joongang.co.kr",
  "cna.com.tw", "hbrchina.org", "chosun.com", "feedburner.com",
  "economist.com", "bloomberg.com", "scmp.com", "ftchinese.com",
  "theguardian.com", "politico.com", "hnrss.org", "newyorker.com",
  "whitehouse.gov", "dowjones.io", "hbr.org", "ednchina.com",
  "wsj.com", "washingtonpost.com", "apnews.com", "wikipedia.org", "npr.org"
];
// 必须走代理的域名：这些站对数据中心 IP 直接 403，直连一律失败，与 FT_NO_PROXY 无关
// （2026-12-08 实测：洛杉矶 VPS 直连 cn.nikkei.com、theguardian.com 均为 403，经 Cloudflare 代理恢复正常）
const FORCE = ["cn.nikkei.com", "nikkei.com", "theguardian.com"];
export function viaProxy(u) {
  if (!u) return u;
  let host = "";
  try { host = new URL(u).hostname; } catch { return u; }
  if (FORCE.some(d => host === d || host.endsWith("." + d))) {
    return `${BASE}?k=${KEY}&raw=1&u=${encodeURIComponent(u)}`;
  }
  if (process.env.FT_NO_PROXY === "1") return u;
  const hit = FOREIGN.some(d => host === d || host.endsWith("." + d));
  if (!hit) return u;
  return `${BASE}?k=${KEY}&raw=1&u=${encodeURIComponent(u)}`;
}
