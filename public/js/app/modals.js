    // ============ 弹窗控制 ============

    function closeModal(id) {
      document.getElementById(id).classList.remove('active');
      if (id === 'modalOverlay' && typeof relayDetailKey !== 'undefined' && relayDetailKey) {
        resetRelayUserUsage();
        relayDetailKey = null;
        document.getElementById('modalBody').innerHTML = '';
        document.getElementById('modalTitle').textContent = '账号详情';
      }
      if (id === 'telecomLoginOverlay') stopTelecomLogin(true);
      if (id === 'affinityOverlay') resetAffinityView();
      if (id === 'modalOverlay' && _usageCharts[_detailIndex]) {
        _usageCharts[_detailIndex].dispose();
        delete _usageCharts[_detailIndex];
      }
      if (id === 'relayChartOverlay') relayChartOnClose();
      if (id === 'batchIpOverlay') stopBatchIpPoll();
      if (id === 'mgmtOverlay') {
        invalidateRelayMgmt();
        exitMgmtIpSelect(false);
      }
    }
    function resetSessionModals() {
      ['modal', 'mgmt', 'scheduler', 'affinity', 'batchIp', 'weight', 'relayChart'].forEach(function(name) {
        closeModal(name + 'Overlay');
        document.getElementById(name + 'Body').innerHTML = '';
      });
      _detailIndex = -1;
      document.getElementById('modalTitle').textContent = '账号详情';
      _batchIpTaskId = null;
      _batchIpSelectedIndexes = [];
      _weightEditIndex = -1;
      _weightEditName = null;
      weightsMap = {};
      weightsDetail = {};
      resetSchedulerView();
      resetRelayChart();
      resetTelecomLogin();
    }
    // 点击遮罩关闭:仅卡片详情(modalOverlay,纯浏览随时可关)保留;
    // 其余弹层含表单/登录态,误触遮罩关闭易丢输入,只能 × 或 Esc 关闭
    document.getElementById('modalOverlay').addEventListener('click', function(e){ if(e.target===e.currentTarget) closeModal('modalOverlay'); });
    document.addEventListener('keydown', function(e) {
      if (e.key !== 'Escape' || document.getElementById('affinityEditor').open) return;
      ['pwdOverlay','modalOverlay','mgmtOverlay','telecomLoginOverlay','weightOverlay','schedulerOverlay','affinityOverlay','relayChartOverlay','batchIpOverlay','ruMergeOverlay'].forEach(closeModal);
    });

