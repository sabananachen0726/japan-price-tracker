// Onsight → Japan Price Tracker sync. Runs in GitHub Actions; read-only against Onsight.
//
// The Onsight allowance (60 calls per rolling minute, 10,000 per rolling 24 hours, 429s
// included) is shared by every company integration. Rules this file enforces:
//  - only the paths in ALLOWED are ever requested; nothing is written to Onsight
//  - products are listed 50 a page and, except for the weekly full list, only those
//    changed since the last run (modifiedAfter)
//  - custom fields (one call per product) are read only for products that are new to us
//  - one request at a time, at least MIN_GAP_MS apart
//  - token reused until near its 7-day expiry; at most one re-login per run
//  - any 429: stop at once, no retry; no call at all until the wait Onsight gave (or 30 min)
//  - Remaining-Day under 4,000: listing only; under 2,000: stop
//  - our own cap: CAP_24H calls in any rolling 24 hours (Sabrina's decision, 11 Dec 2026)
// Logs carry counts only: the repository is public, so its Actions logs are too.
import {JapanMasterImport} from '../../src/shell/dom/domain/master-import.js';
import {kindFromContainer} from '../../src/shared/container-kind.js';
import {ONSIGHT_SNAPSHOT_VERSION} from '../../src/shared/onsight-snapshot.js';
export {snapshotSource} from '../../src/shared/onsight-snapshot.js';

export const CAP_24H = 200;
export const MIN_GAP_MS = 2000;
export const ESSENTIAL_BELOW = 4000;
export const STOP_BELOW = 2000;
export const NEW_FIELD_READS_PER_RUN = 20;
export const DETAIL_READS_PER_RUN = 20;
export const FULL_LIST_RESERVE = 130; // about 116 pages for ~5,800 products, plus margin
const DAY = 86400000;
const DEFAULT_BLOCK_MS = 30 * 60000;
const LIST_FIELDS = 'Id,Name,ProductCode,Barcode,PrimaryImage,ImageLocation,Status,ModifiedAt';

export const ALLOWED = [
  ['POST', /^\/apitokens$/],
  ['GET', /^\/products\?[^/]*$/],
  ['GET', /^\/products\/\d+\?[^/]*$/],
  ['GET', /^\/products\/\d+\/customfields\?[^/]*$/]
];
export const allowed = (method, path) => ALLOWED.some(([m, re]) => m === method && re.test(path));

// Custom field names as they appear in Onsight; the Excel export adds " Value".
const fieldKey = name => String(name ?? '').trim().replace(/\s+/g, ' ').toLowerCase().replace(/ value$/, '');
export const FIELD = {origin: 'place of production', kind: 'item kind', barcode: 'barcode'};

// Onsight documents camelCase properties but its own examples answer in PascalCase.
export const pick = (obj, name) => {
  if (!obj || typeof obj !== 'object') return undefined;
  if (name in obj) return obj[name];
  const want = name.toLowerCase();
  for (const k of Object.keys(obj)) if (k.toLowerCase() === want) return obj[k];
  return undefined;
};

export function readFields(list) {
  const out = {};
  for (const f of list || []) {
    const key = fieldKey(pick(f, 'name'));
    if (key) out[key] = String(pick(f, 'value') ?? '').trim();
  }
  return out;
}

export function imageUrl(p) {
  const file = String(pick(p, 'primaryImage') ?? '').trim(),
    base = String(pick(p, 'imageLocation') ?? '').trim();
  if (!file || !base) return '';
  return base + (base.endsWith('/') ? '' : '/') + pick(p, 'id') + '/' + file;
}

// API product + known custom fields → the row shape JapanMasterImport.row() reads.
export function sourceRow(p, known) {
  return {
    code: String(pick(p, 'productCode') ?? '').trim(),
    primaryBarcode: pick(p, 'barcode'),
    fallbackBarcode: known?.b || '',
    name: pick(p, 'name'),
    imgUrl: imageUrl(p),
    origin: known?.o || '',
    itemKind: known?.k || '',
    isActive: pick(p, 'status')
  };
}

export function brisbaneDay(ms) {
  const d = new Date(ms + 10 * 3600000);
  return {date: d.toISOString().slice(0, 10), weekday: d.getUTCDay()};
}
// Onsight accepts 'YYYY-MM-DDTHH:MM:SS' in UTC.
export const onsightTime = ms => new Date(ms).toISOString().slice(0, 19);

export class OnsightError extends Error {}
// A planned stop (limit reached, told to wait): progress is kept and the run ends normally.
export class StopError extends OnsightError {
  constructor(message, {blockedUntil = 0} = {}) {
    super(message);
    this.blockedUntil = blockedUntil;
  }
}

// Rolling 24-hour call log: [[minuteEpoch, count], ...].
export function usage24h(log, nowMs) {
  const from = Math.floor((nowMs - DAY) / 60000);
  return (log || []).filter(([m]) => m > from).reduce((sum, [, n]) => sum + n, 0);
}
function recordCall(log, nowMs) {
  const m = Math.floor(nowMs / 60000),
    from = Math.floor((nowMs - DAY) / 60000);
  const out = (log || []).filter(([x]) => x > from);
  const last = out[out.length - 1];
  if (last && last[0] === m) last[1]++;
  else out.push([m, 1]);
  return out;
}

// 429 body: {"error":{"code":"rate_limit_exceeded","limit_type":"minute"|…,"retry_after_seconds":38}}.
// Minute limit: wait the seconds given. 24-hour limit (or unknown): the seconds given, at least 30 minutes.
export function retryAfterMs(res) {
  const err = pick(res.json, 'error');
  const sec = Number(pick(err, 'retry_after_seconds')) || Number(pick(res.json, 'retry_after_seconds')) || Number(res.headers?.['retry-after']);
  const ms = Number.isFinite(sec) && sec > 0 ? sec * 1000 : 0;
  const minute = String(pick(err, 'limit_type') ?? pick(res.json, 'limit_type') ?? '').toLowerCase() === 'minute';
  if (minute && ms) return ms;
  return Math.max(ms, DEFAULT_BLOCK_MS);
}

export function createClient({http, sleep, log, store, now, state, minGapMs = MIN_GAP_MS, cap = CAP_24H}) {
  let token = null,
    last = 0,
    relogged = false,
    logins = 0,
    calls = 0,
    remaining = Infinity; // only what Onsight said during this run
  async function send(method, path, headers, body) {
    if (!allowed(method, path)) throw new OnsightError('已擋下不在允許清單上的請求：' + method + ' ' + path.split('?')[0]);
    return http(method, path, headers, body);
  }
  async function login(force) {
    const saved = force ? null : await store.getToken();
    if (saved?.token && now() - Date.parse(saved.issuedAt) < 6 * DAY) {
      token = saved.token;
      return;
    }
    const res = await send('POST', '/apitokens', {}, {
      ApiKey: process.env.ONSIGHT_API_KEY,
      ApiSecret: process.env.ONSIGHT_API_SECRET
    });
    if (res.status === 429) throw new StopError('Onsight 要求暫停呼叫（登入時）', {blockedUntil: now() + retryAfterMs(res)});
    if (res.status === 401) throw new OnsightError('Onsight 拒絕登入：API Key 或 Secret 不正確');
    if (res.status !== 201 && res.status !== 200) throw new OnsightError('Onsight 登入失敗（HTTP ' + res.status + '）');
    token = pick(res.json, 'token');
    if (!token) throw new OnsightError('Onsight 登入沒有回傳 token');
    await store.setToken({token, issuedAt: new Date(now()).toISOString()});
    logins++;
    state.loginLog = [...(state.loginLog || []).filter(t => t > now() - DAY), now()];
    log('已重新登入 Onsight（' + (force ? '舊憑證被 Onsight 拒絕' : saved ? '舊憑證快到期' : '沒有已存的憑證') + '）｜最近 24 小時登入 ' + state.loginLog.length + ' 次');
  }
  async function get(path, {essential = false} = {}) {
    if (remaining < STOP_BELOW) throw new StopError('Onsight 剩餘額度低於 ' + STOP_BELOW + '，整輪停止');
    if (!essential && remaining < ESSENTIAL_BELOW) throw new StopError('Onsight 剩餘額度低於 ' + ESSENTIAL_BELOW + '，只做必要的部分');
    if (usage24h(state.callLog, now()) >= cap) throw new StopError('已達 Japan-Price-Tracker 的 24 小時上限（' + cap + ' 次）');
    if (!token) await login(false);
    const wait = last + minGapMs - now();
    if (wait > 0) await sleep(wait);
    last = now();
    calls++;
    state.callLog = recordCall(state.callLog, now()); // 429s count too
    const res = await send('GET', path, {'X-Onsight-AuthToken': token});
    const day = Number(res.headers?.['x-ratelimit-remaining-day']);
    if (Number.isFinite(day)) remaining = state.lastRemaining = day;
    if (res.status === 200) return res.json;
    if (res.status === 429) {
      const ms = retryAfterMs(res);
      throw new StopError('Onsight 回覆用量已滿（HTTP 429），立即停止，' + Math.ceil(ms / 60000) + ' 分鐘內不再呼叫', {blockedUntil: now() + ms});
    }
    if (res.status === 401) {
      // Once per run: first see whether the stored token was replaced (e.g. by a parallel run);
      // only if not, log in again. Still 401 after that: stop this run.
      if (relogged) throw new StopError('重新登入後 Onsight 仍回覆 401，這輪停止');
      relogged = true;
      const saved = await store.getToken();
      if (saved?.token && saved.token !== token && now() - Date.parse(saved.issuedAt) < 6 * DAY) token = saved.token;
      else await login(true);
      return get(path, {essential});
    }
    throw new OnsightError('Onsight 讀取失敗（HTTP ' + res.status + '）');
  }
  // Pages one by one; onPage keeps what arrived before any stop.
  async function pages(path, onPage, opts) {
    for (let page = 0; ; page++) {
      const body = await get(path + (path.includes('?') ? '&' : '?') + 'page=' + page, opts);
      const results = pick(body, 'results') || [];
      await onPage(results);
      const total = Number(pick(body, 'totalPage'));
      if (!results.length || !Number.isFinite(total) || page + 1 >= total) return;
    }
  }
  return {get, pages, stats: () => ({calls, remaining, logins})};
}

// Products we know: id → {j: 1 Japan | 0 not | null unchecked, m, c, b, n, i, a, o, k, fb}.
function loadKnown(state) {
  if (typeof state.knownJson === 'string') return JSON.parse(state.knownJson);
  const known = {};
  // v1 progress: custom fields already read for ~3,800 products.
  const old = typeof state.fieldsJson === 'string' ? JSON.parse(state.fieldsJson) : state.fields || {};
  for (const [id, f] of Object.entries(old)) known[id] = JapanMasterImport.isJapan(f.o) ? {j: 1, o: f.o, k: f.k || '', fb: f.b || ''} : {j: 0};
  return known;
}

// Japanese products already in the site's master (from the Excel imports): no custom-field reads needed.
export function masterIndex(main) {
  const japan = new Set((main?.masterJapanCodes || []).map(c => JapanMasterImport.norm(c)));
  const out = new Map();
  for (const p of Object.values(main?.products || {})) {
    const code = JapanMasterImport.norm(p?.itemCode);
    if (!code) continue;
    if (japan.has(code) || JapanMasterImport.isJapan(p.placeOfProduction)) out.set(code, {o: p.placeOfProduction || 'JAPAN', k: p.itemKind || (p.kind === 'frozen' ? 'Frozen' : p.kind === 'dry' ? 'Dry' : '')});
  }
  return out;
}

// Items on the Japanese suppliers' PIs (SilkRoad / Tencho) are Japanese goods, so they need
// no custom-field read either. Kind comes from the container number (…F = frozen).
export function piIndex(containers) {
  const codes = new Map(),
    barcodes = new Map();
  for (const [name, c] of Object.entries(containers || {})) {
    const kind = kindFromContainer(c?.container || name);
    for (const row of c?.rows || []) {
      const code = JapanMasterImport.norm(row?.itemCode),
        bc = JapanMasterImport.barcode(row?.barcode);
      if (code && !code.startsWith('__')) codes.set(code, kind || codes.get(code) || '');
      if (bc) barcodes.set(bc, kind || barcodes.get(bc) || '');
    }
  }
  return {codes, barcodes};
}
const kindLabel = k => k === 'frozen' ? 'Frozen' : k === 'dry' ? 'Dry' : '';

// Firestore cannot hold arrays of arrays, so callLog is stored flat.
export function loadState(raw) {
  const s = {...(raw || {})};
  if (Array.isArray(s.callLog) && s.callLog.length && !Array.isArray(s.callLog[0])) {
    const pairs = [];
    for (let i = 0; i + 1 < s.callLog.length; i += 2) pairs.push([s.callLog[i], s.callLog[i + 1]]);
    s.callLog = pairs;
  }
  return s;
}

export async function runSync({client, store, state, now, log, master, piContainers = {}, cap = CAP_24H, forceFull = false}) {
  const today = brisbaneDay(now()).date;
  const known = loadKnown(state);
  const result = {calls: 0, listed: 0, fieldReads: 0, full: false, published: false, stop: ''};
  const save = () => store.setState({
    v: 2,
    knownJson: JSON.stringify(known),
    count: Object.keys(known).length,
    baselineDone: !!state.baselineDone,
    cursor: state.cursor || '',
    lastFullAt: state.lastFullAt || 0,
    blockedUntil: state.blockedUntil || 0,
    callLog: (state.callLog || []).flat(),
    loginLog: (state.loginLog || []).filter(t => t > now() - DAY),
    lastRemaining: Number.isFinite(state.lastRemaining) ? state.lastRemaining : null,
    doneDate: state.doneDate || '',
    updatedAt: new Date(now()).toISOString()
  });
  const stopped = err => {
    if (!(err instanceof StopError)) throw err;
    result.stop = err.message;
    if (err.blockedUntil) state.blockedUntil = err.blockedUntil;
    log(err.message);
  };
  if ((state.blockedUntil || 0) > now()) {
    log('Onsight 要求的等待時間還沒到（' + new Date(state.blockedUntil).toISOString() + ' UTC），這次完全不呼叫');
    return {...result, stop: 'blocked', used24h: usage24h(state.callLog, now())};
  }
  if (state.doneDate === today && !forceFull) {
    log('今天已經同步完成，這次不呼叫 Onsight');
    return {...result, stop: 'done', used24h: usage24h(state.callLog, now())};
  }
  const masterJapan = masterIndex(master),
    pi = piIndex(piContainers);
  const onPi = e => {
    const code = JapanMasterImport.norm(e.c),
      bc = JapanMasterImport.barcode(e.b);
    return pi.codes.has(code) ? pi.codes.get(code) : pi.barcodes.has(bc) ? pi.barcodes.get(bc) : null;
  };
  const used = usage24h(state.callLog, now());
  let full = forceFull || !state.baselineDone || now() - (state.lastFullAt || 0) > 8 * DAY || (brisbaneDay(now()).weekday === 0 && brisbaneDay(state.lastFullAt || 0).date !== today);
  if (full && state.baselineDone && cap - used < FULL_LIST_RESERVE) {
    if (forceFull) {
      log('24 小時額度不夠做完整列表（已用 ' + used + ' / ' + cap + '），這次不讀');
      return {...result, stop: 'cap', used24h: used};
    }
    full = false;
    log('24 小時額度不夠做完整列表，這次只讀有變動的商品');
  }
  result.full = full;
  const startedAt = now();
  const seen = new Set();
  let listed = false;
  try {
    const since = full || !state.cursor ? '' : '&modifiedAfter=' + encodeURIComponent(state.cursor);
    await client.pages('/products?includeInactiveProducts=true&includeOnly=' + LIST_FIELDS + since, results => {
      for (const p of results) {
        const id = String(pick(p, 'id'));
        seen.add(id);
        const code = JapanMasterImport.norm(pick(p, 'productCode'));
        const entry = {...(known[id] || {j: null}), m: String(pick(p, 'modifiedAt') ?? ''), c: String(pick(p, 'productCode') ?? '').trim(), b: String(pick(p, 'barcode') ?? ''), n: String(pick(p, 'name') ?? ''), i: imageUrl(p), a: String(pick(p, 'status') ?? '')};
        if (entry.j !== 0 && !entry.o && masterJapan.has(code)) Object.assign(entry, {j: 1, ...masterJapan.get(code)});
        // Option A (11 Dec 2026): products that existed before the first full list are not
        // checked one by one; the last Excel import decides which of them are Japanese.
        if (entry.j !== 1 && !masterJapan.has(code) && onPi(entry) != null) Object.assign(entry, {j: 1, o: entry.o || 'JAPAN', k: entry.k || kindLabel(onPi(entry))});
        if (entry.j == null && !state.baselineDone) entry.j = 0;
        // Non-Japanese products keep only code and barcode, so a later PI can still claim them.
        known[id] = entry.j === 0 ? {j: 0, c: entry.c, b: entry.b} : entry;
      }
      result.listed += results.length;
    }, {essential: true});
    listed = true;
  } catch (err) {
    stopped(err);
  }
  if (listed) {
    if (full) {
      for (const id of Object.keys(known)) if (!seen.has(id)) delete known[id];
      state.lastFullAt = startedAt;
      state.baselineDone = true;
    }
    state.cursor = onsightTime(startedAt - 10 * 60000); // overlap so nothing falls between runs
    // Products already known as not Japanese but now on a Japanese PI: read their details
    // (one call each, a few per run) since only code and barcode were kept.
    for (const [id, e] of Object.entries(known)) {
      if (e.j === 0 && (e.c || e.b) && onPi(e) != null) known[id] = {...e, j: 1, o: 'JAPAN', k: kindLabel(onPi(e)), needsDetail: 1};
    }
    for (const id of Object.keys(known).filter(id => known[id].needsDetail).slice(0, DETAIL_READS_PER_RUN)) {
      try {
        const p = await client.get('/products/' + id + '?includeOnly=' + LIST_FIELDS);
        const e = known[id];
        known[id] = {...e, m: String(pick(p, 'modifiedAt') ?? ''), c: String(pick(p, 'productCode') ?? e.c ?? '').trim(), b: String(pick(p, 'barcode') ?? e.b ?? ''), n: String(pick(p, 'name') ?? ''), i: imageUrl(p), a: String(pick(p, 'status') ?? '')};
        delete known[id].needsDetail;
        result.detailReads = (result.detailReads || 0) + 1;
      } catch (err) {
        stopped(err);
        break;
      }
    }
    const pending = Object.keys(known).filter(id => known[id].j == null);
    // New products only: one call each, a few per run, never when the allowance is low.
    for (const id of result.stop ? [] : pending.slice(0, NEW_FIELD_READS_PER_RUN)) {
      try {
        let list = [];
        await client.pages('/products/' + id + '/customfields?includeOnly=Name,Value', r => {
          list = list.concat(r);
        });
        const f = readFields(list),
          o = f[FIELD.origin] || '';
        known[id] = JapanMasterImport.isJapan(o) ? {...known[id], j: 1, o, k: f[FIELD.kind] || '', fb: f[FIELD.barcode] || ''} : {j: 0, c: known[id].c, b: known[id].b};
        result.fieldReads++;
      } catch (err) {
        stopped(err);
        break;
      }
    }
  }
  const unchecked = Object.keys(known).filter(id => known[id].j == null || known[id].needsDetail).length;
  if (listed && !unchecked && !result.stop) state.doneDate = today;
  await save();
  result.calls = client.stats().calls;
  result.unchecked = unchecked;
  result.used24h = usage24h(state.callLog, now());
  if (!state.baselineDone) return result;
  // Publish the Japan list (unchecked new products join once read).
  const source = Object.entries(known).filter(([, e]) => e.j === 1 && e.c && !e.needsDetail).map(([id, e]) => ({...sourceRow({id, productCode: e.c, barcode: e.b, name: e.n, status: e.a}, {o: e.o, k: e.k, b: e.fb}), imgUrl: e.i || ''}));
  if (!source.length) return result;
  const parsed = JapanMasterImport.fromSource(source);
  const rows = parsed.rows.map(r => [r.code, r.barcode, r.name, r.imgUrl, r.origin, r.itemKind, r.sourceActive ? 1 : 0]);
  rows.sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
  const revision = hash(JSON.stringify(rows));
  result.japan = rows.length;
  const previous = await store.getSnapshot();
  if (previous?.revision === revision) return result;
  await store.setSnapshot({
    version: ONSIGHT_SNAPSHOT_VERSION,
    syncedAt: new Date(now()).toISOString(),
    revision,
    complete: true,
    rowsJson: JSON.stringify(rows),
    count: rows.length,
    stats: {japan: rows.length, unchecked},
    warnings: parsed.warnings.slice(0, 50)
  });
  result.published = true;
  return result;
}

// Short content fingerprint (FNV-1a, 2 rounds) so the site can tell whether the list changed.
export function hash(text) {
  let a = 0x811c9dc5,
    b = 0x01000193 ^ text.length;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193) >>> 0;
    b = Math.imul(b ^ c, 0x5bd1e995) >>> 0;
  }
  return a.toString(16).padStart(8, '0') + b.toString(16).padStart(8, '0');
}
