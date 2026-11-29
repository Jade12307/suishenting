/* 随身听 — 本地音频播放器（网页应用） */
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const attrOf = (el, sel, key) => { const n = el && el.closest ? el.closest(sel) : null; return n ? n.dataset[key] : undefined; };
  // 旧系统（iOS 12 等）不支持 flex 布局的 gap，检测后给页面加标记，用外边距代替
  (function () {
    const d = document.createElement('div');
    d.style.cssText = 'display:flex;flex-direction:column;row-gap:1px;position:absolute;visibility:hidden';
    d.appendChild(document.createElement('div')); d.appendChild(document.createElement('div'));
    document.documentElement.appendChild(d);
    const ok = d.scrollHeight === 1; d.remove();
    if (!ok) document.documentElement.classList.add('no-flexgap');
  })();
  const audio = $('audio');

  const ICON = {
    play: '<svg viewBox="0 0 24 24" class="fill"><path d="M8 5.5v13l11-6.5z"/></svg>',
    pause: '<svg viewBox="0 0 24 24" class="fill"><path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z"/></svg>',
    more: '<svg viewBox="0 0 24 24" class="fill"><circle cx="5" cy="12" r="1.7"/><circle cx="12" cy="12" r="1.7"/><circle cx="19" cy="12" r="1.7"/></svg>',
    up: '<svg viewBox="0 0 24 24"><path d="M6 15l6-6 6 6"/></svg>',
    down: '<svg viewBox="0 0 24 24"><path d="M6 9l6 6 6-6"/></svg>',
    check: '<svg viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>',
    list: '<svg viewBox="0 0 24 24"><path d="M4 6h11M4 11h11M4 16h7"/><circle cx="17.5" cy="16.5" r="2.5"/><path d="M20 16.5V7l-2.5 1"/></svg>',
    order: '<svg viewBox="0 0 24 24"><path d="M4 7h12M4 12h12M4 17h8"/><path d="M18 14v6M15.5 17.5L18 20l2.5-2.5"/></svg>',
    loopAll: '<svg viewBox="0 0 24 24"><path d="M17 3l3 3-3 3"/><path d="M4 11V9a3 3 0 0 1 3-3h13"/><path d="M7 21l-3-3 3-3"/><path d="M20 13v2a3 3 0 0 1-3 3H4"/></svg>',
    loopOne: '<svg viewBox="0 0 24 24"><path d="M17 3l3 3-3 3"/><path d="M4 11V9a3 3 0 0 1 3-3h13"/><path d="M7 21l-3-3 3-3"/><path d="M20 13v2a3 3 0 0 1-3 3H4"/><path d="M11 10.5l1.5-1V15"/></svg>',
  };
  const MODES = {
    order: { label: '顺序播放', icon: ICON.order },
    loopAll: { label: '列表循环', icon: ICON.loopAll },
    loopOne: { label: '单曲循环', icon: ICON.loopOne },
  };
  const MODE_ORDER = ['order', 'loopAll', 'loopOne'];
  const RATES = [0.75, 1, 1.25, 1.5, 1.75, 2];

  /* ---------------- 存储层：IndexedDB，失败时退回内存 ---------------- */
  const DB_NAME = 'suishenting';
  const APP_VERSION = 'v5 · 2026-11-28';
  let db = null;
  let memory = null; // 预览环境下的内存存储

  function openDB() {
    return new Promise((resolve) => {
      let req;
      try { req = indexedDB.open(DB_NAME, 2); } catch (e) { resolve(null); return; }
      req.onupgradeneeded = () => {
        const d = req.result;
        if (!d.objectStoreNames.contains('tracks')) d.createObjectStore('tracks', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('blobs')) d.createObjectStore('blobs');
        if (!d.objectStoreNames.contains('playlists')) d.createObjectStore('playlists', { keyPath: 'id' });
        // v2：唱片中心贴纸照片，键为 't:曲目id' 或 'p:歌单id'
        if (!d.objectStoreNames.contains('photos')) d.createObjectStore('photos');
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    });
  }
  function tx(store, mode, fn) {
    return new Promise((resolve, reject) => {
      const t = db.transaction(store, mode);
      const s = t.objectStore(store);
      let result;
      const r = fn(s);
      if (r) r.onsuccess = () => { result = r.result; };
      t.oncomplete = () => resolve(result);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error || new Error('abort'));
    });
  }
  const store = {
    async all(name) {
      if (memory) return Array.from(memory[name].values());
      return tx(name, 'readonly', (s) => s.getAll());
    },
    async put(name, value, key) {
      if (memory) { memory[name].set(key !== undefined ? key : value.id, value); return; }
      return tx(name, 'readwrite', (s) => (key !== undefined ? s.put(value, key) : s.put(value)));
    },
    async get(name, key) {
      if (memory) return memory[name].get(key);
      return tx(name, 'readonly', (s) => s.get(key));
    },
    async keys(name) {
      if (memory) return Array.from(memory[name].keys());
      return tx(name, 'readonly', (s) => (s.getAllKeys ? s.getAllKeys() : null));
    },
    async del(name, key) {
      if (memory) { memory[name].delete(key); return; }
      return tx(name, 'readwrite', (s) => s.delete(key));
    },
  };

  /* ---------------- 状态 ---------------- */
  const state = {
    tracks: new Map(),
    playlists: new Map(),
    view: 'library', // library | playlists | playlist
    openPlaylistId: null,
    sortMode: false,
    search: '',
    queue: [],
    queueIndex: -1,
    contextId: 'all',
    currentId: null,
    sleep: null, // {type:'time', end} | {type:'track'}
  };
  const settings = loadSettings();

  function loadSettings() {
    const def = { rate: 1, mode: 'order', lastId: null, lastContext: 'all', autoOpen: true };
    try { return Object.assign(def, JSON.parse(localStorage.getItem('sst-settings') || '{}')); }
    catch (e) { return def; }
  }
  function saveSettings() {
    try { localStorage.setItem('sst-settings', JSON.stringify(settings)); } catch (e) { /* 忽略 */ }
  }

  /* ---------------- 工具 ---------------- */
  const collator = new Intl.Collator('zh-Hans-CN', { numeric: true, sensitivity: 'base' });
  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  function fmt(sec) {
    if (!isFinite(sec) || sec < 0) sec = 0;
    sec = Math.floor(sec);
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
  }
  function fmtSize(b) {
    if (b > 1e9) return (b / 1e9).toFixed(1) + ' GB';
    if (b > 1e6) return (b / 1e6).toFixed(0) + ' MB';
    return Math.max(1, Math.round(b / 1e3)) + ' KB';
  }
  const titleOf = (name) => name.replace(/\.[a-z0-9]{1,5}$/i, '');
  const sortedTracks = () => Array.from(state.tracks.values()).sort((a, b) => collator.compare(a.name, b.name));
  let toastTimer;
  function toast(msg) {
    const t = $('toast');
    t.textContent = msg; t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.hidden = true; }, 2200);
  }

  /* ---------------- 导入 ---------------- */
  function readAsBuffer(file) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result);
      r.onerror = () => reject(r.error);
      r.readAsArrayBuffer(file);
    });
  }

  function probeDuration(blob) {
    return new Promise((resolve) => {
      const a = new Audio();
      const url = URL.createObjectURL(blob);
      let done = false;
      const finish = (d) => { if (done) return; done = true; URL.revokeObjectURL(url); resolve(isFinite(d) ? d : 0); };
      a.preload = 'metadata';
      a.onloadedmetadata = () => finish(a.duration);
      a.onerror = () => finish(0);
      setTimeout(() => finish(a.duration), 8000);
      a.src = url;
    });
  }

  async function importFiles(files) {
    // 不限制选择器的文件类型（旧版 iOS 会把能播的文件变灰），在这里再筛选
    const AUDIO_EXT = /\.(mp3|m4a|m4b|aac|wav|aif|aiff|caf|flac|ogg|oga|opus|mp4|amr|3gp)$/i;
    const all = Array.from(files);
    files = all.filter((f) => f.size > 0 && ((f.type || '').indexOf('audio/') === 0 || AUDIO_EXT.test(f.name)));
    const rejected = all.length - files.length;
    if (rejected) {
      const band = all.some((f) => /\.band$/i.test(f.name) || f.size === 0);
      toast(band ? '库乐队的工程文件不能直接播放，请先在库乐队里导出成歌曲' : `有 ${rejected} 个不是音频文件，已跳过`);
    }
    if (!files.length) return;
    const box = $('importProgress');
    box.hidden = false;
    let ok = 0, skipped = 0;
    const existing = new Set(Array.from(state.tracks.values()).map((t) => t.name + '|' + t.size));
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      $('ipText').textContent = `正在导入 ${i + 1} / ${files.length}：${f.name}`;
      $('ipFill').style.width = `${(i / files.length) * 100}%`;
      if (existing.has(f.name + '|' + f.size)) { skipped++; continue; }
      try {
        const id = uid();
        const duration = await probeDuration(f);
        const track = { id, name: f.name, size: f.size, type: f.type || '', duration, pos: 0, addedAt: Date.now(), lastPlayedAt: 0 };
        try {
          await store.put('blobs', f, id);
        } catch (blobErr) {
          // 部分旧版 Safari 不能直接存文件对象，改存二进制数据
          const buf = await readAsBuffer(f);
          await store.put('blobs', { buf, type: f.type || '' }, id);
        }
        await store.put('tracks', track);
        state.tracks.set(id, track);
        ok++;
      } catch (e) {
        console.error(e);
        toast('有文件导入失败，可能是手机空间不足');
      }
    }
    $('ipFill').style.width = '100%';
    setTimeout(() => { box.hidden = true; }, 400);
    render();
    toast(skipped ? `已导入 ${ok} 个，${skipped} 个已存在被跳过` : `已导入 ${ok} 个音频`);
    showStorage();
  }

  /* ---------------- 渲染 ---------------- */
  function setView(view) {
    state.view = view;
    if (view !== 'playlist') state.sortMode = false;
    document.querySelectorAll('.tab').forEach((b) => {
      const tab = b.dataset.tab;
      b.classList.toggle('active', tab === view || (tab === 'playlists' && view === 'playlist'));
    });
    render();
    window.scrollTo(0, 0);
  }

  function render() {
    $('viewLibrary').hidden = state.view !== 'library';
    $('viewPlaylists').hidden = state.view !== 'playlists';
    $('viewPlaylist').hidden = state.view !== 'playlist';
    $('backBtn').hidden = state.view !== 'playlist';
    $('importBtn').hidden = state.view === 'playlist';
    if (state.view === 'library') { $('viewTitle').textContent = '全部音频'; renderLibrary(); }
    if (state.view === 'playlists') { $('viewTitle').textContent = '歌单'; renderPlaylists(); }
    if (state.view === 'playlist') renderPlaylist();
  }

  function trackRow(t, opts = {}) {
    const isCur = t.id === state.currentId;
    const pct = t.duration ? Math.min(100, (t.pos / t.duration) * 100) : 0;
    const finished = t.duration && t.pos >= t.duration - 5;
    let status = '';
    if (isCur) status = `<span class="eq"><i></i><i></i><i></i></span>`;
    else if (finished) status = '<span class="row-badge">已听完</span>';
    else if (t.pos > 5) status = `<span class="row-progress"><div style="width:${pct}%"></div></span><span>剩 ${fmt(t.duration - t.pos)}</span>`;
    const sub = `${status}<span>${fmt(t.duration)}</span>`;
    const right = opts.sort
      ? `<div class="sort-btns">
           <button class="icon-btn" data-act="up" data-idx="${opts.idx}" ${opts.idx === 0 ? 'disabled' : ''} aria-label="上移">${ICON.up}</button>
           <button class="icon-btn" data-act="down" data-idx="${opts.idx}" ${opts.last ? 'disabled' : ''} aria-label="下移">${ICON.down}</button>
         </div>`
      : `<button class="row-more" data-act="more" data-id="${t.id}" aria-label="更多">${ICON.more}</button>`;
    return `<li class="row ${isCur ? 'playing' : ''} ${isCur && audio.paused ? 'paused' : ''}">
      <button class="row-main" data-act="play" data-id="${t.id}" data-idx="${opts.idx != null ? opts.idx : ''}">
        <div class="row-title">${esc(titleOf(t.name))}</div>
        <div class="row-sub">${sub}</div>
      </button>${right}</li>`;
  }

  function renderLibrary() {
    const q = state.search.trim().toLowerCase();
    const list = sortedTracks().filter((t) => !q || t.name.toLowerCase().includes(q));
    $('libraryList').innerHTML = list.map((t) => trackRow(t)).join('');
    $('libraryEmpty').hidden = state.tracks.size > 0;
    $('libraryList').parentElement.querySelector('.search').hidden = state.tracks.size === 0;
    // 继续播放卡片
    const last = settings.lastId && state.tracks.get(settings.lastId);
    const card = $('resumeCard');
    if (last && !state.currentId && last.pos > 5 && !q) {
      const ctx = settings.lastContext !== 'all' && state.playlists.get(settings.lastContext);
      card.innerHTML = `<button class="resume" id="resumeBtn">
        <span class="resume-play">${ICON.play}</span>
        <span class="resume-text">
          <span class="resume-label">继续播放${ctx ? ' · ' + esc(ctx.name) : ''}</span>
          <div class="resume-title">${esc(titleOf(last.name))}</div>
          <span class="resume-sub">听到 ${fmt(last.pos)} / ${fmt(last.duration)}</span>
        </span></button>`;
      $('resumeBtn').onclick = () => {
        const ids = ctx ? ctx.trackIds.filter((id) => state.tracks.has(id)) : sortedTracks().map((t) => t.id);
        playQueue(ids, Math.max(0, ids.indexOf(last.id)), ctx ? ctx.id : 'all', true);
      };
    } else card.innerHTML = '';
  }

  function renderPlaylists() {
    const pls = Array.from(state.playlists.values()).sort((a, b) => a.createdAt - b.createdAt);
    $('playlistList').innerHTML = pls.map((p) => {
      const ids = p.trackIds.filter((id) => state.tracks.has(id));
      const total = ids.reduce((s, id) => s + (state.tracks.get(id).duration || 0), 0);
      const playing = state.contextId === p.id && state.currentId;
      return `<li class="row ${playing ? 'playing' : ''}">
        <span class="row-icon">${ICON.list}</span>
        <button class="row-main" data-act="openpl" data-id="${p.id}">
          <div class="row-title">${esc(p.name)}</div>
          <div class="row-sub"><span>${ids.length} 首</span><span>${fmt(total)}</span>${playing ? '<span class="row-badge">正在播放</span>' : ''}</div>
        </button>
        <button class="row-more" data-act="plmore" data-id="${p.id}" aria-label="更多">${ICON.more}</button>
      </li>`;
    }).join('');
    $('playlistsEmpty').hidden = pls.length > 0;
  }

  function renderPlaylist() {
    const p = state.playlists.get(state.openPlaylistId);
    if (!p) { setView('playlists'); return; }
    p.trackIds = p.trackIds.filter((id) => state.tracks.has(id));
    $('viewTitle').textContent = p.name;
    const total = p.trackIds.reduce((s, id) => s + (state.tracks.get(id).duration || 0), 0);
    $('plMeta').textContent = `${p.trackIds.length} 首 · 共 ${fmt(total)}`;
    $('plSortBtn').textContent = state.sortMode ? '完成' : '排序';
    $('plSortBtn').classList.toggle('primary', state.sortMode);
    $('plSortBtn').hidden = p.trackIds.length < 2;
    $('plPlayBtn').hidden = p.trackIds.length === 0;
    $('plTrackList').innerHTML = p.trackIds.map((id, i) =>
      trackRow(state.tracks.get(id), { idx: i, sort: state.sortMode, last: i === p.trackIds.length - 1 })
    ).join('');
    $('plEmpty').hidden = p.trackIds.length > 0;
  }

  /* ---------------- 底部面板 ---------------- */
  function openSheet(title, html, bind) {
    $('sheetTitle').textContent = title;
    $('sheetBody').innerHTML = html;
    $('sheet').hidden = false; document.body.classList.add('sheet-open');
    if (bind) bind($('sheetBody'));
  }
  function closeSheet() { $('sheet').hidden = true; document.body.classList.remove('sheet-open'); $('sheetBody').innerHTML = ''; }
  $('sheetBackdrop').onclick = closeSheet;

  function askText(title, value, onOk, placeholder = '') {
    openSheet(title, `
      <input class="sheet-input" id="askInput" maxlength="40" placeholder="${esc(placeholder)}" value="${esc(value)}">
      <div class="sheet-buttons"><button class="btn" id="askCancel">取消</button><button class="btn primary" id="askOk">确定</button></div>`,
    (body) => {
      const input = body.querySelector('#askInput');
      setTimeout(() => input.focus(), 50);
      const ok = () => { const v = input.value.trim(); if (!v) { input.focus(); return; } closeSheet(); onOk(v); };
      body.querySelector('#askOk').onclick = ok;
      body.querySelector('#askCancel').onclick = closeSheet;
      input.onkeydown = (e) => { if (e.key === 'Enter') ok(); };
    });
  }
  function confirmSheet(title, note, okText, onOk) {
    openSheet(title, `<p class="sheet-note">${note}</p>
      <div class="sheet-buttons"><button class="btn" id="cCancel">取消</button><button class="btn primary" id="cOk">${okText}</button></div>`,
    (body) => {
      body.querySelector('#cCancel').onclick = closeSheet;
      body.querySelector('#cOk').onclick = () => { closeSheet(); onOk(); };
    });
  }

  function trackMenu(id) {
    const t = state.tracks.get(id);
    if (!t) return;
    const inPl = state.view === 'playlist';
    openSheet(titleOf(t.name), `
      <button class="sheet-item" data-a="addto">${ICON.list}<span>添加到歌单</span></button>
      ${t.pos > 5 ? `<button class="sheet-item" data-a="restart">从头播放</button>` : ''}
      ${inPl ? `<button class="sheet-item" data-a="remove">从这个歌单移除</button>` : ''}
      <button class="sheet-item danger" data-a="delete">从手机删除</button>
      <p class="sheet-note" style="margin-top:10px">${fmtSize(t.size)} · ${fmt(t.duration)}</p>`,
    (body) => {
      body.onclick = (e) => {
        const a = attrOf(e.target, '[data-a]', 'a');
        if (!a) return;
        if (a === 'addto') addToPlaylistSheet([id]);
        if (a === 'restart') { closeSheet(); t.pos = 0; store.put('tracks', t); playFromView(id); }
        if (a === 'remove') {
          closeSheet();
          const p = state.playlists.get(state.openPlaylistId);
          p.trackIds = p.trackIds.filter((x) => x !== id);
          store.put('playlists', p); render(); toast('已从歌单移除');
        }
        if (a === 'delete') confirmSheet('删除这个音频？', `“${esc(titleOf(t.name))}”会从手机上删除，所有歌单里也会一起移除。“文件”App 里的原文件不受影响。`, '删除', () => deleteTrack(id));
      };
    });
  }

  function addToPlaylistSheet(ids) {
    const pls = Array.from(state.playlists.values()).sort((a, b) => a.createdAt - b.createdAt);
    openSheet('添加到歌单', `
      <button class="sheet-item" data-new="1" style="color:var(--accent)"><svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg><span>新建歌单</span></button>
      ${pls.map((p) => {
        const has = ids.every((id) => p.trackIds.includes(id));
        return `<button class="sheet-item ${has ? 'on' : ''}" data-pl="${p.id}"><span class="grow">${esc(p.name)}</span>${has ? `<span class="check">${ICON.check}</span>` : ''}</button>`;
      }).join('')}`,
    (body) => {
      body.onclick = (e) => {
        if (e.target.closest('[data-new]')) {
          askText('新建歌单', '', (name) => { const p = createPlaylist(name); addIds(p, ids); }, '比如：背景音乐');
          return;
        }
        const plId = attrOf(e.target, '[data-pl]', 'pl');
        if (plId) { closeSheet(); addIds(state.playlists.get(plId), ids); }
      };
    });
  }
  function addIds(p, ids) {
    let n = 0;
    ids.forEach((id) => { if (!p.trackIds.includes(id)) { p.trackIds.push(id); n++; } });
    store.put('playlists', p);
    render();
    toast(n ? `已加入“${p.name}”` : `已在“${p.name}”里`);
  }
  function createPlaylist(name) {
    const p = { id: uid(), name, trackIds: [], createdAt: Date.now() };
    state.playlists.set(p.id, p);
    store.put('playlists', p);
    return p;
  }

  function pickTracksSheet(p) {
    const all = sortedTracks();
    if (!all.length) { toast('请先在“全部”里导入音频'); return; }
    const chosen = new Set();
    const draw = () => all.map((t) => {
      const has = p.trackIds.includes(t.id);
      const on = chosen.has(t.id);
      return `<button class="sheet-item ${on ? 'on' : ''}" data-id="${t.id}" ${has ? 'disabled style="opacity:.4"' : ''}>
        <span class="cbox">${on ? ICON.check : ''}</span><span class="grow">${esc(titleOf(t.name))}</span>${has ? '<span class="row-badge" style="font-size:12px">已在歌单</span>' : ''}</button>`;
    }).join('');
    openSheet(`添加到“${p.name}”`, `<div id="pickList">${draw()}</div>
      <div class="sheet-sticky sheet-buttons"><button class="btn" id="pickCancel">取消</button><button class="btn primary" id="pickOk">添加</button></div>`,
    (body) => {
      const listEl = body.querySelector('#pickList');
      listEl.onclick = (e) => {
        const b = e.target.closest('[data-id]');
        if (!b || b.disabled) return;
        const id = b.dataset.id;
        chosen.has(id) ? chosen.delete(id) : chosen.add(id);
        const top = body.scrollTop;
        listEl.innerHTML = draw();
        body.scrollTop = top;
        body.querySelector('#pickOk').textContent = chosen.size ? `添加 ${chosen.size} 首` : '添加';
      };
      body.querySelector('#pickCancel').onclick = closeSheet;
      body.querySelector('#pickOk').onclick = () => {
        closeSheet();
        if (chosen.size) addIds(p, all.filter((t) => chosen.has(t.id)).map((t) => t.id));
      };
    });
  }

  function playlistMenu(id) {
    const p = state.playlists.get(id);
    openSheet(p.name, `
      <button class="sheet-item" data-a="rename">重命名</button>
      <button class="sheet-item" data-a="photo">设置唱片照片</button>
      ${photoKeys.has('p:' + id) ? '<button class="sheet-item" data-a="unphoto">移除唱片照片</button>' : ''}
      <button class="sheet-item danger" data-a="delete">删除歌单</button>
      <p class="sheet-note" style="margin-top:10px">删除歌单不会删除里面的音频。</p>`,
    (body) => {
      body.onclick = (e) => {
        const a = attrOf(e.target, '[data-a]', 'a');
        if (a === 'photo') { closeSheet(); pickPhoto('p:' + id); }
        if (a === 'unphoto') { closeSheet(); removePhoto('p:' + id); }
        if (a === 'rename') askText('重命名歌单', p.name, (name) => { p.name = name; store.put('playlists', p); render(); updateNowPlaying(); });
        if (a === 'delete') confirmSheet('删除这个歌单？', `“${esc(p.name)}”会被删除，里面的音频仍保留在“全部”里。`, '删除', async () => {
          state.playlists.delete(id); await store.del('playlists', id);
          try { await store.del('photos', 'p:' + id); } catch (e) { /* 忽略 */ }
          photoKeys.delete('p:' + id);
          if (state.contextId === id) state.contextId = 'all';
          if (state.view === 'playlist') setView('playlists'); else render();
          refreshLabel(); toast('歌单已删除');
        });
      };
    });
  }

  async function deleteTrack(id) {
    if (state.currentId === id) {
      audio.pause(); audio.removeAttribute('src'); audio.load();
      state.currentId = null; state.queue = []; state.queueIndex = -1;
      $('mini').hidden = true; $('player').hidden = true;
      currentBlob = null;
    }
    state.queue = state.queue.filter((x) => x !== id);
    state.tracks.delete(id);
    await store.del('tracks', id);
    await store.del('blobs', id);
    try { await store.del('photos', 't:' + id); await store.del('photos', 'e:' + id); } catch (e) { /* 忽略 */ }
    photoKeys.delete('t:' + id);
    for (const p of state.playlists.values()) {
      if (p.trackIds.includes(id)) { p.trackIds = p.trackIds.filter((x) => x !== id); store.put('playlists', p); }
    }
    if (settings.lastId === id) { settings.lastId = null; saveSettings(); }
    refreshLabel(); render(); showStorage(); toast('已删除');
  }

  /* ---------------- 唱片中心照片 ---------------- */
  // 键：'t:曲目id'（这首歌）、'p:歌单id'（歌单）、'e:曲目id'（音频文件内嵌封面，或 {none:true} 表示没有）
  const photoKeys = new Set();
  let labelUrl = null, labelKey = null, labelSeq = 0;
  let currentBlob = null; // 当前播放的音频文件，提取内嵌封面时复用

  function photoBlob(v) {
    if (!v || v.none) return null;
    if (v instanceof Blob) return v;
    if (v.buf) return new Blob([v.buf], { type: v.type || 'image/jpeg' });
    return null;
  }
  async function putPhoto(key, blob) {
    try { await store.put('photos', blob, key); }
    catch (e) {
      // 旧版 Safari 存不了 Blob 时改存二进制
      const buf = await readAsBuffer(blob);
      await store.put('photos', { buf, type: blob.type || 'image/jpeg' }, key);
    }
    photoKeys.add(key);
  }
  async function removePhoto(key) {
    try { await store.del('photos', key); } catch (e) { /* 忽略 */ }
    photoKeys.delete(key);
    refreshLabel(true);
  }

  // 图片 → 居中裁成正方形 → 512×512 JPEG
  function loadImage(blob) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => resolve({ img, url });
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('图片无法解码')); };
      img.src = url;
    });
  }
  function canvasToJpeg(c, q) {
    return new Promise((resolve, reject) => {
      if (c.toBlob) { c.toBlob((b) => (b ? resolve(b) : reject(new Error('toBlob'))), 'image/jpeg', q); return; }
      const bin = atob(c.toDataURL('image/jpeg', q).split(',')[1]);
      const u8 = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
      resolve(new Blob([u8], { type: 'image/jpeg' }));
    });
  }
  async function squareJpeg(blob, size) {
    const loaded = await loadImage(blob);
    try {
      const img = loaded.img;
      const w = img.naturalWidth || img.width, h = img.naturalHeight || img.height;
      if (!w || !h) throw new Error('图片尺寸为 0');
      const side = Math.min(w, h);
      const c = document.createElement('canvas');
      c.width = size; c.height = size;
      const g = c.getContext('2d');
      g.fillStyle = '#1b140c'; g.fillRect(0, 0, size, size);
      g.imageSmoothingEnabled = true;
      g.drawImage(img, (w - side) / 2, (h - side) / 2, side, side, 0, 0, size, size);
      return await canvasToJpeg(c, 0.82);
    } finally { URL.revokeObjectURL(loaded.url); }
  }

  /* 内嵌封面：mp3 的 ID3v2 APIC，m4a/mp4 的 covr */
  const readU8 = (blob, start, end) => readAsBuffer(blob.slice(start, end)).then((b) => new Uint8Array(b));
  const u32 = (b, i) => ((b[i] << 24) >>> 0) + (b[i + 1] << 16) + (b[i + 2] << 8) + b[i + 3];
  const syncsafe = (b, i) => ((b[i] & 0x7f) << 21) | ((b[i + 1] & 0x7f) << 14) | ((b[i + 2] & 0x7f) << 7) | (b[i + 3] & 0x7f);
  const fourcc = (b, i) => String.fromCharCode(b[i], b[i + 1], b[i + 2], b[i + 3]);
  function imageType(b, i) {
    if (b[i] === 0xff && b[i + 1] === 0xd8) return 'image/jpeg';
    if (b[i] === 0x89 && b[i + 1] === 0x50 && b[i + 2] === 0x4e && b[i + 3] === 0x47) return 'image/png';
    if (b[i] === 0x47 && b[i + 1] === 0x49 && b[i + 2] === 0x46) return 'image/gif';
    if (b[i] === 0x42 && b[i + 1] === 0x4d) return 'image/bmp';
    return '';
  }
  function imgFrom(b, start, end) {
    if (end - start < 64) return null;
    const type = imageType(b, start);
    if (!type) return null;
    return new Blob([b.subarray(start, end)], { type });
  }

  function parseID3(b) {
    const major = b[3], flags = b[5];
    const tagEnd = Math.min(b.length, 10 + syncsafe(b, 6));
    let p = 10;
    if (flags & 0x40) p += major === 4 ? syncsafe(b, 10) : 4 + u32(b, 10);
    let found = null;
    const hdLen = major === 2 ? 6 : 10;
    while (p + hdLen <= tagEnd) {
      if (b[p] === 0) break; // 填充区
      const id = major === 2 ? String.fromCharCode(b[p], b[p + 1], b[p + 2]) : fourcc(b, p);
      let size;
      if (major === 2) size = (b[p + 3] << 16) + (b[p + 4] << 8) + b[p + 5];
      else if (major === 4 && !(b[p + 4] & 0x80 || b[p + 5] & 0x80 || b[p + 6] & 0x80 || b[p + 7] & 0x80)) size = syncsafe(b, p + 4);
      else size = u32(b, p + 4); // v2.3，或写错成普通整数的 v2.4
      if (!/^[A-Z0-9]+$/.test(id) || size <= 0 || p + hdLen + size > tagEnd) break;
      const ds = p + hdLen, de = ds + size;
      if (id === 'APIC' || id === 'PIC') {
        let q = ds;
        if (major === 4 && (b[p + 9] & 0x01)) q += 4; // 数据长度指示
        const enc = b[q++];
        if (major === 2) q += 3; // 图片格式 3 个字符
        else { while (q < de && b[q] !== 0) q++; q++; } // MIME
        const picType = b[q++];
        if (enc === 1 || enc === 2) { while (q + 1 < de && !(b[q] === 0 && b[q + 1] === 0)) q += 2; q += 2; }
        else { while (q < de && b[q] !== 0) q++; q++; }
        const img = imgFrom(b, q, de);
        if (img && (picType === 3 || !found)) { found = img; if (picType === 3) break; }
      }
      p = de;
    }
    return found;
  }

  // 在 [start,end) 里找某个盒子，返回内容区间
  function findBox(b, start, end, type) {
    let p = start;
    while (p + 8 <= end) {
      let size = u32(b, p), hd = 8;
      const t = fourcc(b, p + 4);
      if (size === 1) { size = u32(b, p + 8) * 4294967296 + u32(b, p + 12); hd = 16; }
      else if (size === 0) size = end - p;
      if (size < hd || p + size > end) return null;
      if (t === type) return { s: p + hd, e: p + size };
      p += size;
    }
    return null;
  }
  function coverFromMoov(b) {
    const moov = { s: 0, e: b.length };
    const paths = [['udta', 'meta'], ['meta']];
    for (let k = 0; k < paths.length; k++) {
      let box = moov;
      for (let j = 0; box && j < paths[k].length; j++) box = findBox(b, box.s, box.e, paths[k][j]);
      if (!box) continue;
      // meta 一般带 4 字节版本号；QuickTime 风格的没有
      const ms = fourcc(b, box.s + 4) === 'hdlr' ? box.s : box.s + 4;
      const ilst = findBox(b, ms, box.e, 'ilst');
      const covr = ilst && findBox(b, ilst.s, ilst.e, 'covr');
      const data = covr && findBox(b, covr.s, covr.e, 'data');
      if (data) { const img = imgFrom(b, data.s + 8, data.e); if (img) return img; }
    }
    return null;
  }
  async function findCover(blob) {
    const size = blob.size;
    const head = await readU8(blob, 0, Math.min(size, 16));
    if (head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33) { // "ID3"
      const tagLen = 10 + syncsafe(head, 6);
      const b = await readU8(blob, 0, Math.min(size, tagLen, 16 * 1048576));
      return parseID3(b);
    }
    if (fourcc(head, 4) === 'ftyp') {
      // 逐个读顶层盒子的头，找到 moov 再整段读入（moov 可能在文件开头或末尾）
      let p = 0;
      for (let n = 0; n < 64 && p + 8 <= size; n++) {
        const h = await readU8(blob, p, Math.min(size, p + 16));
        let len = u32(h, 0);
        if (len === 1) len = u32(h, 8) * 4294967296 + u32(h, 12);
        else if (len === 0) len = size - p;
        if (len < 8) return null;
        if (fourcc(h, 4) === 'moov') {
          if (len > 32 * 1048576) return null;
          const m = await readU8(blob, p, Math.min(size, p + len));
          const r = findBox(m, 0, m.length, 'moov');
          return r ? coverFromMoov(m.subarray(r.s, r.e)) : null;
        }
        p += len;
      }
    }
    return null;
  }

  const extracting = {};
  function embeddedCover(t) {
    if (extracting[t.id]) return extracting[t.id];
    const job = (async () => {
      let rec = { none: true };
      try {
        let blob = t.id === state.currentId ? currentBlob : null;
        if (!blob) {
          blob = await store.get('blobs', t.id);
          if (blob && !(blob instanceof Blob) && blob.buf) blob = new Blob([blob.buf], { type: blob.type || t.type || '' });
        }
        const raw = blob ? await findCover(blob) : null;
        if (raw) rec = await squareJpeg(raw, 512);
      } catch (e) { console.warn('封面提取失败', e); }
      try {
        if (rec instanceof Blob) await putPhoto('e:' + t.id, rec);
        else await store.put('photos', rec, 'e:' + t.id);
      } catch (e) { /* 存不下也没关系，下次再试 */ }
      delete extracting[t.id];
      return rec;
    })();
    extracting[t.id] = job;
    return job;
  }

  // 优先级：这首歌的照片 > 歌单照片 > 内嵌封面 > 默认琥珀色贴纸
  async function resolvePhoto(t) {
    const keys = ['t:' + t.id];
    if (state.contextId && state.contextId !== 'all' && state.playlists.has(state.contextId)) keys.push('p:' + state.contextId);
    for (let i = 0; i < keys.length; i++) {
      if (!photoKeys.has(keys[i])) continue;
      const b = photoBlob(await store.get('photos', keys[i]));
      if (b) return { key: keys[i], blob: b };
    }
    let rec = await store.get('photos', 'e:' + t.id);
    if (rec === undefined) rec = await embeddedCover(t);
    const b = photoBlob(rec);
    return b ? { key: 'e:' + t.id, blob: b } : { key: '', blob: null };
  }
  async function refreshLabel(force) {
    const seq = ++labelSeq;
    const t = state.tracks.get(state.currentId);
    let r = { key: '', blob: null };
    if (t) { try { r = await resolvePhoto(t); } catch (e) { console.warn(e); } }
    if (seq !== labelSeq) return;
    if (!force && r.key === labelKey) return; // 没变化就不重设，避免闪一下
    labelKey = r.key;
    const img = $('labelPhoto'), lab = img.parentNode;
    const old = labelUrl;
    if (r.blob) {
      labelUrl = URL.createObjectURL(r.blob);
      img.src = labelUrl; img.hidden = false; lab.classList.add('has-photo');
    } else {
      labelUrl = null;
      img.removeAttribute('src'); img.hidden = true; lab.classList.remove('has-photo');
    }
    if (old) URL.revokeObjectURL(old);
  }

  // 选照片
  let photoTarget = null;
  function pickPhoto(key) {
    photoTarget = key;
    const inp = $('photoInput');
    inp.value = '';
    inp.click();
  }
  $('photoInput').addEventListener('change', async (e) => {
    const f = e.target.files && e.target.files[0];
    const key = photoTarget;
    photoTarget = null;
    if (!f || !key) return;
    try {
      const jpg = await squareJpeg(f, 512);
      await putPhoto(key, jpg);
      e.target.value = '';
      refreshLabel(true);
      if (state.view === 'playlists' || state.view === 'playlist') render();
      toast(key.charAt(0) === 'p' ? '歌单照片已换好' : '照片已换好');
    } catch (err) {
      console.error(err);
      toast('这张照片读不出来，换一张试试');
    }
  });

  function photoSheet() {
    const t = state.tracks.get(state.currentId);
    if (!t) { toast('先播放一首音频'); return; }
    const pl = state.contextId !== 'all' ? state.playlists.get(state.contextId) : null;
    const tk = 't:' + t.id, pk = pl ? 'p:' + pl.id : '';
    // 恢复默认：移除最具体的那一层
    let reset = '', resetNote = '';
    if (photoKeys.has(tk)) { reset = tk; resetNote = '移除这首歌的照片'; }
    else if (pk && photoKeys.has(pk)) { reset = pk; resetNote = '移除歌单的照片'; }
    else if (labelKey === 'e:' + t.id) { reset = labelKey; resetNote = '不显示音频自带的封面'; }
    const imgIcon = '<svg viewBox="0 0 24 24"><rect x="3.5" y="5" width="17" height="14" rx="2.5"/><circle cx="9" cy="10" r="1.8"/><path d="M20.5 16l-5-5-8 8"/></svg>';
    openSheet('唱片照片', `
      <button class="sheet-item" data-a="track">${imgIcon}<span class="grow">为这首歌换照片</span></button>
      ${pl ? `<button class="sheet-item" data-a="pl">${ICON.list}<span class="grow">为歌单「${esc(pl.name)}」换照片</span></button>` : ''}
      ${reset ? `<button class="sheet-item" data-a="reset"><svg viewBox="0 0 24 24"><path d="M4 12a8 8 0 1 0 2.6-5.9"/><path d="M4 4v4h4"/></svg><span class="grow">恢复默认<small class="sheet-sub">${resetNote}</small></span></button>` : ''}
      <p class="sheet-note" style="margin-top:10px">照片会裁成圆形，贴在唱片中心跟着转。</p>`,
    (body) => {
      body.onclick = (e) => {
        const a = attrOf(e.target, '[data-a]', 'a');
        if (!a) return;
        closeSheet();
        if (a === 'track') pickPhoto(tk);
        if (a === 'pl') pickPhoto(pk);
        if (a === 'reset') {
          if (reset.charAt(0) === 'e') {
            store.put('photos', { none: true }, reset).catch(() => {});
            photoKeys.delete(reset); refreshLabel(true);
          } else removePhoto(reset);
          toast('已恢复默认');
        }
      };
    });
  }

  // 长按唱盘约 0.5 秒打开照片面板（触摸和鼠标都支持）
  (function () {
    const deck = $('art');
    let timer = null, sx = 0, sy = 0, lastTouch = 0;
    const cancel = () => { if (timer) { clearTimeout(timer); timer = null; } };
    const start = (x, y) => {
      cancel(); sx = x; sy = y;
      timer = setTimeout(() => {
        timer = null;
        try { if (navigator.vibrate) navigator.vibrate(12); } catch (e) { /* 忽略 */ }
        photoSheet();
      }, 500);
    };
    const moved = (x, y) => { if (Math.abs(x - sx) > 10 || Math.abs(y - sy) > 10) cancel(); };
    deck.addEventListener('touchstart', (e) => {
      lastTouch = Date.now();
      if (e.touches.length !== 1) { cancel(); return; }
      start(e.touches[0].clientX, e.touches[0].clientY);
    }, { passive: true });
    deck.addEventListener('touchmove', (e) => { moved(e.touches[0].clientX, e.touches[0].clientY); }, { passive: true });
    deck.addEventListener('touchend', () => { lastTouch = Date.now(); cancel(); });
    deck.addEventListener('touchcancel', cancel);
    deck.addEventListener('mousedown', (e) => {
      if (e.button !== 0 || Date.now() - lastTouch < 800) return;
      start(e.clientX, e.clientY);
    });
    deck.addEventListener('mousemove', (e) => { if (timer) moved(e.clientX, e.clientY); });
    deck.addEventListener('mouseup', cancel);
    deck.addEventListener('mouseleave', cancel);
    deck.addEventListener('contextmenu', (e) => e.preventDefault());
  })();

  /* ---------------- 设置 ---------------- */
  function settingsSheet() {
    const draw = () => `
      <button class="sheet-item" data-a="auto"><span class="grow">播放时打开唱盘<small class="sheet-sub">从列表点一首歌后，直接进入唱盘界面</small></span><span class="switch ${settings.autoOpen ? 'on' : ''}" role="switch" aria-checked="${settings.autoOpen}"></span></button>
      <p class="sheet-note" style="margin-top:12px">小提示：在唱盘界面长按唱片，可以给这首歌或歌单换一张中心照片。</p>
      <p class="sheet-version">随身听 ${APP_VERSION}</p>`;
    openSheet('设置', draw(), (body) => {
      body.onclick = (e) => {
        const a = attrOf(e.target, '[data-a]', 'a');
        if (a === 'auto') { settings.autoOpen = !settings.autoOpen; saveSettings(); body.innerHTML = draw(); }
      };
    });
  }
  $('settingsBtn').onclick = settingsSheet;

  /* ---------------- 播放 ---------------- */
  let objectUrl = null;
  let pendingSeek = null;

  function playFromView(id) {
    if (state.view === 'playlist') {
      const p = state.playlists.get(state.openPlaylistId);
      playQueue(p.trackIds.slice(), p.trackIds.indexOf(id), p.id, true);
    } else {
      const q = state.search.trim().toLowerCase();
      const ids = sortedTracks().filter((t) => !q || t.name.toLowerCase().includes(q)).map((t) => t.id);
      playQueue(ids, ids.indexOf(id), 'all', true);
    }
  }

  // fromList：从列表点歌时为 true，按设置自动打开唱盘
  function playQueue(ids, index, contextId, fromList) {
    if (!ids.length || index < 0) return;
    if (fromList && settings.autoOpen) $('player').hidden = false;
    state.queue = ids;
    state.contextId = contextId;
    settings.lastContext = contextId; saveSettings();
    loadTrack(index, true);
  }

  async function loadTrack(index, autoplay) {
    const id = state.queue[index];
    const t = state.tracks.get(id);
    if (!t) return;
    if (state.currentId && state.currentId !== id) savePos(true);
    let blob = await store.get('blobs', id);
    if (blob && !(blob instanceof Blob) && blob.buf) blob = new Blob([blob.buf], { type: blob.type || t.type || '' });
    if (!blob) { toast('找不到这个文件，请重新导入'); return; }
    currentBlob = blob;
    state.queueIndex = index;
    state.currentId = id;
    settings.lastId = id; saveSettings();
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    objectUrl = URL.createObjectURL(blob);
    const resumeAt = t.duration && t.pos > 0 && t.pos < t.duration - 3 ? t.pos : 0;
    pendingSeek = resumeAt;
    audio.src = objectUrl;
    audio.playbackRate = settings.rate;
    audio.defaultPlaybackRate = settings.rate;
    t.lastPlayedAt = Date.now();
    store.put('tracks', t);
    updateNowPlaying();
    render();
    if (autoplay) {
      try { await audio.play(); } catch (e) { /* 浏览器要求先点一下 */ }
    }
  }

  audio.addEventListener('loadedmetadata', () => {
    const t = state.tracks.get(state.currentId);
    if (t && isFinite(audio.duration) && Math.abs((t.duration || 0) - audio.duration) > 1) {
      t.duration = audio.duration; store.put('tracks', t);
    }
    if (pendingSeek) { try { audio.currentTime = pendingSeek; } catch (e) { /* 忽略 */ } }
    pendingSeek = null;
    audio.playbackRate = settings.rate;
    updateProgress();
  });

  function togglePlay() {
    if (!state.currentId) {
      const all = sortedTracks();
      if (!all.length) { toast('请先导入音频'); return; }
      const last = settings.lastId && state.tracks.get(settings.lastId);
      const ids = all.map((t) => t.id);
      playQueue(ids, last ? ids.indexOf(last.id) : 0, 'all');
      return;
    }
    if (audio.paused) audio.play().catch(() => {}); else audio.pause();
  }

  function next(auto) {
    if (!state.queue.length) return;
    let i = state.queueIndex + 1;
    if (i >= state.queue.length) {
      if (settings.mode === 'loopAll' || !auto) i = 0;
      else { audio.pause(); audio.currentTime = 0; savePos(true); toast('播放完毕'); return; }
    }
    loadTrack(i, true);
  }
  function prev() {
    if (!state.queue.length) return;
    if (audio.currentTime > 4) { audio.currentTime = 0; return; }
    let i = state.queueIndex - 1;
    if (i < 0) i = settings.mode === 'loopAll' ? state.queue.length - 1 : 0;
    loadTrack(i, true);
  }
  function seekBy(d) {
    if (!state.currentId) return;
    const dur = isFinite(audio.duration) ? audio.duration : Infinity;
    audio.currentTime = Math.max(0, Math.min(dur - 0.5, audio.currentTime + d));
    updateProgress();
  }

  audio.addEventListener('ended', () => {
    const t = state.tracks.get(state.currentId);
    if (t) { t.pos = t.duration || 0; store.put('tracks', t); }
    if (state.sleep && state.sleep.type === 'track') { clearSleep(); toast('定时关闭：已停止'); render(); return; }
    if (settings.mode === 'loopOne') { audio.currentTime = 0; audio.play().catch(() => {}); return; }
    next(true);
  });

  let lastSave = 0;
  function savePos(force) {
    const t = state.tracks.get(state.currentId);
    if (!t || !isFinite(audio.currentTime)) return;
    const now = Date.now();
    if (!force && now - lastSave < 4000) return;
    lastSave = now;
    t.pos = audio.currentTime;
    store.put('tracks', t);
  }
  audio.addEventListener('timeupdate', () => { savePos(false); updateProgress(); checkSleep(); });
  audio.addEventListener('pause', () => { savePos(true); updatePlayState(); });
  audio.addEventListener('play', updatePlayState);
  audio.addEventListener('playing', updatePlayState);
  audio.addEventListener('ratechange', () => { if (Math.abs(audio.playbackRate - settings.rate) > 0.01) audio.playbackRate = settings.rate; });
  document.addEventListener('visibilitychange', () => { if (document.hidden) savePos(true); });
  window.addEventListener('pagehide', () => savePos(true));

  /* 界面同步 */
  function updatePlayState() {
    const playing = !audio.paused;
    $('playBtn').innerHTML = playing ? ICON.pause : ICON.play;
    $('miniPlay').innerHTML = playing ? ICON.pause : ICON.play;
    $('player').classList.toggle('playing-state', playing);
    document.querySelectorAll('.row.playing').forEach((r) => r.classList.toggle('paused', !playing));
    if ('mediaSession' in navigator) navigator.mediaSession.playbackState = playing ? 'playing' : 'paused';
  }

  let seeking = false;
  function updateProgress() {
    const cur = audio.currentTime || 0;
    const dur = isFinite(audio.duration) ? audio.duration : ((state.tracks.get(state.currentId) || {}).duration || 0);
    const p = dur ? (cur / dur) * 100 : 0;
    $('miniFill').style.width = p + '%';
    if (!seeking) {
      $('seek').value = dur ? Math.round((cur / dur) * 1000) : 0;
      $('seek').style.setProperty('--p', p + '%');
      $('tCur').textContent = fmt(cur);
    }
    $('tDur').textContent = fmt(dur);
    $('miniSub').textContent = `${fmt(cur)} / ${fmt(dur)}${state.sleep ? ' · ' + sleepText() : ''}`;
    if ('mediaSession' in navigator && navigator.mediaSession.setPositionState && dur) {
      try { navigator.mediaSession.setPositionState({ duration: dur, playbackRate: settings.rate, position: Math.min(cur, dur) }); } catch (e) { /* 忽略 */ }
    }
  }

  function contextName() {
    if (state.contextId === 'all') return '全部音频';
    return (state.playlists.get(state.contextId) || {}).name || '全部音频';
  }

  function updateNowPlaying() {
    const t = state.tracks.get(state.currentId);
    if (!t) return;
    $('mini').hidden = false;
    $('miniTitle').textContent = titleOf(t.name);
    $('npTitle').textContent = titleOf(t.name);
    $('labelTitle').textContent = titleOf(t.name).replace(/^\d+[\s._-]*/, '') || titleOf(t.name);
    $('npContext').textContent = `${contextName()} · 第 ${state.queueIndex + 1} / ${state.queue.length} 首`;
    updateOptions();
    updatePlayState();
    updateProgress();
    refreshLabel();
    if ('mediaSession' in navigator) {
      try {
        const base = new URL('icons/', location.href).href;
        navigator.mediaSession.metadata = new MediaMetadata({
          title: titleOf(t.name),
          artist: '随身听',
          album: contextName(),
          artwork: [
            { src: base + 'icon-192.png', sizes: '192x192', type: 'image/png' },
            { src: base + 'icon-512.png', sizes: '512x512', type: 'image/png' },
          ],
        });
      } catch (e) { /* 忽略 */ }
    }
  }

  function updateOptions() {
    const m = MODES[settings.mode];
    $('modeIcon').innerHTML = m.icon;
    $('modeLabel').textContent = m.label;
    $('modeBtn').classList.toggle('on', settings.mode !== 'order');
    $('rateValue').textContent = (settings.rate === 1 ? '1.0' : String(settings.rate)) + '×';
    $('rateBtn').classList.toggle('on', settings.rate !== 1);
    $('sleepBtn').classList.toggle('on', !!state.sleep);
    $('sleepLabel').textContent = state.sleep ? sleepText() : '定时关闭';
  }

  /* 媒体会话：锁屏、耳机、控制中心 */
  if ('mediaSession' in navigator) {
    const ms = navigator.mediaSession;
    const set = (a, h) => { try { ms.setActionHandler(a, h); } catch (e) { /* 不支持 */ } };
    set('play', () => audio.play().catch(() => {}));
    set('pause', () => audio.pause());
    set('previoustrack', prev);
    set('nexttrack', () => next(false));
    set('seekbackward', (d) => seekBy(-(d.seekOffset || 15)));
    set('seekforward', (d) => seekBy(d.seekOffset || 30));
    set('seekto', (d) => { if (d.seekTime != null) { audio.currentTime = d.seekTime; updateProgress(); } });
  }

  /* 定时关闭 */
  function sleepText() {
    if (!state.sleep) return '';
    if (state.sleep.type === 'track') return '播完本首';
    const left = Math.max(0, state.sleep.end - Date.now()) / 1000;
    return `${Math.ceil(left / 60)} 分钟后`;
  }
  function clearSleep() { state.sleep = null; audio.volume = 1; updateOptions(); }
  function checkSleep() {
    if (!state.sleep || state.sleep.type !== 'time') return;
    const left = state.sleep.end - Date.now();
    if (left <= 0) { audio.pause(); clearSleep(); toast('定时关闭：已停止'); return; }
    if (left < 10000) audio.volume = Math.max(0.1, left / 10000);
    updateOptions();
  }
  setInterval(checkSleep, 5000);
  function sleepSheet() {
    const opts = [[15, '15 分钟'], [30, '30 分钟'], [45, '45 分钟'], [60, '60 分钟'], ['track', '播完本首后'], ['off', '关闭定时']];
    openSheet('定时关闭', opts.map(([v, l]) => {
      const on = (v === 'track' && (state.sleep && state.sleep.type) === 'track');
      return `<button class="sheet-item ${on ? 'on' : ''}" data-v="${v}"><span class="grow">${l}</span>${on ? `<span class="check">${ICON.check}</span>` : ''}</button>`;
    }).join('') + ((state.sleep && state.sleep.type) === 'time' ? `<p class="sheet-note" style="margin-top:10px">当前：${sleepText()}停止</p>` : ''),
    (body) => {
      body.onclick = (e) => {
        const v = attrOf(e.target, '[data-v]', 'v');
        if (!v) return;
        closeSheet();
        if (v === 'off') { clearSleep(); toast('已关闭定时'); }
        else if (v === 'track') { state.sleep = { type: 'track' }; toast('本首播完后停止'); }
        else { state.sleep = { type: 'time', end: Date.now() + Number(v) * 60000 }; audio.volume = 1; toast(`${v} 分钟后停止`); }
        updateOptions(); updateProgress();
      };
    });
  }

  function rateSheet() {
    openSheet('播放速度', RATES.map((r) =>
      `<button class="sheet-item ${r === settings.rate ? 'on' : ''}" data-r="${r}"><span class="grow">${r === 1 ? '1.0× 正常' : r + '×'}</span>${r === settings.rate ? `<span class="check">${ICON.check}</span>` : ''}</button>`
    ).join(''), (body) => {
      body.onclick = (e) => {
        const r = attrOf(e.target, '[data-r]', 'r');
        if (!r) return;
        closeSheet();
        settings.rate = Number(r); saveSettings();
        audio.defaultPlaybackRate = settings.rate;
        audio.playbackRate = settings.rate;
        updateOptions(); updateProgress();
      };
    });
  }

  function queueSheet() {
    if (!state.queue.length) return;
    openSheet(`播放列表 · ${contextName()}`, state.queue.map((id, i) => {
      const t = state.tracks.get(id);
      if (!t) return '';
      const on = i === state.queueIndex;
      return `<button class="sheet-item ${on ? 'on' : ''}" data-i="${i}"><span class="grow">${i + 1}. ${esc(titleOf(t.name))}</span>${on ? `<span class="eq"><i></i><i></i><i></i></span>` : ''}</button>`;
    }).join(''), (body) => {
      body.onclick = (e) => {
        const i = attrOf(e.target, '[data-i]', 'i');
        if (i == null) return;
        closeSheet(); loadTrack(Number(i), true);
      };
      const cur = body.querySelector('.sheet-item.on');
      if (cur) cur.scrollIntoView({ block: 'center' });
    });
  }

  /* ---------------- 事件绑定 ---------------- */
  $('fileInput').addEventListener('change', (e) => { importFiles(e.target.files); e.target.value = ''; });
  $('searchInput').addEventListener('input', (e) => { state.search = e.target.value; renderLibrary(); });
  document.querySelectorAll('.tab').forEach((b) => { b.onclick = () => setView(b.dataset.tab); });
  $('backBtn').onclick = () => setView('playlists');
  $('newPlaylistBtn').onclick = () => askText('新建歌单', '', (name) => { const p = createPlaylist(name); state.openPlaylistId = p.id; setView('playlist'); }, '比如：背景音乐');

  $('main').addEventListener('click', (e) => {
    const el = e.target.closest('[data-act]');
    if (!el) return;
    const { act, id } = el.dataset;
    if (act === 'play') {
      if (state.sortMode) return;
      if (id === state.currentId) { if (settings.autoOpen) $('player').hidden = false; if (audio.paused) audio.play().catch(() => {}); return; }
      playFromView(id);
    }
    if (act === 'more') trackMenu(id);
    if (act === 'openpl') { state.openPlaylistId = id; setView('playlist'); }
    if (act === 'plmore') playlistMenu(id);
    if (act === 'up' || act === 'down') {
      const p = state.playlists.get(state.openPlaylistId);
      const i = Number(el.dataset.idx), j = act === 'up' ? i - 1 : i + 1;
      if (j < 0 || j >= p.trackIds.length) return;
      [p.trackIds[i], p.trackIds[j]] = [p.trackIds[j], p.trackIds[i]];
      store.put('playlists', p);
      if (state.contextId === p.id && state.currentId) {
        state.queue = p.trackIds.slice();
        state.queueIndex = state.queue.indexOf(state.currentId);
        updateNowPlaying();
      }
      renderPlaylist();
    }
  });

  $('plPlayBtn').onclick = () => { const p = state.playlists.get(state.openPlaylistId); playQueue(p.trackIds.slice(), 0, p.id, true); };
  $('plAddBtn').onclick = () => pickTracksSheet(state.playlists.get(state.openPlaylistId));
  $('plSortBtn').onclick = () => { state.sortMode = !state.sortMode; renderPlaylist(); };
  $('plMoreBtn').onclick = () => playlistMenu(state.openPlaylistId);

  $('miniOpen').onclick = () => { $('player').hidden = false; };
  $('miniPlay').onclick = togglePlay;
  $('miniNext').onclick = () => next(false);
  $('playerClose').onclick = () => { $('player').hidden = true; render(); };
  $('playBtn').onclick = togglePlay;
  $('prevBtn').onclick = prev;
  $('nextBtn').onclick = () => next(false);
  $('back15').onclick = () => seekBy(-15);
  $('fwd30').onclick = () => seekBy(30);
  $('modeBtn').onclick = () => {
    settings.mode = MODE_ORDER[(MODE_ORDER.indexOf(settings.mode) + 1) % MODE_ORDER.length];
    saveSettings(); updateOptions(); toast(MODES[settings.mode].label);
  };
  $('rateBtn').onclick = rateSheet;
  $('sleepBtn').onclick = sleepSheet;
  $('queueBtn').onclick = queueSheet;

  const seekEl = $('seek');
  seekEl.addEventListener('input', () => {
    seeking = true;
    const dur = audio.duration || 0;
    const v = (seekEl.value / 1000) * dur;
    seekEl.style.setProperty('--p', seekEl.value / 10 + '%');
    $('tCur').textContent = fmt(v);
  });
  seekEl.addEventListener('change', () => {
    const dur = audio.duration || 0;
    if (dur) audio.currentTime = (seekEl.value / 1000) * dur;
    seeking = false; savePos(true); updateProgress();
  });

  /* 下滑收起播放器 */
  let touchY = null;
  $('player').addEventListener('touchstart', (e) => {
    if (e.target.closest('input')) { touchY = null; return; }
    touchY = $('player').scrollTop <= 0 ? e.touches[0].clientY : null;
  }, { passive: true });
  $('player').addEventListener('touchend', (e) => {
    if (touchY == null) return;
    if (e.changedTouches[0].clientY - touchY > 110) { $('player').hidden = true; render(); }
    touchY = null;
  });

  /* ---------------- 存储占用 ---------------- */
  async function showStorage() {
    let el = document.querySelector('.storage');
    if (!el) { el = document.createElement('p'); el.className = 'storage'; $('viewLibrary').appendChild(el); }
    if (!state.tracks.size) { el.textContent = APP_VERSION; return; }
    const used = Array.from(state.tracks.values()).reduce((s, t) => s + t.size, 0);
    let txt = `${state.tracks.size} 个音频 · 占用 ${fmtSize(used)}`;
    try {
      if (navigator.storage && navigator.storage.estimate) {
        const est = await navigator.storage.estimate();
        if (est.quota) txt += ` · 可用约 ${fmtSize(Math.max(0, est.quota - est.usage))}`;
      }
    } catch (e) { /* 忽略 */ }
    el.textContent = txt + ' · ' + APP_VERSION;
  }

  /* ---------------- 新版本提示 ---------------- */
  function showUpdate() {
    const b = $('updateBar');
    if (!b.hidden) return;
    b.hidden = false;
    b.onclick = () => { b.textContent = '正在更新…'; window.location.reload(); };
  }
  function setupUpdates() {
    const sw = navigator.serviceWorker;
    const hadController = !!sw.controller;
    sw.addEventListener('controllerchange', () => { if (hadController) showUpdate(); });
    sw.register('sw.js', { updateViaCache: 'none' }).then((reg) => {
      const watch = (w) => {
        if (!w) return;
        w.addEventListener('statechange', () => { if (w.state === 'installed' && sw.controller) showUpdate(); });
      };
      if (reg.waiting && sw.controller) showUpdate();
      watch(reg.installing);
      reg.addEventListener('updatefound', () => watch(reg.installing));
      // 主屏幕 App 很少重新检查更新：每次回到前台时查一下
      document.addEventListener('visibilitychange', () => { if (!document.hidden) reg.update().catch(() => {}); });
    }).catch(() => {});
  }

  /* ---------------- 启动 ---------------- */
  async function init() {
    db = await openDB();
    if (!db) {
      memory = { tracks: new Map(), blobs: new Map(), playlists: new Map(), photos: new Map() };
      const b = $('banner');
      b.hidden = false;
      b.textContent = '当前是预览环境，导入的音频只在本次打开期间有效。正式网址上会自动保存在手机里。';
    }
    try {
      const [tracks, playlists] = await Promise.all([store.all('tracks'), store.all('playlists')]);
      tracks.forEach((t) => state.tracks.set(t.id, t));
      playlists.forEach((p) => state.playlists.set(p.id, p));
    } catch (e) { console.error(e); }
    try { ((await store.keys('photos')) || []).forEach((k) => { if (/^[tp]:/.test(k)) photoKeys.add(k); }); } catch (e) { console.warn(e); }
    updateOptions();
    updatePlayState();
    render();
    showStorage();
    if (db && navigator.storage && navigator.storage.persist) { navigator.storage.persist().catch(() => {}); }
    if ('serviceWorker' in navigator && location.protocol === 'https:' && db) {
      setupUpdates();
    }
  }
  init();
})();
