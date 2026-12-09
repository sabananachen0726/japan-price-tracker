// Onsight → Japan Price Tracker sync (read-only against Onsight).
// Runs in GitHub Actions. Only GET requests go to Onsight, plus POST /apitokens to log in.
// Logs carry counts only: the repository is public, so its Actions logs are too.
import {JapanMasterImport} from '../../src/shell/dom/domain/master-import.js';
import {ONSIGHT_SNAPSHOT_VERSION} from '../../src/shared/onsight-snapshot.js';
export {snapshotSource} from '../../src/shared/onsight-snapshot.js';

const DAY = 86400000;

// Custom field names as they appear in Onsight; the Excel export adds " Value".
const fieldKey = name => String(name ?? '').trim().replace(/\s+/g, ' ').toLowerCase().replace(/ value$/, '');
export const FIELD = {origin: 'place of production', kind: 'item kind', barcode: 'barcode'};

// Onsight documents camelCase properties but its own examples answer in PascalCase.
export const pick = (obj, name) => {
  if (!obj) return undefined;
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

// API product + its cached custom fields → the row shape JapanMasterImport.row() reads.
export function sourceRow(p, cached) {
  return {
    code: String(pick(p, 'productCode') ?? '').trim(),
    primaryBarcode: pick(p, 'barcode'),
    fallbackBarcode: cached?.b || '',
    name: pick(p, 'name'),
    imgUrl: imageUrl(p),
    origin: cached?.o || '',
    itemKind: cached?.k || '',
    isActive: pick(p, 'status')
  };
}

export class OnsightError extends Error {}
// Onsight's daily allowance is used up: not a fault, the next scheduled run continues.
export class QuotaError extends OnsightError {}

export function createClient({http, sleep, log, store, now, minGapMs = 1300}) {
  let token = null,
    last = 0,
    remainingDay = Infinity,
    rateLimited = 0,
    calls = 0;
  async function login(force) {
    const saved = force ? null : await store.getToken();
    if (saved?.token && now() - Date.parse(saved.issuedAt) < 6 * DAY) {
      token = saved.token;
      return;
    }
    const res = await http('POST', '/apitokens', {}, {
      ApiKey: process.env.ONSIGHT_API_KEY,
      ApiSecret: process.env.ONSIGHT_API_SECRET
    });
    if (res.status === 401) throw new OnsightError('Onsight 拒絕登入：API Key 或 Secret 不正確');
    if (res.status !== 201 && res.status !== 200) throw new OnsightError('Onsight 登入失敗（HTTP ' + res.status + '）');
    token = pick(res.json, 'token');
    if (!token) throw new OnsightError('Onsight 登入沒有回傳 token');
    await store.setToken({token, issuedAt: new Date(now()).toISOString()});
    log('已取得新的 Onsight 登入憑證（' + (force ? '舊憑證被 Onsight 拒絕' : saved ? '舊憑證快到期' : '第一次登入') + '）');
  }
  async function get(path) {
    if (!token) await login(false);
    for (let attempt = 0; attempt < 5; attempt++) {
      const wait = last + minGapMs - now();
      if (wait > 0) await sleep(wait);
      last = now();
      calls++;
      const res = await http('GET', path, {'X-Onsight-AuthToken': token});
      const day = Number(res.headers?.['x-ratelimit-remaining-day']);
      if (Number.isFinite(day)) remainingDay = day;
      if (res.status === 200) {
        rateLimited = 0;
        return res.json;
      }
      if (res.status === 401 && attempt === 0) {
        await login(true);
        continue;
      }
      if (res.status === 429) {
        rateLimited++;
        const body = res.json ? JSON.stringify(res.json) : '';
        const sec = Number(pick(res.json, 'retry_after_seconds')) || Number(res.headers?.['retry-after']) || 60;
        if (rateLimited === 1 && body) log('Onsight 用量限制回應：' + body.slice(0, 200));
        // A long wait, a daily-limit message or repeated refusals mean today's allowance is gone.
        if (sec > 120 || /day|daily|24/i.test(body) || attempt >= 2) throw new QuotaError('Onsight 今天的查詢額度已用完');
        log('Onsight 每分鐘用量已滿，等待 ' + sec + ' 秒');
        await sleep(sec * 1000);
        continue;
      }
      throw new OnsightError('Onsight 讀取失敗（HTTP ' + res.status + '）');
    }
    throw new OnsightError('Onsight 多次重試仍失敗');
  }
  async function pages(path) {
    const out = [];
    for (let page = 0; ; page++) {
      const sep = path.includes('?') ? '&' : '?',
        body = await get(path + sep + 'page=' + page);
      const results = pick(body, 'results') || [];
      out.push(...results);
      const total = Number(pick(body, 'totalPage'));
      if (!results.length || !Number.isFinite(total) || page + 1 >= total) return out;
    }
  }
  return {
    get,
    pages,
    stats: () => ({calls, remainingDay})
  };
}

export async function runSync({client, store, now, log, maxFieldCalls = 6000, recheckPerRun = 300, keepDayCalls = 1500}) {
  let products;
  try {
    products = await client.pages('/products?includeInactiveProducts=true&includeOnly=Id,Name,ProductCode,Barcode,PrimaryImage,ImageLocation,Status,ModifiedAt');
  } catch (err) {
    if (!(err instanceof QuotaError)) throw err;
    log('Onsight 今天的查詢額度已用完，這次先不讀，下次排程再試');
    return {complete: false, quota: true, products: 0, fetched: 0};
  }
  log('Onsight 商品共 ' + products.length + ' 筆');
  const state = (await store.getState()) || {};
  // Stored as one JSON string: a map with thousands of keys exceeds Firestore's index-entry limit.
  const cache = typeof state.fieldsJson === 'string' ? JSON.parse(state.fieldsJson) : state.fields || {};
  const ids = new Set(products.map(p => String(pick(p, 'id'))));
  for (const id of Object.keys(cache)) if (!ids.has(id)) delete cache[id];
  // Custom fields need one call per product. Unchecked or changed products first,
  // then a rolling re-check of the oldest ones (a custom field edit may not change modifiedAt).
  const due = [],
    recheck = [];
  for (const p of products) {
    const id = String(pick(p, 'id')),
      c = cache[id];
    if (!c || c.m !== String(pick(p, 'modifiedAt') ?? '')) due.push(p);
    else recheck.push(p);
  }
  recheck.sort((a, b) => cache[String(pick(a, 'id'))].t - cache[String(pick(b, 'id'))].t);
  const queue = [...due, ...recheck.slice(0, recheckPerRun)];
  const seenNames = new Set();
  let fetched = 0,
    stoppedEarly = false;
  for (const p of queue) {
    if (fetched >= maxFieldCalls || client.stats().remainingDay < keepDayCalls) {
      stoppedEarly = true;
      break;
    }
    const id = String(pick(p, 'id'));
    let list;
    try {
      list = await client.pages('/products/' + encodeURIComponent(id) + '/customfields?includeOnly=Name,Value');
    } catch (err) {
      if (!(err instanceof QuotaError)) throw err;
      log('Onsight 今天的查詢額度已用完，已讀的進度先存起來，下次排程接著讀');
      stoppedEarly = true;
      break;
    }
    fetched++;
    const f = readFields(list);
    for (const k of Object.keys(f)) seenNames.add(k);
    cache[id] = {
      m: String(pick(p, 'modifiedAt') ?? ''),
      t: now(),
      o: f[FIELD.origin] || '',
      k: f[FIELD.kind] || '',
      b: f[FIELD.barcode] || ''
    };
    if (fetched % 500 === 0) {
      await store.setState({fieldsJson: JSON.stringify(cache), count: Object.keys(cache).length, updatedAt: new Date(now()).toISOString()});
      log('已讀取自訂欄位 ' + fetched + ' 筆');
    }
  }
  await store.setState({fieldsJson: JSON.stringify(cache), count: Object.keys(cache).length, updatedAt: new Date(now()).toISOString()});
  const missing = products.filter(p => !cache[String(pick(p, 'id'))]).length;
  const complete = missing === 0;
  log('本次讀取自訂欄位 ' + fetched + ' 筆，尚未讀取 ' + missing + ' 筆');
  const withOrigin = products.filter(p => cache[String(pick(p, 'id'))]?.o).length;
  // A renamed custom field would silently drop every product; stop and say which names exist.
  if (fetched >= 20 && !withOrigin) throw new OnsightError('找不到「Place of Production」自訂欄位。Onsight 目前的自訂欄位名稱：' + ([...seenNames].join('、') || '（無）'));
  const result = {complete, products: products.length, fetched, missing, stoppedEarly};
  if (!complete) {
    log('資料尚未讀完，這次不更新網站資料，下次排程會接著讀');
    return result;
  }
  const source = products.map(p => sourceRow(p, cache[String(pick(p, 'id'))]));
  const parsed = JapanMasterImport.fromSource(source);
  const rows = parsed.rows.map(r => [r.code, r.barcode, r.name, r.imgUrl, r.origin, r.itemKind, r.sourceActive ? 1 : 0]);
  rows.sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
  const revision = hash(JSON.stringify(rows));
  const previous = await store.getSnapshot();
  const snapshot = {
    version: ONSIGHT_SNAPSHOT_VERSION,
    syncedAt: new Date(now()).toISOString(),
    revision,
    complete: true,
    // JSON string: Firestore cannot store nested arrays, and one string keeps index entries low.
    rowsJson: JSON.stringify(rows),
    count: rows.length,
    stats: {total: products.length, japan: parsed.rows.length},
    warnings: parsed.warnings.slice(0, 50)
  };
  await store.setSnapshot(snapshot);
  log('日本貨 ' + parsed.rows.length + ' 款' + (previous?.revision === revision ? '，內容與上次相同' : '，內容已更新'));
  return {...result, japan: parsed.rows.length, changed: previous?.revision !== revision};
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
