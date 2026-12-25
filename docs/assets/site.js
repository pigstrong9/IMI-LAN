/* IMI-LAN · GitHub Pages 交互脚本（无依赖） */
(function () {
  'use strict';

  var doc = document;
  var root = doc.documentElement;
  var $ = function (sel, ctx) { return (ctx || doc).querySelector(sel); };
  var $$ = function (sel, ctx) { return Array.prototype.slice.call((ctx || doc).querySelectorAll(sel)); };

  /* ---------------- 主题切换 ---------------- */
  var THEME_KEY = 'imi-lan-theme';
  var themeToggle = $('#themeToggle');

  function applyTheme(theme) {
    root.setAttribute('data-theme', theme);
    var meta = doc.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', theme === 'light' ? '#f6f8fb' : '#07090d');
  }

  try {
    var saved = localStorage.getItem(THEME_KEY);
    if (saved === 'light' || saved === 'dark') applyTheme(saved);
  } catch (e) { /* 隐私模式下 localStorage 可能不可用 */ }

  if (themeToggle) {
    themeToggle.addEventListener('click', function () {
      var next = root.getAttribute('data-theme') === 'light' ? 'dark' : 'light';
      applyTheme(next);
      try { localStorage.setItem(THEME_KEY, next); } catch (e) { /* ignore */ }
    });
  }

  /* ---------------- 导航：滚动阴影 + 移动端菜单 ---------------- */
  var nav = $('#nav');
  var burger = $('#navBurger');
  var mobileMenu = $('#mobileMenu');

  function onScroll() {
    if (!nav) return;
    nav.classList.toggle('is-stuck', window.scrollY > 8);
  }
  window.addEventListener('scroll', onScroll, { passive: true });
  onScroll();

  if (burger && mobileMenu) {
    burger.addEventListener('click', function () {
      var open = mobileMenu.hasAttribute('hidden');
      if (open) mobileMenu.removeAttribute('hidden');
      else mobileMenu.setAttribute('hidden', '');
      burger.setAttribute('aria-expanded', String(open));
    });
    $$('a', mobileMenu).forEach(function (a) {
      a.addEventListener('click', function () {
        mobileMenu.setAttribute('hidden', '');
        burger.setAttribute('aria-expanded', 'false');
      });
    });
  }

  /* ---------------- 滚动揭示动画 ---------------- */
  var reveals = $$('.reveal');
  if ('IntersectionObserver' in window && reveals.length) {
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) {
        if (entry.isIntersecting) {
          entry.target.classList.add('is-in');
          io.unobserve(entry.target);
        }
      });
    }, { rootMargin: '0px 0px -8% 0px', threshold: 0.08 });
    reveals.forEach(function (el) { io.observe(el); });
  } else {
    reveals.forEach(function (el) { el.classList.add('is-in'); });
  }

  /* ---------------- 截图画廊 ---------------- */
  var GROUPS = {
    desktop: [
      { src: 'screenshots/01-grid-dark.png', cap: '多画面主界面：左侧按房间分组，右侧同屏观看' },
      { src: 'screenshots/02-viewer-ptz.png', cap: '单画面大屏 + 局域网云台控制，底部胶囊秒切镜头' },
      { src: 'screenshots/03-qr-login.png', cap: '米家 App 扫码即连：免抓 Token，自动拉取房间与设备名' },
      { src: 'screenshots/04-wall-mode.png', cap: '无边框「墙模式」：副屏或闲置旧平板变身 24 小时监控墙' },
      { src: 'screenshots/05-settings-light.png', cap: '亮 / 暗双主题与细致设置：布局、画质、云台反转随心调' }
    ],
    phone: [
      { src: 'screenshots/phone-grid.png', cap: '手机端多画面：按房间筛选，底部常驻快捷操作' },
      { src: 'screenshots/phone-single.png', cap: '手机端单路观看：静音 / 流畅 / 截图 / 放大 / 云台 / 全屏' },
      { src: 'screenshots/phone-wall.png', cap: '手机端墙模式：无边框铺满，沉浸式监看' },
      { src: 'screenshots/phone-login.png', cap: '手机端扫码登录：浏览器直连或米家 App 扫码添加' },
      { src: 'screenshots/phone-settings.png', cap: '手机端设置：布局、画质、主题与云台方向' }
    ],
    tablet: [
      { src: 'screenshots/tablet-grid.png', cap: '平板多画面：针对大屏做了大按钮与触控适配' },
      { src: 'screenshots/tablet-single.png', cap: '平板单路观看：双指捏合缩放，云台随按随转' },
      { src: 'screenshots/tablet-wall.png', cap: '平板墙模式：旧平板直接当全天候监控墙' },
      { src: 'screenshots/tablet-login.png', cap: '平板扫码登录：一次扫码，全屋设备同步' },
      { src: 'screenshots/tablet-settings.png', cap: '平板设置：同一套设置项，横竖屏都顺手' }
    ]
  };

  var gallery = $('#gallery');
  var tabs = $$('.tab', gallery);
  var stageImg = $('#stageImg');
  var stageCap = $('#stageCap');
  var stageIdx = $('#stageIdx');
  var stage = $('#stage');
  var thumbsBox = $('#thumbs');
  var currentGroup = 'desktop';
  var currentIndex = 0;

  function renderThumbs() {
    var list = GROUPS[currentGroup];
    thumbsBox.innerHTML = '';
    thumbsBox.setAttribute('data-group', currentGroup);
    list.forEach(function (item, i) {
      var btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = 'thumb' + (i === currentIndex ? ' is-active' : '');
      btn.setAttribute('role', 'listitem');
      btn.setAttribute('aria-label', '第 ' + (i + 1) + ' 张：' + item.cap);
      var img = doc.createElement('img');
      img.src = item.src;
      img.alt = '';
      img.loading = 'lazy';
      btn.appendChild(img);
      btn.addEventListener('click', function () { show(currentGroup, i); });
      thumbsBox.appendChild(btn);
    });
  }

  function show(group, index) {
    var list = GROUPS[group];
    if (!list || !list.length) return;
    currentGroup = group;
    currentIndex = (index + list.length) % list.length;
    var item = list[currentIndex];
    stageImg.src = item.src;
    stageImg.alt = item.cap;
    stageCap.textContent = item.cap;
    stageIdx.textContent = (currentIndex + 1) + ' / ' + list.length;
    $$('.thumb', thumbsBox).forEach(function (t, i) {
      t.classList.toggle('is-active', i === currentIndex);
    });
  }

  function setGroup(group) {
    if (!GROUPS[group]) return;
    tabs.forEach(function (t) {
      var active = t.getAttribute('data-group') === group;
      t.classList.toggle('is-active', active);
      t.setAttribute('aria-selected', String(active));
      if (active && stage) stage.setAttribute('aria-labelledby', t.id);
    });
    currentGroup = group;
    currentIndex = 0;
    renderThumbs();
    show(group, 0);
  }

  tabs.forEach(function (t) {
    t.addEventListener('click', function () { setGroup(t.getAttribute('data-group')); });
  });

  var prevBtn = $('.stage-prev', gallery);
  var nextBtn = $('.stage-next', gallery);
  if (prevBtn) prevBtn.addEventListener('click', function () { show(currentGroup, currentIndex - 1); });
  if (nextBtn) nextBtn.addEventListener('click', function () { show(currentGroup, currentIndex + 1); });

  doc.addEventListener('keydown', function (e) {
    var lb = $('#lightbox');
    var lbOpen = lb && !lb.hasAttribute('hidden');
    if (lbOpen) {
      if (e.key === 'Escape') { closeLightbox(); return; }
      if (e.key === 'ArrowLeft') show(currentGroup, currentIndex - 1);
      if (e.key === 'ArrowRight') show(currentGroup, currentIndex + 1);
      syncLightbox();
      return;
    }
    if (!gallery || !gallery.contains(doc.activeElement)) return;
    if (e.key === 'ArrowLeft') show(currentGroup, currentIndex - 1);
    if (e.key === 'ArrowRight') show(currentGroup, currentIndex + 1);
  });

  renderThumbs();
  show('desktop', 0);

  /* ---------------- 灯箱 ---------------- */
  var lightbox = $('#lightbox');
  var lbImg = $('#lbImg');
  var lbClose = $('.lb-close', lightbox);
  var lastFocus = null;

  function syncLightbox() {
    if (!lbImg) return;
    lbImg.src = stageImg.src;
    lbImg.alt = stageImg.alt;
  }

  function openLightbox() {
    if (!lightbox) return;
    lastFocus = doc.activeElement;
    syncLightbox();
    lightbox.removeAttribute('hidden');
    doc.body.style.overflow = 'hidden';
    if (lbClose) lbClose.focus();
  }

  function closeLightbox() {
    if (!lightbox) return;
    lightbox.setAttribute('hidden', '');
    doc.body.style.overflow = '';
    if (lastFocus && lastFocus.focus) lastFocus.focus();
  }

  var zoomBtn = $('#stageZoom');
  if (zoomBtn) zoomBtn.addEventListener('click', openLightbox);
  if (lbClose) lbClose.addEventListener('click', closeLightbox);
  if (lightbox) {
    lightbox.addEventListener('click', function (e) {
      if (e.target === lightbox) closeLightbox();
    });
  }

  /* ---------------- 复制按钮 ---------------- */
  $$('[data-copy]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var target = $(btn.getAttribute('data-copy'));
      if (!target) return;
      var text = target.textContent.trim();
      var done = function () {
        var old = btn.textContent;
        btn.textContent = '已复制';
        setTimeout(function () { btn.textContent = old; }, 1600);
      };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(done, function () {});
      } else {
        var ta = doc.createElement('textarea');
        ta.value = text;
        doc.body.appendChild(ta);
        ta.select();
        try { doc.execCommand('copy'); done(); } catch (e) { /* ignore */ }
        doc.body.removeChild(ta);
      }
    });
  });

  /* ---------------- 下载卡片：识别当前设备 ---------------- */
  var ua = navigator.userAgent || '';
  var detected = null;
  if (/Android/i.test(ua)) detected = 'android';
  else if (/Win/i.test(ua)) detected = 'windows';
  else if (/Mac/i.test(ua) && !/iPhone|iPad|iPod/i.test(ua)) detected = 'mac';
  else if (/Linux/i.test(ua)) detected = 'linux';

  if (detected) {
    var card = $('.dl-card[data-os="' + detected + '"]');
    if (card) {
      card.classList.add('is-current');
      var badge = $('.dl-badge', card);
      if (badge) {
        badge.textContent = detected === 'linux' ? '你的系统' : '你的设备';
        badge.removeAttribute('hidden');
      }
    }
  }

  /* ---------------- GitHub 数据（版本 / 下载量 / Star） ---------------- */
  var REPO = 'pigstrong9/IMI-LAN';
  var API = 'https://api.github.com/repos/' + REPO;
  var CACHE_KEY = 'imi-lan-gh';
  var CACHE_TTL = 60 * 60 * 1000;

  function setText(id, text) {
    var el = doc.getElementById(id);
    if (el) el.textContent = text;
  }

  function fmt(n) {
    return typeof n === 'number' ? n.toLocaleString('en-US') : n;
  }

  function applyRelease(release) {
    if (!release || !release.tag_name) return;
    var version = release.tag_name.replace(/^v/, '');
    setText('heroVersion', release.tag_name);
    var dlVersion = doc.getElementById('dlVersion');
    if (dlVersion) {
      dlVersion.textContent = release.tag_name;
      dlVersion.href = release.html_url || ('https://github.com/' + REPO + '/releases/latest');
    }

    var patterns = {
      windows: /win-x64\.exe$/i,
      mac: /mac-arm64\.dmg$/i,
      android: /arm64_release\.apk$/i,
      linux: /_x86\.fpk$/i,
      linux_arm: /_arm\.fpk$/i,
      synology_x86: /_x86_64\.spk$/i,
      synology_arm: /_armv8\.spk$/i
    };
    var assets = release.assets || [];
    Object.keys(patterns).forEach(function (os) {
      var asset = null;
      for (var i = 0; i < assets.length; i++) {
        if (patterns[os].test(assets[i].name)) { asset = assets[i]; break; }
      }
      if (!asset) return;
      var card = $('.dl-card[data-os="' + os + '"]');
      if (!card) return;
      card.href = asset.browser_download_url;
      var file = $('.dl-file', card);
      if (file) file.textContent = asset.name;
    });

    if (typeof release.totalDownloads === 'number') {
      setText('heroDownloads', fmt(release.totalDownloads));
    }
  }

  function applyRepo(repo) {
    if (!repo || typeof repo.stargazers_count !== 'number') return;
    setText('starCount', '★ ' + fmt(repo.stargazers_count));
  }

  function loadGitHub() {
    var cached = null;
    try { cached = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null'); } catch (e) { /* ignore */ }
    if (cached && cached.at && Date.now() - cached.at < CACHE_TTL) {
      applyRelease(cached.release);
      applyRepo(cached.repo);
      return;
    }

    Promise.all([
      fetch(API).then(function (r) { return r.ok ? r.json() : null; }).catch(function () { return null; }),
      fetch(API + '/releases?per_page=100').then(function (r) { return r.ok ? r.json() : null; }).catch(function () { return null; })
    ]).then(function (res) {
      var repo = res[0];
      var releases = res[1];
      var latest = null;
      var total = 0;

      if (Array.isArray(releases) && releases.length) {
        releases.forEach(function (rel) {
          (rel.assets || []).forEach(function (a) { total += a.download_count || 0; });
        });
        // GitHub 按创建时间倒序返回，取第一个正式版即为最新版本
        for (var i = 0; i < releases.length; i++) {
          if (!releases[i].draft && !releases[i].prerelease) { latest = releases[i]; break; }
        }
        if (!latest) latest = releases[0];
        latest = {
          tag_name: latest.tag_name,
          html_url: latest.html_url,
          assets: (latest.assets || []).map(function (a) {
            return { name: a.name, browser_download_url: a.browser_download_url };
          }),
          totalDownloads: total
        };
      }

      applyRelease(latest);
      applyRepo(repo);

      if (latest || repo) {
        try {
          localStorage.setItem(CACHE_KEY, JSON.stringify({ at: Date.now(), release: latest, repo: repo }));
        } catch (e) { /* ignore */ }
      }
    });
  }

  loadGitHub();
})();
