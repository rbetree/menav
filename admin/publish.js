'use strict';
/* 管理台发布与状态轮询。 */
(function (ns) {
  const { api, writeErr, toast } = ns;
  let statusTimer;

  /* ---------- 立即发布 ---------- */
  async function publish(force = false) {
    const btn = document.getElementById('btn-publish');
    const forceBtn = document.getElementById('btn-force-rebuild');
    btn.disabled = true;
    if (forceBtn) forceBtn.disabled = true;
    btn.textContent = force ? '重建中…' : '发布中…';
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
      } else {
        toast(writeErr(r), 'error');
      }
    } finally {
      btn.disabled = false;
      if (forceBtn) forceBtn.disabled = false;
      btn.textContent = '立即发布';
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

  async function loadPublishStatus() {
    clearTimeout(statusTimer);
    const panel = document.getElementById('publish-status');
    const r = await api('GET', '/api/publish-status');
    if (!r.ok) {
      const msg = '发布状态暂不可用：' + writeErr(r);
      if (panel.dataset.msg !== msg) {
        panel.dataset.msg = msg;
        panel.textContent = msg;
      }
      statusTimer = setTimeout(loadPublishStatus, 15000);
      return;
    }
    const labels = {
      dispatching: '正在创建构建',
      building: '正在发布',
      published: '已发布',
      failed: '发布失败',
    };
    // 人类语言:强调「有没有未发布改动」与「正在发布的是不是最新」
    let message;
    if (r.job && ['building', 'dispatching'].includes(r.job.status)) {
      message = r.pending ? '正在发布…（你最近的修改将在下一轮发布）' : '正在发布…';
    } else if (r.pending) {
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
    statusTimer = setTimeout(
      loadPublishStatus,
      r.job && ['building', 'dispatching'].includes(r.job.status) ? 10000 : 60000
    );
  }

  Object.assign(ns, { publish, forceRebuild, loadPublishStatus });
})((window.MenavAdmin = window.MenavAdmin || {}));
