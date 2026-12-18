// 配置中心:集中加载 .env 并导出不可变配置对象。
// 业务代码(server.js / api.js)统一从这里读取,不再直接访问 process.env。
require('dotenv').config();

const path = require('path');
const { relayAccountBaseUrl } = require('./lib/relay-account-url');

const sub2apiBaseUrl = (process.env.SUB2API_BASE_URL || '').trim().replace(/\/+$/, '');
const sub2apiAdminApiKey = (process.env.SUB2API_ADMIN_API_KEY || '').trim();
const allowRelayLoopback = process.env.NODE_ENV === 'test';
const sub2apiAccountsUrl = relayAccountBaseUrl((process.env.SUB2API_ACCOUNTS_BASE_URL || '').trim() || sub2apiBaseUrl,
  { allowLoopback: allowRelayLoopback });

function positiveAccountValues(input, dated = false) {
  const entry = dated ? /^([1-9]\d*(?:@\d{4}-\d\d-\d\d)?)=(\d+(?:\.\d+)?)$/ : /^([1-9]\d*)=(\d+(?:\.\d+)?)$/;
  return Object.fromEntries((input || '').split(',').map(s => s.trim().match(entry))
    .filter(m => m && Number.isFinite(+m[2]) && +m[2] > 0).map(m => [m[1], +m[2]]));
}

const config = {
  // 服务监听端口
  port: parseInt(process.env.PORT, 10) || 4000,
  // 监听地址,默认允许局域网访问
  host: process.env.HOST || '0.0.0.0',
  // 管理密码(账号增删改、Key 复制/创建/删除需校验)
  adminPassword: process.env.ADMIN_PASSWORD || '123456',
  // 账号凭证加密密钥(accounts.json 中密码/Cookie/Token 落盘前加密)。
  // 强烈建议显式配置(32 字节以上随机串):本地与服务器必须一致才能互拷数据;
  // 未配置时从 ADMIN_PASSWORD 派生(单环境自洽,但改管理密码会导致旧密文解不开)。
  // 解密的密钥不匹配时写读按明文兜底并告警,不会导致服务崩溃。
  accountSecret: process.env.ACCOUNT_SECRET || '',
  // 账号数据文件路径:本地默认仓库根下的 accounts.json;Docker 内由 ACCOUNTS_FILE 指向挂载目录
  accountsFile: process.env.ACCOUNTS_FILE
    ? path.resolve(process.env.ACCOUNTS_FILE)
    : path.join(__dirname, '..', 'accounts.json'),
  // 智云抓取使用的 Chrome/Chromium；留空时按操作系统常见路径自动发现
  telecomjsChromePath: process.env.TELECOMJS_CHROME_PATH || process.env.PUPPETEER_EXECUTABLE_PATH || '',
  // sub2api 中转站服务地址（容量快照/用户活动快照代理用）。
  // 留空(默认)= 中转站集成整体关闭:容量胶囊、实时调度/今日Token 面板自动隐藏,
  // 对应代理路由返回 404。需中转站具备 weight-snapshot / user-activity-snapshot /
  // user-usage-snapshot 快照端点(sub2api 的 lwsub2api 分支提供)。
  sub2apiBaseUrl,
  sub2apiAccountsUrl,
  sub2apiAdminApiKey,
  relaySubscriptionUsageEnabled: !!sub2apiAccountsUrl && /^adm_sc_[A-Za-z0-9_-]+$/.test(sub2apiAdminApiKey),
  // 允许在内网详情页查看按用户分项的已导入 OpenAI 订阅 ID。默认关闭。
  relayUserUsageIds: (process.env.SUB2API_USER_USAGE_IDS || '').split(',').map(s => s.trim())
    .filter(s => /^[1-9]\d*$/.test(s)).map(Number).filter(Number.isSafeInteger),
  relayUserUsageIdleProbe: process.env.SUB2API_USER_USAGE_IDLE_PROBE === '1',
  // Each entry specifies one confirmed subscription renewal instant, including timezone.
  relayMonthAnchors: Object.fromEntries((process.env.SUB2API_MONTH_ANCHORS || '').split(',')
    .map(s => s.trim().match(/^([1-9]\d*)=(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:Z|[+-]\d\d:\d\d))$/))
    .filter(m => m && Number.isFinite(Date.parse(m[2]))).map(m => [m[1], Date.parse(m[2])])),
  relayDirectUsageIds: (process.env.SUB2API_DIRECT_USAGE_IDS || '').split(',').map(s => s.trim())
    .filter(s => /^[1-9]\d*$/.test(s)).map(Number).filter(Number.isSafeInteger),
  relayDirectChargeRates: positiveAccountValues(process.env.SUB2API_DIRECT_CHARGE_RATES),
  relayMonthlyFees: positiveAccountValues(process.env.SUB2API_MONTHLY_FEES, true),
  relaySubscriptionTelemetryOptIn: process.env.SUB2API_ACCOUNTS_TELEMETRY === '1',
  sub2apiAccountsSnapshotToken: (process.env.SUB2API_ACCOUNTS_SNAPSHOT_TOKEN || '').trim(),
  // 上面地址是否已配置(派生只读标记,供路由 gating 与 /api/features 使用)
  relayEnabled: !!(process.env.SUB2API_BASE_URL || '').trim(),
  // 中转站用户活动快照的 token 门禁（对应中转站 ACTIVITY_SNAPSHOT_TOKEN，未配置则不带）
  relaySnapshotToken: process.env.RELAY_SNAPSHOT_TOKEN || '',
  // 与中转站同名环境变量一致，仅服务端使用，授权立即同步调度计划。
  schedulerSyncToken: process.env.SCHEDULER_SYNC_TOKEN || '',
  // 仅后端访问即梦网桥，使用独立的账号查询凭证。
  jimengBridgeUrl: (process.env.JIMENG_BRIDGE_URL || '').trim(),
  jimengUsageToken: (process.env.JIMENG_USAGE_TOKEN || '').trim(),
  jimengLoginToken: (process.env.JIMENG_LOGIN_TOKEN || '').trim(),
  // ZCode 付费套餐：与 lwsub2api 共用的服务间密钥，不返回前端。
  zcodeBridgeToken: (process.env.ZCODE_BRIDGE_TOKEN || '').trim(),
  zcodeClientVersion: (process.env.ZCODE_CLIENT_VERSION || '3.18.2').trim(),
  // 模型调用页(models.html)的网关地址(OpenAI 兼容入口,含 /v1)。
  // 留空(默认)= 页面禁用并提示未配置;由 /api/features 注入前端
  modelsGatewayUrl: (process.env.MODELS_GATEWAY_URL || '').trim().replace(/\/+$/, ''),
  // 凭证导出接口 /api/credentials 开关(供中转站外部渠道同步登录态)。
  // 接受 1/true/yes;未配置则路由不注册
  credentialsExportEnabled: /^(1|true|yes)$/i.test((process.env.CREDENTIALS_EXPORT || '').trim()),
  // MiniMax 反向代理(/minimax/*)上游地址。留空(默认)= 代理关闭,返回 404
  minimaxProxyUpstream: (process.env.MINIMAX_PROXY_UPSTREAM || '').trim().replace(/\/+$/, ''),
  // 隐私模式(对非管理员在服务端强制脱敏:账号名→别名,负责人/电话/备注与身份字段不外发):
  //   off   = 默认,不强制(隐私开关交给用户自行切换)
  //   full  = 全隐私,内外网访客一律强制
  //   split = 内网无隐私/外网隐私,内网访问维持原状,外网访问强制且不可切换(别名 external/lan-open)
  privacyMode: (function(raw) {
    var v = String(raw || '').trim().toLowerCase();
    if (v === 'full' || v === 'all' || v === '1' || v === 'true') return 'full';
    if (v === 'split' || v === 'external' || v === 'lan-open') return 'split';
    return 'off';
  })(process.env.PRIVACY_MODE),
  // split 模式的外网主机名(逗号分隔,如 lwai.05info.com):请求 Host 命中即判外网。
  // 建议反代同时传 X-Forwarded-For(公网客户端 IP 兜底判定),两者任一命中即外网
  privacyExternalHosts: String(process.env.PRIVACY_EXTERNAL_HOSTS || '')
    .split(',').map(function(s) { return s.trim().toLowerCase(); }).filter(Boolean),
  // 运行环境
  nodeEnv: process.env.NODE_ENV || 'development',
};

// 冻结,避免运行时被意外修改(不可变模式)
Object.freeze(config);

module.exports = config;
