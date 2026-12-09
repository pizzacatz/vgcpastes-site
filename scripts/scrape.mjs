#!/usr/bin/env node
// Scrapes every regulation tab of the VGCPastes repository sheet plus every
// linked source (pokepast.es pastes, X/Twitter posts, YouTube videos) into
// data/index.json + data/regs/<key>.json. Tabs are discovered automatically:
// any tab with the repository layout (a "Team ID" + "Pokepaste" header) is
// included, except the "Featured Teams" tabs, which duplicate rows. Pastes, tweets, videos and sprite lookups are cached in
// data/cache.json so daily runs only fetch what is new.
//
// Zero dependencies — needs Node 18+ (global fetch).

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = join(ROOT, 'data');
const REGS_DIR = join(DATA_DIR, 'regs');
const INDEX = join(DATA_DIR, 'index.json');
const CACHE = join(DATA_DIR, 'cache.json');

const SHEET_ID = process.env.SHEET_ID || '1axlwmzPA49rYkqXh7zHvAtSP-TKbM0ijGYBPRflLSWw';
// Optional regex: only scrape tabs whose name matches (e.g. TABS="Champions").
const TABS = process.env.TABS ? new RegExp(process.env.TABS, 'i') : null;
const SKIP_TABS = /featured/i;
const sheetCSV = (gid) => `https://docs.google.com/spreadsheets/d/${SHEET_ID}/gviz/tq?tqx=out:csv&gid=${gid}`;
const sheetURL = (gid) => `https://docs.google.com/spreadsheets/d/${SHEET_ID}/edit#gid=${gid}`;
const SPRITE_BASE = 'https://play.pokemonshowdown.com/sprites';
const UA = 'champions-md-teams scraper (+https://github.com)';
const CONCURRENCY = 8;
// Re-check sources that failed (or missing sprites) after this long.
const RETRY_MS = 3 * 24 * 3600 * 1000;

// ---------- helpers ----------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchRetry(url, opts = {}, tries = 3) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, {
        ...opts,
        headers: { 'user-agent': UA, ...(opts.headers || {}) },
        signal: AbortSignal.timeout(20000),
      });
      if (res.status === 429 || res.status >= 500) throw new Error(`HTTP ${res.status}`);
      return res;
    } catch (e) {
      lastErr = e;
      await sleep(800 * (i + 1));
    }
  }
  throw lastErr;
}

async function pool(items, fn, n = CONCURRENCY) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (i < items.length) {
        const k = i++;
        out[k] = await fn(items[k], k);
      }
    }),
  );
  return out;
}

// RFC4180 CSV parser (handles quoted newlines / escaped quotes).
function parseCSV(text) {
  const rows = [];
  let row = [], field = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else q = false;
      } else field += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else if (c !== '\r') field += c;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  return rows;
}

const clean = (s) => (s ?? '').replace(/\s+/g, ' ').trim();
const dash = (s) => { const v = clean(s); return v === '-' || v === '' ? '' : v; };
const toID = (s) => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
function parseDate(s) {
  const m = clean(s).match(/^(\d{1,2})\s+([A-Za-z]{3})[a-z]*\.?\s+(\d{4})$/);
  if (m && MONTHS[m[2].toLowerCase()] !== undefined) {
    const d = new Date(Date.UTC(+m[3], MONTHS[m[2].toLowerCase()], +m[1]));
    return d.toISOString().slice(0, 10);
  }
  const t = Date.parse(s);
  return Number.isNaN(t) ? '' : new Date(t).toISOString().slice(0, 10);
}

// Lower = better placement. Unranked → null.
function rankValue(r) {
  const s = clean(r).toLowerCase();
  if (!s) return null;
  if (/champion|winner|^1st/.test(s)) return 1;
  if (/runner|finalist|^2nd/.test(s)) return 2;
  const n = s.match(/(\d+)/);
  if (n) return /peak/.test(s) ? 100 + +n[1] : +n[1];
  return 999;
}

// ---------- Showdown / pokepaste parsing ----------

const STAT_KEYS = { hp: 'hp', atk: 'atk', def: 'def', spa: 'spa', spd: 'spd', spe: 'spe' };

function parseStats(s) {
  const out = {};
  for (const part of s.split('/')) {
    const m = part.trim().match(/^(\d+)\s+(\w+)/);
    if (m && STAT_KEYS[m[2].toLowerCase()]) out[STAT_KEYS[m[2].toLowerCase()]] = +m[1];
  }
  return out;
}

export function parsePaste(text) {
  const sets = [];
  const blocks = text.replace(/\r/g, '').split(/\n\s*\n/).map((b) => b.trim()).filter(Boolean);
  for (const block of blocks) {
    const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
    if (!lines.length) continue;
    const set = { species: '', nickname: '', gender: '', item: '', ability: '', level: 50, nature: '', evs: {}, ivs: {}, moves: [] };
    let first = lines[0];
    const at = first.lastIndexOf(' @ ');
    if (at >= 0) { set.item = first.slice(at + 3).trim(); first = first.slice(0, at).trim(); }
    const g = first.match(/\s\((M|F)\)$/);
    if (g) { set.gender = g[1]; first = first.slice(0, g.index).trim(); }
    const nick = first.match(/^(.*?)\s\(([^()]+)\)$/);
    if (nick) { set.nickname = nick[1].trim(); set.species = nick[2].trim(); } else set.species = first;
    for (const line of lines.slice(1)) {
      let m;
      if (line.startsWith('-')) set.moves.push(line.replace(/^-\s*/, '').trim());
      else if ((m = line.match(/^Ability:\s*(.+)$/i))) set.ability = m[1].trim();
      else if ((m = line.match(/^Level:\s*(\d+)/i))) set.level = +m[1];
      else if ((m = line.match(/^EVs:\s*(.+)$/i))) set.evs = parseStats(m[1]);
      else if ((m = line.match(/^IVs:\s*(.+)$/i))) set.ivs = parseStats(m[1]);
      else if ((m = line.match(/^(\w+)\s+Nature/i))) set.nature = m[1];
      else if ((m = line.match(/^Tera Type:\s*(.+)$/i))) set.tera = m[1].trim();
    }
    if (!set.species || (!set.moves.length && !set.ability)) continue;
    if (!Object.keys(set.ivs).length) delete set.ivs;
    sets.push(set);
  }
  return sets;
}

// ---------- source fetchers (cached) ----------

function pasteId(url) {
  const m = (url || '').match(/pokepast\.es\/([0-9a-f]+)/i);
  return m ? m[1].toLowerCase() : '';
}

async function getPaste(id, cache) {
  const hit = cache.pastes[id];
  if (hit && (hit.ok || Date.now() - hit.at < RETRY_MS)) return hit;
  try {
    const res = await fetchRetry(`https://pokepast.es/${id}/json`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const j = await res.json();
    cache.pastes[id] = { ok: true, at: Date.now(), title: clean(j.title), author: clean(j.author), notes: (j.notes || '').trim(), paste: (j.paste || '').replace(/\r/g, '').replace(/[ \t]+\n/g, '\n').trim() };
  } catch (e) {
    console.warn(`paste ${id}: ${e.message}`);
    cache.pastes[id] = hit?.ok ? hit : { ok: false, at: Date.now() };
  }
  return cache.pastes[id];
}

function tweetId(url) {
  const m = (url || '').match(/(?:x|twitter)\.com\/[^/]+\/status(?:es)?\/(\d+)/i);
  return m ? m[1] : '';
}

// Same token scheme the embed widget uses.
const tweetToken = (id) => ((Number(id) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, '');

async function getTweet(id, cache) {
  const hit = cache.tweets[id];
  if (hit && (hit.ok || Date.now() - hit.at < RETRY_MS)) return hit;
  try {
    const res = await fetchRetry(`https://cdn.syndication.twimg.com/tweet-result?id=${id}&lang=en&token=${tweetToken(id)}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const t = await res.json();
    if (!t || !t.id_str) throw new Error('empty');
    let text = t.text || '';
    // Expand t.co links and drop trailing media links.
    for (const u of t.entities?.urls || []) text = text.split(u.url).join(u.expanded_url);
    for (const u of t.entities?.media || []) text = text.split(u.url).join('');
    const photos = (t.photos || []).map((p) => p.url).filter(Boolean);
    if (!photos.length) for (const m of t.mediaDetails || []) if (m.media_url_https) photos.push(m.media_url_https);
    cache.tweets[id] = {
      ok: true, at: Date.now(),
      text: text.trim(), date: t.created_at || '', likes: t.favorite_count || 0,
      name: t.user?.name || '', handle: t.user?.screen_name || '',
      photos: photos.slice(0, 4),
    };
  } catch (e) {
    console.warn(`tweet ${id}: ${e.message}`);
    cache.tweets[id] = hit?.ok ? hit : { ok: false, at: Date.now() };
  }
  return cache.tweets[id];
}

function youtubeId(url) {
  const m = (url || '').match(/(?:youtu\.be\/|youtube\.com\/(?:watch\?(?:.*&)?v=|live\/|shorts\/|embed\/))([\w-]{11})/i);
  return m ? m[1] : '';
}

async function getVideo(id, cache) {
  const hit = cache.videos[id];
  if (hit && (hit.ok || Date.now() - hit.at < RETRY_MS)) return hit;
  try {
    const res = await fetchRetry(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent('https://www.youtube.com/watch?v=' + id)}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const j = await res.json();
    cache.videos[id] = { ok: true, at: Date.now(), title: clean(j.title), channel: clean(j.author_name) };
  } catch (e) {
    console.warn(`video ${id}: ${e.message}`);
    cache.videos[id] = hit?.ok ? hit : { ok: false, at: Date.now() };
  }
  return cache.videos[id];
}

// Resolve a species name to a sprite that actually exists on the Showdown
// sprite server (new Champions Megas are missing for some sets).
const HYPHEN_BASES = ['kommo-o', 'hakamo-o', 'jangmo-o', 'ho-oh', 'porygon-z', 'wo-chien', 'chien-pao', 'ting-lu', 'chi-yu'];
function spriteCandidates(name) {
  const lower = name.toLowerCase().replace(/[’']/g, '').replace(/[.:% ]/g, '').replace(/é/g, 'e');
  let base = lower, forme = '';
  const hb = HYPHEN_BASES.find((b) => lower === b || lower.startsWith(b + '-'));
  if (hb) { base = hb; forme = lower.slice(hb.length + 1); }
  else { const i = lower.indexOf('-'); if (i > 0) { base = lower.slice(0, i); forme = lower.slice(i + 1); } }
  base = toID(base);
  const formeId = forme.split('-').map(toID).filter(Boolean).join('');
  const ids = [];
  if (formeId) ids.push(`${base}-${formeId}`);
  // e.g. Tatsugiri-Curly-Mega → tatsugiri-mega
  if (/mega/.test(forme)) {
    const mega = forme.match(/mega(-?[xyz])?$/)?.[0].replace('-', '') || 'mega';
    ids.push(`${base}-${mega}`);
  }
  ids.push(base);
  const urls = [];
  for (const id of [...new Set(ids)]) urls.push(`${SPRITE_BASE}/gen5/${id}.png`, `${SPRITE_BASE}/dex/${id}.png`);
  return urls;
}

async function getSprite(name, cache) {
  const hit = cache.sprites[name];
  if (hit && (hit.url || Date.now() - hit.at < RETRY_MS)) return hit.url;
  for (const url of spriteCandidates(name)) {
    try {
      const res = await fetchRetry(url, { method: 'HEAD' }, 2);
      if (res.ok) { cache.sprites[name] = { url, at: Date.now() }; return url; }
    } catch { /* try next */ }
  }
  cache.sprites[name] = { url: '', at: Date.now() };
  return '';
}

// ---------- sheet ----------

function mapColumns(header) {
  const find = (re, from = 0) => header.findIndex((h, i) => i >= from && re.test(clean(h)));
  const cols = {
    id: find(/^team id$/i),
    desc: find(/^team description$/i),
    name: find(/^full name$/i),
    paste: find(/^pokepaste$/i),
    evs: find(/^evs$/i),
    extracted: find(/^extracted/i),
    replicaStatus: find(/^(replica|rental) status/i),
    replicaCode: find(/^(replica|rental) code/i),
    event: find(/^tournament/i),
    rank: find(/^rank$/i),
    source: find(/^link to source/i),
    video: find(/^report/i),
    other: find(/^other links/i),
    owner: find(/^owner$/i),
    mons: find(/^pokemon text/i),
  };
  cols.date = cols.replicaCode >= 0 ? cols.replicaCode + 1 : -1;
  cols.items = [];
  for (let k = 1; k <= 6; k++) {
    const i = header.findIndex((h) => clean(h) === String(k));
    if (i >= 0) cols.items.push(i + 2);
  }
  const missing = ['id', 'desc', 'paste', 'mons'].filter((k) => cols[k] < 0);
  if (missing.length) throw new Error(`Sheet layout changed — missing columns: ${missing.join(', ')}`);
  return cols;
}

// Tab names + gids, in sheet order, from the public HTML view.
async function discoverTabs() {
  const res = await fetchRetry(`https://docs.google.com/spreadsheets/d/${SHEET_ID}/htmlview`);
  if (!res.ok) throw new Error(`Sheet index HTTP ${res.status}`);
  const html = await res.text();
  const tabs = [];
  for (const m of html.matchAll(/items\.push\(\{name: "((?:[^"\\]|\\.)*)", pageUrl: "[^"]*?gid=(\d+)/g)) {
    let name = m[1];
    try { name = JSON.parse(`"${name}"`); } catch { /* keep raw */ }
    name = clean(name);
    if (SKIP_TABS.test(name) || (TABS && !TABS.test(name))) continue;
    tabs.push({ name, gid: m[2], key: name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') });
  }
  if (!tabs.length) throw new Error('No sheet tabs found');
  return tabs;
}

async function loadSheet(gid) {
  const res = await fetchRetry(sheetCSV(gid));
  if (!res.ok) throw new Error(`Sheet HTTP ${res.status}`);
  const rows = parseCSV(await res.text());
  const hi = rows.findIndex((r) => clean(r[0]).toLowerCase() === 'team id');
  if (hi < 0) throw new Error('Could not find header row');
  const c = mapColumns(rows[hi]);
  const get = (r, i) => (i >= 0 ? r[i] ?? '' : '');
  const teams = [];
  for (const r of rows.slice(hi + 1)) {
    const id = clean(r[c.id]);
    if (!/^[A-Z]+\d+$/i.test(id)) continue;
    const mons = Array.from({ length: 6 }, (_, k) => dash(get(r, c.mons + k))).filter(Boolean);
    const links = (s) => (clean(s).match(/https?:\/\/[^\s,]+/g) || []);
    teams.push({
      id,
      title: clean(get(r, c.desc)),
      player: clean(get(r, c.name)),
      owner: dash(get(r, c.owner)),
      date: parseDate(get(r, c.date)),
      dateText: clean(get(r, c.date)),
      event: dash(get(r, c.event)),
      rank: dash(get(r, c.rank)),
      pasteUrl: links(get(r, c.paste))[0] || '',
      hasEVs: /yes/i.test(get(r, c.evs)),
      pasteKind: dash(get(r, c.extracted)), // "Extracted" | "Owner's"
      replica: /✔|✓|yes/i.test(get(r, c.replicaStatus)),
      replicaCode: dash(get(r, c.replicaCode)),
      sourceUrls: links(get(r, c.source)),
      videoUrls: links(get(r, c.video)),
      otherUrls: links(get(r, c.other)),
      mons,
      sheetItems: c.items.map((i) => dash(get(r, i))).filter(Boolean),
    });
  }
  return teams;
}

// ---------- main ----------

function buildTeam(t, cache) {
  const p = cache.pastes[pasteId(t.pasteUrl)];
  // Drop default/empty set fields to keep the per-regulation files small.
  const sets = (p?.paste ? parsePaste(p.paste) : []).map((x) => {
    const o = { ...x };
    for (const k of ['nickname', 'gender', 'item', 'ability', 'nature']) if (!o[k]) delete o[k];
    if (o.level === 50) delete o.level;
    if (!Object.keys(o.evs).length) delete o.evs;
    return o;
  });
  const tweets = [...t.sourceUrls, ...t.otherUrls].map(tweetId).filter(Boolean).map((id) => cache.tweets[id]).filter((x) => x?.ok);
  const videos = [...new Map([...t.videoUrls, ...t.otherUrls, ...t.sourceUrls]
    .map((u) => [youtubeId(u), u]).filter(([id]) => id)).entries()]
    .map(([id, u]) => ({ url: u, id, title: cache.videos[id]?.title || '', channel: cache.videos[id]?.channel || '' }));
  const links = [...new Set([...t.sourceUrls, ...t.videoUrls, ...t.otherUrls])];
  const items = sets.length ? sets.map((s) => s.item).filter(Boolean) : t.sheetItems;
  return {
    id: t.id,
    n: +t.id.replace(/\D/g, ''),
    title: t.title,
    player: t.player,
    owner: t.owner,
    date: t.date,
    event: t.event,
    rank: t.rank,
    rankN: rankValue(t.rank),
    replica: t.replica,
    replicaCode: t.replica ? t.replicaCode : '',
    pasteKind: t.pasteKind,
    hasEVs: t.hasEVs,
    pasteUrl: t.pasteUrl,
    pasteTitle: p?.title || '',
    pasteAuthor: p?.author || '',
    pasteNotes: p?.notes || '',
    mons: t.mons,
    items,
    sets,
    tweet: tweets[0] ? { text: tweets[0].text, date: tweets[0].date, likes: tweets[0].likes, name: tweets[0].name, handle: tweets[0].handle, photos: tweets[0].photos } : null,
    videos,
    links,
  };
}

async function readJSON(path) {
  try { return JSON.parse(await readFile(path, 'utf8')); } catch { return null; }
}

async function main() {
  await mkdir(REGS_DIR, { recursive: true });
  const cache = { pastes: {}, tweets: {}, videos: {}, sprites: {}, ...(await readJSON(CACHE)) };
  const t0 = Date.now();

  const tabs = await discoverTabs();
  const loaded = [];
  for (const tab of tabs) {
    try {
      const rows = await loadSheet(tab.gid);
      if (rows.length < 5) { console.warn(`${tab.name}: only ${rows.length} rows — skipped`); continue; }
      console.log(`${tab.name}: ${rows.length} teams`);
      loaded.push({ ...tab, rows });
    } catch (e) {
      console.warn(`${tab.name}: skipped (${e.message})`);
    }
  }
  if (!loaded.length) throw new Error('No regulation tabs could be read — refusing to overwrite data');

  const all = loaded.flatMap((t) => t.rows);
  const pasteIds = [...new Set(all.map((t) => pasteId(t.pasteUrl)).filter(Boolean))];
  const tweetIds = [...new Set(all.flatMap((t) => [...t.sourceUrls, ...t.otherUrls].map(tweetId)).filter(Boolean))];
  const videoIds = [...new Set(all.flatMap((t) => [...t.videoUrls, ...t.otherUrls, ...t.sourceUrls].map(youtubeId)).filter(Boolean))];
  // Save progress periodically so an interrupted first run isn't wasted.
  const saver = setInterval(() => writeFile(CACHE, JSON.stringify(cache)).catch(() => {}), 30000);
  await Promise.all([
    pool(pasteIds, (id) => getPaste(id, cache)),
    pool(tweetIds, (id) => getTweet(id, cache), 4),
    pool(videoIds, (id) => getVideo(id, cache), 4),
  ]);
  console.log(`sources: ${pasteIds.length} pastes, ${tweetIds.length} tweets, ${videoIds.length} videos`);

  const built = loaded.map((tab) => ({ ...tab, teams: tab.rows.map((r) => buildTeam(r, cache)) }));
  const names = [...new Set(built.flatMap((b) => b.teams.flatMap((t) => [...t.mons, ...t.sets.map((s) => s.species)])))];
  await pool(names, (n) => getSprite(n, cache), 8);
  clearInterval(saver);
  await writeFile(CACHE, JSON.stringify(cache));

  const prevIndex = await readJSON(INDEX);
  const regs = [];
  for (const b of built) {
    const regNames = new Set(b.teams.flatMap((t) => [...t.mons, ...t.sets.map((s) => s.species)]));
    const sprites = Object.fromEntries([...regNames].sort().map((n) => [n, cache.sprites[n]?.url || '']));
    const file = join(REGS_DIR, `${b.key}.json`);
    // Keep the previous timestamp when nothing changed, so daily runs with no
    // new teams don't produce a commit.
    const prev = await readJSON(file);
    const same = prev && JSON.stringify({ s: prev.sprites, t: prev.teams }) === JSON.stringify({ s: sprites, t: b.teams });
    const updated = same ? prev.updated : new Date().toISOString();
    if (!same) await writeFile(file, JSON.stringify({ key: b.key, name: b.name, updated, sheet: sheetURL(b.gid), count: b.teams.length, sprites, teams: b.teams }));
    const dates = b.teams.map((t) => t.date).filter(Boolean).sort();
    regs.push({ key: b.key, name: b.name, gid: b.gid, sheet: sheetURL(b.gid), count: b.teams.length, updated, first: dates[0] || '', last: dates.at(-1) || '' });
    const failed = b.teams.filter((t) => t.pasteUrl && !t.sets.length).map((t) => t.id);
    if (failed.length) console.warn(`${b.name}: ${failed.length} teams without parsed sets (${failed.slice(0, 10).join(', ')}${failed.length > 10 ? '…' : ''})`);
  }
  // Keep regs that failed to load this run (transient errors) from the previous index.
  for (const r of prevIndex?.regs || []) if (!regs.some((x) => x.key === r.key) && tabs.some((t) => t.key === r.key)) regs.push(r);
  const index = { sheet: `https://docs.google.com/spreadsheets/d/${SHEET_ID}/edit`, regs };
  if (JSON.stringify(index) !== JSON.stringify(prevIndex)) await writeFile(INDEX, JSON.stringify(index, null, 1));
  console.log(`wrote ${regs.length} regulations, ${built.reduce((a, b) => a + b.teams.length, 0)} teams in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}

main().catch((e) => { console.error(e); process.exit(1); });
