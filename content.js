(() => {
  if (document.getElementById('sp-toggle')) return;

  /* ---------- data model ----------
     playlist = { name, entries: [
       { type:'song',    id, title, segments:[{start,end}, ...] },  // folder per song
       { type:'segment', id, title, start, end }                     // standalone, moved out
     ]}
     Playback flattens entries in displayed order; top plays first.
     Library (saved playlists) lives in localStorage 'sp-library'. */

  /* SP-PURE-START */
  function migrate(raw) {
    if (!raw) return { name: 'My Playlist', entries: [] };
    if (Array.isArray(raw.entries)) return raw; // already grouped model
    // flat model: { name, items:[{id,start,end,title}] } -> group by song
    const entries = [];
    const byId = {};
    (raw.items || []).forEach(it => {
      if (!byId[it.id]) {
        byId[it.id] = { type: 'song', id: it.id, title: it.title || it.id, segments: [] };
        entries.push(byId[it.id]);
      }
      byId[it.id].segments.push({ start: it.start, end: it.end });
    });
    entries.forEach(e => e.segments.sort((a, b) => a.start - b.start));
    return { name: raw.name || 'My Playlist', entries };
  }

  // Validate + clean an imported/shared playlist. Returns cleaned playlist or null.
  function validatePlaylist(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const pl = migrate(raw);
    if (!Array.isArray(pl.entries) || pl.entries.length > 500) return null;
    const idOk = id => typeof id === 'string' && /^[\w-]{11}$/.test(id);
    const segOk = s => s && Number.isFinite(s.start) && Number.isFinite(s.end) &&
      s.start >= 0 && s.end > s.start && s.end <= 86400;
    const cleanSeg = s => ({ start: Math.floor(s.start), end: Math.floor(s.end) });
    const entries = [];
    for (const e of pl.entries) {
      if (!e || !idOk(e.id)) return null;
      const title = typeof e.title === 'string' && e.title.trim() ? e.title.slice(0, 200) : e.id;
      if (e.type === 'song') {
        if (!Array.isArray(e.segments) || !e.segments.length || e.segments.length > 100) return null;
        if (!e.segments.every(segOk)) return null;
        entries.push({ type: 'song', id: e.id, title, segments: e.segments.map(cleanSeg) });
      } else if (e.type === 'segment') {
        if (!segOk(e)) return null;
        entries.push({ type: 'segment', id: e.id, title, ...cleanSeg(e) });
      } else return null;
    }
    const name = typeof pl.name === 'string' && pl.name.trim() ? pl.name.slice(0, 80) : 'Imported Playlist';
    return { name, entries };
  }

  function flattenPlaylist(pl) {
    const flat = [];
    pl.entries.forEach((e, ei) => {
      if (e.type === 'song') e.segments.forEach((sg, si) =>
        flat.push({ id: e.id, title: e.title, start: sg.start, end: sg.end, entry: ei, seg: si }));
      else flat.push({ id: e.id, title: e.title, start: e.start, end: e.end, entry: ei, seg: -1 });
    });
    return flat;
  }

  // Share code: base64url(JSON), unicode-safe.
  function encodeShare(pl) {
    const bytes = new TextEncoder().encode(JSON.stringify({ v: 1, name: pl.name, entries: pl.entries }));
    let bin = '';
    bytes.forEach(b => bin += String.fromCharCode(b));
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  function decodeShare(code) {
    if (typeof code !== 'string') return null;
    let c = code.trim();
    const m = c.match(/[#?&]sp=([A-Za-z0-9_-]+)/); // accept a full share link too
    if (m) c = m[1];
    if (!/^[A-Za-z0-9_-]+$/.test(c) || c.length > 200000) return null;
    try {
      const b64 = c.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - c.length % 4) % 4);
      const bin = atob(b64);
      const bytes = Uint8Array.from(bin, ch => ch.charCodeAt(0));
      return validatePlaylist(JSON.parse(new TextDecoder().decode(bytes)));
    } catch (e) { return null; }
  }
  /* SP-PURE-END */

  let playlist;
  try { playlist = migrate(JSON.parse(localStorage.getItem('sp-playlist') || 'null')); }
  catch (e) { playlist = { name: 'My Playlist', entries: [] }; }

  let library;
  try { library = JSON.parse(localStorage.getItem('sp-library') || '[]'); if (!Array.isArray(library)) library = []; }
  catch (e) { library = []; }
  library = library.map(p => validatePlaylist(p)).filter(Boolean);

  let from = 0, to = 30;
  let pendingStart = null, songSegments = [], captureId = null;
  let idx = -1, playingQueue = false, paused = false;
  let previewTimer = null, toastTimer = null;

  const fmt = s => Math.floor(s / 60) + ':' + String(Math.floor(s % 60)).padStart(2, '0');
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const video = () => document.querySelector('video');
  const vid = () => new URLSearchParams(location.search).get('v');
  const flatten = () => flattenPlaylist(playlist);
  const save = () => { localStorage.setItem('sp-playlist', JSON.stringify(playlist)); render(); };
  const saveLibrary = () => localStorage.setItem('sp-library', JSON.stringify(library));

  /* ---------- UI shell ---------- */
  const toggle = document.createElement('button');
  toggle.id = 'sp-toggle'; toggle.textContent = 'Playhook';
  document.body.appendChild(toggle);

  const panel = document.createElement('div');
  panel.id = 'sp-panel'; panel.style.display = 'none';
  panel.innerHTML = `
    <div class="sp-head">
      <span class="sp-wordmark">Playhook</span>
      <button class="sp-iconbtn" id="sp-close" title="Close">✕</button>
    </div>

    <input type="text" id="sp-name" title="Playlist name — click to rename" spellcheck="false">
    <div class="sp-meta-line" id="sp-meta"></div>
    <div class="sp-actions">
      <button id="sp-save" title="Save to your library on this device">Save</button>
      <button class="ghost" id="sp-share-link" title="Copy a link that imports this playlist">Share link</button>
      <button class="ghost" id="sp-export" title="Download playlist as .json">Export</button>
      <button class="ghost" id="sp-import-btn" title="Import a .json playlist file">Import</button>
      <input type="file" id="sp-import-file" accept=".json,application/json" hidden>
    </div>

    <div class="sp-section">Capture from this video</div>
    <div class="sp-card">
      <div class="sp-times"><span>From <b id="sp-from">0:00</b></span><span id="sp-cur">0:00</span><span>To <b id="sp-to">0:30</b></span></div>
      <div class="sp-track" id="sp-track">
        <div class="sp-sel" id="sp-sel"></div>
        <div class="sp-playhead" id="sp-head"></div>
        <div class="sp-handle" id="sp-h-from" title="Drag From"></div>
        <div class="sp-handle" id="sp-h-to" title="Drag To"></div>
      </div>
      <div class="sp-row">
        <button class="ghost" id="sp-set-start">Set start</button>
        <button class="ghost" id="sp-set-end">Set end</button>
      </div>
      <div id="sp-pending" class="sp-hint">Play the song, set start where your part begins, set end where it finishes. Repeat for more parts — they order themselves by song time.</div>
      <div id="sp-segments"></div>
      <div class="sp-row">
        <button class="ghost" id="sp-preview">Preview parts</button>
        <button id="sp-add">Add to playlist</button>
      </div>
    </div>

    <div class="sp-section">Queue <span class="sp-section-note">top plays first</span></div>
    <div id="sp-list"></div>

    <div class="sp-section">Library</div>
    <div id="sp-library"></div>
    <div class="sp-row"><button class="ghost" id="sp-new">New playlist</button></div>

    <div class="sp-section">Share / import by code</div>
    <div class="sp-card">
      <div class="sp-row">
        <button class="ghost" id="sp-share-code">Copy share code</button>
      </div>
      <input type="text" id="sp-code-input" placeholder="Paste a share code or link" spellcheck="false">
      <div class="sp-row"><button class="ghost" id="sp-code-import">Import from code</button></div>
      <div class="sp-hint">Anyone with Playhook installed can open your share link on YouTube, or paste the code here, to get this exact playlist.</div>
    </div>

    <div class="sp-transport">
      <div id="sp-now" class="sp-now">Queue ready — top plays first</div>
      <div class="sp-controls">
        <button class="ghost sp-tbtn" id="sp-prev" title="Previous">⏮</button>
        <button class="sp-tbtn sp-playbtn" id="sp-playpause" title="Play / Pause">▶</button>
        <button class="ghost sp-tbtn" id="sp-next" title="Skip to next">⏭</button>
        <button class="ghost sp-tbtn" id="sp-stop" title="Stop queue">⏹</button>
      </div>
    </div>
    <div id="sp-toast" role="status"></div>`;
  document.body.appendChild(panel);
  const $ = id => panel.querySelector('#' + id);

  function toast(msg) {
    const t = $('sp-toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), 2600);
  }

  $('sp-name').value = playlist.name;
  $('sp-name').onchange = e => { playlist.name = e.target.value.trim() || 'My Playlist'; save(); };
  toggle.onclick = () => panel.style.display = panel.style.display === 'none' ? 'block' : 'none';
  $('sp-close').onclick = () => panel.style.display = 'none';

  /* ---------- library: save / load / delete / new ---------- */
  $('sp-save').onclick = () => {
    const copy = JSON.parse(JSON.stringify(playlist));
    const at = library.findIndex(p => p.name.toLowerCase() === copy.name.toLowerCase());
    if (at >= 0) library[at] = copy; else library.unshift(copy);
    saveLibrary(); renderLibrary();
    toast('Saved “' + copy.name + '” to library');
  };
  $('sp-new').onclick = () => {
    if (playlist.entries.length && !confirm('Start a new playlist? Unsaved changes to “' + playlist.name + '” will be lost.')) return;
    playlist = { name: 'Untitled Playlist', entries: [] };
    idx = -1; playingQueue = false; paused = false;
    $('sp-name').value = playlist.name;
    save(); toast('New playlist');
  };

  function loadPlaylist(pl, sourceLabel) {
    playlist = JSON.parse(JSON.stringify(pl));
    idx = -1; playingQueue = false; paused = false;
    $('sp-name').value = playlist.name;
    save();
    toast(sourceLabel + ' “' + playlist.name + '”');
  }

  function renderLibrary() {
    $('sp-library').innerHTML = library.map((p, i) => {
      const parts = flattenPlaylist(p).length;
      return `<div class="sp-librow">
        <div class="sp-meta"><span class="sp-libname">${esc(p.name)}</span><br>
          <small>${p.entries.length} item(s) · ${parts} part(s)</small></div>
        <button class="ghost sp-small" data-lib-load="${i}">Load</button>
        <button class="sp-iconbtn" data-lib-del="${i}" title="Delete from library">✕</button>
      </div>`;
    }).join('') || '<div class="sp-empty">No saved playlists yet. Build one, hit Save.</div>';
    panel.querySelectorAll('[data-lib-load]').forEach(b => b.onclick = () => {
      const p = library[+b.dataset.libLoad];
      if (playlist.entries.length && p.name !== playlist.name &&
          !confirm('Load “' + p.name + '”? Current unsaved changes will be replaced.')) return;
      loadPlaylist(p, 'Loaded');
    });
    panel.querySelectorAll('[data-lib-del]').forEach(b => b.onclick = () => {
      const p = library[+b.dataset.libDel];
      if (!confirm('Delete “' + p.name + '” from library?')) return;
      library.splice(+b.dataset.libDel, 1);
      saveLibrary(); renderLibrary(); toast('Deleted “' + p.name + '”');
    });
  }

  /* ---------- export / import file ---------- */
  $('sp-export').onclick = () => {
    const slug = playlist.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'playlist';
    const blob = new Blob([JSON.stringify({ v: 1, name: playlist.name, entries: playlist.entries }, null, 2)],
      { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = slug + '.segment-playlist.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    toast('Exported ' + a.download);
  };
  $('sp-import-btn').onclick = () => $('sp-import-file').click();
  $('sp-import-file').onchange = async e => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    let pl = null;
    try { pl = validatePlaylist(JSON.parse(await file.text())); } catch (err) { pl = null; }
    if (!pl) return toast('Import failed — not a valid Playhook playlist');
    if (playlist.entries.length && !confirm('Import “' + pl.name + '”? It replaces the current playlist (Save first to keep it).')) return;
    loadPlaylist(pl, 'Imported');
  };

  /* ---------- share link / code ---------- */
  async function copyText(text, okMsg) {
    try { await navigator.clipboard.writeText(text); toast(okMsg); }
    catch (e) { prompt('Copy this:', text); }
  }
  $('sp-share-link').onclick = () => {
    if (!playlist.entries.length) return toast('Add some parts first, then share');
    copyText('https://www.youtube.com/#sp=' + encodeShare(playlist),
      'Share link copied — opens on YouTube, imports this playlist');
  };
  $('sp-share-code').onclick = () => {
    if (!playlist.entries.length) return toast('Add some parts first, then share');
    copyText(encodeShare(playlist), 'Share code copied');
  };
  $('sp-code-import').onclick = () => {
    const pl = decodeShare($('sp-code-input').value);
    if (!pl) return toast('That code is not a valid playlist');
    if (playlist.entries.length && !confirm('Import “' + pl.name + '”? It replaces the current playlist (Save first to keep it).')) return;
    $('sp-code-input').value = '';
    loadPlaylist(pl, 'Imported');
  };

  // Shared link opened on YouTube: #sp=<code> -> offer import, then clean the URL.
  (function checkShareLink() {
    const m = location.hash.match(/[#&]sp=([A-Za-z0-9_-]+)/);
    if (!m) return;
    const pl = decodeShare(m[1]);
    history.replaceState(null, '', location.pathname + location.search);
    if (!pl) return;
    panel.style.display = 'block';
    if (confirm('Import shared playlist “' + pl.name + '” (' + flattenPlaylist(pl).length +
        ' parts)? It replaces your current playlist — Save that first if you want to keep it.')) {
      loadPlaylist(pl, 'Imported shared playlist');
    }
  })();

  /* ---------- capture: drag bar (secondary) ---------- */
  function drawTrack() {
    const v = video(); if (!v || !v.duration) return;
    const d = v.duration;
    from = Math.max(0, Math.min(from, d - 1));
    to = Math.max(from + 1, Math.min(to, d));
    const pct = t => (t / d * 100) + '%';
    $('sp-sel').style.left = pct(from);
    $('sp-sel').style.width = ((to - from) / d * 100) + '%';
    $('sp-h-from').style.left = pct(from);
    $('sp-h-to').style.left = pct(to);
    $('sp-head').style.left = pct(v.currentTime);
    $('sp-from').textContent = fmt(from);
    $('sp-to').textContent = fmt(to);
    $('sp-cur').textContent = fmt(v.currentTime) + ' / ' + fmt(d);
  }

  function dragHandle(el, isFrom) {
    el.addEventListener('pointerdown', e => {
      e.preventDefault(); el.setPointerCapture(e.pointerId);
      const move = ev => {
        const v = video(); if (!v || !v.duration) return;
        const r = $('sp-track').getBoundingClientRect();
        const t = Math.max(0, Math.min(v.duration, (ev.clientX - r.left) / r.width * v.duration));
        if (isFrom) from = Math.min(t, to - 1); else to = Math.max(t, from + 1);
        v.currentTime = t;
        drawTrack();
      };
      const up = () => { el.removeEventListener('pointermove', move); el.removeEventListener('pointerup', up); };
      el.addEventListener('pointermove', move);
      el.addEventListener('pointerup', up);
    });
  }
  dragHandle($('sp-h-from'), true);
  dragHandle($('sp-h-to'), false);
  $('sp-track').addEventListener('click', e => {
    if (e.target.classList.contains('sp-handle')) return;
    const v = video(); if (!v || !v.duration) return;
    const r = $('sp-track').getBoundingClientRect();
    v.currentTime = (e.clientX - r.left) / r.width * v.duration;
  });

  /* ---------- capture: Set start / Set end ---------- */
  function renderSegments() {
    songSegments.sort((a, b) => a.start - b.start);
    $('sp-segments').innerHTML = songSegments.map((sg, i) =>
      `<div class="sp-segchip"><span>Part ${i + 1} · ${fmt(sg.start)} – ${fmt(sg.end)} <small>(${sg.end - sg.start}s)</small></span>
       <button class="sp-iconbtn" data-seg="${i}" title="Remove part">✕</button></div>`).join('');
    panel.querySelectorAll('[data-seg]').forEach(b => b.onclick = () => {
      songSegments.splice(+b.dataset.seg, 1); renderSegments();
    });
  }

  $('sp-set-start').onclick = () => {
    const v = video(); if (!v || !vid()) return;
    captureId = vid();
    pendingStart = Math.floor(v.currentTime); from = pendingStart;
    $('sp-pending').textContent = 'Start set at ' + fmt(pendingStart) + ' — set end when the part finishes.';
    drawTrack();
  };
  $('sp-set-end').onclick = () => {
    const v = video(); if (!v) return;
    if (pendingStart === null) return toast('Set start first');
    const endT = Math.floor(v.currentTime);
    if (endT <= pendingStart) return toast('End must be after start');
    songSegments.push({ start: pendingStart, end: endT });
    songSegments.sort((a, b) => a.start - b.start);
    to = endT; pendingStart = null;
    $('sp-pending').textContent = songSegments.length + ' part(s) captured, in song order. Capture more, or add to playlist.';
    renderSegments(); drawTrack();
  };

  $('sp-preview').onclick = () => {
    const v = video(); if (!v) return;
    clearInterval(previewTimer);
    if (!songSegments.length) { v.currentTime = from; v.play(); return; }
    const sorted = [...songSegments].sort((a, b) => a.start - b.start);
    let i = 0;
    const playSeg = () => {
      if (i >= sorted.length) return;
      v.currentTime = sorted[i].start; v.play();
      previewTimer = setInterval(() => {
        if (v.currentTime >= sorted[i].end) { clearInterval(previewTimer); i++; playSeg(); }
      }, 250);
    };
    playSeg();
  };

  $('sp-add').onclick = () => {
    const id = vid(); if (!id) return toast('Open a YouTube video first');
    if (!songSegments.length) songSegments.push({ start: Math.floor(from), end: Math.floor(to) });
    const title = document.title.replace(/ - YouTube$/, '');
    let group = playlist.entries.find(e => e.type === 'song' && e.id === id);
    if (!group) {
      group = { type: 'song', id, title, segments: [] };
      playlist.entries.push(group);
    }
    group.title = title;
    [...songSegments].sort((a, b) => a.start - b.start).forEach(sg => {
      const at = group.segments.findIndex(s => s.start > sg.start);
      if (at === -1) group.segments.push(sg); else group.segments.splice(at, 0, sg);
    });
    songSegments = []; pendingStart = null; captureId = null;
    renderSegments();
    $('sp-pending').textContent = 'Added inside its song folder. Open the next song and capture its parts.';
    save();
    toast('Added to “' + playlist.name + '”');
  };

  /* ---------- queue rendering ---------- */
  function render() {
    const flat = flatten();
    const total = flat.reduce((a, f) => a + (f.end - f.start), 0);
    const songs = playlist.entries.filter(e => e.type === 'song').length;
    $('sp-meta').textContent = flat.length
      ? songs + ' song(s) · ' + flat.length + ' part(s) · ' + fmt(total) + ' total'
      : 'No parts yet — capture your first favourite part below.';
    const active = playingQueue && idx >= 0 ? flat[idx] : null;
    const isActive = (ei, si) => active && active.entry === ei && active.seg === si;

    $('sp-list').innerHTML = playlist.entries.map((e, ei) => {
      const upDown = `
        <button class="sp-iconbtn" data-act="entry-up" data-e="${ei}" title="Move up — plays earlier">↑</button>
        <button class="sp-iconbtn" data-act="entry-down" data-e="${ei}" title="Move down">↓</button>`;
      if (e.type === 'segment') {
        return `<div class="sp-entry sp-standalone ${isActive(ei, -1) ? 'active' : ''}">
          <img src="https://i.ytimg.com/vi/${e.id}/mqdefault.jpg" alt="">
          <div class="sp-meta"><div class="sp-title">${esc(e.title)}</div>
            <small>Segment · ${fmt(e.start)} – ${fmt(e.end)} · ${e.end - e.start}s</small></div>
          ${upDown}
          <button class="sp-iconbtn" data-act="return" data-e="${ei}" title="Put back into its song folder">↩</button>
          <button class="sp-iconbtn" data-act="play" data-e="${ei}" data-s="-1" title="Play from here">▶</button>
          <button class="sp-iconbtn" data-act="entry-del" data-e="${ei}" title="Delete">✕</button>
        </div>`;
      }
      const segs = e.segments.map((sg, si) => `
        <div class="sp-segrow ${isActive(ei, si) ? 'active' : ''}">
          <span class="sp-segnum">${si + 1}</span>
          <span class="sp-meta">${fmt(sg.start)} – ${fmt(sg.end)} <small>· ${sg.end - sg.start}s</small></span>
          <button class="sp-iconbtn" data-act="seg-up" data-e="${ei}" data-s="${si}" title="Move up within song">↑</button>
          <button class="sp-iconbtn" data-act="seg-down" data-e="${ei}" data-s="${si}" title="Move down within song">↓</button>
          <button class="sp-iconbtn" data-act="move-out" data-e="${ei}" data-s="${si}" title="Take out of song folder — place anywhere in queue">⤴</button>
          <button class="sp-iconbtn" data-act="play" data-e="${ei}" data-s="${si}" title="Play from here">▶</button>
          <button class="sp-iconbtn" data-act="seg-del" data-e="${ei}" data-s="${si}" title="Delete part">✕</button>
        </div>`).join('');
      return `<div class="sp-entry">
        <div class="sp-songhead">
          <img src="https://i.ytimg.com/vi/${e.id}/mqdefault.jpg" alt="">
          <div class="sp-meta"><div class="sp-title">${esc(e.title)}</div>
            <small>${e.segments.length} part(s)</small></div>
          ${upDown}
          <button class="sp-iconbtn" data-act="entry-del" data-e="${ei}" title="Delete song + parts">✕</button>
        </div>
        <div class="sp-seglist">${segs}</div>
      </div>`;
    }).join('') || '<div class="sp-empty">Queue is empty.<br>Capture a part above and add it.</div>';

    panel.querySelectorAll('[data-act]').forEach(b => b.onclick = () => {
      const ei = +b.dataset.e, si = b.dataset.s !== undefined ? +b.dataset.s : -1;
      const entries = playlist.entries, entry = entries[ei];
      switch (b.dataset.act) {
        case 'entry-up': if (ei > 0) [entries[ei - 1], entries[ei]] = [entries[ei], entries[ei - 1]]; break;
        case 'entry-down': if (ei < entries.length - 1) [entries[ei + 1], entries[ei]] = [entries[ei], entries[ei + 1]]; break;
        case 'entry-del': entries.splice(ei, 1); break;
        case 'seg-up': if (si > 0) [entry.segments[si - 1], entry.segments[si]] = [entry.segments[si], entry.segments[si - 1]]; break;
        case 'seg-down': if (si < entry.segments.length - 1) [entry.segments[si + 1], entry.segments[si]] = [entry.segments[si], entry.segments[si + 1]]; break;
        case 'seg-del':
          entry.segments.splice(si, 1);
          if (!entry.segments.length) entries.splice(ei, 1);
          break;
        case 'move-out': {
          const [sg] = entry.segments.splice(si, 1);
          const standalone = { type: 'segment', id: entry.id, title: entry.title, start: sg.start, end: sg.end };
          if (!entry.segments.length) entries.splice(ei, 1, standalone);
          else entries.splice(ei + 1, 0, standalone);
          break;
        }
        case 'return': {
          const group = entries.find(x => x.type === 'song' && x.id === entry.id);
          if (group) {
            const at = group.segments.findIndex(s => s.start > entry.start);
            const sg = { start: entry.start, end: entry.end };
            if (at === -1) group.segments.push(sg); else group.segments.splice(at, 0, sg);
            entries.splice(ei, 1);
          } else {
            entries[ei] = { type: 'song', id: entry.id, title: entry.title, segments: [{ start: entry.start, end: entry.end }] };
          }
          break;
        }
        case 'play': {
          const flatIdx = flatten().findIndex(f => f.entry === ei && f.seg === si);
          playingQueue = true; paused = false;
          playAt(flatIdx);
          return;
        }
      }
      save();
    });
    renderLibrary();
    updateTransport();
  }

  /* ---------- playback + transport ---------- */
  function updateTransport() {
    const flat = flatten();
    const cur = playingQueue && idx >= 0 ? flat[idx] : null;
    $('sp-playpause').textContent = (playingQueue && !paused) ? '⏸' : '▶';
    $('sp-now').textContent = cur
      ? (paused ? 'Paused · ' : '') + cur.title + '  ' + fmt(cur.start) + '–' + fmt(cur.end) +
        '  (' + (idx + 1) + '/' + flat.length + ')'
      : 'Queue ready — top plays first';
  }

  function playAt(i) {
    const flat = flatten();
    if (!flat.length) return;
    idx = ((i % flat.length) + flat.length) % flat.length;
    const it = flat[idx];
    playingQueue = true; paused = false;
    clearInterval(previewTimer);
    render();
    if (vid() !== it.id) {
      sessionStorage.setItem('sp-resume', JSON.stringify({ idx, at: Date.now() }));
      location.href = 'https://www.youtube.com/watch?v=' + it.id + '&t=' + it.start + 's';
      return;
    }
    const v = video();
    if (v) { v.currentTime = it.start; v.play(); }
    updateTransport();
  }

  $('sp-playpause').onclick = () => {
    const flat = flatten();
    if (!flat.length) return toast('Queue is empty — capture some parts first');
    const v = video();
    if (!playingQueue || idx < 0) { playAt(0); return; }
    if (paused) { paused = false; if (v) v.play(); }
    else { paused = true; if (v) v.pause(); }
    updateTransport();
  };
  $('sp-next').onclick = () => { if (flatten().length) playAt(idx < 0 ? 0 : idx + 1); };
  $('sp-prev').onclick = () => {
    const flat = flatten(); if (!flat.length) return;
    const v = video(), cur = idx >= 0 ? flat[idx] : null;
    if (cur && v && vid() === cur.id && v.currentTime - cur.start > 3) playAt(idx);
    else playAt(idx <= 0 ? 0 : idx - 1);
  };
  $('sp-stop').onclick = () => {
    playingQueue = false; paused = false; idx = -1;
    const v = video(); if (v) v.pause();
    render();
  };

  setInterval(() => {
    drawTrack();
    if (captureId && vid() && vid() !== captureId) {
      captureId = null; pendingStart = null; songSegments = [];
      renderSegments();
      $('sp-pending').textContent = 'New video — capture its parts with Set start / Set end.';
    }
    if (!playingQueue || paused || idx < 0) return;
    const it = flatten()[idx], v = video();
    if (it && v && vid() === it.id && v.currentTime >= it.end) playAt(idx + 1);
  }, 350);

  try {
    const r = JSON.parse(sessionStorage.getItem('sp-resume') || 'null');
    if (r && Date.now() - r.at < 30000) {
      sessionStorage.removeItem('sp-resume');
      panel.style.display = 'block';
      const tryResume = (n) => {
        const v = video();
        if (v && v.readyState >= 1) playAt(r.idx);
        else if (n > 0) setTimeout(() => tryResume(n - 1), 500);
      };
      setTimeout(() => tryResume(10), 800);
    }
  } catch (e) {}

  render();
})();
