---
name: adjust-affinity
description: 查看或调整智谱亲情账号分组，核对员工首选与备选、并发上限、工作水位及失效固定，重算推送或手动改绑
---

# 账号亲和调整

用户说「看亲情号、调整亲和、重新分配、固定员工、检查并发」时使用。监控端按员工真实用量计算有序首选及备选，中转站逐请求校验并发、额度和可用性。区分编组人数与请求并发。

## 先看什么

1. 查看管理员 `GET /api/affinity`（实时用量）及中转站 `GET /api/weight-snapshot`（渠道容量）。不要输出密码、API Key 或快照令牌。生产环境可通过下列只读方式在容器内完成鉴权。

```sh
ssh lwai-dev 'docker exec -i codingplan-monitor node' <<'JS'
(async () => {
  const r = await fetch("http://localhost:8886/api/affinity", {
    headers: {"X-Auth-Password": process.env.ADMIN_PASSWORD}
  });
  if (!r.ok) throw Error("HTTP " + r.status);
  const v = await r.json(), c = v.current;
  console.log(c?.summary, {employeeUsage:c?.employeeUsage, usageUpdatedAt:v.usageUpdatedAt,
    todayUsageAt:v.todayUsage?.generatedAt,
    todayPriority:v.todayPriority, lastRunAt:v.lastRunAt, lastError:v.lastError, switchCheck:v.switchCheck});
  for (const t of v.targets) {
    const people = (c?.details || []).filter(d => d.account === t.name);
    console.log(t.name, people.length, "/", t.cohortLimit, "并发", t.concurrency, "周偏差", t.aheadPct,
      "主用户", people.filter(p=>p.highUsage).length, "固定", people.filter(p=>p.role==="pinned").length,
      "账号今日实际", v.todayUsage?.accounts[t.name] ?? "不可用");
    for (const p of people) {
      const usage = v.todayUsage?.visitors[p.key || p.ip];
      console.log(p.key?.startsWith("user:") ? p.key : "IP 访客", "本账号 / 今日总量",
        usage ? (usage.byAccount[t.name] ?? 0) + " / " + usage.total : "不可用");
    }
  }
})();
JS
```

2. 监控卡片 `15|3` 表示匹配渠道的当前并发和配置容量。并发由中转站抢槽限制，和每组绑定人数分开。仅实名员工使用其当前首选可额外占用 1 个槽，放宽后上界为 4，原并发超过 4 时不再额外增加。先核对中转站版本、今日优先、在途旧请求、托管计划和实际下发的并发。上限下调后在途流自然结束。不能把中转站配置值当作官方公告值。未托管账号也参与亲和，并发取实际中转渠道。
3. 查看 `current.employeeUsage`。员工快照来自 `/api/ip-usage-snapshot?by_user=1&account_ids=…`，按智谱个人订阅渠道筛选。只有 `employee_usage=true` 才能使用每个出口的全量用户，旧版截取前 8 人，按原 IP 模式兼容。已迁移后遇到快照降级或缺失渠道范围，保留上次方案。统计 input + output，不计缓存。
4. 核对同出口是否多人、同一员工是否跨 IP。员工主键为 `key=user:123`，`ip` 仅显示最近地址，`ips` 为合并的出口。限定公司网段时只推送 `user:123@10.0.0.1` 等命中的精确地址。旧 IP 固定覆盖整个出口，解除后恢复按人分组。多人共用同一个中转用户 ID 仍只算一人。
5. 看板默认「今日活跃」。汇报实际用量请用 `todayUsage`，按北京时间零点切日，含缓存读写。账号卡片取 `accounts[账号名]`，员工行取 `visitors[员工键]` 的 `byAccount[账号名] / total`。分母与今日 Token 榜一样含其他平台和外部资源。旧 IP 行只统计本出口站内用量。换组和分流不迁移历史消耗，不能把当前组员全天量相加当作账号用量。快照为 null 时检查中转站版本、内网连通和快照令牌。比较榜单时先刷新两边并核对时间。
6. 分配分析另看各组已绑人数 / 自动名额、主用户、固定、备选、超水位及未绑定原因。`current` 里的 `todayTokens` 和 `dailyTokens` 是调度用的输入输出量。分组状态保存于 `data/affinity-state.json`，含 `current`、`pins`、`switches` 和最近 50 次 `history`。

## 分配与切换

- `src/api/affinity-balance.js` 负责按员工合并、需求排序、自动名额和有序备选，`src/api/affinity.js` 负责画像采集、固定、巡检及推送。需求为 70% Token 份额加 30% 请求份额，日均叠加今日信号，避免凌晨少量请求主导全天。优先保留固定和有效首选，动态名额临时缩小不驱逐已有成员。新增主用户分散到不同账号，主用户冲突在次数限制内分批修正。
- 账号容量取套餐系数、并发、5 小时和周余量、工作周偏差。周偏差按北京时间工作日 08–18 时的 `workAheadPct` 计算。计划外账号用用量缓存计算。不同计量单位不能直接相加。配速、暂停、耗尽和零容量账号不接自动绑定或备选。自动名额随容量收紧，管理员超自动名额须确认，仍受编组硬上限和实际并发限制。
- 各员工备选按预期回退负载分散。巡检只向有明确水位且不超前、5h 和周用量均未达 85% 的备选切入。若已有主用户，只能与明显更轻的非固定主用户对调，且最高相对负载下降。水位切换、巡检修正、周期重排共用员工锁。北京时间一天一人最多自动换一次首选，每轮默认最多 3 人，对调占 2 人。水位切换还限制一个账号一天一次切入。停调、冻结、配速、耗尽等失效账号优先退出，换组受限时转入共享池。保留有效备选，人工固定和显式重排独立处理。重启按 lastRebalanceAt 续期，旧数据按 current.assignedAt。具体规则见 `docs/smart-scheduling.md`。
- `lwsub2api/backend/internal/service/gateway_scheduling.go` 处理请求。显式模型路由与今日优先保留。实名员工即便已有会话也先试当前首选，再尝试有序备选、可用旧会话及共享池。临时分流不覆盖原粘性。备选、共享池、旧 IP 绑定、全局今日优先都只用常规并发。所有路径仍受模型、权限、额度及限流约束。核对分流时按绑定生效时间分段统计，今日明细包含重排之前的用量。

## 常用操作

1. 管理员 `POST /api/affinity/recompute` 全面重算并推送。`POST /api/affinity/switch-check` 立即巡检。两者共用写队列，确认回执后提交本地状态。
2. `POST /api/affinity/pin` 传 `{"key":"user:123","account":"目标账号全名"}`，解除固定传 `account: null`。用页面返回的员工键，不用出口 IP 代替员工。旧 IP 固定仍支持 `{"ip":"10.0.0.1","account":null}`。遇到 `requiresRiskConfirmation` 先核对风险。失效固定见 `droppedPins`。
3. 自动编组硬上限 `AFFINITY_MAX_COHORT=5`，主用户 Token 门槛 `AFFINITY_HIGH_DAILY_TOKENS=20000`，备选数 `AFFINITY_FALLBACKS=2`，切换阈值 `AFFINITY_SWITCH_MARGIN_PP=10`，巡检 `AFFINITY_SWITCH_CHECK_MINUTES=60`，每轮人数 `AFFINITY_MAX_AUTO_MOVES=3`，重排 `AFFINITY_REBALANCE_HOURS=24`。窗口、活跃度和网段配置见 `.env.example`。调整请求并发请用智能调度或未托管账号的中转站并发设置。
4. 改动先写测试，监控端执行 `npm test` 和 `node scripts/verify-affinity-ui.js`，中转站 backend 执行 `go test -tags=unit ./internal/service ./internal/handler ./internal/handler/admin ./internal/repository -run 'Affinity|IPUsageSnapshot|StickyWriteback|TodayPriority|AccountTokenSnapshot|AccountUserTokens|AccountUserUsageSnapshot|UsageSnapshot'`。分别提交，涉及上线先说明影响，先中转站后监控端。

## 部署(生产 = lwai-dev,本机严禁 docker)

```sh
git push origin main                                    # 本仓库 origin = github
ssh lwai-dev "cd /home/lwroot0/codingplan-monitor && env http_proxy=http://yangyimingdeMac-mini.local:7897 https_proxy=http://yangyimingdeMac-mini.local:7897 git pull --ff-only && nohup docker compose up -d --build > /tmp/monitor-build.log 2>&1 & "
```

验证时复用上文只读查询，并检查中转站侧 `docker logs sub2api --tail 200 2>&1 | grep affinity`。

中转站侧改动(如口径调整)走 lwsub2api 仓库流程:本地 commit → push origin → 服务器 `git pull` + 重建 sub2api 容器。

## 红线

- 涉及生产的推送/部署先向用户复述要做什么再执行。
- **不按风控档位排序**。冻结或封禁账号不参与，配速账号不接自动绑定。自动新增主用户时每账号至多一位。
- 不要直接改中转站 settings 里的 `user_account_affinity` 手工 JSON,下次自动重排会覆盖;要持久调整用固定(pin)或改阈值/算法。
- 水位切换只在水位数据可见时生效:计划行缺失且用量缓存拉不到的账号不参与判定(宁可不动,不可盲切)。
