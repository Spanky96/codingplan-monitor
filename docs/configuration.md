# 配置说明

通过 `.env` 文件配置,模板见 `.env.example`(`cp .env.example .env` 后生效)。`.env` 已加入 `.gitignore`,不会提交。所有项均有默认值。

## 环境变量

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `PORT` | `4000` | 监听端口 |
| `HOST` | `0.0.0.0` | 监听地址,默认允许局域网访问 |
| `ADMIN_PASSWORD` | `123456` | 管理密码(账号增删改、Key 复制/创建/删除需校验) |
| `ACCOUNT_SECRET` | 空 | 账号凭证加密密钥(AES-256-GCM)。建议 `openssl rand -base64 32` 生成,**本地与服务器保持一致**才能互拷 `accounts.json`;未配置时从 `ADMIN_PASSWORD` 派生(此后改管理密码会导致旧密文解不开,解不开时按明文兜底并告警) |
| `ACCOUNTS_FILE` | `./accounts.json` | 账号数据文件路径(Docker 持久化用,本地留空) |
| `RISK_SWEEP_INTERVAL_MINUTES` | `240` | 智谱风控批量巡检间隔(分钟)。后台定时拉取全部个人版账号的 `risk/info` 等级,回写账号与缓存并留存 `risk-history.json` 趋势;`0` 关闭 |
| `AFFINITY_REBALANCE_HOURS` | `24` | 账号亲和自动重排间隔(小时);`0` 关闭。监控端按员工负载、账号容量与工作周水位分组并推送中转站,详见 docs/smart-scheduling.md 的「账号亲和分配」 |
| `AFFINITY_COMPANY_IP_PREFIXES` | 空 | 公司出口网段前缀(逗号分隔);配置了才做网段过滤(命中才绑定),留空=信任活跃度判定(访客常走公网域名,出口是运营商 IP) |
| `AFFINITY_HIGH_DAILY_TOKENS` | `20000` | 主用户 Token 门槛，日均或今日达到即可进入排名，每个开放账号至多自动分配一位主用户 |
| `AFFINITY_MAX_COHORT` | `5` | 每账号编组硬上限（含固定及主用户），自动名额随容量收紧。请求并发由中转站单独限制 |
| `AFFINITY_MIN_VISITS` | `5` | 窗口内最小访问次数,不足者不绑定 |
| `AFFINITY_WINDOW_DAYS` | `7` | 用量统计窗口天数，1–30 |
| `AFFINITY_FALLBACKS` | `2` | 每人备选数量，0–7 |
| `AFFINITY_SWITCH_MARGIN_PP` | `10` | 周已用高于工作水位多少个百分点时检查切换 |
| `AFFINITY_SWITCH_CHECK_MINUTES` | `60` | 水位巡检间隔，0 关闭 |
| `NODE_ENV` | `development` | 运行环境 |
| `TELECOMJS_CHROME_PATH` | 自动发现 | 智云抓取所用 Chrome/Chromium 可执行文件路径 |
| `JIMENG_BRIDGE_URL` | 空 | 即梦官方 CLI 网桥根地址，服务端请求其 `GET /v1/account`。使用 HTTPS 或可信内网，不带查询参数、密钥或账号信息。 |
| `JIMENG_USAGE_TOKEN` | 空 | 网桥的独立只读凭证。仅由监控服务在请求头中发送，与生成视频的凭证分开配置。 |
| `JIMENG_LOGIN_TOKEN` | 空 | 可选。管理员通过面板发起即梦授权时，监控服务使用这个独立凭证访问网桥 `POST /v1/login`。 |
| `ZENMUX_PROXY_URL` | 空(直连) | ZenMux API 专用 HTTP CONNECT 代理,仅当服务器无法直连 zenmux.ai 时配置;Docker 访问宿主机代理示例 `http://host.docker.internal:7897` |
| `PRIVACY_MODE` | 空(`off`) | 隐私模式,对**非管理员**在服务端强制脱敏(账号名→「站点名+序号」别名,负责人/电话/备注与平台身份字段不下发,隐私开关锁定为开):`off`=不强制;`full`=全隐私(内外网访客一律强制,此档下中转站轮询 `/api/weights` 需带 `password` 才能拿真实账号名);`split`=内网无隐私/外网隐私(内网访问维持原状,外网访问强制且不可切换;别名 `external`/`lan-open`) |
| `PRIVACY_EXTERNAL_HOSTS` | 空 | `split` 模式的外网主机名(逗号分隔,如 `lwai.05info.com`):请求 Host 命中即判外网,内网用户走外网域名访问同样强制;建议外网反代同时透传 `X-Forwarded-For` 作为公网 IP 兜底判定 |

## 可选集成(中转站 / 模型调用页)

以下项均默认关闭,不配置不影响核心监控功能。用途与细节见 [relay-integration.md](relay-integration.md)。

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `SUB2API_BASE_URL` | 空(不启用) | sub2api 中转站地址;配置后启用容量胶囊与实时调度/今日Token 面板(需中转站具备 weight-snapshot / user-activity-snapshot / user-usage-snapshot 快照端点,lwsub2api 分支提供) |
| `SUB2API_ACCOUNTS_BASE_URL` | 复用 HTTPS 中转站地址 | 可单独配置经过证书验证的 HTTPS 账号接口基址，供导入订阅、查询额度和设置自动 Fast 使用 |
| `SUB2API_ADMIN_API_KEY` | 空 | 服务端受限管理密钥。监控使用 `accounts.read` 和 `accounts.usage.read`。允许[按账号设置自动 Fast](relay-integration.md#按上游账号开启-codex-自动-fast) 时，另授予目标范围 `accounts.fast.write` |
| `RELAY_SNAPSHOT_TOKEN` | 空 | 中转站用户活动快照门禁,与中转站 `ACTIVITY_SNAPSHOT_TOKEN` 一致;留空表示中转站未开启门禁 |
| `MODELS_GATEWAY_URL` | 空(不启用) | 模型调用页(`models.html`)网关地址(OpenAI 兼容入口,含 `/v1`);配置后页面可用,留空禁用 |
| `CREDENTIALS_EXPORT` | 空(关闭) | 凭证导出接口 `/api/credentials` 开关(供中转站外部渠道同步登录态),接受 `1/true/yes`;留空则路由不注册 |
| `MINIMAX_PROXY_UPSTREAM` | 空(关闭) | MiniMax 反向代理 `/minimax/*` 上游地址(兼容保留,模型调用页已直连网关);留空则代理返回 404 |

## .env 示例

```env
PORT=4000
HOST=0.0.0.0
ADMIN_PASSWORD=my-secret
```

> 仍可用命令行 / 系统环境变量覆盖(`PORT=5000 npm start`),优先级:系统环境变量 > `.env` > 默认值。
> 浏览器验证通过后,密码保存在本地 `localStorage`,仅在当前浏览器生效。
