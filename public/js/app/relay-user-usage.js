// 订阅详情中的用户用量。原始用户名只保留在当前弹窗，不写入图例缓存或本地存储。
var RELAY_USER_METRICS = { cost: '标价', charged: '实际扣费', tokens: 'Token', imageRequests: '生图次数' };
var RELAY_USER_CYCLES = { seven_day: '7 天重置', five_hour: '5 小时重置', month: '订阅月' };
var RELAY_OUTSIDE_LABEL = '其他（站外估算）';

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
function relayReportStats(users, metric, masked, other) {
  var station = { cost: 0, charged: 0, tokens: 0, imageRequests: 0, images: 0, requests: 0 };
  var palette = activityPalette();
  var rows = users.map(function(user, index) {
    Object.keys(station).forEach(function(field) { station[field] += user[field]; });
    return {
      ...user, name: masked || !user.name ? '用户' + (index + 1) : user.name,
      color: palette[(index + 10) % palette.length]
    };
  });
  // 只合入可折算的指标。没有站外实扣或生图记录，空缺不能显示成零。
  var totals = { ...station }, outside = null;
  ['cost', 'tokens'].forEach(function(id) {
    if (!other || !Number.isFinite(other[id]) || other[id] <= 0) return;
    if (!outside) outside = { name: RELAY_OUTSIDE_LABEL, color: currentTheme() === 'dark' ? '#ffbc6c' : '#ed8b31' };
    outside[id] = other[id];
    totals[id] += other[id];
  });
  if (outside) rows.push(outside);
  rows.sort(function(a, b) { return (b[metric] || 0) - (a[metric] || 0); });
  rows.forEach(function(row) {
    if (!totals[metric] || row[metric] == null) { row.share = '—'; return; }
    var percent = row[metric] / totals[metric] * 100;
    row.share = percent > 0 && percent < 0.1 ? '<0.1%' : percent.toFixed(1) + '%';
  });
  return { rows, chartRows: rows.filter(function(row) { return row[metric] != null; }), station, totals, outside };
}

function relayReportTable(stats, metric) {
  var keys = Object.keys(RELAY_USER_METRICS);
  var labels = { ...RELAY_USER_METRICS, imageRequests: '生图' };
  var share = labels[metric] + '占比';
  return '<table aria-label="用户用量"><thead><tr><th>用户</th>'
    + keys.map(function(key) {
      return '<th' + (key === metric ? ' aria-sort="descending"' : '') + '>' + labels[key] + '</th>';
    }).join('') + '<th>' + share + '</th></tr></thead><tbody>'
    + stats.rows.map(function(row) {
      var estimated = row === stats.outside;
      return '<tr' + (estimated ? ' class="ru-estimate"' : '') + '><th scope="row"><i style="background-color:' + row.color + '"></i>' + esc(row.name) + '</th>'
        + keys.map(function(key) {
          var value = row[key] == null ? '—' : (estimated ? '≈' : '') + relayReportValue(key, row[key]);
          if (key === 'imageRequests' && !estimated) value += ' 次 / ' + row.images.toLocaleString('en-US') + ' 张';
          return '<td data-label="' + labels[key] + '"' + (metric === key ? ' class="ru-active"' : '') + '>' + esc(value) + '</td>';
        }).join('')
        + '<td class="ru-share" data-label="' + share + '">' + esc(row.share) + '</td></tr>';
    }).join('') + '</tbody></table>';
}

function relayReportNotes(data, stats) {
  var other = data.other || {}, outside = stats.outside;
  var parts = [];
  if (Number.isFinite(other.percent)) {
    var points = other.percent.toLocaleString('zh-CN', { maximumFractionDigits: 2 });
    parts.push(data.cycle === 'month' ? '本月累计约占单周额度的 ' + points + '%' : '约占本期额度 ' + points + '%');
  }
  if (!outside && !parts.length) parts.push('观测数据不足，暂无法估算');
  else if (!outside || !outside.cost) parts.push('暂无法折算金额');
  if (outside) {
    var metrics = outside.cost ? (outside.tokens ? '标价和 Token ' : '标价') : 'Token ';
    parts.push(metrics + '的合计和占比含站外估算，其余指标只计站内');
  }
  var note = typeof other.note === 'string' ? other.note.trim() : '';
  return '<p><b>' + RELAY_OUTSIDE_LABEL + '</b>' + parts.join('。') + '。</p>'
    + (note ? '<p class="ru-basis">' + esc(note) + '</p>' : '')
    + '<p>生图占比按站内调用次数计算。</p>';
}

function relayReportChart(stats, metric, type) {
  var rows = stats.chartRows;
  var total = stats.totals[metric];
  var estimated = stats.outside && stats.outside[metric];
  var ink = relayChartInk('--text', '#22373c'), muted = relayChartInk('--text-soft', '#53676d');
  var surface = relayChartInk('--glass-strong', '#fff');
  var values = rows.map(function(row) {
    var itemStyle = { color: row.color };
    if (row === stats.outside) {
      itemStyle.decal = { color: 'rgba(255,255,255,.35)', dashArrayX: [1, 0], dashArrayY: [2, 4], rotation: -Math.PI / 4 };
    }
    return { name: row.name, value: row[metric], itemStyle: itemStyle };
  });
  var config = {
    animation: !window.matchMedia('(prefers-reduced-motion: reduce)').matches,
    animationDuration: 230,
    tooltip: {
      trigger: 'item', confine: true, backgroundColor: surface, textStyle: { color: ink, fontSize: 12 },
      extraCssText: 'max-width:95%;white-space:normal;overflow-wrap:anywhere',
      formatter: function(p) {
        var row = rows[p.dataIndex];
        return esc(row.name) + '<br>' + RELAY_USER_METRICS[metric] + (row === stats.outside ? ' ≈' : ' ') + esc(relayReportValue(metric, row[metric]))
          + ' · ' + esc(row.share);
      }
    }
  };
  if (type === 'pie') {
    var center = (estimated ? '≈' : '') + relayReportValue(metric, total, true);
    config.title = {
      text: center, subtext: estimated ? '站外约占 ' + stats.outside.share : '站内' + RELAY_USER_METRICS[metric],
      left: 'center', top: 'center', textStyle: { color: ink, fontSize: center.length > 9 ? 14 : 17, fontWeight: 600 },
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
    var stats = relayReportStats(report.users, metric, masked, report.other);
    var totals = stats.totals, outside = stats.outside;
    info.textContent = '站内 ' + report.users.length + ' 人 · ' + totals.requests.toLocaleString('en-US') + ' 次请求 · 截至 '
      + relayReportTime(report.asOf) + '（北京时间）';
    var notices = [];
    if (report.period.inferred) notices.push(cycle === 'month' ? '订阅周期为推算值' : '历史重置时间为推算值');
    if (report.partial) notices.push('本期记录可能不完整');
    var html = notices.length ? '<p class="ru-caution">' + notices.join('，') + '</p>' : '';
    if (!stats.rows.length) {
      result.innerHTML = html + '<p class="ru-message" role="status">本期暂无站内用量</p>' + relayReportNotes(report, stats);
      return;
    }
    html += '<div class="ru-metrics" role="group" aria-label="选择占比指标">'
      + Object.keys(RELAY_USER_METRICS).map(function(id) {
        var count = id === 'imageRequests' ? ' <small>次 / ' + totals.images.toLocaleString('en-US') + ' 张</small>' : '';
        var estimated = outside && outside[id];
        return '<button type="button" data-metric="' + id + '" aria-pressed="' + (metric === id) + '">'
          + RELAY_USER_METRICS[id] + (estimated ? '（含站外估算）' : '')
          + '<strong>' + (estimated ? '≈' : '') + esc(relayReportValue(id, totals[id])) + count + '</strong>'
          + (estimated ? '<span>站内 ' + esc(relayReportValue(id, stats.station[id])) + '</span>' : '') + '</button>';
      }).join('') + '</div>';
    result.innerHTML = html + '<div class="ru-breakdown"><div class="ru-plot"><div class="ru-chart-head">'
      + '<b>' + RELAY_USER_METRICS[metric] + '分布</b><div class="rc-seg" role="group" aria-label="图表类型">'
      + ['pie', 'bar'].map(function(id) {
        return '<button type="button" data-chart="' + id + '" aria-pressed="' + (type === id) + '"'
          + (type === id ? ' class="active"' : '') + '>' + (id === 'pie' ? '饼图' : '柱状图') + '</button>';
      }).join('') + '</div></div><div class="ru-chart-scroll"><div class="ru-chart" aria-hidden="true"></div></div>'
      + (outside && outside[metric] ? '<div class="ru-legend"><i style="background-color:' + outside.color + '"></i>'
        + RELAY_OUTSIDE_LABEL + '<b>≈' + esc(relayReportValue(metric, outside[metric])) + '</b></div>' : '') + '</div>'
      + '<div class="ru-table">' + relayReportTable(stats, metric) + '</div></div>' + relayReportNotes(report, stats);
    var box = result.querySelector('.ru-chart');
    if (!totals[metric]) {
      box.textContent = '本期无' + RELAY_USER_METRICS[metric];
      return;
    }
    if (type === 'bar') box.style.minWidth = stats.chartRows.length * 26 + 50 + 'px';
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
