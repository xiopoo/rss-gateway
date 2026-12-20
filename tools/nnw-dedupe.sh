#!/bin/bash
# NetNewsWire 本地库去重（同一 feed + 同一 guid 的多余副本）
# 背景：网关在 KV/直通两条产线间切换时，同一条目会以两套 guid 各入库一次；
#       本脚本处理「guid 相同、但 NN 里仍存了两条」的残留副本。
#
# 关键规则：必须保留【最新到达】的那条。
#   NNW 判断「这篇文章是否已抓过」靠的是 articleID（由 feedID + guid 派生），
#   旧客户端和新客户端对同一 guid 算出的 articleID 可能不同。
#   如果保留旧记录、删掉新记录，NNW 每次同步都会认为「库里没有这篇」再插一条，
#   于是删了又回来，永远清不干净。保留新的才不会再补。
#
# 用法：bash tools/nnw-dedupe.sh
set -euo pipefail

ACC_ROOT="$HOME/Library/Containers/com.ranchero.NetNewsWire-Evergreen/Data/Library/Application Support/NetNewsWire/Accounts"
# 账户目录会变：启用 iCloud 时是 2_iCloud，退出同步后会变成 OnMyMac。
DB=""
for cand in "$ACC_ROOT/2_iCloud" "$ACC_ROOT/OnMyMac"; do
  [ -f "$cand/DB.sqlite3" ] && { DB="$cand/DB.sqlite3"; break; }
done
if [ -z "$DB" ]; then
  hit=$(find "$ACC_ROOT" -maxdepth 2 -name DB.sqlite3 -not -path "*old*" 2>/dev/null | head -1)
  [ -n "$hit" ] && DB="$hit"
fi
[ -n "$DB" ] && [ -f "$DB" ] || { echo "找不到 NNW 库，检查 $ACC_ROOT"; exit 1; }
echo "使用库：$DB"

echo "退出 NetNewsWire…"
osascript -e 'quit app "NetNewsWire"' >/dev/null 2>&1 || true
sleep 5

# 备份放容器外，容器内备份会随账户目录重建一起丢失
BAK="$HOME/Doubao/backup/nnw-DB-$(date +%Y%m%d-%H%M%S)-before-dedupe.sqlite3"
mkdir -p "$(dirname "$BAK")"
cp "$DB" "$BAK"
echo "备份：$BAK"

echo "清理同 guid 重复（保留最新到达的一条，已读状态合并到保留项）…"
sqlite3 "$DB" <<'SQL'
.timeout 15000
CREATE TEMP TABLE keep AS
SELECT feedID, uniqueID,
 (SELECT x.articleID FROM articles x JOIN statuses sx ON sx.articleID=x.articleID
   WHERE x.feedID=a.feedID AND x.uniqueID=a.uniqueID
   ORDER BY sx.dateArrived DESC LIMIT 1) AS keepID
FROM articles a GROUP BY feedID, uniqueID;

-- 组内只要有一条已读，保留项也置为已读
UPDATE statuses SET read=1 WHERE articleID IN (
  SELECT k.keepID FROM keep k WHERE EXISTS (
    SELECT 1 FROM articles a JOIN statuses s2 ON s2.articleID=a.articleID
    WHERE a.feedID=k.feedID AND a.uniqueID=k.uniqueID AND s2.read=1));

DELETE FROM statuses WHERE articleID IN (
  SELECT a.articleID FROM articles a JOIN keep k ON k.feedID=a.feedID AND k.uniqueID=a.uniqueID
  WHERE a.articleID<>k.keepID);
DELETE FROM articles WHERE articleID IN (
  SELECT a.articleID FROM articles a JOIN keep k ON k.feedID=a.feedID AND k.uniqueID=a.uniqueID
  WHERE a.articleID<>k.keepID);

SELECT '总数='||count(*) FROM articles;
SELECT '同guid重复='||count(*) FROM (SELECT feedID,uniqueID FROM articles GROUP BY feedID,uniqueID HAVING count(*)>1);
SQL

echo "重新启动 NetNewsWire…"
APP=$(ls -d /Applications/NetNewsWire*.app 2>/dev/null | head -1)
if [ -n "$APP" ]; then open "$APP"; else open -a NetNewsWire; fi