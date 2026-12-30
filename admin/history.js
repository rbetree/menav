'use strict';
/* 管理台历史快照与一键回滚。 */
(function (ns) {
  const { api, writeErr, toast, esc } = ns;

  async function loadHistory() {
    const box = document.getElementById('history-list');
    if (!box) return;
    const r = await api('GET', '/api/history');
    if (!r.ok) {
      box.textContent = '历史快照暂不可用：' + writeErr(r);
      return;
    }
    const items = Array.isArray(r.data) ? r.data : [];
    if (!items.length) {
      box.textContent = '暂无历史快照（导入备份或书签替换前会自动保存）。';
      return;
    }
    box.innerHTML = items
      .map(
        (item) =>
          '<p class="field-hint">#' +
          item.id +
          ' · 版本 ' +
          item.revision +
          ' · ' +
          esc(item.reason) +
          ' · ' +
          esc(new Date(item.createdAt).toLocaleString()) +
          ' <button type="button" class="btn btn-sm" data-action="history-rollback" data-id="' +
          item.id +
          '">回滚到此快照</button></p>'
      )
      .join('');
  }

  async function rollbackHistory(id) {
    const r = await api('POST', '/api/history/' + encodeURIComponent(id) + '/rollback', {});
    if (!r.ok) {
      toast('回滚失败：' + writeErr(r), 'error');
      return;
    }
    const publish = r.publish || {};
    if (publish.wired === false) {
      toast('已恢复快照，发布服务未配置，公开站未更新', 'success');
    } else if (publish.ok === false) {
      toast('已恢复快照，但发布触发失败：' + (publish.error || '请稍后在后台重试发布'), 'error');
    } else {
      toast('已恢复快照并触发发布，发布状态将自动更新', 'success');
    }
    if (ns.resetSettings) ns.resetSettings();
    if (r.etag) ns.stateEtag = r.etag;
    await ns.loadState({ silent: true });
    await loadHistory();
    ns.loadPublishStatus();
  }

  Object.assign(ns, { loadHistory, rollbackHistory });
})((window.MenavAdmin = window.MenavAdmin || {}));
