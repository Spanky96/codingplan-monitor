// 订阅详情中的用户用量。原始用户名只保留在当前弹窗，不写入图例缓存或本地存储。
var RELAY_USER_METRICS = { charged: '实际扣费', tokens: 'Token', imageRequests: '生图次数' };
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
  if (metric === 'charged') return relayReportMoney(value);
  return compact ? fmtTokensMB(value) : value.toLocaleString('en-US');
}

// 先分配匿名序号和色板再排序，保证在同一期内切换指标时图、表对应同一用户。
function relayReportStats(report, metric, masked) {
  var other = report.other;
  var station = { charged: 0, tokens: 0, imageRequests: 0, images: 0, requests: 0 };
  var palette = activityPalette();
  var rows = report.users.map(function(user, index) {
    Object.keys(station).forEach(function(field) { station[field] += user[field]; });
    return {
      ...user, name: masked || !user.name ? '用户' + (index + 1) : user.name,
      color: palette[(index + 10) % palette.length]
    };
  });
  // 站外已按中转站费率折算。只合入确有估算的指标，不推算生图次数。
  var totals = { ...station }, outside = null;
  ['charged', 'tokens'].forEach(function(id) {
    if (!other || !Number.isFinite(other[id]) || other[id] <= 0) return;
    if (!outside) outside = { name: RELAY_OUTSIDE_LABEL, color: currentTheme() === 'dark' ? '#ffbc6c' : '#ed8b31' };
    outside[id] = other[id];
    totals[id] += other[id];
  });
  if (outside) rows.push(outside);
  var basis = relayReportBasis(report);
  rows.sort(function(a, b) { return (b[metric] || 0) - (a[metric] || 0); });
  rows.forEach(function(row) {
    // 图表指标切换不改变额度和月费的分摊权重。缺少金额时不能等分。
    row.allocation = '—';
    if (basis && totals.charged && row.charged != null) {
      var value = basis.value * row.charged / totals.charged;
      row.allocation = basis.month ? '≈' + relayReportMoney(value)
        : value > 0 && value < 0.01 ? '<0.01%' : (value ? '≈' : '') + value.toFixed(2) + '%';
    }
    if (!totals[metric] || row[metric] == null) { row.share = '—'; return; }
    var percent = row[metric] * 100 / totals[metric];
    row.share = percent > 0 && percent < 0.1 ? '<0.1%' : percent.toFixed(1) + '%';
  });
  return { rows, chartRows: rows.filter(function(row) { return row[metric] != null; }), station, totals, outside, basis };
}

function relayReportBasis(report) {
  var month = report.cycle === 'month';
  var value = month ? report.monthlyFee : report.quotaUsed;
  if (!Number.isFinite(value) || (month ? value <= 0 : value < 0 || value > 100)) return null;
  return {
    month, value, label: month ? '订阅月费' : '本期已用额度',
    column: month ? (report.period.closed ? '月费分摊' : '月费试算') : '占整期额度',
    display: month ? relayReportMoney(value) : value.toLocaleString('zh-CN', { maximumFractionDigits: 2 }) + '%'
  };
}

function relayReportShareLabel(stats, metric) {
  if (metric === 'tokens') return 'Token 占比';
  if (metric === 'imageRequests') return '生图占比';
  return stats.basis && !stats.basis.month && stats.basis.value > 0 ? '已用中占比' : '扣费占比';
}

function relayReportTable(stats, metric) {
  var keys = Object.keys(RELAY_USER_METRICS);
  var labels = { ...RELAY_USER_METRICS, charged: stats.outside?.charged ? '扣费金额' : '实际扣费', imageRequests: '生图' };
  var share = relayReportShareLabel(stats, metric);
  var basis = stats.basis;
  return '<table aria-label="用户用量"><thead><tr><th>用户</th>'
    + (basis ? '<th>' + basis.column + '</th>' : '')
    + keys.map(function(key) {
      return '<th' + (key === metric ? ' aria-sort="descending"' : '') + '>' + labels[key] + '</th>';
    }).join('') + '<th>' + share + '</th></tr></thead><tbody>'
    + stats.rows.map(function(row) {
      var estimated = row === stats.outside;
      return '<tr' + (estimated ? ' class="ru-estimate"' : '') + '><th scope="row"><i style="background-color:' + row.color + '"></i>' + esc(row.name) + '</th>'
        + (basis ? '<td class="ru-allocation" data-label="' + basis.column + '">' + esc(row.allocation) + '</td>' : '')
        + keys.map(function(key) {
          var prefix = estimated ? (key === 'charged' ? '折合 ' : '≈') : '';
          var value = row[key] == null ? '—' : prefix + relayReportValue(key, row[key]);
          if (key === 'imageRequests' && !estimated) value += ' 次 / ' + row.images.toLocaleString('en-US') + ' 张';
          return '<td data-label="' + labels[key] + '"' + (metric === key ? ' class="ru-active"' : '') + '>' + esc(value) + '</td>';
        }).join('')
        + '<td class="ru-share" data-label="' + share + '">' + esc(row.share) + '</td></tr>';
    }).join('') + '</tbody></table>';
}

function relayReportNotes(data, stats) {
  var other = data.other || {}, basis = stats.basis;
  var weight = stats.outside?.charged ? '站内实扣与站外折算金额' : '站内实际扣费';
  var parts = [];
  if (basis && !stats.totals.charged) parts.push('暂无可用于分摊的扣费金额。');
  else if (basis?.month) {
    parts.push('按' + weight + '占比分摊整月月费。' + (data.period.closed
      ? '分摊金额仅供参考。' : '本期进行中，试算随用量变化，不代表实际扣费。'));
  } else if (basis?.value) {
    parts.push('按' + weight + '占比分摊已用额度。每人的额度消耗均以整期 100% 为基准。');
  } else if (data.cycle !== 'month') {
    parts.push(basis ? '本期官方读数为 0%，暂按扣费展示占比。' : '缺少本期官方额度读数，仅展示扣费占比。');
  }
  if (!stats.outside?.charged) parts.push('暂无站外扣费估算。');
  var note = typeof other.note === 'string' ? other.note.trim() : '';
  return '<p>' + parts.join('') + '</p>'
    + (note ? '<p class="ru-basis"><b>' + RELAY_OUTSIDE_LABEL + '</b>' + esc(note) + '</p>' : '');
}

function relayReportChart(stats, metric, type) {
  var rows = stats.chartRows;
  var total = stats.totals[metric];
  var estimated = stats.outside && stats.outside[metric];
  var basis = metric === 'charged' && stats.basis;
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
        var label = row === stats.outside && metric === 'charged' ? '站外折算' : RELAY_USER_METRICS[metric];
        return esc(row.name) + '<br>' + label + (row === stats.outside ? ' ≈' : ' ') + esc(relayReportValue(metric, row[metric]))
          + '<br>' + relayReportShareLabel(stats, metric) + ' ' + esc(row.share)
          + (basis ? '<br>' + basis.column + ' ' + esc(row.allocation) : '');
      }
    }
  };
  if (type === 'pie') {
    var center = (estimated ? '≈' : '') + relayReportValue(metric, total, true);
    var caption = estimated ? '站外约占 ' + stats.outside.share : '站内' + RELAY_USER_METRICS[metric];
    if (basis && basis.value > 0) {
      center = basis.display;
      caption = basis.month ? '整月月费' : '本期已用额度';
    }
    config.title = {
      text: center, subtext: caption,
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
  var cycle = '', periodId = '', metric = 'charged', type = 'pie';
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
    var stats = relayReportStats(report, metric, masked);
    var totals = stats.totals, outside = stats.outside, basis = stats.basis;
    info.textContent = '站内 ' + report.users.length + ' 人 · ' + totals.requests.toLocaleString('en-US') + ' 次请求 · 截至 '
      + relayReportTime(report.asOf) + '（北京时间）';
    var notices = [];
    if (report.period.inferred) notices.push(cycle === 'month' ? '订阅周期为推算值' : '历史重置时间为推算值');
    if (report.partial) notices.push('本期记录可能不完整');
    var html = notices.length ? '<p class="ru-caution">' + notices.join('，') + '</p>' : '';
    if (!stats.rows.length) {
      result.innerHTML = html + '<p class="ru-message" role="status">'
        + (basis ? basis.label + ' ' + esc(basis.display) + ' · ' : '')
        + '本期暂无站内用量</p>' + relayReportNotes(report, stats);
      return;
    }
    html += '<div class="ru-metrics' + (basis ? ' ru-has-basis' : '') + '" role="group" aria-label="选择占比指标">'
      + (basis ? '<div class="ru-basis-total">' + basis.label + '<strong>' + esc(basis.display)
        + (basis.month ? '' : ' <small>/ 100%</small>') + '</strong>'
        + (basis.month ? '<span>' + (report.period.closed ? '按本期占比分摊' : '按当前占比试算') + '</span>'
          : '<progress max="100" value="' + basis.value + '" aria-label="本期已用额度"></progress>') + '</div>' : '')
      + Object.keys(RELAY_USER_METRICS).map(function(id) {
        var count = id === 'imageRequests' ? ' <small>次 / ' + totals.images.toLocaleString('en-US') + ' 张</small>' : '';
        var estimated = outside && outside[id];
        var label = RELAY_USER_METRICS[id];
        if (estimated) label = id === 'charged' ? '扣费（含站外折算）' : 'Token（含站外估算）';
        return '<button type="button" data-metric="' + id + '" aria-pressed="' + (metric === id) + '">'
          + label
          + '<strong>' + (estimated ? '≈' : '') + esc(relayReportValue(id, totals[id])) + count + '</strong>'
          + (estimated ? '<span>' + (id === 'charged' ? '站内实扣 ' : '站内 ') + esc(relayReportValue(id, stats.station[id])) + '</span>' : '') + '</button>';
      }).join('') + '</div>';
    var title = metric === 'charged' ? '扣费分布' : RELAY_USER_METRICS[metric] + '分布';
    if (metric === 'charged' && type === 'pie' && basis?.value) title = basis.month ? basis.column : '已用额度分布';
    result.innerHTML = html + '<div class="ru-breakdown"><div class="ru-plot"><div class="ru-chart-head">'
      + '<b>' + title + '</b><div class="rc-seg" role="group" aria-label="图表类型">'
      + ['pie', 'bar'].map(function(id) {
        return '<button type="button" data-chart="' + id + '" aria-pressed="' + (type === id) + '"'
          + (type === id ? ' class="active"' : '') + '>' + (id === 'pie' ? '饼图' : '柱状图') + '</button>';
      }).join('') + '</div></div><div class="ru-chart-scroll"><div class="ru-chart" aria-hidden="true"></div></div>'
      + (outside && outside[metric] ? '<div class="ru-legend"><i style="background-color:' + outside.color + '"></i>'
        + RELAY_OUTSIDE_LABEL + '<b>' + relayReportShareLabel(stats, metric) + ' ' + esc(outside.share) + '</b></div>' : '') + '</div>'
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
