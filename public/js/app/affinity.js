// 账号亲和看板。访客按 IP 区分，拖放与点选走同一个确认流程。
'use strict';

const affinityView = (function () {
  const overlay = document.getElementById('affinityOverlay');
  const body = document.getElementById('affinityBody');
  const editor = document.getElementById('affinityEditor');
  const notice = document.getElementById('affinityNotice');
  const tiers = { clean: '正常', watch: '观测', calm: '冷静', retired: '已停用' };
  const icons = {
    search: '<circle cx="10.5" cy="10.5" r="7"/><path d="m16 16 5 5"/>',
    pin: '<path d="M14 3l7 7-3 1-4 4v4l-9-9h4l4-4zM10 14l-7 7"/>',
    grip: '<path stroke-width="3" d="M9 5h.1M15 5h.1M9 12h.1M15 12h.1M9 19h.1M15 19h.1"/>',
    crown: '<path d="m3 6 5 5 4-7 4 7 5-5-2 11H5zM6 20h12"/>',
    clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
    plus: '<path d="M12 5v14M5 12h14"/>'
  };
  const icon = name => `<svg viewBox="0 0 24 24" aria-hidden="true">${icons[name]}</svg>`;
  const text = value => esc(String(value ?? ''));
  const time = value => value ? formatTime(value) : '—';
  const high = v => v.highUsage ?? (v.role === 'high');
  const pinned = v => v.role === 'pinned';
  const label = v => v.label || v.primaryUser?.username || v.primaryUser?.email || v.ip;
  const tokens = value => {
    const n = Number(value) || 0;
    for (const [unit, divisor] of [['B', 1e9], ['M', 1e6], ['K', 1e3]]) {
      if (n >= divisor) return +(n / divisor).toFixed(1) + unit;
    }
    return String(n);
  };

  let state, groups, visitors, session, editing, todayChange, dragged, hoverTarget, noticeTimer, priorityTimer;
  // 默认落在「今日活跃」:调整分组看今天真实发生的用量,分配算法看 7 天日均。
  let tab = 'today', query = '', saving = false;
  const valid = ticket => ticket != null && ticket === session && isCurrentAdminSession(ticket) && isAdmin();
  const maxSize = () => state.config.maxCohort;
  const canEdit = v => state.relayConfigured && (v.account || v.eligible || v.manualEligible);
  const beijing = value => new Date(value).toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  });

  async function request(path, payload) {
    const response = await fetch(API_PREFIX + '/api/affinity' + path, {
      method: payload ? 'POST' : 'GET', headers: authHeaders(), cache: 'no-store',
      body: payload ? JSON.stringify(payload) : undefined
    });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data?.success) {
      const err = new Error(data?.error || 'HTTP ' + response.status);
      err.requiresRiskConfirmation = response.status === 409 && data?.requiresRiskConfirmation === true;
      throw err;
    }
    return data;
  }

  function prepare(data) {
    state = data;
    const details = data.current?.details || [];
    const unassigned = data.current?.unassigned || [];
    visitors = new Map([...details, ...unassigned].map(v => [v.ip, v]));
    groups = new Map();
    for (const target of data.targets || []) groups.set(target.name, { ...target, people: [], daily: 0, today: 0 });
    for (const v of details) {
      // 当前快照可能还保留已冻结或移除的账号，仍展示原关系，但不接受新固定。
      if (!groups.has(v.account)) groups.set(v.account, { name: v.account, tier: 'retired', people: [], daily: 0, today: 0 });
      const group = groups.get(v.account);
      group.people.push(v);
      group.daily += v.dailyTokens || 0;
      group.today += v.todayTokens || 0;
    }
  }

  // 当前口径下分组的汇总用量:今日 tab 看真实今日,其余看 7 天日均。
  const groupMetric = g => tab === 'today' ? g.today : g.daily;

  function targetIssue(v, group) {
    if (!group || group.tier === 'retired') return '账号已停用';
    const otherPins = group.people.filter(p => p.ip !== v.ip && pinned(p));
    if (otherPins.length >= maxSize()) return '组内已全部固定';
    return '';
  }

  function pinRisk(v, group) {
    const risks = [];
    const early = v.manualEligible && !v.eligible;
    if (early) risks.push('该访客尚未达到自动分配的活跃度要求。');
    if ((high(v) || early) && group.tier !== 'clean') risks.push(`将访客分到${tiers[group.tier]}账号可能增加风控风险。`);
    if (high(v) && group.people.some(p => p.ip !== v.ip && pinned(p) && high(p))) {
      risks.push('该组已固定其他主用户，集中用量可能加快额度消耗。');
    }
    return risks.join('');
  }

  function summaryHTML() {
    const list = [...visitors.values()];
    const shared = list.filter(v => !v.account).length;
    const fixed = list.filter(pinned).length;
    const auto = list.length - shared - fixed;
    const total = list.length || 1;
    const maximum = Math.max(1, ...[...groups.values()].map(groupMetric));
    const legend = [['自动分配', auto], ['手动固定', fixed], ['共享池', shared]];
    return `<aside class="af-aside">
      <div class="af-overview">
        <div class="af-donut" style="--auto:${auto * 100 / total}%;--bound:${(auto + fixed) * 100 / total}%">
          <b>${list.length}</b><span>访客 IP</span>
        </div>
        <div class="af-legend">${legend.map(([title, n]) => `<div>${title}<b>${n}</b></div>`).join('')}</div>
      </div>
      <div class="af-index-title"><b>账号导航</b><span>${tab === 'today' ? '今日 Tokens' : '日均 Tokens'}</span></div>
      <nav class="af-index" aria-label="跳转或拖入账号">
        ${[...groups.values()].map(g => `<button data-af="jump" data-group="${text(g.name)}" title="跳转或拖入 ${text(g.name)}">
          <span class="af-ellipsis">${text(g.name)}</span><b>${tokens(groupMetric(g))}</b>
          <i><i style="width:${groupMetric(g) * 100 / maximum}%"></i></i>
        </button>`).join('')}
      </nav>
      <div class="af-sync">${icon('clock')}${state.lastPushedAt ? '已推送 ' + time(state.lastPushedAt) : '暂无推送记录'}</div>
    </aside>`;
  }

  function visitorHTML(v) {
    const name = label(v);
    const initial = Array.from(name === v.ip ? '访' : name)[0].toUpperCase();
    const active = canEdit(v);
    const fallbackNote = v.account && v.fallbacks?.length ? `\n备选顺序:${v.fallbacks.join(' → ')}` : '';
    const switchNote = v.switchedToday ? `\n今日已因水位切换到 ${v.account},次日恢复算法顺序` : '';
    const title = `${name} · ${v.ip}\n今日 ${tokens(v.todayTokens)} · 日均 ${tokens(v.dailyTokens)} Tokens\n${v.reason || ''}${fallbackNote}${switchNote}`;
    const main = high(v) ? `<span class="af-high" title="高用量主用户" aria-label="高用量主用户">${icon('crown')}</span>` : '';
    const switched = v.switchedToday ? `<span class="af-switch" title="今日已因水位切换" aria-label="今日已切换">${icon('clock')}</span>` : '';
    return `<div class="af-person${pinned(v) ? ' af-pinned' : ''}" data-ip="${text(v.ip)}" draggable="${!!active}" title="${text(title)}">
      <button data-af="edit" class="af-user"${active ? ' draggable="true"' : ' disabled'}>
        <span class="af-handle">${active ? icon('grip') : ''}</span>
        <span class="af-avatar af-tone-${name.codePointAt(0) % 5}">${text(initial)}</span>
        <span class="af-identity"><span><b class="af-ellipsis">${text(name === v.ip ? '访客' : name)}</b>${main}${switched}</span>
          <code class="af-ellipsis">${text(v.ip)}</code></span>
        <span class="af-usage">${tokens(tab === 'today' ? v.todayTokens : v.dailyTokens)}</span>
      </button>
      ${active ? `<button class="af-pin" data-af="pin" aria-label="${pinned(v) ? '解除固定' : '固定账号'} ${text(v.ip)}"
        title="${pinned(v) ? '解除固定' : '固定账号'}">${icon('pin')}</button>` : ''}
      ${!v.account ? `<div class="af-reason">${text(v.reason)}</div>` : ''}
    </div>`;
  }

  function groupHTML(g, visible) {
    const size = g.people.length;
    const slots = maxSize();
    const filled = Math.min(100, size * 100 / (slots || 1));
    const unavailable = g.tier === 'retired' ? '账号已停用' : g.people.filter(pinned).length >= slots ? '组内已全部固定' : '';
    const active = state.todayPriority?.account === g.name;
    const priority = g.tier === 'retired' ? '' : `<button class="af-priority" data-af="priority" aria-pressed="${active}"
      title="${active ? '取消今日优先' : '今日优先使用'} ${text(g.name)}"
      ${!state.relayConfigured || state.todayPriorityError ? 'disabled' : ''}>
      ${icon('clock')}${active ? '优先中' : '今日优先'}
    </button>`;
    return `<section class="af-group" tabindex="-1" data-group="${text(g.name)}">
      <div class="af-group-title">
        <h4 class="af-ellipsis" title="${text(g.name)}">${text(g.name)}</h4>
        <span class="af-tier af-${g.tier}">${tiers[g.tier]}</span>
        <span class="af-capacity" title="已绑定 ${size} 个 IP，编组上限 ${slots}">
          <i style="--slots:${Math.max(1, slots)};--filled:${filled}%"></i>${size}/${slots}
        </span>
        ${priority}
      </div>
      <div class="af-group-usage" title="今日真实用量与 7 天日均">今 <b>${tokens(g.today)}</b> · 均 <b>${tokens(g.daily)}</b></div>
      ${visible.map(visitorHTML).join('') || `<div class="af-free">${unavailable || icon('plus') + ' 拖入访客以固定'}</div>`}
    </section>`;
  }

  function drawGrid() {
    const grid = body.querySelector('.af-grid');
    const term = query.trim().toLowerCase();
    const matches = value => String(value).toLowerCase().includes(term);
    const matchVisitor = v => matches(label(v)) || matches(v.ip);
    const shared = tab === 'shared';
    const today = tab === 'today';
    const visibleOnTab = v => today ? v.todayTokens > 0 : tab !== 'pins' || pinned(v);
    const unassigned = (state.current?.unassigned || []).filter(v => visibleOnTab(v) && matchVisitor(v));
    grid.classList.toggle('af-shared', shared);
    grid.classList.toggle('af-today', today);
    body.querySelector('.af-unit').textContent = today ? '今日 Tokens' : '日均 Tokens';
    if (shared) {
      grid.innerHTML = unassigned.map(visitorHTML).join('');
    } else {
      const pool = today && unassigned.length ? `<section class="af-group">
        <div class="af-group-title"><h4>共享池</h4><span>未绑定</span></div>
        ${unassigned.map(visitorHTML).join('')}</section>` : '';
      const ordered = [...groups.values()];
      // 保留没有今日访客的账号作为拖放目标，活跃分组排在前面。
      if (today) {
        const active = g => g.people.some(visibleOnTab);
        ordered.sort((a, b) => Number(active(b)) - Number(active(a)));
      }
      grid.innerHTML = pool + ordered.map(g => {
        const showGroup = matches(g.name);
        const visible = g.people.filter(v => visibleOnTab(v) && (showGroup || matchVisitor(v)));
        if (!visible.length && (!showGroup || tab === 'pins')) return '';
        return groupHTML(g, visible);
      }).join('');
    }
    if (!grid.childElementCount) {
      grid.innerHTML = `<div class="af-empty">${query ? '没有匹配的账号或访客' : shared ? '共享池中暂无未绑定的访客' :
        tab === 'pins' ? '还没有手动固定的访客' : '暂无可分配的智谱个人账号'}</div>`;
    }
    body.querySelectorAll('[data-tab]').forEach(b => b.setAttribute('aria-pressed', b.dataset.tab === tab));
    showHint();
    grid.scrollTop = 0;
  }

  function showHint(value) {
    const hint = body.querySelector('.af-hint');
    if (hint) hint.textContent = value || (tab === 'today'
      ? `${state.usageUpdatedAt ? '用量更新于 ' + beijing(state.usageUpdatedAt) : '显示上次分配的用量快照'}，拖动或点击访客换组。`
      : '拖动访客到账号卡片或左侧导航，或点击访客修改绑定。');
  }

  function priorityBanner() {
    const priority = state.todayPriority;
    if (!priority || priority.expiresAt <= Date.now()) {
      state.todayPriority = null;
      return '';
    }
    // 到期时只更新临时优先提示，避免打断正在进行的拖放或编辑。
    priorityTimer = setTimeout(() => {
      state.todayPriority = null;
      body.querySelector('.af-priority-banner')?.remove();
      const active = body.querySelector('.af-priority[aria-pressed="true"]');
      if (active) {
        active.setAttribute('aria-pressed', 'false');
        active.title = '设为今日优先';
        active.innerHTML = icon('clock') + '今日优先';
      }
      message('今日优先已到期，已恢复默认调度');
    }, Math.max(0, priority.expiresAt - Date.now()));
    return `<div class="af-priority-banner" role="status">${icon('clock')}
      <div><b>今日优先 · ${text(priority.account)}</b> 北京时间 ${beijing(priority.expiresAt)} 自动恢复
        <p>新旧会话均优先使用该账号，默认绑定保留。额度耗尽或账号不可用时自动回退。</p></div>
      <button class="af-btn" data-af="priority" ${!state.relayConfigured || state.todayPriorityError ? 'disabled' : ''}>取消优先</button>
    </div>`;
  }

  function render() {
    overlay.querySelector('[data-af="rules"]').disabled = false;
    overlay.querySelector('[data-af="recompute"]').disabled = !state.relayConfigured;
    const alerts = [];
    if (!state.relayConfigured) alerts.push('未配置中转站或同步令牌，暂时无法修改。');
    if (state.todayPriorityError) alerts.push('今日优先暂不可用，' + state.todayPriorityError);
    if (state.current && state.usageUpdatedAt === 0) alerts.push('未获取到最新用量，当前显示上次分配时的快照。');
    if (state.lastError) alerts.push('上次同步失败，' + state.lastError);
    if (state.current?.summary?.snapshotTruncated) alerts.push('快照达到 2,000 条上限，部分访客可能未参与分配。');
    if (!state.current && state.relayConfigured) alerts.push('暂无分配快照，可点击「重新分配」获取近期访客。');
    const tabs = [['all', '全部账号', groups.size], ['today', '今日活跃', [...visitors.values()].filter(v => v.todayTokens > 0).length],
      ['pins', '手动固定', [...visitors.values()].filter(pinned).length],
      ['shared', '共享池', state.current?.unassigned?.length || 0]];
    body.innerHTML = summaryHTML() + `<div class="af-board">
      ${priorityBanner()}
      ${alerts.map(a => `<div class="af-alert" role="alert">${text(a)}</div>`).join('')}
      <div class="af-toolbar">
        <div class="af-tabs">${tabs.map(([id, title, n]) => `<button data-af="tab" data-tab="${id}">${title}<b>${n}</b></button>`).join('')}</div>
        <label class="af-search">${icon('search')}<input type="search" value="${text(query)}" placeholder="搜索账号、访客或 IP" aria-label="搜索账号、访客或 IP"></label>
      </div>
      <div class="af-tips"><span class="af-hint"></span>
        <span class="af-high">${icon('crown')}主用户</span><span class="af-fixed">${icon('pin')}已固定</span>
        <span class="af-switch">${icon('clock')}今日已切换</span><span class="af-unit"></span>
      </div>
      <div class="af-grid"></div>
    </div>`;
    drawGrid();
  }

  function showDialog(title, content, action, priority) {
    todayChange = priority; // undefined 表示非今日优先操作，null 表示撤销
    editor.innerHTML = `<div class="af-dialog-head"><h4 id="afEditorTitle">${title}</h4>
      <button class="modal-close" aria-label="关闭" data-af="cancel">&times;</button></div>
      <div class="af-dialog-content">${content}<div class="af-error" role="alert"></div></div>
      ${action ? `<div class="af-actions"><button class="af-btn" data-af="cancel">取消</button>
        <button class="af-btn af-primary" data-af="save">${action}</button></div>` : ''}`;
    editor.showModal();
  }

  function showPriority(name) {
    editing = null;
    const current = state.todayPriority?.account;
    if (!name || name === current) {
      showDialog('取消今日优先', `<p>取消 <strong>${text(current)}</strong> 的临时优先，后续请求立即恢复默认调度。</p>`,
        '确认取消优先', null);
      return;
    }
    const tier = groups.get(name).tier;
    showDialog('设为今日优先', `<div class="af-info"><b>${text(name)}</b>　<span class="af-tier af-${tier}">${tiers[tier]}</span>
      <p>立即生效，至北京时间明天 00:00 自动恢复。</p></div>
      ${current ? `<p>将替换当前优先账号 <strong>${text(current)}</strong>。</p>` : ''}
      <p>所有可用该账号的请求都会优先使用它，包括新访客和已有会话。默认分组和手动固定保持不变。</p>
      <p class="af-preview">额度耗尽、模型不匹配或账号不可用时，自动回退到常规调度。</p>
      ${tier !== 'clean' ? `<p class="af-warning">此账号处于${tiers[tier]}状态，集中用量可能增加风控风险。</p>` : ''}`,
      '确认今日优先', name);
  }

  function showRules() {
    const cfg = state.config;
    const dropped = state.current?.droppedPins || [];
    const history = (state.history || []).map(h =>
      `<li><time>${time(h.at)}</time>${text(h.note)}</li>`).join('');
    const switchedToday = [...visitors.values()].filter(v => v.switchedToday).length;
    showDialog('分配规则与记录', `<div class="af-rules">
      <p>最近 ${cfg.windowDays} 天访问至少 ${cfg.minVisits} 次，且首次访问已满 24 小时的 IP 参与自动分配。管理员可在确认后提前固定。${cfg.companyPrefixes.length ? '限定网段 ' + text(cfg.companyPrefixes.join('、')) : '不限制网段。'}</p>
      <p>按日均用量排名，每个开放账号各分配一位主用户(按周余量画像排序、已超水位的靠边，不看风控档位)，日均门槛为 ${tokens(cfg.highDailyTokens)} Tokens。每组最多 ${cfg.maxCohort} 个 IP，优先保留手动固定。</p>
      <p>每位访客绑定首选 + ${cfg.fallbacks} 个备选。首选账号周用量超出理论水位 ${cfg.switchMarginPP} 个百分点且备选有余量时自动切换，当日锁定、次日恢复；每 ${cfg.switchCheckMinutes} 分钟巡检一次。</p>
      <p>新会话优先使用亲和账号。命中亲和时不受账号并发上限限制，仍受用户并发、额度和上游限流约束。账号不可用时，按备选顺序尝试，最后改用共享池。</p>
      <p>今日优先仅对适用的请求生效，优先于默认分组和已有会话。北京时间次日零点自动恢复默认调度，可随时取消。</p>
      <dl><dt>自动重排</dt><dd>${state.autoEnabled ? '每 ' + state.intervalHours + ' 小时' : '已关闭'}</dd>
        <dt>水位巡检</dt><dd>${state.switchCheck?.autoEnabled ? '每 ' + state.switchCheck.intervalMinutes + ' 分钟' : '已关闭'}${state.switchCheck?.lastError ? ' · ' + text(state.switchCheck.lastError) : ''}</dd>
        <dt>今日已切换</dt><dd>${switchedToday} 位</dd>
        <dt>上次运行</dt><dd>${time(state.lastRunAt)}</dd><dt>下次运行</dt><dd>${time(state.nextRunAt)}</dd>
        <dt>上次推送</dt><dd>${time(state.lastPushedAt)}</dd></dl>
      ${dropped.length ? `<h5>已失效的固定</h5>${dropped.map(p => `<p>${text(p.ip)} · ${text(p.account)} · ${text(p.reason)}</p>`).join('')}` : ''}
      <h5>最近变更</h5><ul>${history || '<li>暂无记录</li>'}</ul></div>`);
  }

  function updatePreview(latestRisk) {
    const choice = editor.querySelector('#afTarget');
    const group = groups.get(choice.value);
    const issue = group && targetIssue(editing, group);
    const save = editor.querySelector('[data-af="save"]');
    const same = editing.account === choice.value;
    const auto = !choice.value && pinned(editing);
    const blocked = !!issue || (!group && !auto) || (same && pinned(editing));
    const risk = !blocked && group && (latestRisk || pinRisk(editing, group));
    const riskPanel = editor.querySelector('.af-risk');
    riskPanel.hidden = !risk;
    riskPanel.querySelector('p').textContent = risk || '';
    riskPanel.querySelector('input').checked = false;
    save.disabled = blocked || !!risk;
    save.textContent = auto ? '解除固定' : same ? '固定到当前账号' : '确认并固定';
    let message = '重排时保留该绑定。' + (state.todayPriority ? '' : '已有会话继续使用原账号。');
    if (auto) message = '该 IP 将恢复自动分配，首选账号可能保持不变。';
    else if (!group) message = '请选择一个可用账号。';
    else if (issue) message = issue;
    else if (same && pinned(editing)) message = '已固定到此账号，可选择其他账号或恢复自动分配。';
    else if (high(editing) && group.people.some(p => p.ip !== editing.ip && !pinned(p) && high(p))) {
      message = '该组原主用户将重新分配。新绑定会在重排时保留。';
    } else if (!same && group.people.length >= maxSize()) {
      message = '目标组已满，一位自动分配的访客将让位，可能转入共享池。';
    }
    if (!blocked && state.todayPriority) message += '今日仍优先使用 ' + state.todayPriority.account + '。';
    editor.querySelector('.af-preview').textContent = message;
    editor.querySelector('.af-error').textContent = '';
  }

  function showEdit(v, target) {
    if (!canEdit(v)) return;
    editing = v;
    const options = [...groups.values()].map(g => {
      const issue = targetIssue(v, g);
      return `<option value="${text(g.name)}"${issue ? ' disabled' : ''}>${text(g.name)} · ${g.people.length}/${maxSize()} · ${issue || tiers[g.tier]}</option>`;
    }).join('');
    showDialog('修改亲和绑定', `<div class="af-info"><b>${text(label(v))}</b><code>${text(v.ip)}</code>
      <p>今日 ${tokens(v.todayTokens)}　日均 ${tokens(v.dailyTokens)} Tokens　${Number(v.requests) || 0} 次请求</p></div>
      <p>当前账号　<strong>${text(v.account || '共享池')}</strong> · ${pinned(v) ? '手动固定' : v.switchedToday ? '今日已水位切换' : v.account ? '自动分配' : '未绑定'}</p>
      ${v.fallbacks?.length ? `<p class="af-preview">备选顺序:${v.fallbacks.map(text).join(' → ')}(首选超水位或不可用时顺延)</p>` : ''}
      <label for="afTarget">首选账号</label>
      <select id="afTarget"><option value=""${pinned(v) ? '' : ' disabled'}>${pinned(v) ? '恢复自动分配' : '选择目标账号'}</option>${options}</select>
      <p class="af-preview" aria-live="polite"></p>
      <div class="af-risk af-warning" hidden><p id="afRiskText"></p>
        <label><input type="checkbox" id="afConfirmRisk" aria-describedby="afRiskText">我已了解风险，仍要固定</label>
      </div>`, '确认并固定');
    const choice = editor.querySelector('#afTarget');
    choice.value = target ?? '';
    choice.focus();
    updatePreview();
  }

  function message(value) {
    clearTimeout(noticeTimer);
    notice.textContent = value;
    noticeTimer = setTimeout(() => { notice.textContent = ''; }, 3600);
  }

  function jump(name, ip) {
    if (!ip || tab !== 'today' || !visitors.get(ip)?.todayTokens) tab = 'all';
    query = '';
    body.querySelector('input').value = '';
    drawGrid();
    const find = (attr, value) => [...body.querySelectorAll(`.af-grid [data-${attr}]`)].find(el => el.dataset[attr] === value);
    const el = ip ? find('ip', ip) : find('group', name);
    if (el) {
      el.scrollIntoView({ block: 'nearest' });
      el.classList.add('af-focus');
      (el.querySelector('.af-user') || el).focus({ preventScroll: true });
    }
  }

  async function save() {
    if (saving || !valid(session)) return;
    const ticket = session;
    const visitor = editing;
    const target = editor.querySelector('#afTarget')?.value;
    const today = todayChange !== undefined;
    const payload = today ? { account: todayChange } : visitor ? { ip: visitor.ip, account: target || null } : {};
    if (visitor && editor.querySelector('#afConfirmRisk').checked) payload.confirmRisk = true;
    const submit = editor.querySelector('[data-af="save"]');
    if (submit.disabled) return;
    const original = submit.textContent;
    saving = true;
    submit.textContent = '正在推送…';
    editor.querySelector('.af-error').textContent = '';
    const controls = editor.querySelectorAll('button,select,input');
    controls.forEach(el => { el.disabled = true; });
    try {
      await request(today ? '/today' : visitor ? '/pin' : '/recompute', payload);
    } catch (err) {
      if (!valid(ticket)) return;
      saving = false;
      submit.textContent = original;
      controls.forEach(el => { el.disabled = false; });
      if (visitor && err.requiresRiskConfirmation) updatePreview(err.message);
      else editor.querySelector('.af-error').textContent = err.message;
      editor.querySelector(err.requiresRiskConfirmation ? '.af-risk' : '.af-error')?.scrollIntoView({ block: 'nearest' });
      return;
    }
    if (!valid(ticket)) return;
    saving = false;
    editor.close();
    await load(ticket, true);
    if (!valid(ticket) || !state) return;
    const current = visitor && visitors.get(visitor.ip);
    if (current?.account) jump(current.account, current.ip);
    if (today) message(payload.account ? '今日优先使用 ' + payload.account : '已取消今日优先');
    else message(visitor ? (target ? '已固定到 ' + target : '已恢复自动分配') : '已重新分配并推送');
  }

  function clearDrag() {
    if (!dragged) return;
    hoverTarget?.classList.remove('af-over', 'af-blocked');
    body.querySelector('.af-dragging')?.classList.remove('af-dragging');
    dragged = hoverTarget = null;
    showHint();
  }

  body.addEventListener('dragstart', ev => {
    const row = ev.target.closest('[data-ip]');
    if (!row || !valid(session)) return;
    const v = visitors.get(row.dataset.ip);
    if (!canEdit(v)) return;
    dragged = v;
    ev.dataTransfer.effectAllowed = 'move';
    ev.dataTransfer.setData('application/x-affinity-visitor', 'move');
    row.classList.add('af-dragging');
  });
  function dragOver(ev) {
    if (!dragged) return;
    const target = ev.target.closest('[data-group]');
    if (target !== hoverTarget) {
      hoverTarget?.classList.remove('af-over', 'af-blocked');
      hoverTarget = target;
      if (target) {
        const name = target.dataset.group;
        const blocked = name === dragged.account ? '已在当前账号' : targetIssue(dragged, groups.get(name));
        target.classList.add(blocked ? 'af-blocked' : 'af-over');
        showHint(blocked || (pinRisk(dragged, groups.get(name)) ? '松开后需确认风险，再固定到 ' : '松开后确认固定到 ') + name);
      } else showHint();
    }
    if (!target) return;
    ev.preventDefault();
    // dropEffect=none 时浏览器直接吞掉 drop，硬限制也要让用户读到原因。
    ev.dataTransfer.dropEffect = 'move';
  }
  // 快速跨过较窄的导航项时，松手前可能只触发 dragenter。
  body.addEventListener('dragenter', dragOver);
  body.addEventListener('dragover', dragOver);
  body.addEventListener('drop', ev => {
    if (!dragged) return;
    ev.preventDefault();
    const v = dragged;
    const name = ev.target.closest('[data-group]')?.dataset.group;
    clearDrag();
    if (!name || name === v.account) return;
    const issue = targetIssue(v, groups.get(name));
    if (issue) message(issue);
    else showEdit(v, name);
  });
  body.addEventListener('dragend', clearDrag);
  editor.addEventListener('cancel', ev => { if (saving) ev.preventDefault(); });
  editor.addEventListener('change', ev => {
    if (ev.target.id === 'afTarget') updatePreview();
    if (ev.target.id === 'afConfirmRisk') editor.querySelector('[data-af="save"]').disabled = !ev.target.checked;
  });
  overlay.addEventListener('keydown', ev => {
    if (editor.open) return;
    if (ev.key === 'Escape' && (dragged || (ev.target.type === 'search' && query))) {
      // 先取消拖放或清空搜索，下次 Esc 再关闭看板。
      ev.stopPropagation();
      if (dragged) clearDrag();
      else {
        ev.target.value = query = '';
        drawGrid();
      }
    }
    if (ev.key !== 'Tab') return;
    const controls = [...overlay.querySelectorAll('button:enabled,input')].filter(el => el.getClientRects().length);
    const first = controls[0], last = controls.at(-1);
    if (ev.target === (ev.shiftKey ? first : last)) {
      ev.preventDefault();
      (ev.shiftKey ? last : first).focus();
    }
  });
  body.addEventListener('input', ev => {
    if (ev.target.type !== 'search') return;
    query = ev.target.value;
    drawGrid();
  });
  overlay.addEventListener('click', ev => {
    const el = ev.target.closest('[data-af]');
    if (!el || saving || !valid(session)) return;
    const action = el.dataset.af;
    if (action === 'cancel') editor.close();
    if (action === 'retry') load(session);
    if (action === 'rules') showRules();
    if (action === 'priority') showPriority(el.closest('[data-group]')?.dataset.group);
    if (action === 'jump') jump(el.dataset.group);
    if (action === 'tab') {
      tab = el.dataset.tab;
      drawGrid();
    }
    if (action === 'edit' || action === 'pin') {
      const visitor = visitors.get(el.closest('[data-ip]').dataset.ip);
      showEdit(visitor, action === 'pin' && pinned(visitor) ? null : visitor.account);
    }
    if (action === 'recompute') {
      editing = null;
      showDialog('重新分配账号', '<p>将按最新用量、账号周余量与风控状态重新分组并推送到中转站。有效的手动固定会保留；今日已水位切换的访客保持当前首选，其余自动分配的访客可能更换账号。</p>', '确认重新分配');
    }
    if (action === 'save') save();
  });

  async function load(ticket, pushed = false) {
    clearTimeout(priorityTimer);
    state = null;
    overlay.querySelector('[data-af="rules"]').disabled = true;
    overlay.querySelector('[data-af="recompute"]').disabled = true;
    body.innerHTML = '<div class="af-empty">正在读取亲和分配…</div>';
    try {
      const data = await request('');
      if (!valid(ticket)) return;
      prepare(data);
      render();
    } catch (err) {
      if (!valid(ticket)) return;
      state = null;
      body.innerHTML = `<div class="af-empty">${pushed ? '已推送，刷新失败' : '读取失败'} · ${text(err.message)}
        <button class="af-btn" data-af="retry">重新读取</button></div>`;
    }
  }

  function reset() {
    const restoreFocus = session && !overlay.classList.contains('active') && isAdmin();
    clearTimeout(noticeTimer);
    clearTimeout(priorityTimer);
    notice.textContent = '';
    if (editor.open) editor.close();
    editor.innerHTML = '';
    clearDrag();
    state = editing = groups = visitors = session = null;
    todayChange = undefined;
    saving = false;
    query = '';
    tab = 'all';
    body.innerHTML = '';
    if (restoreFocus) document.getElementById('affinityBtn').focus();
  }

  function open() {
    if (!isAdmin()) return requireAuth(open);
    reset();
    session = captureAdminSession();
    overlay.classList.add('active');
    overlay.querySelector('.modal-close').focus();
    return load(session);
  }
  return { open, reset };
})();

function openAffinity() { return affinityView.open(); }
function resetAffinityView() { affinityView.reset(); }
