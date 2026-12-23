// 订阅详情中的用户用量。原始用户名只保留在当前弹窗，不写入图例缓存或本地存储。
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

function relayReportTokens(value) {
  var billion = value >= 1e9;
  var amount = value / (billion ? 1e9 : 1e6);
  return amount.toLocaleString('en-US', { maximumFractionDigits: amount < 0.01 ? 6 : amount < 1 ? 3 : 2 })
    + (billion ? 'B' : 'M');
}

// 管理员配置的合并规则：命中成员的数值求和，显示名取配置的 showname。
// 仅管理员收到规则，访客报表已由服务端合并。成员名单只供管理员非隐私视图悬浮查看。
function relayApplyUserMerges(rows, merges) {
  if (!Array.isArray(merges)) return rows;
  for (const merge of merges) {
    if (!merge || !Array.isArray(merge.users) || !merge.users.length || !merge.showname) continue;
    let merged = null;
    const members = [];
    rows = rows.reduce(function(acc, row) {
      if (!merge.users.includes(row.name)) { acc.push(row); return acc; }
      members.push(row.name);
      if (!merged) merged = { ...row, name: merge.showname };
      else ['cost', 'charged', 'tokens', 'images', 'imageRequests', 'requests'].forEach(function(field) {
        if (row[field] != null) merged[field] = (merged[field] || 0) + row[field];
      });
      return acc;
    }, []);
    if (merged) { merged.mergedFrom = members.length > 1 ? members.join('、') : null; rows.push(merged); }
  }
  return rows;
}

// 所有视图使用相同的扣费权重。分配匿名序号后再排序，切换视图不改变用户身份。
// keepRaw: 管理员「拆开」视图——照常显示真实名，但跳过合并规则看原始成员。
function relayReportStats(report, masked, keepRaw) {
  var other = report.other;
  var station = { charged: 0, tokens: 0, imageRequests: 0, images: 0, requests: 0 };
  var palette = activityPalette();
  var rows = report.users.map(function(user, index) {
    Object.keys(station).forEach(function(field) { station[field] += user[field] ?? 0; });
    return {
      ...user, mergedFrom: null, name: user.name || '用户' + (index + 1),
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
  if (!keepRaw && Array.isArray(report.userMerges)) rows = relayApplyUserMerges(rows, report.userMerges);
  // 先匹配规则再脱敏，避免隐私模式意外重新拆出各成员。
  if (masked) rows.forEach(function(row, index) {
    if (row !== outside) row.name = '用户' + (index + 1);
    row.mergedFrom = null;
  });
  var basis = relayReportBasis(report);
  rows.sort(function(a, b) { return (b.charged || 0) - (a.charged || 0); });
  rows.forEach(function(row) {
    row.percent = totals.charged && row.charged != null ? row.charged * 100 / totals.charged : null;
    row.share = row.percent == null ? '—' : row.percent > 0 && row.percent < 0.01 ? '<0.01%'
      : row.percent.toFixed(row.percent > 0 && row.percent < 1 ? 2 : 1) + '%';
    row.allocation = '—';
    if (basis && row.percent != null) {
      var value = basis.value * row.charged / totals.charged;
      row.allocation = basis.month ? relayReportMoney(value)
        : value > 0 && value < 0.01 ? '<0.01%' : value.toFixed(2) + '%';
    }
  });
  return { rows, chartRows: rows.filter(function(row) { return row.charged > 0; }), station, totals, outside, basis,
    includesOutside: report.includesOutside === true };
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

// 表格和饼图浮层共用明细字段，缺失的站外记录保留为空。
function relayReportFields(stats) {
  return [
    ...(stats.basis ? [{ label: stats.basis.column, value: function(row) { return row.allocation; } }] : []),
    { label: stats.includesOutside || stats.outside?.charged ? '扣费金额' : '实际扣费', value: function(row) {
      return row.charged == null ? '—' : (row === stats.outside ? '折合 ' : '') + relayReportMoney(row.charged);
    } },
    { label: 'Token', value: function(row) { return row.tokens == null ? '—' : relayReportTokens(row.tokens); } },
    { label: '生图', value: function(row) {
      return row.imageRequests == null || row.images == null ? '—' : row.imageRequests.toLocaleString('en-US') + ' 次 / ' + row.images.toLocaleString('en-US') + ' 张';
    } }
  ];
}

function relayReportTable(stats) {
  var fields = relayReportFields(stats);
  return '<div class="ru-table"><table aria-label="用户用量"><thead><tr><th aria-sort="descending">扣费占比</th><th>用户</th>'
    + fields.map(function(field) { return '<th>' + field.label + '</th>'; }).join('') + '</tr></thead><tbody>'
    + stats.rows.map(function(row) {
      var estimate = row === stats.outside ? ' class="ru-estimate"' : '';
      var fill = row.percent ? '<i style="background-color:' + row.color + ';width:' + row.percent + '%"></i>' : '';
      var tag = row.mergedFrom ? '<span class="ru-merge-tag" title="合并自: ' + esc(row.mergedFrom) + '">合</span>' : '';
      return '<tr' + estimate + '><td class="ru-share"><div><div class="ru-track">' + fill + '</div><b>' + esc(row.share) + '</b></div></td>'
        + '<th scope="row">' + esc(row.name) + tag + '</th>'
        + fields.map(function(field) {
          return '<td data-label="' + field.label + '">' + esc(field.value(row)) + '</td>';
        }).join('') + '</tr>';
    }).join('') + '</tbody></table></div>';
}

// 让排序中间的分界线朝上，把集中到一起的小扇区分到图的两侧。
// 标签使用可换行的 HTML，按扇区中线的高度排序，避免压在一起或被画布裁切。
function relayPieLayout(stats) {
  var rows = stats.chartRows, total = stats.totals.charged;
  var split = Math.floor(rows.length / 2);
  var start = rows.length === 1 ? -0.25 : -rows.slice(0, split).reduce(function(sum, row) { return sum + row.charged; }, 0) / total;
  var offset = start;
  var labels = rows.map(function(row, index) {
    var span = row.charged / total;
    var angle = (offset + span / 2) * 2 * Math.PI;
    offset += span;
    return { row, index, x: Math.sin(angle), y: -Math.cos(angle) };
  });
  return { startAngle: 90 - start * 360, labels };
}

function relayPieMarkup(stats, layout) {
  function group(left) {
    return '<div class="ru-labels">' + layout.labels.filter(function(p) { return (p.x < 0) === left; })
      .sort(function(a, b) { return a.y - b.y; }).map(function(p) {
        var merged = p.row.mergedFrom ? ' title="合并自: ' + esc(p.row.mergedFrom) + '"' : '';
        return '<button type="button" class="ru-slice' + (p.row === stats.outside ? ' ru-estimate' : '') + '" data-slice="' + p.index
          + '" style="--slice-color:' + p.row.color + ';--slice-order:' + (p.index + 1) + '"' + merged + '>'
          + '<i></i><span>' + esc(p.row.name) + '</span><b>' + esc(p.row.share) + '</b></button>';
      }).join('') + '</div>';
  }
  return '<div class="ru-pie' + (layout.labels.length > 18 ? ' ru-stacked' : '') + '">'
    + '<div class="ru-chart"></div><svg class="ru-lines" aria-hidden="true"></svg>' + group(true) + group(false) + '</div>';
}

function relayPieConnect(pie, box, layout) {
  var lines = pie.querySelector('.ru-lines');
  if (!lines.clientWidth) return;
  var x = box.offsetLeft + box.clientWidth / 2, y = box.offsetTop + box.clientHeight / 2;
  var radius = Math.min(box.clientWidth, box.clientHeight) * 0.46;
  lines.innerHTML = layout.labels.map(function(p) {
    var label = pie.querySelector('[data-slice="' + p.index + '"]');
    var side = p.x < 0 ? -1 : 1;
    var tx = label.offsetLeft + (side < 0 ? label.offsetWidth + 4 : -4), ty = label.offsetTop + label.offsetHeight / 2;
    var sx = x + radius * p.x, sy = y + radius * p.y;
    return '<polyline points="' + sx + ',' + sy + ' ' + (x + side * (radius + 4)) + ',' + sy + ' ' + tx + ',' + ty
      + '" stroke="' + p.row.color + '"/>';
  }).join('');
}

function relayReportFieldValues(stats, row) {
  return relayReportFields(stats).map(function(field) {
    return '<span>' + field.label + '<b>' + esc(field.value(row)) + '</b></span>';
  }).join('');
}

function relayReportChart(stats, layout) {
  var rows = stats.chartRows, basis = stats.basis;
  var ink = relayChartInk('--text', '#22373c'), muted = relayChartInk('--text-soft', '#53676d');
  var surface = relayChartInk('--glass-strong', '#fff');
  var center = basis ? basis.display : relayReportMoney(stats.totals.charged);
  return {
    animation: !window.matchMedia('(prefers-reduced-motion: reduce)').matches,
    animationDuration: 230,
    title: {
      text: center, subtext: basis ? basis.label : '扣费合计', left: 'center', top: 'center',
      textStyle: { color: ink, fontSize: center.length > 9 ? 16 : 23, fontWeight: 650 },
      subtextStyle: { color: muted, fontSize: 12 }, itemGap: 5
    },
    tooltip: {
      trigger: 'item', confine: true, backgroundColor: surface, textStyle: { color: ink, fontSize: 12 },
      extraCssText: 'max-width:95%;white-space:normal;overflow-wrap:anywhere',
      formatter: function(p) {
        var row = rows[p.dataIndex];
        return '<div class="ru-tip"><b>' + esc(row.name) + '</b><span>扣费占比<b>' + esc(row.share) + '</b></span>'
          + relayReportFieldValues(stats, row) + '</div>';
      }
    },
    series: [{
      type: 'pie', radius: ['52%', '92%'], startAngle: layout.startAngle, label: { show: false },
      itemStyle: { borderColor: surface, borderWidth: 1.5, borderRadius: 3 }, emphasis: { scaleSize: 4 },
      data: rows.map(function(row) {
        var itemStyle = { color: row.color };
        if (row === stats.outside) {
          itemStyle.decal = { color: 'rgba(255,255,255,.35)', dashArrayX: [1, 0], dashArrayY: [2, 4], rotation: -Math.PI / 4 };
        }
        return { name: row.name, value: row.charged, itemStyle };
      })
    }]
  };
}

function relayReportSummary(stats) {
  var totals = stats.totals, outside = stats.outside, basis = stats.basis;
  return '<div class="ru-metrics' + (basis ? ' ru-has-basis' : '') + '">'
    + (basis ? '<div>' + basis.label + '<strong>' + esc(basis.display)
      + (basis.month ? '' : ' <small>/ 100%</small>') + '</strong></div>' : '')
    + (stats.includesOutside ? '<div>' : '<div title="站内实扣 ' + esc(relayReportMoney(stats.station.charged)) + '">')
    + (stats.includesOutside || outside?.charged ? '扣费（含站外折算）' : '实际扣费') + '<strong>' + esc(relayReportMoney(totals.charged)) + '</strong></div>'
    + (stats.includesOutside ? '<div>' : '<div title="站内 ' + relayReportTokens(stats.station.tokens) + '">')
    + 'Token' + (stats.includesOutside || outside?.tokens ? '（含站外估算）' : '')
    + '<strong>' + relayReportTokens(totals.tokens) + '</strong></div>'
    + '<div>生图次数<strong>' + totals.imageRequests.toLocaleString('en-US') + ' <small>次 / '
    + totals.images.toLocaleString('en-US') + ' 张</small></strong></div></div>';
}

function createRelayUserUsageView(key, root) {
  var cycle = '', periodId = '', type = 'pie';
  var report = null, chart = null, observer = null, request = 0, loading = false;
  var listVersion = -1, masked, theme, serverMasked = false, available = [];
  var split = false;   // 管理员的「拆开」视图:临时跳过合并规则看原始明细
  var session = captureAdminSession();
  root.innerHTML = '<div class="ru-head"><h3>用户用量</h3><span class="ru-info"></span>'
    + '<span class="ru-actions">'
    + (isAdmin() ? '<button type="button" data-split aria-pressed="false" hidden>拆开</button>'
      + '<button type="button" data-merges hidden title="配置用户合并展示（管理员）">合并用户</button>' : '')
    + '<button type="button" data-reload>刷新</button></span></div>'
    + '<div class="ru-filters"><div class="rc-seg" role="group" aria-label="统计周期"></div>'
    + '<select aria-label="选择本期或历史周期（北京时间）" hidden></select></div>'
    + '<div class="ru-result"></div>';
  var info = root.querySelector('.ru-info'), cycles = root.querySelector('.rc-seg');
  var periods = root.querySelector('select'), result = root.querySelector('.ru-result');
  var splitBtn = root.querySelector('[data-split]'), mergeBtn = root.querySelector('[data-merges]');

  function canEditMerges() {
    return isAdmin() && isCurrentAdminSession(session) && !masked && Array.isArray(report?.userMerges);
  }

  function syncMergeControls() {
    if (!mergeBtn || !splitBtn) return;
    mergeBtn.hidden = !canEditMerges();
    splitBtn.hidden = mergeBtn.hidden || !report.userMerges.length;
    if (splitBtn.hidden) split = false;
    splitBtn.setAttribute('aria-pressed', String(split));
    splitBtn.textContent = split ? '合并' : '拆开';
    splitBtn.title = split ? '恢复按合并规则展示' : '临时拆开合并组，查看原始成员明细（管理员）';
    if (mergeBtn.hidden && _ruMergeKey === key) closeRelayUserMerges();
  }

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
    periods.title = report.period.inferred ? '周期时间为推算值' : report.partial ? '本期记录可能不完整' : '北京时间';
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
    syncMergeControls();
    var stats = relayReportStats(report, masked, split);
    info.textContent = (stats.includesOutside ? '共 ' + report.users.length + ' 项' : '站内 ' + report.users.length + (isAdmin() ? ' 人' : ' 项'))
      + ' · ' + stats.totals.requests.toLocaleString('en-US') + ' 次请求 · 截至 '
      + relayReportTime(report.asOf) + '（北京时间）';
    var title = '扣费占比' + (stats.basis?.month ? ' · ' + stats.basis.column : '');
    var head = '<div class="ru-chart-head"><b>' + title + '</b><div class="rc-seg" role="group" aria-label="图表类型">'
      + ['pie', 'bar'].map(function(id) {
        return '<button type="button" data-chart="' + id + '" aria-pressed="' + (type === id) + '"'
          + (type === id ? ' class="active"' : '') + '>' + (id === 'pie' ? '饼图' : '柱状图') + '</button>';
      }).join('') + '</div></div>';
    var html = relayReportSummary(stats) + head;
    if (!stats.rows.length || (type === 'pie' && !stats.chartRows.length)) {
      result.innerHTML = html + '<p class="ru-message" role="status">' + (stats.rows.length ? '本期暂无扣费记录' : '本期暂无用量') + '</p>';
      return;
    }
    if (type === 'bar') {
      result.innerHTML = html + relayReportTable(stats);
      return;
    }
    var layout = relayPieLayout(stats);
    result.innerHTML = html + relayPieMarkup(stats, layout);
    var pie = result.querySelector('.ru-pie'), box = result.querySelector('.ru-chart');
    chart = echarts.init(box);
    chart.setOption(relayReportChart(stats, layout));
    // 极小切片也可通过标签悬浮、键盘聚焦或触摸查看完整明细。
    pie.querySelectorAll('[data-slice]').forEach(function(label) {
      var index = Number(label.dataset.slice);
      function show(event) {
        if (!chart) return;
        var stacked = !pie.querySelector('.ru-lines').clientWidth;
        if (stacked && event.type === 'mouseenter') return;
        chart.dispatchAction({ type: 'highlight', seriesIndex: 0, dataIndex: index });
        if (stacked) {
          // 点击图下方的标签时，图本身可能已滚出屏幕。
          pie.querySelector('.ru-inline-tip')?.remove();
          label.insertAdjacentHTML('beforeend', '<span class="ru-inline-tip">' + relayReportFieldValues(stats, stats.chartRows[index]) + '</span>');
          label.scrollIntoView({ block: 'nearest' });
        } else {
          chart.dispatchAction({ type: 'showTip', seriesIndex: 0, dataIndex: index });
        }
      }
      function hide(event) {
        if (!chart || (event.type === 'mouseleave' && label.querySelector('.ru-inline-tip'))) return;
        label.querySelector('.ru-inline-tip')?.remove();
        chart.dispatchAction({ type: 'downplay', seriesIndex: 0, dataIndex: index });
        chart.dispatchAction({ type: 'hideTip' });
      }
      label.addEventListener('mouseenter', show);
      label.addEventListener('focus', show);
      label.addEventListener('click', show);
      label.addEventListener('mouseleave', hide);
      label.addEventListener('blur', hide);
    });
    observer = new ResizeObserver(function() {
      if (!chart || !box.isConnected) return;
      chart.resize();
      relayPieConnect(pie, box, layout);
    });
    observer.observe(pie);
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
      syncMergeControls();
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
      // 访客只接收已合并报表，拒绝在访客视图中渲染管理员响应。
      if (!isAdmin() && Array.isArray(data.userMerges)) throw new Error('Unexpected admin report');
      report = data;
      cycle = data.cycle;
      available = data.cycles;
      renderControls();
      render();
    } catch (error) {
      if (!current()) return;
      disposeChart();
      report = null;
      syncMergeControls();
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
    if (!button) return;
    var action = button.dataset;
    if (action.split !== undefined) {   // 开关按钮:允许重复点击切换合并/拆开
      if (!canEditMerges() || !report.userMerges.length) return;
      split = !split;
      render();
      return;
    }
    if (button.getAttribute('aria-pressed') === 'true') return;
    if (action.reload !== undefined) { load(!!report); return; }
    if (action.merges !== undefined) {
      if (canEditMerges()) openRelayUserMerges(key, report.userMerges);
      return;
    }
    if (action.cycle) {
      cycle = action.cycle;
      periodId = '';
      load(false);
      renderControls();
      return;
    }
    if (!report || !action.chart) return;
    type = action.chart;
    render();
    result.querySelector('[aria-pressed="true"][data-chart]').focus({ preventScroll: true });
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
    reload: function() { load(false); },
    destroy: function() {
      request++;
      report = null;
      if (_ruMergeKey === key) closeRelayUserMerges();
      disposeChart();
      root.innerHTML = '';
    }
  };
}

// ============ 用户合并配置(管理员)============
// 配置随订阅落盘(服务端),编辑器一行一条:显示名 = 用户A, 用户B, ...
// 空内容 = 清空全部合并;配置保存后当前视图立即按新规则重载。
var _ruMergeKey = null;

function relayMergeLinesToConfig(text) {
  return String(text || '').split('\n').map(function(line) { return line.trim(); }).filter(Boolean)
    .map(function(line) {
      var eq = line.indexOf('=');
      if (eq <= 0) return null;
      var showname = line.slice(0, eq).trim();
      var users = line.slice(eq + 1).split(/[,，]/).map(function(name) { return name.trim(); }).filter(Boolean);
      if (!showname || !users.length) return null;
      return { users: users, showname: showname };
    }).filter(Boolean);
}

function relayMergeConfigToLines(merges) {
  return (merges || []).map(function(merge) { return merge.showname + ' = ' + merge.users.join(', '); }).join('\n');
}

function openRelayUserMerges(key, merges) {
  if (!isAdmin() || relayDetailKey !== key || !Array.isArray(merges)) return;
  _ruMergeKey = key;
  document.getElementById('ruMergeInput').value = relayMergeConfigToLines(merges);
  document.getElementById('ruMergeOverlay').classList.add('active');
}

function closeRelayUserMerges() {
  _ruMergeKey = null;
  document.getElementById('ruMergeInput').value = '';
  closeModal('ruMergeOverlay');
}

function saveRelayUserMerges() {
  var key = _ruMergeKey;
  if (!key || !isAdmin() || relayDetailKey !== key) return;
  var merges = relayMergeLinesToConfig(document.getElementById('ruMergeInput').value);
  var session = captureAdminSession(), view = relayUserUsageView;
  function current() { return isCurrentAdminSession(session) && view === relayUserUsageView && _ruMergeKey === key; }
  fetch(API_PREFIX + RELAY_SUBSCRIPTIONS_PATH + '/user-merges/' + encodeURIComponent(key), {
    method: 'PUT', headers: authHeaders(), body: JSON.stringify({ userMerges: merges.length ? merges : null })
  })
    .then(function(r) {
      if (!current()) return null;
      if (r.status === 401) { logoutAdmin(); return null; }
      if (r.ok) return r.json();
      return r.json().then(function(d) { throw new Error(d && d.error ? d.error : ('HTTP ' + r.status)); },
        function() { throw new Error('HTTP ' + r.status); });
    })
    .then(function(d) {
      if (!d || !current()) return;
      closeRelayUserMerges();
      if (view) view.reload();
    })
    .catch(function(e) { if (current()) alert('保存失败: ' + e.message); });
}
