# 后端 API

`src/api/` 以 `/api` 为前缀暴露以下接口(供前端 `index.html` 调用)。鉴权接口通过请求头 `X-Auth-Password` 传递管理密码。

## 接口一览

| 方法 | 路径 | 鉴权 | 说明 |
|------|------|------|------|
| POST | `/api/auth` | - | 校验管理密码 |
| GET  | `/api/features` | - | 功能开关上报（含 `relayEnabled`、`relaySubscriptionUsageEnabled`、`modelsGatewayUrl`、`privacyForced`），不返回密钥；响应禁缓存 |
| GET  | `/api/usage` | - | 全部账号用量(秒回:新鲜缓存直接返回,缺失/强刷时先返回旧数据或 loading 骨架并后台抓取;前端再按卡补齐);隐私强制态下账号名为别名,不含负责人/电话/备注与平台身份字段 |
| GET  | `/api/usage/:index` | - | 单账号用量(可 join 列表触发的进行中抓取);隐私强制态同上脱敏 |
| GET  | `/api/keys/:index` | ✅ | 智谱账号 API Key 列表 |
| GET  | `/api/keys/:index/copy/:apiKey` | ✅ | 复制 Key 明文 |
| POST | `/api/keys/:index` | ✅ | 创建 Key |
| DELETE | `/api/keys/:index/:apiKey` | ✅ | 删除 Key |
| GET / POST / DELETE | `/api/ip-whitelist/:index[...]` | ✅ | 智谱 IP 白名单查看 / 添加(支持 IPv4 与 CIDR)/ 删除 |
| POST | `/api/ip-whitelist-batch` | ✅ | 批量设置智谱 IP 白名单(勾选多账号一键替换/追加,长任务返回 `taskId`,账号间节流 400ms 防风控) |
| GET  | `/api/ip-whitelist-batch/:taskId` | ✅ | 查询批量任务进度(逐账号 成功/失败 + 增删明细;任务存内存,服务重启后 404) |
| GET  | `/api/risk` | - | 全量风控概览(所有账号当前等级 + 巡检状态 `sweep`;游客遵循账号可见性) |
| POST | `/api/risk/sweep` | ✅ | 立即执行一轮风控批量巡检,返回 检查数/标记数/失败明细 |
| GET  | `/api/risk/:index` | - | 智谱风控/异常提示(仅个人版;每次打开详情刷新,结果持久化并同步用量缓存) |
| GET  | `/api/reset-cards/:index` | ✅ | 智谱重置卡列表(仅个人版 Coding Plan) |
| POST | `/api/reset-cards/:index/use` | ✅ | 使用一张重置卡(用前以官方最新列表校验有效性) |
| GET  | `/api/customer-id/:index` | ✅ | 智谱订阅 customerId(仅管理员,详情页展示+复制) |
| GET  | `/api/accounts` | ✅ | 账号列表 |
| POST / PUT / DELETE | `/api/accounts[/:index]` | ✅ | 账号增改删 / 整体排序 |
| GET  | `/api/model-usage/:index?period=today\|7d\|30d` | - | 用量曲线(智谱当日/7/30 天;千问、MiniMax、阶跃与 ZenMux 7/30 天,阶跃纵轴为积分,ZenMux 按模型明细) |
| GET  | `/api/expire[/:index]` | - | 订阅到期时间(24 小时缓存) |
| GET  | `/api/weights` | 可选密码 | 公开账号 token 分配权重(0~10,纯读缓存) |
| GET | `/api/scheduler` | ✅ | 智能调度状态。`glmPrivateGroup` 返回匹配渠道数 `total` 和已配置排除的渠道数 `excluded`，缺少可用快照时为 `null` |
| GET | `/api/affinity` | ✅ | 亲和绑定与实时用量。员工以 `key` 标识，`ip` 为最近地址，`ips` 为合并后的地址。账号 `targets` 含自动名额 `cohortLimit`、并发上限 `concurrency`、周水位偏差 `aheadPct` 及 `shortUsed`、`weeklyUsed`。访客的 `eligible` 表示可自动分配，`manualEligible` 表示可手动固定，`highUsage` 表示主用户。`usageUpdatedAt` 为 0 时用量取自上次分配。`todayPriority` 返回临时规则或 null，读取失败时另有 `todayPriorityError` |
| POST | `/api/affinity/recompute` | ✅ | 立即重算并推送亲和分配(绑定无变化也强制推送) |
| POST | `/api/affinity/pin` | ✅ | 传 `{key: "user:123", account}` 固定或换绑员工，历史 IP 固定兼容 `{ip, account}`，`account: null` 恢复自动分配。确认推送后保存。格式错误返回 400，资格、账号或容量冲突返回 409。仅当响应含 `requiresRiskConfirmation: true` 时可经管理员确认后附加 `confirmRisk: true` 重试 |
| POST | `/api/affinity/switch-check` | ✅ | 按最新工作水位和候选容量巡检，返回 `changed`、`changes`、`note` |
| POST | `/api/affinity/today` | ✅ | 传 `{account: "账号全名"}` 设置今日优先，传 `{account: null}` 取消。返回 `todayPriority`（含账号全名 `account` 和北京时间次日零点的毫秒时间戳 `expiresAt`）或 null。中转站未确认时返回 502 |
| PUT | `/api/scheduler/glm-models/private-group` | ✅ | 提交 `{"excluded":true}` 批量排除 private 分组，传 `false` 取消。仅影响当前匹配的智谱套餐渠道，返回调度状态及同步回执 |
| GET  | `/api/console-url/:index` | ✅ | 控制台免登录直达地址(智谱/MiniMax,配合油猴脚本) |
| GET  | `/api/relay/activity` | ✅ | 中转站实时调度快照(占用/排队 + 近跑模型,代理中转站 `/api/user-activity-snapshot`,10s 缓存);`SUB2API_BASE_URL` 未配置时返回 404 |
| GET  | `/api/relay/usage` | ✅ | 中转站今日用量榜单(站内 + 外部资源合并、按模型明细,代理 `/api/user-usage-snapshot`,4 分钟缓存,`force=1` 旁路);`SUB2API_BASE_URL` 未配置时返回 404 |
| GET | `/api/relay/accounts?page=1&search=…` | ✅ | 分页列出可导入的中转站账号，仅返回展示字段与导入状态 |
| GET / POST | `/api/relay/subscriptions` | ✅ | 列出本地监控关联 / 添加 `{id,isPublic?}`（默认私有，重复添加不改变可见性）。GET 带 `?fast=1` 时从中转站读取支持账号的 `autoFast` 和 `canWriteAutoFast`，缺失表示状态未知 |
| PUT | `/api/relay/subscriptions/:id/fast` | ✅ | 单独提交 `{"enabled":true}` 或 `{"enabled":false}`，按已导入的 OpenAI 账号 ID 更新中转站。要求受限密钥有 `accounts.fast.write`。成功返回已确认的 `{enabled}`，不修改本地关联、权重或计费倍率 |
| PATCH / DELETE | `/api/relay/subscriptions/:id` | ✅ | 更新本地可见性 `{isPublic}`、OpenAI OAuth 套餐登记 `{planType}`（`null` 清空）或权重配置 `{weightConfig}`（`null` 重置）/ 解除监控关联，不修改中转站账号 |
| PUT | `/api/relay/subscriptions/weight/:key` | ✅ | 按监控标识 `{key}` 保存导入订阅的权重配置，body `{weightConfig:{defaultWeight?,strategy?,value?}}`（`null` 重置为默认权重）；看板项不暴露中转站账号 ID，故卡片胶囊走此接口 |
| GET | `/api/relay/subscriptions/usage` | 可选密码 | 已导入订阅的窗口用量，游客只能读取公开项；`force=1` 仅管理员可请求立即补读 |
| POST | `/api/relay/subscriptions/refresh` | ✅ | 按本地监控标识 `{key}` 刷新单卡，合并短时间内的重复请求 |
| GET | `/api/relay/subscriptions/telemetry` | ✅ | 启用后，按监控标识返回已授权账号的调度并发、权重、优先级和今日 Token。已开启自动 Fast 时附带 `autoFast: true`，不返回中转站账号 ID |
| GET  | `/api/credentials` | ✅ | 凭证导出(按平台返回 `{账号名: 凭证}`,供中转站外部渠道同步登录态);**默认关闭**,`.env` 配置 `CREDENTIALS_EXPORT=1` 后才注册 |

## 权重接口(`/api/weights`)

为中转站提供 token 分配权重:返回 `{ "账号名": 权重, ... }`,**权重 0~10**,越高越宽裕、可多分配 token,0 = 已耗尽。

**缓存依赖(关键)**:接口纯读内存缓存评分,**绝不会因调用而向 bigmodel.cn 刷新**。缓存由「打开监控面板 → `/api/usage`」填充,5 分钟 TTL。

**默认权重兜底**:token 失效 / 无缓存时,该账号按其「默认权重」配置返回(而非跳过)。默认权重初值 1,可逐账号配置。

**导入的中转站订阅**:带密码的响应还会合并已导入订阅(见 [relay-integration.md](relay-integration.md)),键为订阅名、评分规则与本地账号相同(按 5 小时 / 7 天等窗口的重置时刻算理论进度,取瓶颈,耗尽为 0),再套用该订阅自己的权重策略。

- **只对观测到的额度下结论**:读数里至少有一个额度窗口才导出。读取失败、无权限或尚未读成功时不导出,中转站沿用上次同步的权重——否则一次瞬时失败就会把耗尽(0 = 停调度)的账号按默认权重放回调度。读数存在但窗口全部过期时仍导出默认权重,保证被清零的账号在重置后能恢复。
- **读数自己保鲜**:读数缺失或超过 60 秒缓存时,带密码的轮询会向中转站后台补读一次(与面板相同的被动批量接口,并发合并、失败后 10 秒冷却),下一次轮询生效。所以没有打开面板时,导出的权重也会跟着最新读数变化,这是本接口唯一会触发的读取,不涉及各平台官方接口。
- **冲突处理**:订阅名与本地账号同名时本地优先;同名订阅的权重不一致时该名称不导出(中转站只按名称匹配,无从区分)。订阅权重只是增量,关联文件损坏等异常不会影响本地账号的权重同步。

**密码分层**:
- 不带密码:`GET /api/weights` → 公开账号(`isPublic !== false`,未明确设为私有即默认公开)
- 带正确密码:`GET /api/weights?password=<ADMIN_PASSWORD>` → 全部账号
- 明细:`GET /api/weights?password=<PWD>&detail=1` → `{ weights, detail:[...], generatedAt, cacheTtlMs }`(需密码);智云明细额外包含 `remainingDays`、`averageDaily`、`capacityScore`、`codingPressure`、`timeMultiplier`、`peak`

**隐私模式下的脱敏**:`PRIVACY_MODE` 为 `full`,或 `split` 且请求来自外网(Host 命中 `PRIVACY_EXTERNAL_HOSTS` / 客户端 IP 为公网)时,不带密码请求返回的 key 为「站点名+序号」别名(与 `/api/usage` 的别名一致);带 `password` 即视为管理员,返回真实账号名——因此 `full` 档下中转站轮询本接口必须配置 password,否则无法按账号名匹配。

### 计算流程

1. **CodingPlan base(0~6)**:各平台按 5 小时、周、月等有效窗口的实际消耗速度与理论进度评分,取最紧张窗口;任一有效窗口耗尽则为 0
2. **余额兜底(YesCode / Sub2API)**:订阅额度耗尽但账号仍有可用余额(按量付费/推荐积分)时不整账号清零——耗尽窗口降为 1 分,并按余额量级(`≥$100/50/20/10/5` → `6/5/4/3/2`,其余 1)附加「余额」窗口;Sub2API 已过期的订阅不再作为约束,纯按余额打分。无余额且耗尽仍为 0
3. **智云 base**:`(账户余额 + 赠金) ÷ 近7日有消费日期的日均消费` 得到预计可用天数,按 `<7 / <14 / <30 / <60 / <90 / ≥90 天` 映射为容量分 `1~6`;再乘 CodingPlan 压力系数 `1 + (6 - CodingPlan平均基础分) / 6`,最后按中国时间 `14:00~18:00` 乘 `2`,其他时段乘 `0.5`。余额为 0 时恒为 0;有余额但暂无历史消费时容量分为 6
4. **策略**(在 base 上叠加,默认 B 倍率 ×1)
5. **兜底**:base 为 null 时直接用默认权重
6. **钳制**:最终结果统一 `clamp [0, 10]` 并保留 1 位小数

### 权重策略

每账号可配(管理员):

| 策略 | 含义 | 计算(base 已知时) |
|------|------|------|
| A 固定值 | 直接返回设定值 | `value` |
| B 倍率(默认 ×1) | 按倍率缩放 | `base × value` |
| C 最高值 | 上限钳制 | `min(base, value)` |
| D 固定加减 | 增减 | `base + value` |

### 配置接口

管理员(请求头 `X-Auth-Password`):
- `GET /api/weights/config` → `[{index, name, platform, config:{defaultWeight,strategy,value}, base, final}]`
- `PUT /api/weights/config/:index`,body `{defaultWeight?, strategy?, value?}`(任选提供)→ 写入该账号 `weightConfig`(存 `accounts.json`,编辑账号时自动保留)

### 前端展示

管理员登录后,每张卡片左上角显示 `W {最终权重}` 徽标(配色:0 红 / 1-3 橙 / 4-7 蓝 / 8-10 绿),点击弹出权重配置(默认权重 + 策略 + 策略值 + 实时预览),保存后徽标即时刷新;非管理员不显示。


### 局域网 OpenAI 用户用量

局域网的页面快捷地址 `/?detail=106` 会在加载订阅列表时调用 `GET /api/relay/subscriptions/usage?detail=106`。仅在目标账号对当前访问者可见且允许查看用户用量时，响应才附带该项的 `detailKey`，其余列表内容不变。

当订阅卡片返回 `hasUserUsage: true` 时，使用 `GET /api/relay/subscriptions/:key/user-usage`。路径使用卡片的不透明 key。可选 `cycle` 为 `seven_day`、`five_hour`、`month`，默认优先 7 天，指定订阅月锚点的账号默认订阅月。传 `period` 可选择该周期下返回的历史 ID，默认最近一期。无需提交管理密码即可查看公开项。仅限直连局域网的请求，管理员也不能通过外网查看。

返回 `cycles`、`periods`、所选 `cycle` 和 `period`、截止时间 `asOf`、记录不完整标记 `partial`、用户汇总 `users` 和可空的站外估算 `other`。日期用 ISO 8601，`closed` 表示已截止，`inferred` 表示边界由历史推算。用户名以外不返回用户 ID、邮箱、密钥或请求明细。统计口径与配置见[中转站集成](relay-integration.md#openai-订阅的用户用量)。

站内取 `users[].charged` 实扣，站外取 `other.charged` 折算额，按两者合计计算各人占比。折算倍率 `directChargeRate` 仅用于站外普通调用。`other` 另含可用的本机直连 `tokens` 或观测到的额度增量 `percent`、说明 `note`。缺少折算依据时站外金额为 null。原始 `cost` 只用于换算和兼容。

重置期返回官方最后观测到的已用额度 `quotaUsed`（0 至 100），订阅月返回该期对应的整月费用 `monthlyFee`（美元），按当期北京时间起始日期匹配的费用优先。无数据或不适用时均为 null。界面用扣费占比分摊这两项。
