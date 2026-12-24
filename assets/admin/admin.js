/* Site editor. Talks to GitHub directly from the browser:
   it reads content/*.json, lets you edit, then saves everything as ONE commit on the site branch.
   A GitHub Action then rebuilds the pages. No server, no dependencies. */
(function () {
  'use strict';

  // ---------------------------------------------------------------- tiny helpers
  var $ = function (s, el) { return (el || document).querySelector(s); };
  function h(tag, props) {
    var e = document.createElement(tag);
    props = props || {};
    Object.keys(props).forEach(function (k) {
      var v = props[k];
      if (v == null || v === false) return;
      if (k === 'class') e.className = v;
      else if (k === 'html') e.innerHTML = v;
      else if (k === 'value') e.value = v;
      else if (k.slice(0, 2) === 'on') e.addEventListener(k.slice(2), v);
      else if (v === true) e.setAttribute(k, '');
      else e.setAttribute(k, v);
    });
    for (var i = 2; i < arguments.length; i++) append(e, arguments[i]);
    return e;
  }
  function append(e, c) {
    if (c == null || c === false) return;
    if (Array.isArray(c)) { c.forEach(function (x) { append(e, x); }); return; }
    e.append(c.nodeType ? c : document.createTextNode(String(c)));
  }
  var sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
  var enc = new TextEncoder(), dec = new TextDecoder();

  function toast(msg) {
    var t = $('#toast');
    t.textContent = msg; t.classList.add('show');
    clearTimeout(toast._t); toast._t = setTimeout(function () { t.classList.remove('show'); }, 3200);
  }

  function b64(buf) {
    var a = new Uint8Array(buf), s = '', n = 0x8000;
    for (var i = 0; i < a.length; i += n) s += String.fromCharCode.apply(null, a.subarray(i, i + n));
    return btoa(s);
  }
  function unb64(s) { return Uint8Array.from(atob(s), function (c) { return c.charCodeAt(0); }); }
  function blobToB64(blob) {
    return new Promise(function (res, rej) {
      var r = new FileReader();
      r.onload = function () { res(String(r.result).split(',')[1]); };
      r.onerror = function () { rej(r.error); };
      r.readAsDataURL(blob);
    });
  }

  // ---------------------------------------------------------------- password vault (token encrypted in this browser)
  var VAULT = 'dk_admin_vault', CFGKEY = 'dk_admin_cfg';

  async function deriveKey(pw, salt) {
    var base = await crypto.subtle.importKey('raw', enc.encode(pw), 'PBKDF2', false, ['deriveKey']);
    return crypto.subtle.deriveKey({ name: 'PBKDF2', salt: salt, iterations: 250000, hash: 'SHA-256' },
      base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  }
  async function seal(token, pw) {
    var salt = crypto.getRandomValues(new Uint8Array(16)), iv = crypto.getRandomValues(new Uint8Array(12));
    var key = await deriveKey(pw, salt);
    var ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv }, key, enc.encode(token));
    return { v: 1, salt: b64(salt), iv: b64(iv), ct: b64(ct) };
  }
  async function unseal(vault, pw) {
    try {
      var key = await deriveKey(pw, unb64(vault.salt));
      var pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(vault.iv) }, key, unb64(vault.ct));
      return dec.decode(pt);
    } catch (e) { return null; }
  }
  function getVault() { try { return JSON.parse(localStorage.getItem(VAULT)); } catch (e) { return null; } }

  // ---------------------------------------------------------------- state
  var cfg = null, token = null, sessionPw = null;
  var S = {
    phase: 'boot', view: 'works', sel: null, psel: null, cvLang: 'en', busy: false,
    content: null, origSer: null, deletedWorks: [], build: null, media: null
  };
  var KEYS = ['works', 'site', 'pages', 'bio', 'statement', 'cv', 'texts'];
  var TOOLS = [['pages', '메뉴·페이지'], ['media', '파비콘·미리보기'], ['seo', '검색·홍보'], ['stats', '방문 통계'], ['settings', '설정']];
  var PAGE_LABEL = { bio: '소개 Bio', statement: '작가노트', works: '작품', cv: '이력 CV', texts: '글 Texts', contact: '연락 · 사이트 정보' };
  var PAGE_VIEW = { bio: 'bio', statement: 'statement', works: 'works', cv: 'cv', texts: 'texts', contact: 'site' };
  // the left menu mirrors the website menu: same pages, same order (pages added in 메뉴·페이지 follow along)
  function navItems() {
    var out = [];
    (S.content && S.content.pages ? S.content.pages : []).forEach(function (p) {
      if (p.type === 'builtin') out.push({ k: PAGE_VIEW[p.id], label: PAGE_LABEL[p.id] || p.title_en, off: p.status !== 'menu' });
      else out.push({ k: 'page:' + p.id, label: p.title_ko || p.title_en || '(새 페이지)', off: p.status !== 'menu' });
    });
    return out;
  }
  var RESERVED = ['bio', 'statement', 'works', 'cv', 'texts', 'contact', 'admin', 'assets', 'content', 'index', '404', 'sitemap', 'robots', 'favicon', 'cname', 'node_modules'];
  var FAV_FILES = ['assets/favicon.ico', 'assets/favicon-32.png', 'assets/favicon-192.png', 'assets/apple-touch-icon.png'];
  var OG_FILE = 'assets/og.jpg';

  function ser(o) { return JSON.stringify(o, function (k, v) { return k.charAt(0) === '_' ? undefined : v; }, 1); }

  // ---------------------------------------------------------------- GitHub API
  function ref() { return cfg.branch.split('/').map(encodeURIComponent).join('/'); }
  function repoPath() { return '/repos/' + cfg.owner + '/' + cfg.repo; }

  async function gh(path, opts) {
    opts = opts || {};
    var headers = {
      'Accept': 'application/vnd.github+json', 'Authorization': 'Bearer ' + token,
      'X-GitHub-Api-Version': '2022-11-28'
    };
    if (opts.body) headers['Content-Type'] = 'application/json';
    if (opts.accept) headers['Accept'] = opts.accept;
    var r = await fetch(cfg.api + path, { method: opts.method || 'GET', headers: headers, body: opts.body, cache: 'no-store' });
    if (!r.ok) {
      var msg = ''; try { msg = (await r.json()).message; } catch (e) {}
      var err = new Error(msg || r.statusText); err.status = r.status; throw err;
    }
    if (r.status === 204) return null;
    return opts.raw ? r.text() : r.json();
  }

  function explain(e) {
    if (e && e.status === 401) return '토큰이 올바르지 않거나 만료됐어요. 새 토큰을 만들어 다시 등록해주세요.';
    if (e && e.status === 403) return '이 토큰에 권한이 부족해요. "Contents: Read and write" 권한을 확인해주세요. (' + e.message + ')';
    if (e && e.status === 404) return '저장소나 브랜치를 찾지 못했어요. 토큰이 이 저장소에 접근할 수 있는지, 고급 설정의 브랜치 이름이 맞는지 확인해주세요.';
    if (e && e.status === 422) return '저장 중 충돌이 났어요. 잠시 뒤 다시 시도해주세요. (' + e.message + ')';
    return '문제가 생겼어요: ' + (e && e.message ? e.message : e);
  }

  async function loadContent() {
    var out = {}, orig = {};
    await Promise.all(KEYS.map(async function (k) {
      var txt = await gh(repoPath() + '/contents/content/' + k + '.json?ref=' + encodeURIComponent(cfg.branch),
        { accept: 'application/vnd.github.raw+json', raw: true });
      out[k] = JSON.parse(txt);
    }));
    out.works.forEach(function (w) {
      w._coverFrom = w.images.length ? w.images[0].f : null;
      w._deleted = [];
      w.videos = w.videos || [];
    });
    out.pages.forEach(function (p) {
      if (p.type === 'builtin') return;
      p.body_en = p.body_en || ''; p.body_ko = p.body_ko || '';
      p._lockOn = !!(p.locked && p.locked.ct);
      if (!p._lockOn) p.locked = null;
      p._plain = null; p._pw = null;
    });
    KEYS.forEach(function (k) { orig[k] = ser(out[k]); });
    S.content = out; S.origSer = orig; S.deletedWorks = []; S.sel = null; S.psel = null;
    S.media = await loadMedia();
  }

  async function loadMedia() {
    var head = await gh(repoPath() + '/git/ref/heads/' + ref());
    var commit = await gh(repoPath() + '/git/commits/' + head.object.sha);
    var tr = await gh(repoPath() + '/git/trees/' + commit.tree.sha + '?recursive=1');
    var have = {}; (tr.tree || []).forEach(function (t) { have[t.path] = 1; });
    return { stamp: Date.now(), fav: { has: !!have['assets/favicon-32.png'], pending: null },
             og: { has: !!have[OG_FILE], pending: null, src: null, mode: 'cover' } };
  }

  // ---------------------------------------------------------------- change tracking
  function needsEnc(p) { return p.type !== 'builtin' && p._lockOn && (p._needsEnc || p._newPw); }
  function changedKeys() {
    return KEYS.filter(function (k) {
      return ser(S.content[k]) !== S.origSer[k] || (k === 'pages' && S.content.pages.some(needsEnc));
    });
  }
  function mediaPending() { return (S.media && S.media.fav.pending ? 1 : 0) + (S.media && S.media.og.pending ? 1 : 0); }
  function pendingImages() {
    var n = 0;
    S.content.works.forEach(function (w) { w.images.forEach(function (im) { if (im._blob) n++; }); });
    return n;
  }
  function pendingDeletes() {
    var n = S.deletedWorks.length;
    S.content.works.forEach(function (w) { n += (w._deleted || []).length; });
    return n;
  }
  function isDirty() { return changedKeys().length > 0 || pendingImages() > 0 || pendingDeletes() > 0 || mediaPending() > 0; }

  var touchQueued = false;
  function touch() {
    if (touchQueued) return; touchQueued = true;
    requestAnimationFrame(function () { touchQueued = false; refreshBar(); });
  }

  window.addEventListener('beforeunload', function (e) {
    if (S.phase === 'main' && isDirty()) { e.preventDefault(); e.returnValue = ''; }
  });

  // ---------------------------------------------------------------- images
  async function bitmapFrom(blob) {
    if (window.createImageBitmap) return createImageBitmap(blob);
    return new Promise(function (res, rej) {
      var u = URL.createObjectURL(blob), im = new Image();
      im.onload = function () { res(im); }; im.onerror = rej; im.src = u;
    });
  }
  async function resizeToJpeg(blob, max, quality) {
    var bmp = await bitmapFrom(blob);
    var w0 = bmp.width, h0 = bmp.height, s = Math.min(1, max / Math.max(w0, h0));
    var w = Math.max(1, Math.round(w0 * s)), hh = Math.max(1, Math.round(h0 * s));
    var cv = document.createElement('canvas'); cv.width = w; cv.height = hh;
    var ctx = cv.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, w, hh); ctx.drawImage(bmp, 0, 0, w, hh);
    var out = await new Promise(function (r) { cv.toBlob(r, 'image/jpeg', quality); });
    if (bmp.close) bmp.close();
    return { blob: out, w: w, h: hh };
  }

  async function addImages(work, files) {
    var list = Array.prototype.slice.call(files).filter(function (f) { return /^image\//.test(f.type) || /\.(jpe?g|png|webp|gif|avif)$/i.test(f.name); });
    if (!list.length) { toast('이미지 파일을 골라주세요.'); return; }
    var done = 0;
    for (var i = 0; i < list.length; i++) {
      try {
        var r = await resizeToJpeg(list[i], 1400, 0.8);
        var f = 'u' + Date.now().toString(36) + i + '.jpg';
        work.images.push({ f: f, w: r.w, h: r.h, _blob: r.blob, _url: URL.createObjectURL(r.blob) });
        done++;
      } catch (e) { toast('"' + list[i].name + '" 은(는) 읽을 수 없는 형식이에요.'); }
    }
    if (done) { toast(done + '장을 추가했어요. 게시하기를 눌러야 사이트에 반영돼요.'); }
    renderPanel(); touch();
  }

  function imgSrc(w, im) { return im._url || ('../assets/works/' + w.slug + '/' + im.f); }
  function coverSrc(w) {
    if (!w.images.length) return '';
    var im = w.images[0];
    if (im._url) return im._url;
    return (!w._new && im.f === w._coverFrom) ? '../assets/works/' + w.slug + '/cover.jpg' : imgSrc(w, im);
  }

  // ---------------------------------------------------------------- text helpers
  function parseParas(v) { return v.split(/\n\s*\n/).map(function (s) { return s.trim(); }).filter(Boolean); }
  function parseLines(v) { return v.split('\n').map(function (s) { return s.trim(); }).filter(Boolean); }
  function slugify(s) {
    var t = (s || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/['’]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    return t || 'work';
  }
  function autosize(el) { el.style.height = 'auto'; el.style.height = Math.min(el.scrollHeight + 4, 640) + 'px'; }

  function field(label, input, hint, cls) {
    return h('label', { class: 'f ' + (cls || '') }, h('span', { class: 'm' }, label), input, hint ? h('span', { class: 'hint' }, hint) : null);
  }
  function textInput(obj, key, opts) {
    opts = opts || {};
    return h(opts.type === 'number' ? 'input' : 'input', {
      type: opts.type || 'text', value: obj[key] == null ? '' : obj[key], placeholder: opts.ph || '',
      oninput: function (e) {
        var v = e.target.value;
        obj[key] = opts.type === 'number' ? (v === '' ? '' : parseInt(v, 10)) : v;
        if (opts.after) opts.after();
        touch();
      }
    });
  }
  function areaInput(getVal, setVal, rows) {
    var ta = h('textarea', { rows: rows || 4, value: getVal() });
    ta.addEventListener('input', function () { setVal(ta.value); autosize(ta); touch(); });
    requestAnimationFrame(function () { autosize(ta); });
    return ta;
  }
  function moveItem(arr, i, d) {
    var j = i + d; if (j < 0 || j >= arr.length) return false;
    var t = arr[i]; arr[i] = arr[j]; arr[j] = t; return true;
  }

  // ---------------------------------------------------------------- views
  function viewWorks() {
    var ws = S.content.works;
    if (S.sel != null && ws[S.sel]) return viewWorkEdit(ws[S.sel], S.sel);
    var rows = ws.map(function (w, i) {
      return h('div', { class: 'wrow' },
        h('span', { class: 'num' }, String(i + 1).padStart(2, '0')),
        w.images.length ? h('img', { src: coverSrc(w), alt: '', loading: 'lazy' }) : h('span'),
        h('div', { class: 't', onclick: function () { S.sel = i; renderPanel(); window.scrollTo(0, 0); } },
          h('b', null, w.title_en || '(제목 없음)'), w._new ? h('span', { class: 'tag' }, '새 작품') : null,
          h('span', null, [w.title_ko && w.title_ko !== w.title_en ? w.title_ko + ' · ' : '', w.year, w.medium ? ' · ' + w.medium : ''].join(''))),
        h('div', { class: 'ctl' },
          h('button', { class: 'btn small', title: '위로', 'aria-label': '위로', onclick: function () { if (moveItem(ws, i, -1)) { renderPanel(); touch(); } } }, '↑'),
          h('button', { class: 'btn small', title: '아래로', 'aria-label': '아래로', onclick: function () { if (moveItem(ws, i, 1)) { renderPanel(); touch(); } } }, '↓'),
          h('button', { class: 'btn small', onclick: function () { S.sel = i; renderPanel(); window.scrollTo(0, 0); } }, '편집')));
    });
    return h('div', null,
      h('h2', null, '작품'),
      h('p', { class: 'lead' }, '순서가 곧 사이트에 보이는 순서예요. 위쪽일수록 먼저 보여요.'),
      h('div', { class: 'toolbar' }, h('span', { class: 'm mute' }, ws.length + '개'),
        h('button', { class: 'btn', onclick: newWork }, '＋ 새 작품')),
      h('div', { class: 'wlist' }, rows));
  }

  function newWork() {
    var w = { n: 0, slug: '', year: new Date().getFullYear(), title_en: '', title_ko: '', medium: '', images: [], videos: [], _new: true, _deleted: [], _coverFrom: null };
    S.content.works.unshift(w); S.sel = 0; renderPanel(); touch(); window.scrollTo(0, 0);
  }

  function viewWorkEdit(w, idx) {
    var grid = h('div', { class: 'igrid' }, w.images.map(function (im, k) {
      return h('div', { class: 'icard' },
        h('div', { class: 'im' }, h('img', { src: imgSrc(w, im), alt: '' }),
          h('span', { class: 'badge' + (k === 0 ? ' cover' : '') }, k === 0 ? '대표 · 1' : String(k + 1))),
        h('div', { class: 'ctl' },
          h('button', { class: 'btn small', 'aria-label': '앞으로', onclick: function () { if (moveItem(w.images, k, -1)) { renderPanel(); touch(); } } }, '◀'),
          h('button', { class: 'btn small', 'aria-label': '뒤로', onclick: function () { if (moveItem(w.images, k, 1)) { renderPanel(); touch(); } } }, '▶'),
          h('button', { class: 'btn small danger', onclick: function () {
            var removed = w.images.splice(k, 1)[0];
            if (removed && !removed._blob) w._deleted.push(removed.f);
            renderPanel(); touch();
          } }, '삭제')));
    }));
    var fileIn = h('input', { type: 'file', accept: 'image/*', multiple: true, hidden: true, onchange: function (e) { addImages(w, e.target.files); e.target.value = ''; } });
    var drop = h('div', { class: 'drop', tabindex: '0', role: 'button',
      onclick: function () { fileIn.click(); },
      onkeydown: function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileIn.click(); } },
      ondragover: function (e) { e.preventDefault(); drop.classList.add('over'); },
      ondragleave: function () { drop.classList.remove('over'); },
      ondrop: function (e) { e.preventDefault(); drop.classList.remove('over'); addImages(w, e.dataTransfer.files); } },
      '이미지를 여기로 끌어놓거나 눌러서 고르세요 (여러 장 가능)');
    return h('div', null,
      h('div', { class: 'toolbar' },
        h('button', { class: 'btn small', onclick: function () { S.sel = null; renderPanel(); } }, '← 목록'),
        h('span', { class: 'm mute' }, w._new ? '주소: 저장할 때 정해져요' : '주소: /works/' + w.slug + '/')),
      h('h2', null, w.title_en || '새 작품'),
      h('div', { class: 'row2', style: 'margin-top:16px' },
        field('제목 (영어) *', textInput(w, 'title_en')),
        field('제목 (한국어)', textInput(w, 'title_ko'), '비워두면 한국어 화면에서도 영어 제목이 보여요.')),
      h('div', { class: 'row3' },
        field('매체 (영어, 선택)', textInput(w, 'medium', { ph: 'single-channel video, color, sound, 4min' })),
        field('연도 *', textInput(w, 'year', { type: 'number' }))),
      h('p', { class: 'm mute', style: 'margin:6px 0 0' }, '이미지 (' + w.images.length + ')'),
      h('p', { class: 'hint' }, '첫 번째 이미지가 홈의 대표 이미지가 돼요. 큰 사진은 자동으로 줄여서 올려요.'),
      grid, drop, fileIn,
      w.videos && w.videos.length ? h('p', { class: 'hint', style: 'margin-top:10px' }, '영상 ' + w.videos.length + '개가 연결돼 있어요. (영상은 이 화면에서 바꿀 수 없어요.)') : null,
      h('div', { style: 'margin-top:28px;padding-top:16px;border-top:1px solid var(--line)' },
        h('button', { class: 'btn danger', onclick: function () {
          if (!confirm('"' + (w.title_en || '새 작품') + '" 작품을 삭제할까요? 게시하기를 누르기 전까지는 되돌릴 수 있어요.')) return;
          S.content.works.splice(idx, 1); if (!w._new) S.deletedWorks.push(w);
          S.sel = null; renderPanel(); touch();
        } }, '이 작품 삭제')));
  }

  function viewSite() {
    var s = S.content.site;
    return h('div', null, h('h2', null, '사이트 정보'), h('p', { class: 'lead' }, '홈 소개 문장과 연락처 정보예요.'),
      field('홈 소개 (영어)', areaInput(function () { return s.desc_en; }, function (v) { s.desc_en = v; }, 4)),
      field('홈 소개 (한국어)', areaInput(function () { return s.desc_ko; }, function (v) { s.desc_ko = v; }, 3)),
      h('div', { class: 'row2' },
        field('이메일', textInput(s, 'email', { type: 'email' })),
        field('인스타그램 주소', textInput(s, 'instagram', { type: 'url' }))),
      field('포트폴리오 PDF 주소', textInput(s, 'portfolio', { type: 'url' }), '홈 오른쪽과 이력 페이지의 "Portfolio PDF" 링크가 열 주소예요. 구글 드라이브 등에 올린 PDF의 전체 주소(https://…)를 붙여넣으세요. 눌렀을 때 새 창에서 열려요. 비워두면 링크가 사라져요.'));
  }

  function viewParas(key, title, lead) {
    var d = S.content[key];
    return h('div', null, h('h2', null, title), h('p', { class: 'lead' }, lead),
      field('영어', areaInput(function () { return d.en.join('\n\n'); }, function (v) { d.en = parseParas(v); }, 8), '문단은 빈 줄로 나눠요.'),
      field('한국어', areaInput(function () { return d.ko.join('\n\n'); }, function (v) { d.ko = parseParas(v); }, 8)));
  }

  // CV sections are edited as rows: a year column and a text column. The year is stored in front of the text
  // ("2026 | text"); a year that repeats is shown once on the site, on the first row of its group.
  var YEAR_PART = '(?:19|20)\\d{2}(?:\\.\\d{1,2}){0,2}\\.?(?:\\s*[-–]\\s*(?:(?:19|20)\\d{2}(?:\\.\\d{1,2}){0,2}|Current|현재|Present))?|Present|현\\s*재';
  var ROW_RE = new RegExp('^(' + YEAR_PART + ')\\s*\\|?\\s+(.*)$'), YONLY_RE = new RegExp('^(' + YEAR_PART + ')\\s*\\|?\\s*$');
  function parseCvRows(lines) {
    var rows = [], cur = '';
    lines.forEach(function (line) {
      line = String(line).trim(); if (!line) return;
      var m = ROW_RE.exec(line), y = YONLY_RE.exec(line);
      if (m) { cur = m[1].trim(); rows.push({ y: cur, t: m[2].trim() }); }
      else if (y) { cur = y[1].trim(); }                       // a bare year line: it belongs to the rows below
      else rows.push({ y: cur, t: line });                     // no year: same group as the row above
    });
    return rows;
  }
  function cvCommit(sec) {
    sec.items = sec._rows.filter(function (r) { return String(r.t).trim(); }).map(function (r) {
      var y = String(r.y).trim(), t = String(r.t).trim();
      return y ? y + ' | ' + t : t;
    });
    touch();
  }

  function cvSectionBody(sec) {
    if (!sec._rows) sec._rows = parseCvRows(sec.items);
    var rows = sec._rows;
    var list = h('div', { class: 'cvrows' });
    rows.forEach(function (r, k) {
      var prev = k > 0 ? String(rows[k - 1].y).trim() : null, same = prev !== null && String(r.y).trim() !== '' && String(r.y).trim() === prev;
      var yi = h('input', { type: 'text', class: 'cvy', value: r.y, placeholder: '연도', 'aria-label': '연도',
        oninput: function (e) { r.y = e.target.value; cvCommit(sec); } });
      var ta = h('textarea', { class: 'cvt', rows: 1, placeholder: '내용', 'aria-label': '내용' });
      ta.value = r.t;
      ta.addEventListener('input', function () { r.t = ta.value; autosize(ta); cvCommit(sec); });
      requestAnimationFrame(function () { autosize(ta); });
      list.append(h('div', { class: 'cvrow' + (same ? ' dup' : '') },
        yi, ta,
        h('div', { class: 'ctl' },
          h('button', { class: 'btn small', 'aria-label': '위로', onclick: function () { if (moveItem(rows, k, -1)) { cvCommit(sec); renderPanel(); } } }, '↑'),
          h('button', { class: 'btn small', 'aria-label': '아래로', onclick: function () { if (moveItem(rows, k, 1)) { cvCommit(sec); renderPanel(); } } }, '↓'),
          h('button', { class: 'btn small danger', 'aria-label': '삭제', onclick: function () { rows.splice(k, 1); cvCommit(sec); renderPanel(); } }, '×'))));
    });
    var bulk = h('textarea', { rows: 4, placeholder: '2026 | 내용\n2025 | 내용\n내용 (연도 없이 쓰면 바로 위 줄과 같은 연도)' });
    return h('div', null,
      h('p', { class: 'hint', style: 'margin-bottom:6px' }, '연도와 내용을 따로 적어요. 같은 연도가 이어지면 사이트에는 맨 위 한 번만 나와요. (연도 칸을 비우면 바로 위 항목과 같은 연도로 묶여요. 예: 2024, 2024-현재, 현재)'),
      list,
      h('div', { class: 'ctl2' },
        h('button', { class: 'btn small', onclick: function () {
          var last = rows.length ? rows[rows.length - 1].y : '';
          rows.push({ y: last, t: '' }); cvCommit(sec); renderPanel();
        } }, '＋ 항목 추가')),
      h('details', { style: 'margin-top:10px' }, h('summary', { class: 'hint' }, '여러 줄 한꺼번에 붙여넣기'),
        h('p', { class: 'hint', style: 'margin:6px 0' }, '한 줄에 하나씩, "연도 | 내용" 형식으로 붙여넣으면 아래 항목으로 추가돼요.'),
        bulk, h('button', { class: 'btn small', style: 'margin-top:6px', onclick: function () {
          var add = parseCvRows(bulk.value.split('\n'));
          if (!add.length) return;
          add.forEach(function (r) { rows.push(r); }); cvCommit(sec); renderPanel(); toast(add.length + '개 항목을 추가했어요.');
        } }, '항목으로 추가')));
  }

  function viewCv() {
    var lang = S.cvLang, secs = S.content.cv[lang];
    var tabs = h('div', { class: 'tabs' }, [['en', '영어'], ['ko', '한국어']].map(function (t) {
      return h('button', { class: S.cvLang === t[0] ? 'on' : '', onclick: function () { S.cvLang = t[0]; renderPanel(); } }, t[1]);
    }));
    var cards = secs.map(function (sec, i) {
      return h('div', { class: 'card' },
        h('div', { class: 'ctl' },
          h('button', { class: 'btn small', 'aria-label': '위로', onclick: function () { if (moveItem(secs, i, -1)) { renderPanel(); touch(); } } }, '↑'),
          h('button', { class: 'btn small', 'aria-label': '아래로', onclick: function () { if (moveItem(secs, i, 1)) { renderPanel(); touch(); } } }, '↓'),
          h('button', { class: 'btn small danger', onclick: function () { if (confirm('이 섹션을 삭제할까요?')) { secs.splice(i, 1); renderPanel(); touch(); } } }, '삭제')),
        field('섹션 제목', textInput(sec, 'heading')),
        h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: !!sec.home, onchange: function (e) { sec.home = e.target.checked; touch(); } }), '홈 오른쪽에 보여주기'),
        h('span', { class: 'm mute', style: 'display:block;margin:4px 0' }, '항목 (연도 · 내용)'),
        cvSectionBody(sec));
    });
    return h('div', null, h('h2', null, '이력 CV'), h('p', { class: 'lead' }, '영어와 한국어 이력은 따로 관리돼요. 모든 섹션이 연도와 내용을 따로 적는 방식이에요.'),
      tabs, cards, h('button', { class: 'btn', onclick: function () { secs.push({ heading: '', items: [], home: false }); renderPanel(); touch(); } }, '＋ 섹션 추가'));
  }

  function viewTexts() {
    var list = S.content.texts;
    var cards = list.map(function (e, i) {
      return h('div', { class: 'card' },
        h('div', { class: 'ctl' },
          h('button', { class: 'btn small', 'aria-label': '위로', onclick: function () { if (moveItem(list, i, -1)) { renderPanel(); touch(); } } }, '↑'),
          h('button', { class: 'btn small', 'aria-label': '아래로', onclick: function () { if (moveItem(list, i, 1)) { renderPanel(); touch(); } } }, '↓'),
          h('button', { class: 'btn small danger', onclick: function () { if (confirm('이 글을 삭제할까요?')) { list.splice(i, 1); renderPanel(); touch(); } } }, '삭제')),
        h('div', { class: 'row2' },
          field('제목 (한국어 화면)', textInput(e, 'title')),
          field('제목 (영어 화면)', textInput(e, 'title_en'))),
        h('div', { class: 'row2' },
          field('부제 (선택)', h('input', { type: 'text', value: e.subtitle || '', oninput: function (ev) { e.subtitle = ev.target.value || null; touch(); } })),
          field('글쓴이', textInput(e, 'author'))),
        field('본문', areaInput(function () { return e.paras.join('\n\n'); }, function (v) { e.paras = parseParas(v); }, 10), '문단은 빈 줄로 나눠요.'),
        field('각주 (한 줄에 하나, 선택)', areaInput(function () { return e.notes.join('\n'); }, function (v) { e.notes = parseLines(v); }, 3)));
    });
    return h('div', null, h('h2', null, '글 Texts'), h('p', { class: 'lead' }, '전시 서문이나 비평 같은 글이에요.'),
      cards, h('button', { class: 'btn', onclick: function () {
        list.push({ slug: 'text-' + Date.now().toString(36), title: '', title_en: '', subtitle: null, author: '', paras: [], notes: [] });
        renderPanel(); touch();
      } }, '＋ 글 추가'));
  }

  // ---------------------------------------------------------------- menu & pages
  var STATUS_TXT = { menu: '메뉴에 표시', hidden: '메뉴에서 숨김 · 링크로만', draft: '비공개 (임시저장)' };
  var BUILTIN_VIEW = { bio: 'bio', statement: 'statement', works: 'works', cv: 'cv', texts: 'texts', contact: 'site' };
  var BUILTIN_PATH = { bio: '/bio/', statement: '/statement/', works: '/#works', cv: '/cv/', texts: '/texts/', contact: '/contact/' };
  var BUILTIN_NOTE = { bio: '소개 Bio', statement: '작가노트', works: '작품', cv: '이력 CV', texts: '글 Texts', contact: '사이트 정보 (이메일)' };

  function pageUrl(p) { return p.type === 'builtin' ? BUILTIN_PATH[p.id] : '/' + (p.slug || '…') + '/'; }
  function slugOfTitle(t) { return (t || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/['’]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40); }

  async function encryptJson(obj, pw) {
    var salt = crypto.getRandomValues(new Uint8Array(16)), iv = crypto.getRandomValues(new Uint8Array(12));
    var key = await deriveKey(pw, salt);
    var ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv }, key, enc.encode(JSON.stringify(obj)));
    return { v: 1, salt: b64(salt), iv: b64(iv), ct: b64(ct) };
  }
  async function decryptJson(lk, pw) {
    var key = await deriveKey(pw, unb64(lk.salt));
    var pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(lk.iv) }, key, unb64(lk.ct));
    return JSON.parse(dec.decode(pt));
  }

  function radios(name, cur, opts, onchange) {
    return h('div', { class: 'radios' }, opts.map(function (o) {
      return h('label', { class: 'radio' },
        h('input', { type: 'radio', name: name, checked: cur === o[0], onchange: function () { onchange(o[0]); } }),
        h('span', null, h('b', null, o[1]), h('span', { class: 'hint' }, o[2])));
    }));
  }

  function viewPages() {
    var list = S.content.pages;
    var cur = list.filter(function (x) { return x.id === S.psel; })[0];
    if (cur) return viewPageEdit(cur);
    var rows = list.map(function (p, i) {
      var go = function () { S.psel = p.id; renderPanel(); window.scrollTo(0, 0); };
      return h('div', { class: 'prow' + (p.status === 'menu' ? '' : ' off') },
        h('span', { class: 'num' }, String(i + 1).padStart(2, '0')),
        h('div', { class: 't', onclick: go },
          h('b', null, p.title_en || '(제목 없음)'), p._new ? h('span', { class: 'tag' }, '새 페이지') : null,
          p.type === 'builtin' ? h('span', { class: 'tag soft' }, '기본') : null,
          p._lockOn ? h('span', { class: 'tag soft' }, '🔒 잠김') : null,
          h('span', null, [p.title_ko && p.title_ko !== p.title_en ? p.title_ko + ' · ' : '', pageUrl(p), ' · ', STATUS_TXT[p.status]].join(''))),
        h('div', { class: 'ctl' },
          h('button', { class: 'btn small', 'aria-label': '위로', onclick: function () { if (moveItem(list, i, -1)) { renderPanel(); touch(); } } }, '↑'),
          h('button', { class: 'btn small', 'aria-label': '아래로', onclick: function () { if (moveItem(list, i, 1)) { renderPanel(); touch(); } } }, '↓'),
          h('button', { class: 'btn small', onclick: go }, '편집')));
    });
    var menuNow = list.filter(function (p) { return p.status === 'menu'; });
    return h('div', null,
      h('h2', null, '메뉴·페이지'),
      h('p', { class: 'lead' }, '사이트 왼쪽 메뉴에 나오는 순서와 이름, 보이는 방식을 정해요. 새 글 페이지도 여기서 만들어요.'),
      h('p', { class: 'm menuprev' }, '지금 메뉴: ' + (menuNow.map(function (p) { return p.title_en; }).join(' · ') || '(없음)')),
      h('div', { class: 'toolbar' }, h('span', { class: 'm mute' }, list.length + '개'),
        h('button', { class: 'btn', onclick: newPage }, '＋ 새 페이지')),
      h('div', { class: 'wlist' }, rows),
      h('p', { class: 'hint', style: 'margin-top:14px' }, '"기본" 페이지(소개·작가노트·작업·이력·글·연락)는 지울 수 없지만, 이름을 바꾸거나 메뉴에서 숨길 수 있어요. 메뉴에서 숨긴 페이지는 주소를 아는 사람만 들어올 수 있고 검색에도 나오지 않아요.'));
  }

  function newPage() {
    var p = { id: 'p' + Date.now().toString(36), type: 'custom', slug: '', title_en: '', title_ko: '', status: 'menu',
              body_en: '', body_ko: '', locked: null, _new: true, _lockOn: false, _slugTouched: false };
    S.content.pages.push(p); S.psel = p.id; renderPanel(); touch(); window.scrollTo(0, 0);
  }

  function viewPageEdit(p) {
    var list = S.content.pages;
    var back = h('div', { class: 'toolbar' },
      h('button', { class: 'btn small', onclick: function () { S.psel = null; renderPanel(); } }, '← 목록'),
      h('span', { class: 'm mute' }, '주소: ' + pageUrl(p)));
    var titles = h('div', { class: 'row2' },
      field('이름 (영어) *', textInput(p, 'title_en', { after: function () {
        if (p._new && !p._slugTouched) { p.slug = slugOfTitle(p.title_en); var si = $('#pslug'); if (si) si.value = p.slug; }
      } }), '메뉴와 페이지 제목에 쓰여요.'),
      field('이름 (한국어)', textInput(p, 'title_ko'), '비워두면 한국어 화면에서도 영어 이름이 보여요.'));

    if (p.type === 'builtin') {
      return h('div', null, back, h('h2', null, p.title_en || '기본 페이지'), titles,
        h('p', { class: 'm mute', style: 'margin:8px 0 6px' }, '메뉴'),
        radios('st-' + p.id, p.status, [['menu', '메뉴에 표시', '왼쪽 메뉴에 이 페이지가 나와요.'],
          ['hidden', '메뉴에서 숨기기', '페이지는 그대로 있지만 메뉴에는 안 나와요. 주소를 아는 사람만 들어올 수 있고 검색에는 나오지 않아요.']],
          function (v) { p.status = v; touch(); }),
        h('p', { class: 'hint', style: 'margin-top:16px' }, '이 페이지의 내용은 "' + BUILTIN_NOTE[p.id] + '" 메뉴에서 고쳐요.'),
        h('button', { class: 'btn small', style: 'margin-top:8px', onclick: function () { S.view = BUILTIN_VIEW[p.id]; S.psel = null; S.sel = null; renderPanel(); window.scrollTo(0, 0); } }, '내용 고치러 가기 →'));
    }

    var slugField = p._new
      ? field('주소 *', h('input', { type: 'text', id: 'pslug', value: p.slug, placeholder: 'press', oninput: function (e) {
          p._slugTouched = true; p.slug = e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, ''); e.target.value = p.slug; touch();
        } }), '영문 소문자·숫자·하이픈만 써요. 게시한 뒤에는 바꿀 수 없어요. 완성 주소: /' + (p.slug || '…') + '/')
      : h('p', { class: 'hint' }, '주소는 게시된 뒤에는 바꿀 수 없어요. 바꾸려면 새 페이지를 만들고 이 페이지를 지워주세요.');

    var vis = radios('st-' + p.id, p.status, [
      ['menu', '메뉴에 표시하고 공개', '왼쪽 메뉴에 나오고 누구나 볼 수 있어요.'],
      ['hidden', '공개하되 메뉴에는 넣지 않기', '게시는 되지만 메뉴에 나오지 않아요. 링크를 아는 사람만 들어올 수 있고 검색에도 나오지 않아요.'],
      ['draft', '비공개 (임시저장)', '사이트에는 만들어지지 않아요. 글만 저장해 두고 나중에 공개할 때 써요.']],
      function (v) { p.status = v; touch(); });

    // ---- lock
    var lockBox;
    var lockCb = h('input', { type: 'checkbox', checked: p._lockOn, onchange: function (e) {
      if (e.target.checked) {
        p._lockOn = true; p._needsEnc = true; p._plain = { en: p.body_en, ko: p.body_ko }; p.body_en = ''; p.body_ko = '';
        p.locked = p.locked || { hint: '' };
      } else {
        if (!p._plain) { e.target.checked = true; toast('먼저 비밀번호로 잠금을 풀어주세요.'); return; }
        p._lockOn = false; p._needsEnc = false; p.body_en = p._plain.en; p.body_ko = p._plain.ko; p.locked = null; p._plain = null; p._pw = null; p._newPw = ''; p._newPw2 = '';
      }
      renderPanel(); touch();
    } });
    var lockedNow = p._lockOn, unlocked = !!p._plain;
    var lockBody = null;
    if (lockedNow && !unlocked) {
      var pwIn = h('input', { type: 'password', autocomplete: 'off', placeholder: '현재 비밀번호' });
      var open = async function () {
        if (!pwIn.value) return;
        try { var o = await decryptJson(p.locked, pwIn.value); p._plain = { en: o.en || '', ko: o.ko || '' }; p._pw = pwIn.value; renderPanel(); }
        catch (e) { toast('비밀번호가 맞지 않아요.'); }
      };
      pwIn.addEventListener('keydown', function (e) { if (e.key === 'Enter') open(); });
      lockBody = h('div', { class: 'lockedit' },
        h('p', { class: 'hint' }, '내용은 암호화되어 있어요. 고치려면 비밀번호로 잠금을 풀어주세요. (다른 설정은 그대로 바꿀 수 있어요.)'),
        h('div', { class: 'inline' }, pwIn, h('button', { class: 'btn small', onclick: open }, '잠금 풀기')),
        h('details', { style: 'margin-top:12px' }, h('summary', { class: 'hint' }, '비밀번호를 잊었어요'),
          h('p', { class: 'hint', style: 'margin:8px 0' }, '비밀번호는 복구할 수 없어요. 잠금을 없애고 내용을 비운 뒤 새로 쓸 수 있어요.'),
          h('button', { class: 'btn small danger', onclick: function () {
            if (!confirm('이 페이지의 잠긴 내용을 지우고 잠금을 풀까요? 되돌릴 수 없어요. (게시하기 전까지는 "변경 버리기"로 되돌릴 수 있어요.)')) return;
            p._lockOn = false; p.locked = null; p.body_en = ''; p.body_ko = ''; p._plain = null; p._pw = null; renderPanel(); touch();
          } }, '내용 지우고 잠금 해제')));
    } else if (lockedNow) {
      var hasCipher = !!(p.locked && p.locked.ct);
      lockBody = h('div', { class: 'lockedit' },
        h('p', { class: 'hint' }, hasCipher && !p._needsEnc ? '비밀번호를 바꾸려면 아래에 새 비밀번호를 적어주세요. (안 바꾸면 비워두세요.)' : '이 페이지를 열 때 물어볼 비밀번호를 정해주세요.'),
        h('div', { class: 'row2' },
          field(hasCipher ? '새 비밀번호 (8자 이상)' : '비밀번호 (8자 이상) *', h('input', { type: 'password', autocomplete: 'new-password', value: p._newPw || '', oninput: function (e) { p._newPw = e.target.value; touch(); } })),
          field('한 번 더', h('input', { type: 'password', autocomplete: 'new-password', value: p._newPw2 || '', oninput: function (e) { p._newPw2 = e.target.value; touch(); } }))),
        field('비밀번호 안내 문구 (선택)', h('input', { type: 'text', value: p.locked.hint || '', oninput: function (e) { p.locked.hint = e.target.value; touch(); } }),
          '비밀번호 입력창 아래에 보여요. 비밀번호 자체를 적지는 마세요.'));
    }
    var lockSec = h('div', { class: 'lockbox' },
      h('label', { class: 'check' }, lockCb, '비밀번호로 잠그기'),
      h('p', { class: 'hint' }, '잠그면 본문이 암호화되어 저장돼서 비밀번호 없이는 읽을 수 없어요. 이름(제목)과 주소는 누구에게나 보여요. 잠긴 페이지는 검색에 나오지 않아요. 비밀번호가 짧거나 쉬우면 뚫릴 수 있으니 길고 특이하게 정하세요.'),
      lockBody);

    // ---- body
    var bodyHint = '문단은 빈 줄로 나눠요. 줄 맨 앞에 "## "를 붙이면 소제목, [글자](https://주소) 는 링크가 돼요.';
    var body;
    if (lockedNow && !unlocked) body = h('p', { class: 'hint' }, '본문은 잠겨 있어서 여기에 보이지 않아요.');
    else {
      var get = function (k) { return function () { return lockedNow ? p._plain[k] : p['body_' + k]; }; };
      var set = function (k) { return function (v) { if (lockedNow) { p._plain[k] = v; p._needsEnc = true; } else p['body_' + k] = v; }; };
      body = h('div', null,
        field('본문 (영어)', areaInput(get('en'), set('en'), 8), bodyHint),
        field('본문 (한국어)', areaInput(get('ko'), set('ko'), 8), '비워두면 한국어 화면에서도 영어 본문이 보여요.'));
    }

    return h('div', null, back, h('h2', null, p.title_en || '새 페이지'), titles, slugField,
      h('p', { class: 'm mute', style: 'margin:8px 0 6px' }, '공개 방식'), vis, lockSec,
      h('p', { class: 'm mute', style: 'margin:18px 0 6px' }, '본문'), body,
      h('div', { style: 'margin-top:28px;padding-top:16px;border-top:1px solid var(--line)' },
        h('button', { class: 'btn danger', onclick: function () {
          if (!confirm('"' + (p.title_en || '새 페이지') + '" 페이지를 삭제할까요? 게시하기를 누르기 전까지는 되돌릴 수 있어요.')) return;
          list.splice(list.indexOf(p), 1); S.psel = null; renderPanel(); touch();
        } }, '이 페이지 삭제')));
  }

  // ---------------------------------------------------------------- favicon & preview image
  async function squareIcon(blob, size, bg) {
    var bmp = await bitmapFrom(blob);
    var cv = document.createElement('canvas'); cv.width = size; cv.height = size;
    var ctx = cv.getContext('2d');
    if (bg) { ctx.fillStyle = bg; ctx.fillRect(0, 0, size, size); }
    var sc = Math.min(size / bmp.width, size / bmp.height), w = bmp.width * sc, hh = bmp.height * sc;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bmp, (size - w) / 2, (size - hh) / 2, w, hh);
    if (bmp.close) bmp.close();
    return new Promise(function (r) { cv.toBlob(r, 'image/png'); });
  }
  async function icoFromPng(png, size) {
    var data = new Uint8Array(await png.arrayBuffer()), buf = new Uint8Array(22 + data.length), dv = new DataView(buf.buffer);
    dv.setUint16(2, 1, true); dv.setUint16(4, 1, true);               // icon file, one image
    buf[6] = size; buf[7] = size; dv.setUint16(10, 1, true); dv.setUint16(12, 32, true);
    dv.setUint32(14, data.length, true); dv.setUint32(18, 22, true);
    buf.set(data, 22);
    return new Blob([buf], { type: 'image/x-icon' });
  }
  async function setFavicon(file) {
    try {
      var b32 = await squareIcon(file, 32), b48 = await squareIcon(file, 48), b192 = await squareIcon(file, 192), b180 = await squareIcon(file, 180, '#ffffff');
      var ico = await icoFromPng(b48, 48);
      S.media.fav.pending = { files: [
        { path: 'assets/favicon.ico', blob: ico }, { path: 'assets/favicon-32.png', blob: b32 },
        { path: 'assets/favicon-192.png', blob: b192 }, { path: 'assets/apple-touch-icon.png', blob: b180 }],
        url32: URL.createObjectURL(b32), url192: URL.createObjectURL(b192) };
      toast('파비콘을 준비했어요. 게시하기를 눌러야 사이트에 반영돼요.');
    } catch (e) { toast('읽을 수 없는 이미지예요.'); }
    renderPanel(); touch();
  }

  async function renderOg() {
    var o = S.media.og;
    if (!o.src) return;
    var W = 1200, H = 630, cv = document.createElement('canvas'); cv.width = W; cv.height = H;
    var ctx = cv.getContext('2d'), bmp = await bitmapFrom(o.src);
    if (o.mode === 'cover') {
      var s1 = Math.max(W / bmp.width, H / bmp.height), w1 = bmp.width * s1, h1 = bmp.height * s1;
      ctx.drawImage(bmp, (W - w1) / 2, (H - h1) / 2, w1, h1);
    } else {
      ctx.fillStyle = o.mode === 'black' ? '#000' : '#fff'; ctx.fillRect(0, 0, W, H);
      var s2 = Math.min(W / bmp.width, H / bmp.height), w2 = bmp.width * s2, h2 = bmp.height * s2;
      ctx.drawImage(bmp, (W - w2) / 2, (H - h2) / 2, w2, h2);
    }
    if (bmp.close) bmp.close();
    var blob = await new Promise(function (r) { cv.toBlob(r, 'image/jpeg', 0.88); });
    o.pending = { blob: blob, url: URL.createObjectURL(blob) };
  }
  async function setOg(file) {
    try { S.media.og.src = file; await renderOg(); toast('미리보기 이미지를 준비했어요. 게시하기를 눌러야 사이트에 반영돼요.'); }
    catch (e) { S.media.og.src = null; S.media.og.pending = null; toast('읽을 수 없는 이미지예요.'); }
    renderPanel(); touch();
  }

  function viewMedia() {
    var m = S.media, s = S.content.site, stamp = '?t=' + m.stamp;
    function picker(accept, onfile) {
      var fi = h('input', { type: 'file', accept: accept, hidden: true, onchange: function (e) { if (e.target.files[0]) onfile(e.target.files[0]); e.target.value = ''; } });
      return [fi, function () { fi.click(); }];
    }
    // favicon
    var fp = picker('image/*', setFavicon), fav = m.fav, favShow;
    if (fav.pending && fav.pending.remove) favShow = h('p', { class: 'hint' }, '게시하면 파비콘이 없어져요.');
    else if (fav.pending) favShow = h('div', { class: 'favrow' }, h('img', { src: fav.pending.url192, width: 64, height: 64, alt: '' }), h('img', { src: fav.pending.url32, width: 32, height: 32, alt: '' }), h('span', { class: 'hint' }, '새 파비콘 (게시 전)'));
    else if (fav.has) favShow = h('div', { class: 'favrow' }, h('img', { src: '../assets/favicon-192.png' + stamp, width: 64, height: 64, alt: '' }), h('img', { src: '../assets/favicon-32.png' + stamp, width: 32, height: 32, alt: '' }), h('span', { class: 'hint' }, '지금 사용 중'));
    else favShow = h('p', { class: 'hint' }, '지금은 파비콘이 없어요.');
    var favCard = h('div', { class: 'card' }, h('b', null, '파비콘'),
      h('p', { class: 'hint', style: 'margin:4px 0 10px' }, '브라우저 탭과 즐겨찾기에 나오는 작은 아이콘이에요. 정사각형에 가까운 이미지(PNG 권장, 배경이 투명해도 돼요)를 올리면 필요한 크기를 자동으로 만들어요.'),
      favShow,
      h('div', { class: 'ctl2' }, fp[0],
        h('button', { class: 'btn small', onclick: fp[1] }, fav.has || fav.pending ? '다른 이미지로 바꾸기' : '이미지 올리기'),
        fav.pending ? h('button', { class: 'btn small', onclick: function () { fav.pending = null; renderPanel(); touch(); } }, '취소') : null,
        (fav.has && !fav.pending) ? h('button', { class: 'btn small danger', onclick: function () {
          if (confirm('파비콘을 없앨까요? (게시하기 전까지는 되돌릴 수 있어요.)')) { fav.pending = { remove: true }; renderPanel(); touch(); }
        } }, '제거') : null));
    // preview image
    var og = m.og, op = picker('image/*', setOg), ogShow;
    if (og.pending && og.pending.remove) ogShow = h('p', { class: 'hint' }, '게시하면 미리보기 이미지가 없어져요.');
    else if (og.pending) ogShow = h('img', { class: 'ogimg', src: og.pending.url, alt: '' });
    else if (og.has) ogShow = h('img', { class: 'ogimg', src: '../assets/og.jpg' + stamp, alt: '' });
    else ogShow = h('p', { class: 'hint' }, '지금은 미리보기 이미지가 없어요. 그래서 링크를 공유해도 사진 없이 글자만 나와요.');
    var modes = og.src ? h('div', { class: 'tabs' }, [['cover', '꽉 채우기'], ['white', '전체 보이기 (흰 여백)'], ['black', '전체 보이기 (검정 여백)']].map(function (t) {
      return h('button', { class: og.mode === t[0] ? 'on' : '', onclick: async function () { og.mode = t[0]; await renderOg(); renderPanel(); touch(); } }, t[1]);
    })) : null;
    var ogCard = h('div', { class: 'card' }, h('b', null, '사이트 미리보기 이미지'),
      h('p', { class: 'hint', style: 'margin:4px 0 10px' }, '카카오톡·인스타 DM·X·슬랙 등에 홈페이지 주소를 공유할 때 나오는 큰 썸네일이에요. 가로로 긴 1200×630 크기로 자동으로 맞춰요. 작품 페이지를 공유하면 그 작품의 대표 이미지가 나와요.'),
      ogShow, modes,
      h('div', { class: 'ctl2' }, op[0],
        h('button', { class: 'btn small', onclick: op[1] }, og.has || og.pending ? '다른 이미지로 바꾸기' : '이미지 올리기'),
        og.pending ? h('button', { class: 'btn small', onclick: function () { og.pending = null; og.src = null; renderPanel(); touch(); } }, '취소') : null,
        (og.has && !og.pending) ? h('button', { class: 'btn small danger', onclick: function () {
          if (confirm('미리보기 이미지를 없앨까요? (게시하기 전까지는 되돌릴 수 있어요.)')) { og.pending = { remove: true }; renderPanel(); touch(); }
        } }, '제거') : null),
      h('p', { class: 'hint', style: 'margin-top:10px' }, '이미 공유된 링크는 카카오톡·X 같은 서비스가 예전 미리보기를 기억하고 있을 수 있어요. 바뀌어 보이지 않으면 각 서비스의 "미리보기 새로 고침" 도구(예: 카카오 공유 디버거)를 써보세요.'));
    var urlCard = h('div', { class: 'card' }, h('b', null, '사이트 주소 (미리보기용)'),
      field('주소', textInput(s, 'site_url', { type: 'url', ph: 'https://www.dasulkim.com' }),
        '공유 미리보기 이미지는 이 주소를 기준으로 불러와요. 도메인(www.dasulkim.com)을 GitHub로 옮기기 전이라면, 미리보기를 시험해볼 때만 임시로 https://nikkikim.github.io/claude3 처럼 지금 사이트가 열리는 주소를 적을 수 있어요. 비워두면 https://www.dasulkim.com 을 써요. 끝에 / 는 붙이지 마세요.'));
    return h('div', null, h('h2', null, '파비콘·미리보기'), h('p', { class: 'lead' }, '브라우저 탭 아이콘과, 주소를 공유했을 때 나오는 미리보기 이미지를 관리해요.'), favCard, ogCard, urlCard);
  }

  // ---------------------------------------------------------------- search & promotion
  var SUGGEST_EN = ['media artist', 'new media art', 'Korean artist', 'generative art', 'AI art', 'augmented reality', 'interactive art', 'video art', 'art game', 'digital art'];
  var SUGGEST_KO = ['미디어 아티스트', '미디어아트', '뉴미디어', '인공지능 예술', '증강현실', '제너러티브 아트', '인터랙티브 아트', '영상 작가', '아트게임', '현대미술'];

  function copyText(t) {
    var done = function () { toast('복사했어요.'); };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(t).then(done, function () { window.prompt('복사해서 쓰세요', t); });
    else window.prompt('복사해서 쓰세요', t);
  }
  function siteBase() { return ((S.content.site.site_url || '').trim() || 'https://www.dasulkim.com').replace(/\/+$/, ''); }
  function card(title, hint) { return h('div', { class: 'card' }, h('b', null, title), hint ? h('p', { class: 'hint', style: 'margin:4px 0 12px' }, hint) : null); }
  function addWord(s, key, w) {
    var cur = String(s[key] || '').split(/[,\n]/).map(function (x) { return x.trim(); }).filter(Boolean);
    if (cur.indexOf(w) < 0) cur.push(w);
    s[key] = cur.join(', '); renderPanel(); touch();
  }

  function snippet(s) {
    var t = (s.seo_title_en || '').trim() || 'Dasul Kim — Media artist', d = (s.seo_desc_en || '').trim() || s.desc_en || '';
    return h('div', { class: 'snip' }, h('div', { class: 'u' }, siteBase().replace(/^https?:\/\//, '') + ' ›'), h('div', { class: 't' }, t),
      h('div', { class: 'd' }, d.length > 160 ? d.slice(0, 157) + '…' : d));
  }

  function viewSeo() {
    var s = S.content.site, base = siteBase();
    var c1 = card('검색 결과에 보이는 문구', '구글·네이버 같은 검색 결과에 나오는 제목과 설명이에요. 비워두면 기본 문구를 써요.');
    var prev = h('div', { id: 'snipbox' }, snippet(s));
    var reprev = function () { var b = $('#snipbox'); if (b) b.replaceChildren(snippet(s)); };
    c1.append(
      h('div', { class: 'row2' },
        field('제목 (영어)', textInput(s, 'seo_title_en', { ph: 'Dasul Kim — Media artist', after: reprev }), '홈페이지의 검색 제목이에요.'),
        field('제목 (한국어)', textInput(s, 'seo_title_ko', { ph: '김다슬 — 미디어 아티스트' }), '한국어 화면의 탭 제목에 써요.')),
      field('설명 (영어)', areaInput(function () { return s.seo_desc_en || ''; }, function (v) { s.seo_desc_en = v; reprev(); }, 3),
        '120~160자 정도가 좋아요. 비워두면 "사이트 정보"의 홈 소개(영어)를 써요.'), prev);
    var c2 = card('검색 키워드', '쉼표로 나눠서 적어요. 쓰고 싶은 단어는 아래 제안을 눌러 추가할 수 있어요. 구글은 키워드 태그를 순위에 직접 쓰지 않아서, 이 키워드는 검색엔진용 프로필 정보와 메타 태그에 들어가고 실제 효과는 제목·설명·본문에 같은 단어가 자연스럽게 있을 때 커져요. 단어는 5~12개 정도로 정직하게 고르세요.');
    c2.append(
      field('키워드 (영어)', textInput(s, 'keywords_en', { ph: 'media artist, generative art, …' })),
      h('div', { class: 'chips' }, SUGGEST_EN.map(function (w) { return h('button', { class: 'chip', onclick: function () { addWord(s, 'keywords_en', w); } }, '+ ' + w); })),
      field('키워드 (한국어)', textInput(s, 'keywords_ko', { ph: '미디어 아티스트, 미디어아트, …' })),
      h('div', { class: 'chips' }, SUGGEST_KO.map(function (w) { return h('button', { class: 'chip', onclick: function () { addWord(s, 'keywords_ko', w); } }, '+ ' + w); })));
    var c3 = card('프로필 연결', '내 작업을 보여주는 다른 페이지(인스타그램은 자동 포함)를 한 줄에 하나씩 적으면, 검색엔진이 이 사이트와 같은 사람의 페이지로 묶어 이해하는 데 도움이 돼요. 예: Vimeo, 전시 기관의 작가 소개 페이지, Artsy 등.');
    c3.append(field('다른 주소 (한 줄에 하나)', areaInput(function () { return s.same_as || ''; }, function (v) { s.same_as = v; }, 3)));
    var c4 = card('검색엔진에 등록하기', '사이트를 만들어도 검색엔진이 바로 알지는 못해요. 아래 서비스에 한 번씩 등록하면 훨씬 빨리 검색에 나와요. 각 서비스가 알려주는 "인증 코드"를 아래에 붙여넣고 게시하면 소유자 확인이 돼요.');
    c4.append(
      h('p', { class: 'hint' }, '1) 등록 → 2) HTML 태그 방식 선택 → 3) content="…" 안의 코드만 아래에 붙여넣기 → 4) 게시하기 → 5) 서비스에서 "확인" → 6) 사이트맵 주소 제출'),
      h('div', { class: 'row2' },
        field('구글 인증 코드', textInput(s, 'google_verify', { ph: 'google-site-verification 값' })),
        field('네이버 인증 코드', textInput(s, 'naver_verify', { ph: 'naver-site-verification 값' }))),
      h('div', { class: 'row2' }, field('빙(Bing) 인증 코드', textInput(s, 'bing_verify', { ph: 'msvalidate.01 값' })), h('span')),
      h('div', { class: 'ctl2' },
        h('a', { class: 'btn small', href: 'https://search.google.com/search-console', target: '_blank', rel: 'noopener' }, 'Google Search Console ↗'),
        h('a', { class: 'btn small', href: 'https://searchadvisor.naver.com', target: '_blank', rel: 'noopener' }, '네이버 서치어드바이저 ↗'),
        h('a', { class: 'btn small', href: 'https://www.bing.com/webmasters', target: '_blank', rel: 'noopener' }, 'Bing 웹마스터 ↗')),
      h('div', { class: 'inline', style: 'margin-top:12px;max-width:none' }, h('input', { type: 'text', readonly: true, value: base + '/sitemap.xml' }),
        h('button', { class: 'btn small', onclick: function () { copyText(base + '/sitemap.xml'); } }, '사이트맵 주소 복사')));
    return h('div', null, h('h2', null, '검색·홍보'), h('p', { class: 'lead' }, '검색에 잘 걸리고, 공유할 때 눈에 띄도록 도와주는 설정이에요.'),
      c1, c2, c3, c4, utmCard(), tipsCard());
  }

  function utmCard() {
    var base = siteBase(), st = { dest: '/', source: 'instagram', custom: '', medium: 'social', campaign: '' };
    var dests = [['/', '홈']];
    S.content.pages.forEach(function (p) {
      if (p.status === 'draft') return;
      if (p.id === 'works') return;
      dests.push([pageUrl(p), p.title_en + ' (페이지)']);
    });
    S.content.works.forEach(function (w) { if (!w._new && w.slug) dests.push(['/works/' + w.slug + '/', w.title_en + ' (작품)']); });
    var out = h('input', { type: 'text', readonly: true });
    function build() {
      var src = st.source === 'other' ? (st.custom.trim() || 'other') : st.source;
      var q = ['utm_source=' + encodeURIComponent(src), 'utm_medium=' + encodeURIComponent(st.medium)];
      if (st.campaign.trim()) q.push('utm_campaign=' + encodeURIComponent(st.campaign.trim()));
      out.value = base + st.dest + '?' + q.join('&');
    }
    var sel = function (opts, key, after) {
      return h('select', { onchange: function (e) { st[key] = e.target.value; if (after) after(); build(); } },
        opts.map(function (o) { return h('option', { value: o[0], selected: o[0] === st[key] }, o[1]); }));
    };
    var customIn = h('input', { type: 'text', placeholder: '예: kakao', style: 'display:none', oninput: function (e) { st.custom = e.target.value; build(); } });
    var c = card('홍보 링크 만들기', '같은 주소라도 "어디에 올린 링크인지"를 꼬리표로 붙여두면, 방문 통계에서 어느 홍보가 효과 있었는지 구분돼요. 인스타그램 프로필·소개글, 뉴스레터, 전시 안내 메일마다 다른 링크를 만들어 쓰세요.');
    c.append(
      h('div', { class: 'row2' }, field('어느 페이지로 연결할까요', sel(dests, 'dest')),
        field('어디에 올리나요', sel([['instagram', '인스타그램'], ['kakao', '카카오톡'], ['x', 'X(트위터)'], ['facebook', '페이스북'], ['newsletter', '뉴스레터'], ['email', '이메일'], ['blog', '블로그'], ['other', '직접 입력']], 'source', function () { customIn.style.display = st.source === 'other' ? '' : 'none'; }))),
      customIn,
      h('div', { class: 'row2' }, field('방식', sel([['social', 'SNS'], ['message', '메신저'], ['email', '이메일'], ['qr', 'QR·인쇄물'], ['referral', '다른 사이트']], 'medium')),
        field('캠페인 이름 (선택)', h('input', { type: 'text', placeholder: '예: solo-show-2026', oninput: function (e) { st.campaign = e.target.value; build(); } }))),
      h('div', { class: 'inline', style: 'max-width:none' }, out, h('button', { class: 'btn small', onclick: function () { copyText(out.value); } }, '복사')));
    build();
    return c;
  }

  function tipsCard() {
    var tips = [
      ['이름 표기를 통일하세요', '"김다슬"과 "Dasul Kim"을 사이트·인스타그램·전시 소개·보도자료에 똑같이 쓰면 검색엔진이 같은 사람으로 이해해요.'],
      ['다른 곳에서 이 사이트로 링크를 받으세요', '참여한 전시·기관·갤러리의 작가 소개 페이지, 인터뷰 기사, 학교·레지던시 페이지에서 이 주소로 링크를 걸어달라고 부탁하세요. 검색 순위에 가장 큰 영향을 주는 것 중 하나예요.'],
      ['인스타그램 프로필 링크를 연결하세요', '프로필의 링크를 이 사이트로 두고, 위의 "홍보 링크"로 꼬리표를 붙이면 인스타그램에서 온 방문이 따로 집계돼요.'],
      ['이메일 서명·명함·포트폴리오 PDF에 주소를 넣으세요', '전시 지원서나 메일마다 주소(와 QR)를 넣어두면 꾸준히 방문이 생겨요. 인쇄물에는 "QR·인쇄물" 꼬리표 링크를 쓰세요.'],
      ['작품 설명을 충실하게 쓰세요', '검색엔진은 글을 읽어요. 작품 제목·연도·매체·전시 이력이 글로 적혀 있을수록 잘 걸려요. 사진만 있는 페이지는 거의 검색에 나오지 않아요.'],
      ['보도자료용 페이지를 만들어두세요', '"메뉴·페이지"에서 Press 페이지를 만들어 약력·작가노트·대표 이미지 사용 안내를 적어두면 기자·큐레이터가 찾기 쉬워요. 메뉴에 넣고 싶지 않다면 "공개하되 메뉴에는 넣지 않기"로 두고 링크만 보내세요.'],
      ['공유 미리보기 이미지를 올리세요', '"파비콘·미리보기"에서 대표 이미지를 올리면 링크를 보낼 때 클릭률이 올라가요.'],
      ['검색엔진에 등록하세요', '위의 구글·네이버·빙 등록은 한 번이면 돼요. 한국에서는 네이버 등록이 특히 중요해요.'],
      ['(참고) 한국어 검색을 더 키우고 싶다면', '지금은 영어·한국어가 한 주소에서 버튼으로 바뀌는 방식이라, 검색엔진에는 영어 제목·설명이 기본으로 보여요. 한국어 검색이 중요해지면 한국어 전용 주소(/ko/)를 따로 만드는 방법이 있어요. 필요하면 말씀해 주세요.']];
    var c = card('홍보 아이디어', '비용 없이 바로 할 수 있는 것부터 적었어요.');
    c.append(h('ol', { class: 'tips' }, tips.map(function (t) { return h('li', null, h('b', null, t[0]), h('span', { class: 'hint' }, t[1])); })));
    return c;
  }

  // ---------------------------------------------------------------- visitor statistics (GoatCounter)
  var GCKEY = 'dk_admin_gc';
  var GC = { token: null, tokenLoaded: false, range: 30, data: null, loading: false, err: '' };
  function gcCode() { return String(S.content.site.goatcounter || '').trim().toLowerCase().replace(/[^a-z0-9-]/g, ''); }

  async function gcLoadToken() {
    if (GC.tokenLoaded) return;
    GC.tokenLoaded = true;
    try {
      var v = JSON.parse(localStorage.getItem(GCKEY) || 'null');
      if (v && sessionPw) GC.token = await unseal(v, sessionPw);
    } catch (e) { GC.token = null; }
  }
  async function gcGet(path, params) {
    var q = Object.keys(params || {}).map(function (k) { return k + '=' + encodeURIComponent(params[k]); }).join('&');
    var r = await fetch('https://' + gcCode() + '.goatcounter.com/api/v0' + path + (q ? '?' + q : ''),
      { headers: { 'Authorization': 'Bearer ' + GC.token, 'Accept': 'application/json' } });
    if (!r.ok) { var e = new Error('HTTP ' + r.status); e.status = r.status; throw e; }
    return r.json();
  }
  async function gcFetchAll() {
    GC.loading = true; GC.err = ''; renderPanel();
    var end = new Date(), start = new Date(Date.now() - GC.range * 86400000); start.setHours(0, 0, 0, 0);
    var range = { start: start.toISOString(), end: end.toISOString() };
    function P(extra) { return Object.assign({}, range, extra || {}); }
    try {
      var names = ['total', 'hits', 'toprefs', 'locations', 'sizes', 'systems', 'browsers', 'languages', 'campaigns'];
      var res = await Promise.all([
        gcGet('/stats/total', P()), gcGet('/stats/hits', P({ limit: 10 })),
        gcGet('/stats/toprefs', P({ limit: 10 })), gcGet('/stats/locations', P({ limit: 12 })), gcGet('/stats/sizes', P()),
        gcGet('/stats/systems', P({ limit: 8 })), gcGet('/stats/browsers', P({ limit: 8 })),
        gcGet('/stats/languages', P({ limit: 8 })), gcGet('/stats/campaigns', P({ limit: 8 }))]);
      GC.data = {}; names.forEach(function (n, i) { GC.data[n] = res[i]; });
    } catch (e) {
      GC.data = null;
      GC.err = e.status === 401 || e.status === 403 ? '통계 토큰이 맞지 않거나 "통계 읽기" 권한이 없어요. 토큰을 다시 만들어 연결해주세요.'
        : e.status ? '통계 서버가 오류를 알려왔어요 (' + e.message + ').' : '통계를 불러오지 못했어요. 인터넷 연결이나 광고 차단 프로그램을 확인하거나, 아래 "대시보드 열기"로 직접 보세요.';
    }
    GC.loading = false; if (S.view === 'stats') renderPanel();
  }

  function blist(title, rows, note) {
    var list = (rows || []).filter(function (r) { return r && r.count > 0; }), max = list.reduce(function (m, r) { return Math.max(m, r.count); }, 0) || 1;
    return h('div', { class: 'bl' }, h('div', { class: 'm mute' }, title),
      list.length ? list.map(function (r) {
        return h('div', { class: 'brow' }, h('span', { class: 'bn', title: r.name || r.path || '' }, r.name || r.path || '(직접 방문)'),
          h('span', { class: 'bbar' }, h('i', { style: 'width:' + Math.round(r.count / max * 100) + '%' })), h('span', { class: 'bc' }, String(r.count)));
      }) : h('p', { class: 'hint' }, '아직 데이터가 없어요.'),
      note ? h('p', { class: 'hint' }, note) : null);
  }

  function statsBody() {
    var d = GC.data, days = (d.total.stats || []), hours = new Array(24).fill(0), sumDaily = 0, maxDay = 1;
    days.forEach(function (x) { sumDaily += x.daily || 0; maxDay = Math.max(maxDay, x.daily || 0); (x.hourly || []).forEach(function (n, i) { if (i < 24) hours[i] += n || 0; }); });
    var maxH = Math.max.apply(null, hours.concat([1]));
    var sizes = (d.sizes.stats || []);
    return h('div', null,
      h('div', { class: 'kpis' },
        h('div', null, h('b', null, String(d.total.total || 0)), h('span', { class: 'hint' }, '방문자 (기간 합계)')),
        h('div', null, h('b', null, String(sumDaily)), h('span', { class: 'hint' }, '일별 방문 합계')),
        h('div', null, h('b', null, days.length ? (sumDaily / days.length).toFixed(1) : '0'), h('span', { class: 'hint' }, '하루 평균'))),
      h('div', { class: 'm mute', style: 'margin:14px 0 4px' }, '날짜별 방문'),
      h('div', { class: 'chart' }, days.map(function (x) { return h('i', { title: x.day + ' · ' + (x.daily || 0) + '명', style: 'height:' + Math.max(2, Math.round((x.daily || 0) / maxDay * 100)) + '%' }); })),
      h('div', { class: 'm mute', style: 'margin:14px 0 4px' }, '시간대별 방문 (0시~23시)'),
      h('div', { class: 'chart hours' }, hours.map(function (n, i) { return h('i', { title: i + '시 · ' + n + '명', style: 'height:' + Math.max(2, Math.round(n / maxH * 100)) + '%' }); })),
      h('p', { class: 'hint' }, '시간은 GoatCounter 사이트 설정의 시간대 기준이에요. (GoatCounter → Settings → Timezone을 Asia/Seoul로 맞추면 한국 시간으로 보여요.)'),
      h('div', { class: 'grid2' },
        blist('인기 페이지', (d.hits.hits || []).map(function (x) { return { name: x.path, count: x.count }; })),
        blist('어디서 왔나요 (접근 경로)', d.toprefs.stats),
        blist('어느 나라에서 (위치)', d.locations.stats, '국가 단위까지만 알 수 있어요. 개인을 식별하지 않아요.'),
        blist('기기 (화면 크기)', sizes),
        blist('운영체제', d.systems.stats),
        blist('브라우저', d.browsers.stats),
        blist('언어', d.languages.stats),
        blist('홍보 링크(캠페인)', d.campaigns.stats, '"검색·홍보"에서 만든 꼬리표 링크로 들어온 방문이에요.')));
  }

  function viewStats() {
    var s = S.content.site, code = gcCode();
    var codeCard = card('방문 통계 연결 (GoatCounter)', 'GoatCounter는 쿠키 없이 방문자 수·위치(국가)·시간·접근 경로·기기를 세어주는 무료 서비스예요(개인·비영리용). 이 사이트에는 계정을 만들 때 정한 이름(코드)만 연결하면 돼요.');
    codeCard.append.apply(codeCard, [
      !code ? h('ol', { class: 'tips' },
        h('li', null, h('a', { class: 'link', href: 'https://www.goatcounter.com/signup', target: '_blank', rel: 'noopener' }, 'goatcounter.com/signup'), '에서 가입해요. "Site code"는 영문 소문자로 정해요. (예: dasulkim → dasulkim.goatcounter.com)'),
        h('li', null, '아래 칸에 그 코드를 적고 "게시하기"를 눌러요. 그때부터 방문이 집계돼요.'),
        h('li', null, 'GoatCounter → Settings에서 Timezone을 Asia/Seoul로 바꿔두면 시간이 한국 기준으로 나와요.')) : null,
      field('GoatCounter 코드', textInput(s, 'goatcounter', { ph: 'dasulkim', after: function () { s.goatcounter = String(s.goatcounter || '').toLowerCase().replace(/[^a-z0-9-]/g, ''); } }),
        code ? '현재 연결: https://' + code + '.goatcounter.com · 비우고 게시하면 집계를 멈춰요. 바꾼 뒤에는 게시하기를 눌러야 적용돼요.' : '게시하기를 누르면 사이트에 집계 코드가 들어가요.')].filter(Boolean));
    var body = [h('h2', null, '방문 통계'), h('p', { class: 'lead' }, '방문자의 위치(국가)·시간·접근 경로·기기를 확인해요.'), codeCard];
    if (!code) return h('div', null, body);

    var skip = false; try { skip = localStorage.getItem('skipgc') === 't'; } catch (e) {}
    var act = h('div', { class: 'ctl2' },
      h('a', { class: 'btn small', href: 'https://' + code + '.goatcounter.com', target: '_blank', rel: 'noopener' }, '대시보드 열기 ↗'),
      h('button', { class: 'btn small', onclick: function () {
        try { if (skip) localStorage.removeItem('skipgc'); else localStorage.setItem('skipgc', 't'); } catch (e) {}
        renderPanel();
      } }, skip ? '이 기기의 내 방문도 집계하기' : '이 기기의 내 방문은 집계하지 않기'));
    body.push(h('div', { class: 'card' }, h('b', null, '내 방문 제외'), h('p', { class: 'hint', style: 'margin:4px 0 8px' },
      skip ? '이 브라우저에서의 방문은 집계되지 않아요.' : '내가 사이트를 확인하느라 들어간 방문이 섞이지 않게 할 수 있어요. 기기·브라우저마다 따로 설정해요. (휴대폰에서는 사이트 주소 끝에 #toggle-goatcounter 를 붙여 열면 켜고 끌 수 있어요.)'), act));

    var tokCard = card('통계를 이 화면에서 보기', null);
    if (!GC.tokenLoaded) { gcLoadToken().then(function () { if (S.view === 'stats') renderPanel(); }); body.push(tokCard, h('p', { class: 'hint' }, '불러오는 중…')); return h('div', null, body); }
    if (!GC.token) {
      var tk = h('input', { type: 'password', autocomplete: 'off', placeholder: 'GoatCounter API 토큰' });
      tokCard.append(
        h('ol', { class: 'tips' },
          h('li', null, 'GoatCounter에 로그인 → 오른쪽 위 Settings → "API" 탭 → "Create new token"'),
          h('li', null, '권한은 "Read statistics"만 체크해요. (쓰기 권한은 필요 없어요.)'),
          h('li', null, '만들어진 토큰을 아래에 붙여넣어요.')),
        h('div', { class: 'inline', style: 'max-width:none' }, tk, h('button', { class: 'btn small', onclick: async function () {
          var t = tk.value.trim(); if (!t) return;
          if (!sessionPw) { toast('다시 잠금을 풀고 시도해주세요.'); return; }
          try { localStorage.setItem(GCKEY, JSON.stringify(await seal(t, sessionPw))); } catch (e) { toast('이 브라우저에는 저장할 수 없어요.'); return; }
          GC.token = t; gcFetchAll();
        } }, '연결')),
        h('p', { class: 'hint', style: 'margin-top:8px' }, '토큰은 관리 비밀번호로 암호화해서 이 브라우저에만 저장돼요. 사이트에는 올라가지 않아요.'));
      body.push(tokCard); return h('div', null, body);
    }
    tokCard.append(h('div', { class: 'ctl2' },
      h('div', { class: 'tabs', style: 'margin:0' }, [[7, '7일'], [30, '30일'], [90, '90일'], [365, '1년']].map(function (r) {
        return h('button', { class: GC.range === r[0] ? 'on' : '', onclick: function () { GC.range = r[0]; gcFetchAll(); } }, r[1]);
      })),
      h('button', { class: 'btn small', onclick: gcFetchAll }, '새로고침'),
      h('button', { class: 'btn small', onclick: function () { if (confirm('이 브라우저에 저장된 통계 토큰을 지울까요?')) { localStorage.removeItem(GCKEY); GC.token = null; GC.data = null; renderPanel(); } } }, '토큰 지우기')));
    body.push(tokCard);
    if (GC.loading) body.push(h('p', { class: 'hint' }, '불러오는 중…'));
    else if (GC.err) body.push(h('div', { class: 'msg bad', style: 'padding:9px 12px;border:1px solid #f0b7b0;background:#fdf3f2' }, GC.err));
    else if (GC.data) body.push(statsBody());
    else { GC.data = null; setTimeout(function () { if (S.view === 'stats' && !GC.data && !GC.loading && !GC.err) gcFetchAll(); }, 0); }
    return h('div', null, body);
  }

  // ---------------------------------------------------------------- settings (only reachable after logging in)
  function viewSettings() {
    var tokenCard = card('이 기기에서 토큰 지우기', '이 브라우저에 저장된 토큰을 지워요. 다시 쓰려면 이 화면의 비밀번호 칸에 GitHub 토큰을 한 번 입력하고 비밀번호를 새로 정해야 해요.');
    tokenCard.append(h('button', { class: 'btn small danger', onclick: function () {
      var msg = '이 기기에 저장된 토큰을 지울까요?' + (isDirty() ? '\n게시하지 않은 변경 사항은 사라져요.' : '');
      if (!confirm(msg)) return;
      try { localStorage.removeItem(VAULT); localStorage.removeItem(GCKEY); } catch (e) {}
      token = null; sessionPw = null; GC.token = null; GC.tokenLoaded = false; GC.data = null;
      S.content = null; S.phase = 'lock'; S.build = null; renderLock();
    } }, '토큰 지우기'));
    var advCard = card('고급 설정', '저장소나 브랜치를 옮겼을 때만 바꿔요. 저장한 뒤 새로 열면 적용돼요.');
    advCard.append(
      h('div', { class: 'row2' }, field('소유자', textInput(cfg, 'owner')), field('저장소', textInput(cfg, 'repo'))),
      field('브랜치', textInput(cfg, 'branch')),
      h('button', { class: 'btn small', onclick: function () {
        try { localStorage.setItem(CFGKEY, JSON.stringify({ owner: cfg.owner, repo: cfg.repo, branch: cfg.branch })); toast('저장했어요.'); } catch (e) {}
      } }, '설정 저장'));
    return h('div', null, h('h2', null, '설정'), h('p', { class: 'lead' }, '이 기기와 저장소 연결에 관한 설정이에요.'), tokenCard, advCard);
  }

  // the live site shown inside the admin instead of a new tab (GoatCounter's own dashboard refuses to be framed)
  function closeEmbed() { var e = $('#embed'); if (e) e.remove(); }
  function openEmbed(url, title) {
    closeEmbed();
    var frame = h('iframe', { src: url, title: title, referrerpolicy: 'no-referrer-when-downgrade',
      sandbox: 'allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox' });
    var box = h('div', { id: 'embed', class: 'embed', role: 'dialog', 'aria-label': title },
      h('div', { class: 'ebar' }, h('b', null, title),
        h('span', { class: 'hint' }, '화면이 비어 있거나 로그인이 안 되면 "새 탭에서 열기"를 눌러주세요.'),
        h('a', { class: 'btn small', href: url, target: '_blank', rel: 'noopener' }, '새 탭에서 열기 ↗'),
        h('button', { class: 'btn small', onclick: closeEmbed }, '닫기')),
      frame);
    document.body.append(box);
  }
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') closeEmbed(); });

  // ---------------------------------------------------------------- shell
  function renderPanel() {
    var p = $('#panel'); if (!p) return;
    var v = S.view, node;
    if (v === 'works') node = viewWorks();
    else if (v === 'site') node = viewSite();
    else if (v === 'pages') node = viewPages();
    else if (v === 'media') node = viewMedia();
    else if (v === 'seo') node = viewSeo();
    else if (v === 'stats') node = viewStats();
    else if (v === 'settings') node = viewSettings();
    else if (v === 'bio') node = viewParas('bio', '소개 Bio', '소개 글이에요.');
    else if (v === 'statement') node = viewParas('statement', '작가노트', '작가노트 글이에요.');
    else if (v === 'cv') node = viewCv();
    else node = viewTexts();
    p.replaceChildren(node);
    refreshNav();
  }
  function refreshNav() {
    var ck = changedKeys();
    var imgs = pendingImages() > 0 || pendingDeletes() > 0;
    var nav = $('.side');
    if (nav) {
      var sig = navItems().map(function (i) { return i.k + '|' + i.label + '|' + i.off; }).join(';');
      if (nav.dataset.sig !== sig) buildNav(nav);
    }
    Array.prototype.forEach.call(document.querySelectorAll('.side button'), function (b) {
      var k = b.dataset.k;
      b.classList.toggle('on', k.indexOf('page:') === 0 ? (S.view === 'pages' && S.psel === k.slice(5)) : (k === S.view && !(k === 'pages' && S.psel && S.content.pages.some(function (p) { return p.id === S.psel && p.type !== 'builtin'; }))));
      var d = b.querySelector('.dot'); if (d) d.style.display = (ck.indexOf(k) >= 0 || (k === 'works' && imgs) || (k === 'media' && mediaPending() > 0)) ? '' : 'none';
    });
  }
  function buildNav(nav) {
    function item(k, label, off) {
      return h('button', { 'data-k': k, class: off ? 'off' : '', onclick: function () {
        if (k.indexOf('page:') === 0) { S.view = 'pages'; S.psel = k.slice(5); }
        else { S.view = k; S.psel = null; }
        S.sel = null; renderPanel(); window.scrollTo(0, 0);
      } }, h('span', null, label), h('span', { class: 'dot', style: 'display:none' }));
    }
    var items = navItems();
    nav.dataset.sig = items.map(function (i) { return i.k + '|' + i.label + '|' + i.off; }).join(';');
    nav.replaceChildren.apply(nav, items.map(function (i) { return item(i.k, i.label, i.off); })
      .concat([h('div', { class: 'sep', 'aria-hidden': 'true' })], TOOLS.map(function (t) { return item(t[0], t[1], false); })));
  }
  function summary() {
    var names = { works: '작품', site: '사이트 정보', pages: '메뉴·페이지', bio: '소개', statement: '작가노트', cv: 'CV', texts: '글' };
    var parts = changedKeys().map(function (k) { return names[k]; });
    if (S.media && S.media.fav.pending) parts.push(S.media.fav.pending.remove ? '파비콘 제거' : '파비콘 교체');
    if (S.media && S.media.og.pending) parts.push(S.media.og.pending.remove ? '미리보기 이미지 제거' : '미리보기 이미지 교체');
    if (pendingImages()) parts.push('새 이미지 ' + pendingImages() + '장');
    if (pendingDeletes()) parts.push('삭제 ' + pendingDeletes() + '건');
    return parts;
  }
  function refreshBar() {
    var btn = $('#publish'), info = $('#dirtyinfo');
    if (!btn) return;
    var parts = summary();
    btn.disabled = S.busy || parts.length === 0;
    var d = $('#discard'); if (d) d.disabled = S.busy || parts.length === 0;
    if (info) info.textContent = parts.length ? '변경: ' + parts.join(', ') : '변경 사항 없음';
    refreshNav();
  }

  function renderBuild() {
    var box = $('#build'); if (!box) return;
    box.replaceChildren();
    if (!S.build) return;
    box.append(h('div', { class: 'msg ' + (S.build.kind || '') }, S.build.text,
      S.build.link ? [' ', h('a', { class: 'link', href: S.build.link, target: '_blank', rel: 'noopener' }, S.build.linkText || '열기')] : null));
  }
  function setBuild(text, kind, link, linkText) { S.build = text ? { text: text, kind: kind, link: link, linkText: linkText } : null; renderBuild(); }

  function renderMain() {
    var app = $('#app'); app.replaceChildren();
    var nav = h('nav', { class: 'side', 'aria-label': '메뉴' });
    buildNav(nav);
    app.append(
      h('header', { class: 'bar' },
        h('div', { class: 'title' }, h('b', null, '사이트 관리'), h('span', { class: 'm mute' }, cfg.owner + '/' + cfg.repo + ' · ' + cfg.branch)),
        h('div', { class: 'right' },
          h('span', { class: 'm mute', id: 'dirtyinfo' }, ''),
          h('button', { class: 'btn small', id: 'discard', onclick: discard }, '변경 버리기'),
          h('button', { class: 'btn primary', id: 'publish', onclick: publish }, '게시하기'),
          h('button', { class: 'btn small', onclick: function () { openEmbed(new URL('../', location.href).href, '라이브 사이트'); } }, '사이트 보기'),
          h('button', { class: 'btn small', onclick: lock }, '잠그기'))),
      h('div', { class: 'build', id: 'build' }),
      h('div', { class: 'body' }, nav, h('main', { class: 'panel', id: 'panel' })));
    renderPanel(); refreshBar(); renderBuild();
  }

  async function discard() {
    if (!isDirty() || !confirm('고친 내용을 모두 버리고 저장소의 현재 내용으로 되돌릴까요?')) return;
    S.busy = true; refreshBar();
    try { await loadContent(); toast('변경 내용을 버렸어요.'); } catch (e) { toast(explain(e)); }
    S.busy = false; renderPanel(); refreshBar();
  }

  function lock() {
    if (isDirty() && !confirm('게시하지 않은 변경 사항이 있어요. 그래도 잠글까요?')) return;
    token = null; sessionPw = null; GC.token = null; GC.tokenLoaded = false; GC.data = null; S.content = null; S.phase = 'lock'; S.build = null; renderLock();
  }

  // ---------------------------------------------------------------- publish (one commit)
  function validate() {
    var problems = [], ws = S.content.works;
    ws.forEach(function (w, i) {
      var name = (w.title_en || '(제목 없음)') + ' [' + (i + 1) + '번째 작품]';
      if (!String(w.title_en || '').trim()) problems.push(name + ': 영어 제목이 필요해요.');
      if (!(parseInt(w.year, 10) >= 1900)) problems.push(name + ': 연도를 숫자로 적어주세요.');
      if (!w.images.length) problems.push(name + ': 이미지가 한 장 이상 필요해요.');
    });
    var seen = {};
    S.content.pages.forEach(function (p, i) {
      var nm = (p.title_en || '(이름 없음)') + ' [메뉴·페이지 ' + (i + 1) + '번째]';
      if (!String(p.title_en || '').trim()) problems.push(nm + ': 영어 이름이 필요해요.');
      if (p.type === 'builtin') return;
      if (!/^[a-z0-9][a-z0-9-]{0,59}$/.test(p.slug || '')) problems.push(nm + ': 주소를 영문 소문자·숫자·하이픈으로 적어주세요.');
      else if (RESERVED.indexOf(p.slug) >= 0) problems.push(nm + ': "' + p.slug + '" 는 이미 사이트에서 쓰는 주소예요. 다른 주소를 써주세요.');
      else if (seen[p.slug]) problems.push(nm + ': 같은 주소의 페이지가 둘 있어요.');
      seen[p.slug] = 1;
      if (needsEnc(p)) {
        var pw = p._newPw || p._pw;
        if (!pw) problems.push(nm + ': 잠금 비밀번호를 정해주세요.');
        else if (p._newPw) {
          if (p._newPw.length < 8) problems.push(nm + ': 비밀번호는 8자 이상이어야 해요.');
          else if (p._newPw !== p._newPw2) problems.push(nm + ': 비밀번호 두 칸이 서로 달라요.');
        }
      }
    });
    var s = S.content.site;
    if (s.site_url && !/^https?:\/\/[^\s/]+(\/[^\s?#]*[^\s/?#])?$/.test(s.site_url.trim())) problems.push('미리보기 사이트 주소: https://… 형식으로, 끝에 / 없이 적어주세요.');
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s.email || '')) problems.push('사이트 정보: 이메일 형식을 확인해주세요.');
    S.content.cv.en.concat(S.content.cv.ko).forEach(function (sec) { if (!String(sec.heading).trim()) problems.push('CV: 제목이 비어 있는 섹션이 있어요.'); });
    S.content.texts.forEach(function (t) { if (!String(t.title).trim()) problems.push('글: 제목이 비어 있는 글이 있어요.'); });
    return problems;
  }

  async function publish() {
    if (S.busy || !isDirty()) return;
    var problems = validate();
    if (problems.length) { setBuild('먼저 확인해주세요:\n' + problems.join('\n'), 'bad'); $('#build .msg').style.whiteSpace = 'pre-line'; return; }
    if (!confirm('지금까지 고친 내용을 사이트에 게시할까요?\n(' + summary().join(', ') + ')')) return;
    S.busy = true; refreshBar();
    try {
      var ws = S.content.works;
      // slugs for new works
      var used = {}; ws.forEach(function (w) { if (!w._new) used[w.slug] = 1; });
      ws.forEach(function (w) {
        if (!w._new) return;
        var base = slugify(w.title_en), s = base, n = 2;
        while (used[s]) s = base + '-' + (n++);
        w.slug = s; used[s] = 1;
      });
      ws.forEach(function (w, i) { w.n = i + 1; w.year = parseInt(w.year, 10); w.title_ko = (w.title_ko || '').trim() || w.title_en.trim(); w.title_en = w.title_en.trim(); });

      setBuild('이미지를 준비하는 중…');
      var pg = S.content.pages;
      for (var pi = 0; pi < pg.length; pi++) {
        var pp = pg[pi];
        pp.title_en = pp.title_en.trim(); pp.title_ko = (pp.title_ko || '').trim() || pp.title_en;
        if (pp.type === 'builtin') continue;
        if (needsEnc(pp)) {
          var epw = pp._newPw || pp._pw;
          var cipher = await encryptJson({ en: pp._plain ? pp._plain.en : '', ko: pp._plain ? pp._plain.ko : '' }, epw);
          pp.locked = { v: 1, salt: cipher.salt, iv: cipher.iv, ct: cipher.ct, hint: (pp.locked && pp.locked.hint) || '' };
        }
        if (pp._lockOn) { pp.body_en = ''; pp.body_ko = ''; }
      }
      var entries = [];
      KEYS.forEach(function (k) {
        var t = ser(S.content[k]);
        if (t !== S.origSer[k]) entries.push({ path: 'content/' + k + '.json', text: t });
      });
      for (var i = 0; i < ws.length; i++) {
        var w = ws[i], dir = 'assets/works/' + w.slug;
        w.images.forEach(function (im) { if (im._blob) entries.push({ path: dir + '/' + im.f, blob: im._blob }); });
        (w._deleted || []).forEach(function (f) { entries.push({ path: dir + '/' + f, del: true }); });
        if (w.images.length && (w._new || w.images[0].f !== w._coverFrom)) {
          var src = w.images[0]._blob || w.images[0]._cached;
          if (!src) { var resp = await fetch('../assets/works/' + w.slug + '/' + w.images[0].f, { cache: 'no-store' }); if (!resp.ok) throw new Error('대표 이미지를 읽지 못했어요.'); src = await resp.blob(); }
          var cv = await resizeToJpeg(src, 900, 0.8);
          entries.push({ path: dir + '/cover.jpg', blob: cv.blob });
        }
      }
      var md = S.media;
      if (md.fav.pending) FAV_FILES.forEach(function (f) {
        var item = md.fav.pending.files && md.fav.pending.files.filter(function (x) { return x.path === f; })[0];
        entries.push(item ? { path: f, blob: item.blob } : { path: f, del: true });
      });
      if (md.og.pending) entries.push(md.og.pending.remove ? { path: OG_FILE, del: true } : { path: OG_FILE, blob: md.og.pending.blob });
      S.deletedWorks.forEach(function (dw) {
        var dir = 'assets/works/' + dw.slug;
        dw.images.concat((dw._deleted || []).map(function (f) { return { f: f }; })).forEach(function (im) { entries.push({ path: dir + '/' + im.f, del: true }); });
        entries.push({ path: dir + '/cover.jpg', del: true });
        (dw.videos || []).forEach(function (v) { entries.push({ path: dir + '/' + v + '.mp4', del: true }); });
      });
      // a path that is both removed and added is just an add
      var added = {}; entries.forEach(function (e) { if (!e.del) added[e.path] = 1; });
      entries = entries.filter(function (e) { return !(e.del && added[e.path]); });

      var message = '관리 페이지에서 수정: ' + summary().join(', ');
      var sha = await commitEntries(entries, message);

      // success: this is now the saved state
      KEYS.forEach(function (k) { S.origSer[k] = ser(S.content[k]); });
      ws.forEach(function (w) { delete w._new; w._deleted = []; w._coverFrom = w.images.length ? w.images[0].f : null; w.images.forEach(function (im) { if (im._blob) { im._cached = im._blob; delete im._blob; } }); });
      S.deletedWorks = [];
      pg.forEach(function (pp) {
        delete pp._new; pp._needsEnc = false;
        if (pp._newPw) { pp._pw = pp._newPw; }
        pp._newPw = ''; pp._newPw2 = '';
      });
      if (md.fav.pending) { md.fav.has = !md.fav.pending.remove; md.fav.pending = null; }
      if (md.og.pending) { md.og.has = !md.og.pending.remove; md.og.pending = null; md.og.src = null; }
      md.stamp = Date.now();
      S.busy = false; renderPanel(); refreshBar();
      watchBuild(sha);
    } catch (e) {
      S.busy = false; refreshBar();
      setBuild(explain(e), 'bad');
    }
  }

  async function commitEntries(entries, message) {
    var blobCache = {};
    for (var attempt = 0; attempt < 3; attempt++) {
      var head = await gh(repoPath() + '/git/ref/heads/' + ref());
      var commit = await gh(repoPath() + '/git/commits/' + head.object.sha);
      var baseTree = commit.tree.sha;
      var existing = {};
      var tr = await gh(repoPath() + '/git/trees/' + baseTree + '?recursive=1');
      (tr.tree || []).forEach(function (t) { existing[t.path] = 1; });
      var tree = [], total = entries.filter(function (e) { return e.blob; }).length, done = 0;
      for (var i = 0; i < entries.length; i++) {
        var e = entries[i];
        if (e.text != null) tree.push({ path: e.path, mode: '100644', type: 'blob', content: e.text });
        else if (e.blob) {
          if (!blobCache[e.path]) {
            setBuild('이미지를 올리는 중… (' + (++done) + '/' + total + ')');
            var r = await gh(repoPath() + '/git/blobs', { method: 'POST', body: JSON.stringify({ content: await blobToB64(e.blob), encoding: 'base64' }) });
            blobCache[e.path] = r.sha;
          }
          tree.push({ path: e.path, mode: '100644', type: 'blob', sha: blobCache[e.path] });
        } else if (e.del && existing[e.path]) tree.push({ path: e.path, mode: '100644', type: 'blob', sha: null });
      }
      setBuild('저장하는 중…');
      var nt = await gh(repoPath() + '/git/trees', { method: 'POST', body: JSON.stringify({ base_tree: baseTree, tree: tree }) });
      var nc = await gh(repoPath() + '/git/commits', { method: 'POST', body: JSON.stringify({ message: message, tree: nt.sha, parents: [head.object.sha] }) });
      try {
        await gh(repoPath() + '/git/refs/heads/' + ref(), { method: 'PATCH', body: JSON.stringify({ sha: nc.sha, force: false }) });
        return nc.sha;
      } catch (err) {
        if (err.status === 422 && attempt < 2) { await sleep(1200); continue; }   // branch moved (e.g. the site rebuilt): retry on top of it
        throw err;
      }
    }
  }

  async function watchBuild(sha) {
    var actions = 'https://github.com/' + cfg.owner + '/' + cfg.repo + '/actions';
    setBuild('저장했어요. 사이트를 다시 만들고 있어요… (보통 1~2분)');
    var t0 = Date.now();
    while (Date.now() - t0 < 240000) {
      await sleep(5000);
      if (S.phase !== 'main' || !token) return;
      try {
        var list = await gh(repoPath() + '/commits?sha=' + encodeURIComponent(cfg.branch) + '&per_page=8');
        var idx = list.findIndex(function (c) { return c.sha === sha; });
        var built = list.slice(0, idx < 0 ? list.length : idx).some(function (c) { return /^Rebuild site/.test(c.commit.message); });
        if (built) { setBuild('완성됐어요! 사이트에는 1~2분 안에 반영돼요. 안 바뀌어 보이면 새로고침(또는 시크릿 창)으로 확인해보세요.', 'ok'); return; }
      } catch (e) { /* keep waiting */ }
    }
    setBuild('아직 완성 소식을 확인하지 못했어요. 조금 더 기다려보시고, 계속 안 바뀌면 GitHub의 Actions 탭에서 상태를 확인해주세요.', 'bad', actions, 'Actions 열기');
  }

  // ---------------------------------------------------------------- lock / setup screens
  // The gate shows nothing but a warning and one field. On a device that already holds a (sealed) token the field takes
  // the admin password; on a new device it takes the GitHub token itself, then asks for a password to protect it here.
  function gateBox(lines) {
    var app = $('#app'); app.replaceChildren();
    var box = h('div', { class: 'lock gate' }, lines); app.append(box); return box;
  }
  // an input with a button next to it that does the same as pressing Enter
  function gateRow(input, onGo, label) {
    var btn = h('button', { type: 'button', class: 'btn primary gobtn', onclick: onGo }, label || 'Enter');
    return { row: h('div', { class: 'gaterow' }, input, btn), btn: btn };
  }
  function explainEn(e) {
    if (e && e.status === 401) return 'Invalid or expired token.';
    if (e && e.status === 403) return 'This token has no permission (needs Contents: Read and write).';
    if (e && e.status === 404) return 'Repository or branch not found.';
    return 'Something went wrong: ' + (e && e.message ? e.message : e);
  }
  function renderLock() {
    var vault = getVault();
    var err = h('p', { class: 'err', role: 'alert' });
    // a device that already holds a sealed token asks for the password; a new device asks for the token itself
    var pw = h('input', vault
      ? { type: 'password', autocomplete: 'current-password', autofocus: true, 'aria-label': 'Password', enterkeyhint: 'go' }
      : { type: 'password', autocomplete: 'off', autofocus: true, placeholder: 'github_pat_…', 'aria-label': 'GitHub token', enterkeyhint: 'go' });
    var busy = false, g = gateRow(pw, function () { go(); });
    gateBox([h('p', { class: 'warn m' }, 'Restricted area'), h('p', { class: 'warn2' }, vault ? 'Password required.' : 'Token required.'), g.row, err]);
    var wrong = vault ? 'Incorrect password.' : 'Invalid token.';
    var go = async function () {
      if (busy) return;
      var v = vault ? pw.value : pw.value.trim();
      if (!v) return;
      busy = true; g.btn.disabled = true; err.textContent = 'Checking…';
      try {
        if (vault) {
          var t = await unseal(vault, v);
          if (!t) { err.textContent = wrong; return; }
          sessionPw = v;
          err.textContent = 'Checking…';
          await enter(t, err);
          return;
        }
        if (!/^(github_pat_|ghp_)[A-Za-z0-9_]{20,}$/.test(v)) { err.textContent = wrong; return; }
        token = v;
        try {
          var repo = await gh(repoPath());
          if (repo.permissions && repo.permissions.push === false) throw Object.assign(new Error('no push permission'), { status: 403 });
          token = null; renderSetPassword(v);
        } catch (e) { token = null; err.textContent = explainEn(e); }
      } finally { busy = false; g.btn.disabled = false; }
    };
    pw.addEventListener('keydown', function (e) { if (e.key === 'Enter') go(); });
  }
  function renderSetPassword(t) {
    var err = h('p', { class: 'err', role: 'alert' });
    var p1 = h('input', { type: 'password', autocomplete: 'new-password', autofocus: true, placeholder: 'New password (8+ characters)', 'aria-label': 'New password', enterkeyhint: 'next' });
    var p2 = h('input', { type: 'password', autocomplete: 'new-password', placeholder: 'Repeat password', 'aria-label': 'Repeat password', enterkeyhint: 'go' });
    var busy = false, g = gateRow(p2, function () { setup(); });
    g.row.style.marginTop = '8px';
    gateBox([h('p', { class: 'warn m' }, 'New device'), h('p', { class: 'warn2' }, 'Choose a password for this device.'), p1, g.row, err]);
    var setup = async function () {
      if (busy) return;
      err.textContent = '';
      if (p1.value.length < 8) { err.textContent = 'At least 8 characters.'; return; }
      if (p1.value !== p2.value) { err.textContent = 'Passwords do not match.'; return; }
      busy = true; g.btn.disabled = true;
      sessionPw = p1.value;
      var ok = await enter(t, err, true);
      if (ok) { try { localStorage.setItem(VAULT, JSON.stringify(await seal(t, p1.value))); } catch (e) { toast('이 브라우저에는 저장할 수 없어요. 이번에만 사용해요.'); } }
      else { busy = false; g.btn.disabled = false; }
    };
    p1.addEventListener('keydown', function (e) { if (e.key === 'Enter') p2.focus(); });
    p2.addEventListener('keydown', function (e) { if (e.key === 'Enter') setup(); });
  }

  async function enter(t, errEl, quiet) {
    token = t;
    errEl.textContent = 'Checking…';
    try {
      var repo = await gh(repoPath());
      if (repo.permissions && repo.permissions.push === false) throw Object.assign(new Error('no push permission'), { status: 403 });
      S.phase = 'loading';
      await loadContent();
      S.phase = 'main'; S.view = 'works';
      renderMain();
      return true;
    } catch (e) {
      token = null; S.phase = 'lock';
      errEl.textContent = explainEn(e);
      return false;
    }
  }

  // ---------------------------------------------------------------- start
  (async function init() {
    if (!window.crypto || !crypto.subtle) {
      $('#app').replaceChildren(h('p', { class: 'boot' }, '보안 연결(https)에서만 열 수 있어요. 사이트 주소의 /admin/ 으로 들어와주세요.'));
      return;
    }
    var base = {}, local = {};
    try { base = await (await fetch('../assets/admin/config.json', { cache: 'no-store' })).json(); } catch (e) {}
    try { local = JSON.parse(localStorage.getItem(CFGKEY) || '{}'); } catch (e) {}
    cfg = Object.assign({ api: 'https://api.github.com', owner: '', repo: '', branch: 'main' }, base, local);
    S.phase = 'lock';
    renderLock();
  })();
})();
