/* BALSONS Store Manager 2027 — web app (no framework, no build step). */
(function () {
  'use strict';

  // ================= state & utilities =================
  var S = { user: null, settings: {}, uoms: [], reports: {}, sync: null, items: [], itemsAt: 0, offlineData: false, flushing: false, queueCount: 0, failedCount: 0 };
  var app = document.getElementById('app');

  function esc(v) { return String(v === null || v === undefined ? '' : v).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function $(sel, root) { return (root || document).querySelector(sel); }
  function $all(sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); }
  function num(n) { if (n === null || n === undefined || n === '') return ''; return Number(n).toLocaleString('en-IN', { maximumFractionDigits: 3 }); }
  function dmy(d) { return d ? d.slice(8, 10) + '-' + d.slice(5, 7) + '-' + d.slice(0, 4) : ''; }
  function dts(t) { return t ? dmy(t.slice(0, 10)) + ' ' + t.slice(11, 16) : ''; }
  function today() { var d = new Date(Date.now() - new Date().getTimezoneOffset() * 60000); return d.toISOString().slice(0, 10); }
  function monthStart() { return today().slice(0, 8) + '01'; }
  function uuid() { return (crypto.randomUUID ? crypto.randomUUID() : (Date.now().toString(36) + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2))).replace(/[^A-Za-z0-9-]/g, ''); }
  function isAdmin() { return S.user && S.user.role === 'ADMIN'; }
  var ROLE_LABEL = { STORE_KEEPER: 'Store Keeper', GATE_OPERATOR: 'Gate Operator', ADMIN: 'Admin' };
  function status(s) { return '<span class="status s-' + esc(s) + '">' + esc(String(s || '').replace(/_/g, ' ')) + '</span>'; }
  function toast(msg, kind) {
    var t = document.createElement('div'); t.className = 'toast ' + (kind || ''); t.textContent = msg;
    var box = $('#toasts'); while (box.children.length >= 3) box.firstChild.remove();
    box.appendChild(t); setTimeout(function () { t.remove(); }, kind === 'bad' ? 7000 : 3000);
  }
  function debounce(fn, ms) { var t; return function () { var a = arguments; clearTimeout(t); t = setTimeout(function () { fn.apply(null, a); }, ms); }; }

  // ================= IndexedDB: offline outbox + read cache =================
  var dbp = null;
  function idb() {
    if (dbp) return dbp;
    dbp = new Promise(function (resolve, reject) {
      var r = indexedDB.open('bsm-2027', 1);
      r.onupgradeneeded = function () { var d = r.result; d.createObjectStore('outbox', { keyPath: 'key' }); d.createObjectStore('cache', { keyPath: 'path' }); };
      r.onsuccess = function () { resolve(r.result); };
      r.onerror = function () { reject(r.error); };
    });
    return dbp;
  }
  function idbDo(store, mode, fn) {
    return idb().then(function (d) { return new Promise(function (resolve, reject) {
      var tx = d.transaction(store, mode); var os = tx.objectStore(store); var out = fn(os);
      tx.oncomplete = function () { resolve(out && out.result !== undefined ? out.result : out); };
      tx.onerror = function () { reject(tx.error); };
    }); });
  }
  var outbox = {
    add: function (e) { return idbDo('outbox', 'readwrite', function (os) { os.put(e); }); },
    remove: function (k) { return idbDo('outbox', 'readwrite', function (os) { os.delete(k); }); },
    all: function () { return idbDo('outbox', 'readonly', function (os) { return os.getAll(); }).then(function (r) { return (r || []).sort(function (a, b) { return a.createdAt < b.createdAt ? -1 : 1; }); }); },
  };
  var cache = {
    put: function (path, data) { return idbDo('cache', 'readwrite', function (os) { os.put({ path: path, data: data, at: Date.now() }); }).catch(function () {}); },
    get: function (path) { return idbDo('cache', 'readonly', function (os) { return os.get(path); }); },
  };

  // ================= API (online, offline cache, offline queue) =================
  function ApiError(code, message, details, status) { this.code = code; this.message = message; this.details = details; this.status = status; }

  function request(method, path, body, key) {
    var headers = { 'X-Requested-With': 'bsm' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (key) headers['Idempotency-Key'] = key;
    return fetch(path, { method: method, headers: headers, credentials: 'same-origin', body: body === undefined ? undefined : JSON.stringify(body) })
      .then(function (res) {
        return res.json().catch(function () { return { ok: false, error: { code: 'BAD_RESPONSE', message: 'Unexpected server response (' + res.status + ')' } }; })
          .then(function (j) { if (j.ok) return j.data; var e = j.error || {}; throw new ApiError(e.code, e.message, e.details, res.status); });
      });
  }
  function isNetwork(e) { return !(e instanceof ApiError) || e.status === 502 || e.status === 503 || e.status === 504; }

  // GET with offline fallback to the last cached copy.
  function get(path) {
    return request('GET', path).then(function (d) { cache.put(path, d); return d; }, function (e) {
      if (e instanceof ApiError && (e.status === 401)) { onSignedOut(); throw e; }
      if (!isNetwork(e)) throw e;
      return cache.get(path).then(function (c) {
        if (!c) throw new ApiError('OFFLINE', 'You are offline and this page has not been opened before on this device.');
        S.offlineData = c.at; renderNetBanner(); return c.data;
      });
    });
  }

  // Write. With queue:true an offline save is stored on this device and sent later
  // with the same Idempotency-Key, so it can never be recorded twice.
  function send(method, path, body, opts) {
    opts = opts || {};
    var key = opts.key || uuid();
    return request(method, path, body, key).catch(function (e) {
      if (e instanceof ApiError && e.status === 401) { onSignedOut(); throw e; }
      if (opts.queue && isNetwork(e)) {
        return outbox.add({ key: key, method: method, path: path, body: body, label: opts.label || path, createdAt: new Date().toISOString(), status: 'queued', user: S.user && S.user.username })
          .then(function () { refreshQueueCount(); toast('No connection — saved on this device. It will be sent automatically.', 'warn'); return { queued: true, key: key }; });
      }
      throw e;
    });
  }

  function flushQueue() {
    if (S.flushing || !S.user) return Promise.resolve();
    S.flushing = true;
    return outbox.all().then(function (items) {
      var pending = items.filter(function (i) { return i.status === 'queued'; });
      var sent = 0;
      function next(i) {
        if (i >= pending.length) return sent;
        var it = pending[i];
        return request(it.method, it.path, it.body, it.key).then(function () {
          sent++; return outbox.remove(it.key).then(function () { return next(i + 1); });
        }, function (e) {
          if (isNetwork(e)) return sent;                                   // still offline: try later
          if (e.status === 401) { onSignedOut(); return sent; }
          it.status = 'failed'; it.error = e.message; it.failedAt = new Date().toISOString();  // rejected by server (e.g. not enough stock)
          return outbox.add(it).then(function () { toast('A saved-offline entry was not accepted: ' + it.label + ' — ' + e.message, 'bad'); return next(i + 1); });
        });
      }
      return next(0);
    }).then(function (sent) {
      S.flushing = false; refreshQueueCount();
      if (sent) { toast(sent + ' offline entr' + (sent > 1 ? 'ies' : 'y') + ' sent to the server', 'ok'); route(); }
    }, function () { S.flushing = false; });
  }

  function refreshQueueCount() {
    return outbox.all().then(function (all) {
      S.queueCount = all.filter(function (i) { return i.status === 'queued'; }).length;
      S.failedCount = all.filter(function (i) { return i.status === 'failed'; }).length;
      var b = $('#qbadge'); if (b) { b.textContent = S.queueCount + S.failedCount; b.style.display = S.queueCount + S.failedCount ? '' : 'none'; }
      renderNetBanner();
    }).catch(function () {});
  }

  window.addEventListener('online', function () { renderNetBanner(); flushQueue(); connectStream(); });
  window.addEventListener('offline', renderNetBanner);
  setInterval(function () { if (navigator.onLine && S.queueCount) flushQueue(); }, 20000);

  // ================= live updates =================
  var es = null;
  var softRefresh = debounce(function () { if (!$('.overlay') && !document.querySelector('[data-dirty="1"]')) route(true); }, 600);
  function connectStream() {
    if (!S.user || !window.EventSource) return;
    if (es) es.close();
    es = new EventSource('/api/stream');
    es.addEventListener('change', function () { S.itemsAt = 0; softRefresh(); });
    es.addEventListener('sync', function (ev) { try { S.sync = JSON.parse(ev.data); renderSyncPill(); } catch (e) { /* ignore */ } });
    es.onerror = function () { renderSyncPill(); };
  }

  // ================= item list (cached for pickers) =================
  function loadItems(force) {
    if (!force && S.items.length && Date.now() - S.itemsAt < 30000) return Promise.resolve(S.items);
    return get('/api/items').then(function (r) { S.items = r; S.itemsAt = Date.now(); return r; });
  }
  function itemLabel(i) { return i.code + ' — ' + i.name; }
  function itemFromLabel(v) { v = String(v || '').trim(); for (var i = 0; i < S.items.length; i++) { var it = S.items[i]; if (itemLabel(it) === v || it.code === v.toUpperCase()) return it; } return null; }
  function itemDatalist() { return '<datalist id="dl-items">' + S.items.map(function (i) { return '<option value="' + esc(itemLabel(i)) + '">' + esc(num(i.goodQty) + ' ' + i.uom + ' in stock') + '</option>'; }).join('') + '</datalist>'; }

  // ================= shell =================
  // Third value: who sees the item (store = Admin + Store Keeper, all = everyone incl. Gate Operator).
  var NAV = [
    ['dashboard', 'Dashboard', 'store'],
    ['sep', 'Store', 'store'], ['stock', 'Stock & Items', 'store'], ['grn', 'GRN Inward', 'store'], ['mis', 'Material Issue', 'store'], ['returns', 'Returns', 'store'], ['audits', 'Stock Audit', 'store'],
    ['sep', 'Gate', 'all'], ['gate', 'Gate Entry', 'all'], ['challans', 'Challans', 'store'],
    ['sep', 'Records', 'all'], ['reports', 'Reports & Export', 'store'], ['history', 'Audit History', 'store'], ['queue', 'Offline Queue', 'all'],
    ['sep', 'Admin', 'admin'], ['users', 'Users', 'admin'], ['settings', 'Settings & Sync', 'admin'],
  ];
  // Simple line icons for the menu (24 x 24, drawn with the current text colour).
  var ICON = {
    dashboard: '<rect x="3" y="3" width="7" height="9" rx="1"/><rect x="14" y="3" width="7" height="5" rx="1"/><rect x="14" y="12" width="7" height="9" rx="1"/><rect x="3" y="16" width="7" height="5" rx="1"/>',
    gate: '<path d="M3 21V8l9-5 9 5v13"/><path d="M7 21v-9h10v9"/><path d="M7 16h10"/>',
    stock: '<path d="M21 8 12 3 3 8l9 5 9-5Z"/><path d="M3 8v8l9 5 9-5V8"/><path d="M12 13v8"/>',
    grn: '<path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M4 19h16"/>',
    mis: '<path d="M12 21V9"/><path d="m7 14 5-5 5 5"/><path d="M4 5h16"/>',
    returns: '<path d="M9 14 4 9l5-5"/><path d="M4 9h11a5 5 0 0 1 0 10h-3"/>',
    audits: '<rect x="5" y="4" width="14" height="17" rx="2"/><path d="M9 4V3h6v1"/><path d="m9 13 2 2 4-4"/>',
    challans: '<path d="M6 3h9l4 4v14H6z"/><path d="M14 3v5h5"/><path d="M9 13h7M9 17h5"/>',
    reports: '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>',
    history: '<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l3 2"/>',
    queue: '<path d="M17.5 19a4.5 4.5 0 0 0 0-9h-1.3A7 7 0 1 0 4 15.3"/><path d="M12 13v8"/><path d="m8 17 4 4 4-4"/>',
    users: '<circle cx="9" cy="8" r="4"/><path d="M2 21a7 7 0 0 1 14 0"/><path d="M16 4a4 4 0 0 1 0 8M22 21a6 6 0 0 0-4-5.6"/>',
    settings: '<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M2 12h3M19 12h3M4.9 19.1 7 17M17 7l2.1-2.1"/>',
  };
  function icon(k) { return ICON[k] ? '<svg viewBox="0 0 24 24" aria-hidden="true">' + ICON[k] + '</svg>' : ''; }
  function initials(n) { return String(n || '?').trim().split(/\s+/).slice(0, 2).map(function (w) { return w.charAt(0).toUpperCase(); }).join(''); }
  // 'ELE' -> 'ELE – Electrical – Cables & Connectivity' (or just the name); older free-text categories show as they are.
  function catName(c, nameOnly) { var n = (S.categories || {})[c]; return n ? (nameOnly ? n : c + ' – ' + n) : (c || ''); }
  function canSee(group) { return group === 'all' || (group === 'store' && !isGate()) || (group === 'admin' && isAdmin()); }
  function isGate() { return S.user && S.user.role === 'GATE_OPERATOR'; }
  function shell(title, inner) {
    var cur = (location.hash.split('/')[1] || 'dashboard').split('?')[0];
    // A group heading shows only when the user can open something under it.
    var seen = NAV.filter(function (n) { return canSee(n[2]); });
    var nav = seen.filter(function (n, i) { return n[0] !== 'sep' || (seen[i + 1] && seen[i + 1][0] !== 'sep'); }).map(function (n) {
      if (n[0] === 'sep') return '<div class="sep">' + esc(n[1]) + '</div>';
      return '<a href="#/' + n[0] + '" class="' + (cur === n[0] ? 'on' : '') + '">' + icon(n[0]) + '<span>' + esc(n[1]) + '</span>' + (n[0] === 'queue' ? ' <span class="badge" id="qbadge" style="display:none"></span>' : '') + '</a>';
    }).join('');
    app.innerHTML = '<div class="shell"><aside class="side" id="side">' + brandHtml() + '<nav class="nav">' + nav + '</nav>' +
      '<div class="foot"><span class="av">' + esc(initials(S.user.name)) + '</span><span class="who"><b>' + esc(S.user.name) + '</b><span class="muted">' + ROLE_LABEL[S.user.role] + '</span></span>' +
      '<button id="pwBtn" title="Change password" aria-label="Change password"><svg viewBox="0 0 24 24"><rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg></button>' +
      '<button id="outBtn" title="Sign out" aria-label="Sign out"><svg viewBox="0 0 24 24"><path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4"/><path d="m10 17-5-5 5-5"/><path d="M5 12h11"/></svg></button></div></aside>' +
      '<div class="main"><div class="top"><button class="btn sec sm menu-btn" id="menuBtn" aria-label="Menu">☰</button><h1>' + esc(title) + '</h1><span id="netPill"></span><span id="syncPill"></span></div>' +
      '<div class="content"><div id="netBanner"></div>' + inner + '</div></div></div>';
    $('#menuBtn').onclick = function (e) { e.stopPropagation(); $('#side').classList.toggle('open'); };
    $('.main').addEventListener('click', function () { $('#side').classList.remove('open'); }); // tap beside the open menu closes it
    $('#outBtn').onclick = function () { send('POST', '/api/logout').catch(function () {}).then(function () { S.user = null; if (es) es.close(); location.hash = '#/login'; route(); }); };
    $('#pwBtn').onclick = passwordDialog;
    $all('.nav a').forEach(function (a) { a.addEventListener('click', function () { $('#side').classList.remove('open'); }); });
    renderSyncPill(); renderNetBanner(); refreshQueueCount();
    return $('.content');
  }
  function brandHtml() {
    return '<div class="brand"><img src="/brand/logo.png" alt="BALSONS"><small>Store Manager · ' + esc(S.settings.store_name || '') + '</small></div>';
  }

  function renderSyncPill() {
    var el = $('#syncPill'); if (!el) return;
    var s = S.sync;
    if (!s || !s.enabled) { el.innerHTML = '<span class="pill" title="Google Sheets sync is not configured">Sheets: off</span>'; return; }
    var cls = s.lastError ? 'bad' : s.pending ? 'warn' : 'ok';
    var txt = s.lastError ? 'Sheets: retrying' : s.pending ? 'Sheets: ' + s.pending + ' pending' : 'Sheets: synced';
    el.innerHTML = '<span class="pill ' + cls + '" title="' + esc(s.lastError || ('Last sync ' + dts(s.lastPushAt || ''))) + '"><span class="dot"></span>' + esc(txt) + '</span>';
  }
  function renderNetBanner() {
    var p = $('#netPill'); if (p) p.innerHTML = navigator.onLine ? '' : '<span class="pill bad"><span class="dot"></span>Offline</span>';
    var b = $('#netBanner'); if (!b) return;
    var html = '';
    if (!navigator.onLine) html += '<div class="banner warn"><span class="grow"><b>You are offline.</b> New GRN, issue and return entries are saved on this device and sent automatically when the connection returns. Stock shown may be out of date.</span></div>';
    else if (S.offlineData) html += '<div class="banner warn"><span class="grow">Showing data saved on this device at ' + new Date(S.offlineData).toLocaleTimeString() + ' (server not reachable).</span></div>';
    if (S.queueCount || S.failedCount) html += '<div class="banner ' + (S.failedCount ? 'bad' : 'info') + '"><span class="grow">' + (S.queueCount ? '<b>' + S.queueCount + '</b> entr' + (S.queueCount > 1 ? 'ies' : 'y') + ' waiting to be sent. ' : '') + (S.failedCount ? '<b>' + S.failedCount + '</b> not accepted by the server — please review. ' : '') + '</span><a class="btn sm sec" href="#/queue">Open queue</a></div>';
    b.innerHTML = html;
  }

  function onSignedOut() { if (S.user) { S.user = null; toast('Your session ended. Please sign in again.', 'warn'); } location.hash = '#/login'; }

  // ================= modal helpers =================
  function modal(title, body, actions) {
    var ov = document.createElement('div'); ov.className = 'overlay';
    ov.innerHTML = '<div class="modal" role="dialog" aria-modal="true"><h3><span class="grow">' + esc(title) + '</span><button class="btn ghost sm" data-x>✕</button></h3>' + body + '<div class="err" data-err></div><div class="actions">' + (actions || '') + '</div></div>';
    document.body.appendChild(ov);
    var close = function () { ov.remove(); document.removeEventListener('keydown', onKey); };
    var onKey = function (e) { if (e.key === 'Escape') close(); };
    document.addEventListener('keydown', onKey);
    $('[data-x]', ov).onclick = close;
    ov.addEventListener('mousedown', function (e) { if (e.target === ov) close(); });
    return { el: ov, close: close, err: function (m) { $('[data-err]', ov).textContent = m || ''; } };
  }
  function ask(title, label, opts) {
    opts = opts || {};
    return new Promise(function (resolve) {
      var m = modal(title, (opts.text ? '<p>' + esc(opts.text) + '</p>' : '') + '<label class="' + (opts.required ? 'req' : '') + '">' + esc(label) + '</label><textarea id="askv" maxlength="200"></textarea>',
        '<button class="btn ghost" data-c>Cancel</button><button class="btn ' + (opts.danger ? 'danger' : '') + '" data-ok>' + esc(opts.ok || 'OK') + '</button>');
      $('[data-c]', m.el).onclick = function () { m.close(); resolve(null); };
      $('[data-ok]', m.el).onclick = function () { var v = $('#askv', m.el).value.trim(); if (opts.required && !v) return m.err('Please enter ' + label.toLowerCase()); m.close(); resolve(v); };
      $('#askv', m.el).focus();
    });
  }
  function busy(btn, on) { if (!btn) return; btn.disabled = on; if (on) { btn.dataset.t = btn.textContent; btn.textContent = 'Saving…'; } else if (btn.dataset.t) btn.textContent = btn.dataset.t; }

  function passwordDialog() {
    var m = modal('Change your password', '<div class="form"><div><label class="req">Current password</label><input type="password" id="op" autocomplete="current-password"></div><div><label class="req">New password</label><input type="password" id="np" autocomplete="new-password"></div><div><label class="req">Repeat new password</label><input type="password" id="np2" autocomplete="new-password"></div></div><p class="hint">At least 8 characters with letters and numbers.</p>',
      '<button class="btn" data-ok>Change password</button>');
    $('[data-ok]', m.el).onclick = function () {
      if ($('#np', m.el).value !== $('#np2', m.el).value) return m.err('The new passwords do not match');
      send('POST', '/api/me/password', { oldPassword: $('#op', m.el).value, newPassword: $('#np', m.el).value }).then(function () { m.close(); toast('Password changed. Please sign in again.', 'ok'); S.user = null; location.hash = '#/login'; route(); }, function (e) { m.err(e.message); });
    };
  }

  // ================= login / first setup =================
  function viewLogin() {
    request('GET', '/api/setup-needed').then(function (r) {
      var setup = r.needed;
      app.innerHTML = '<div class="login"><div class="panel"><h2>Store, gate and challans in one place</h2><p>Stock, GRN, issues and returns, the gate register and returnable material challans for BALSONS Heavy Lift &amp; Shift.</p></div>' +
        '<div class="side-in"><div class="box"><div class="brand"><img src="/brand/logo.png" alt="BALSONS"><small>Store Manager 2027</small></div>' +
        (r.restoring ? '<div class="banner warn">Restoring store data from Google Sheets… sign-in will work in a moment.</div>' : '') +
        (setup ? '<h2 class="t" style="margin-bottom:4px">First-time setup</h2><p class="hint">Create the first Admin account.</p>' : '<h2 class="t">Sign in</h2>') +
        '<form id="lf" class="form">' + (setup ? '<div><label class="req">Full name</label><input name="name" required></div>' : '') +
        '<div><label class="req">User name</label><input name="username" autocomplete="username" autocapitalize="none" required></div>' +
        '<div><label class="req">Password</label><input name="password" type="password" autocomplete="' + (setup ? 'new-password' : 'current-password') + '" required></div>' +
        '<button class="btn" style="width:100%">' + (setup ? 'Create Admin' : 'Sign in') + '</button><div class="err" id="le"></div></form></div></div></div>';
      $('#lf').onsubmit = function (e) {
        e.preventDefault();
        var d = {}; $all('#lf [name]').forEach(function (i) { d[i.name] = i.value.trim(); });
        var btn = $('#lf button'); busy(btn, true);
        (setup ? request('POST', '/api/setup', d) : Promise.resolve()).then(function () { return request('POST', '/api/login', { username: d.username, password: d.password }); })
          .then(function () { return boot(); }, function (e) { busy(btn, false); $('#le').textContent = e.message; });
      };
    }, function () { app.innerHTML = '<div class="login"><div class="box"><div class="banner bad">Cannot reach the store server. Check the connection and refresh.</div></div></div>'; });
  }

  // ================= dashboard =================
  function viewDashboard() {
    var c = shell('Dashboard', '<div id="dash"><p class="hint">Loading…</p></div>');
    get('/api/dashboard').then(function (d) {
      var kpi = function (href, n, label, cls) { return '<a class="kpi ' + (cls || '') + '" href="' + href + '"><b>' + num(n) + '</b><span>' + esc(label) + '</span></a>'; };
      var alertRows = d.alerts.out.concat(d.alerts.low).map(function (i) { return '<tr class="click" data-href="#/stock/' + esc(i.id) + '"><td>' + status(i.level) + '</td><td class="mono">' + esc(i.code) + '</td><td>' + esc(i.name) + '</td><td class="r">' + num(i.goodQty) + ' ' + esc(i.uom) + '</td><td class="r">' + num(i.minLevel) + '</td></tr>'; }).join('');
      $('#dash', c).innerHTML =
        '<div class="toolbar"><a class="btn" href="#/grn/new">+ GRN inward</a><a class="btn" href="#/mis/new">+ Issue material</a><a class="btn sec" href="#/returns/new">+ Return</a><span class="grow"></span></div>' +
        '<div class="kpis">' + kpi('#/stock', d.itemCount, 'Active items') + kpi('#/stock?level=OUT', d.outCount, 'Out of stock', d.outCount ? 'bad' : '') + kpi('#/stock?level=LOW', d.lowCount, 'Low stock', d.lowCount ? 'warn' : '') +
        kpi('#/returns/new', d.pendingReturns, 'Issues awaiting return', d.pendingReturns ? 'warn' : '') + kpi('#/stock?level=DMG', d.damagedItems, 'Items with damaged stock') + '</div>' +
        (d.openAudit ? '<div class="banner info"><span class="grow">Stock audit <b>' + esc(d.openAudit.audit_no) + '</b> is ' + esc(d.openAudit.status.toLowerCase()) + '.</span><a class="btn sm sec" href="#/audits/' + esc(d.openAudit.id) + '">Open</a></div>' : '') +
        '<div class="grid2"><div class="card"><h2><span class="grow">Stock alerts</span><a class="btn sm ghost" href="/api/export/alerts?format=pdf">PDF</a></h2>' +
        (alertRows ? '<div class="table-wrap"><table><thead><tr><th>Alert</th><th>Code</th><th>Item</th><th class="r">Stock</th><th class="r">Min</th></tr></thead><tbody>' + alertRows + '</tbody></table></div>' : '<div class="empty">No low or out-of-stock items.</div>') + '</div>' +
        '<div class="card"><h2>Recent transactions</h2>' + (d.recent.length ? '<div class="table-wrap"><table><thead><tr><th>Slip no.</th><th>Date</th><th>Party</th><th>Status</th></tr></thead><tbody>' +
        d.recent.map(function (r) { return '<tr class="click" data-href="#/' + r.kind + '/' + esc(r.id) + '"><td class="mono">' + esc(r.no) + '</td><td class="nw">' + dmy(r.date) + '</td><td>' + esc(r.party) + '</td><td>' + status(r.status) + '</td></tr>'; }).join('') + '</tbody></table></div>' : '<div class="empty">No transactions yet.</div>') +
        '<p class="hint" style="margin-top:10px">This month: ' + d.month.grn + ' GRN · ' + d.month.mis + ' issue' + (d.month.mis === 1 ? '' : 's') + ' · ' + d.month.returns + ' return' + (d.month.returns === 1 ? '' : 's') + '</p></div></div>';
      wireRowLinks(c);
    }, showError(c));
  }
  function wireRowLinks(root) { $all('tr[data-href]', root).forEach(function (tr) { tr.onclick = function () { location.hash = tr.dataset.href; }; }); }
  function showError(c) { return function (e) { var t = $('.content') || c; t.insertAdjacentHTML('beforeend', '<div class="banner bad">' + esc(e.message) + '</div>'); }; }

  // ================= stock & items =================
  function viewStock(id) {
    if (id) return itemDetail(id);
    var level = (location.hash.split('?')[1] || '').replace('level=', '');
    var c = shell('Stock & Items', '<div class="toolbar"><input id="q" placeholder="Search code, name, category" style="max-width:320px"><div class="chips" id="chips"></div><span class="grow"></span>' +
      '<button class="btn" id="add">+ New item</button><a class="btn sec" href="/api/export/stock?format=xlsx">Excel</a><a class="btn sec" href="/api/export/stock?format=pdf">PDF</a><a class="btn sec" href="/api/export/stock?format=csv">CSV</a></div><div id="list"></div>');
    var chips = [['', 'All'], ['OUT', 'Out of stock'], ['LOW', 'Low'], ['DMG', 'Has damaged'], ['RET', 'Out with people']];
    function drawChips() { $('#chips', c).innerHTML = chips.map(function (ch) { return '<button class="chip ' + (level === ch[0] ? 'on' : '') + '" data-l="' + ch[0] + '">' + ch[1] + '</button>'; }).join(''); $all('#chips .chip', c).forEach(function (b) { b.onclick = function () { level = b.dataset.l; drawChips(); draw(); }; }); }
    function draw() {
      var q = $('#q', c).value.trim().toLowerCase();
      var rows = S.items.filter(function (i) {
        if (q && (i.code + ' ' + i.name + ' ' + catName(i.category)).toLowerCase().indexOf(q) < 0) return false;
        if (level === 'OUT' || level === 'LOW') return i.level === level;
        if (level === 'DMG') return i.damagedQty > 0;
        if (level === 'RET') return i.outWithPeople > 0;
        return true;
      });
      $('#list', c).innerHTML = '<div class="table-wrap"><table><thead><tr><th>Code</th><th>Item</th><th class="hide-sm">Category</th><th class="hide-sm">Location</th><th class="r">Good stock</th><th class="r">Damaged</th><th class="r hide-sm">Out (returnable)</th><th class="r hide-sm">Min</th><th>Status</th></tr></thead><tbody>' +
        (rows.length ? rows.map(function (i) { return '<tr class="click" data-href="#/stock/' + esc(i.id) + '"><td class="mono">' + esc(i.code) + '</td><td>' + esc(i.name) + (i.returnable ? ' <span class="hint">· returnable</span>' : '') + '</td><td class="hide-sm">' + esc(catName(i.category, true)) + '</td><td class="hide-sm">' + esc(i.location) + '</td><td class="r"><b>' + num(i.goodQty) + '</b> ' + esc(i.uom) + '</td><td class="r">' + (i.damagedQty ? num(i.damagedQty) : '') + '</td><td class="r hide-sm">' + (i.outWithPeople ? num(i.outWithPeople) : '') + '</td><td class="r hide-sm">' + num(i.minLevel) + '</td><td>' + status(i.level) + '</td></tr>'; }).join('')
          : '<tr><td colspan="9" class="empty">No items' + (S.items.length ? ' match.' : ' yet. Add your first item.') + '</td></tr>') + '</tbody></table></div><p class="hint">' + rows.length + ' item(s). Stock updates live as transactions are saved.</p>';
      wireRowLinks(c);
    }
    $('#q', c).oninput = debounce(draw, 150);
    $('#add', c).onclick = function () { itemDialog(null); };
    drawChips();
    loadItems(true).then(draw, showError(c));
  }

  function itemDialog(item) {
    var u = S.uoms.map(function (x) { return '<option' + (item && item.uom === x ? ' selected' : '') + '>' + x + '</option>'; }).join('');
    var m = modal(item ? 'Edit item ' + item.code : 'New item',
      '<div class="form">' +
      (item ? '<div><label>Item code</label><input disabled value="' + esc(item.code) + '"></div>' : '') +
      '<div class="wide"><label class="req">Item name / description</label><input id="f-name" maxlength="120" value="' + esc(item ? item.name : '') + '"></div>' +
      (item ? '<div><label>Category</label><input disabled value="' + esc(catName(item.category)) + '"></div>'
        : '<div><label class="req">Category</label><select id="f-cat"><option value="">Choose…</option>' + Object.keys(S.categories).map(function (k) { return '<option value="' + k + '">' + esc(k + ' – ' + S.categories[k]) + '</option>'; }).join('') + '</select><span class="hint" id="f-next">The item code is made from the category, e.g. BHLS-ELE-0001.</span></div>') +
      '<div><label class="req">Unit</label><select id="f-uom">' + u + '</select></div>' +
      '<div><label>Minimum stock level (alert)</label><input id="f-min" class="num" type="number" min="0" step="any" value="' + esc(item ? item.minLevel : 0) + '"></div>' +
      '<div><label>Storage location</label><input id="f-loc" maxlength="60" value="' + esc(item ? item.location : '') + '"></div>' +
      (item ? '' : '<div><label>Opening stock</label><input id="f-open" class="num" type="number" min="0" step="any" placeholder="0"></div>') +
      '<div><label>&nbsp;</label><label class="check"><input type="checkbox" id="f-ret"' + (item && item.returnable ? ' checked' : '') + '> Returnable (tools, rigging, equipment)</label></div>' +
      '<div class="wide"><label>Remarks</label><input id="f-rem" maxlength="300" value="' + esc(item ? item.remarks : '') + '"></div></div>' +
      (item && isAdmin() ? '<p><label class="check"><input type="checkbox" id="f-act"' + (item.active ? ' checked' : '') + '> Active</label></p>' : ''),
      '<button class="btn ghost" data-c>Cancel</button><button class="btn" data-ok>' + (item ? 'Save changes' : 'Create item') + '</button>');
    $('[data-c]', m.el).onclick = m.close;
    $('[data-ok]', m.el).onclick = function () {
      var b = this; busy(b, true);
      var d = { name: $('#f-name', m.el).value, uom: $('#f-uom', m.el).value, minLevel: Number($('#f-min', m.el).value || 0), location: $('#f-loc', m.el).value, returnable: $('#f-ret', m.el).checked, remarks: $('#f-rem', m.el).value };
      if (!item) { d.category = $('#f-cat', m.el).value; d.openingQty = Number($('#f-open', m.el).value || 0); }
      if (item && $('#f-act', m.el)) d.active = $('#f-act', m.el).checked;
      (item ? send('PUT', '/api/items/' + item.id, d) : send('POST', '/api/items', d)).then(function (r) { m.close(); toast((item ? 'Saved ' : 'Created ') + r.code, 'ok'); S.itemsAt = 0; route(); }, function (e) { busy(b, false); m.err(e.message); });
    };
    $('#f-name', m.el).focus();
  }

  function itemDetail(id) {
    var c = shell('Item', '<div id="it"><p class="hint">Loading…</p></div>');
    Promise.all([get('/api/items/' + id), get('/api/items/' + id + '/ledger')]).then(function (r) {
      var i = r[0], led = r[1];
      $('.top h1').textContent = i.code + ' — ' + i.name;
      $('#it', c).innerHTML = '<div class="toolbar"><a class="btn ghost" href="#/stock">← All items</a><span class="grow"></span><button class="btn sec" id="ed">Edit item</button>' +
        (isAdmin() && i.damagedQty > 0 ? '<button class="btn sec" id="dm">Damaged stock…</button>' : '') + '<a class="btn sec" href="/api/export/ledger?format=xlsx&itemId=' + esc(i.id) + '&from=2000-01-01">Ledger Excel</a></div>' +
        '<div class="kpis"><div class="kpi"><b>' + num(i.goodQty) + '</b><span>Good stock (' + esc(i.uom) + ')</span></div><div class="kpi ' + (i.damagedQty ? 'warn' : '') + '"><b>' + num(i.damagedQty) + '</b><span>Damaged</span></div>' +
        '<div class="kpi"><b>' + num(i.outWithPeople) + '</b><span>Out with people (returnable)</span></div><div class="kpi"><b>' + num(i.minLevel) + '</b><span>Minimum level</span></div><div class="kpi"><b style="font-size:16px">' + status(i.level) + '</b><span>Status</span></div></div>' +
        '<div class="card"><div class="kv"><div><b>Category</b>' + esc(catName(i.category) || '—') + '</div><div><b>Location</b>' + esc(i.location || '—') + '</div><div><b>Returnable</b>' + (i.returnable ? 'Yes' : 'No') + '</div><div><b>Active</b>' + (i.active ? 'Yes' : 'No') + '</div><div><b>Remarks</b>' + esc(i.remarks || '—') + '</div></div></div>' +
        '<div class="card"><h2>Stock movements</h2><div class="table-wrap"><table><thead><tr><th>Date</th><th>Type</th><th>Ref no.</th><th class="r">In</th><th class="r">Out</th><th class="r">Damaged ±</th><th class="r">Lost</th><th class="r">Balance</th><th class="hide-sm">By</th><th class="hide-sm">Note</th></tr></thead><tbody>' +
        (led.length ? led.slice().reverse().map(function (l) { var dmg = l.damaged_in - l.damaged_out; return '<tr><td class="nw">' + dmy(l.txn_date) + '</td><td>' + esc(l.txn_type.replace(/_/g, ' ')) + '</td><td class="mono">' + esc(l.ref_no) + '</td><td class="r">' + (l.good_in ? num(l.good_in) : '') + '</td><td class="r">' + (l.good_out ? num(l.good_out) : '') + '</td><td class="r">' + (dmg ? (dmg > 0 ? '+' : '') + num(dmg) : '') + '</td><td class="r">' + (l.lost ? num(l.lost) : '') + '</td><td class="r"><b>' + num(l.good_balance) + '</b></td><td class="hide-sm">' + esc(l.username || '') + '</td><td class="hide-sm">' + esc(l.note) + '</td></tr>'; }).join('') : '<tr><td colspan="10" class="empty">No movements yet.</td></tr>') +
        '</tbody></table></div></div>';
      $('#ed', c).onclick = function () { itemDialog(i); };
      if ($('#dm', c)) $('#dm', c).onclick = function () {
        var m = modal('Damaged stock — ' + i.code, '<p>Damaged stock: <b>' + num(i.damagedQty) + ' ' + esc(i.uom) + '</b></p><div class="form"><div><label class="req">Action</label><select id="da"><option value="REPAIRED">Repaired → back to good stock</option><option value="SCRAPPED">Scrapped / written off</option></select></div><div><label class="req">Quantity</label><input id="dq" class="num" type="number" min="0" step="any"></div><div class="wide"><label class="req">Note</label><input id="dn" maxlength="200"></div></div>',
          '<button class="btn" data-ok>Save</button>');
        $('[data-ok]', m.el).onclick = function () { send('POST', '/api/stock/damaged', { itemId: i.id, action: $('#da', m.el).value, quantity: Number($('#dq', m.el).value), note: $('#dn', m.el).value }).then(function () { m.close(); toast('Saved', 'ok'); route(); }, function (e) { m.err(e.message); }); };
      };
    }, showError(c));
  }

  // ================= document lists =================
  var KIND = {
    grn: { title: 'GRN Inward', one: 'GRN', party: 'Supplier', newLabel: '+ New GRN', report: 'grn' },
    mis: { title: 'Material Issue (MIS)', one: 'Issue slip', party: 'Issued to', newLabel: '+ Issue material', report: 'mis' },
    returns: { title: 'Material Returns', one: 'Return slip', party: 'Returned by', newLabel: '+ New return', report: 'returns' },
    audits: { title: 'Stock Audit', one: 'Stock audit', party: 'Title', newLabel: '+ Start stock audit', report: null },
  };
  function viewList(kind) {
    var k = KIND[kind];
    var c = shell(k.title, '<div class="toolbar"><input id="q" placeholder="Search slip no. or name" style="max-width:260px"><input type="date" id="from" value="' + monthStart() + '" style="max-width:160px"><input type="date" id="to" value="' + today() + '" style="max-width:160px">' +
      '<span class="grow"></span>' + (kind === 'audits' ? '<button class="btn" id="newA">' + k.newLabel + '</button>' : '<a class="btn" href="#/' + kind + '/new">' + k.newLabel + '</a>') +
      (k.report ? '<a class="btn sec" id="xx">Excel</a><a class="btn sec" id="xp">PDF</a>' : '') + '</div><div id="list"><p class="hint">Loading…</p></div>');
    function load() {
      var qs = '?from=' + $('#from', c).value + '&to=' + $('#to', c).value + '&q=' + encodeURIComponent($('#q', c).value);
      if (k.report) { $('#xx', c).href = '/api/export/' + k.report + '?format=xlsx&from=' + $('#from', c).value + '&to=' + $('#to', c).value; $('#xp', c).href = '/api/export/' + k.report + '?format=pdf&from=' + $('#from', c).value + '&to=' + $('#to', c).value; }
      get('/api/' + kind + qs).then(function (rows) {
        var extra = kind === 'mis' ? '<th>Site</th><th>Returns</th>' : kind === 'returns' ? '<th>Against MIS</th><th>Type</th>' : '';
        $('#list', c).innerHTML = '<div class="table-wrap"><table><thead><tr><th>Slip no.</th><th>Date</th><th>' + k.party + '</th>' + extra + '<th class="hide-sm">Lines</th><th>Status</th></tr></thead><tbody>' +
          (rows.length ? rows.map(function (r) {
            var ex = kind === 'mis' ? '<td>' + esc(r.site) + '</td><td>' + status(r.return_status) + '</td>' : kind === 'returns' ? '<td class="mono">' + esc(r.mis_no) + '</td><td>' + status(r.return_type) + '</td>' : '';
            return '<tr class="click" data-href="#/' + kind + '/' + esc(r.id) + '"><td class="mono"><b>' + esc(r.no) + '</b></td><td class="nw">' + dmy(r.date) + '</td><td>' + esc(r.party) + '</td>' + ex + '<td class="hide-sm">' + (r.lines === undefined ? '' : r.lines) + '</td><td>' + status(r.status) + '</td></tr>';
          }).join('') : '<tr><td colspan="7" class="empty">Nothing in this date range.</td></tr>') + '</tbody></table></div>';
        wireRowLinks(c);
      }, showError(c));
    }
    ['from', 'to'].forEach(function (x) { $('#' + x, c).onchange = load; });
    $('#q', c).oninput = debounce(load, 300);
    if (kind === 'audits') $('#newA', c).onclick = newAuditDialog;
    load();
  }

  // ================= line editor (GRN / MIS) =================
  function lineEditor(c, kind) {
    var tbody = $('#lines tbody', c);
    function addLine() {
      var tr = document.createElement('tr');
      tr.innerHTML = '<td><input list="dl-items" class="li" placeholder="Type code or name"></td><td class="r stockcell hint"></td><td><input type="number" class="num lq" min="0" step="any" style="max-width:110px"></td>' +
        (kind === 'grn' ? '<td class="hide-sm"><input type="number" class="num lr" min="0" step="any" style="max-width:110px" placeholder="optional"></td>' : '<td class="c"><input type="checkbox" class="lret" style="width:auto;min-height:0"></td>') +
        '<td class="hide-sm"><input class="lrem" maxlength="120"></td><td><button type="button" class="btn ghost sm" title="Remove line">✕</button></td>';
      tbody.appendChild(tr);
      var li = $('.li', tr);
      li.addEventListener('change', function () {
        var it = itemFromLabel(li.value);
        $('.stockcell', tr).innerHTML = it ? num(it.goodQty) + ' ' + esc(it.uom) : (li.value ? '<span style="color:var(--bad)">Not found</span>' : '');
        if (it) { li.value = itemLabel(it); if (kind === 'mis') $('.lret', tr).checked = it.returnable; $('.lq', tr).focus(); }
      });
      $('button', tr).onclick = function () { tr.remove(); if (!tbody.children.length) addLine(); };
      c.querySelector('form').dataset.dirty = '1';
      return tr;
    }
    $('#addLine', c).onclick = function () { $('.li', addLine()).focus(); };
    addLine();
    return function collect() {
      return $all('tr', tbody).map(function (tr, i) {
        var raw = $('.li', tr).value.trim(); var q = $('.lq', tr).value;
        if (!raw && !q) return null;
        var it = itemFromLabel(raw);
        if (!it) throw new Error('Line ' + (i + 1) + ': choose an item from the list');
        var l = { itemId: it.id, qty: Number(q), remarks: $('.lrem', tr).value, _item: it };
        if (kind === 'grn') { var r = $('.lr', tr).value; if (r !== '') l.rate = Number(r); } else l.returnable = $('.lret', tr).checked;
        return l;
      }).filter(Boolean);
    };
  }

  function docForm(kind) {
    var isGrn = kind === 'grn';
    var head = isGrn
      ? '<div><label class="req">GRN date</label><input type="date" name="date" value="' + today() + '" max="' + today() + '"></div><div class="wide"><label class="req">Supplier</label><input name="supplier" maxlength="120"></div>' +
        '<div><label>Invoice / DC no.</label><input name="invoiceNo" maxlength="60"></div><div><label>Invoice date</label><input type="date" name="invoiceDate" max="' + today() + '"></div><div><label>PO no.</label><input name="poNo" maxlength="60"></div><div><label>Vehicle no.</label><input name="vehicleNo" maxlength="30"></div>'
      : '<div><label class="req">Issue date</label><input type="date" name="date" value="' + today() + '" max="' + today() + '"></div><div><label class="req">Issued to (person)</label><input name="issuedTo" maxlength="100"></div><div><label>Employee code</label><input name="empCode" maxlength="30"></div>' +
        '<div><label>Department</label><input name="department" maxlength="60"></div><div><label>Site / location</label><input name="site" maxlength="80"></div><div class="wide"><label>Purpose / job</label><input name="purpose" maxlength="200"></div>';
    var c = shell(isGrn ? 'New GRN — goods inward' : 'Issue material (MIS)',
      '<form id="df" autocomplete="off"><div class="card"><h2>' + (isGrn ? 'Receipt details' : 'Issue details') + '</h2><div class="form">' + head + '</div></div>' +
      '<div class="card"><h2><span class="grow">Items</span><button type="button" class="btn sec sm" id="addLine">+ Add line</button></h2><div class="table-wrap lines"><table id="lines"><thead><tr><th style="min-width:260px">Item</th><th class="r">In stock</th><th class="r">Qty</th>' +
      (isGrn ? '<th class="r hide-sm">Rate</th>' : '<th class="c">Returnable</th>') + '<th class="hide-sm">Remarks</th><th></th></tr></thead><tbody></tbody></table></div>' +
      '<div style="margin-top:12px"><label>Remarks</label><input name="remarks" maxlength="300"></div></div>' +
      '<div class="toolbar"><span class="grow"></span><a class="btn ghost" href="#/' + kind + '">Cancel</a><button class="btn" id="save">' + (isGrn ? 'Save GRN' : 'Save issue slip') + '</button></div><div class="err" id="fe"></div></form>' +
      '<div id="dl"></div>');
    var key = uuid(); // one idempotency key per form: retries and offline replays never duplicate
    loadItems(true).then(function () {
      $('#dl', c).innerHTML = itemDatalist();
      var collect = lineEditor(c, kind);
      $('#df', c).onsubmit = function (e) {
        e.preventDefault();
        var btn = $('#save', c); var fe = $('#fe', c); fe.textContent = '';
        var d = {}; $all('#df .form [name], #df input[name="remarks"]', c).forEach(function (i) { d[i.name] = i.value.trim(); });
        try { d.lines = collect(); } catch (er) { fe.textContent = er.message; return; }
        if (!d.lines.length) { fe.textContent = 'Add at least one item line'; return; }
        if (!isGrn) { var short = d.lines.filter(function (l) { return l.qty > l._item.goodQty; }); if (short.length && navigator.onLine) { fe.textContent = 'Not enough stock: ' + short.map(function (l) { return l._item.code + ' (' + num(l._item.goodQty) + ' available)'; }).join(', '); return; } }
        d.lines.forEach(function (l) { delete l._item; });
        busy(btn, true);
        send('POST', '/api/' + kind, d, { key: key, queue: true, label: (isGrn ? 'GRN from ' + d.supplier : 'Issue to ' + d.issuedTo) + ' · ' + d.lines.length + ' line(s)' }).then(function (r) {
          $('#df', c).dataset.dirty = '';
          if (r.queued) { location.hash = '#/queue'; return; }
          toast((isGrn ? 'GRN ' + r.grn_no : 'Issue slip ' + r.mis_no) + ' saved', 'ok');
          S.itemsAt = 0; location.hash = '#/' + kind + '/' + r.id;
        }, function (e) { busy(btn, false); fe.textContent = e.message; });
      };
    }, showError(c));
  }

  // ================= document detail =================
  function docBar(kind, d) {
    return '<div class="toolbar"><a class="btn ghost" href="#/' + kind + '">← ' + KIND[kind].title + '</a><span class="grow"></span>' +
      '<a class="btn" href="/print/' + kind + '/' + esc(d.id) + '" target="_blank" rel="noopener">Print slip</a>' +
      (isAdmin() && d.status === 'POSTED' ? '<button class="btn danger" id="can">Cancel slip</button>' : '') + '</div>' +
      (d.status === 'CANCELLED' ? '<div class="banner bad"><span class="grow">Cancelled ' + dts(d.cancelled_at) + ': ' + esc(d.cancel_reason) + '</span></div>' : '');
  }
  function wireCancel(c, kind, d, no) {
    if ($('#can', c)) $('#can', c).onclick = function () { ask('Cancel ' + no, 'Reason', { required: true, danger: true, ok: 'Cancel slip', text: 'Cancelling reverses the stock movement. This is recorded in the audit history.' }).then(function (reason) { if (!reason) return; send('POST', '/api/' + kind + '/' + d.id + '/cancel', { reason: reason }).then(function () { toast(no + ' cancelled', 'ok'); route(); }, function (e) { toast(e.message, 'bad'); }); }); };
  }

  function viewGrn(id) {
    var c = shell('GRN', '<p class="hint">Loading…</p>');
    get('/api/grn/' + id).then(function (g) {
      $('.top h1').textContent = 'GRN ' + g.grn_no;
      c.innerHTML = '<div id="netBanner"></div>' + docBar('grn', g) + '<div class="card"><div class="kv"><div><b>GRN no.</b><span class="mono">' + esc(g.grn_no) + '</span></div><div><b>Date</b>' + dmy(g.grn_date) + '</div><div><b>Supplier</b>' + esc(g.supplier) + '</div><div><b>Invoice / DC</b>' + esc(g.invoice_no || '—') + (g.invoice_date ? ' · ' + dmy(g.invoice_date) : '') + '</div><div><b>PO no.</b>' + esc(g.po_no || '—') + '</div><div><b>Vehicle</b>' + esc(g.vehicle_no || '—') + '</div><div><b>Status</b>' + status(g.status) + '</div><div><b>Prepared by</b>' + esc(g.created_name) + '</div></div>' +
        '<div class="table-wrap"><table><thead><tr><th>#</th><th>Code</th><th>Item</th><th class="r">Qty</th><th>Unit</th><th class="r">Rate</th><th>Remarks</th></tr></thead><tbody>' + g.lines.map(function (l) { return '<tr><td>' + l.line_no + '</td><td class="mono">' + esc(l.code) + '</td><td>' + esc(l.name) + '</td><td class="r"><b>' + num(l.qty) + '</b></td><td>' + esc(l.uom) + '</td><td class="r">' + num(l.rate) + '</td><td>' + esc(l.remarks) + '</td></tr>'; }).join('') + '</tbody></table></div>' + (g.remarks ? '<p><b>Remarks:</b> ' + esc(g.remarks) + '</p>' : '') + '</div>';
      wireCancel(c, 'grn', g, g.grn_no); renderNetBanner();
    }, showError(c));
  }

  function viewMis(id) {
    var c = shell('Issue slip', '<p class="hint">Loading…</p>');
    get('/api/mis/' + id).then(function (m) {
      $('.top h1').textContent = 'Issue slip ' + m.mis_no;
      var canReturn = m.status === 'POSTED' && m.lines.some(function (l) { return l.outstanding > 0; });
      c.innerHTML = '<div id="netBanner"></div>' + docBar('mis', m) + '<div class="card"><h2><span class="grow">Details</span>' + (canReturn ? '<a class="btn sm" href="#/returns/new?mis=' + esc(m.id) + '">Record return</a>' : '') + '</h2>' +
        '<div class="kv"><div><b>MIS no.</b><span class="mono">' + esc(m.mis_no) + '</span></div><div><b>Date</b>' + dmy(m.mis_date) + '</div><div><b>Issued to</b>' + esc(m.issued_to) + (m.emp_code ? ' (' + esc(m.emp_code) + ')' : '') + '</div><div><b>Department</b>' + esc(m.department || '—') + '</div><div><b>Site</b>' + esc(m.site || '—') + '</div><div><b>Purpose</b>' + esc(m.purpose || '—') + '</div><div><b>Return status</b>' + status(m.return_status) + '</div><div><b>Prepared by</b>' + esc(m.created_name) + '</div></div>' +
        '<div class="table-wrap"><table><thead><tr><th>#</th><th>Code</th><th>Item</th><th class="r">Issued</th><th>Unit</th><th class="c">Returnable</th><th class="r">Good back</th><th class="r">Damaged</th><th class="r">Lost</th><th class="r">Pending</th></tr></thead><tbody>' +
        m.lines.map(function (l) { return '<tr><td>' + l.line_no + '</td><td class="mono">' + esc(l.code) + '</td><td>' + esc(l.name) + '</td><td class="r"><b>' + num(l.qty) + '</b></td><td>' + esc(l.uom) + '</td><td class="c">' + (l.returnable ? 'Yes' : 'No') + '</td><td class="r">' + (l.ret_good ? num(l.ret_good) : '') + '</td><td class="r">' + (l.ret_damaged ? num(l.ret_damaged) : '') + '</td><td class="r">' + (l.ret_lost ? num(l.ret_lost) : '') + '</td><td class="r">' + (l.returnable && l.outstanding ? '<b>' + num(l.outstanding) + '</b>' : '') + '</td></tr>'; }).join('') + '</tbody></table></div>' +
        (m.returns.length ? '<h2 style="margin-top:16px">Returns against this slip</h2><div class="table-wrap"><table><tbody>' + m.returns.map(function (r) { return '<tr class="click" data-href="#/returns/' + esc(r.id) + '"><td class="mono">' + esc(r.rtn_no) + '</td><td class="nw">' + dmy(r.rtn_date) + '</td><td>' + status(r.return_type) + '</td><td>' + status(r.status) + '</td></tr>'; }).join('') + '</tbody></table></div>' : '') + '</div>';
      wireCancel(c, 'mis', m, m.mis_no); wireRowLinks(c); renderNetBanner();
    }, showError(c));
  }

  function viewReturn(id) {
    var c = shell('Return slip', '<p class="hint">Loading…</p>');
    get('/api/returns/' + id).then(function (r) {
      $('.top h1').textContent = 'Return slip ' + r.rtn_no;
      c.innerHTML = '<div id="netBanner"></div>' + docBar('returns', r) + '<div class="card"><div class="kv"><div><b>Return no.</b><span class="mono">' + esc(r.rtn_no) + '</span></div><div><b>Date</b>' + dmy(r.rtn_date) + '</div><div><b>Against MIS</b><a href="#/mis/' + esc(r.mis_id) + '" class="mono">' + esc(r.mis_no) + '</a></div><div><b>Returned by</b>' + esc(r.returned_by) + '</div><div><b>Type</b>' + status(r.return_type) + '</div><div><b>Status</b>' + status(r.status) + '</div></div>' +
        '<div class="table-wrap"><table><thead><tr><th>Code</th><th>Item</th><th class="r">Issued</th><th class="r">Good</th><th class="r">Damaged</th><th class="r">Lost</th><th>Unit</th><th>Remarks</th></tr></thead><tbody>' +
        r.lines.map(function (l) { return '<tr><td class="mono">' + esc(l.code) + '</td><td>' + esc(l.name) + '</td><td class="r">' + num(l.issued_qty) + '</td><td class="r">' + (l.qty_good ? '<b>' + num(l.qty_good) + '</b>' : '') + '</td><td class="r">' + (l.qty_damaged ? num(l.qty_damaged) : '') + '</td><td class="r">' + (l.qty_lost ? num(l.qty_lost) : '') + '</td><td>' + esc(l.uom) + '</td><td>' + esc(l.remarks) + '</td></tr>'; }).join('') + '</tbody></table></div></div>';
      wireCancel(c, 'returns', r, r.rtn_no); renderNetBanner();
    }, showError(c));
  }

  // ================= new return (partial / full; good / damaged / lost) =================
  function newReturn() {
    var misId = ((location.hash.split('?')[1] || '').match(/mis=([^&]+)/) || [])[1];
    var c = shell('Record a return', '<div id="pick"></div><div id="rf"></div>');
    if (!misId) {
      $('#pick', c).innerHTML = '<div class="card"><h2>Choose the issue slip being returned</h2><input id="q" placeholder="Search MIS no. or person"><div id="ml" style="margin-top:10px"></div></div>';
      var load = function () {
        get('/api/mis?from=2000-01-01&q=' + encodeURIComponent($('#q', c).value)).then(function (rows) {
          rows = rows.filter(function (r) { return r.status === 'POSTED' && (r.return_status === 'PENDING' || r.return_status === 'PARTIAL'); });
          $('#ml', c).innerHTML = '<div class="table-wrap"><table><thead><tr><th>MIS no.</th><th>Date</th><th>Issued to</th><th>Site</th><th>Return status</th></tr></thead><tbody>' +
            (rows.length ? rows.map(function (r) { return '<tr class="click" data-href="#/returns/new?mis=' + esc(r.id) + '"><td class="mono"><b>' + esc(r.no) + '</b></td><td class="nw">' + dmy(r.date) + '</td><td>' + esc(r.party) + '</td><td>' + esc(r.site) + '</td><td>' + status(r.return_status) + '</td></tr>'; }).join('') : '<tr><td colspan="5" class="empty">No issue slips are waiting for a return.</td></tr>') + '</tbody></table></div>';
          wireRowLinks(c);
        }, showError(c));
      };
      $('#q', c).oninput = debounce(load, 300);
      return load();
    }
    var key = uuid();
    get('/api/mis/' + misId).then(function (m) {
      var lines = m.lines.filter(function (l) { return l.outstanding > 0; });
      $('#rf', c).innerHTML = '<form id="df"><div class="card"><h2>Return against ' + esc(m.mis_no) + ' — issued to ' + esc(m.issued_to) + ' on ' + dmy(m.mis_date) + '</h2><div class="form">' +
        '<div><label class="req">Return date</label><input type="date" name="date" value="' + today() + '" min="' + m.mis_date + '" max="' + today() + '"></div><div><label class="req">Returned by</label><input name="returnedBy" value="' + esc(m.issued_to) + '" maxlength="100"></div><div class="wide"><label>Remarks</label><input name="remarks" maxlength="300"></div></div></div>' +
        '<div class="card"><h2><span class="grow">Items</span><button type="button" class="btn sec sm" id="allGood">Everything back in good condition</button></h2>' +
        '<p class="hint">Enter how many came back <b>good</b>, <b>damaged</b> or are <b>lost</b>. Leave a line at 0 if nothing came back yet (partial return).</p><div class="table-wrap lines"><table><thead><tr><th>Item</th><th class="r">Pending</th><th class="r">Good</th><th class="r">Damaged</th><th class="r">Lost</th><th class="hide-sm">Remarks</th></tr></thead><tbody>' +
        lines.map(function (l) { return '<tr data-id="' + esc(l.id) + '" data-out="' + l.outstanding + '"><td><span class="mono">' + esc(l.code) + '</span> ' + esc(l.name) + (l.returnable ? '' : ' <span class="hint">(consumable)</span>') + '</td><td class="r"><b>' + num(l.outstanding) + '</b> ' + esc(l.uom) + '</td><td><input type="number" class="num rg" min="0" step="any" value="0"></td><td><input type="number" class="num rd" min="0" step="any" value="0"></td><td><input type="number" class="num rl" min="0" step="any" value="0"></td><td class="hide-sm"><input class="rr" maxlength="120"></td></tr>'; }).join('') +
        '</tbody></table></div></div><div class="toolbar"><span class="grow"></span><a class="btn ghost" href="#/returns">Cancel</a><button class="btn" id="save">Save return</button></div><div class="err" id="fe"></div></form>';
      $('#allGood', c).onclick = function () { $all('tr[data-id]', c).forEach(function (tr) { $('.rg', tr).value = tr.dataset.out; $('.rd', tr).value = 0; $('.rl', tr).value = 0; }); };
      $('#df', c).onsubmit = function (e) {
        e.preventDefault();
        var fe = $('#fe', c); fe.textContent = '';
        var d = { misId: m.id, date: $('[name=date]', c).value, returnedBy: $('[name=returnedBy]', c).value, remarks: $('[name=remarks]', c).value, lines: [] };
        var problem = '';
        $all('tr[data-id]', c).forEach(function (tr) {
          var g = Number($('.rg', tr).value || 0), dm = Number($('.rd', tr).value || 0), ls = Number($('.rl', tr).value || 0);
          if (g + dm + ls > Number(tr.dataset.out) + 1e-9) problem = 'A line returns more than is pending';
          if (g + dm + ls > 0) d.lines.push({ misLineId: tr.dataset.id, good: g, damaged: dm, lost: ls, remarks: $('.rr', tr).value });
        });
        if (problem) { fe.textContent = problem; return; }
        if (!d.lines.length) { fe.textContent = 'Enter at least one returned quantity'; return; }
        var btn = $('#save', c); busy(btn, true);
        send('POST', '/api/returns', d, { key: key, queue: true, label: 'Return against ' + m.mis_no + ' · ' + d.lines.length + ' line(s)' }).then(function (r) {
          if (r.queued) { location.hash = '#/queue'; return; }
          toast('Return ' + r.rtn_no + ' saved (' + r.return_type.toLowerCase() + ')', 'ok'); S.itemsAt = 0; location.hash = '#/returns/' + r.id;
        }, function (er) { busy(btn, false); fe.textContent = er.message; });
      };
    }, showError(c));
  }

  // ================= stock audit =================
  function newAuditDialog() {
    var m = modal('Start a stock audit', '<div class="form"><div><label class="req">Audit date</label><input type="date" id="ad" value="' + today() + '" max="' + today() + '"></div><div class="wide"><label>Title</label><input id="at" maxlength="100" placeholder="e.g. Monthly physical count — December"></div></div><p class="hint">All active items are listed with their current system stock. Count them and enter the physical quantity. An Admin then posts the differences as stock adjustments.</p>',
      '<button class="btn ghost" data-c>Cancel</button><button class="btn" data-ok>Start audit</button>');
    $('[data-c]', m.el).onclick = m.close;
    $('[data-ok]', m.el).onclick = function () { send('POST', '/api/audits', { date: $('#ad', m.el).value, title: $('#at', m.el).value }).then(function (a) { m.close(); location.hash = '#/audits/' + a.id; }, function (e) { m.err(e.message); }); };
  }
  function viewAudit(id) {
    var c = shell('Stock audit', '<p class="hint">Loading…</p>');
    get('/api/audits/' + id).then(function (a) {
      $('.top h1').textContent = 'Stock audit ' + a.audit_no;
      var draft = a.status === 'DRAFT';
      var counted = a.lines.filter(function (l) { return l.physical_qty !== null; }).length;
      var diffs = a.lines.filter(function (l) { return l.variance; }).length;
      c.innerHTML = '<div id="netBanner"></div><div class="toolbar"><a class="btn ghost" href="#/audits">← Stock audits</a><span class="grow"></span><a class="btn sec" href="/print/audits/' + esc(a.id) + '" target="_blank" rel="noopener">Print count sheet</a><a class="btn sec" href="/api/export/stock-audit?format=xlsx&id=' + esc(a.id) + '">Excel</a>' +
        (draft ? '<button class="btn sec" id="sv">Save counts</button>' : '') +
        (draft && isAdmin() ? '<button class="btn danger" id="dc">Discard</button><button class="btn" id="po">Post adjustments</button>' : '') + '</div>' +
        (draft && !isAdmin() ? '<div class="banner info"><span class="grow">Enter the physical counts and save. An Admin posts the differences to stock.</span></div>' : '') +
        '<div class="card"><div class="kv"><div><b>Audit no.</b><span class="mono">' + esc(a.audit_no) + '</span></div><div><b>Date</b>' + dmy(a.audit_date) + '</div><div><b>Title</b>' + esc(a.title || '—') + '</div><div><b>Status</b>' + status(a.status) + '</div><div><b>Counted</b>' + counted + ' / ' + a.lines.length + '</div><div><b>Differences</b>' + diffs + '</div>' +
        (a.posted_name ? '<div><b>Posted by</b>' + esc(a.posted_name) + ' · ' + dts(a.posted_at) + '</div>' : '') + '</div>' +
        (draft ? '<input id="af" placeholder="Filter items" style="max-width:280px;margin-bottom:10px">' : '') +
        '<div class="table-wrap lines" id="aw"><table><thead><tr><th>Code</th><th>Item</th><th>Unit</th><th class="r">System</th><th class="r">Physical</th><th class="r">Variance</th><th class="hide-sm">Remarks</th></tr></thead><tbody>' +
        a.lines.map(function (l) { return '<tr data-id="' + esc(l.id) + '" data-sys="' + l.system_qty + '" data-f="' + esc((l.code + ' ' + l.name).toLowerCase()) + '"><td class="mono">' + esc(l.code) + '</td><td>' + esc(l.name) + '</td><td>' + esc(l.uom) + '</td><td class="r">' + num(l.system_qty) + '</td><td class="r">' + (draft ? '<input type="number" class="num pq" min="0" step="any" style="max-width:110px" value="' + (l.physical_qty === null ? '' : l.physical_qty) + '">' : num(l.physical_qty)) + '</td><td class="r var">' + varianceHtml(l.variance) + '</td><td class="hide-sm">' + (draft ? '<input class="pr" maxlength="120" value="' + esc(l.remarks) + '">' : esc(l.remarks)) + '</td></tr>'; }).join('') +
        '</tbody></table></div></div>';
      renderNetBanner();
      if (!draft) return;
      $all('.pq', c).forEach(function (inp) { inp.oninput = function () { var tr = inp.closest('tr'); $('#aw', c).dataset.dirty = '1'; $('.var', tr).innerHTML = inp.value === '' ? '' : varianceHtml(Math.round((Number(inp.value) - Number(tr.dataset.sys)) * 1000) / 1000); }; });
      $('#af', c).oninput = function () { var q = this.value.toLowerCase(); $all('#aw tbody tr', c).forEach(function (tr) { tr.style.display = !q || tr.dataset.f.indexOf(q) >= 0 ? '' : 'none'; }); };
      var save = function () { return send('PUT', '/api/audits/' + a.id + '/counts', { counts: $all('#aw tbody tr', c).map(function (tr) { return { lineId: tr.dataset.id, physicalQty: $('.pq', tr).value === '' ? null : Number($('.pq', tr).value), remarks: $('.pr', tr).value }; }) }).then(function () { $('#aw', c).dataset.dirty = ''; }); };
      $('#sv', c).onclick = function () { save().then(function () { toast('Counts saved', 'ok'); route(); }, function (e) { toast(e.message, 'bad'); }); };
      if ($('#po', c)) $('#po', c).onclick = function () { if (!confirm('Post ' + a.audit_no + '? The differences will be posted to stock.')) return; save().then(function () { return send('POST', '/api/audits/' + a.id + '/post'); }).then(function () { toast('Stock audit posted', 'ok'); S.itemsAt = 0; route(); }, function (e) { toast(e.message, 'bad'); }); };
      if ($('#dc', c)) $('#dc', c).onclick = function () { if (!confirm('Discard ' + a.audit_no + '? Stock will not change.')) return; send('POST', '/api/audits/' + a.id + '/discard').then(function () { toast('Stock audit discarded', 'ok'); route(); }, function (e) { toast(e.message, 'bad'); }); };
    }, showError(c));
  }
  function varianceHtml(v) { if (v === null || v === undefined) return ''; if (!v) return '<span class="hint">0</span>'; return '<b style="color:' + (v > 0 ? 'var(--ok)' : 'var(--bad)') + '">' + (v > 0 ? '+' : '') + num(v) + '</b>'; }

  // ================= reports =================
  function viewReports() {
    var reps = S.reports;
    var c = shell('Reports & Export', '<div class="card"><h2>Download a report</h2><div class="form"><div class="wide"><label>Report</label><select id="rp">' +
      Object.keys(reps).filter(function (k) { return k !== 'stock-audit'; }).map(function (k) { return '<option value="' + k + '">' + esc(reps[k].title) + '</option>'; }).join('') + '</select></div>' +
      '<div><label>From</label><input type="date" id="rf" value="' + monthStart() + '"></div><div><label>To</label><input type="date" id="rt" value="' + today() + '"></div></div>' +
      '<div class="toolbar" style="margin-top:14px"><a class="btn" id="x-xlsx">Excel (.xlsx)</a><a class="btn sec" id="x-pdf">PDF</a><a class="btn sec" id="x-csv">CSV</a><span class="hint" id="rh"></span></div></div>' +
      '<div class="card"><h2>Notes</h2><p class="hint">Stock balance, alerts, item master and outstanding-return reports show the position right now; the others use the date range. Slips (GRN, MIS, Return) print from their own page with BALSONS branding — use <b>Print → Save as PDF</b> for a PDF copy.</p></div>');
    function upd() {
      var k = $('#rp', c).value; var ranged = reps[k].ranged;
      $('#rf', c).disabled = $('#rt', c).disabled = !ranged;
      $('#rh', c).textContent = ranged ? '' : 'Current position — no date range needed';
      ['xlsx', 'pdf', 'csv'].forEach(function (f) { $('#x-' + f, c).href = '/api/export/' + k + '?format=' + f + (ranged ? '&from=' + $('#rf', c).value + '&to=' + $('#rt', c).value : ''); });
    }
    ['rp', 'rf', 'rt'].forEach(function (x) { $('#' + x, c).onchange = upd; });
    upd();
  }

  // ================= audit history =================
  function viewHistory() {
    var c = shell('Audit History', '<div class="toolbar"><input id="q" placeholder="Search user, action, slip no." style="max-width:280px"><input type="date" id="from" value="' + monthStart() + '" style="max-width:160px"><input type="date" id="to" value="' + today() + '" style="max-width:160px"><span class="grow"></span><a class="btn sec" id="xx">Excel</a><a class="btn sec" id="xp">PDF</a></div><div id="list"></div>');
    function load() {
      var f = $('#from', c).value, t = $('#to', c).value;
      $('#xx', c).href = '/api/export/audit-log?format=xlsx&from=' + f + '&to=' + t; $('#xp', c).href = '/api/export/audit-log?format=pdf&from=' + f + '&to=' + t;
      get('/api/audit-log?from=' + f + '&to=' + t + '&q=' + encodeURIComponent($('#q', c).value)).then(function (rows) {
        $('#list', c).innerHTML = '<div class="table-wrap"><table><thead><tr><th>When</th><th>User</th><th>Action</th><th>Ref no.</th><th class="hide-sm">Details</th></tr></thead><tbody>' +
          (rows.length ? rows.map(function (r) { return '<tr><td style="white-space:nowrap">' + dts(r.ts) + '</td><td>' + esc(r.username) + '</td><td>' + esc(r.action.replace(/_/g, ' ')) + '</td><td class="mono">' + esc(r.ref_no) + '</td><td class="hide-sm hint" style="max-width:420px;overflow-wrap:anywhere">' + esc(r.details) + '</td></tr>'; }).join('') : '<tr><td colspan="5" class="empty">No activity in this range.</td></tr>') + '</tbody></table></div><p class="hint">Every change is recorded here and copied to the Google Sheet. Entries cannot be edited from the app.</p>';
      }, showError(c));
    }
    ['from', 'to'].forEach(function (x) { $('#' + x, c).onchange = load; });
    $('#q', c).oninput = debounce(load, 300);
    load();
  }

  // ================= offline queue =================
  function viewQueue() {
    var c = shell('Offline Queue', '<div id="qq"></div>');
    outbox.all().then(function (items) {
      $('#qq', c).innerHTML = '<div class="toolbar"><span class="grow hint">Entries saved on this device while offline. Each has a unique key, so sending it again can never create a duplicate.</span><button class="btn" id="fl"' + (navigator.onLine ? '' : ' disabled') + '>Send now</button></div>' +
        '<div class="table-wrap"><table><thead><tr><th>Saved at</th><th>Entry</th><th>Status</th><th></th></tr></thead><tbody>' +
        (items.length ? items.map(function (i) { return '<tr><td>' + new Date(i.createdAt).toLocaleString() + '</td><td>' + esc(i.label) + '<br><span class="hint mono">' + esc(i.key) + '</span></td><td>' + (i.status === 'failed' ? '<span class="status s-REJECTED">NOT ACCEPTED</span><br><span class="hint">' + esc(i.error) + '</span>' : '<span class="status s-PENDING">WAITING</span>') + '</td><td>' +
          (i.status === 'failed' ? '<button class="btn sm sec" data-retry="' + esc(i.key) + '">Try again</button> ' : '') + '<button class="btn sm ghost" data-del="' + esc(i.key) + '">Discard</button></td></tr>'; }).join('') : '<tr><td colspan="4" class="empty">Nothing waiting. Everything has reached the server.</td></tr>') + '</tbody></table></div>';
      $('#fl', c).onclick = function () { flushQueue().then(route); };
      $all('[data-del]', c).forEach(function (b) { b.onclick = function () { if (confirm('Discard this entry? It has NOT been saved on the server.')) outbox.remove(b.dataset.del).then(function () { refreshQueueCount(); route(); }); }; });
      $all('[data-retry]', c).forEach(function (b) { b.onclick = function () { outbox.all().then(function (all) { var it = all.find(function (x) { return x.key === b.dataset.retry; }); it.status = 'queued'; delete it.error; return outbox.add(it); }).then(function () { return flushQueue(); }).then(route); }; });
    });
  }

  // ================= users (admin) =================
  function viewUsers() {
    var c = shell('Users', '<div class="toolbar"><span class="grow"></span><button class="btn" id="add">+ Add user</button></div><div id="list"></div>');
    get('/api/users').then(function (rows) {
      $('#list', c).innerHTML = '<div class="table-wrap"><table><thead><tr><th>User name</th><th>Name</th><th>Role</th><th>Status</th><th></th></tr></thead><tbody>' +
        rows.map(function (u) { return '<tr><td class="mono">' + esc(u.username) + '</td><td>' + esc(u.name) + '</td><td>' + ROLE_LABEL[u.role] + '</td><td>' + (u.active ? (u.lockedUntil && u.lockedUntil > new Date().toISOString() ? status('LOCKED') : status('ACTIVE')) : status('DISABLED')) + (u.mustChange ? ' <span class="hint">must change password</span>' : '') + '</td><td>' +
          '<button class="btn sm sec" data-ed="' + esc(u.id) + '">Edit</button> <button class="btn sm ghost" data-pw="' + esc(u.id) + '">Reset password</button></td></tr>'; }).join('') + '</tbody></table></div>';
      $('#add', c).onclick = function () { userDialog(null); };
      $all('[data-ed]', c).forEach(function (b) { b.onclick = function () { userDialog(rows.find(function (u) { return u.id === b.dataset.ed; })); }; });
      $all('[data-pw]', c).forEach(function (b) { b.onclick = function () {
        var m = modal('Reset password', '<label class="req">Temporary password</label><input id="tp" type="text" autocomplete="off"><p class="hint">Give it to the person privately. They must change it at next sign-in.</p>', '<button class="btn" data-ok>Reset</button>');
        $('[data-ok]', m.el).onclick = function () { send('POST', '/api/users/' + b.dataset.pw + '/password', { password: $('#tp', m.el).value }).then(function () { m.close(); toast('Password reset', 'ok'); }, function (e) { m.err(e.message); }); };
      }; });
    }, showError(c));
  }
  function userDialog(u) {
    var m = modal(u ? 'Edit ' + u.username : 'Add user', '<div class="form">' + (u ? '' : '<div><label class="req">User name</label><input id="un" autocapitalize="none" maxlength="32"></div>') +
      '<div><label class="req">Full name</label><input id="nm" maxlength="80" value="' + esc(u ? u.name : '') + '"></div><div><label class="req">Role</label><select id="rl">' + Object.keys(ROLE_LABEL).map(function (r) { return '<option value="' + r + '"' + (u && u.role === r ? ' selected' : '') + '>' + ROLE_LABEL[r] + '</option>'; }).join('') + '</select></div>' +
      (u ? '<div><label>&nbsp;</label><label class="check"><input type="checkbox" id="ac"' + (u.active ? ' checked' : '') + '> Active</label></div>' : '<div><label class="req">Temporary password</label><input id="pw" type="text" autocomplete="off"></div>') + '</div>',
      '<button class="btn ghost" data-c>Cancel</button><button class="btn" data-ok>Save</button>');
    $('[data-c]', m.el).onclick = m.close;
    $('[data-ok]', m.el).onclick = function () {
      var p = u ? send('PUT', '/api/users/' + u.id, { name: $('#nm', m.el).value, role: $('#rl', m.el).value, active: $('#ac', m.el).checked })
        : send('POST', '/api/users', { username: $('#un', m.el).value, name: $('#nm', m.el).value, role: $('#rl', m.el).value, password: $('#pw', m.el).value });
      p.then(function () { m.close(); toast('Saved', 'ok'); route(); }, function (e) { m.err(e.message); });
    };
  }

  // ================= settings & sync (admin) =================
  function viewSettings() {
    var c = shell('Settings & Sync', '<div id="ss"><p class="hint">Loading…</p></div>');
    Promise.all([get('/api/settings'), get('/api/sync/status')]).then(function (r) {
      var s = r[0], y = r[1];
      var f = function (k, label, max, wide) { return '<div' + (wide ? ' class="wide"' : '') + '><label>' + esc(label) + '</label><input data-k="' + k + '" maxlength="' + max + '" value="' + esc(s[k]) + '"></div>'; };
      $('#ss', c).innerHTML = '<div class="card"><h2>Google Sheets sync</h2>' +
        (y.sheetsEnabled ? '<div class="kv"><div><b>Status</b>' + (y.lastError ? '<span class="status s-REJECTED">RETRYING</span>' : y.pending ? '<span class="status s-PENDING">' + y.pending + ' PENDING</span>' : '<span class="status s-OK">IN SYNC</span>') + '</div><div><b>Sheet</b><a href="' + esc(y.sheetUrl) + '" target="_blank" rel="noopener">' + esc(y.sheetTitle || 'Open sheet') + '</a></div><div><b>Service account</b><span class="mono" style="font-size:12px">' + esc(y.serviceEmail) + '</span></div>' +
          '<div><b>Changes in database</b>' + num(y.localSeq) + '</div><div><b>Changes in sheet</b>' + num(y.remoteSeq) + '</div><div><b>Last sync</b>' + dts(y.lastPushAt || '') + '</div><div><b>Readable tabs refreshed</b>' + dts(y.mirrorAt || '') + '</div>' +
          (y.recovery ? '<div><b>Last restore from Sheets</b>' + dts(y.recovery.at) + ' · ' + num(y.recovery.applied) + ' changes</div>' : '') + '</div>' +
          (y.lastError ? '<div class="banner bad">' + esc(y.lastError) + (y.nextRetryAt ? ' — next try ' + dts(y.nextRetryAt) : '') + '</div>' : '') +
          '<div class="toolbar"><button class="btn" id="sp">Sync now</button></div>'
          : '<div class="banner warn"><span class="grow">Google Sheets sync is <b>not configured</b>. Every transaction is saved in the portal database only. See the README to connect a Google Sheet.</span></div>') + '</div>' +
        '<div class="card"><h2>Company & print details</h2><div class="form">' + f('company_name', 'Company name', 120) + f('store_name', 'Store name', 120) + f('company_tagline', 'Tagline / division', 120, true) + f('company_address', 'Address', 300, true) + f('company_phone', 'Phone', 120) + f('company_email', 'Email', 120) + f('company_gstin', 'GSTIN', 120) + '</div>' +
        '<p class="hint">For the logo on slips, put your logo file at <span class="mono">public/brand/logo.png</span> on the server.</p>' +
        '<div class="toolbar"><span class="grow"></span><button class="btn" id="save">Save settings</button></div><div class="err" id="se"></div></div>' +
        '<div class="card"><h2>ID standard (fixed)</h2><div class="table-wrap"><table><thead><tr><th>Document / record</th><th>Example</th></tr></thead><tbody>' +
        [['GRN', 'BHLS-GRN-26-27-0001'], ['Issue slip', 'BHLS-ISS-26-27-0001'], ['Return slip', 'BHLS-RET-26-27-0001'], ['Stock audit', 'BHLS-AUD-26-27-0001'], ['Challan Ref.', 'BHLS-CHL-26-27-0001'], ['Item code', 'BHLS-ELE-0001'], ['Gate entry', 'GE/2026-27/0001']].map(function (x) { return '<tr><td>' + x[0] + '</td><td class="mono">' + x[1] + '</td></tr>'; }).join('') +
        '</tbody></table></div><p class="hint">Numbers are made automatically by the server, never twice. Financial year April–March; each document type restarts at 0001 every year. Item codes run per category and are never reused.</p></div>';
      $('#save', c).onclick = function () { var d = {}; $all('[data-k]', c).forEach(function (i) { d[i.dataset.k] = i.value; }); send('PUT', '/api/settings', d).then(function (n) { S.settings = n; toast('Settings saved', 'ok'); route(); }, function (e) { $('#se', c).textContent = e.message; }); };
      if ($('#sp', c)) {
        $('#sp', c).onclick = function () { send('POST', '/api/sync/push').then(function () { toast('Sync finished', 'ok'); route(); }, function (e) { toast(e.message, 'bad'); }); };
      }
    }, showError(c));
  }

  // ================= gate entry =================
  var GATE = { type: 'VISITOR', view: 'INSIDE', day: '', key: null };
  var GTYPES = { VISITOR: 'Visitor', VEHICLE: 'Vehicle', MATERIAL: 'Material challan' };

  function gateFields(t) {
    var f = function (name, label, req, attrs) { return '<div><label class="' + (req ? 'req' : '') + '">' + label + '</label><input name="' + name + '" ' + (attrs || '') + '></div>'; };
    if (t === 'VISITOR') return f('name', 'Visitor name', 1, 'maxlength="100"') + f('mobile', 'Mobile', 0, 'inputmode="tel" maxlength="20"') + f('company', 'Company', 0, 'maxlength="120"') + f('toMeet', 'To meet', 0, 'maxlength="100"') +
      '<div class="wide"><label class="req">Purpose</label><input name="purpose" maxlength="200"></div>' + f('vehicleNo', 'Vehicle no. (if any)', 0, 'maxlength="20"');
    if (t === 'VEHICLE') return f('vehicleNo', 'Vehicle no.', 1, 'maxlength="20" placeholder="MH12AB1234"') +
      '<div><label>Vehicle type</label><input name="vehicleType" list="dl-vt" maxlength="40"><datalist id="dl-vt"><option>Car</option><option>Truck</option><option>Trailer</option><option>Crane</option><option>Tempo</option><option>Two-wheeler</option></datalist></div>' +
      f('name', 'Driver name', 1, 'maxlength="100"') + f('mobile', 'Driver mobile', 0, 'inputmode="tel" maxlength="20"') + f('company', 'Company / transporter', 0, 'maxlength="120"') + f('purpose', 'Purpose', 0, 'maxlength="200"');
    return '<div class="wide"><label class="req">Material</label><div class="chips"><label class="chip"><input type="radio" name="materialDirection" value="INWARD" checked style="width:auto;min-height:0"> Inward (coming in)</label><label class="chip"><input type="radio" name="materialDirection" value="OUTWARD" style="width:auto;min-height:0"> Outward (going out)</label></div></div>' +
      f('challanNo', 'Challan / DC no.', 1, 'maxlength="60"') + f('challanDate', 'Challan date', 0, 'type="date" max="' + today() + '"') + f('company', 'Party / supplier', 1, 'maxlength="120"') + f('vehicleNo', 'Vehicle no.', 0, 'maxlength="20"') +
      f('name', 'Brought by', 0, 'maxlength="100"') + f('mobile', 'Mobile', 0, 'inputmode="tel" maxlength="20"') +
      '<div class="wide"><div class="table-wrap lines"><table><thead><tr><th>Material description</th><th class="r">Qty</th><th>Unit</th><th></th></tr></thead><tbody id="glines"></tbody></table></div><button type="button" class="btn sec sm" id="gadd" style="margin-top:8px">+ Add line</button></div>';
  }

  function gateLine() {
    var tr = document.createElement('tr');
    tr.innerHTML = '<td><input class="gd" maxlength="120"></td><td><input class="gq num" type="number" min="0" step="any" style="max-width:110px"></td><td><input class="gu" list="dl-uom" maxlength="10" style="max-width:100px" value="NOS"></td><td><button type="button" class="btn ghost sm">✕</button></td>';
    $('button', tr).onclick = function () { tr.remove(); if (!$('#glines tr')) gateLine(); };
    $('#glines').appendChild(tr);
    return tr;
  }

  // Photos are shrunk to max 1600 px JPEG before upload; PDFs are sent as they are.
  function readEvidence(file) {
    return new Promise(function (resolve, reject) {
      if (file.type === 'application/pdf') {
        if (file.size > 3 * 1024 * 1024) return reject(new Error(file.name + ' is larger than 3 MB'));
        var r = new FileReader(); r.onload = function () { resolve({ name: file.name, mime: 'application/pdf', dataBase64: String(r.result).split(',')[1] }); }; r.onerror = reject; r.readAsDataURL(file); return;
      }
      if (!/^image\//.test(file.type)) return reject(new Error(file.name + ': only photos or PDF'));
      var img = new Image(); var fr = new FileReader();
      img.onload = function () {
        var k = Math.min(1, 1600 / Math.max(img.width, img.height)); var cv = document.createElement('canvas');
        cv.width = Math.round(img.width * k); cv.height = Math.round(img.height * k); cv.getContext('2d').drawImage(img, 0, 0, cv.width, cv.height);
        resolve({ name: file.name.replace(/\.[^.]+$/, '') + '.jpg', mime: 'image/jpeg', dataBase64: cv.toDataURL('image/jpeg', 0.8).split(',')[1] });
      };
      img.onerror = function () { reject(new Error(file.name + ' could not be read')); };
      fr.onload = function () { img.src = fr.result; }; fr.onerror = reject; fr.readAsDataURL(file); // data: URL — allowed by the page's security policy
    });
  }

  function viewGate() {
    var c = shell('Gate Entry', '<div class="grid2 gate"><div class="card" id="gcard"></div><div class="card"><h2><span class="grow">Latest entries</span></h2>' +
      '<div class="toolbar"><div class="chips" id="gview"></div><input type="date" id="gday" max="' + today() + '" style="max-width:160px"><input id="gq" placeholder="Search name, vehicle, challan" style="max-width:220px"></div><div id="glist"><p class="hint">Loading…</p></div></div></div>');
    drawGateForm(c);
    $('#gday', c).value = GATE.day || today();
    $('#gday', c).onchange = function () { GATE.view = 'DAY'; GATE.day = this.value; loadGateList(c); };
    $('#gq', c).oninput = debounce(function () { loadGateList(c); }, 250);
    loadGateList(c);
  }

  function drawGateForm(c, done) {
    var card = $('#gcard', c);
    if (done) {
      card.innerHTML = '<div class="gate-ok"><div class="tick">✓</div><h2>' + (done.queued ? 'Saved on this device' : 'Entry saved — IN') + '</h2>' +
        (done.queued ? '<p>No connection. The entry will be sent automatically and get its number then.</p>' : '<div class="gate-no">' + esc(done.entry_no) + '</div><p>' + esc(GTYPES[done.entry_type]) + ' · ' + esc(done.vehicle_no || done.name || done.challan_no) + ' · in at ' + esc(done.in_at.slice(11, 16)) + '</p>') +
        '<button class="btn" id="gnew">New entry</button></div>';
      $('#gnew', c).onclick = function () { drawGateForm(c); };
      $('#gnew', c).focus();
      return;
    }
    GATE.key = uuid(); // one key per form: a repeated submit is the same entry, never a second one
    card.innerHTML = '<div class="chips" id="gtype" style="margin-bottom:14px">' + Object.keys(GTYPES).map(function (t) { return '<button type="button" class="chip ' + (GATE.type === t ? 'on' : '') + '" data-t="' + t + '">' + GTYPES[t] + '</button>'; }).join('') + '</div>' +
      '<form id="gf" autocomplete="off"><div class="form">' + gateFields(GATE.type) +
      '<div class="wide"><label>Remarks</label><input name="remarks" maxlength="300"></div>' +
      '<div class="wide"><label>Photos / documents (up to 3: JPG, PNG or PDF)</label><input type="file" id="gfiles" multiple accept="image/*,application/pdf"></div></div>' +
      '<datalist id="dl-uom">' + S.uoms.map(function (u) { return '<option>' + u + '</option>'; }).join('') + '</datalist>' +
      '<div class="toolbar" style="margin-top:14px"><span class="hint grow">Time IN is recorded by the server when you save.</span><button class="btn" id="gsave">Save entry (IN)</button></div><div class="err" id="ge"></div></form>';
    $all('#gtype .chip', c).forEach(function (b) { b.onclick = function () { GATE.type = b.dataset.t; drawGateForm(c); }; });
    if (GATE.type === 'MATERIAL') { gateLine(); $('#gadd', c).onclick = function () { $('.gd', gateLine()).focus(); }; }
    var first = $('#gf input:not([type=radio])', c); if (first) first.focus();
    $('#gf', c).onsubmit = function (e) {
      e.preventDefault();
      var ge = $('#ge', c); ge.textContent = '';
      var d = { entryType: GATE.type };
      $all('#gf [name]', c).forEach(function (i) { if (i.type === 'radio') { if (i.checked) d[i.name] = i.value; } else d[i.name] = i.value.trim(); });
      if (GATE.type === 'MATERIAL') d.lines = $all('#glines tr', c).map(function (tr) { return { description: $('.gd', tr).value.trim(), qty: $('.gq', tr).value === '' ? '' : Number($('.gq', tr).value), uom: $('.gu', tr).value.trim() }; }).filter(function (l) { return l.description || l.qty !== ''; });
      var picked = Array.prototype.slice.call($('#gfiles', c).files || []);
      if (picked.length > 3) { ge.textContent = 'At most 3 files'; return; }
      var btn = $('#gsave', c); busy(btn, true);
      Promise.all(picked.map(readEvidence)).then(function (files) {
        d.files = files;
        var label = GTYPES[GATE.type] + ': ' + (d.vehicleNo || d.name || d.challanNo || '');
        return send('POST', '/api/gate', d, { key: GATE.key, queue: true, label: label });
      }).then(function (r) { drawGateForm(c, r); loadGateList(c); }, function (er) { busy(btn, false); ge.textContent = er.message; });
    };
  }

  function loadGateList(c) {
    var q = $('#gq', c) ? $('#gq', c).value : '';
    get('/api/gate?view=' + GATE.view + '&day=' + (GATE.day || today()) + '&q=' + encodeURIComponent(q)).then(function (r) {
      $('#gview', c).innerHTML = '<button class="chip ' + (GATE.view === 'INSIDE' ? 'on' : '') + '" data-v="INSIDE">Inside now (' + r.counts.inside + ')</button><button class="chip ' + (GATE.view === 'DAY' ? 'on' : '') + '" data-v="DAY">' + ((GATE.day || today()) === today() ? 'Today (' + r.counts.today + ')' : 'Selected day') + '</button>';
      $all('#gview .chip', c).forEach(function (b) { b.onclick = function () { GATE.view = b.dataset.v; loadGateList(c); }; });
      $('#glist', c).innerHTML = '<div class="table-wrap"><table><thead><tr><th>Entry no.</th><th>In</th><th>Type</th><th>Who / what</th><th>Out</th></tr></thead><tbody>' +
        (r.rows.length ? r.rows.map(function (g) {
          var who = g.entry_type === 'MATERIAL' ? (g.material_direction === 'OUTWARD' ? 'Out: ' : 'In: ') + g.challan_no + ' · ' + g.company : g.entry_type === 'VEHICLE' ? g.vehicle_no + ' · ' + g.name : g.name + (g.company ? ' · ' + g.company : '');
          return '<tr class="click" data-g="' + esc(g.id) + '"><td class="mono"><b>' + esc(g.entry_no) + '</b></td><td class="nw">' + (g.entry_date === today() ? '' : dmy(g.entry_date) + ' ') + esc(g.in_at.slice(11, 16)) + '</td><td>' + esc(GTYPES[g.entry_type]) + '</td><td>' + esc(who) + '</td><td class="nw">' +
            (g.status === 'OUT' ? esc(g.out_at.slice(11, 16)) : '<button class="btn sm" data-out="' + esc(g.id) + '">Mark OUT</button>') + '</td></tr>';
        }).join('') : '<tr><td colspan="5" class="empty">' + (GATE.view === 'INSIDE' ? 'Nobody is inside.' : 'No entries for this day.') + '</td></tr>') + '</tbody></table></div>';
      $all('#glist tr[data-g]', c).forEach(function (tr) { tr.onclick = function (e) { if (e.target.dataset.out) return; gateDetail(tr.dataset.g); }; });
      $all('[data-out]', c).forEach(function (b) { b.onclick = function () { markOut(b.dataset.out, b, c); }; });
    }, showError(c));
  }

  // Fixed key per entry: pressing Mark OUT twice (or an offline replay) changes nothing the second time.
  function markOut(id, btn, c) {
    busy(btn, true);
    send('POST', '/api/gate/' + id + '/out', {}, { key: 'out-' + id, queue: true, label: 'Mark OUT' }).then(function (r) { toast(r.queued ? 'OUT saved on this device' : r.entry_no + ' marked OUT', 'ok'); loadGateList(c); }, function (e) { busy(btn, false); toast(e.message, 'bad'); });
  }

  function gateDetail(id) {
    get('/api/gate/' + id).then(function (g) {
      var kv = function (k, v) { return v ? '<div><b>' + esc(k) + '</b>' + esc(v) + '</div>' : ''; };
      var m = modal(g.entry_no + ' — ' + GTYPES[g.entry_type],
        '<div class="kv">' + kv('Status', g.status === 'OUT' ? 'OUT' : 'INSIDE') + kv('In', dts(g.in_at) + ' · ' + (g.in_name || '')) + kv('Out', g.out_at ? dts(g.out_at) + ' · ' + (g.out_name || '') : '') +
        kv(g.entry_type === 'VEHICLE' ? 'Driver' : g.entry_type === 'MATERIAL' ? 'Brought by' : 'Name', g.name) + kv('Mobile', g.mobile) + kv(g.entry_type === 'MATERIAL' ? 'Party' : 'Company', g.company) +
        kv('To meet', g.to_meet) + kv('Purpose', g.purpose) + kv('Vehicle no.', g.vehicle_no) + kv('Vehicle type', g.vehicle_type) +
        kv('Challan no.', g.challan_no) + kv('Challan date', dmy(g.challan_date)) + kv('Material', g.material_direction === 'OUTWARD' ? 'Outward' : g.material_direction ? 'Inward' : '') + kv('Remarks', g.remarks) + '</div>' +
        (g.lines.length ? '<div class="table-wrap"><table><thead><tr><th>#</th><th>Material</th><th class="r">Qty</th><th>Unit</th></tr></thead><tbody>' + g.lines.map(function (l) { return '<tr><td>' + l.line_no + '</td><td>' + esc(l.description) + '</td><td class="r">' + num(l.qty) + '</td><td>' + esc(l.uom) + '</td></tr>'; }).join('') + '</tbody></table></div>' : '') +
        (g.evidence.length ? '<h3 style="font-size:15px;margin:14px 0 6px">Photos / documents</h3>' + g.evidence.map(function (e) { return '<div><a href="/api/gate/evidence/' + esc(e.id) + '" target="_blank" rel="noopener">' + esc(e.file_name) + '</a> <span class="hint">' + (e.upload_status === 'UPLOADED' ? 'in Google Drive' : e.upload_status === 'PENDING' ? 'uploading to Drive…' : e.upload_status === 'LOCAL_ONLY' ? 'on this server' : 'not in Drive: ' + e.upload_status.toLowerCase().replace('_', ' ')) + '</span></div>'; }).join('') : ''),
        g.status === 'INSIDE' ? '<button class="btn" data-o>Mark OUT</button>' : '');
      if ($('[data-o]', m.el)) $('[data-o]', m.el).onclick = function () { send('POST', '/api/gate/' + id + '/out', {}, { key: 'out-' + id, queue: true, label: 'Mark OUT' }).then(function () { m.close(); route(); }, function (e) { m.err(e.message); }); };
    }, function (e) { toast(e.message, 'bad'); });
  }

  // ================= returnable material challans (BHLS template) =================
  var CH = { key: null };
  function viewChallans() {
    var c = shell('Returnable Material Challan', '<div class="grid2 gate"><div class="card" id="ccard"></div><div class="card"><h2><span class="grow">Challans</span></h2>' +
      '<div class="toolbar"><input id="cq" placeholder="Search Ref, vehicle, material" style="max-width:260px"></div><div id="clist"><p class="hint">Loading…</p></div></div></div>');
    drawChallanForm(c);
    $('#cq', c).oninput = debounce(function () { loadChallans(c); }, 250);
    loadChallans(c);
  }

  function drawChallanForm(c, done) {
    var card = $('#ccard', c);
    if (done) {
      card.innerHTML = '<div class="gate-ok"><div class="tick">✓</div><h2>' + (done.queued ? 'Saved on this device' : 'Challan saved') + '</h2>' +
        (done.queued ? '<p>No connection. The challan will be sent automatically and get its Ref number then; print it from the list once it appears.</p>' :
          '<div class="gate-no">' + esc(done.challan_no) + '</div><p>' + done.lines.length + ' line' + (done.lines.length > 1 ? 's' : '') + ' · total ' + num(done.total) + (done.vehicle_no ? ' · ' + esc(done.vehicle_no) : '') + '</p>' +
          '<a class="btn" href="/print/challan/' + esc(done.id) + '" target="_blank" rel="noopener">Print challan</a> ') +
        '<button class="btn sec" id="cnew">New challan</button></div>';
      $('#cnew', c).onclick = function () { drawChallanForm(c); };
      return;
    }
    CH.key = uuid(); // one key per form: a repeated submit is the same challan, never a second one
    card.innerHTML = '<form id="cf" autocomplete="off"><div class="form">' +
      '<div><label>Date</label><input name="challanDate" type="date" max="' + today() + '" value="' + today() + '"></div>' +
      '<div><label>Vehicle</label><input name="vehicleNo" maxlength="20" placeholder="MH12AB1234"></div>' +
      '<div class="wide"><div class="table-wrap lines"><table><thead><tr><th>#</th><th>Description</th><th class="r">Qty.</th><th></th></tr></thead><tbody id="clines"></tbody></table></div>' +
      '<button type="button" class="btn sec sm" id="cadd" style="margin-top:8px">+ Add line</button> <span class="hint">Up to 12 lines (one printed page).</span></div></div>' +
      '<div class="toolbar" style="margin-top:14px"><span class="hint grow">Ref number is given by the server when you save. To, From, note and signatory print as on the template.</span><button class="btn" id="csave">Save challan</button></div><div class="err" id="ce"></div></form>';
    challanLine(c);
    $('#cadd', c).onclick = function () { if ($all('#clines tr', c).length < 12) $('.cd', challanLine(c)).focus(); };
    $('#cf', c).onsubmit = function (e) {
      e.preventDefault();
      var d = { challanDate: $('[name=challanDate]', c).value, vehicleNo: $('[name=vehicleNo]', c).value.trim() };
      d.lines = $all('#clines tr', c).map(function (tr) { return { description: $('.cd', tr).value.trim(), qty: $('.cq', tr).value === '' ? '' : Number($('.cq', tr).value) }; }).filter(function (l) { return l.description || l.qty !== ''; });
      var btn = $('#csave', c); busy(btn, true); $('#ce', c).textContent = '';
      send('POST', '/api/challans', d, { key: CH.key, queue: true, label: 'Challan: ' + (d.vehicleNo || d.challanDate) }).then(function (r) { drawChallanForm(c, r); loadChallans(c); }, function (er) { busy(btn, false); $('#ce', c).textContent = er.message; });
    };
  }

  function challanLine(c) {
    var tr = document.createElement('tr');
    tr.innerHTML = '<td class="n"></td><td><input class="cd" maxlength="80"></td><td><input class="cq num" type="number" min="0" step="any" style="max-width:110px"></td><td><button type="button" class="btn ghost sm">✕</button></td>';
    $('button', tr).onclick = function () { tr.remove(); if (!$('#clines tr', c)) challanLine(c); renumber(); };
    $('#clines', c).appendChild(tr);
    function renumber() { $all('#clines tr', c).forEach(function (r, i) { $('.n', r).textContent = String(i + 1).padStart(2, '0'); }); $('#cadd', c).disabled = $all('#clines tr', c).length >= 12; }
    renumber();
    return tr;
  }

  function loadChallans(c) {
    get('/api/challans?q=' + encodeURIComponent($('#cq', c).value)).then(function (rows) {
      $('#clist', c).innerHTML = '<div class="table-wrap"><table><thead><tr><th>Ref</th><th>Date</th><th>Vehicle</th><th>Material</th><th></th></tr></thead><tbody>' +
        (rows.length ? rows.map(function (r) {
          return '<tr><td class="mono nw"><b>' + esc(r.challan_no) + '</b></td><td class="nw">' + dmy(r.challan_date) + '</td><td>' + esc(r.vehicle_no) + '</td><td>' + esc(r.materials) + '</td>' +
            '<td><a class="btn sm sec" href="/print/challan/' + esc(r.id) + '" target="_blank" rel="noopener">Print</a></td></tr>';
        }).join('') : '<tr><td colspan="5" class="empty">No challans yet.</td></tr>') + '</tbody></table></div>';
    }, showError(c));
  }

  // ================= router =================
  function route(soft) {
    if (!S.user) { if (location.hash !== '#/login') location.hash = '#/login'; return viewLogin(); }
    // Live updates on the gate page refresh only the entries list, never the form being typed.
    if (soft && $('#glist')) { loadGateList($('.content')); return; }
    if (soft && $('#clist')) { loadChallans($('.content')); return; }
    if (soft && document.activeElement && /INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName)) return;
    var parts = (location.hash.replace(/^#\/?/, '').split('?')[0] || 'dashboard').split('/');
    var page = parts[0], id = parts[1];
    S.offlineData = false;
    var allowed = NAV.filter(function (n) { return n[0] !== 'sep' && canSee(n[2]); }).map(function (n) { return n[0]; });
    if (page !== 'login' && allowed.indexOf(page) < 0) { location.hash = isGate() ? '#/gate' : '#/dashboard'; return; }
    switch (page) {
      case 'login': location.hash = '#/dashboard'; return;
      case 'gate': return viewGate();
      case 'stock': return viewStock(id);
      case 'grn': return id === 'new' ? docForm('grn') : id ? viewGrn(id) : viewList('grn');
      case 'mis': return id === 'new' ? docForm('mis') : id ? viewMis(id) : viewList('mis');
      case 'returns': return id === 'new' ? newReturn() : id ? viewReturn(id) : viewList('returns');
      case 'audits': return id ? viewAudit(id) : viewList('audits');
      case 'challans': return viewChallans();
      case 'reports': return viewReports();
      case 'history': return viewHistory();
      case 'queue': return viewQueue();
      case 'users': return viewUsers();
      case 'settings': return viewSettings();
      default: return viewDashboard();
    }
  }
  window.addEventListener('hashchange', function () { route(); });
  window.addEventListener('beforeunload', function (e) { if (document.querySelector('[data-dirty="1"]')) { e.preventDefault(); e.returnValue = ''; } });

  function boot() {
    return get('/api/me').then(function (me) {
      S.user = me.user; S.settings = me.settings; S.uoms = me.uoms; S.categories = me.categories || {}; S.reports = me.reports;
      document.title = (S.settings.company_name || 'BALSONS') + ' Store Manager';
      if (location.hash === '#/login' || !location.hash) location.hash = isGate() ? '#/gate' : '#/dashboard';
      route(); connectStream(); refreshQueueCount(); flushQueue();
      if (me.user.mustChange) setTimeout(function () { toast('Please change your temporary password.', 'warn'); passwordDialog(); }, 400);
    }, function () { S.user = null; route(); });
  }

  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(function () {});
  boot();
})();
