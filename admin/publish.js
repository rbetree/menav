'use strict';
/* 管理台发布与状态轮询。 */
(function (ns) {
  const { api, writeErr, toast } = ns;
  let statusTimer = null;
  let statusInFlight = null;
  let pollingAllowed = true;
  let publishInFlight = false;

  function setPublishButtonsBusy(busy) {
    const btn = document.getElementById('btn-publish');
    const forceBtn = document.getElementById('btn-force-rebuild');
    if (btn) btn.disabled = busy;
    if (forceBtn) forceBtn.disabled = busy;
    document.querySelectorAll('#publish-status [data-action="publish"]').forEach((el) => {
      el.disabled = busy;
    });
  }

  /* ---------- 立即发布 ---------- */
  async function publish(force = false) {
    if (publishInFlight) return;
    publishInFlight = true;
    const btn = document.getElementById('btn-publish');
    setPublishButtonsBusy(true);
    if (btn) btn.textContent = force ? '重建中…' : '发布中…';
    try {
      const r = await api('POST', force ? '/api/rebuild?force=1' : '/api/rebuild');
      if (r.ok) {
        toast(
          r.queued
            ? force
              ? '已开始强制重建，发布状态将自动更新'
              : '已开始构建，发布状态将自动更新'
            : r.pending
              ? '已有构建正在进行，新修改将随后发布'
              : force
                ? '当前没有需要重建的内容'
                : '当前没有待发布变更',
          'success'
        );
      } else if (r.status === 501 && r.detail) {
        toast('发布未生效:' + r.detail + '。变更已保留,配置后重试。', 'error');
      } else if (r.status === 0) {
        // 请求可能已被服务端受理，只丢失了响应；交给发布状态核对结果。
        toast('发布请求结果未确认，正在核对发布状态…', 'error');
      } else {
        toast(writeErr(r), 'error');
      }
    } finally {
      publishInFlight = false;
      setPublishButtonsBusy(false);
      if (btn) btn.textContent = '立即发布';
      await loadPublishStatus();
    }
  }

  function forceRebuild() {
    ns.openConfirmDialog(
      '强制重建会在内容没有变化时也创建 Pages 构建，用于让新的站点代码生效。\n构建期间公开站仍显示上一版本，确定继续？',
      () => publish(true),
      '确认强制重建'
    );
  }

  function scheduleStatusPoll(delay) {
    clearTimeout(statusTimer);
    statusTimer = null;
    if (!pollingAllowed || document.hidden) return;
    statusTimer = setTimeout(() => {
      void loadPublishStatus();
    }, delay);
  }

  async function loadPublishStatus() {
    clearTimeout(statusTimer);
    statusTimer = null;
    if (statusInFlight) return statusInFlight;
    statusInFlight = (async () => {
      const panel = document.getElementById('publish-status');
      const r = await api('GET', '/api/publish-status');
      if (!r.ok) {
        const msg = '发布状态暂不可用：' + writeErr(r);
        if (panel.dataset.msg !== msg) {
          panel.dataset.msg = msg;
          panel.textContent = msg;
        }
        return 15000;
      }
      // 人类语言:强调「有没有未发布改动」与「正在发布的是不是最新」；
      // 只有服务端核对后的已发布版本与当前版本一致，才能显示「已是最新」。
      const building = r.job && ['building', 'dispatching'].includes(r.job.status);
      const verified = !r.pending && r.publishedRevision === r.revision;
      let message;
      if (building) {
        message =
          r.pending || r.revision !== r.job.revision
            ? '正在发布…（你最近的修改将在下一轮发布）'
            : '正在发布…';
      } else if (!verified) {
        message = '有未发布的修改';
      } else {
        message = '已是最新';
      }
      if (r.job && r.job.status === 'failed') message = '发布失败：' + (r.job.error || '请重试');
      if (!r.wired) message += ' · 尚未配置发布服务';
      if (r.reconcileError) message += ' · 状态核对暂时不可用';
      if (panel.dataset.msg !== message) {
        panel.dataset.msg = message;
        panel.textContent = message;
      }
      const old = panel.querySelector('.publish-links');
      if (old) old.remove();
      const links = document.createElement('span');
      links.className = 'publish-links';
      if (r.job?.status === 'failed') {
        const retry = document.createElement('button');
        retry.type = 'button';
        retry.className = 'btn btn-sm';
        retry.dataset.action = 'publish';
        retry.textContent = '重新发布';
        links.append(' ', retry);
      }
      if (r.job?.url) {
        const link = document.createElement('a');
        link.href = r.job.url;
        link.textContent = '查看本次发布';
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        links.append(' · ', link);
      }
      panel.appendChild(links);
      return building ? 10000 : 60000;
    })();
    try {
      const delay = await statusInFlight;
      scheduleStatusPoll(delay);
    } finally {
      statusInFlight = null;
    }
  }

  /* 切页或标签页不可见时停止轮询，回到页面后立即核对一次。 */
  function startPublishPolling() {
    pollingAllowed = true;
    if (!document.hidden) void loadPublishStatus();
  }

  function stopPublishPolling() {
    pollingAllowed = false;
    clearTimeout(statusTimer);
    statusTimer = null;
  }

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      clearTimeout(statusTimer);
      statusTimer = null;
    } else if (pollingAllowed) {
      void loadPublishStatus();
    }
  });

  Object.assign(ns, {
    publish,
    forceRebuild,
    loadPublishStatus,
    startPublishPolling,
    stopPublishPolling,
  });
})((window.MenavAdmin = window.MenavAdmin || {}));
