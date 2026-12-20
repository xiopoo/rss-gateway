#!/bin/bash
# 研报源续期：KV 对象有 TTL，隔几小时不写就会 404。
# 本机 cache/ 里存着 PDF 解析结果，命中时一次 push 只要 6~20 秒。
cd "$HOME/Doubao/rss-gateway" || exit 1
export FT_NO_PROXY=1

NODE="$(command -v node)"
if [ -z "$NODE" ]; then
  for c in "$HOME"/Library/Application\ Support/Doubao/sandbox_runtime/bases/*/bin/node; do
    [ -x "$c" ] && NODE="$c" && break
  done
fi
[ -z "$NODE" ] && { echo "$(date '+%F %T') node 未找到"; exit 1; }

echo "===== $(date '+%F %T') 续期开始"
"$NODE" push.mjs em-yanbao em-yanbao-company 2>&1 | grep -v '^Warning'
echo "===== $(date '+%F %T') 结束"
