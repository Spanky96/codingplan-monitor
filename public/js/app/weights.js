    // ============ 权重徽标与配置(管理员)============

    function weightBadgeHTML(name, i) {
      // 仅管理员可见(点击可配置);非管理员不显示权重数字
      if (!isAdmin()) return '';
      var w = weightsMap[name];
      if (w == null) return '';
      var cls = 'weight-badge ' + (w === 0 ? 'w-0' : w <= 3 ? 'w-low' : w <= 7 ? 'w-mid' : 'w-high');
      return '<span class="' + cls + '" onclick="event.stopPropagation();openWeightConfig(' + i + ')" title="点击查看权重与调度策略" style="cursor:pointer">' + w.toFixed(1) + '</span>';
    }

    function loadWeights() {
      // 权重对所有用户可见:游客拿到公开账号权重(后端按 isPublic 过滤),管理员拿全量 + detail
      var session = captureAdminSession();
      var p = session.password || '';
      var url = API_PREFIX + '/api/weights?detail=1';
      if (p) url += '&password=' + encodeURIComponent(p);
      fetch(url)
        .then(function(r){return r.json()})
        .then(function(d){
          if (!d || !isCurrentAdminSession(session)) return;
          // 管理员:{weights, detail};游客:纯 {name:weight};出错置空
          weightsMap = d.weights ? d.weights : (d.error ? {} : d);
          weightsDetail = {};
          (d.detail || []).forEach(function(x){ if (x && x.name != null) weightsDetail[x.name] = x; });
          if (accountsData.length) renderCards(accountsData);
        }).catch(function(){});
    }

    // ============ 权重配置弹窗(本地账号与中转站导入订阅共用)============
    // 两处只有「基础用量说明 / 默认权重文案 / 预览附注 / 回调」不同,控件 id 以 prefix 区分
    function weightConfigFormHTML(options) {
      var cfg = options.config;
      function option(code, text) {
        return '<option value="' + code + '"' + (cfg.strategy === code ? ' selected' : '') + '>' + text + '</option>';
      }
      function oninput() { return 'oninput="' + options.preview + '()"'; }
      return '<div class="form-group"><label class="form-label">账号</label><div style="font-weight:600">' + esc(options.name) + '</div></div>'
        + '<div class="form-group"><label class="form-label">基础用量</label><div id="' + options.prefix + 'base_info" style="color:var(--text-mute);font-size:13px">-</div></div>'
        + '<div class="form-group"><label class="form-label">' + options.defaultLabel + '</label><input class="form-input" type="number" min="0" max="10" step="1" id="' + options.prefix + 'default" value="' + cfg.defaultWeight + '" ' + oninput() + '></div>'
        + '<div class="form-row"><div class="form-group"><label class="form-label">权重策略</label><select class="form-input" id="' + options.prefix + 'strategy" onchange="' + options.preview + '()">'
          + option('B', 'B 倍率(默认 ×1)') + option('A', 'A 固定值') + option('C', 'C 最高值(上限)') + option('D', 'D 固定加减')
          + '</select></div>'
          + '<div class="form-group"><label class="form-label">策略值</label><input class="form-input" type="number" step="any" id="' + options.prefix + 'value" value="' + cfg.value + '" ' + oninput() + '></div></div>'
        + '<div class="form-group"><label class="form-label">预览最终权重</label><div style="font-size:22px;font-weight:700;color:var(--accent)">W <span id="' + options.prefix + 'preview">-</span> <span style="font-size:12px;color:var(--text-faint);font-weight:400">' + options.note + '</span></div></div>'
        + '<div class="form-actions"><button class="btn-default" onclick="closeModal(\'weightOverlay\')">取消</button><button class="btn-primary" onclick="' + options.save + '()">保存</button></div>';
    }

    // 读取弹窗输入:预览与保存共用同一套回退——默认权重留空/非法时沿用当前配置(未配置过则 1),
    // 策略值非法时取 1;保证「预览多少就保存多少」
    function weightConfigFormValues(prefix, config) {
      var dw = parseFloat(document.getElementById(prefix + 'default').value);
      var value = parseFloat(document.getElementById(prefix + 'value').value);
      return {
        defaultWeight: isFinite(dw) ? dw : (config.defaultWeight != null ? config.defaultWeight : 1),
        strategy: document.getElementById(prefix + 'strategy').value,
        value: isFinite(value) ? value : 1
      };
    }

    function showWeightConfigDialog(options) {
      document.getElementById('weightBody').innerHTML = weightConfigFormHTML(options);
      options.updatePreview();
      document.getElementById('weightOverlay').classList.add('active');
    }

    // 前端复刻后端策略,用于弹窗实时预览
    function applyStrategyFE(base, strategy, value) {
      if (base == null) return null;
      if (strategy === 'A') return value;
      if (strategy === 'B') return base * value;
      if (strategy === 'C') return Math.min(base, value);
      if (strategy === 'D') return base + value;
      return base;
    }
    function clamp10FE(x) { return Math.max(0, Math.min(10, Math.round(x * 10) / 10)); }

    function updateWeightPreview() {
      var det = weightsDetail[_weightEditName] || {};
      var base = (det.base != null) ? det.base : null;
      var values = weightConfigFormValues('w_', { defaultWeight: det.defaultWeight });
      // 有 usage(base)→ 当前权重 + 所选策略;无 usage → 默认权重
      var raw = (base == null) ? values.defaultWeight : applyStrategyFE(base, values.strategy, values.value);
      document.getElementById('w_preview').textContent = clamp10FE(raw).toFixed(1);
      var baseInfo;
      if (base == null) {
        baseInfo = '无法获取 usage → 使用默认权重 ' + clamp10FE(values.defaultWeight).toFixed(1);
      } else if (det.platform === 'telecomjs') {
        var days = det.noConsumption ? '暂无历史消费' : ((det.remainingDays || 0).toFixed(1) + ' 天');
        var coding = det.codingAverage == null ? '暂无 CodingPlan 样本' : ('CodingPlan 均分 ' + det.codingAverage.toFixed(1));
        baseInfo = '可用 ' + days + ' → 容量分 ' + det.capacityScore
          + '；' + coding + '，压力 ×' + det.codingPressure.toFixed(2)
          + '；' + (det.peak ? '14:00–18:00 高峰' : '非高峰') + ' ×' + det.timeMultiplier
          + '；base ' + base.toFixed(2);
      } else {
        baseInfo = '当前权重(base)= ' + base + ',配合所选策略计算(默认权重仅兜底)';
      }
      document.getElementById('w_base_info').textContent = baseInfo;
    }

    function openWeightConfig(i) {
      var acc = accAt(i);
      if (!acc) return;
      var det = weightsDetail[acc.name] || {};
      if (det.scheduling && det.scheduling.managed) {
        openScheduler(acc.name);
        return;
      }
      var cfg = {
        defaultWeight: (det.defaultWeight != null) ? det.defaultWeight : 1,
        strategy: det.strategy || 'B',
        value: (det.configValue != null) ? det.configValue : 1
      };
      _weightEditIndex = i; _weightEditName = acc.name;
      showWeightConfigDialog({ name: acc.name, config: cfg, prefix: 'w_',
        defaultLabel: '默认权重(token 失效 / 无缓存时使用,0~10)', note: '(钳制到 0~10)',
        preview: 'updateWeightPreview', save: 'saveWeightConfig', updatePreview: updateWeightPreview });
    }

    function saveWeightConfig() {
      var i = _weightEditIndex;
      var det = weightsDetail[_weightEditName] || {};
      var body = weightConfigFormValues('w_', { defaultWeight: det.defaultWeight });
      var session = captureAdminSession();
      fetch(API_PREFIX + '/api/weights/config/' + i, { method: 'PUT', headers: authHeaders(), body: JSON.stringify(body) })
        .then(function(r){return r.json()})
        .then(function(d){
          if (!isCurrentAdminSession(session)) return;
          if (d.error) { alert('保存失败: ' + d.error); return; }
          closeModal('weightOverlay');
          loadWeights();   // 刷新徽标
        }).catch(function(e){ if (isCurrentAdminSession(session)) alert('请求失败: ' + e.message); });
    }

