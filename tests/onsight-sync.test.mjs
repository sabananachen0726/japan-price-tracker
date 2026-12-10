import test from 'node:test';
import assert from 'node:assert/strict';
import {createClient, runSync, readFields, imageUrl, sourceRow, hash, budgetFor, brisbaneDay} from '../scripts/onsight-sync/core.mjs';
const OPEN = {dayCalls: 1e9, minGapMs: 0, keepDayCalls: 0};
import {snapshotSource, snapshotUsable} from '../src/shared/onsight-snapshot.js';
import {JapanMasterImport} from '../src/shell/dom/domain/master-import.js';

process.env.ONSIGHT_API_KEY = 'k';
process.env.ONSIGHT_API_SECRET = 's';

function fakeOnsight({products, fields, pageSize = 2, failFirst401 = false, rateLimitOnce = false, quotaAfter = Infinity}) {
  const log = [];
  let issued = 0,
    hit401 = !failFirst401,
    hit429 = !rateLimitOnce;
  const http = async (method, path, headers = {}, body) => {
    log.push(method + ' ' + path);
    if (method === 'POST' && path === '/apitokens') {
      assert.equal(body.ApiKey, 'k');
      issued++;
      return {status: 201, headers: {}, json: {token: 'T' + issued}};
    }
    assert.equal(method, 'GET', 'sync must only read from Onsight');
    if (!hit401) {
      hit401 = true;
      return {status: 401, headers: {}, json: null};
    }
    if (log.filter(l => l.startsWith('GET ')).length > quotaAfter) return {status: 429, headers: {}, json: {error: 'Daily rate limit exceeded', retry_after_seconds: 30000}};
    if (!hit429) {
      hit429 = true;
      return {status: 429, headers: {}, json: {retry_after_seconds: 3}};
    }
    assert.ok(headers['X-Onsight-AuthToken']);
    const url = new URL('http://x' + path),
      page = Number(url.searchParams.get('page') || 0);
    const m = url.pathname.match(/^\/products\/(\d+)\/customfields$/);
    const all = url.pathname === '/products' ? products : m ? fields[m[1]] || [] : null;
    if (!all) return {status: 404, headers: {}, json: null};
    const size = url.pathname === '/products' ? pageSize : 50;
    return {
      status: 200,
      headers: {'x-ratelimit-remaining-day': '9000'},
      json: {totalCount: all.length, totalPage: Math.max(1, Math.ceil(all.length / size)), results: all.slice(page * size, page * size + size)}
    };
  };
  return {http, log, issued: () => issued};
}

function memoryStore(init = {}) {
  const s = {...init};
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

const P = (id, code, extra = {}) => ({Id: id, Name: 'O/S - Item ' + id, ProductCode: code, Barcode: extra.barcode ?? '49010050' + String(id).padStart(5, '0'), PrimaryImage: 'a.jpg', ImageLocation: 'https://img.example/p/', Status: extra.status || 'Active', ModifiedAt: extra.m || '2026-12-01T00:00:00'});
const F = (origin, kind, barcode) => [{name: 'Place of Production', value: origin}, {name: 'Item Kind', value: kind}, ...(barcode ? [{name: 'Barcode', value: barcode}] : [])];

function setup(opts = {}) {
  const products = opts.products || [P(1, 'akag001'), P(2, 'KR100'), P(3, 'akaf002', {barcode: ''}), P(4, 'akag003', {status: 'Inactive'})];
  const fields = opts.fields || {1: F('JAPAN - Dry', 'Dry'), 2: F('KOREA', 'Dry'), 3: F('Japan Frozen', 'Frozen', '4901234567894'), 4: F('JAPAN', '')};
  const api = fakeOnsight({products, fields, ...opts});
  let t = Date.parse('2026-12-09T00:00:00Z');
  const store = memoryStore(opts.store);
  const client = createClient({http: api.http, sleep: async ms => (t += ms), log: () => {}, store, now: () => t, minGapMs: 0});
  return {api, store, client, now: () => t, advance: ms => (t += ms)};
}

test('ONS-01 field helpers read Onsight custom fields, image URL and either property casing', () => {
  assert.deepEqual(readFields([{Name: 'Place of Production Value', Value: ' JAPAN '}, {name: 'Item Kind', value: 'Frozen'}]), {'place of production': 'JAPAN', 'item kind': 'Frozen'});
  assert.equal(imageUrl({id: 7, primaryImage: 'x.png', imageLocation: 'https://i/'}), 'https://i/7/x.png');
  assert.equal(imageUrl({id: 7, primaryImage: '', imageLocation: 'https://i/'}), '');
  const r = JapanMasterImport.row(sourceRow({productCode: 'abc1', name: 'O/S - 名', barcode: '', status: 'Active'}, {o: 'JAPAN', k: '冷凍', b: '4901234567894'}));
  assert.deepEqual([r.code, r.barcode, r.name, r.kind, r.sourceActive, r.usedFallback], ['ABC1', '4901234567894', '名', 'frozen', true, true]);
});

test('ONS-02 full sync keeps only Japan goods with the same rules as the Excel import', async () => {
  const {store, client, now, api} = setup();
  const result = await runSync({client, store, now, log: () => {}, budget: OPEN});
  assert.equal(result.complete, true);
  assert.equal(result.japan, 3);
  const snap = store.data.snapshot;
  assert.ok(snapshotUsable(snap));
  assert.equal(typeof snap.rowsJson, 'string');
  assert.deepEqual(JSON.parse(snap.rowsJson).map(r => r[0]), ['AKAF002', 'AKAG001', 'AKAG003']);
  assert.equal(typeof store.data.state.fieldsJson, 'string');
  assert.ok(!('fields' in store.data.state), 'no large map field (Firestore index limit)');
  const parsed = JapanMasterImport.fromSource(snapshotSource(snap));
  const byCode = Object.fromEntries(parsed.rows.map(r => [r.code, r]));
  assert.equal(byCode.AKAF002.kind, 'frozen');
  assert.equal(byCode.AKAF002.barcode, '4901234567894', 'blank Barcode falls back to the Barcode custom field');
  assert.equal(byCode.AKAG003.sourceActive, false);
  assert.equal(byCode.AKAG001.name, 'Item 1');
  assert.equal(byCode.AKAG001.imgUrl, 'https://img.example/p/1/a.jpg');
  assert.ok(api.log.every(l => l.startsWith('GET ') || l === 'POST /apitokens'));
  assert.equal(api.issued(), 1);
  assert.equal(store.data.token.token, 'T1');
});

test('ONS-03 second run reuses the token and only re-reads changed products plus a small rolling batch', async () => {
  const s = setup();
  await runSync({client: s.client, store: s.store, now: s.now, log: () => {}, budget: OPEN});
  const rev = s.store.data.snapshot.revision;
  s.advance(86400000);
  const api2 = fakeOnsight({products: [P(1, 'akag001', {m: '2026-12-08T00:00:00'}), P(2, 'KR100'), P(3, 'akaf002', {barcode: ''}), P(4, 'akag003', {status: 'Inactive'})], fields: {1: F('JAPAN', 'Frozen'), 2: F('KOREA', 'Dry'), 3: F('Japan Frozen', 'Frozen', '4901234567894'), 4: F('JAPAN', '')}});
  const client2 = createClient({http: api2.http, sleep: async ms => s.advance(ms), log: () => {}, store: s.store, now: s.now, minGapMs: 0});
  const r = await runSync({client: client2, store: s.store, now: s.now, log: () => {}, recheckPerRun: 1, budget: OPEN});
  assert.equal(api2.issued(), 0, 'token stored between runs is reused');
  assert.equal(r.fetched, 2, 'changed product + one rolling re-check');
  assert.ok(api2.log.includes('GET /products/1/customfields?includeOnly=Name,Value&page=0'));
  assert.notEqual(s.store.data.snapshot.revision, rev);
});

test('ONS-04 expired token is replaced once; 429 waits and retries', async () => {
  const {store, client, now} = setup({failFirst401: true, rateLimitOnce: true, store: {token: {token: 'OLD', issuedAt: '2026-12-08T00:00:00Z'}}});
  const before = now();
  const r = await runSync({client, store, now, log: () => {}, budget: OPEN});
  assert.equal(r.complete, true);
  assert.equal(store.data.token.token, 'T1');
  assert.ok(now() - before >= 3000, 'waited retry_after_seconds');
});

test('ONS-05 daily budget: an unfinished first pass saves progress, does not publish, and continues next day', async () => {
  const {store, client, now, advance} = setup();
  // 2 listing pages + 2 custom-field calls = 4 calls
  const r = await runSync({client, store, now, log: () => {}, budget: {dayCalls: 4, keepDayCalls: 0}});
  assert.equal(r.complete, false);
  assert.equal(store.data.snapshot, undefined);
  assert.equal(Object.keys(JSON.parse(store.data.state.fieldsJson)).length, 2);
  assert.equal(store.data.state.usage.calls, 4);
  const again = await runSync({client, store, now, log: () => {}, budget: {dayCalls: 4, keepDayCalls: 0}});
  assert.equal(again.budget, true, 'later run the same day respects what was already used');
  advance(86400000);
  const s2 = createClient({http: fakeOnsight({products: [P(1, 'akag001'), P(2, 'KR100'), P(3, 'akaf002', {barcode: ''}), P(4, 'akag003', {status: 'Inactive'})], fields: {1: F('JAPAN - Dry', 'Dry'), 2: F('KOREA', 'Dry'), 3: F('Japan Frozen', 'Frozen', '4901234567894'), 4: F('JAPAN', '')}}).http, sleep: async ms => advance(ms), log: () => {}, store, now, minGapMs: 0});
  const r2 = await runSync({client: s2, store, now, log: () => {}, budget: {dayCalls: 200, keepDayCalls: 0}, recheckPerRun: 0});
  assert.equal(r2.complete, true);
  assert.equal(r2.fetched, 2);
  const r3 = await runSync({client: s2, store, now, log: () => {}, budget: {dayCalls: 200, keepDayCalls: 0}});
  assert.equal(r3.skipped, true, 'backup run after a finished sync makes no Onsight calls');
});

test('ONS-06 a renamed origin field stops the sync and lists the names Onsight has', async () => {
  const products = Array.from({length: 25}, (_, i) => P(i + 1, 'C' + i));
  const fields = Object.fromEntries(products.map(p => [p.Id, [{name: 'Country', value: 'JAPAN'}]]));
  const {store, client, now} = setup({products, fields, pageSize: 10});
  await assert.rejects(runSync({client, store, now, log: () => {}, budget: OPEN}), /Place of Production.*country/);
  assert.equal(store.data.snapshot, undefined);
});

test('ONS-07 Excel parse and API rows give the same master rows', () => {
  const grid = [['Product Code', 'Barcode', 'Barcode Value', 'Product Name', 'Image URL', 'Place of Production Value', 'Item Kind Value', 'Is Active'], ['akag001', '', '4901234567894', 'O/S - 名', 'u', 'JAPAN', 'Frozen', 'No'], ['x1', '1', '', 'n', '', 'KOREA', '', 'Yes']];
  const a = JapanMasterImport.parse(grid);
  const b = JapanMasterImport.fromSource([{code: 'akag001', primaryBarcode: '', fallbackBarcode: '4901234567894', name: 'O/S - 名', imgUrl: 'u', origin: 'JAPAN', itemKind: 'Frozen', isActive: 'No'}, {code: 'x1', primaryBarcode: '1', origin: 'KOREA', isActive: 'Yes'}]);
  assert.deepEqual(a.rows, b.rows);
  assert.deepEqual(a.stats, b.stats);
  assert.equal(hash('a'), hash('a'));
  assert.notEqual(hash('a'), hash('b'));
});

test('ONS-08 progress saved in the old map form (first run) is picked up', async () => {
  const {store, client, now} = setup({store: {state: {fields: {1: {m: '2026-12-01T00:00:00', t: 1, o: 'JAPAN', k: 'Dry', b: ''}}}}});
  const r = await runSync({client, store, now, log: () => {}, recheckPerRun: 0, budget: OPEN});
  assert.equal(r.fetched, 3);
  assert.equal(r.complete, true);
});

test('ONS-09 daily allowance used up: progress is kept and the run ends without an error', async () => {
  const s1 = setup({quotaAfter: 3});
  const r = await runSync({client: s1.client, store: s1.store, now: s1.now, log: () => {}, recheckPerRun: 0, budget: OPEN});
  assert.equal(r.complete, false);
  assert.equal(r.stoppedEarly, true);
  assert.equal(Object.keys(JSON.parse(s1.store.data.state.fieldsJson)).length, 1);
  assert.equal(s1.store.data.snapshot, undefined);
  const s2 = setup({quotaAfter: 0});
  const r2 = await runSync({client: s2.client, store: s2.store, now: s2.now, log: () => {}, budget: OPEN});
  assert.deepEqual([r2.complete, r2.quota], [false, true]);
});

test('ONS-10 weekday and weekend allowances (Brisbane days)', () => {
  const thu = Date.parse('2026-12-10T04:00:00Z'), sat = Date.parse('2026-12-12T00:00:00Z'), friNightUtc = Date.parse('2026-12-11T19:41:00Z');
  assert.deepEqual(budgetFor(thu), {dayCalls: 1500, minGapMs: 6000, keepDayCalls: 5000, weekend: false});
  assert.equal(budgetFor(sat).dayCalls, 4000);
  assert.equal(brisbaneDay(friNightUtc).date, '2026-12-12');
  assert.equal(budgetFor(friNightUtc).weekend, true, '05:41 Saturday Brisbane counts as weekend');
});
