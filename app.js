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
  let db = null;
  let memory = null; // 预览环境下的内存存储

  function openDB() {
    return new Promise((resolve) => {
      let req;
      try { req = indexedDB.open(DB_NAME, 1); } catch (e) { resolve(null); return; }
      req.onupgradeneeded = () => {
        const d = req.result;
        if (!d.objectStoreNames.contains('tracks')) d.createObjectStore('tracks', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('blobs')) d.createObjectStore('blobs');
        if (!d.objectStoreNames.contains('playlists')) d.createObjectStore('playlists', { keyPath: 'id' });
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
    const def = { rate: 1, mode: 'order', lastId: null, lastContext: 'all' };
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
        playQueue(ids, Math.max(0, ids.indexOf(last.id)), ctx ? ctx.id : 'all');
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
      <button class="sheet-item danger" data-a="delete">删除歌单</button>
      <p class="sheet-note" style="margin-top:10px">删除歌单不会删除里面的音频。</p>`,
    (body) => {
      body.onclick = (e) => {
        const a = attrOf(e.target, '[data-a]', 'a');
        if (a === 'rename') askText('重命名歌单', p.name, (name) => { p.name = name; store.put('playlists', p); render(); updateNowPlaying(); });
        if (a === 'delete') confirmSheet('删除这个歌单？', `“${esc(p.name)}”会被删除，里面的音频仍保留在“全部”里。`, '删除', async () => {
          state.playlists.delete(id); await store.del('playlists', id);
          if (state.contextId === id) state.contextId = 'all';
          if (state.view === 'playlist') setView('playlists'); else render();
          toast('歌单已删除');
        });
      };
    });
  }

  async function deleteTrack(id) {
    if (state.currentId === id) {
      audio.pause(); audio.removeAttribute('src'); audio.load();
      state.currentId = null; state.queue = []; state.queueIndex = -1;
      $('mini').hidden = true; $('player').hidden = true;
    }
    state.queue = state.queue.filter((x) => x !== id);
    state.tracks.delete(id);
    await store.del('tracks', id);
    await store.del('blobs', id);
    for (const p of state.playlists.values()) {
      if (p.trackIds.includes(id)) { p.trackIds = p.trackIds.filter((x) => x !== id); store.put('playlists', p); }
    }
    if (settings.lastId === id) { settings.lastId = null; saveSettings(); }
    render(); showStorage(); toast('已删除');
  }

  /* ---------------- 播放 ---------------- */
  let objectUrl = null;
  let pendingSeek = null;

  function playFromView(id) {
    if (state.view === 'playlist') {
      const p = state.playlists.get(state.openPlaylistId);
      playQueue(p.trackIds.slice(), p.trackIds.indexOf(id), p.id);
    } else {
      const q = state.search.trim().toLowerCase();
      const ids = sortedTracks().filter((t) => !q || t.name.toLowerCase().includes(q)).map((t) => t.id);
      playQueue(ids, ids.indexOf(id), 'all');
    }
  }

  function playQueue(ids, index, contextId) {
    if (!ids.length || index < 0) return;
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
      if (id === state.currentId) { $('player').hidden = false; if (audio.paused) audio.play().catch(() => {}); return; }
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

  $('plPlayBtn').onclick = () => { const p = state.playlists.get(state.openPlaylistId); playQueue(p.trackIds.slice(), 0, p.id); };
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
    if (!state.tracks.size) { el.textContent = ''; return; }
    const used = Array.from(state.tracks.values()).reduce((s, t) => s + t.size, 0);
    let txt = `${state.tracks.size} 个音频 · 占用 ${fmtSize(used)}`;
    try {
      if (navigator.storage && navigator.storage.estimate) {
        const est = await navigator.storage.estimate();
        if (est.quota) txt += ` · 可用约 ${fmtSize(Math.max(0, est.quota - est.usage))}`;
      }
    } catch (e) { /* 忽略 */ }
    el.textContent = txt;
  }

  /* ---------------- 启动 ---------------- */
  async function init() {
    db = await openDB();
    if (!db) {
      memory = { tracks: new Map(), blobs: new Map(), playlists: new Map() };
      const b = $('banner');
      b.hidden = false;
      b.textContent = '当前是预览环境，导入的音频只在本次打开期间有效。正式网址上会自动保存在手机里。';
    }
    try {
      const [tracks, playlists] = await Promise.all([store.all('tracks'), store.all('playlists')]);
      tracks.forEach((t) => state.tracks.set(t.id, t));
      playlists.forEach((p) => state.playlists.set(p.id, p));
    } catch (e) { console.error(e); }
    updateOptions();
    updatePlayState();
    render();
    showStorage();
    if (db && navigator.storage && navigator.storage.persist) { navigator.storage.persist().catch(() => {}); }
    if ('serviceWorker' in navigator && location.protocol === 'https:' && db) {
      navigator.serviceWorker.register('sw.js').catch(() => {});
    }
  }
  init();
})();
