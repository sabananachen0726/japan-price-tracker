// Entry point for .github/workflows/onsight-sync.yml.
// Secrets (GitHub → Settings → Secrets and variables → Actions):
//   ONSIGHT_API_KEY, ONSIGHT_API_SECRET, FIREBASE_SERVICE_ACCOUNT (service account JSON)
import {initializeApp, cert} from 'firebase-admin/app';
import {getFirestore} from 'firebase-admin/firestore';
import {createClient, runSync, loadState, CAP_24H} from './core.mjs';

const BASE = 'https://publicapiv5.onsightapp.com';
const log = msg => console.log('[onsight-sync] ' + msg);

const missing = ['ONSIGHT_API_KEY', 'ONSIGHT_API_SECRET', 'FIREBASE_SERVICE_ACCOUNT'].filter(k => !process.env[k]);
if (missing.length) {
  // Not set up yet: finish quietly so the daily schedule does not send failure emails.
  log('尚未設定 ' + missing.join('、') + '，略過本次同步');
  process.exit(0);
}

let account;
try {
  account = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
} catch {
  console.error('[onsight-sync] FIREBASE_SERVICE_ACCOUNT 不是有效的 JSON，請重新貼上 Firebase 下載的整個檔案內容');
  process.exit(1);
}
initializeApp({credential: cert(account)});
const db = getFirestore();
const PRIVATE = db.collection('server_private');
const SNAPSHOT = db.doc('app_data/onsight_sync_v1');
const read = async ref => (await ref.get()).data() || null;

const store = {
  getToken: () => read(PRIVATE.doc('onsight_token')),
  setToken: v => PRIVATE.doc('onsight_token').set(v),
  getState: () => read(PRIVATE.doc('onsight_state')),
  setState: v => PRIVATE.doc('onsight_state').set(v),
  getSnapshot: () => read(SNAPSHOT),
  setSnapshot: v => SNAPSHOT.set(v)
};

async function http(method, path, headers = {}, body) {
  const res = await fetch(BASE + path, {
    method,
    headers: {Accept: 'application/json', ...(body ? {'Content-Type': 'application/json'} : {}), ...headers},
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(60000)
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {}
  return {status: res.status, headers: Object.fromEntries(res.headers), json};
}

const now = () => Date.now();
const sleep = ms => new Promise(r => setTimeout(r, ms));
try {
  const state = loadState(await store.getState());
  const master = await read(db.doc('app_data/main_config')); // read only
  const piDoc = await read(db.doc('app_data/pi_containers_v1')); // read only
  const piContainers = piDoc?.finalPiContainers || master?.finalPiContainers || {};
  const client = createClient({http, sleep, log, store, now, state});
  const result = await runSync({client, store, state, now, log, master, piContainers, forceFull: process.env.ONSIGHT_FULL === 'true'});
  log('本輪呼叫 ' + result.calls + ' 次｜最近 24 小時合計 ' + result.used24h + ' / ' + CAP_24H + ' 次｜Onsight 剩餘額度 ' + (Number.isFinite(client.stats().remaining) ? client.stats().remaining : '本輪未取得') + '｜本輪重新登入 ' + client.stats().logins + ' 次');
  log('結果：' + JSON.stringify({full: result.full, listed: result.listed, fieldReads: result.fieldReads, detailReads: result.detailReads || 0, unchecked: result.unchecked ?? null, japan: result.japan ?? null, published: result.published, stop: result.stop || null}));
} catch (err) {
  console.error('[onsight-sync] 失敗：' + (err?.message || err));
  process.exit(1);
}
