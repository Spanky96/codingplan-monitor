const path = require('path');
const express = require('express');
// config 内部会加载 .env,必须在 require('./api') 之前引入,确保 api.js 读到最终配置
const config = require('./config');
const api = require('./api');

const app = express();
const { port, host } = config;

// 前端面板与静态资源(public/index.html,/js/echart/*;public 在仓库根,src 的上一级)
app.use(express.static(path.join(__dirname, '..', 'public')));
// 平台 logo(docs/assets 单一来源:README 引用相对路径,前端经 /logo/* 引用)
app.use('/logo', express.static(path.join(__dirname, '..', 'docs', 'assets')));

// MiniMax 反向代理(同源 /minimax/* → api.minimaxi.com,规避浏览器跨域)
// 必须在 api(app) 之前挂载:代理需读取原始请求流(multipart 上传),不能被 api 的 json 解析消费
require('./minimax-proxy')(app);

// 用量监控 API(路由前缀 /api/...)
api(app);

// 每日自动签到(账号配 checkin_url 才生效;定时器 unref,不影响进程退出)
require('./api/checkin').startCheckinScheduler();
require('./scheduler/service').start();
require('./api/weekly-usage').startMidnightSampling();
// 风控批量巡检(RISK_SWEEP_INTERVAL_MINUTES=0 可关闭;定时器 unref)
require('./api/risk-sweep').start();
// 账号亲和自动分配(AFFINITY_REBALANCE_HOURS=0 可关闭;定时器 unref)
require('./api/affinity').start();

const server = app.listen(port, host, () => {
  console.log('用量监控已启动:');
  console.log('  本机访问:  http://localhost:' + port);
  if (config.adminPassword === '123456') {
    console.log('  ⚠️  正在使用默认密码,请在 .env 中设置 ADMIN_PASSWORD');
  }
  if (config.privacyMode === 'split' && !config.privacyExternalHosts.length) {
    console.log('  ⚠️  PRIVACY_MODE=split 但未配置 PRIVACY_EXTERNAL_HOSTS,外网判定仅剩客户端 IP 兜底;反代若改写 Host 且不带 X-Forwarded-For 时外网可能漏判,建议显式配置外网域名');
  }
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error('端口 ' + port + ' 已被占用,可在 .env 修改 PORT 后重试');
  } else {
    console.error('启动失败:', err.message);
  }
  process.exit(1);
});
