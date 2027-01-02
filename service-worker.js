
const DB_NAME    = 'NothingReminderDB';
const DB_VERSION = 1;
const STORE_NAME = 'appData';
const CACHE_NAME = 'app-cache-v9';

// Everything needed to boot the app with no network. Cached one-by-one so a
// single missing file cannot abort the install.
const APP_SHELL = [
  './',
  './index.html',
  './manifest.json',
  './assets/icon-192.png',
  './assets/icon-512.png',
  './assets/default-avatar.jpg'
];

// ── Cache install ──────────────────────────────────────────────
self.addEventListener('install', event => {
  event.waitUntil((async () => {
    try {
      const cache = await caches.open(CACHE_NAME);
      await Promise.all(APP_SHELL.map(u =>
        cache.add(u).catch(err => console.warn('SW cache skip:', u, err))
      ));
    } catch (e) { console.warn('SW cache open failed:', e); }
    // Take over immediately instead of waiting for every tab / app window to close.
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    try {
      const keys = await caches.keys();
      // Only clean caches this app owns. Never delete another app's cache that
      // happens to share the origin.
      await Promise.all(keys.map(key => {
        const ours = key === 'gold-state' || key.indexOf('app-cache-') === 0;
        return (ours && key !== CACHE_NAME) ? caches.delete(key) : null;
      }));
    } catch (e) {}
    await self.clients.claim();
  })());
});

// ── Offline support ────────────────────────────────────────────
// App files: cache-first (instant offline load), refreshed in the background.
// Third-party files (fonts / CDN scripts): network-first, cached as a fallback.
// Non-GET requests (token save, form posts) are never intercepted.
self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;
  let url;
  try { url = new URL(req.url); } catch (e) { return; }

  if (url.origin !== self.location.origin) {
    event.respondWith(networkFirst(req));
    return;
  }
  if (req.mode === 'navigate') {
    event.respondWith(navigate(req));
    return;
  }
  event.respondWith(cacheFirst(req));
});

async function cacheFirst(req) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(req);
  const network = fetch(req).then(res => {
    if (res && (res.ok || res.type === 'opaque')) {
      try { cache.put(req, res.clone()); } catch (e) {}
      return res;
    }
    return cached || res;
  }).catch(() => cached);
  return cached || network;
}

async function networkFirst(req) {
  const cache = await caches.open(CACHE_NAME);
  try {
    const res = await fetch(req);
    if (res && (res.ok || res.type === 'opaque')) {
      try { cache.put(req, res.clone()); } catch (e) {}
      return res;
    }
    return (await cache.match(req)) || res;
  } catch (e) {
    return (await cache.match(req)) || Response.error();
  }
}

async function navigate(req) {
  try {
    const fresh = await fetch(req);
    // A dead server can return a proxy 502 instead of throwing — treat it as offline.
    if (fresh && fresh.ok) {
      const cache = await caches.open(CACHE_NAME);
      // Keep the installed copy of the app shell up to date.
      try { cache.put('./index.html', fresh.clone()); } catch (e) {}
      return fresh;
    }
  } catch (e) {}
  const cache = await caches.open(CACHE_NAME);
  return (await cache.match('./index.html')) || (await cache.match('./')) || Response.error();
}

// ── Show a notification ONLY if the same one is not already on screen ──
// (fixes the 7 AM / 2 PM / 8 PM duplicate: if you have not cleared it, we skip it)
async function showOnce(title, options) {
  const opts = Object.assign({}, options);
  try {
    // Without a tag, getNotifications() returns EVERY notification. Only check
    // for duplicates when the caller actually supplied a tag.
    if (opts.tag) {
      const active = await self.registration.getNotifications({ tag: opts.tag });
      if (active && active.length) {
        // same content already visible -> do nothing; changed content -> update it
        if (active.some(n => n.title === title && n.body === opts.body)) return;
        opts.renotify = true;
      }
    }
  } catch (e) { /* if the check fails, fall through and show it */ }
  return self.registration.showNotification(title, opts);
}

// ── Read IndexedDB from service worker ──────────────────────────
// Every failure path resolves (never hangs) and always closes the connection.
function readAppData() {
  return new Promise(resolve => {
    let db = null;
    let settled = false;
    const done = value => {
      if (settled) return;
      settled = true;
      try { if (db) db.close(); } catch (e) {}
      resolve(value);
    };
    let req;
    try { req = indexedDB.open(DB_NAME, DB_VERSION); }
    catch (e) { done(null); return; }
    req.onblocked = () => done(null);
    req.onerror   = () => done(null);
    req.onupgradeneeded = e => {
      const d = e.target.result;
      if (!d.objectStoreNames.contains(STORE_NAME)) d.createObjectStore(STORE_NAME);
    };
    req.onsuccess = e => {
      db = e.target.result;
      try {
        const tx    = db.transaction(STORE_NAME, 'readonly');
        const get   = tx.objectStore(STORE_NAME).get('main');
        get.onsuccess = () => done(get.result || null);
        get.onerror   = () => done(null);
        tx.onabort    = () => done(null);
        tx.onerror    = () => done(null);
      } catch (e) { done(null); }
    };
  });
}

// ── Small key/value store in Cache Storage (gold + EB state) ───
async function stateGet(key) {
  try {
    const c = await caches.open('gold-state');
    const r = await c.match('/__state/' + key);
    return r ? await r.json() : null;
  } catch (e) { return null; }
}
async function stateSet(key, value) {
  try {
    const c = await caches.open('gold-state');
    await c.put('/__state/' + key, new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json' } }));
  } catch (e) {}
}

// ── Gold rate (same formula as the page) ───────────────────────
const GRAMS_PER_OZ = 31.1035;
const GOLD_RETAIL_FACTOR = 1.165;   // keep equal to RETAIL_FACTOR in index.html
const GOLD_NOTIFY_MIN_CHANGE = 10;  // Rs per gram (22K)

async function fetchJSONTimeout(url) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 10000);
  try {
    const r = await fetch(url, { signal: ctl.signal, cache: 'no-store' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return await r.json();
  } finally { clearTimeout(t); }
}

async function fetchGoldRates() {
  let spot = 0;
  try {
    const d = await fetchJSONTimeout('https://data-asg.goldprice.org/dbXRates/INR');
    const p = Number(d && d.items && d.items[0] && d.items[0].xauPrice);
    if (p > 0) spot = p / GRAMS_PER_OZ;
  } catch (e) {}
  if (!spot) {
    const g  = await fetchJSONTimeout('https://api.gold-api.com/price/XAU');
    const fx = await fetchJSONTimeout('https://open.er-api.com/v6/latest/USD');
    const usd = Number(g && g.price);
    const inr = Number(fx && fx.rates && fx.rates.INR);
    if (!(usd > 0 && inr > 0)) throw new Error('Live gold price unavailable');
    spot = usd * inr / GRAMS_PER_OZ;
  }
  const g24 = spot * GOLD_RETAIL_FACTOR;
  return {
    '24k': Math.round(g24),
    '22k': Math.round(g24 * 22 / 24),
    '18k': Math.round(g24 * 18 / 24)
  };
}

// ═════════════════════════════════════════════════════════════════
//  ONE place builds and shows every notification. Two simple rules:
//
//  1. BACKGROUND PUSH (mode 'push'): whenever a push arrives, show the notifications
//     — it does not matter how much time has passed.
//  2. IN-APP (mode 'page'): when the app is opened or data is changed, show the
//     notifications if none are on screen, or update the one that is on screen.
//
//  NO DUPLICATES: if a notification with the same text is already on screen it is
//  left alone. If its data changed, the same notification is updated in place.
// ═════════════════════════════════════════════════════════════════
// Informational only: reported to the page for diagnostics. The page no longer
// hard-codes this value, and import URLs are kept fresh by updateViaCache:'none'.
const SW_VERSION = '2026-12-25-a';
const ICON = './assets/icon-192.png';

// Android silently DROPS notifications that one app posts too quickly one after another
// (only the first one or two get through). So every notification is posted with a gap,
// and afterwards we check that each one really is on screen and re-post any that were lost.
const NOTIFY_GAP_MS = 1000;
// A notification that the browser lists as "showing" is normally left alone. But on some phones the
// browser lists one that the phone never really displayed, and then it would be skipped forever.
// So an identical one is quietly re-posted (same tag = replaces it, no second copy, no sound)
// when it was last posted more than this long ago.
const REPOST_AFTER_MS = 5 * 60 * 1000;
const sleep = ms => new Promise(r => setTimeout(r, ms));

let runChain = Promise.resolve();
let pageRunQueued = false;

function runNotifications(mode, filter) {
  // many quick "data saved" messages from the app -> one run is enough
  if (mode === 'page') {
    if (pageRunQueued) return runChain;
    pageRunQueued = true;
  }
  // serialise runs (push + page message at the same moment must not double-show)
  runChain = runChain
    .then(() => { if (mode === 'page') pageRunQueued = false; return doRun(mode, filter); })
    .catch(e => { pageRunQueued = false; console.error('Notification run failed:', e); });
  return runChain;
}

// Today's calendar date in India. Built from date PARTS (not by parsing a formatted
// string, which some Android Chrome versions break with a special space before AM/PM).
function istToday() {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit'
    }).formatToParts(new Date());
    const g = type => Number(parts.find(p => p.type === type).value);
    const t = new Date(g('year'), g('month') - 1, g('day'));
    if (!isNaN(t.getTime())) return t;
  } catch (e) {}
  const t = new Date(); t.setHours(0, 0, 0, 0);   // fallback: device date
  return t;
}

// Current time in minutes in India, matching istToday() used for the date.
function istNowMinutes() {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false
    }).formatToParts(new Date());
    const g = type => Number(parts.find(p => p.type === type).value);
    return g('hour') * 60 + g('minute');
  } catch (e) {
    const d = new Date();
    return d.getHours() * 60 + d.getMinutes();
  }
}

async function notify(ctx, tag, title, body, page, requireInteraction) {
  ctx.expected.set(tag, { title, body, page, requireInteraction });   // must be on screen at the end
  let active = [];
  try { active = await self.registration.getNotifications({ tag }); } catch (e) {}

  const identical = active.some(n => n.title === title && n.body === body);
  if (identical && Date.now() - (ctx.posted[tag] || 0) < REPOST_AFTER_MS) return false;   // just posted -> no duplicate

  const options = {
    body, icon: ICON, badge: ICON, tag,
    requireInteraction: !!requireInteraction,
    data: { page: page || '' }
  };
  // same tag replaces the old one (never two). Changed data from a push alerts once;
  // changed data from the app updates quietly.
  // identical re-post is always silent
  if (active.length) options.renotify = (ctx.mode === 'push') && !identical;

  try {
    await self.registration.showNotification(title, options);
    ctx.posted[tag] = Date.now();
    await sleep(NOTIFY_GAP_MS);          // give Android time before the next one
    return true;
  } catch (e) { console.warn('showNotification failed:', tag, e); return false; }
}

// After everything was posted: make sure each notification really is on screen.
// Any that Android dropped are posted again (same tag = replaces, never a duplicate).
async function missingNow(ctx) {
  let now = [];
  try { now = await self.registration.getNotifications(); } catch (e) { return []; }
  const missing = [];
  ctx.expected.forEach((v, tag) => {
    if (!now.some(n => n.tag === tag && n.title === v.title && n.body === v.body)) missing.push([tag, v]);
  });
  return missing;
}

async function verifyShown(ctx) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const missing = await missingNow(ctx);
    if (!missing.length) return [];
    await sleep(NOTIFY_GAP_MS);
    for (const [tag, v] of missing) {
      try {
        await self.registration.showNotification(v.title, {
          body: v.body, icon: ICON, badge: ICON, tag,
          requireInteraction: !!v.requireInteraction, data: { page: v.page || '' }
        });
      } catch (e) {}
      await sleep(NOTIFY_GAP_MS);
    }
  }
  return (await missingNow(ctx)).map(m => m[0]);
}

async function closeTag(ctx, tag) {
  try {
    const old = await self.registration.getNotifications({ tag });
    old.forEach(n => n.close());
  } catch (e) {}
}

async function closeStaleBudget(ctx, keepTags) {
  try {
    const all = await self.registration.getNotifications();
    all.forEach(n => { if (n.tag && n.tag.indexOf('budget-item-') === 0 && !keepTags.has(n.tag)) n.close(); });
  } catch (e) {}
}

function dayDiff(dateStr, today) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const end = new Date(y, m - 1, d); end.setHours(0, 0, 0, 0);
  return Math.round((end - today) / 86400000);
}

// Same habit schedule rules as index.html
function habitIsDue(h, date) {
  const d = (date || new Date()).getDay();
  const f = h.freq || 'daily';
  if (f === 'daily') return true;
  if (f === 'weekdays') return d >= 1 && d <= 5;
  if (f === 'weekly') return d === Number(h.weekday ?? 1);
  if (f === 'custom') return Array.isArray(h.days) ? h.days.includes(d) : true;
  return true;
}
function habitDoneOn(h, key) {
  const v = h.log && h.log[key];
  return Number(v || 0) >= Math.max(1, Number(h.target || 1));
}

async function section(name, fn) {
  try { await fn(); } catch (e) { console.error(name + ' notification failed:', e); }
}

// A push payload may optionally target categories:
//   { "categories": ["reminders", "budget"] }   or   { "category": "notes" }
// With no payload (or no category field) ALL categories are shown, as before.
function wants(ctx, category) {
  return !ctx.filter || ctx.filter.indexOf(category) !== -1;
}

async function doRun(mode, filter) {
  if (typeof Notification !== 'undefined' && Notification.permission && Notification.permission !== 'granted') return;
  const data = await readAppData();
  if (!data || typeof data !== 'object') return;

  const today = istToday();
  const ctx = {
    mode, today, dayKey: pqKey(today), filter: Array.isArray(filter) ? filter : null,
    expected: new Map(), posted: (await stateGet('posted-at')) || {}
  };

  // ── Priority Queue (first: it is the most important one) ────
  await section('Priority', async () => {
    if (!wants(ctx, 'priority')) return;
    if (data.notifPriority === false || !Array.isArray(data.priorityQueue) || !data.priorityQueue.length) {
      return closeTag(ctx, 'priority-summary');
    }
    const sim = JSON.parse(JSON.stringify(data.priorityQueue));
    sim.forEach(d => { if (!Array.isArray(d.items)) d.items = []; });
    pqRollover(sim, ctx.dayKey);
    const day = sim.find(d => d.date === ctx.dayKey);
    const active = day ? day.items.filter(i => i.r !== true) : [];
    const pending = active.filter(i => !i.done);
    if (!pending.length) return closeTag(ctx, 'priority-summary');
    const MAX = 6;
    const lines = pending.slice(0, MAX).map(i => '• ' + i.text + (i.from ? ' (old)' : ''));
    if (pending.length > MAX) lines.push('+' + (pending.length - MAX) + ' more');
    await notify(ctx, 'priority-summary',
      '🎯 Priority Queue (' + (active.length - pending.length) + '/' + active.length + ' completed)',
      lines.join('\n'), 'priority', true);
  });

  // ── Reminders: expired / today / tomorrow ───────────────────
  await section('Reminders', async () => {
    if (!wants(ctx, 'reminders')) return;
    if (data.notifReminders === false || !Array.isArray(data.reminders)) return closeTag(ctx, 'reminders-summary');
    const lines = [];
    data.reminders.forEach(r => {
      if (!r || !r.endDate) return;
      const diff = dayDiff(r.endDate, today);
      if (diff < 0) lines.push(r.title + ' — EXPIRED');
      else if (diff === 0) lines.push(r.title + ' — Due today');
      else if (diff === 1) lines.push(r.title + ' — 1 day left');
    });
    if (!lines.length) return closeTag(ctx, 'reminders-summary');
    await notify(ctx, 'reminders-summary', '⚠️ Reminder Alert', lines.join('\n'), 'reminders', true);
  });

  // ── Notes: latest few ───────────────────────────────────────
  await section('Notes', async () => {
    if (!wants(ctx, 'notes')) return;
    if (data.notifNotes === false || !Array.isArray(data.notes) || !data.notes.length) return closeTag(ctx, 'notes-summary');
    const MAX = 5;
    const recent = data.notes.slice().reverse();
    const lines = recent.slice(0, MAX).map(n => {
      let t = n.text;
      if (n.isTable) t = '[Table Note]';
      else if (!t && n.file) t = '[File: ' + n.file.name + ']';
      else if (!t) t = '[Empty Note]';
      else if (t.length > 40) t = t.slice(0, 40) + '...';
      return '- ' + t;
    });
    if (recent.length > MAX) lines.push('+' + (recent.length - MAX) + ' more');
    await notify(ctx, 'notes-summary', '📝 Notes Reminder', lines.join('\n'), 'notes', false);
  });

  // ── Open checklists ─────────────────────────────────────────
  await section('Checklist', async () => {
    if (!wants(ctx, 'checklist')) return;
    const open = (data.notifChecklist !== false && Array.isArray(data.checklists)) ? data.checklists.filter(c => c && c.status === 'open') : [];
    if (!open.length) return closeTag(ctx, 'checklists-summary');
    const lines = open.map(c => c.title + ' — ' + (c.items ? c.items.length : 0) + ' items pending');
    await notify(ctx, 'checklists-summary', '✒️ Pending Checklists', lines.join('\n'), 'Check', true);
  });

  // ── Budget: one notification per budget, removed when the budget is deleted ──
  await section('Budget', async () => {
    if (!wants(ctx, 'budget')) return;
    const keep = new Set();
    if (data.notifBudget !== false && Array.isArray(data.budget)) {
      for (const b of data.budget) {
        const tag = 'budget-item-' + b.title;
        keep.add(tag);
        const used = (b.expenses || []).reduce((s, e) => s + Number(e.amount || 0), 0);
        const remaining = Number(b.amount) - used;
        let body;
        if (!b.endDate) {
          body = b.title + ': ₹' + remaining + ' left';
        } else {
          const days = Math.max(0, dayDiff(b.endDate, today));
          if (days === 0) {
            body = remaining >= 0
              ? b.title + ': 🎉 Budget ended — you saved ₹' + remaining
              : b.title + ': Budget ended — over by ₹' + Math.abs(remaining);
          } else {
            body = b.title + ': Spend ₹' + (remaining / days).toFixed(2) + '/day — ₹' + remaining + ' left over ' + days + ' days';
          }
        }
        await notify(ctx, tag, '💰 Budget Reminder', body, 'budget', false);
      }
    }
    await closeStaleBudget(ctx, keep);
  });

  // ── Moon phase ──────────────────────────────────────────────
  await section('Moon', async () => {
    if (!wants(ctx, 'moon')) return;
    if (data.notifMoonPhase === false) return closeTag(ctx, 'moon-phase');
    const phase = getMoonPhase(today.getFullYear(), today.getMonth(), today.getDate());
    if (phase === 'Full Moon') await notify(ctx, 'moon-phase', '🌕 Pournami Today!', 'Full Moon (Pournami) is today.', '', true);
    else if (phase === 'New Moon') await notify(ctx, 'moon-phase', '🌑 Amavasai Today!', 'New Moon (Amavasai) is today.', '', true);
    else await closeTag(ctx, 'moon-phase');
  });

  // ── Habits: only at each habit's own user-set time, never auto-triggered ──
  await section('Habits', async () => {
    // Habit alerts are gated by each habit's own user-set time (once/day),
    // so always evaluate them on background push regardless of the push category list.
    if (mode !== 'push' && !wants(ctx, 'habits')) return;
    const keep = new Set();
    if (data.notifHabits !== false && Array.isArray(data.habits)) {
      const nowMin = istNowMinutes();
      for (const h of data.habits) {
        if (!h || typeof h.time !== 'string' || !/^\d{1,2}:\d{2}/.test(h.time)) continue;
        const parts = h.time.split(':').map(Number);
        if (parts.length < 2 || parts[0] > 23 || parts[1] > 59) continue;
        const scheduled = parts[0] * 60 + parts[1];
        if (nowMin < scheduled || !habitIsDue(h, today) || habitDoneOn(h, ctx.dayKey)) continue;
        const hid = String(h.id || h.name);
        const tag = 'habit-' + hid + '-' + ctx.dayKey;
        const notifiedDay = await stateGet('habit-notified/' + hid);
        if (notifiedDay === ctx.dayKey) { keep.add(tag); continue; }
        await stateSet('habit-notified/' + hid, ctx.dayKey);
        keep.add(tag);
        await notify(ctx, tag, '✅ Habit reminder: ' + (h.name || 'Habit'),
          'Scheduled at ' + h.time + ' · Mark it done today to keep your streak.', 'habits', true);
      }
    }
    // Close habit alerts that are no longer due (completed, deleted, or toggled off)
    try {
      const all = await self.registration.getNotifications();
      all.forEach(n => { if (n.tag && n.tag.indexOf('habit-') === 0 && !keep.has(n.tag)) n.close(); });
    } catch (e) {}
  });


  // -- To-do: notify at each todo's own due time (once), never for done items --
  await section('Todos', async () => {
    if (mode !== 'push' && !wants(ctx, 'todos')) return;
    const keep = new Set();
    if (data.notifTodos !== false && Array.isArray(data.todos)) {
      const nowMin = istNowMinutes();
      for (const t of data.todos) {
        if (!t || t.done) continue;
        const due = String(t.due || '').trim();
        if (!due) continue;
        let dueKey = '';
        let dueMin = 0;
        if (/^d{4}-d{2}-d{2}Td{2}:d{2}/.test(due)) {
          dueKey = due.slice(0,10);
          const parts = due.slice(11,16).split(':').map(Number);
          dueMin = (parts[0]||0)*60 + (parts[1]||0);
        } else if (/^d{4}-d{2}-d{2}$/.test(due)) {
          dueKey = due;
          dueMin = 9 * 60;
        } else { continue; }
        const id = String(t.id || t.text || due);
        const tag = 'todo-' + id + '-' + dueKey;
        if (ctx.dayKey < dueKey) continue;
        if (ctx.dayKey === dueKey && nowMin < dueMin) continue;
        const notified = await stateGet('todo-notified/' + id);
        if (notified === dueKey) { keep.add(tag); continue; }
        await stateSet('todo-notified/' + id, dueKey);
        keep.add(tag);
        const when = /^d{4}-d{2}-d{2}T/.test(due) ? ('Due ' + due.slice(0,10) + ' ' + due.slice(11,16)) : ('Due ' + dueKey);
        await notify(ctx, tag, 'To-do reminder: ' + (t.text || 'Task'), when, 'todo', true);
      }
    }
    try {
      const all = await self.registration.getNotifications();
      all.forEach(n => { if (n.tag && n.tag.indexOf('todo-') === 0 && !keep.has(n.tag)) n.close(); });
    } catch (e) {}
  });
  await verifyShown(ctx);
  Object.keys(ctx.posted).forEach(t => { if (!ctx.expected.has(t)) delete ctx.posted[t]; });
  await stateSet('posted-at', ctx.posted);

  // ── Gold rate (network, so last) ────────────────────────────
  await section('Gold', async () => {
    if (!wants(ctx, 'gold')) return;
    if (data.notifGold !== true) return;
    // the page may ask often; only hit the network every 30 min unless it is a scheduled push
    const lastRun = (await stateGet('gold-checked')) || 0;
    if (mode === 'page' && Date.now() - lastRun < 30 * 60 * 1000) return;
    await stateSet('gold-checked', Date.now());
    const rates = await fetchGoldRates();
    const last = await stateGet('gold-last');
    await stateSet('gold-last', rates);
    if (!last) return;                       // first run = baseline only
    const d22 = Number(rates['22k']) - Number(last['22k']);
    // Ignore corrupt / old-schema saved state instead of showing "₹NaN".
    if (!Number.isFinite(d22)) return;
    if (Math.abs(d22) < GOLD_NOTIFY_MIN_CHANGE) return;
    const arrow = d22 > 0 ? '▲ +' : '▼ -';
    const f = v => '₹' + Number(v).toLocaleString('en-IN');
    ctx.mode = 'push';                       // a real price move should always alert
    await notify(ctx, 'gold-rate', '🥇 Gold Rate ' + (d22 > 0 ? 'Up' : 'Down'),
      '22K ' + f(rates['22k']) + '/g (' + arrow + '₹' + Math.abs(d22) + ')  |  24K ' + f(rates['24k']) + '/g  |  18K ' + f(rates['18k']) + '/g',
      'utilities', false);
  });
}

// ── Background push (FCM wakes the worker) ─────────────────────
self.addEventListener('push', event => {
  let filter = null;
  try {
    if (event.data) {
      const payload = event.data.json();
      // Optional targeting. No payload / no category field => show all (legacy).
      if (Array.isArray(payload.categories)) filter = payload.categories.map(String);
      else if (typeof payload.category === 'string') filter = [payload.category];
    }
  } catch (e) { /* non-JSON payload: keep legacy behaviour */ }
  event.waitUntil(runNotifications('push', filter));
});

// ── Messages from the page ─────────────────────────────────────
self.addEventListener('message', event => {
  const d = event.data || {};
  if (d.type === 'CHECK_NOTIFICATIONS') {
    // tell the page immediately which version is running (diagnostics only)
    try { if (event.ports && event.ports[0]) event.ports[0].postMessage({ ok: true, version: SW_VERSION }); } catch (e) {}
    event.waitUntil(runNotifications('page'));
  } else if (d.type === 'SHOW_NOTIFICATION') {
    if (!d.tag) return;                       // tag is required for safe dedup
    event.waitUntil(showOnce(d.title, {
      body: d.body, icon: ICON, badge: ICON, tag: d.tag, requireInteraction: true
    }));
  }
});

// ── Notification click — open the app tab (never an unrelated site) ──
self.addEventListener('notificationclick', event => {
  event.notification.close();
  const page = (event.notification.data && event.notification.data.page) || '';

  event.waitUntil(clients.matchAll({ type: 'window', includeUncontrolled: true }).then(clientList => {
    for (const client of clientList) {
      try {
        const u = new URL(client.url);
        if (u.origin !== self.location.origin) continue;   // skip other sites
        if ('focus' in client) {
          client.focus();
          client.postMessage({ type: 'NAVIGATE', page });
          return;
        }
      } catch (e) {}
    }
    return clients.openWindow('./index.html#' + page);
  }));
});

// ── Moon phase algorithm (copied into SW — no import needed) ───
function getMoonPhase(y, m, d) {
  const lp = 2551443;
  const new_moon = new Date(1970, 0, 7, 20, 35, 0);
  const raw = (new Date(y, m, d).getTime() - new_moon.getTime()) / 1000;
  const phase = ((raw % lp) + lp) % lp;   // normalise negative dates
  const index = Math.floor((phase / lp) * 8 + 0.5) % 8;
  return ['New Moon','Waxing Crescent','First Quarter','Waxing Gibbous',
          'Full Moon','Waning Gibbous','Last Quarter','Waning Crescent'][index];
}

// ── Priority Queue helpers (same rollover rule as index.html) ──
function pqPad(n) { return String(n).padStart(2, '0'); }
function pqKey(d) { return d.getFullYear() + '-' + pqPad(d.getMonth() + 1) + '-' + pqPad(d.getDate()); }
function pqParse(k) { const p = k.split('-').map(Number); return new Date(p[0], p[1] - 1, p[2]); }
function pqRollover(queue, todayKey) {
  if (!queue.length) return false;
  let changed = false;
  const byDate = {};
  queue.forEach(d => { byDate[d.date] = d; });
  const dates = Object.keys(byDate).sort();
  const end = pqParse(todayKey);
  const cur = pqParse(dates[0]);
  while (cur < end) {
    const k = pqKey(cur);
    const day = byDate[k];
    if (day) {
      const nd = new Date(cur); nd.setDate(nd.getDate() + 1);
      const nk = pqKey(nd);
      day.items.forEach(it => {
        if (it.done || it.r) return;
        let next = byDate[nk];
        if (!next) { next = { date: nk, items: [] }; byDate[nk] = next; queue.push(next); }
        if (!next.items.some(x => x.uid === it.uid)) {
          next.items.push({ id: 'sw' + Math.random().toString(36).slice(2, 8), uid: it.uid, text: it.text, done: false, from: it.from || k });
        }
        it.r = true;
        changed = true;
      });
    }
    cur.setDate(cur.getDate() + 1);
  }
  return changed;
}
