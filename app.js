'use strict';
(() => {
  const $ = (s) => document.querySelector(s);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const lc = (s) => String(s || '').toLowerCase();
  const BATCH = 24;

  const NATURES = {
    Lonely: ['atk', 'def'], Brave: ['atk', 'spe'], Adamant: ['atk', 'spa'], Naughty: ['atk', 'spd'],
    Bold: ['def', 'atk'], Relaxed: ['def', 'spe'], Impish: ['def', 'spa'], Lax: ['def', 'spd'],
    Timid: ['spe', 'atk'], Hasty: ['spe', 'def'], Jolly: ['spe', 'spa'], Naive: ['spe', 'spd'],
    Modest: ['spa', 'atk'], Mild: ['spa', 'def'], Quiet: ['spa', 'spe'], Rash: ['spa', 'spd'],
    Calm: ['spd', 'atk'], Gentle: ['spd', 'def'], Sassy: ['spd', 'spe'], Careful: ['spd', 'spa'],
  };
  const STATS = [['hp', 'HP'], ['atk', 'Atk'], ['def', 'Def'], ['spa', 'SpA'], ['spd', 'SpD'], ['spe', 'Spe']];
  const KIND_LABEL = { mon: 'Pokémon', item: 'Item', move: 'Move', ability: 'Ability', player: 'Player', event: 'Event' };

  let INDEX = null, TEAMS = [], SPRITES = {}, bound = false;
  const regCache = new Map(); // key → Promise<indexed reg data>
  let view = [], shown = 0, io = null;
  const state = { r: '', q: '', f: [], sort: 'new', t: new Set() };
  const suggestMap = new Map(); // "Pokémon: X" → {k, v}

  // ---------- load ----------
  const fail = (e) => { $('#list').innerHTML = `<div class="empty">Couldn't load data: ${esc(e.message)}</div>`; };
  fetch('data/index.json').then((r) => r.json()).then(init).catch(fail);

  function init(idx) {
    INDEX = idx;
    $('#reg').innerHTML = idx.regs.map((r) => `<option value="${esc(r.key)}">${esc(r.name)} (${r.count})</option>`).join('');
    readHash();
    syncControls();
    loadReg(state.r);
  }

  function loadReg(key) {
    if (!regCache.has(key)) {
      regCache.set(key, fetch(`data/regs/${encodeURIComponent(key)}.json`)
        .then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); })
        .then((d) => { d.teams.forEach(index); return d; })
        .catch((e) => { regCache.delete(key); throw e; }));
    }
    $('#count').textContent = 'Loading…';
    return regCache.get(key).then((d) => {
      if (state.r !== key) return; // switched again while loading
      TEAMS = d.teams; SPRITES = d.sprites || {};
      document.title = `${d.name} · VGCPastes Team Explorer`;
      const u = new Date(d.updated);
      $('#updated').textContent = `${d.name} data last changed ${u.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}`;
      if (d.sheet) $('#sheet-link').href = d.sheet;
      buildSuggestions();
      renderChips();
      apply();
      if (!bound) { bind(); bound = true; }
    }).catch(fail);
  }

  function switchReg(key) {
    if (key === state.r) return;
    state.r = key; $('#reg').value = key;
    writeHash();
    loadReg(key);
  }

  function index(t) {
    const mons = new Set(), items = new Set(), moves = new Set(), abil = new Set();
    for (const m of t.mons) mons.add(lc(m));
    for (const s of t.sets) {
      mons.add(lc(s.species)); if (s.item) items.add(lc(s.item)); if (s.ability) abil.add(lc(s.ability));
      for (const mv of s.moves) moves.add(lc(mv));
    }
    for (const i of t.items) items.add(lc(i));
    t._ix = { mon: mons, item: items, move: moves, ability: abil };
    t._hay = lc([t.id, t.title, t.player, t.owner, t.event, t.rank, t.pasteTitle, t.pasteAuthor, t.replicaCode,
      ...mons, ...items, ...moves, ...abil, t.tweet?.text, t.tweet?.handle, ...t.videos.map((v) => v.title + ' ' + v.channel)].join(' \u0001 '));
    t._ts = t.date ? Date.parse(t.date) : 0;
    // Sprite per set: show the Mega forme when it holds its stone.
    for (const s of t.sets) {
      const mega = /ite( [XYZ])?$/.test(s.item) && t.mons.find((m) => m.startsWith(s.species + '-Mega'));
      s._disp = mega || s.species;
    }
    return t;
  }

  function buildSuggestions() {
    const count = { mon: new Map(), item: new Map(), move: new Map(), ability: new Map(), player: new Map(), event: new Map() };
    const inc = (k, v) => v && count[k].set(v, (count[k].get(v) || 0) + 1);
    for (const t of TEAMS) {
      t.mons.forEach((m) => inc('mon', m));
      t.sets.forEach((s) => { if (!t.mons.includes(s.species)) inc('mon', s.species); inc('ability', s.ability); s.moves.forEach((m) => inc('move', m)); });
      new Set(t.items).forEach((i) => inc('item', i));
      inc('player', t.owner || t.player); inc('event', t.event);
    }
    const opts = [];
    suggestMap.clear();
    for (const k of ['mon', 'item', 'move', 'ability', 'player', 'event']) {
      for (const [v, n] of [...count[k]].sort((a, b) => b[1] - a[1])) {
        const key = `${KIND_LABEL[k]}: ${v}`;
        suggestMap.set(lc(key), { k, v });
        opts.push(`<option value="${esc(key)}">${n} team${n > 1 ? 's' : ''}</option>`);
      }
    }
    $('#suggest').innerHTML = opts.join('');
  }

  // ---------- state <-> URL ----------
  function readHash() {
    const p = new URLSearchParams(location.hash.slice(1));
    const r = p.get('r');
    state.r = INDEX.regs.some((x) => x.key === r) ? r : INDEX.regs[0].key;
    state.q = p.get('q') || '';
    state.sort = p.get('s') || 'new';
    state.t = new Set((p.get('t') || '').split(',').filter(Boolean));
    state.f = (p.get('f') || '').split('|').filter(Boolean).map((x) => {
      const ex = x.startsWith('!'); if (ex) x = x.slice(1);
      const i = x.indexOf(':'); return { k: x.slice(0, i), v: x.slice(i + 1), ex };
    }).filter((f) => KIND_LABEL[f.k] && f.v);
  }
  function writeHash() {
    const p = new URLSearchParams();
    if (state.r !== INDEX.regs[0].key) p.set('r', state.r);
    if (state.q) p.set('q', state.q);
    if (state.f.length) p.set('f', state.f.map((f) => (f.ex ? '!' : '') + f.k + ':' + f.v).join('|'));
    if (state.sort !== 'new') p.set('s', state.sort);
    if (state.t.size) p.set('t', [...state.t].join(','));
    const h = p.toString();
    history.replaceState(null, '', h ? '#' + h : location.pathname + location.search);
  }
  function syncControls() {
    $('#reg').value = state.r;
    $('#q').value = state.q;
    $('#sort').value = state.sort;
    for (const k of ['result', 'replica', 'owner', 'video']) $('#f-' + k).checked = state.t.has(k);
    renderChips();
  }

  // ---------- filtering ----------
  function matchFilter(t, f) {
    let hit;
    if (f.k === 'player') hit = lc(t.owner) === lc(f.v) || lc(t.player) === lc(f.v);
    else if (f.k === 'event') hit = lc(t.event) === lc(f.v);
    else hit = t._ix[f.k].has(lc(f.v));
    return f.ex ? !hit : hit;
  }
  function apply() {
    const toks = lc(state.q).split(/\s+/).filter(Boolean);
    const T = state.t;
    view = TEAMS.filter((t) => {
      if (T.has('result') && !t.rank && !t.event) return false;
      if (T.has('replica') && !t.replicaCode) return false;
      if (T.has('owner') && !/owner/i.test(t.pasteKind)) return false;
      if (T.has('video') && !t.videos.length) return false;
      for (const f of state.f) if (!matchFilter(t, f)) return false;
      for (const k of toks) if (!t._hay.includes(k)) return false;
      return true;
    });
    const by = {
      new: (a, b) => b._ts - a._ts || b.n - a.n,
      old: (a, b) => a._ts - b._ts || a.n - b.n,
      rank: (a, b) => (a.rankN ?? 1e9) - (b.rankN ?? 1e9) || (b.event ? 1 : 0) - (a.event ? 1 : 0) || b._ts - a._ts || b.n - a.n,
      likes: (a, b) => (b.tweet?.likes || 0) - (a.tweet?.likes || 0) || b.n - a.n,
      player: (a, b) => lc(a.owner || a.player).localeCompare(lc(b.owner || b.player)) || b.n - a.n,
    }[state.sort] || ((a, b) => b.n - a.n);
    view.sort(by);
    $('#count').textContent = view.length === TEAMS.length ? `${TEAMS.length} teams` : `${view.length} of ${TEAMS.length} teams`;
    shown = 0;
    $('#list').innerHTML = view.length ? '' : '<div class="empty">No teams match. Try removing a filter.</div>';
    renderMore();
    if (io) { io.unobserve($('#more')); io.observe($('#more')); }
    renderUsage();
    writeHash();
  }

  // ---------- rendering ----------
  const spr = (name, cls = '') => {
    const u = SPRITES[name];
    return u ? `<img class="${cls}" src="${esc(u)}" alt="${esc(name)}" loading="lazy" decoding="async" width="96" height="96">`
      : `<span class="${cls} noimg">${esc(name)}</span>`;
  };

  function renderMore() {
    if (shown >= view.length) return;
    const end = Math.min(view.length, shown + BATCH);
    let html = '';
    for (let i = shown; i < end; i++) html += cardHTML(view[i]);
    $('#list').insertAdjacentHTML('beforeend', html);
    shown = end;
  }

  function rankBadge(t) {
    if (!t.rank && !t.event) return '';
    const cls = t.rankN === 1 ? 'r1' : t.rankN === 2 ? 'r2' : t.rank ? 'rk' : '';
    return `<span class="badge ${cls}">${esc([t.rank, t.event].filter(Boolean).join(' · '))}</span>`;
  }

  function cardHTML(t) {
    const itemsBySpecies = {};
    t.sets.forEach((s) => { itemsBySpecies[s._disp] = s.item; itemsBySpecies[s.species] ??= s.item; });
    const mons = (t.mons.length ? t.mons : t.sets.map((s) => s._disp)).map((m) => {
      const it = itemsBySpecies[m] || itemsBySpecies[m.replace(/-Mega.*$/, '')] || '';
      return `<button class="mon" data-f="mon" data-v="${esc(m)}" title="Filter by ${esc(m)}">${spr(m)}<span class="n">${esc(m)}</span><span class="it">${esc(it)}</span></button>`;
    }).join('');
    const date = t.date ? new Date(t.date + 'T00:00:00Z').toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }) : '';
    const who = t.owner && lc(t.owner) !== lc(t.player) ? `${esc(t.player)} <span>(@${esc(t.owner)})</span>` : esc(t.player || t.owner);
    return `<article class="team" data-id="${esc(t.id)}">
  <div class="head">
    <div>
      <div class="title"><span class="id">${esc(t.id)}</span>${esc(t.title)}</div>
      <div class="meta"><a href="#" data-f="player" data-v="${esc(t.owner || t.player)}">${who}</a>${date ? `<span>${date}</span>` : ''}${rankBadge(t)}${t.tweet?.likes ? `<span title="Likes on source post">♥ ${t.tweet.likes.toLocaleString()}</span>` : ''}</div>
    </div>
    <div class="right">${t.replicaCode ? `<button class="code" data-copy="${esc(t.replicaCode)}" title="Copy replica code">${esc(t.replicaCode)}</button>` : ''}</div>
  </div>
  <div class="mons">${mons}</div>
  <div class="foot">
    <button class="toggle" data-act="sheet" aria-expanded="false">▸ Team sheet</button>
    <button class="toggle" data-act="copy">Copy paste</button>
    ${t.pasteUrl ? `<a class="lnk" href="${esc(t.pasteUrl)}" target="_blank" rel="noopener">pokepast.es ↗</a>` : ''}
    ${t.links.map((u) => `<a class="lnk" href="${esc(u)}" target="_blank" rel="noopener">${esc(host(u))} ↗</a>`).join('')}
  </div>
</article>`;
  }

  const host = (u) => { try { const h = new URL(u).hostname.replace(/^www\./, ''); return h === 'x.com' || h === 'twitter.com' ? 'X post' : h === 'youtu.be' || h === 'youtube.com' ? 'YouTube' : h; } catch { return 'link'; } };

  function natureHTML(n) {
    const nat = NATURES[n];
    if (!nat) return n ? `${esc(n)}` : '';
    const lab = Object.fromEntries(STATS);
    return `${esc(n)} <span class="nat"><span class="up">+${lab[nat[0]]}</span> <span class="dn">−${lab[nat[1]]}</span></span>`;
  }

  function setHTML(s) {
    s.evs ||= {};
    const total = Object.values(s.evs).reduce((a, b) => a + b, 0);
    // Champions uses Stat Points (≤32 per stat, 66 total); older formats use EVs.
    const max = total > 66 ? 252 : 32;
    const bars = STATS.map(([k, L]) => {
      const v = s.evs[k] || 0;
      return `<span>${L}</span><span class="t"><i style="width:${Math.min(100, (v / max) * 100)}%;background:var(--${k})"></i></span><span class="v">${v || ''}</span>`;
    }).join('');
    return `<div class="set">
  ${spr(s._disp, 'sp')}
  <h3>${s.nickname ? `${esc(s.nickname)} <small>(${esc(s.species)})</small>` : esc(s.species)}${s.gender ? ` <small>${s.gender === 'M' ? '♂' : '♀'}</small>` : ''}</h3>
  <div class="ab">@ <b data-f="item" data-v="${esc(s.item)}">${esc(s.item || '—')}</b><br><b data-f="ability" data-v="${esc(s.ability)}">${esc(s.ability)}</b> · ${natureHTML(s.nature)}${s.tera ? ` · Tera ${esc(s.tera)}` : ''}</div>
  <ul>${s.moves.map((m) => `<li data-f="move" data-v="${esc(m)}" title="Filter by ${esc(m)}">${esc(m)}</li>`).join('')}</ul>
  ${total ? `<div class="sps" title="${max === 32 ? `Stat Points (${total}/66)` : `EVs (${total}/510)`}">${bars}</div>` : ''}
</div>`;
  }

  function linkify(s) {
    return esc(s).replace(/https?:\/\/[^\s<]+/g, (u) => `<a href="${u}" target="_blank" rel="noopener">${u.replace(/^https?:\/\/(www\.)?/, '')}</a>`);
  }

  function sheetHTML(t) {
    const extras = [];
    if (t.tweet) {
      extras.push(`<div class="box"><h4>Source post · @${esc(t.tweet.handle)}${t.tweet.date ? ' · ' + esc(new Date(t.tweet.date).toLocaleDateString()) : ''}</h4>
        <div class="tw">${linkify(t.tweet.text)}</div>
        ${t.tweet.photos?.length ? `<div class="photos">${t.tweet.photos.map((p) => `<a href="${esc(p)}?name=large" target="_blank" rel="noopener"><img src="${esc(p)}?name=small" alt="Team image" loading="lazy"></a>`).join('')}</div>` : ''}
      </div>`);
    }
    const info = [];
    if (t.pasteTitle) info.push(`<div><b>Paste:</b> ${esc(t.pasteTitle)}${t.pasteAuthor ? ` by ${esc(t.pasteAuthor)}` : ''}</div>`);
    if (t.pasteNotes) info.push(`<div class="tw">${linkify(t.pasteNotes)}</div>`);
    info.push(`<div><b>Paste type:</b> ${esc(t.pasteKind || '—')} · <b>Spreads:</b> ${t.hasEVs ? 'included' : 'not included'}</div>`);
    for (const v of t.videos) info.push(`<div>▶ <a href="${esc(v.url)}" target="_blank" rel="noopener">${esc(v.title || 'Video')}</a>${v.channel ? ` <span style="color:var(--dim)">· ${esc(v.channel)}</span>` : ''}</div>`);
    extras.push(`<div class="box"><h4>Details</h4>${info.join('')}
      <details style="margin-top:8px"><summary>Showdown export</summary><pre class="export">${esc(exportText(t))}</pre></details></div>`);
    return `<div class="sheet"><div class="sets">${t.sets.map(setHTML).join('') || '<div class="empty">Paste unavailable.</div>'}</div><div class="extras">${extras.join('')}</div></div>`;
  }

  function exportText(t) {
    return t.sets.map((s) => {
      const L = [];
      let name = s.nickname ? `${s.nickname} (${s.species})` : s.species;
      if (s.gender) name += ` (${s.gender})`;
      L.push(s.item ? `${name} @ ${s.item}` : name);
      if (s.ability) L.push(`Ability: ${s.ability}`);
      L.push(`Level: ${s.level || 50}`);
      const ev = STATS.filter(([k]) => s.evs?.[k]).map(([k, n]) => `${s.evs[k]} ${n}`).join(' / ');
      if (ev) L.push(`EVs: ${ev}`);
      if (s.tera) L.push(`Tera Type: ${s.tera}`);
      if (s.nature) L.push(`${s.nature} Nature`);
      if (s.ivs) { const iv = STATS.filter(([k]) => s.ivs[k] !== undefined).map(([k, n]) => `${s.ivs[k]} ${n}`).join(' / '); if (iv) L.push(`IVs: ${iv}`); }
      for (const m of s.moves) L.push(`- ${m}`);
      return L.join('\n');
    }).join('\n\n');
  }

  function renderUsage() {
    if (!$('#usage').open) { $('#usage-list').dataset.stale = '1'; return; }
    const c = new Map();
    for (const t of view) for (const m of new Set(t.mons)) c.set(m, (c.get(m) || 0) + 1);
    const top = [...c].sort((a, b) => b[1] - a[1]).slice(0, 60);
    const n = view.length || 1;
    $('#usage-list').innerHTML = top.map(([m, k]) => {
      const pc = (k / n) * 100;
      return `<button class="use" data-f="mon" data-v="${esc(m)}">${spr(m)}<span class="nm">${esc(m)}</span><span class="pc">${pc.toFixed(pc < 10 ? 1 : 0)}%</span><span class="b" style="width:${pc}%"></span></button>`;
    }).join('');
    delete $('#usage-list').dataset.stale;
  }

  function renderChips() {
    $('#chips').innerHTML = state.f.map((f, i) => `<span class="chip${f.ex ? ' ex' : ''}" data-i="${i}" title="Click to ${f.ex ? 'include' : 'exclude'}">
      ${f.k === 'mon' && SPRITES[f.v] ? `<img src="${esc(SPRITES[f.v])}" alt="">` : `<span class="k">${KIND_LABEL[f.k]}</span>`}
      <span>${esc(f.v)}</span><button data-rm="${i}" aria-label="Remove filter">×</button></span>`).join('');
  }

  function addFilter(k, v) {
    if (!v) return;
    if (!state.f.some((f) => f.k === k && lc(f.v) === lc(v))) state.f.push({ k, v, ex: false });
    renderChips(); apply();
    window.scrollTo({ top: 0 });
    toast(`Filter: ${KIND_LABEL[k]} ${v}`);
  }

  // ---------- interaction ----------
  let toastT;
  function toast(msg) {
    const el = $('#toast'); el.textContent = msg; el.classList.add('on');
    clearTimeout(toastT); toastT = setTimeout(() => el.classList.remove('on'), 1400);
  }
  async function copy(text, label) {
    try { await navigator.clipboard.writeText(text); }
    catch { const ta = document.createElement('textarea'); ta.value = text; document.body.append(ta); ta.select(); document.execCommand('copy'); ta.remove(); }
    toast(`Copied ${label}`);
  }

  function toggleSheet(card, open) {
    const t = TEAMS.find((x) => x.id === card.dataset.id);
    let sheet = card.querySelector('.sheet');
    open ??= !card.classList.contains('open');
    if (open && !sheet) { card.insertAdjacentHTML('beforeend', sheetHTML(t)); sheet = card.querySelector('.sheet'); }
    if (sheet) sheet.hidden = !open;
    card.classList.toggle('open', open);
    const b = card.querySelector('[data-act="sheet"]');
    b.textContent = open ? '▾ Hide sheet' : '▸ Team sheet';
    b.setAttribute('aria-expanded', open);
  }

  function bind() {
    let qT;
    $('#q').addEventListener('input', (e) => {
      const hit = suggestMap.get(lc(e.target.value.trim()));
      if (hit) { e.target.value = ''; state.q = ''; addFilter(hit.k, hit.v); return; }
      clearTimeout(qT);
      qT = setTimeout(() => { state.q = e.target.value.trim(); apply(); }, 60);
    });
    $('#q').addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.target.value = ''; state.q = ''; apply(); } });
    document.addEventListener('keydown', (e) => {
      if (e.key === '/' && document.activeElement !== $('#q') && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName)) { e.preventDefault(); $('#q').focus(); }
    });
    $('#sort').addEventListener('change', (e) => { state.sort = e.target.value; apply(); });
    for (const k of ['result', 'replica', 'owner', 'video']) {
      $('#f-' + k).addEventListener('change', (e) => { e.target.checked ? state.t.add(k) : state.t.delete(k); apply(); });
    }
    $('#reset').addEventListener('click', () => { state.q = ''; state.f = []; state.t.clear(); state.sort = 'new'; syncControls(); apply(); });
    $('#expand-all').addEventListener('click', (e) => {
      const cards = [...document.querySelectorAll('.team')];
      const open = !cards.every((c) => c.classList.contains('open'));
      cards.forEach((c) => toggleSheet(c, open));
      e.target.textContent = open ? 'Collapse all' : 'Expand all';
    });
    $('#chips').addEventListener('click', (e) => {
      const rm = e.target.closest('[data-rm]');
      if (rm) { state.f.splice(+rm.dataset.rm, 1); renderChips(); apply(); return; }
      const chip = e.target.closest('.chip');
      if (chip) { const f = state.f[+chip.dataset.i]; f.ex = !f.ex; renderChips(); apply(); }
    });
    $('#usage').addEventListener('toggle', () => { if ($('#usage').open && $('#usage-list').dataset.stale !== undefined) renderUsage(); });
    document.addEventListener('click', (e) => {
      const f = e.target.closest('[data-f]');
      if (f && f.dataset.v) { e.preventDefault(); addFilter(f.dataset.f, f.dataset.v); return; }
      const cp = e.target.closest('[data-copy]');
      if (cp) { copy(cp.dataset.copy, 'replica code'); return; }
      const act = e.target.closest('[data-act]');
      if (!act) return;
      const card = act.closest('.team');
      if (act.dataset.act === 'sheet') toggleSheet(card);
      else if (act.dataset.act === 'copy') copy(exportText(TEAMS.find((x) => x.id === card.dataset.id)), 'Showdown paste');
    });
    io = new IntersectionObserver((es) => { if (es[0].isIntersecting) renderMore(); }, { rootMargin: '1200px' });
    io.observe($('#more'));
    $('#reg').addEventListener('change', (e) => switchReg(e.target.value));
    window.addEventListener('hashchange', () => {
      const prev = state.r; readHash(); syncControls();
      if (state.r !== prev) loadReg(state.r); else apply();
    });
  }
})();
