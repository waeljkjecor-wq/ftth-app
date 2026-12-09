/* ───────────────────────────────────────────────────────────────
   backend.js — بديل الخادم (app.py) داخل التطبيق نفسه.
   يعمل على الجوال بدون حاسوب: يتصل بلوحة FTTH مباشرة عبر HTTP الأصلي
   (CapacitorHttp) فلا تنطبق قيود CORS، ويخزّن كل شيء في ذاكرة التطبيق.
   الواجهة (index.html) تستدعيه عبر window.LocalApi.call(path, opt).
   ─────────────────────────────────────────────────────────────── */
(function () {
  'use strict';

  const BASE = 'https://admin.ftth.iq/api';
  const SYNC_CHOICES = [0, 1800, 3600, 10800, 21600];   // بالثواني، 0 = يدوي فقط
  const syncEvery = () => { const v = store_.get('sync_every', 10800); return SYNC_CHOICES.includes(v) ? v : 10800; };
  const FAT_DELAY = 350;               // فاصل بين طلبات مزامنة الفاتات (ms)
  const PANEL_PARALLEL = 3;            // أقصى عدد طلبات متزامنة على اللوحة
  const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:132.0) Gecko/20100101 Firefox/132.0';
  const PERMS = ['view', 'phone', 'device_password', 'change_fat', 'restart_ont', 'renew', 'suspend', 'manage'];

  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const dv = o => (o && typeof o === 'object') ? (o.displayValue ?? null) : null;
  const nowIso = () => { const d = new Date(), p = n => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`; };

  /* ───────── تخزين محلي ───────── */
  const mem = {};   // احتياط إن لم يتوفر localStorage (الاختبارات)
  const store_ = {
    get(k, def) { try { const v = (typeof localStorage !== 'undefined' ? localStorage.getItem('ftth_' + k) : mem[k]); return v == null ? def : JSON.parse(v); } catch (e) { return def; } },
    set(k, v) { try { const s = JSON.stringify(v); if (typeof localStorage !== 'undefined') localStorage.setItem('ftth_' + k, s); else mem[k] = s; } catch (e) { } },
  };

  const snip = d => { try { return (typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 160); } catch (e) { return ''; } };
  class NotConnected extends Error { }
  class HttpErr extends Error { constructor(msg, status) { super(msg); this.status = status; } }

  /* ───────── HTTP (أصلي على الجوال، fetch في الاختبار) ───────── */
  async function http({ method = 'GET', url, params, headers = {}, json, form }) {
    const h = Object.assign({
      'User-Agent': UA, 'Accept': 'application/json, text/plain, */*',
      'Accept-Language': 'en-US,en;q=0.9', 'Origin': 'https://admin.ftth.iq', 'Referer': 'https://admin.ftth.iq/',
    }, headers);
    const cap = (typeof window !== 'undefined' && window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.CapacitorHttp) || null;
    if (cap) {
      const o = { url, method, headers: h, connectTimeout: 60000, readTimeout: 240000 };
      if (params) { o.params = {}; for (const k in params) if (params[k] != null) o.params[k] = String(params[k]); }
      if (form) { h['Content-Type'] = 'application/x-www-form-urlencoded'; o.data = form; }
      else if (json !== undefined) { h['Content-Type'] = 'application/json'; o.data = json; }
      const r = await cap.request(o);
      let d = r.data;
      if (typeof d === 'string') { try { d = JSON.parse(d); } catch (e) { } }
      return { status: r.status, data: d };
    }
    // احتياطي (متصفح/اختبار)
    let u = url;
    if (params) { const q = new URLSearchParams(); for (const k in params) if (params[k] != null) q.set(k, params[k]); u += '?' + q; }
    const o = { method, headers: h };
    if (form) { h['Content-Type'] = 'application/x-www-form-urlencoded'; o.body = new URLSearchParams(form).toString(); }
    else if (json !== undefined) { h['Content-Type'] = 'application/json'; o.body = JSON.stringify(json); }
    const r = await fetch(u, o);
    let d = null; const t = await r.text(); try { d = JSON.parse(t); } catch (e) { d = t; }
    return { status: r.status, data: d };
  }

  class Sem {
    constructor(n) { this.n = n; this.q = []; }
    async run(fn) {
      if (this.n <= 0) await new Promise(r => this.q.push(r)); else this.n--;
      try { return await fn(); }
      finally { const nx = this.q.shift(); if (nx) nx(); else this.n++; }
    }
  }

  /* ───────── الاتصال بحساب لوحة ───────── */
  class Panel {
    constructor(slot) {
      this.slot = slot; this.key = 'panel_' + slot; this.sem = new Sem(PANEL_PARALLEL);
      const st = store_.get(this.key, {});
      this.user = st.user || null; this.refresh = st.refresh || null; this.access = st.access || null;
      this.expires_at = st.expires_at || 0; this.error = null; this._ensuring = null;
    }
    get connected() { return !!this.refresh && !this.error; }
    _save() { store_.set(this.key, { user: this.user, refresh: this.refresh, access: this.access, expires_at: this.expires_at }); }
    async _token(form) {
      let r = null, last = null;
      for (let i = 0; i < 4; i++) {
        try { r = await http({ method: 'POST', url: BASE + '/auth/Contractor/token', form }); break; }
        catch (e) { last = e; await sleep(2000 * (i + 1)); }
      }
      if (!r) throw new Error('تعذّر الاتصال باللوحة: ' + (last && last.message));
      if (r.status !== 200) throw new Error(`رفضت اللوحة الدخول (${r.status})`);
      const j = r.data || {};
      if (j.second_factor_required) throw new Error('الحساب يطلب تحققاً ثنائياً، وهذا غير مدعوم بعد');
      this.access = j.access_token; this.refresh = j.refresh_token || this.refresh;
      this.expires_at = Date.now() + (Number(j.expires_in || 3600) - 120) * 1000;
      this.error = null; this._save();
    }
    async login(user, pwd) {
      await this._token({ grant_type: 'password', scope: 'openid profile', client_id: '', username: user, password: pwd });
      this.user = user; this._save();
    }
    disconnect() { this.user = this.refresh = this.access = null; this.expires_at = 0; this.error = null; this._save(); }
    async ensure(force) {
      if (!this.refresh) throw new NotConnected('اللوحة غير مربوطة');
      if (!force && Date.now() < this.expires_at) return;
      if (this._ensuring) return this._ensuring;   // لا نجدد مرتين معاً
      this._ensuring = (async () => {
        try { await this._token({ grant_type: 'refresh_token', scope: 'openid profile', refresh_token: this.refresh, client_id: '' }); }
        catch (e) { this.error = e.message; throw new NotConnected('انتهت جلسة اللوحة، اربط الحساب من جديد من صفحة الإدارة'); }
        finally { this._ensuring = null; }
      })();
      return this._ensuring;
    }
    _hdr() { return { Authorization: 'Bearer ' + this.access }; }
    async get(p, params) {
      let last = '';
      for (let a = 0; a < 4; a++) {
        await this.ensure();
        let r;
        try { r = await this.sem.run(() => http({ url: BASE + p, params, headers: this._hdr() })); }
        catch (e) { last = 'تعذّر الاتصال: ' + ((e && (e.message || e.code)) || e); await sleep(2000 * (a + 1)); continue; }
        if (r.status === 401) { last = 'رمز الجلسة مرفوض (401)'; await this.ensure(true); continue; }
        if ([429, 500, 502, 503, 504].includes(r.status)) { last = 'اللوحة ردّت ' + r.status; await sleep(3000 * (a + 1)); continue; }
        if (r.status === 404) return null;
        if (r.status >= 400) throw new HttpErr('اللوحة ردّت ' + r.status + ': ' + snip(r.data), r.status);
        return r.data;
      }
      throw new Error('فشل الطلب ' + p + ' (' + last + ')');
    }
    async _send(method, p, json) {
      await this.ensure();
      let r = await this.sem.run(() => http({ method, url: BASE + p, headers: this._hdr(), json }));
      if (r.status === 401) { await this.ensure(true); r = await this.sem.run(() => http({ method, url: BASE + p, headers: this._hdr(), json })); }
      return r;
    }
    _fail(r) {
      const m = (r.data && typeof r.data === 'object') ? JSON.stringify(r.data) : String(r.data || '').slice(0, 200);
      return new Error(`رفضت اللوحة الطلب (${r.status}): ${m}`);
    }
    // PUT: لا نعيد المحاولة تلقائياً بعد انقطاع الاتصال لأن الطلب قد يكون نُفِّذ فعلاً
    async put(p, body) { const r = await this._send('PUT', p, body); if (r.status >= 400) throw this._fail(r); return r.data || {}; }
    // POST بلا محتوى (قطع الاتصال). يُعاد مرة بجسم JSON فارغ إن رفضته اللوحة بـ 400/415
    async postJson(p, body) {
      const r = await this._send('POST', p, body);
      if (r.status >= 400) throw this._fail(r);
      return {};
    }
    async post(p) {
      let r = await this._send('POST', p, undefined);
      if (r.status === 400 || r.status === 415) r = await this._send('POST', p, {});
      if (r.status >= 400) throw this._fail(r);
      return r.data || {};
    }
  }

  const PANELS = { '1': new Panel('1'), '2': new Panel('2') };
  const P = s => PANELS[(s && s.acct) || '1'] || PANELS['1'];
  const anyConnected = () => Object.values(PANELS).some(p => p.refresh && !p.error);

  /* ───────── السجل ───────── */
  function log(action, detail) {
    const l = store_.get('log', []);
    l.push({ t: nowIso(), user: 'أنا', action, detail: detail || '' });
    store_.set('log', l.slice(-200));
  }

  /* ───────── البيانات ───────── */
  const days_left = iso => { if (!iso) return null; const t = Date.parse(iso); return isNaN(t) ? null : Math.floor((t - Date.now()) / 86400000); };
  const is_expired = s => String(s.status || '').toLowerCase() === 'expired';

  const S = {
    subs: store_.get('subs', []), subs_at: store_.get('subs_at', null),
    fats: store_.get('fats', {}), power: store_.get('power', {}),
    syncing: false, sync_msg: '', byUser: {},
    index() { this.byUser = {}; for (const s of this.subs) if (s.username) this.byUser[s.username.toLowerCase()] = s; },
    saveSubs() { store_.set('subs', this.subs); store_.set('subs_at', this.subs_at); },
    saveFats() { store_.set('fats', this.fats); },
    savePower() { store_.set('power', this.power); },
    setDevice(sid, m) {
      const dev = { fat: dv(m.fat), fdt: dv(m.fdt), serial: m.ontSerial || null, vendor: dv(m.ontVendor) };
      this.fats[sid] = dev; return dev;
    },
    fatOf(sid) { return this.fats[sid] || {}; },
    setPower(u, rx, st) { this.power[u.toLowerCase()] = { rx, status: st, t: nowIso() }; },
    norm(it, acct) {
      const c = it.customer || {};
      return {
        acct, sid: String((it.self || {}).id || ''), username: it.username || '', name: dv(c) || '',
        customer_id: String(c.id || ''), status: it.status || '',
        plan: dv(it.self) || dv(it.bundle) || '', started: it.startedAt || null, expires: it.expires || null,
        auto_renew: it.autoRenew, suspended: !!it.isSuspended, suspension: dv(it.suspensionReason),
        session: !!it.hasActiveSession,
        zone: (it.zone && typeof it.zone === 'object') ? (dv(it.zone) || '') : (it.zone || ''),
      };
    },
    async fetchSubs(pn) {
      const out = []; let page = 1; const size = 50;
      for (; ;) {
        const j = (await pn.get('/subscriptions', {
          pageSize: size, pageNumber: page, 'sortCriteria.property': 'expires',
          'sortCriteria.direction': 'asc', hierarchyLevel: 0,
        })) || {};
        const items = j.items || [];
        for (const x of items) out.push(this.norm(x, pn.slot));
        this.sync_msg = `قائمة المشتركين (حساب ${pn.slot}): ${out.length} / ${j.totalCount ?? '?'}`;
        if (!items.length || out.length >= (j.totalCount || 0)) break;
        page++; await sleep(200);
      }
      return out;
    },
    async refreshSubs() {
      let fresh = []; const ok = new Set(), errs = [];
      for (const [slot, pn] of Object.entries(PANELS)) {
        if (!(pn.refresh && !pn.error)) continue;
        try { fresh = fresh.concat(await this.fetchSubs(pn)); ok.add(slot); }
        catch (e) { errs.push('حساب ' + slot + ': ' + (e && e.message)); /* نُبقي مشتركيه القدامى */ }
      }
      if (!ok.size) { if (errs.length) throw new Error(errs.join(' | ')); throw new NotConnected('اللوحة غير مربوطة'); }
      if (errs.length) this.sync_msg = 'تعذّر تحديث: ' + errs.join(' | ');
      const keep = this.subs.filter(s => !ok.has(s.acct || '1') && PANELS[s.acct || '1'] && PANELS[s.acct || '1'].refresh);
      this.subs = fresh.concat(keep); this.subs_at = nowIso(); this.index(); this.saveSubs();
    },
    dropAccount(slot) { this.subs = this.subs.filter(s => (s.acct || '1') !== slot); this.index(); this.saveSubs(); },
    async syncFats() {
      const missing = this.subs.filter(s => s.sid && !this.fats[s.sid]);
      let i = 0, fails = 0, lastErr = '';
      for (const s of missing) {
        i++;
        try { const j = (await P(s).get(`/subscriptions/${s.sid}/device`)) || {}; this.setDevice(s.sid, j.model || {}); }
        catch (e) { if (e instanceof NotConnected) throw e; fails++; lastErr = e.message; }
        this.sync_msg = `مزامنة الفاتات: ${i} / ${missing.length}` + (fails ? ` (فشل ${fails}: ${lastErr})` : '');
        if (i % 25 === 0) this.saveFats();
        await sleep(FAT_DELAY);
      }
      this.saveFats();
    },
  };
  S.index();

  let syncPromise = null, syncTimer = null;
  function syncDue() {
    if (!S.subs.length || !S.subs_at) return true;
    const ev = syncEvery(); if (ev === 0) return false;
    const t0 = Date.parse(S.subs_at); if (isNaN(t0)) return true;
    return (Date.now() - t0) / 1000 >= ev;
  }
  // force=true: طلب يدوي. بدونه: لا تعمل المزامنة إلا إذا حان موعدها (عمر القائمة)، ويُكمَّل الفات الناقص بصمت.
  function startSync(force) {
    if (syncPromise || !anyConnected()) return syncPromise;
    const due = !!force || syncDue();
    const missing = S.subs.some(s => s.sid && !(s.sid in S.fats));
    if (!due && !missing) return null;
    S.quiet = S.subs.length > 0 && !force;
    S.syncing = true;
    syncPromise = (async () => {
      try { if (due) { await S.refreshSubs(); ticketsRefresh().catch(() => { }); } await S.syncFats(); S.sync_msg = 'آخر مزامنة: ' + nowIso(); }
      catch (e) { S.sync_msg = 'توقفت المزامنة: ' + e.message; }
      S.syncing = false; syncPromise = null;
    })();
    return syncPromise;
  }
  function scheduleSync() {
    if (syncTimer) return;
    syncTimer = setInterval(() => { startSync(false); }, 5 * 60 * 1000);   // يفحص كل 5 دقائق هل حان الموعد
    // تجديد جلسات اللوحة دورياً حتى لا تنتهي
    setInterval(() => { for (const p of Object.values(PANELS)) if (p.refresh) p.ensure(true).catch(() => { }); }, 40 * 60 * 1000);
  }

  /* ───────── أدوات ───────── */
  function cardRow(s) {
    const f = S.fatOf(s.sid), p = S.power[s.username.toLowerCase()] || {};
    return {
      username: s.username, name: s.name, status: s.status, expires: (s.expires || '').slice(0, 10),
      days: days_left(s.expires), fat: f.fat || null, fdt: f.fdt || null, session: s.session,
      suspended: s.suspended, rx: p.rx ?? null, rx_at: p.t || null,
    };
  }
  async function readPower(s) {
    const j = (await P(s).get('/subscriptions/device/ont', { username: s.username })) || {};
    const m = j.model || {};
    const rx = (m.rxPower != null) ? parseFloat(m.rxPower) : null;
    const st = dv(m.status);
    S.setPower(s.username, rx, st);
    return [rx, st];
  }
  function pairs(j) {
    let m = (j && j.model !== undefined) ? j.model : j;
    if (m && !Array.isArray(m) && typeof m === 'object') { for (const v of Object.values(m)) if (Array.isArray(v)) { m = v; break; } }
    const out = [];
    for (const it of (Array.isArray(m) ? m : [])) if (it && it.id) out.push({ id: it.id, name: it.displayValue || it.name || it.id });
    out.sort((a, b) => String(a.name).localeCompare(String(b.name), 'en', { numeric: true }));
    return out;
  }
  const bad = (status, error) => ({ status, json: { error } });
  async function pool(items, n, fn) {
    const res = new Array(items.length); let i = 0;
    await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) { const k = i++; res[k] = await fn(items[k]); } }));
    return res;
  }

  /* ───────── المسارات ───────── */
  const R = {};
  R['GET /api/me'] = async () => ({ json: { me: { name: 'أنا', role: 'admin', perms: PERMS }, setup: false } });
  R['POST /api/login'] = async () => ({ json: { ok: true } });
  R['POST /api/setup'] = async () => ({ json: { ok: true } });
  R['POST /api/logout'] = async () => ({ json: { ok: true } });

  R['GET /api/status'] = async () => {
    const accts = Object.entries(PANELS).map(([k, p]) => ({
      slot: k, connected: p.connected, user: p.user, error: p.error,
      subs: S.subs.filter(s => (s.acct || '1') === k).length,
    }));
    return {
      json: {
        panel: accts.some(a => a.connected), accounts: accts,
        panel_user: accts.filter(a => a.user).map(a => a.user).join(', '),
        panel_error: (accts.find(a => a.error) || {}).error || null,
        subs: S.subs.length, subs_at: S.subs_at, fats: Object.keys(S.fats).length,
        syncing: S.syncing, sync_msg: S.sync_msg, quiet: !!S.quiet, sync_every: syncEvery(),
      },
    };
  };

  R['GET /api/search'] = async q => {
    const t = (q.q || '').trim().toLowerCase();
    if (!t) return { json: { subs: [], fats: [], serials: [] } };
    const subs = S.subs.filter(s => s.username.toLowerCase().includes(t) || (s.name || '').toLowerCase().includes(t)).slice(0, 25).map(cardRow);
    const groups = new Map();
    for (const f of Object.values(S.fats)) {
      if (f.fat && (f.fat.toLowerCase().includes(t) || (f.fdt || '').toLowerCase().includes(t))) {
        const k = (f.fdt || '') + '\u0000' + f.fat; groups.set(k, (groups.get(k) || 0) + 1);
      }
    }
    const fats = [...groups].map(([k, c]) => { const [fdt, fat] = k.split('\u0000'); return { fdt, fat, count: c }; });
    const rank = x => (x.fat.toLowerCase() !== t && x.fat.toLowerCase() !== 'fat' + t) ? 1 : 0;
    fats.sort((a, b) => rank(a) - rank(b) || a.fat.length - b.fat.length || a.fat.localeCompare(b.fat) || a.fdt.localeCompare(b.fdt));
    const nz = x => String(x || '').toLowerCase().replace(/[\s\-_:]/g, '');
    const nq = nz(t), serials = [];
    if (nq.length >= 4) {
      for (const s of S.subs) {
        const sr = (S.fats[s.sid] || {}).serial || '';
        if (sr && nz(sr).includes(nq)) { serials.push({ ...cardRow(s), serial: sr }); if (serials.length >= 25) break; }
      }
    }
    return { json: { subs, fats: fats.slice(0, 25), serials, serial_q: nq.length >= 4,
      serial_known: Object.values(S.fats).filter(f => f.serial).length, total: S.subs.length } };
  };

  R['GET /api/sub'] = async q => {
    const s = S.byUser[(q.u || '').trim().toLowerCase()];
    if (!s) return bad(404, 'المشترك غير موجود في القائمة. جرّب بعد المزامنة');
    const pn = P(s);
    const m = ((await pn.get(`/subscriptions/${s.sid}/device`)) || {}).model || {};
    const dev = Object.keys(m).length ? S.setDevice(s.sid, m) : S.fatOf(s.sid);
    const [rx, st] = await readPower(s); S.savePower();
    const out = Object.assign({}, s, {
      days: days_left(s.expires), fat: dev.fat || null, fdt: dev.fdt || null, serial: dev.serial || null, vendor: dev.vendor || null,
      ont_user: m.username || null, ont_password: m.devicePassword ?? null,
      fat_locked: !!m.isNetworkElementsEditingLocked, fat_id: (m.fat || {}).id || null, fdt_id: (m.fdt || {}).id || null,
      rx, ont_status: st, rx_at: nowIso(), phone: null, acct: s.acct || '1', acct_user: pn.user,
    });
    if (s.customer_id) {
      try {
        const cj = (await pn.get(`/customers/${s.customer_id}`)) || {};
        const pc = (cj.model || {}).primaryContact || {};
        out.phone = pc.mobile || pc.phone || null;
      } catch (e) { if (e instanceof NotConnected) throw e; }
    }
    return { json: out };
  };

  R['GET /api/power'] = async q => {
    const s = S.byUser[(q.u || '').trim().toLowerCase()];
    if (!s) return bad(404, 'المشترك غير موجود');
    const [rx, st] = await readPower(s); S.savePower();
    return { json: { rx, ont_status: st, rx_at: nowIso() } };
  };

  R['GET /api/fat'] = async q => {
    const fdt = q.fdt || '', fat = q.fat || '';
    const members = S.subs.filter(s => S.fatOf(s.sid).fat === fat && (S.fatOf(s.sid).fdt || '') === fdt);
    const rows = await pool(members, PANEL_PARALLEL, async s => {
      const row = { username: s.username, name: s.name, status: s.status, rx: null, ont_status: null, error: null };
      try { [row.rx, row.ont_status] = await readPower(s); }
      catch (e) { if (e instanceof NotConnected) throw e; row.error = String(e.message).slice(0, 100); }
      return row;
    });
    S.savePower();
    const up = rows.filter(r => /^(up|online)$/i.test(r.ont_status || '') && r.rx != null);
    rows.sort((a, b) => ((a.rx == null) - (b.rx == null)) || ((a.rx ?? 0) - (b.rx ?? 0)));
    return {
      json: {
        fdt, fat, rows, total: rows.length, online: up.length,
        avg: up.length ? Math.round(up.reduce((x, r) => x + r.rx, 0) / up.length * 100) / 100 : null,
        weak: up.filter(r => r.rx < -27).length,
      },
    };
  };

  R['GET /api/offline'] = async () => {
    const groups = new Map();
    for (const s of S.subs) {
      if (is_expired(s) || s.suspended) continue;
      const f = S.fatOf(s.sid), k = (f.fdt || '') + '\u0000' + (f.fat || 'بدون فات');
      if (!groups.has(k)) groups.set(k, { fdt: f.fdt || '', fat: f.fat || 'بدون فات', total: 0, rows: [] });
      const g = groups.get(k); g.total++;
      if (!s.session) g.rows.push(cardRow(s));
    }
    const out = [...groups.values()].filter(g => g.rows.length);
    for (const g of out) { g.offline = g.rows.length; g.outage = g.total >= 2 && g.offline === g.total; }
    out.sort((a, b) => (!a.outage - !b.outage) || (b.offline - a.offline));
    return { json: { groups: out, at: S.subs_at } };
  };

  R['GET /api/stats'] = async q => {
    const days = (q.days === undefined || q.days === '' || isNaN(+q.days)) ? null : parseInt(q.days, 10);
    const lim = days === null ? 7 : days;
    const c = { total: 0, active: 0, expiring: 0, expired: 0, trial: 0, online: 0, noconn: 0, suspended: 0 };
    for (const s of S.subs) {
      const d = days_left(s.expires), exp = is_expired(s);
      c.total++;
      if (exp) c.expired++; else if (!s.suspended) c.active++;
      if (!exp && d !== null && d >= 0 && d <= lim) c.expiring++;
      if (s.suspended) c.suspended++;
      if (String(s.status || '').toLowerCase().includes('trial')) c.trial++;
      if (s.session) c.online++; else c.noconn++;
    }
    return { json: c };
  };

  R['GET /api/list'] = async q => {
    const kind = q.kind; let rows = [];
    const days = (q.days === undefined || q.days === '' || isNaN(+q.days)) ? null : parseInt(q.days, 10);
    for (const s of S.subs) {
      const d = days_left(s.expires);
      if (kind === 'expired' && is_expired(s)) { if (!days || (d !== null && d >= -days)) rows.push(s); }
      else if (kind === 'active' && !is_expired(s) && !s.suspended) rows.push(s);
      else if (kind === 'expiring' && !is_expired(s) && d !== null && d >= 0 && d <= (days === null ? 7 : days)) rows.push(s);
      else if (kind === 'suspended' && s.suspended) rows.push(s);
      else if (kind === 'online' && s.session) rows.push(s);
      else if (kind === 'noconn' && !s.session) rows.push(s);
      else if (kind === 'trial' && String(s.status || '').toLowerCase().includes('trial')) rows.push(s);
    }
    rows = rows.map(cardRow);
    rows.sort((a, b) => { const x = (a.days ?? 1e9), y = (b.days ?? 1e9); return kind === 'expired' ? y - x : x - y; });
    return { json: { rows } };
  };

  /* ───── التذاكر (قراءة فقط) ───── */
  const TK = { items: [], at: null, err: null, seq: 0, alerts: [], seen: null };
  const TK_CLOSED = ['closed', 'resolved', 'cancelled', 'canceled'];
  const tkNorm = (it, acct) => {
    const cu = it.customer || {};
    return { id: it.displayId || '', sid: String((it.self && it.self.id) || ''), acct, title: dv(it.self) || '', summary: it.summary || '', status: it.status || '',
      open: !TK_CLOSED.includes(String(it.status || '').toLowerCase()), customer: dv(cu) || '', cid: String(cu.id || ''),
      zone: (it.zone && typeof it.zone === 'object') ? dv(it.zone) : (it.zone || ''), created: it.createdAt, updated: it.updatedAt, comments: it.commentsCount || 0 };
  };
  async function ticketsRefresh() {
    const items = [], errs = [];
    for (const [slot, pn] of Object.entries(PANELS)) {
      if (!(pn.refresh && !pn.error)) continue;
      try {
        const j = await pn.get('/support/tickets', { pageSize: 100, pageNumber: 1, 'sortCriteria.property': 'createdAt',
          'sortCriteria.direction': 'desc', hierarchyLevel: 0, additionalFilter: 'ForMe' }) || {};
        for (const x of (j.items || [])) items.push(tkNorm(x, slot));
      } catch (e) { errs.push('حساب ' + slot + ': ' + (e && e.message)); }
    }
    if (!items.length && errs.length) { TK.err = errs.join(' | '); return; }
    const cur = {};
    for (const x of items) cur[x.id] = x.updated;
    if (TK.seen) {
      for (const x of items) {
        const had = x.id in TK.seen;
        if (x.open && (!had || TK.seen[x.id] !== x.updated)) { TK.seq++; TK.alerts.push({ seq: TK.seq, id: x.id, new: !had, title: x.title, customer: x.customer }); }
      }
      TK.alerts = TK.alerts.slice(-50);
    }
    TK.seen = cur;
    items.sort((a, b) => String(b.updated || '').localeCompare(String(a.updated || '')));
    TK.items = items; TK.at = nowIso(); TK.err = errs.join('؛ ') || null;
  }
  function startTickets() {
    const run = async () => { if (anyConnected()) { try { await ticketsRefresh(); } catch (e) { TK.err = String(e && e.message || e); } } };
    run(); setInterval(run, 60 * 1000);
  }
  R['GET /api/tickets'] = async q => {
    const users = {};
    for (const s of S.subs) if (s.customer_id) users[(s.acct || '1') + '|' + s.customer_id] = s.username;
    const all = q.all === '1';
    const rows = TK.items.filter(x => all || x.open).map(x => ({ ...x, username: users[x.acct + '|' + x.cid] || '' }));
    return { json: { rows, open: TK.items.filter(x => x.open).length, at: TK.at, err: TK.err } };
  };
  const cleanComment = s => String(s || '').replace(/<br\s*\/?>/gi, '\n').replace(/<\/(div|p)>/gi, '\n').replace(/<[^>]+>/g, '')
    .replace(/\(?\s*Sync with AI:\{.*?\}\s*\)?/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\n{2,}/g, '\n').trim();
  R['GET /api/ticket'] = async q => {
    const acct = q.acct || '1', sid = q.sid || '';
    if (!PANELS[acct] || !/^[0-9a-fA-F-]{36}$/.test(sid)) return { status: 400, json: { error: 'تذكرة غير صالحة' } };
    const base = TK.items.find(x => x.sid === sid && x.acct === acct) || null;
    const cj = await PANELS[acct].get('/support/tickets/' + sid + '/comments', { pageSize: 50, pageNumber: 1 }) || {};
    const comments = [];
    for (const c of (cj.items || [])) {
      const txt = cleanComment(dv(c.self) || '');
      if (!txt || /^\{.*\}$/.test(txt)) continue;
      const by = c.createdBy || {};
      comments.push({ id: (c.self || {}).id, text: txt, by: dv(by) || '', agent: by.type === 2, at: c.createdAt });
    }
    comments.sort((a, b) => String(a.at || '').localeCompare(String(b.at || '')));
    const u = S.subs.find(s => (s.acct || '1') === acct && s.customer_id && base && s.customer_id === base.cid);
    return { json: { ticket: base, comments, total: cj.totalCount, username: u ? u.username : '' } };
  };
  const lastReply = {};
  R['POST /api/ticket/comment'] = async (q, b) => {
    const acct = String(b.acct || '1'), sid = String(b.sid || '').trim(), text = String(b.text || '').trim();
    if (!PANELS[acct] || !/^[0-9a-fA-F-]{36}$/.test(sid)) return bad(400, 'تذكرة غير صالحة');
    if (!text || text.length > 2000) return bad(400, 'اكتب نص الرد (حتى 2000 حرف)');
    const key = acct + '|' + sid + '|' + text;
    if (Date.now() - (lastReply[key] || 0) < 15000) return bad(429, 'أُرسل هذا الرد قبل لحظات');
    lastReply[key] = Date.now();
    try { await PANELS[acct].postJson('/support/tickets/' + sid + '/comments', { body: text, ticketId: sid }); }
    catch (e) { delete lastReply[key]; throw e; }
    log('رد على تذكرة', sid + ': ' + text.slice(0, 80));
    return { json: { ok: true } };
  };
  R['GET /api/tickets/summary'] = async q => {
    const since = parseInt(q.since, 10) || 0;
    return { json: { open: TK.items.filter(x => x.open).length, seq: TK.seq, alerts: TK.alerts.filter(a => a.seq > since) } };
  };

  R['POST /api/sync'] = async () => { startSync(true); return { json: { ok: true } }; };
  R['POST /api/sync_settings'] = async (q, b) => {
    const v = parseInt(b.every, 10);
    if (!SYNC_CHOICES.includes(v)) return bad(400, 'قيمة غير صالحة');
    store_.set('sync_every', v); log('تغيير فاصل المزامنة', v === 0 ? 'يدوي' : (v / 60) + ' دقيقة');
    return { json: { ok: true, every: v } };
  };

  R['GET /api/fat_options'] = async q => {
    let s = S.byUser[(q.u || '').trim().toLowerCase()];
    if (!s) return bad(404, 'المشترك غير موجود');
    if (!s.zone) { await S.refreshSubs(); s = S.byUser[(q.u || '').trim().toLowerCase()] || s; }
    const pn = P(s);
    const dev = ((await pn.get(`/subscriptions/${s.sid}/device`)) || {}).model || {};
    const fdtId = q.fdt || (dev.fdt || {}).id;
    const fdts = pairs(await pn.get('/network-elements/fdts', { zoneId: s.zone }));
    const fats = fdtId ? pairs(await pn.get('/network-elements/fats', { fdtId })) : [];
    return { json: { fdt_id: fdtId || null, fat_id: (dev.fat || {}).id || null, fat: dv(dev.fat), fdt: dv(dev.fdt), locked: !!dev.isNetworkElementsEditingLocked, fdts, fats } };
  };

  R['POST /api/change_fat'] = async (q, b) => {
    const s = S.byUser[(b.u || '').trim().toLowerCase()];
    if (!s) return bad(404, 'المشترك غير موجود');
    if (typeof b.fat !== 'string' || typeof b.fdt !== 'string' || !b.fat || !b.fdt) return bad(400, 'اختر FDT و FAT');
    const pn = P(s);
    const dev = ((await pn.get(`/subscriptions/${s.sid}/device`)) || {}).model || {};
    if (dev.isNetworkElementsEditingLocked) return bad(409, 'اللوحة تمنع تعديل الفات لهذا المشترك');
    const old = dv(dev.fat);
    if ((dev.fat || {}).id === b.fat && (dev.fdt || {}).id === b.fdt) return bad(400, 'هذا هو الفات الحالي للمشترك');
    await pn.put(`/subscriptions/${s.sid}/device`, { fat: b.fat, fdt: b.fdt });
    // نقرأ القيمة الجديدة من اللوحة للتأكد من أنها حُفظت فعلاً
    const m = ((await pn.get(`/subscriptions/${s.sid}/device`)) || {}).model || {};
    const d = S.setDevice(s.sid, m); S.saveFats();
    log('تغيير فات', `${s.username}: ${old} ← ${d.fat}`);
    return { json: { ok: (m.fat || {}).id === b.fat, fat: d.fat, fdt: d.fdt, old } };
  };

  R['POST /api/disconnect'] = async (q, b) => {
    const s = S.byUser[(b.u || '').trim().toLowerCase()];
    if (!s) return bad(404, 'المشترك غير موجود');
    await P(s).post(`/subscriptions/${s.sid}/disconnect`);
    log('قطع اتصال', s.username);
    return { json: { ok: true } };
  };

  R['POST /api/panel/connect'] = async (q, b) => {
    const slot = String(b.slot || '1');
    if (!PANELS[slot]) return bad(400, 'حساب غير معروف');
    try { await PANELS[slot].login((b.username || '').trim(), b.password || ''); }
    catch (e) { return bad(400, e.message); }
    log('ربط حساب اللوحة ' + slot, PANELS[slot].user);
    startSync(true);
    return { json: { ok: true } };
  };
  R['POST /api/panel/disconnect'] = async (q, b) => {
    const slot = String(b.slot || '1');
    if (!PANELS[slot]) return bad(400, 'حساب غير معروف');
    PANELS[slot].disconnect(); S.dropAccount(slot); log('فصل حساب اللوحة ' + slot);
    return { json: { ok: true } };
  };
  R['GET /api/users'] = async () => ({ json: { users: [] } });
  R['GET /api/log'] = async () => ({ json: { rows: store_.get('log', []).slice().reverse() } });

  /* ───────── نقطة الدخول للواجهة ───────── */
  async function call(path, opt) {
    opt = opt || {};
    const method = (opt.method || 'GET').toUpperCase();
    const u = new URL(path, 'http://local');
    const q = Object.fromEntries(u.searchParams);
    let body = {}; try { body = opt.body ? JSON.parse(opt.body) : {}; } catch (e) { }
    const h = R[method + ' ' + u.pathname];
    if (!h) return { status: 404, json: { error: 'غير موجود' } };
    try {
      const r = await h(q, method === 'GET' ? q : body);
      return { status: r.status || 200, json: r.json };
    } catch (e) {
      if (e instanceof NotConnected) return { status: 503, json: { error: e.message, panel: false } };
      return { status: 500, json: { error: 'خطأ: ' + (e && e.message) } };
    }
  }
  // مسارات GET تأخذ المعامل الأول q (الاستعلام)، ومسارات POST تأخذ (q, body)
  const _wrap = {};
  for (const k of Object.keys(R)) { const f = R[k]; _wrap[k] = k.startsWith('GET') ? (q) => f(q) : (q, b) => f(q, b); }
  Object.assign(R, _wrap);

  const api = { call, _S: S, _PANELS: PANELS, _startSync: startSync, _http: http };
  if (typeof window !== 'undefined') { window.LocalApi = api; setTimeout(() => { scheduleSync(); startSync(false); startTickets(); }, 500); }
  if (typeof module !== 'undefined') module.exports = api;
})();
