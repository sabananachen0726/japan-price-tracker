import test from 'node:test';
import assert from 'node:assert/strict';
import {createClient, runSync, loadState, readFields, imageUrl, sourceRow, hash, allowed, usage24h, retryAfterMs, CAP_24H} from '../scripts/onsight-sync/core.mjs';
import {snapshotSource, snapshotUsable} from '../src/shared/onsight-snapshot.js';
import {JapanMasterImport} from '../src/shell/dom/domain/master-import.js';

process.env.ONSIGHT_API_KEY = 'k';
process.env.ONSIGHT_API_SECRET = 's';
const T0 = Date.parse('2026-12-11T19:41:00Z'); // Saturday 05:41 Brisbane

const P = (id, code, extra = {}) => ({Id: id, Name: 'O/S - Item ' + id, ProductCode: code, Barcode: extra.barcode ?? '49010050' + String(id).padStart(5, '0'), PrimaryImage: 'a.jpg', ImageLocation: 'https://img.example/p/', Status: extra.status || 'Active', ModifiedAt: extra.m || '2026-12-01T00:00:00'});
const F = (origin, kind, barcode) => [{name: 'Place of Production', value: origin}, {name: 'Item Kind', value: kind}, ...(barcode ? [{name: 'Barcode', value: barcode}] : [])];

function fakeOnsight({products, fields = {}, pageSize = 50, script = []}) {
  const log = [];
  let issued = 0;
  const http = async (method, path, headers = {}, body) => {
    log.push(method + ' ' + path);
    const scripted = script.shift();
    if (scripted) return scripted;
    if (method === 'POST' && path === '/apitokens') {
      issued++;
      return {status: 201, headers: {}, json: {token: 'T' + issued}};
    }
    assert.equal(method, 'GET', 'sync must only read from Onsight');
    const url = new URL('http://x' + path),
      page = Number(url.searchParams.get('page') || 0);
    const m = url.pathname.match(/^\/products\/(\d+)\/customfields$/);
    let all;
    if (url.pathname === '/products') {
      const since = url.searchParams.get('modifiedAfter');
      all = since ? products.filter(p => p.ModifiedAt > since) : products;
    } else all = m ? fields[m[1]] || [] : null;
    if (!all) return {status: 404, headers: {}, json: null};
    return {status: 200, headers: {'x-ratelimit-remaining-day': '9000'}, json: {totalCount: all.length, totalPage: Math.max(1, Math.ceil(all.length / pageSize)), results: all.slice(page * pageSize, page * pageSize + pageSize)}};
  };
  return {http, log, issued: () => issued, gets: () => log.filter(l => l.startsWith('GET ')).length};
}

function memoryStore(init = {}) {
  const s = structuredClone(init);
  return {
    data: s,
    getToken: async () => s.token || null,
    setToken: async v => (s.token = v),
    getState: async () => s.state ? structuredClone(s.state) : null,
    setState: async v => (s.state = structuredClone(v)),
    getSnapshot: async () => s.snapshot || null,
    setSnapshot: async v => (s.snapshot = v)
  };
}

const master = {
  masterJapanCodes: ['AKAG001', 'AKAF002'],
  products: {
    '4901005000001': {itemCode: 'AKAG001', placeOfProduction: 'JAPAN', itemKind: 'Dry', kind: 'dry'},
    '4901005000003': {itemCode: 'AKAF002', placeOfProduction: 'JAPAN', itemKind: 'Frozen', kind: 'frozen'}
  }
};
const baseProducts = () => [P(1, 'akag001'), P(2, 'KR100'), P(3, 'akaf002', {barcode: ''}), P(4, 'OLD9')];

async function run(api, store, t, opts = {}) {
  const state = loadState(await store.getState());
  const client = createClient({http: api.http, sleep: async ms => (t.now += ms), log: () => {}, store, now: () => t.now, state, minGapMs: 0});
  return runSync({client, store, state, now: () => t.now, log: () => {}, master: opts.master || master});
}

test('ONS-01 helpers: fields, image URL, allow list, rolling usage, 429 wait', () => {
  assert.deepEqual(readFields([{Name: 'Place of Production Value', Value: ' JAPAN '}, {name: 'Item Kind', value: 'Frozen'}]), {'place of production': 'JAPAN', 'item kind': 'Frozen'});
  assert.equal(imageUrl({id: 7, primaryImage: 'x.png', imageLocation: 'https://i/'}), 'https://i/7/x.png');
  assert.ok(allowed('GET', '/products?page=0'));
  assert.ok(allowed('GET', '/products/12/customfields?includeOnly=Name,Value&page=0'));
  assert.ok(allowed('POST', '/apitokens'));
  for (const [m, p] of [['PUT', '/products/1'], ['PATCH', '/products/1?stockCount=1'], ['DELETE', '/products/1'], ['GET', '/orders?page=0'], ['PUT', '/customers/1/externalkey'], ['POST', '/products'], ['GET', '/products/1']]) assert.equal(allowed(m, p), false, m + ' ' + p);
  assert.equal(usage24h([[Math.floor((T0 - 86400000) / 60000) - 1, 50], [Math.floor(T0 / 60000) - 10, 3]], T0), 3);
  assert.equal(retryAfterMs({json: {error: {code: 'rate_limit_exceeded', limit_type: 'day', retry_after_seconds: 10713}}}), 10713000);
  assert.equal(retryAfterMs({json: {error: {code: 'rate_limit_exceeded', limit_type: 'minute', retry_after_seconds: 38}}}), 38000, 'minute limit: the seconds given');
  assert.equal(retryAfterMs({json: {error: {code: 'rate_limit_exceeded', limit_type: 'day', retry_after_seconds: 120}}}), 30 * 60000, '24-hour limit: at least 30 minutes');
  assert.equal(retryAfterMs({json: null, headers: {'retry-after': '5400'}}), 5400000);
  assert.equal(retryAfterMs({json: null, headers: {}}), 30 * 60000);
  const r = JapanMasterImport.row(sourceRow({productCode: 'abc1', name: 'O/S - 名', barcode: '', status: 'Active'}, {o: 'JAPAN', k: '冷凍', b: '4901234567894'}));
  assert.deepEqual([r.code, r.barcode, r.name, r.kind, r.sourceActive], ['ABC1', '4901234567894', '名', 'frozen', true]);
});

test('ONS-02 first run: one full list, no custom-field reads; Japan from the master; old unknown products not checked', async () => {
  const api = fakeOnsight({products: baseProducts()});
  const store = memoryStore(),
    t = {now: T0};
  const r = await run(api, store, t);
  assert.equal(api.gets(), 1, '4 products = 1 page of 50');
  assert.equal(r.fieldReads, 0);
  assert.equal(r.japan, 2);
  const snap = store.data.snapshot;
  assert.ok(snapshotUsable(snap));
  const rows = JapanMasterImport.fromSource(snapshotSource(snap)).rows;
  assert.deepEqual(rows.map(x => [x.code, x.kind]), [['AKAF002', 'frozen'], ['AKAG001', 'dry']]);
  assert.equal(rows[1].imgUrl, 'https://img.example/p/1/a.jpg');
  assert.ok(api.log.every(l => l.startsWith('GET /products?') || l === 'POST /apitokens'));
  assert.equal(store.data.state.doneDate, '2026-12-12');
  assert.ok(Array.isArray(store.data.state.callLog) && typeof store.data.state.callLog[0] === 'number', 'stored flat for Firestore');
});

test('ONS-03 next weekday: only changed products (modifiedAfter), a new product gets one custom-field read, token reused', async () => {
  const products = baseProducts();
  const api = fakeOnsight({products});
  const store = memoryStore(),
    t = {now: T0};
  await run(api, store, t);
  t.now += 2 * 86400000; // Monday 05:41 Brisbane
  const changed = [...products.map(p => p.Id === 1 ? {...p, Name: 'Renamed', ModifiedAt: '2026-12-13T22:00:00'} : p), P(9, 'akag999', {m: '2026-12-13T23:00:00'})];
  const api2 = fakeOnsight({products: changed, fields: {9: F('JAPAN', 'Dry')}});
  const r = await run(api2, store, t);
  assert.equal(api2.issued(), 0, 'stored token reused');
  assert.ok(api2.log[0].includes('modifiedAfter='), 'only changed products');
  assert.equal(r.listed, 2);
  assert.equal(r.fieldReads, 1);
  assert.equal(api2.gets(), 2);
  const rows = JapanMasterImport.fromSource(snapshotSource(store.data.snapshot)).rows;
  assert.deepEqual(rows.map(x => x.code), ['AKAF002', 'AKAG001', 'AKAG999']);
  assert.equal(rows.find(x => x.code === 'AKAG001').name, 'Renamed');
  const again = await run(api2, store, t);
  assert.equal(again.stop, 'done');
  assert.equal(api2.gets(), 2, 'backup run after a finished day makes no call');
});

test('ONS-04 any 429 stops at once with no retry, and later runs make no call until the wait is over', async () => {
  const api = fakeOnsight({products: baseProducts(), script: [{status: 201, headers: {}, json: {token: 'T'}}, {status: 429, headers: {}, json: {error: {code: 'rate_limit_exceeded', limit_type: 'minute', retry_after_seconds: 40}}}]});
  const store = memoryStore(),
    t = {now: T0};
  const r = await run(api, store, t);
  assert.match(r.stop, /429/);
  assert.equal(api.gets(), 1, 'no retry');
  assert.equal(store.data.state.blockedUntil, T0 + 40000);
  assert.equal(usage24h(loadState(store.data.state).callLog, t.now), 1, 'the refused call is counted');
  t.now += 20000;
  const r2 = await run(api, store, t);
  assert.equal(r2.stop, 'blocked');
  assert.equal(api.gets(), 1);
  t.now += 30000;
  const r3 = await run(api, store, t);
  assert.equal(r3.stop, '');
  assert.equal(api.gets(), 2);
});

test('ONS-05 429 without a wait time blocks for 30 minutes', async () => {
  const api = fakeOnsight({products: baseProducts(), script: [{status: 201, headers: {}, json: {token: 'T'}}, {status: 429, headers: {}, json: null}]});
  const store = memoryStore();
  await run(api, store, {now: T0});
  assert.equal(store.data.state.blockedUntil, T0 + 30 * 60000);
});

test('ONS-06 remaining allowance: under 4,000 listing only, under 2,000 stop', async () => {
  const st = () => ({state: {v: 2, baselineDone: true, lastFullAt: T0, cursor: '2026-12-11T00:00:00', knownJson: '{}'}});
  const store = memoryStore(st());
  const api = fakeOnsight({products: [], script: [{status: 201, headers: {}, json: {token: 'T'}}, {status: 200, headers: {'x-ratelimit-remaining-day': '3500'}, json: {totalPage: 1, results: [P(1, 'akag001'), P(9, 'NEW1', {m: '2026-12-20T00:00:00'})]}}]});
  const r = await run(api, store, {now: T0 + 3600000});
  assert.equal(r.listed, 2);
  assert.equal(r.fieldReads, 0, 'custom fields skipped when under 4,000');
  assert.match(r.stop, /4000/);
  const store2 = memoryStore(st());
  const api2 = fakeOnsight({products: [], script: [{status: 201, headers: {}, json: {token: 'T'}}, {status: 200, headers: {'x-ratelimit-remaining-day': '1500'}, json: {totalPage: 3, results: [P(1, 'akag001')]}}]});
  const r2 = await run(api2, store2, {now: T0 + 3600000});
  assert.match(r2.stop, /2000/);
  assert.equal(api2.gets(), 1, 'second page never requested');
  assert.equal(store2.data.state.cursor, '2026-12-11T00:00:00', 'cursor not moved after an unfinished list');
});

test('ONS-07 our own rolling 24-hour cap (200) stops before any call', async () => {
  assert.equal(CAP_24H, 200);
  const m = Math.floor((T0 - 3600000) / 60000);
  const store = memoryStore({state: {v: 2, baselineDone: true, lastFullAt: T0, cursor: '2026-12-11T00:00:00', knownJson: '{}', callLog: [m, 200]}});
  const api = fakeOnsight({products: baseProducts()});
  const r = await run(api, store, {now: T0});
  assert.match(r.stop, /200/);
  assert.equal(api.log.length, 0, 'no call at all, not even a login');
});

test('ONS-08 401: use a newer stored token if there is one, otherwise log in once; still 401 stops the run', async () => {
  const u = {status: 401, headers: {}, json: null};
  const api = fakeOnsight({products: baseProducts(), script: [u, {status: 201, headers: {}, json: {token: 'T2'}}, u]});
  const store = memoryStore({token: {token: 'OLD', issuedAt: new Date(T0 - 86400000).toISOString()}});
  const r = await run(api, store, {now: T0});
  assert.match(r.stop, /401/);
  assert.equal(api.log.filter(l => l === 'POST /apitokens').length, 1);
  assert.equal(store.data.state.loginLog.length, 1, 'login recorded for the 24-hour count');
  // Stored token changed by someone else between calls: use it, no login.
  const store2 = memoryStore({token: {token: 'OLD', issuedAt: new Date(T0 - 86400000).toISOString()}});
  const api2 = fakeOnsight({products: baseProducts(), script: [u]});
  const state = loadState(null);
  const client = createClient({http: async (...a) => {
    const res = await api2.http(...a);
    if (res.status === 401) store2.data.token = {token: 'NEWER', issuedAt: new Date(T0).toISOString()};
    return res;
  }, sleep: async () => {}, log: () => {}, store: store2, now: () => T0, state, minGapMs: 0});
  const r2 = await runSync({client, store: store2, state, now: () => T0, log: () => {}, master});
  assert.equal(r2.stop, '');
  assert.equal(api2.log.filter(l => l === 'POST /apitokens').length, 0);
  assert.equal(client.stats().logins, 0);
});

test('ONS-09 progress from the first version (custom fields already read) is kept', async () => {
  const fieldsJson = JSON.stringify({2: {o: 'KOREA', k: 'Dry', b: '', m: 'x', t: 1}, 5: {o: 'JAPAN', k: 'Frozen', b: '', m: 'x', t: 1}});
  const store = memoryStore({state: {fieldsJson}});
  const api = fakeOnsight({products: [...baseProducts(), P(5, 'jpz5')]});
  const r = await run(api, store, {now: T0});
  assert.equal(r.fieldReads, 0);
  const rows = JapanMasterImport.fromSource(snapshotSource(store.data.snapshot)).rows;
  assert.deepEqual(rows.map(x => x.code), ['AKAF002', 'AKAG001', 'JPZ5']);
});

test('ONS-10 Excel parse and API rows give the same master rows', () => {
  const grid = [['Product Code', 'Barcode', 'Barcode Value', 'Product Name', 'Image URL', 'Place of Production Value', 'Item Kind Value', 'Is Active'], ['akag001', '', '4901234567894', 'O/S - 名', 'u', 'JAPAN', 'Frozen', 'No'], ['x1', '1', '', 'n', '', 'KOREA', '', 'Yes']];
  const a = JapanMasterImport.parse(grid);
  const b = JapanMasterImport.fromSource([{code: 'akag001', primaryBarcode: '', fallbackBarcode: '4901234567894', name: 'O/S - 名', imgUrl: 'u', origin: 'JAPAN', itemKind: 'Frozen', isActive: 'No'}, {code: 'x1', primaryBarcode: '1', origin: 'KOREA', isActive: 'Yes'}]);
  assert.deepEqual(a.rows, b.rows);
  assert.deepEqual(a.stats, b.stats);
  assert.notEqual(hash('a'), hash('b'));
});

test('ONS-11 items on a Japanese PI count as Japanese without custom-field reads (kind from container)', async () => {
  const pis = {JSR27B0102: {container: 'JSR27B0102', rows: [{itemCode: 'HEA054', barcode: '4977629315098'}]}, JSR27B0202F: {container: 'JSR27B0202F', rows: [{itemCode: '', barcode: '4901005000004'}]}};
  const api = fakeOnsight({products: [...baseProducts(), P(7, 'hea054', {barcode: '4977629315098'}), P(8, 'FRZ8', {barcode: '4901005000004'})]});
  const store = memoryStore();
  const state = loadState(null);
  const client = createClient({http: api.http, sleep: async () => {}, log: () => {}, store, now: () => T0, state, minGapMs: 0});
  const r = await runSync({client, store, state, now: () => T0, log: () => {}, master, piContainers: pis});
  assert.equal(r.fieldReads, 0);
  const rows = JapanMasterImport.fromSource(snapshotSource(store.data.snapshot)).rows;
  const by = Object.fromEntries(rows.map(x => [x.code, x]));
  assert.equal(by.HEA054.name, 'Item 7');
  assert.equal(by.HEA054.kind, 'dry');
  assert.equal(by.FRZ8.kind, 'frozen', 'matched by barcode; F container = frozen');
});

test('ONS-12 a product stored as not Japanese that later appears on a PI gets one detail read', async () => {
  const store = memoryStore({state: {v: 2, baselineDone: true, lastFullAt: T0 - 3600000, cursor: '2026-12-11T00:00:00', knownJson: JSON.stringify({7: {j: 0, c: 'HEA054', b: '4977629315098'}})}});
  const detail = {status: 200, headers: {'x-ratelimit-remaining-day': '9000'}, json: P(7, 'HEA054', {barcode: '4977629315098'})};
  const api = fakeOnsight({products: [], script: [{status: 201, headers: {}, json: {token: 'T'}}, {status: 200, headers: {'x-ratelimit-remaining-day': '9000'}, json: {totalPage: 1, results: []}}, detail]});
  const state = loadState(await store.getState());
  const client = createClient({http: api.http, sleep: async () => {}, log: () => {}, store, now: () => T0, state, minGapMs: 0});
  const r = await runSync({client, store, state, now: () => T0, log: () => {}, master, piContainers: {JSR27B0102: {rows: [{itemCode: 'HEA054', barcode: '4977629315098'}]}}});
  assert.equal(r.detailReads, 1);
  assert.ok(api.log.includes('GET /products/7?includeOnly=Id,Name,ProductCode,Barcode,PrimaryImage,ImageLocation,Status,ModifiedAt'));
  const rows = JapanMasterImport.fromSource(snapshotSource(store.data.snapshot)).rows;
  assert.deepEqual(rows.map(x => [x.code, x.name]), [['HEA054', 'Item 7']]);
});

test('ONS-13 manual full list: runs after the day is done, but never past the 24-hour cap', async () => {
  const st = callLog => ({state: {v: 2, baselineDone: true, lastFullAt: T0 - 3 * 86400000, cursor: '2026-12-11T00:00:00', knownJson: '{}', doneDate: '2026-12-12', callLog}});
  const go = async (store, forceFull) => {
    const state = loadState(await store.getState());
    const api = fakeOnsight({products: baseProducts()});
    const client = createClient({http: api.http, sleep: async () => {}, log: () => {}, store, now: () => T0, state, minGapMs: 0});
    return [await runSync({client, store, state, now: () => T0, log: () => {}, master, forceFull}), api];
  };
  const [r1, a1] = await go(memoryStore(st([])), true);
  assert.equal(r1.full, true);
  assert.ok(!a1.log.find(l => l.startsWith('GET /products?')).includes('modifiedAfter'), 'full list, not incremental');
  const [r2, a2] = await go(memoryStore(st([])), false);
  assert.equal(r2.stop, 'done');
  assert.equal(a2.log.length, 0);
  const [r3, a3] = await go(memoryStore(st([Math.floor((T0 - 3600000) / 60000), 117])), true);
  assert.equal(r3.stop, 'cap');
  assert.equal(a3.log.length, 0);
});
