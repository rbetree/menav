'use strict';
/* 管理台站点设置表单。 */
(function (ns) {
  const {
    esc,
    toast,
    api,
    writeErr,
    setFormError,
    submitWithGuard,
    formFieldClass,
    textField,
    switchField,
    selectField,
  } = ns;

  function socialRow(item = {}) {
    return (
      '<div class="social-row" data-social-row>' +
      '<input class="social-name" type="text" value="' +
      esc(item.name || '') +
      '" placeholder="名称">' +
      '<input class="social-url" type="text" value="' +
      esc(item.url || '') +
      '" placeholder="https://example.com">' +
      '<input class="social-icon" type="text" value="' +
      esc(item.icon || '') +
      '" placeholder="fab fa-github">' +
      '<button type="button" class="btn btn-sm" data-social-icon>图标</button>' +
      '<button type="button" class="btn btn-sm" data-social-remove>删除</button>' +
      '</div>'
    );
  }

  function socialEditor(items) {
    const list = Array.isArray(items) ? items : [];
    return (
      '<div class="form-field form-field--wide"><label>社交链接</label>' +
      '<div class="social-editor" id="social-editor">' +
      list.map((item) => socialRow(item)).join('') +
      '</div>' +
      '<div class="field-actions"><button type="button" class="btn btn-sm" id="social-add">添加链接</button></div>' +
      '<div class="field-hint">名称、链接和图标分别填写；图标可点「图标」选择。</div></div>'
    );
  }

  function bindSocialEditor() {
    const editor = document.getElementById('social-editor');
    if (!editor) return;
    document.getElementById('social-add')?.addEventListener('click', () => {
      editor.insertAdjacentHTML('beforeend', socialRow());
    });
    editor.addEventListener('click', (event) => {
      const remove = event.target.closest('[data-social-remove]');
      if (remove) {
        remove.closest('[data-social-row]').remove();
        return;
      }
      const pick = event.target.closest('[data-social-icon]');
      if (pick) {
        const input = pick.closest('[data-social-row]').querySelector('.social-icon');
        ns.iconPicker.open(input, { title: '选择图标' });
      }
    });
  }

  function colorField(name, label, value, hint) {
    const normalized = String(value || '')
      .trim()
      .replace(/^#/, '');
    const safe = /^[0-9a-f]{6}$/i.test(normalized) ? normalized : '339af0';
    return (
      '<div class="' +
      formFieldClass() +
      '"><label for="f-' +
      name +
      '">' +
      label +
      '</label><div class="color-field">' +
      '<input type="color" id="f-' +
      name +
      '-picker" value="#' +
      safe +
      '" aria-label="' +
      esc(label) +
      '">' +
      '<input id="f-' +
      name +
      '" name="' +
      name +
      '" type="text" value="' +
      esc(normalized) +
      '" placeholder="如 4f8ff7（不带 #）" maxlength="7">' +
      '</div>' +
      (hint ? '<div class="field-hint">' + hint + '</div>' : '') +
      '</div>'
    );
  }

  function bindColorField(name) {
    const picker = document.getElementById('f-' + name + '-picker');
    const input = document.getElementById('f-' + name);
    if (!picker || !input) return;
    picker.addEventListener('input', () => {
      input.value = picker.value.replace(/^#/, '');
    });
    input.addEventListener('input', () => {
      const value = input.value.trim().replace(/^#/, '');
      if (/^[0-9a-f]{6}$/i.test(value)) picker.value = '#' + value;
    });
  }

  /* 站点设置的分组卡片：短字段自动并排，长字段占满一行。 */
  function settingsCard(title, body, columns) {
    return (
      '<section class="card settings-card">' +
      '<header class="card-head"><h3 class="card-title">' +
      esc(title) +
      '</h3></header>' +
      '<div class="card-body"><div class="settings-grid' +
      (columns === 3 ? ' settings-grid--three' : '') +
      '">' +
      body +
      '</div></div></section>'
    );
  }

  /* 数字字段(留空表示不修改) */
  function numberField(name, label, value, placeholder, hint, wide) {
    return (
      '<div class="' +
      formFieldClass(wide) +
      '"><label for="f-' +
      name +
      '">' +
      label +
      '</label><input id="f-' +
      name +
      '" name="' +
      name +
      '" type="number" min="0" value="' +
      esc(value == null ? '' : value) +
      '" placeholder="' +
      esc(placeholder || '') +
      '">' +
      (hint ? '<div class="field-hint">' + hint + '</div>' : '') +
      '</div>'
    );
  }

  /* 站点级配置(身份/外观/字体/资料/社交/安全/RSS/GitHub)的可视化编辑。 */
  let settingsCache = null;
  let settingsEtag = null;
  ns.resetSettings = () => {
    settingsCache = null;
    settingsEtag = null;
  };

  async function loadSettings(force = false) {
    if (settingsCache && !force) return settingsCache;
    const r = await api('GET', '/api/settings');
    if (r.ok) {
      settingsCache = r;
      settingsEtag = r.etag || null;
    }
    return r;
  }

  async function openSiteConfig() {
    ns.showSiteConfigPage();
    const content = document.getElementById('site-config-content');
    content.innerHTML = '<p class="field-hint">正在加载站点配置…</p>';
    const r = await loadSettings(true);
    if (!r.ok) {
      content.innerHTML = '<p class="form-error">' + esc(writeErr(r)) + '</p>';
      return;
    }
    let site = {};
    let assets = {};
    try {
      site = JSON.parse(r.site || '{}');
    } catch {
      content.innerHTML =
        '<p class="form-error">站点配置格式损坏，请先导出备份并修复后再保存。</p>';
      return;
    }
    try {
      assets = JSON.parse(r.assets || '{}');
    } catch {
      content.innerHTML =
        '<p class="form-error">图片资源格式损坏，请先导出备份并修复后再保存。</p>';
      return;
    }
    const theme = site.theme || {};
    const icons = site.icons || {};
    const profile = site.profile || {};
    const fonts = site.fonts || {};
    const security = site.security || {};
    const rss = site.rss || {};
    const rssArticles = rss.articles || {};
    const rssFetch = rss.fetch || {};
    const gh = site.github || {};
    const social = Array.isArray(site.social) ? site.social : [];
    const schemes = Array.isArray(security.allowedSchemes) ? security.allowedSchemes : [];
    const assetOptions = Object.keys(assets).map((key) => ({ value: key, label: key }));
    const faviconOptions = [{ value: '', label: '(使用默认 menav.svg)' }].concat(assetOptions);
    const logoOptions = [{ value: '', label: '(不设置)' }].concat(assetOptions);

    document.getElementById('site-config-content').innerHTML =
      '<form id="site-config-form" novalidate>' +
      settingsCard(
        '站点身份',
        textField('sc-title', '站点标题', site.title, '例如：我的导航') +
          textField('sc-author', '作者', site.author, '') +
          textField('sc-description', '站点描述', site.description, 'meta description', '', true) +
          textField('sc-logo-text', '侧栏 Logo 文字', site.logo_text, '', '', true) +
          selectField(
            'sc-favicon',
            '站点图标',
            faviconOptions,
            site.favicon || '',
            '只能选择站点已有的图片资源（避免发布后 404）'
          ) +
          selectField(
            'sc-logo',
            'Logo 图片',
            logoOptions,
            site.logo || '',
            '侧栏品牌图，优先于站点图标；只能选择已有资源'
          )
      ) +
      settingsCard(
        'SEO 与页脚',
        textField('sc-keywords', '关键词', site.keywords, 'meta keywords，逗号分隔') +
          textField('sc-footer', '页脚文字', site.footer, '显示在侧栏底部')
      ) +
      settingsCard(
        '外观',
        selectField(
          'sc-theme',
          '默认外观',
          [
            { value: 'system', label: '跟随系统' },
            { value: 'dark', label: '深色' },
            { value: 'light', label: '浅色' },
          ],
          theme.mode || 'system'
        ) +
          selectField(
            'sc-icons-mode',
            '站点图标模式',
            [
              { value: 'favicon', label: '自动获取网站图标' },
              { value: 'manual', label: '仅使用手动图标' },
            ],
            icons.mode || 'favicon',
            '手动模式不请求第三方 favicon 服务'
          ) +
          selectField(
            'sc-icons-region',
            'favicon 服务区域',
            [
              { value: 'com', label: '国外（优先 gstatic.com）' },
              { value: 'cn', label: '国内（优先 gstatic.cn）' },
            ],
            icons.region || 'com',
            '自动获取 favicon，失败时使用内置图标'
          ),
        2
      ) +
      settingsCard(
        '个人资料（首页）',
        textField('sc-profile-title', '首页主标题', profile.title, '会覆盖首页页面标题') +
          textField('sc-profile-subtitle', '首页副标题', profile.subtitle, '')
      ) +
      settingsCard(
        '字体',
        selectField(
          'sc-fonts-source',
          '字体来源',
          [
            { value: 'system', label: '系统字体' },
            { value: 'css', label: '自定义 CSS' },
            { value: 'google', label: 'Google Fonts' },
          ],
          fonts.source || 'system',
          '未配置时按系统字体显示；新站默认使用内置霞鹜文楷'
        ) +
          textField('sc-fonts-family', '字体族', fonts.family, '例如：Inter') +
          textField('sc-fonts-weight', '字重', fonts.weight, '例如：400') +
          textField(
            'sc-fonts-css-url',
            '字体 CSS 地址',
            fonts.cssUrl,
            'https://…',
            '来源为 CSS 时使用；内置霞鹜文楷为 ./assets/fonts/wenkai/style.css',
            true
          ) +
          switchField('sc-fonts-preload', '预加载字体 CSS（非阻塞）', fonts.preload === true, true),
        3
      ) +
      settingsCard('社交链接', socialEditor(social)) +
      settingsCard(
        '外链安全',
        textField(
          'sc-schemes',
          '允许的链接协议（逗号分隔）',
          schemes.join(', '),
          'https, http, mailto',
          '留空或不含 http 会让公开站的链接降级为 #，请谨慎收窄',
          true
        )
      ) +
      settingsCard(
        'RSS 文章',
        switchField('sc-rss-enabled', '启用 RSS 抓取', rss.enabled === true, true) +
          numberField('sc-rss-per-site', '每源文章数', rssArticles.perSite, '留空用默认') +
          numberField('sc-rss-total', '文章总数上限', rssArticles.total, '留空用默认') +
          numberField('sc-rss-summary', '摘要最大长度', rssArticles.summaryMaxLength, '留空用默认'),
        3
      ) +
      settingsCard(
        'RSS 抓取参数',
        numberField('sc-rss-timeout', '单次请求超时（毫秒）', rssFetch.timeoutMs, '默认 10000') +
          numberField(
            'sc-rss-total-timeout',
            '总超时（毫秒）',
            rssFetch.totalTimeoutMs,
            '默认 60000'
          ) +
          numberField('sc-rss-concurrency', '并发数', rssFetch.concurrency, '默认 5') +
          numberField('sc-rss-retries', '最大重试次数', rssFetch.maxRetries, '默认 1') +
          numberField('sc-rss-redirects', '最大重定向', rssFetch.maxRedirects, '默认 3'),
        3
      ) +
      settingsCard(
        'GitHub 贡献图',
        textField('sc-gh-username', 'GitHub 用户名', gh.username, '用于贡献热力图') +
          colorField('sc-gh-color', '热力图主题色', gh.heatmapColor, '选择颜色，或填写 6 位色值')
      ) +
      '<div class="form-error" id="form-error" hidden></div>' +
      '</form>';

    ns.showSiteConfigPage();
    const form = document.getElementById('site-config-form');
    const val = (name) => {
      const el = document.getElementById('f-' + name);
      return el ? el.value.trim() : '';
    };
    const checked = (name) => document.getElementById('f-' + name).checked;
    const numOrUndef = (name) => (val(name) === '' ? undefined : Number(val(name)));

    bindSocialEditor();
    bindColorField('sc-gh-color');

    form.addEventListener('submit', (e) => {
      e.preventDefault();
      submitWithGuard(form, async () => {
        const socialItems = [...document.querySelectorAll('[data-social-row]')]
          .map((row) => {
            const name = row.querySelector('.social-name').value.trim();
            const url = row.querySelector('.social-url').value.trim();
            const icon = row.querySelector('.social-icon').value.trim();
            return icon ? { name, url, icon } : { name, url };
          })
          .filter((item) => item.name || item.url);
        const allowedSchemes = val('sc-schemes')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        const perSite = numOrUndef('sc-rss-per-site');
        const total = numOrUndef('sc-rss-total');
        const summaryMaxLength = numOrUndef('sc-rss-summary');
        const fetchPatch = {};
        for (const [key, id] of [
          ['timeoutMs', 'sc-rss-timeout'],
          ['totalTimeoutMs', 'sc-rss-total-timeout'],
          ['concurrency', 'sc-rss-concurrency'],
          ['maxRetries', 'sc-rss-retries'],
          ['maxRedirects', 'sc-rss-redirects'],
        ]) {
          const value = numOrUndef(id);
          if (value !== undefined) fetchPatch[key] = value;
        }
        const patch = {
          title: val('sc-title'),
          description: val('sc-description'),
          author: val('sc-author'),
          logo_text: val('sc-logo-text'),
          keywords: val('sc-keywords'),
          footer: val('sc-footer'),
          logo: val('sc-logo') || null,
          theme: { mode: val('sc-theme') },
          icons: {
            mode: val('sc-icons-mode') || site.icons?.mode || 'favicon',
            region: val('sc-icons-region'),
          },
          profile: { title: val('sc-profile-title'), subtitle: val('sc-profile-subtitle') },
          fonts: {
            source: val('sc-fonts-source'),
            cssUrl: val('sc-fonts-css-url'),
            family: val('sc-fonts-family'),
            weight: val('sc-fonts-weight'),
            preload: checked('sc-fonts-preload'),
          },
          social: socialItems,
          security: { allowedSchemes },
          rss: {
            enabled: checked('sc-rss-enabled'),
            articles: {
              ...(perSite !== undefined ? { perSite } : {}),
              ...(total !== undefined ? { total } : {}),
              ...(summaryMaxLength !== undefined ? { summaryMaxLength } : {}),
            },
            ...(Object.keys(fetchPatch).length
              ? { fetch: { ...(site.rss?.fetch || {}), ...fetchPatch } }
              : {}),
          },
          github: {
            username: val('sc-gh-username'),
            heatmapColor: val('sc-gh-color').replace(/^#/, ''),
          },
        };
        patch.favicon = val('sc-favicon');
        const res = await api('PUT', '/api/settings/site', patch, settingsEtag);
        if (res.ok) {
          setFormError('');
          settingsCache = null;
          if (res.etag) {
            settingsEtag = res.etag;
            ns.stateEtag = res.etag;
          }
          toast('站点设置已保存', 'success');
        } else {
          setFormError(writeErr(res), {
            onReload: (stateResponse) => {
              settingsCache = null;
              settingsEtag = stateResponse.etag || null;
            },
          });
        }
      });
    });
  }

  Object.assign(ns, { loadSettings, openSiteConfig });
})((window.MenavAdmin = window.MenavAdmin || {}));
