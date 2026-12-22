---
name: adjust-affinity
description: 查看或调整智谱账号的「访客 IP → 首选账号」亲和分配:看当前规则、重算推送、固定/解绑某个 IP、改聚类阈值、查历史与失败原因
---

# 账号亲和调整

用户说「看亲和/调整亲和/固定某个 IP/重新分配」等时按本流程操作。亲和 = 监控端(glm-usage)按「公司 IP + 用量聚类 + 账号周用量画像」为中转站访客(来源 IP)指派有序账号列表 `[首选, 备选…]`,中转站按请求来源 IP 顺序路由(首选不可用时顺延备选,最后共享池)。

## 背景与文件

- 分配大脑:`src/api/affinity.js`(computeAssignment 纯函数 + recompute 编排);自动重排默认每 24h(`AFFINITY_REBALANCE_HOURS`,0 关闭)。
- **主位铺开与用量优先(2026-12-22,用户明确:分配基于用量,不看账号是否「干净」)**:高用量主用户名额覆盖全部开放账号(配速/冻结除外),排序只看用量画像——超水位账号靠边、周余量大(`weeklyUsed` 低)的优先,**风控档位不参与排序**;低用量访客全局按组内负载最轻凑组。档位优先会把负载挤向少数干净号:既浪费快耗尽账号的额度,也把干净号喂成下一个被风控的(12-22 glm12/13 事件)。
- **多级候选与水位切换(2026-12-22)**:每访客 `bindings[ip] = [首选, …备选]`(`AFFINITY_FALLBACKS`,默认 2);巡检(默认 60 分钟,`AFFINITY_SWITCH_CHECK_MINUTES`)发现首选周用量超出理论水位 `AFFINITY_SWITCH_MARGIN_PP`(默认 10pp,与调度配速同单位)且某备选「确有空余」时,把备选提到首位并推送。**空余 = aheadPct ≤ 0 且 weeklyUsed < 85**(快烧完的号余量是虚的);**同一账号每天只接收一次切入**(防聚集:12-22 glm12/13 超水位后四大用量曾全部涌向唯一空余的 sunso);主位放置同样避开超水位账号。**当日已切换的访客锁定到次日**(重排也保留,`state.switches`);pinned 访客不自动切;水位未知的账号不参与判定。水位数据:调度计划行优先,计划外账号(如 glm12/13)走用量缓存现算。手动触发:`POST /api/affinity/switch-check`。
- **周额度配速联动(2026-12-21)**:调度器因周额度超前把并发压到承接槽位的账号(plan 行 `quotaPaced: true`)不再接收自动绑定也不进备选;管理员 pin 仍可用但需确认风险。若发现某账号「在 targets 里带 quotaPaced 却仍被绑定」,先查 `scheduler-state.json` 的 plan.rows 再看是否 pin。
- 状态:`data/affinity-state.json`(线上在服务器 `/home/lwroot0/codingplan-monitor/data/affinity-state.json`)——`current`(当前分配+每个绑定的 reason/fallbacks)、`history`(最近 50 次变更)、`pins`(管理员固定)、`switches`(当日切换记录)。
- 中转站执行:网关选号 Layer 1.4 按请求 IP 查 settings 表 `user_account_affinity`(JSON `{IP: [账号名前缀]}` 有序列表,硬条件不过才顺延),由监控端经 `POST /api/smart-scheduling/affinity`(X-Scheduler-Token)推送。
- 数据源:中转站 `GET /api/ip-usage-snapshot`(ACTIVITY_SNAPSHOT_TOKEN 门禁,usage_logs 按 ip_address 聚合)。**tokens 只计 input+output**(2026-12-22 起,中转站 `usage_log_repo_ip_usage.go`):缓存读写在 agent 负载中占大头但几乎不耗周额度,计入会让用量虚高约一个数量级、分组失真。

## 查看当前分配

优先读线上状态(生产 = lwai-dev,`ssh lwai-dev`):

```sh
ssh lwai-dev "cat /home/lwroot0/codingplan-monitor/data/affinity-state.json" | python3 -m json.tool
```

或走 API(需要管理员密码,从服务器容器读:`docker exec codingplan-monitor sh -c 'echo $ADMIN_PASSWORD'`):

```sh
curl -s -H "X-Auth-Password: <密码>" http://192.168.0.20:8886/api/affinity | python3 -m json.tool
```

汇报时按账号分组:谁固定(pinned)、谁是高用量主用户(high)、谁凑同(low)、各自备选顺序、谁未绑定及原因、上次重排/巡检时间与错误、今日已切换名单。亲和页默认「今日活跃」tab,分组头同时显示今日真实用量与 7 天日均。

## 常用操作

1. **立即重新分配**:ssh 到服务器 `curl -X POST -H "X-Auth-Password: <密码>" http://192.168.0.20:8886/api/affinity/recompute`;或本地改完代码部署后自动跑。推送前需要 `SCHEDULER_SYNC_TOKEN` 两端一致(生产已配)。
2. **手动水位巡检**(不重排编组,只按当前水位调整首选顺序):`curl -X POST -H "X-Auth-Password: <密码>" http://192.168.0.20:8886/api/affinity/switch-check`。
3. **固定/解绑 IP**(固定在重排与切换时保留):

```sh
curl -X POST -H "X-Auth-Password: <密码>" -H 'Content-Type: application/json' \
  -d '{"ip":"192.168.0.101","account":"glm4-徐松健"}' http://192.168.0.20:8886/api/affinity/pin
# 解绑: account 传 null
```

   固定到被冻结/已移除的账号会被丢弃并在 `droppedPins` 里说明原因;操作前先看该账号风控等级(`curl -H "X-Auth-Password: <密码>" http://192.168.0.20:8886/api/risk`)。

4. **改聚类阈值**:都是 env,在服务器 `/home/lwroot0/codingplan-monitor/.env`(以容器内实际为准)设置后 `docker compose up -d`(监控目录):`AFFINITY_HIGH_DAILY_TOKENS`(高用量地板阈值,默认 20000 日均;主位名额=开放账号数)、`AFFINITY_MAX_COHORT`(每账号编组上限,默认 5)、`AFFINITY_FALLBACKS`(备选数量,默认 2,含首选上限 8)、`AFFINITY_SWITCH_MARGIN_PP`(切换水位阈值,默认 10pp)、`AFFINITY_SWITCH_CHECK_MINUTES`(巡检周期,默认 60,0 关闭)、`AFFINITY_COMPANY_IP_PREFIXES`(公司出口网段前缀,逗号分隔,默认空=不过滤;访客走公网域名时出口是运营商 IP,别乱配)、`AFFINITY_MIN_VISITS`(最小访问次数,默认 5)、`AFFINITY_WINDOW_DAYS`(统计窗口,默认 7)、`AFFINITY_REBALANCE_HOURS`(重排间隔,默认 24,0 关闭)。
5. **改分配算法本身**:改 `src/api/affinity.js` 的 `computeAssignment`/`computeSwitches`(纯函数,`test/affinity*.test.js` 有覆盖),按 glm-usage 仓库流程:TDD → `npm test` → commit → 部署(见下)。

## 部署(生产 = lwai-dev,本机严禁 docker)

```sh
git push origin main                                    # 本仓库 origin = github
ssh lwai-dev "cd /home/lwroot0/codingplan-monitor && env http_proxy=http://yangyimingdeMac-mini.local:7897 https_proxy=http://yangyimingdeMac-mini.local:7897 git pull --ff-only && nohup docker compose up -d --build > /tmp/monitor-build.log 2>&1 & "
```

验证:`ssh lwai-dev "curl -s http://localhost:8886/api/affinity -H 'X-Auth-Password: <密码>' | head -c 400"` 与中转站侧 `docker logs sub2api --tail 200 2>&1 | grep affinity`。

中转站侧改动(如口径调整)走 lwsub2api 仓库流程:本地 commit → push origin → 服务器 `git pull` + 重建 sub2api 容器。

## 红线

- 涉及生产的推送/部署先向用户复述要做什么再执行。
- **分配只按用量与周余量排序,不按风控档位**(2026-12-22 用户明确);冻结(risk ≥4)账号仍硬性不参与,配速(quotaPaced)账号不接新绑定。每账号至多一位高用量主用户。
- 不要直接改中转站 settings 里的 `user_account_affinity` 手工 JSON,下次自动重排会覆盖;要持久调整用固定(pin)或改阈值/算法。
- 水位切换只在水位数据可见时生效:计划行缺失且用量缓存拉不到的账号不参与判定(宁可不动,不可盲切)。
