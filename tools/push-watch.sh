#!/bin/bash
# 自选池公告与研报：读取全部有效同步码及各自名单（管理员码即 owner 同步码 WATCH_TOKEN），生成各自的 mywatch 与 mywatch-report。
# 平时由 GitHub Actions mywatch.yml 跑；这个脚本只用于临时手工跑。
# 跑在云主机上（cron 每小时），不在本地电脑跑。
cd "$(cd "$(dirname "$0")/.." && pwd)" || exit 1
export FT_NO_PROXY=1

NODE="$(command -v node)"
[ -z "$NODE" ] && { echo "$(date '+%F %T') node 未找到"; exit 1; }

echo "===== $(date '+%F %T') 自选池开始"
"$NODE" push.mjs mywatch mywatch-report 2>&1 | grep -v '^Warning'
echo "===== $(date '+%F %T') 结束"
