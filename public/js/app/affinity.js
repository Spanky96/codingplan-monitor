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

  let state, groups, visitors, session, editing, dragged, hoverTarget, noticeTimer;
  let tab = 'all', query = '', saving = false;
  const valid = ticket => ticket != null && ticket === session && isCurrentAdminSession(ticket) && isAdmin();
  const maxSize = () => state.config.maxCohort;
  const canEdit = v => state.relayConfigured && (v.account || v.eligible);

  async function request(path, payload) {
    const response = await fetch(API_PREFIX + '/api/affinity' + path, {
      method: payload ? 'POST' : 'GET', headers: authHeaders(), cache: 'no-store',
      body: payload ? JSON.stringify(payload) : undefined
    });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data?.success) throw new Error(data?.error || 'HTTP ' + response.status);
    return data;
  }

  function prepare(data) {
    state = data;
    const details = data.current?.details || [];
    const unassigned = data.current?.unassigned || [];
    visitors = new Map([...details, ...unassigned].map(v => [v.ip, v]));
    groups = new Map();
    for (const target of data.targets || []) groups.set(target.name, { ...target, people: [], daily: 0 });
    for (const v of details) {
      // 当前快照可能还保留已冻结或移除的账号，仍展示原关系，但不接受新固定。
      if (!groups.has(v.account)) groups.set(v.account, { name: v.account, tier: 'retired', people: [], daily: 0 });
      const group = groups.get(v.account);
      group.people.push(v);
      group.daily += v.dailyTokens || 0;
    }
  }

  function targetIssue(v, group) {
    if (!group || group.tier === 'retired') return '账号已停用';
    if (high(v) && group.tier !== 'clean') return '主用户仅可固定到正常账号';
    const otherPins = group.people.filter(p => p.ip !== v.ip && pinned(p));
    if (otherPins.length >= maxSize()) return '组内已全部固定';
    if (high(v) && otherPins.some(high)) return '已有固定主用户';
    return '';
  }

  function summaryHTML() {
    const list = [...visitors.values()];
    const shared = list.filter(v => !v.account).length;
    const fixed = list.filter(pinned).length;
    const auto = list.length - shared - fixed;
    const total = list.length || 1;
    const maximum = Math.max(1, ...[...groups.values()].map(g => g.daily));
    const legend = [['自动分配', auto], ['手动固定', fixed], ['共享池', shared]];
    return `<aside class="af-aside">
      <div class="af-overview">
        <div class="af-donut" style="--auto:${auto * 100 / total}%;--bound:${(auto + fixed) * 100 / total}%">
          <b>${list.length}</b><span>访客 IP</span>
        </div>
        <div class="af-legend">${legend.map(([title, n]) => `<div>${title}<b>${n}</b></div>`).join('')}</div>
      </div>
      <div class="af-index-title"><b>账号导航</b><span>日均 Tokens</span></div>
      <nav class="af-index" aria-label="跳转或拖入账号">
        ${[...groups.values()].map(g => `<button data-af="jump" data-group="${text(g.name)}" title="跳转或拖入 ${text(g.name)}">
          <span class="af-ellipsis">${text(g.name)}</span><b>${tokens(g.daily)}</b>
          <i><i style="width:${g.daily * 100 / maximum}%"></i></i>
        </button>`).join('')}
      </nav>
      <div class="af-sync">${icon('clock')}${state.lastPushedAt ? '已推送 ' + time(state.lastPushedAt) : '暂无推送记录'}</div>
    </aside>`;
  }

  function visitorHTML(v) {
    const name = label(v);
    const initial = Array.from(name === v.ip ? '访' : name)[0].toUpperCase();
    const active = canEdit(v);
    const title = `${name} · ${v.ip}\n今日 ${tokens(v.todayTokens)} · 日均 ${tokens(v.dailyTokens)} Tokens\n${v.reason || ''}`;
    const main = high(v) ? `<span class="af-high" title="高用量主用户" aria-label="高用量主用户">${icon('crown')}</span>` : '';
    return `<div class="af-person${pinned(v) ? ' af-pinned' : ''}" data-ip="${text(v.ip)}" draggable="${!!active}" title="${text(title)}">
      <button data-af="edit" class="af-user"${active ? '' : ' disabled'}>
        <span class="af-handle">${active ? icon('grip') : ''}</span>
        <span class="af-avatar af-tone-${name.codePointAt(0) % 5}">${text(initial)}</span>
        <span class="af-identity"><span><b class="af-ellipsis">${text(name === v.ip ? '访客' : name)}</b>${main}</span>
          <code class="af-ellipsis">${text(v.ip)}</code></span>
        <span class="af-usage">${tokens(v.dailyTokens)}</span>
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
    return `<section class="af-group" tabindex="-1" data-group="${text(g.name)}">
      <div class="af-group-title">
        <h4 class="af-ellipsis" title="${text(g.name)}">${text(g.name)}</h4>
        <span class="af-tier af-${g.tier}">${tiers[g.tier]}</span>
        <span class="af-capacity" title="已绑定 ${size} 个 IP，编组上限 ${slots}">
          <i style="--slots:${Math.max(1, slots)};--filled:${filled}%"></i>${size}/${slots}
        </span>
      </div>
      ${visible.map(visitorHTML).join('') || `<div class="af-free">${icon('plus')} 拖入访客以固定</div>`}
    </section>`;
  }

  function drawGrid() {
    const grid = body.querySelector('.af-grid');
    const term = query.trim().toLowerCase();
    const matches = value => String(value).toLowerCase().includes(term);
    const matchVisitor = v => matches(label(v)) || matches(v.ip);
    const shared = tab === 'shared';
    grid.classList.toggle('af-shared', shared);
    if (shared) {
      grid.innerHTML = (state.current?.unassigned || []).filter(matchVisitor).map(visitorHTML).join('');
    } else {
      grid.innerHTML = [...groups.values()].map(g => {
        const showGroup = matches(g.name);
        const visible = g.people.filter(v => (tab !== 'pins' || pinned(v)) && (showGroup || matchVisitor(v)));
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
    if (hint) hint.textContent = value || (tab === 'shared'
      ? '符合条件的访客可拖入账号导航，或点击访客指定账号。'
      : '拖动访客到目标账号，或点击访客修改绑定。');
  }

  function render() {
    overlay.querySelector('[data-af="rules"]').disabled = false;
    overlay.querySelector('[data-af="recompute"]').disabled = !state.relayConfigured;
    const alerts = [];
    if (!state.relayConfigured) alerts.push('未配置中转站或同步令牌，暂时无法修改。');
    if (state.lastError) alerts.push('上次同步失败，' + state.lastError);
    if (state.current?.summary?.snapshotTruncated) alerts.push('快照达到 2,000 条上限，部分访客可能未参与分配。');
    if (!state.current && state.relayConfigured) alerts.push('暂无分配快照，可点击「重新分配」获取近期访客。');
    const tabs = [['all', '全部账号', groups.size], ['pins', '手动固定', [...visitors.values()].filter(pinned).length],
      ['shared', '共享池', state.current?.unassigned?.length || 0]];
    body.innerHTML = summaryHTML() + `<div class="af-board">
      ${alerts.map(a => `<div class="af-alert" role="alert">${text(a)}</div>`).join('')}
      <div class="af-toolbar">
        <div class="af-tabs">${tabs.map(([id, title, n]) => `<button data-af="tab" data-tab="${id}">${title}<b>${n}</b></button>`).join('')}</div>
        <label class="af-search">${icon('search')}<input type="search" value="${text(query)}" placeholder="搜索账号、访客或 IP" aria-label="搜索账号、访客或 IP"></label>
      </div>
      <div class="af-tips"><span class="af-hint"></span>
        <span class="af-high">${icon('crown')}主用户</span><span class="af-fixed">${icon('pin')}已固定</span><span>日均 Tokens</span>
      </div>
      <div class="af-grid"></div>
    </div>`;
    drawGrid();
  }

  function showDialog(title, content, action) {
    editor.innerHTML = `<div class="af-dialog-head"><h4 id="afEditorTitle">${title}</h4>
      <button class="modal-close" aria-label="关闭" data-af="cancel">&times;</button></div>
      <div class="af-dialog-content">${content}<div class="af-error" role="alert"></div></div>
      ${action ? `<div class="af-actions"><button class="af-btn" data-af="cancel">取消</button>
        <button class="af-btn af-primary" data-af="save">${action}</button></div>` : ''}`;
    editor.showModal();
  }

  function showRules() {
    const cfg = state.config;
    const dropped = state.current?.droppedPins || [];
    const history = (state.history || []).map(h =>
      `<li><time>${time(h.at)}</time>${text(h.note)}</li>`).join('');
    showDialog('分配规则与记录', `<div class="af-rules">
      <p>最近 ${cfg.windowDays} 天访问至少 ${cfg.minVisits} 次，且首次访问已满 24 小时的 IP 参与分配。${cfg.companyPrefixes.length ? '限定网段 ' + text(cfg.companyPrefixes.join('、')) : '不限制网段。'}</p>
      <p>按日均用量排名，每个正常账号优先分配一位主用户，日均门槛为 ${tokens(cfg.highDailyTokens)} Tokens。每组最多 ${cfg.maxCohort} 个 IP，优先保留手动固定。</p>
      <p>新会话优先使用亲和账号。命中亲和时不受账号并发上限限制，仍受用户并发、额度和上游限流约束。账号不可用时，改用共享池中的可用账号。</p>
      <dl><dt>自动重排</dt><dd>${state.autoEnabled ? '每 ' + state.intervalHours + ' 小时' : '已关闭'}</dd>
        <dt>上次运行</dt><dd>${time(state.lastRunAt)}</dd><dt>下次运行</dt><dd>${time(state.nextRunAt)}</dd>
        <dt>上次推送</dt><dd>${time(state.lastPushedAt)}</dd></dl>
      ${dropped.length ? `<h5>已失效的固定</h5>${dropped.map(p => `<p>${text(p.ip)} · ${text(p.account)} · ${text(p.reason)}</p>`).join('')}` : ''}
      <h5>最近变更</h5><ul>${history || '<li>暂无记录</li>'}</ul></div>`);
  }

  function updatePreview() {
    const choice = editor.querySelector('#afTarget');
    const group = groups.get(choice.value);
    const issue = group && targetIssue(editing, group);
    const save = editor.querySelector('[data-af="save"]');
    const same = editing.account === choice.value;
    const auto = !choice.value && pinned(editing);
    save.disabled = !!issue || (!group && !auto) || (same && pinned(editing));
    save.textContent = auto ? '解除固定' : same ? '固定到当前账号' : '确认并固定';
    let message = '重排时保留该绑定，已有会话继续使用原账号。';
    if (auto) message = '该 IP 将恢复自动分配，首选账号可能保持不变。';
    else if (!group) message = '请选择一个可用账号。';
    else if (issue) message = issue;
    else if (same && pinned(editing)) message = '已固定到此账号，可选择其他账号或恢复自动分配。';
    else if (high(editing) && group.people.some(p => p.ip !== editing.ip && high(p))) {
      message = '该组原主用户将重新分配。新绑定会在重排时保留。';
    } else if (!same && group.people.length >= maxSize()) {
      message = '目标组已满，一位自动分配的访客将让位，可能转入共享池。';
    }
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
      <p>当前账号　<strong>${text(v.account || '共享池')}</strong> · ${pinned(v) ? '手动固定' : v.account ? '自动分配' : '未绑定'}</p>
      <label for="afTarget">首选账号</label>
      <select id="afTarget"><option value=""${pinned(v) ? '' : ' disabled'}>${pinned(v) ? '恢复自动分配' : '选择目标账号'}</option>${options}</select>
      <p class="af-preview" aria-live="polite"></p>`, '确认并固定');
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
    tab = 'all';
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
    const payload = visitor ? { ip: visitor.ip, account: target || null } : {};
    const submit = editor.querySelector('[data-af="save"]');
    const original = submit.textContent;
    saving = true;
    submit.textContent = '正在推送…';
    editor.querySelector('.af-error').textContent = '';
    editor.querySelectorAll('button,select').forEach(el => { el.disabled = true; });
    try {
      await request(visitor ? '/pin' : '/recompute', payload);
    } catch (err) {
      if (!valid(ticket)) return;
      saving = false;
      submit.textContent = original;
      editor.querySelectorAll('button,select').forEach(el => { el.disabled = false; });
      editor.querySelector('.af-error').textContent = err.message;
      return;
    }
    if (!valid(ticket)) return;
    saving = false;
    editor.close();
    await load(ticket, true);
    if (!valid(ticket) || !state) return;
    const current = visitor && visitors.get(visitor.ip);
    if (current?.account) jump(current.account, current.ip);
    message(visitor ? (target ? '已固定到 ' + target : '已恢复自动分配') : '已重新分配并推送');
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
  body.addEventListener('dragover', ev => {
    if (!dragged) return;
    const target = ev.target.closest('[data-group]');
    if (target !== hoverTarget) {
      hoverTarget?.classList.remove('af-over', 'af-blocked');
      hoverTarget = target;
      if (target) {
        const name = target.dataset.group;
        const blocked = name === dragged.account ? '已在当前账号' : targetIssue(dragged, groups.get(name));
        target.classList.add(blocked ? 'af-blocked' : 'af-over');
        showHint(blocked || '松开后确认固定到 ' + name);
      } else showHint();
    }
    if (!target) return;
    ev.preventDefault();
    ev.dataTransfer.dropEffect = target.classList.contains('af-over') ? 'move' : 'none';
  });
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
  editor.addEventListener('change', ev => { if (ev.target.id === 'afTarget') updatePreview(); });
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
      showDialog('重新分配账号', '<p>将按最新用量和账号状态重新分组并推送到中转站。有效的手动固定会保留，自动分配的访客可能更换首选账号。</p>', '确认重新分配');
    }
    if (action === 'save') save();
  });

  async function load(ticket, pushed = false) {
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
    notice.textContent = '';
    if (editor.open) editor.close();
    editor.innerHTML = '';
    clearDrag();
    state = editing = groups = visitors = session = null;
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
