'use strict';
/* 管理台备份、种子导入与书签导入。 */
(function (ns) {
  const {
    api,
    writeErr,
    toast,
    esc,
    openModal,
    closeModal,
    checkField,
    formActions,
    textareaField,
    setFormError,
    submitWithGuard,
  } = ns;

  async function openSettings() {
    const r = await api('GET', '/api/settings');
    if (!r.ok) {
      toast(writeErr(r), 'error');
      return;
    }
    let site;
    try {
      site = JSON.parse(r.site || '{}');
    } catch {
      toast('站点配置格式无效', 'error');
      return;
    }
    openModal(
      '当前配置',
      '<p class="field-hint">以下为当前生效的站点配置。</p>' +
        '<pre class="settings-json">' +
        esc(JSON.stringify(site, null, 2)) +
        '</pre>'
    );
  }

  async function exportSnapshot() {
    const r = await api('GET', '/api/export');
    if (!r.ok) {
      toast(writeErr(r), 'error');
      return;
    }
    const { schemaVersion, revision, updatedAt, settings, pages } = r;
    const url = URL.createObjectURL(
      new Blob([JSON.stringify({ schemaVersion, revision, updatedAt, settings, pages }, null, 2)], {
        type: 'application/json',
      })
    );
    const link = document.createElement('a');
    link.href = url;
    link.download = 'menav-backup-v' + revision + '.json';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast('已导出备份 menav-backup-v' + revision + '.json', 'success');
  }

  const SEED_SETTING_KEYS = ['site', 'externalData', 'assets'];

  /* 预检备份顶层格式与旧版差异，避免把不兼容的旧备份直接提交到全站替换接口。 */
  function inspectSeedBackup(parsed) {
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      throw new Error('备份文件必须是 JSON 对象');
    if (!Array.isArray(parsed.pages) || !parsed.pages.length)
      throw new Error('数据文件必须包含非空 pages 数组');
    if (parsed.schemaVersion !== undefined && parsed.schemaVersion !== 1)
      throw new Error(
        '不支持的备份版本（schemaVersion=' + parsed.schemaVersion + '），请使用当前版本导出的备份'
      );
    if (parsed.settings !== undefined) {
      if (!parsed.settings || typeof parsed.settings !== 'object' || Array.isArray(parsed.settings))
        throw new Error('备份中的 settings 必须是对象');
      for (const [key, value] of Object.entries(parsed.settings)) {
        if (!SEED_SETTING_KEYS.includes(key)) throw new Error('备份包含不支持的配置键：' + key);
        if (typeof value !== 'string')
          throw new Error('备份中的 settings.' + key + ' 必须是 JSON 字符串');
        let parsedValue;
        try {
          parsedValue = JSON.parse(value);
        } catch {
          throw new Error('备份中的 settings.' + key + ' 不是有效 JSON');
        }
        if (!parsedValue || typeof parsedValue !== 'object' || Array.isArray(parsedValue))
          throw new Error('备份中的 settings.' + key + ' 必须是 JSON 对象');
      }
    }
    const warnings = [];
    if (parsed.schemaVersion === undefined) warnings.push('缺少版本标记');
    if (parsed.settings === undefined) warnings.push('缺少站点配置');
    const revision = Number.isSafeInteger(parsed.revision) ? parsed.revision : null;
    if (revision !== null) {
      const current = Number(String(ns.stateEtag || '').replace(/[^0-9]/g, ''));
      if (Number.isSafeInteger(current) && current > 0 && revision < current)
        warnings.push('备份版本 ' + revision + ' 早于当前版本 ' + current);
    }
    return { revision, warnings };
  }

  function openSeedImport() {
    const replacing = ns.state.pages.length > 0;
    openModal(
      '导入备份 JSON',
      '<form id="seed-form" novalidate>' +
        '<p class="field-hint">选择备份 JSON（最多 16 MB）。这是一次<strong>全站替换</strong>：现有页面、分类、站点与配置都会被覆盖，且不可撤销。导入成功后需发布才会更新公开站。</p>' +
        '<div class="form-field"><label for="seed-file">数据文件</label><input id="seed-file" type="file" accept=".json,application/json" required></div>' +
        '<p id="seed-preview" role="status"></p>' +
        (replacing ? checkField('reset', '我已确认：替换全部现有页面、站点和配置', false) : '') +
        formActions('导入并替换') +
        '</form>'
    );
    const form = document.getElementById('seed-form');
    let seed;
    let readToken = 0;
    document.getElementById('seed-file').addEventListener('change', async (event) => {
      const token = ++readToken;
      seed = undefined;
      setFormError('');
      document.getElementById('seed-preview').textContent = '';
      const file = event.target.files[0];
      if (!file) return;
      if (file.size > 16_000_000) {
        setFormError('文件超过 16 MB');
        return;
      }
      try {
        const parsed = JSON.parse(await file.text());
        if (token !== readToken) return;
        const info = inspectSeedBackup(parsed);
        seed = parsed;
        let preview = '已读取 ' + file.name + '，包含 ' + parsed.pages.length + ' 个页面';
        if (info.revision !== null) preview += '（备份版本 ' + info.revision + '）';
        if (info.warnings.length) {
          preview +=
            '。注意：这是旧版或种子格式备份，' +
            info.warnings.join('、') +
            '，导入后未提供的配置将为空';
        }
        document.getElementById('seed-preview').textContent = preview + '。';
      } catch (error) {
        if (token !== readToken) return;
        setFormError(error instanceof Error ? error.message : '无法读取数据文件');
      }
    });
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      submitWithGuard(form, async () => {
        if (!seed) {
          setFormError('请先选择有效的数据文件');
          return;
        }
        if (replacing && !document.getElementById('f-reset').checked) {
          setFormError('请先勾选确认替换现有数据');
          return;
        }
        const r = await api('POST', '/api/seed' + (replacing ? '?reset=1' : ''), seed);
        if (!r.ok) {
          setFormError(writeErr(r));
          return;
        }
        toast('已导入 ' + r.pages + ' 个页面、' + r.sites + ' 个站点', 'success');
        if (ns.resetSettings) ns.resetSettings();
        if (r.etag) ns.stateEtag = r.etag;
        closeModal();
        await ns.loadState({ silent: true });
      });
    });
  }

  /* ---------- 书签导入 ---------- */
  /* 统计 bookmarks 页当前内容,用于导入前的破坏性确认 */
  function bookmarksPageStats() {
    const page = ns.state.pages.find((p) => p.id === 'bookmarks');
    if (!page) return { cats: 0, sites: 0 };
    let cats = 0;
    let sites = 0;
    const walk = (list) => {
      for (const c of list) {
        cats++;
        sites += (c.sites || []).length;
        walk(c.categories || []);
      }
    };
    walk(page.categories || []);
    return { cats, sites };
  }

  function openImport() {
    openModal(
      '导入书签',
      '<form id="import-form" novalidate>' +
        '<div class="import-drop" id="import-drop" role="button" tabindex="0">' +
        '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 15.5V4"/><path d="m7.5 8.5 4.5-4.5 4.5 4.5"/><path d="M4 15v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3"/></svg>' +
        '<span class="import-drop-title">拖拽书签文件到这里</span>' +
        '<span class="import-drop-sub">或点击选择 .html 文件</span>' +
        '</div>' +
        '<input type="file" id="import-file" accept=".html,.htm,text/html" hidden>' +
        textareaField(
          'bookmark',
          '或手动粘贴书签 HTML(Netscape 格式)',
          '',
          '粘贴导出文件内容',
          '支持 Chrome / Firefox / Safari 导出的书签 HTML，最多 8 MB。导入会<strong>替换「书签」页的现有内容</strong>，其他页面保持不变。'
        ) +
        formActions('开始导入')
    );
    const drop = document.getElementById('import-drop');
    const fileInput = document.getElementById('import-file');
    const textarea = document.getElementById('f-bookmark');

    drop.addEventListener('click', () => fileInput.click());
    drop.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        fileInput.click();
      }
    });
    drop.addEventListener('dragover', (e) => {
      e.preventDefault();
      drop.classList.add('dragover');
    });
    drop.addEventListener('dragleave', () => drop.classList.remove('dragover'));
    drop.addEventListener('drop', (e) => {
      e.preventDefault();
      drop.classList.remove('dragover');
      if (e.dataTransfer.files.length) loadFile(e.dataTransfer.files[0]);
    });
    // 全局兜底:吞掉落到窗口其它位置的拖拽,避免浏览器直接打开文件卸载页面
    const swallow = (e) => e.preventDefault();
    document.addEventListener('dragover', swallow);
    document.addEventListener('drop', swallow);
    document.addEventListener('dragend', () => {
      document.removeEventListener('dragover', swallow);
      document.removeEventListener('drop', swallow);
    });

    fileInput.addEventListener('change', () => {
      if (fileInput.files.length) loadFile(fileInput.files[0]);
    });

    function loadFile(file) {
      if (file.size > 8_000_000) {
        setFormError('文件超过 8 MB，请缩减后再导入');
        return;
      }
      const reader = new FileReader();
      reader.onload = () => {
        textarea.value = reader.result;
        toast('已读取 ' + file.name + ',可确认后导入', 'success');
      };
      reader.readAsText(file);
    }

    const importForm = document.getElementById('import-form');
    importForm.addEventListener('submit', (e) => {
      e.preventDefault();
      submitWithGuard(importForm, async () => {
        const html = textarea.value.trim();
        if (!html) {
          setFormError('请先粘贴书签 HTML 或选择文件');
          return;
        }
        const stats = bookmarksPageStats();
        const doImport = async () => {
          const r = await api('POST', '/api/bookmarks', { html });
          if (r.ok) {
            let msg =
              '已导入 ' +
              (r.categories != null ? r.categories : 0) +
              ' 个分类、' +
              (r.sites != null ? r.sites : 0) +
              ' 个站点';
            if (r.truncated > 0) msg += '(另有 ' + r.truncated + ' 个超 4 层文件夹被截断)';
            msg += ',建议「立即发布」使公开站生效';
            toast(msg, 'success');
            closeModal();
            await ns.loadState({ silent: true });
          } else {
            setFormError(writeErr(r));
          }
        };
        // 破坏性替换:先确认当前「书签」页将被清空
        if (stats.cats > 0 || stats.sites > 0) {
          closeModal();
          ns.openConfirmDialog(
            '导入会替换「书签」页的现有内容：当前有 ' +
              stats.cats +
              ' 个分类、' +
              stats.sites +
              ' 个站点将被删除并重建，此操作不可撤销。\n建议先「导出备份」。',
            doImport,
            '确认导入并替换'
          );
        } else {
          await doImport();
        }
      });
    });
  }

  Object.assign(ns, { openSettings, exportSnapshot, openSeedImport, openImport });
})((window.MenavAdmin = window.MenavAdmin || {}));
