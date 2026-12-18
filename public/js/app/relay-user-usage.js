// 订阅详情中的站内用户用量。原始用户名只保留在当前弹窗，不写入图例缓存或本地存储。
var RELAY_USER_METRICS = { cost: '标价', charged: '实际扣费', tokens: 'Token', imageRequests: '生图次数' };
var RELAY_USER_CYCLES = { seven_day: '7 天重置', five_hour: '5 小时重置', month: '订阅月' };

function relayReportTime(iso) {
  return new Date(iso).toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  });
}

function relayReportMoney(value) {
  if (value > 0 && value < 0.0001) return '<$0.0001';
  return '$' + value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: value < 0.01 ? 4 : 2 });
}

function relayReportValue(metric, value, compact) {
  if (metric === 'cost' || metric === 'charged') return relayReportMoney(value);
  return compact ? fmtTokensMB(value) : value.toLocaleString('en-US');
}

// 先分配匿名序号和色板再排序，保证在同一期内切换指标时图、表对应同一用户。
function relayReportStats(users, metric, masked) {
  var totals = { cost: 0, charged: 0, tokens: 0, imageRequests: 0, images: 0, requests: 0 };
  var palette = activityPalette();
  var rows = users.map(function(user, index) {
    Object.keys(totals).forEach(function(field) { totals[field] += user[field]; });
    return {
      ...user, name: masked || !user.name ? '用户' + (index + 1) : user.name,
      color: palette[(index + 10) % palette.length]
    };
  }).sort(function(a, b) { return b[metric] - a[metric]; });
  rows.forEach(function(row) {
    var percent = totals[metric] ? row[metric] / totals[metric] * 100 : 0;
    row.share = !totals[metric] ? '—' : percent > 0 && percent < 0.1 ? '<0.1%' : percent.toFixed(1) + '%';
  });
  return { rows: rows, totals: totals };
}

function relayReportTable(rows, metric) {
  var keys = Object.keys(RELAY_USER_METRICS);
  var labels = { ...RELAY_USER_METRICS, imageRequests: '生图' };
  var share = labels[metric] + '占比';
  return '<table aria-label="站内用户用量"><thead><tr><th>用户</th>'
    + keys.map(function(key) {
      return '<th' + (key === metric ? ' aria-sort="descending"' : '') + '>' + labels[key] + '</th>';
    }).join('') + '<th>' + share + '</th></tr></thead><tbody>'
    + rows.map(function(row) {
      return '<tr><th scope="row"><i style="background:' + row.color + '"></i>' + esc(row.name) + '</th>'
        + keys.map(function(key) {
          var value = relayReportValue(key, row[key]);
          if (key === 'imageRequests') value += ' 次 / ' + row.images.toLocaleString('en-US') + ' 张';
          return '<td data-label="' + labels[key] + '"' + (metric === key ? ' class="ru-active"' : '') + '>' + esc(value) + '</td>';
        }).join('')
        + '<td class="ru-share" data-label="' + share + '">' + esc(row.share) + '</td></tr>';
    }).join('') + '</tbody></table>';
}

function relayReportNotes(data) {
  var other = data.other;
  var estimate = '观测数据不足，暂无法估算';
  if (other) {
    var points = other.percent.toLocaleString('zh-CN', { maximumFractionDigits: 2 });
    var basis = data.cycle === 'month' ? '本月累计约占单周额度的 ' + points + '%' : '约占本期额度 ' + points + '%';
    estimate = basis + (Number.isFinite(other.cost) ? '，折合标价约 ' + esc(relayReportMoney(other.cost)) : '，暂无法折算金额');
  }
  return '<p><b>其他（站外估算）</b>' + estimate + '。</p>'
    + '<p>占比按站内所选指标计算，生图按调用次数统计。仅将无站内请求时的额度增量用于估算站外消耗，估算值不计入占比。</p>';
}

function relayReportChart(stats, metric, type) {
  var rows = stats.rows;
  var total = stats.totals[metric];
  var ink = relayChartInk('--text', '#22373c'), muted = relayChartInk('--text-soft', '#53676d');
  var surface = relayChartInk('--glass-strong', '#fff');
  var values = rows.map(function(row) {
    return { name: row.name, value: row[metric], itemStyle: { color: row.color } };
  });
  var config = {
    animation: !window.matchMedia('(prefers-reduced-motion: reduce)').matches,
    animationDuration: 230,
    tooltip: {
      trigger: 'item', confine: true, backgroundColor: surface, textStyle: { color: ink, fontSize: 12 },
      extraCssText: 'max-width:95%;white-space:normal;overflow-wrap:anywhere',
      formatter: function(p) {
        var row = rows[p.dataIndex];
        return esc(row.name) + '<br>' + RELAY_USER_METRICS[metric] + ' ' + esc(relayReportValue(metric, row[metric]))
          + ' · ' + esc(row.share);
      }
    }
  };
  if (type === 'pie') {
    config.title = {
      text: relayReportValue(metric, total, true), subtext: '站内' + RELAY_USER_METRICS[metric],
      left: 'center', top: 'center', textStyle: { color: ink, fontSize: 17, fontWeight: 600 },
      subtextStyle: { color: muted, fontSize: 11 }, itemGap: 4
    };
    config.series = [{
      type: 'pie', radius: ['65%', '91%'], label: { show: false }, data: values,
      itemStyle: { borderColor: surface, borderWidth: 2, borderRadius: 4 }, emphasis: { scaleSize: 4 }
    }];
  } else {
    config.grid = { top: 14, right: 4, left: 0, bottom: 0, containLabel: true };
    config.xAxis = {
      type: 'category', data: rows.map(function(row) { return row.name; }),
      axisTick: { show: false }, axisLine: { show: false },
      axisLabel: { interval: 0, color: muted, fontSize: 11, rotate: rows.length > 6 ? 45 : 32, width: 60, overflow: 'truncate' }
    };
    config.yAxis = {
      type: 'value', splitNumber: 4, minInterval: metric === 'imageRequests' ? 1 : 0,
      splitLine: { lineStyle: { color: relayChartInk('--line', '#ddd') } },
      axisLabel: { color: muted, fontSize: 10, formatter: function(v) { return relayReportValue(metric, v, true); } }
    };
    config.series = [{ type: 'bar', data: values, barMaxWidth: 36, itemStyle: { borderRadius: [4, 4, 0, 0] } }];
  }
  return config;
}

function createRelayUserUsageView(key, root) {
  var cycle = '', periodId = '', metric = 'cost', type = 'pie';
  var report = null, chart = null, observer = null, request = 0, loading = false;
  var listVersion = -1, masked, theme, serverMasked = false, available = [];
  var session = captureAdminSession();
  root.innerHTML = '<div class="ru-head"><h3>用户用量</h3><span class="ru-info"></span>'
    + '<button type="button" data-reload>刷新</button></div>'
    + '<div class="ru-filters"><div class="rc-seg" role="group" aria-label="统计周期"></div>'
    + '<select aria-label="选择本期或历史周期（北京时间）" hidden></select></div>'
    + '<div class="ru-result"></div>';
  var info = root.querySelector('.ru-info'), cycles = root.querySelector('.rc-seg');
  var periods = root.querySelector('select'), result = root.querySelector('.ru-result');

  function disposeChart() {
    if (observer) observer.disconnect();
    if (chart) chart.dispose();
    observer = chart = null;
  }

  function renderControls() {
    cycles.innerHTML = Object.keys(RELAY_USER_CYCLES).filter(function(id) {
      return available.includes(id);
    }).map(function(id) {
      return '<button type="button" data-cycle="' + id + '" aria-pressed="' + (cycle === id) + '"'
        + (cycle === id ? ' class="active"' : '') + '>' + RELAY_USER_CYCLES[id] + '</button>';
    }).join('');
    periods.hidden = !report || !report.periods.length;
    if (!report) return;
    periods.innerHTML = report.periods.map(function(p) {
      var start = relayReportTime(p.start), end = relayReportTime(p.end);
      if (end.slice(0, 5) === start.slice(0, 5)) end = end.slice(5);
      var label = start + ' – ' + end + (p.closed ? ' · 已截止' : ' · 进行中');
      return '<option value="' + esc(p.id) + '"' + (p.closed ? ' data-closed="1"' : '')
        + (p.id === report.period.id ? ' selected' : '') + '>' + label + '</option>';
    }).join('');
  }

  function render() {
    disposeChart();
    masked = _privacyMode || _privacyForced || serverMasked;
    theme = currentTheme();
    var stats = relayReportStats(report.users, metric, masked);
    var rows = stats.rows, totals = stats.totals;
    info.textContent = '站内 ' + rows.length + ' 人 · ' + totals.requests.toLocaleString('en-US') + ' 次请求 · 截至 '
      + relayReportTime(report.asOf) + '（北京时间）';
    var notices = [];
    if (report.period.inferred) notices.push(cycle === 'month' ? '订阅周期为推算值' : '历史重置时间为推算值');
    if (report.partial) notices.push('本期记录可能不完整');
    var html = notices.length ? '<p class="ru-caution">' + notices.join('，') + '</p>' : '';
    if (!rows.length) {
      result.innerHTML = html + '<p class="ru-message" role="status">本期暂无站内用量</p>' + relayReportNotes(report);
      return;
    }
    html += '<div class="ru-metrics" role="group" aria-label="选择占比指标">'
      + Object.keys(RELAY_USER_METRICS).map(function(id) {
        var count = id === 'imageRequests' ? ' <small>次 / ' + totals.images.toLocaleString('en-US') + ' 张</small>' : '';
        return '<button type="button" data-metric="' + id + '" aria-pressed="' + (metric === id) + '">'
          + RELAY_USER_METRICS[id] + '<strong>' + esc(relayReportValue(id, totals[id])) + count + '</strong></button>';
      }).join('') + '</div>';
    result.innerHTML = html + '<div class="ru-breakdown"><div class="ru-plot"><div class="ru-chart-head">'
      + '<b>' + RELAY_USER_METRICS[metric] + '分布</b><div class="rc-seg" role="group" aria-label="图表类型">'
      + ['pie', 'bar'].map(function(id) {
        return '<button type="button" data-chart="' + id + '" aria-pressed="' + (type === id) + '"'
          + (type === id ? ' class="active"' : '') + '>' + (id === 'pie' ? '饼图' : '柱状图') + '</button>';
      }).join('') + '</div></div><div class="ru-chart-scroll"><div class="ru-chart" aria-hidden="true"></div></div></div>'
      + '<div class="ru-table">' + relayReportTable(rows, metric) + '</div></div>' + relayReportNotes(report);
    var box = result.querySelector('.ru-chart');
    if (!totals[metric]) {
      box.textContent = '本期无' + RELAY_USER_METRICS[metric];
      return;
    }
    if (type === 'bar') box.style.minWidth = rows.length * 26 + 50 + 'px';
    chart = echarts.init(box);
    chart.setOption(relayReportChart(stats, metric, type));
    observer = new ResizeObserver(function() { if (chart) chart.resize(); });
    observer.observe(box);
  }

  async function load(background) {
    var version = ++request;
    listVersion = relayUsageRequest;
    loading = true;
    root.setAttribute('aria-busy', 'true');
    root.querySelector('[data-reload]').disabled = true;
    if (!background) {
      report = null;
      disposeChart();
      info.textContent = '';
      result.innerHTML = '<p class="ru-message" role="status">正在加载用户用量…</p>';
    }
    var query = new URLSearchParams();
    if (cycle) query.set('cycle', cycle);
    if (periodId) query.set('period', periodId);
    function current() {
      return version === request && relayDetailKey === key && isCurrentAdminSession(session) && root.isConnected;
    }
    try {
      var path = '/' + encodeURIComponent(key) + '/user-usage' + (cycle ? '?' + query : '');
      var response = await fetchRelayDashboard(path, {}, readRelayResponse);
      if (!current()) return;
      if (response.status === 401 && isAdmin()) { logoutAdmin(); return; }
      var data = response.data;
      if (!response.ok || !data || !Array.isArray(data.users) || !Array.isArray(data.cycles)
        || !Array.isArray(data.periods) || !data.period) throw new Error('No user usage');
      report = data;
      cycle = data.cycle;
      available = data.cycles;
      renderControls();
      render();
    } catch (error) {
      if (!current()) return;
      disposeChart();
      report = null;
      info.textContent = '';
      result.innerHTML = '<p class="ru-message" role="status">暂时无法读取这期用量，请稍后重试。'
        + '<button type="button" data-reload>重试</button></p>';
    } finally {
      if (current()) {
        root.setAttribute('aria-busy', 'false');
        root.querySelector('[data-reload]').disabled = false;
        loading = false;
      }
    }
  }

  root.addEventListener('click', function(event) {
    var button = event.target.closest('button');
    if (!button || button.getAttribute('aria-pressed') === 'true') return;
    var action = button.dataset;
    if (action.reload !== undefined) { load(!!report); return; }
    if (action.cycle) {
      cycle = action.cycle;
      periodId = '';
      load(false);
      renderControls();
      return;
    }
    if (!report) return;
    if (action.metric) metric = action.metric;
    if (action.chart) type = action.chart;
    render();
    result.querySelector('[aria-pressed="true"][' + (action.metric ? 'data-metric' : 'data-chart') + ']').focus({ preventScroll: true });
  });
  periods.addEventListener('change', function() {
    // 进行中的选项始终跟随下一次重置，主动选择的历史期保持固定。
    periodId = periods.selectedOptions[0].dataset.closed ? periods.value : '';
    load(false);
  });

  return {
    sync: function(privacyMasked) {
      if (privacyMasked !== undefined) serverMasked = privacyMasked;
      if (report && (masked !== (_privacyMode || _privacyForced || serverMasked) || theme !== currentTheme())) render();
      if (request === 0 || (!relayUsagePending && !loading && relayUsageRequest !== listVersion)) load(!!report);
    },
    destroy: function() {
      request++;
      report = null;
      disposeChart();
      root.innerHTML = '';
    }
  };
}
