---
name: adjust-affinity
description: 查看或调整智谱账号的「访客 IP → 首选账号」亲和分配:看当前规则、重算推送、固定/解绑某个 IP、改聚类阈值、查历史与失败原因
---

# 账号亲和调整

用户说「看亲和/调整亲和/固定某个 IP/重新分配」等时按本流程操作。亲和 = 监控端(glm-usage)按「公司 IP + 日均用量聚类」为中转站访客(来源 IP)自动指派首选上游账号,中转站按请求来源 IP 亲和路由(首选不可用时回退共享池)。

## 背景与文件

- 分配大脑:`src/api/affinity.js`(computeAssignment 纯函数 + recompute 编排);自动重排默认每 24h(`AFFINITY_REBALANCE_HOURS`,0 关闭)。
- **周额度配速联动(2026-12-21)**:调度器因周额度超前把并发压到承接槽位的账号(plan 行 `quotaPaced: true`)不再接收自动绑定,防止把请求堵在降速的并发上限上(如闲鱼 sunso 事件);管理员 pin 仍可用但需确认风险。若发现某账号「在 targets 里带 quotaPaced 却仍被绑定」,先查 `scheduler-state.json` 的 plan.rows 再看是否 pin。
- 状态:`data/affinity-state.json`(线上在服务器 `/home/lwroot0/codingplan-monitor/data/affinity-state.json`)——`current`(当前分配+每个绑定的 reason)、`history`(最近 50 次变更)、`pins`(管理员固定)。
- 中转站执行:网关选号 Layer 1.4 按请求 IP 查 settings 表 `user_account_affinity`(JSON `{IP: [账号名前缀]}`),由监控端经 `POST /api/smart-scheduling/affinity`(X-Scheduler-Token)推送。
- 数据源:中转站 `GET /api/ip-usage-snapshot`(ACTIVITY_SNAPSHOT_TOKEN 门禁,usage_logs 按 ip_address 聚合)。

## 查看当前分配

优先读线上状态(生产 = lwai-dev,`ssh lwai-dev`):

```sh
ssh lwai-dev "cat /home/lwroot0/codingplan-monitor/data/affinity-state.json" | python3 -m json.tool
```

或走 API(需要管理员密码,从服务器容器读:`docker exec codingplan-monitor sh -c 'echo $ADMIN_PASSWORD'`):

```sh
curl -s -H "X-Auth-Password: <密码>" http://192.168.0.20:8886/api/affinity | python3 -m json.tool
```

汇报时按账号分组:谁固定(pinned)、谁是高用量主用户(high)、谁凑同(low)、谁未绑定及原因、上次重排时间与错误。

## 常用操作

1. **立即重新分配**:ssh 到服务器 `curl -X POST -H "X-Auth-Password: <密码>" http://192.168.0.20:8886/api/affinity/recompute`;或本地改完代码部署后自动跑。推送前需要 `SCHEDULER_SYNC_TOKEN` 两端一致(生产已配)。
2. **固定/解绑 IP**(固定在重排时保留):

```sh
curl -X POST -H "X-Auth-Password: <密码>" -H 'Content-Type: application/json' \
  -d '{"ip":"192.168.0.101","account":"glm4-徐松健"}' http://192.168.0.20:8886/api/affinity/pin
# 解绑: account 传 null
```

   固定到被冻结/已移除的账号会被丢弃并在 `droppedPins` 里说明原因;操作前先看该账号风控等级(`curl -H "X-Auth-Password: <密码>" http://192.168.0.20:8886/api/risk`)。

3. **改聚类阈值**:都是 env,在服务器 `/home/lwroot0/codingplan-monitor/.env`(以容器内实际为准)设置后 `docker compose up -d`(监控目录):`AFFINITY_HIGH_DAILY_TOKENS`(高用量地板阈值,默认 20000 日均;高/低分位主要由干净账号数决定)、`AFFINITY_MAX_COHORT`(每账号编组上限,默认 5)、`AFFINITY_COMPANY_IP_PREFIXES`(公司出口网段前缀,逗号分隔,默认空=不过滤;访客走公网域名时出口是运营商 IP,别乱配)、`AFFINITY_MIN_VISITS`(最小访问次数,默认 5)、`AFFINITY_WINDOW_DAYS`(统计窗口,默认 7)、`AFFINITY_REBALANCE_HOURS`(重排间隔,默认 24,0 关闭)。
4. **改分配算法本身**:改 `src/api/affinity.js` 的 `computeAssignment`(纯函数,`test/affinity.test.js` 有覆盖),按 glm-usage 仓库流程:TDD → `npm test` → commit → 部署(见下)。

## 部署(生产 = lwai-dev,本机严禁 docker)

```sh
git push origin main                                    # 本仓库 origin = github
ssh lwai-dev "cd /home/lwroot0/codingplan-monitor && env http_proxy=http://yangyimingdeMac-mini.local:7897 https_proxy=http://yangyimingdeMac-mini.local:7897 git pull --ff-only && nohup docker compose up -d --build > /tmp/monitor-build.log 2>&1 & "
```

验证:`ssh lwai-dev "curl -s http://localhost:8886/api/affinity -H 'X-Auth-Password: <密码>' | head -c 400"` 与中转站侧 `docker logs sub2api --tail 200 2>&1 | grep affinity`。

## 红线

- 涉及生产的推送/部署先向用户复述要做什么再执行。
- 冻结(risk ≥4)与冷静(level 2/3)账号不接收新的高用量绑定——这是风控冷静策略的一部分,除非用户明确要求。
- 不要直接改中转站 settings 里的 `user_account_affinity` 手工 JSON,下次自动重排会覆盖;要持久调整用固定(pin)或改阈值/算法。
