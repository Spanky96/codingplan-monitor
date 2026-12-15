// ============ 平台渲染辅助(卡片行/环形/百分比,按平台)============
    // ============ 卡片渲染 ============

    function renderSegmentedUsageBar(pct, segments, options) {
      var today = options && options.today;
      var barPct = today ? today.to : pct;
      var color = getColorClass(pct);
      var segPct = 100 / segments;
      var segHtml = '';
      for (var i = 0; i < segments; i++) {
        var segStart = i * segPct;
        var fillW = Math.max(0, Math.min(100, (barPct - segStart) * 100 / segPct));
        var todayStart = today ? Math.max(0, Math.min(100, (today.from - segStart) * 100 / segPct)) : 0;
        var pastW = Math.min(fillW, todayStart);
        var stripe = pastW > 0 ? '<i class="seg-past" style="left:0;width:' + pastW + '%"></i>' : '';
        var charge = options && options.charge && color !== 'fill-exhausted' && fillW > todayStart
          ? '<i class="seg-charge" style="left:' + todayStart + '%;width:' + (fillW - todayStart) + '%"></i>' : '';
        var fill = Number.isFinite(pct) ? '<div class="seg-fill ' + color + '" style="width:' + fillW + '%"></div>' : '';
        segHtml += '<div class="seg">' + fill + stripe + charge + '</div>';
      }
      var theoPct = options && options.theoPct;
      var attrs = today ? ' tabindex="0" data-tooltip="' + esc(today.tip) + '" aria-label="' + esc(today.tip) + '"' : '';
      return '<div class="limit-bar-wrap"' + attrs + '><div class="limit-bar-seg">' + segHtml + '</div>'
        + (Number.isFinite(theoPct) && theoPct >= 0 ? '<div class="theo-marker" style="left:' + theoPct + '%"></div>' : '') + '</div>';
    }

    function renderUsageTension(pct, theoPct) {
      var ti = Number.isFinite(pct) ? tensionInfo(pct, theoPct) : null;
      var label = ti ? '<span style="color:' + ti.color + ';font-weight:500">' + ti.text + '</span>' : '<span></span>';
      return '<div class="tension-row">' + label + '<span style="color:var(--text-faint)">理论 ' + theoPct.toFixed(0) + '%</span></div>';
    }

    // 无限额度行(智谱无周限额 / OpenAI Pro 无 5 小时限):只显示 ∞,不画进度条。
    // ∞ 字形在正文字号下偏小,由 .limit-infinite 放大到与数值相称
    function renderUnlimitedRow(label) {
      return '<div class="limit-row"><div class="limit-label"><span class="limit-name">' + label + '</span><span class="limit-value limit-infinite">∞</span></div></div>';
    }

    function renderLimitRow(limit, weeklyDay) {
      if (limit._unlimited) {
        return renderUnlimitedRow(getLimitLabel(limit));
      }
      var pct = limit.percentage || 0;
      var label = getLimitLabel(limit);
      var value = '已用 ' + pct + '%';
      if ((limit.type === 'TIME_LIMIT' || limit.type === 'CREDIT_LIMIT') && limit.usage != null) value = (limit.currentValue||0) + '/' + limit.usage + ' (' + pct + '%)';
      var reset = limit.nextResetTime ? '重置 ' + formatTime(limit.nextResetTime) : '';

      // Segmented bar for 5-hour (unit=3) and weekly (unit=6): five workday budgets in the weekly bar
      var segments = 0;
      if (limit.unit === 3 || limit.unit === 6) segments = GLM_BAR_SEGMENTS;

      if (segments > 0) {
        var today = glmWeeklyDay(limit, weeklyDay);
        // Theoretical usage advances only inside GLM work hours.
        var periodMs = limit.unit === 3 ? GLM_PERIOD_5H_MS : GLM_PERIOD_WEEK_MS;
        var theoPct = limit.nextResetTime ? glmTheoPct(limit.nextResetTime, periodMs) : -1;
        var barHtml = renderSegmentedUsageBar(pct, segments, { today: today, theoPct: theoPct, charge: true });

        // Tension based on actual vs theoretical
        var tensionHtml = theoPct >= 0 ? renderUsageTension(pct, theoPct) : '';

        return '<div class="limit-row"><div class="limit-label"><span class="limit-name">' + label + '</span><span class="limit-value">' + value + '</span></div>'
          + barHtml + tensionHtml
          + (reset ? '<div style="font-size:11px;color:var(--text-faint);margin-top:2px">' + reset + '</div>' : '')
          + '</div>';
      }

      // Default simple bar for other limits
      return '<div class="limit-row"><div class="limit-label"><span class="limit-name">' + label + '</span><span class="limit-value">' + value + '</span></div>'
        + '<div class="limit-bar"><div class="limit-fill ' + getColorClass(pct) + '" style="width:' + Math.min(pct,100) + '%"></div></div>'
        + (reset ? '<div style="font-size:11px;color:var(--text-faint);margin-top:3px">' + reset + '</div>' : '') + '</div>';
    }

    // 平台标签 mini logo(/logo/* 由 server 映射到 docs/assets,与 README 共用同一份图标)
    // 路径带 API_PREFIX:子路径部署(域名/glm/)时页面不在根目录,
    // 绝对路径 /logo/* 会打到域名根导致 404,与前缀同源才能命中 server 的 /logo 路由
    function ptLogoSrc(name) {
      return API_PREFIX + '/logo/' + name;
    }

    var PLATFORM_LOGOS = {
      glm: ptLogoSrc('zhipu.png'),
      openai: ptLogoSrc('openai.svg'),
      yescode: ptLogoSrc('yescode.ico'),
      sub2api: ptLogoSrc('sub2api.svg'),
      huoli: ptLogoSrc('sub2api.svg'),
      volc: ptLogoSrc('volc.png'),
      volcc: ptLogoSrc('volc.png'),
      telecomjs: ptLogoSrc('telecom.ico'),
      qwen: ptLogoSrc('qwen.svg'),
      minimax: ptLogoSrc('minimax.svg'),
      stepfun: ptLogoSrc('stepfun.png')
    };

    function ptLogo(key) {
      var src = PLATFORM_LOGOS[key];
      return src ? '<img class="pt-logo" src="' + src + '" alt="" aria-hidden="true">' : '';
    }

    // ZenMux 黑章鱼在深色主题下不可见,按主题切换黑/白两版
    function ptZenmuxLogo() {
      return '<img class="pt-logo pt-light-only" src="' + ptLogoSrc('zenmux.svg') + '" alt="" aria-hidden="true">'
        + '<img class="pt-logo pt-dark-only" src="' + ptLogoSrc('zenmux-white.svg') + '" alt="" aria-hidden="true">';
    }

    function platformTag(platform, planType, alias) {
      if (platform === 'openai') return '<span class="platform-tag platform-openai">' + ptLogo('openai') + 'OpenAI</span>';
      if (platform === 'yescode') return '<span class="platform-tag platform-yescode">' + ptLogo('yescode') + 'YesCode</span>';
      if (platform === 'sub2api') return '<span class="platform-tag platform-sub2api">' + ptLogo('sub2api') + esc(alias || 'Sub2API') + '</span>';
      if (platform === 'huoli') return '<span class="platform-tag platform-huoli">' + ptLogo('huoli') + '火狸</span>';
      if (platform === 'volc') return planType === 'coding'
        ? '<span class="platform-tag platform-volcc">' + ptLogo('volcc') + '火山C</span>'
        : '<span class="platform-tag platform-volc">' + ptLogo('volc') + '火山A</span>';
      if (platform === 'telecomjs') return '<span class="platform-tag platform-telecomjs">' + ptLogo('telecomjs') + '智云</span>';
      if (platform === 'qwen') return '<span class="platform-tag platform-qwen">' + ptLogo('qwen') + '千问</span>';
      if (platform === 'minimax') return '<span class="platform-tag platform-minimax">' + ptLogo('minimax') + 'MiniMax</span>';
      if (platform === 'stepfun') return '<span class="platform-tag platform-stepfun">' + ptLogo('stepfun') + '阶跃星辰</span>';
      if (platform === 'jimeng') return '<span class="platform-tag platform-jimeng">即梦</span>';
      if (platform === 'zenmux') return '<span class="platform-tag platform-zenmux">' + ptZenmuxLogo() + 'ZenMux</span>';
      return '<span class="platform-tag platform-glm">' + ptLogo('glm') + '智谱</span>';
    }

    function renderSpendRow(label, spent, limit, lastReset, periodMs) {
      var pct = limit > 0 ? Math.min(100, (spent / limit) * 100) : 0;
      var pctRound = pct.toFixed(1).replace(/\.0$/, '');
      var value = '$' + (+spent).toFixed(2) + ' / $' + (+limit).toFixed(2) + ' (' + pctRound + '%)';
      var nextReset = lastReset ? new Date(lastReset).getTime() + periodMs : null;
      var resetTxt = nextReset ? '重置 ' + formatTime(nextReset) : '';

      var theoPct = -1;
      if (lastReset) {
        var elapsed = Date.now() - new Date(lastReset).getTime();
        if (elapsed > 0) theoPct = Math.min(100, (elapsed / periodMs) * 100);
      }

      var html = '<div class="limit-row"><div class="limit-label"><span class="limit-name">' + label + '</span><span class="limit-value">' + value + '</span></div>';
      html += '<div class="limit-bar-wrap"><div class="limit-bar"><div class="limit-fill ' + getColorClass(pct) + '" style="width:' + pct + '%"></div></div>';
      if (theoPct >= 0) html += '<div class="theo-marker" style="left:' + theoPct + '%"></div>';
      html += '</div>';

      if (theoPct >= 0) {
        var ti = tensionInfo(pct, theoPct);
        html += '<div class="tension-row"><span style="color:' + ti.color + ';font-weight:500">' + ti.text + '</span><span style="color:var(--text-faint)">理论 ' + theoPct.toFixed(0) + '%</span></div>';
      }

      if (resetTxt) html += '<div style="font-size:11px;color:var(--text-faint);margin-top:2px">' + resetTxt + '</div>';
      html += '</div>';
      return html;
    }

    function renderVolcRow(label, bucket, periodMs, segments) {
      var quota = (bucket && bucket.Quota) || 0;
      var used = (bucket && bucket.Used) || 0;
      var pct = quota > 0 ? Math.min(100, (used / quota) * 100) : 0;
      var pctRound = pct.toFixed(1).replace(/\.0$/, '');
      var value = used.toFixed(2) + ' / ' + quota + ' (' + pctRound + '%)';
      var resetMs = bucket && bucket.ResetTime ? new Date(bucket.ResetTime).getTime() : 0;
      var resetTxt = resetMs ? '重置 ' + formatTime(resetMs) : '';

      var theoPct = -1;
      if (resetMs) {
        var periodStart = resetMs - periodMs;
        var elapsed = Date.now() - periodStart;
        if (elapsed > 0) theoPct = Math.min(100, (elapsed / periodMs) * 100);
      }

      var html = '<div class="limit-row"><div class="limit-label"><span class="limit-name">' + label + '</span><span class="limit-value">' + value + '</span></div>';

      if (segments && segments > 0) {
        var segPct = 100 / segments;
        var segHtml = '';
        for (var i = 0; i < segments; i++) {
          var segStart = i * segPct;
          var segEnd = (i + 1) * segPct;
          var fillW = 0;
          if (pct >= segEnd) fillW = 100;
          else if (pct > segStart) fillW = ((pct - segStart) / segPct) * 100;
          segHtml += '<div class="seg"><div class="seg-fill ' + getColorClass(pct) + '" style="width:' + fillW + '%"></div></div>';
        }
        html += '<div class="limit-bar-wrap"><div class="limit-bar-seg">' + segHtml + '</div>';
      } else {
        html += '<div class="limit-bar-wrap"><div class="limit-bar"><div class="limit-fill ' + getColorClass(pct) + '" style="width:' + pct + '%"></div></div>';
      }

      if (theoPct >= 0) html += '<div class="theo-marker" style="left:' + theoPct + '%"></div>';
      html += '</div>';

      if (theoPct >= 0) {
        var ti = tensionInfo(pct, theoPct);
        html += '<div class="tension-row"><span style="color:' + ti.color + ';font-weight:500">' + ti.text + '</span><span style="color:var(--text-faint)">理论 ' + theoPct.toFixed(0) + '%</span></div>';
      }

      if (resetTxt) html += '<div style="font-size:11px;color:var(--text-faint);margin-top:2px">' + resetTxt + '</div>';
      html += '</div>';
      return html;
    }

    function volcMaxPct(usage) {
      var u = usage || {};
      var buckets = [u.AFPFiveHour, u.AFPWeekly, u.AFPMonthly];
      var max = 0;
      buckets.forEach(function(b) {
        var q = (b && b.Quota) || 0;
        var used = (b && b.Used) || 0;
        if (q > 0) max = Math.max(max, Math.min(100, (used / q) * 100));
      });
      return max;
    }

    // 火山C（CodingPlan）用量：QuotaUsage 数组，每项 { Level, Percent(已是百分数，如 2.6 = 2.6%), ResetTimestamp(unix秒) }
    function volcCQuota(usage, level) {
      var arr = (usage && usage.QuotaUsage) || [];
      for (var i = 0; i < arr.length; i++) {
        if (arr[i] && arr[i].Level === level) return arr[i];
      }
      return null;
    }
    // 火山C「月度」窗口实际周期：订阅首月窗口 ≈ [StartTime, EndTime]，实际约 32 天而非 30 天。
    // 若仍按 30 天反推窗口起点，会让起点落在未来 → elapsed<0 → 理论进度线不显示。故优先用订阅实际周期。
    function volcCodingMonthlyPeriodMs(acc) {
      var sub = (acc && acc.data && acc.data.subscription) || null;
      if (sub && sub.StartTime && sub.EndTime) {
        var start = new Date(sub.StartTime).getTime();
        var end = new Date(sub.EndTime).getTime();
        if (end > start) return end - start;
      }
      return 30 * 86400000;
    }
    function volcCMaxPct(usage) {
      var arr = (usage && usage.QuotaUsage) || [];
      var max = 0;
      arr.forEach(function(q) {
        var p = (q && typeof q.Percent === 'number') ? q.Percent : 0;
        max = Math.max(max, Math.min(100, p));
      });
      return max;
    }
    function renderVolcCrow(label, item, periodMs, segments) {
      var realPct = (item && typeof item.Percent === 'number') ? item.Percent : 0;
      var pct = Math.min(100, realPct);                       // 进度条宽度/颜色钳制到 100
      var pctRound = realPct.toFixed(1).replace(/\.0$/, '');  // 文本显示真实值（CodingPlan 允许超额，可能 >100%）
      var value = '已用 ' + pctRound + '%';
      var resetMs = item && item.ResetTimestamp ? item.ResetTimestamp * 1000 : 0;
      var resetTxt = resetMs ? '重置 ' + formatTime(resetMs) : '';

      var theoPct = -1;
      if (resetMs) {
        var periodStart = resetMs - periodMs;
        var elapsed = Date.now() - periodStart;
        if (elapsed > 0) theoPct = Math.min(100, (elapsed / periodMs) * 100);
      }

      var html = '<div class="limit-row"><div class="limit-label"><span class="limit-name">' + label + '</span><span class="limit-value">' + value + '</span></div>';

      if (segments && segments > 0) {
        var segPct = 100 / segments;
        var segHtml = '';
        for (var i = 0; i < segments; i++) {
          var segStart = i * segPct;
          var segEnd = (i + 1) * segPct;
          var fillW = 0;
          if (pct >= segEnd) fillW = 100;
          else if (pct > segStart) fillW = ((pct - segStart) / segPct) * 100;
          segHtml += '<div class="seg"><div class="seg-fill ' + getColorClass(pct) + '" style="width:' + fillW + '%"></div></div>';
        }
        html += '<div class="limit-bar-wrap"><div class="limit-bar-seg">' + segHtml + '</div>';
      } else {
        html += '<div class="limit-bar-wrap"><div class="limit-bar"><div class="limit-fill ' + getColorClass(pct) + '" style="width:' + pct + '%"></div></div>';
      }

      if (theoPct >= 0) html += '<div class="theo-marker" style="left:' + theoPct + '%"></div>';
      html += '</div>';

      if (theoPct >= 0) {
        var ti = tensionInfo(realPct, theoPct);
        html += '<div class="tension-row"><span style="color:' + ti.color + ';font-weight:500">' + ti.text + '</span><span style="color:var(--text-faint)">理论 ' + theoPct.toFixed(0) + '%</span></div>';
      }

      if (resetTxt) html += '<div style="font-size:11px;color:var(--text-faint);margin-top:2px">' + resetTxt + '</div>';
      html += '</div>';
      return html;
    }

    function yescodeDailySpent(d) {
      var plan = d.subscription_plan || {};
      var quota = plan.daily_balance || 0;
      if (quota <= 0) return 0;
      return Math.max(0, quota - (d.subscription_balance || 0));
    }

    function yescodeMaxPct(d) {
      var plan = d.subscription_plan || {};
      var dq = plan.daily_balance || 0;
      var dPct = dq > 0 ? Math.min(100, (yescodeDailySpent(d) / dq) * 100) : 0;
      var w = plan.weekly_limit > 0 ? Math.min(100, ((d.current_week_spend || 0) / plan.weekly_limit) * 100) : 0;
      var m = plan.monthly_spend_limit > 0 ? Math.min(100, ((d.current_month_spend || 0) / plan.monthly_spend_limit) * 100) : 0;
      return Math.max(dPct, w, m);
    }

    // sub2api 数据解包:新形状 {me, subscriptions, current, stats, checkin};旧 huoli 缓存为裸数组。
    // 注意 current 可能为 null(过期超 3 天已隐藏)——仅在旧缓存缺 current 键时才回退 subs[0]
    function sub2apiUnpack(d) {
      if (Array.isArray(d)) return { me: null, subs: d, sub: d[0] || null, stats: null };
      d = d || {};
      var subs = d.subscriptions || [];
      var sub = ('current' in d) ? (d.current || null) : (subs[0] || null);
      return { me: d.me || null, subs: subs, sub: sub, stats: d.stats || null };
    }

    // 签到徽标:今日已签到 ✓ / 未签到 / 签到 ✕(状态接口报错,如 Token 过期)
    function sub2apiCheckinBadge(ck) {
      if (!ck) return '';
      if (ck.checkedInToday === true) {
        var tip = ck.streakCurrent != null ? '连续签到 ' + ck.streakCurrent + ' 天' : '今日已签到';
        if (ck.todayBalanceCny != null || ck.todayNbPoints != null) {
          tip += ' · 今日奖励 ¥' + (+(ck.todayBalanceCny || 0)).toFixed(2) + (ck.todayNbPoints ? ' + ' + ck.todayNbPoints + ' NB点' : '');
        }
        return '<span class="level-badge level-badge-ok" title="' + esc(tip) + '">已签到 ✓</span>';
      }
      if (ck.checkedInToday === false) {
        return '<span class="level-badge level-badge-warn" title="约半小时内自动签到">未签到</span>';
      }
      if (ck.error) {
        return '<span class="level-badge level-badge-err" title="' + esc(ck.error) + '">签到 ✕</span>';
      }
      return '';
    }

    // fmtTokens 定义在 detail.js(线上生效版本:无 B 分支),跨文件共享

    function telecomMetrics(d, cachedAt) {
      d = d || {};
      var balance = +(d.balance || 0);
      var gift = +(d.platformGiftBalance || 0);
      var available = Math.max(0, balance + gift);
      var today = +(d.todayConsumption || 0);
      var yesterday = +(d.yesterdayConsumption || 0);
      var hasSevenDayStats = d.sevenDayConsumption != null;
      var sevenDays = +(hasSevenDayStats ? d.sevenDayConsumption
        : (d.thirtyDayConsumption != null ? d.thirtyDayConsumption : (d.timeRangeConsumption || 0)));
      var rangeDays = +(d.consumptionRangeDays != null ? d.consumptionRangeDays : (hasSevenDayStats ? 0 : 30));
      var avgDaily = d.averageDailyConsumption != null
        ? +(d.averageDailyConsumption || 0)
        : (rangeDays > 0 ? sevenDays / rangeDays : 0);
      var now = new Date(cachedAt || Date.now());
      var elapsedSeconds = now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds();
      var dayFraction = Math.max(1 / 24, elapsedSeconds / 86400);
      var projectedToday = today > 0 ? today / dayFraction : 0;
      var dailyRate = projectedToday > 0 ? projectedToday : avgDaily;
      var averageLabel = hasSevenDayStats ? '7日均' : '历史日均';
      return {
        balance: balance,
        gift: gift,
        available: available,
        today: today,
        projectedToday: projectedToday,
        avgDaily: avgDaily,
        dailyRate: dailyRate,
        rateBasis: projectedToday > 0 ? '按今日折算' : '按' + averageLabel,
        remainingDays: dailyRate > 0 ? available / dailyRate : null,
        yesterday: yesterday,
        sevenDays: sevenDays,
        rangeDays: rangeDays,
        averageLabel: averageLabel,
        hasSevenDayStats: hasSevenDayStats
      };
    }

    function telecomDaysText(days) {
      if (days == null || !isFinite(days)) return '暂无消耗';
      if (days < 1) return '不足 1 天';
      if (days >= 1000) return '超过 999 天';
      return Math.floor(days) + ' 天';
    }

    function isTelecomAuthError(acc) {
      if (!acc || (acc.platform || 'glm') !== 'telecomjs' || acc.success) return false;
      return /认证失败|无法访问系统资源|satoken.*(?:失效|过期)|未返回余额|超时|网络错误|\b401\b/i.test(acc.error || '');
    }

    function telecomReloginButton(index) {
      return '<div class="telecom-relogin-actions"><button class="btn-primary" onclick="event.stopPropagation();openTelecomLogin(' + index + ')">重新登录</button></div>';
    }

    function cardSkeletonBody() {
      return '<div class="card-loading-body">'
        + '<div class="skel-line w100 h14"></div>'
        + '<div class="skel-line w80"></div>'
        + '<div class="skel-line w60"></div>'
        + '<div class="skel-line w100"></div></div>';
    }

    function isUsagePending(acc) {
      return !!(acc && (acc.loading || acc.pending) && !acc.success && !acc.error);
    }

    // 千问套餐规格 -> 展示名
    function qwenSpecName(code) {
      if (!code) return '-';
      var map = { standard: 'Standard套餐', lite: 'Lite套餐', pro: 'Pro套餐' };
      return map[code] || code;
    }
    // 千问订阅状态 -> 中文
    function qwenStatusText(status) {
      var map = { VALID: '生效中', EXPIRED: '已过期', CANCELLED: '已取消' };
      return map[status] || status || '-';
    }
    // 「今日增量」读数校验与标注(后端随窗口下发 today:MiniMax 周窗口与中转站导入订阅共用);
    // 文案与智谱 glmWeeklyDay 同款:斜纹=今日之前累计,实色=今日起增量。
    // from === to(今日尚未新增)仍然有效:斜纹表示「截至今日首次观测的累计」
    function windowsContractDay(w) {
      var t = w && w.today;
      if (!t || !Number.isFinite(t.from) || !Number.isFinite(t.to) || !Number.isFinite(t.since)
        || t.from < 0 || t.to > 100 || t.from > t.to) return null;
      var time = new Date(t.since + 8 * 3600000).toISOString().slice(11, 16);
      var label = t.source === 'reset' ? '重置后' : t.source === 'midnight' ? '今日' : time + ' 起';
      var cells = +((t.to - t.from) / 20).toFixed(2);
      return { from: t.from, to: t.to, label: label + ' ' + cells + ' 格',
        tip: '今日 ' + time + ' 起 +' + cells + ' 格：' + (+t.from.toFixed(1)) + '% → ' + (+t.to.toFixed(1)) + '%。斜纹为今日之前累计。' };
    }

    // 百分比窗口行(千问 / MiniMax / 阶跃共用):分段进度条 + 理论水位线 + tension + 重置时间。
    // 传入 today(windowsContractDay 的结果)时分段条改为「斜纹=今日之前 + 实色与扫光=今日起」
    function qwenRow(label, pct, resetMs, periodMs, segments, today) {
      pct = Math.max(0, Math.min(100, pct || 0));
      var pctRound = pct.toFixed(1).replace(/\.0$/, '');
      var value = '已用 ' + pctRound + '%';
      var resetTxt = resetMs ? '重置 ' + formatTime(resetMs) : '';
      var theoPct = -1;
      if (resetMs) {
        var elapsed = Date.now() - (resetMs - periodMs);
        if (elapsed > 0) theoPct = Math.min(100, (elapsed / periodMs) * 100);
      }
      var html = '<div class="limit-row"><div class="limit-label"><span class="limit-name">' + label + '</span><span class="limit-value">' + value + '</span></div>';
      if (segments && segments > 0) {
        html += renderSegmentedUsageBar(pct, segments, { theoPct: theoPct, today: today, charge: !!today });
      } else {
        html += '<div class="limit-bar-wrap"><div class="limit-bar"><div class="limit-fill ' + getColorClass(pct) + '" style="width:' + pct + '%"></div></div>';
        if (theoPct >= 0) html += '<div class="theo-marker" style="left:' + theoPct + '%"></div>';
        html += '</div>';
      }
      if (theoPct >= 0) html += renderUsageTension(pct, theoPct);
      if (resetTxt) html += '<div style="font-size:11px;color:var(--text-faint);margin-top:2px">' + resetTxt + '</div>';
      return html + '</div>';
    }

    // MiniMax 用量窗口行:后端归一化为 usage.windows = [{label, usedPct 或 used+quota, resetMs, periodMs, segments?, today?}]
    // 百分比窗口复用 qwenRow;周窗口带 today 时画出今日斜纹。
    // 计数窗口(如视频赠送 0/3)按 quota 等分(每段=1 次),颜色按整体用量百分比
    function minimaxWindowRow(w) {
      if (typeof w.usedPct === 'number') {
        var segments = w.segments || 0;
        return qwenRow(w.label, w.usedPct, w.resetMs, w.periodMs, segments, segments > 0 ? windowsContractDay(w) : null);
      }
      var used = w.used || 0, quota = w.quota || 0;
      var pct = quota > 0 ? Math.min(100, (used / quota) * 100) : 0;
      var html = '<div class="limit-row"><div class="limit-label"><span class="limit-name">' + esc(w.label || '') + '</span><span class="limit-value">' + used + '/' + quota + '已用</span></div>';
      if (quota > 0) {
        // 计数窗口按 quota 等分(视频赠送 quota=3 → 3 段),前 used 段填满
        var colorClass = getColorClass(pct);
        var segHtml = '';
        for (var i = 0; i < quota; i++) {
          var fillW = i < used ? 100 : 0;
          segHtml += '<div class="seg"><div class="seg-fill ' + colorClass + '" style="width:' + fillW + '%"></div></div>';
        }
        html += '<div class="limit-bar-wrap"><div class="limit-bar-seg">' + segHtml + '</div></div>';
      } else {
        html += '<div class="limit-bar-wrap"><div class="limit-bar"><div class="limit-fill ' + getColorClass(pct) + '" style="width:' + pct + '%"></div></div></div>';
      }
      if (w.resetMs) html += '<div style="font-size:11px;color:var(--text-faint);margin-top:2px">重置 ' + formatTime(w.resetMs) + '</div>';
      html += '</div>';
      return html;
    }
    function minimaxUsageRows(usage) {
      var ws = (usage && Array.isArray(usage.windows)) ? usage.windows : [];
      return ws.map(minimaxWindowRow).join('');
    }
    function minimaxMaxPct(usage) {
      var ws = (usage && Array.isArray(usage.windows)) ? usage.windows : [];
      if (!ws.length) return 0;
      return Math.max.apply(null, ws.map(function(w) {
        if (w.weightExcluded) return 0; // 视频赠送等赠送额度不参与紧张度
        return typeof w.usedPct === 'number' ? w.usedPct : (w.quota > 0 ? Math.min(100, ((w.used || 0) / w.quota) * 100) : 0);
      }));
    }

    function fmtZenmuxFlow(value) {
      var n = Number(value) || 0;
      return n.toFixed(2).replace(/\.00$/, '').replace(/(\.\d)0$/, '$1');
    }

    function zenmuxWindowRow(w) {
      var used = Number(w && w.used) || 0, quota = Number(w && w.quota) || 0;
      var pct = typeof w.usedPct === 'number' ? w.usedPct : (quota > 0 ? used / quota * 100 : 0);
      pct = Math.max(0, Math.min(100, pct));
      var resetMs = Number(w && w.resetMs) || 0;
      var periodMs = Number(w && w.periodMs) || 0;
      var theoPct = -1;
      if (resetMs && periodMs) {
        theoPct = Math.max(0, Math.min(100, (Date.now() - (resetMs - periodMs)) / periodMs * 100));
      }
      var segments = periodMs === 5 * 3600000 ? 5 : (periodMs === 7 * 86400000 ? 7 : 0);
      var value = fmtZenmuxFlow(used) + '/' + fmtZenmuxFlow(quota) + ' Flow (' + pct.toFixed(1).replace(/\.0$/, '') + '%)';
      var html = '<div class="limit-row"><div class="limit-label"><span class="limit-name">' + esc((w && w.label) || '额度') + '</span><span class="limit-value">' + value + '</span></div>';
      if (segments) {
        var segPct = 100 / segments, segHtml = '';
        for (var i = 0; i < segments; i++) {
          var start = i * segPct, end = (i + 1) * segPct, fill = pct >= end ? 100 : (pct > start ? (pct - start) / segPct * 100 : 0);
          segHtml += '<div class="seg"><div class="seg-fill ' + getColorClass(pct) + '" style="width:' + fill + '%"></div></div>';
        }
        html += '<div class="limit-bar-wrap"><div class="limit-bar-seg">' + segHtml + '</div>';
      } else {
        html += '<div class="limit-bar-wrap"><div class="limit-bar"><div class="limit-fill ' + getColorClass(pct) + '" style="width:' + pct + '%"></div></div>';
      }
      if (theoPct >= 0) html += '<div class="theo-marker" style="left:' + theoPct + '%"></div>';
      html += '</div>';
      if (theoPct >= 0) {
        var ti = tensionInfo(pct, theoPct);
        html += '<div class="tension-row"><span style="color:' + ti.color + ';font-weight:500">' + ti.text + '</span><span style="color:var(--text-faint)">理论 ' + theoPct.toFixed(0) + '%</span></div>';
      }
      if (resetMs) html += '<div style="font-size:11px;color:var(--text-faint);margin-top:2px">重置 ' + formatTime(resetMs) + '</div>';
      return html + '</div>';
    }

    function zenmuxUsageRows(usage) {
      return ((usage && usage.windows) || []).map(zenmuxWindowRow).join('');
    }

    function zenmuxAccountStatusText(status) {
      return ({ healthy: '正常', monitored: '受监控', abusive: '受限', suspended: '已暂停', banned: '已封禁' })[status] || (status || '-');
    }

    // 阶跃 credit 大数缩写：>=1e8 → x.xx亿，>=1e4 → x.x万，否则原样（如 2930）
    function fmtStepfunCredits(v) {
      var n = Number(v) || 0;
      if (n >= 1e8) { var y = (n / 1e8).toFixed(2); return y.replace(/\.?0+$/, '') + '亿'; }
      if (n >= 1e4) { var w = (n / 1e4).toFixed(1); return w.replace(/\.0$/, '') + '万'; }
      return String(n);
    }

    // 阶跃「今日积分」行：今日（北京时间）消耗 credit + 调用次数；无数据返回空串
    function stepfunTodayRow(usage) {
      var t = usage && usage.today;
      if (!t || t.credits == null) return '';
      var calls = t.calls ? ' · ' + t.calls + '次' : '';
      // 阶跃官方按 Credits 计费,非真实 Token——用 title 说明口径
      return '<div class="limit-row" title="阶跃 Credits 计费口径，非 Token 用量"><div class="limit-label"><span class="limit-name">今日积分</span>'
        + '<span class="limit-value">' + esc(fmtStepfunCredits(t.credits)) + calls + '</span></div></div>';
    }
