// Entry point for .github/workflows/onsight-sync.yml.
// Secrets (GitHub → Settings → Secrets and variables → Actions):
//   ONSIGHT_API_KEY, ONSIGHT_API_SECRET, FIREBASE_SERVICE_ACCOUNT (service account JSON)
import {initializeApp, cert} from 'firebase-admin/app';
import {getFirestore} from 'firebase-admin/firestore';
import {createClient, runSync, budgetFor, OnsightError} from './core.mjs';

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
const budget = budgetFor(now());
log((budget.weekend ? '週末' : '平日') + '模式：每分鐘最多 ' + Math.floor(60000 / budget.minGapMs) + ' 次，今天最多 ' + budget.dayCalls + ' 次，Onsight 剩餘額度低於 ' + budget.keepDayCalls + ' 就停');
const client = createClient({http, sleep, log, store, now, minGapMs: budget.minGapMs});
try {
  const result = await runSync({client, store, now, log, budget});
  const used = client.stats();
  log('完成：' + JSON.stringify(result) + '｜本次 Onsight 呼叫 ' + used.calls + ' 次｜今日剩餘額度 ' + (Number.isFinite(used.remainingDay) ? used.remainingDay : '未知'));
} catch (err) {
  console.error('[onsight-sync] 失敗：' + (err instanceof OnsightError ? err.message : (err?.message || err)));
  process.exit(1);
}
