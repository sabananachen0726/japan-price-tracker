import { JapanMasterImport } from "../domain/master-import.js";
import { snapshotRows, snapshotSource, snapshotUsable } from "../../../shared/onsight-snapshot.js";
// shell/dom: onsight-sync. A GitHub Actions job reads Onsight once a day and writes
// app_data/onsight_sync_v1. An Admin page in LIVE applies a new list through the same
// path as the Excel master import (same rules, one undoable batch in 主檔匯入紀錄).
export const definition = {
  "id": "onsight-sync",
  "owns": [{
    "name": "onsightSyncState",
    "kind": "let"
  }, {
    "name": "checkOnsightSync",
    "kind": "function"
  }, {
    "name": "renderOnsightSyncStatus",
    "kind": "function"
  }],
  "imports": ["auth", "currentDataMode", "db", "doc", "isAdmin", "japanMasterPending", "onSnapshot", "saveJapanMasterPlan", "showAppToast", "storageState"],
  "writes": ["onsightSyncState", "checkOnsightSync", "renderOnsightSyncStatus"]
};
const brisbane = iso => {
  const d = new Date(iso);
  if (isNaN(d)) return '—';
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Australia/Brisbane',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).formatToParts(d).map(p => [p.type, p.value]));
  return `${parts.day}/${parts.month}/${parts.year} ${parts.hour}:${parts.minute}`;
};
export function register(context) {
  context.renderOnsightSyncStatus = function renderOnsightSyncStatus() {
    const el = document.getElementById('onsightSyncStatus');
    if (!el) return;
    const s = context.onsightSyncState,
      snap = s.snapshot,
      applied = window.appData?.onsightSync;
    let text;
    if (s.error) text = 'Onsight 自動同步：' + s.error;
    else if (!snap || !snapshotRows(snap).length) text = 'Onsight 自動同步：尚未有同步資料（每天約 05:41 讀取 Onsight 有變動的商品）。';
    else if (!snapshotUsable(snap)) text = `Onsight 自動同步：最後讀取 ${brisbane(snap.syncedAt)}｜商品資料還在分批讀取，讀完後才會套用。`;
    else {
      text = `Onsight 自動同步：最後讀取 ${brisbane(snap.syncedAt)}｜日本貨 ${snapshotRows(snap).length.toLocaleString()} 款`;
      if (applied && applied.revision === snap.revision) text += `｜已套用（${brisbane(applied.appliedAt)}）`;
      else if (s.noChange === snap.revision) text += '｜主檔已是最新';
      else if (s.busy) text += '｜套用中…';
      else text += '｜等待 Admin 開啟 LIVE 時自動套用';
    }
    el.textContent = text;
  };
  context.checkOnsightSync = async function checkOnsightSync() {
    const s = context.onsightSyncState,
      snap = s.snapshot;
    context.renderOnsightSyncStatus();
    if (s.busy || !snapshotUsable(snap) || context.currentDataMode !== 'live' || !context.isAdmin() || !context.storageState.loaded) return;
    if (window.appData?.onsightSync?.revision === snap.revision || s.noChange === snap.revision || s.failed === snap.revision) return;
    if (context.japanMasterPending) return; // Excel preview open: wait until it is closed or applied.
    s.busy = true;
    context.renderOnsightSyncStatus();
    try {
      const parsed = JapanMasterImport.fromSource(snapshotSource(snap)),
        products = window.appData.products || {},
        plan = JapanMasterImport.plan(parsed, products);
      const changed = Object.keys(plan.beforeByKey).length,
        sameCodes = JSON.stringify(window.appData.masterJapanCodes || null) === JSON.stringify(plan.japanCodes);
      if (!changed && sameCodes) {
        s.noChange = snap.revision;
        return;
      }
      await context.saveJapanMasterPlan({
        fileName: 'Onsight 自動同步 ' + brisbane(snap.syncedAt),
        parsed,
        plan,
        scope: 'live',
        uid: context.auth.currentUser?.uid || '',
        baseProducts: JSON.stringify(products)
      }, {
        onsight: {
          revision: snap.revision,
          syncedAt: snap.syncedAt,
          appliedAt: new Date().toISOString()
        }
      });
      context.showAppToast(`已從 Onsight 自動更新商品主檔：新增 ${plan.added} 款，資料有變動 ${Math.max(0, changed - plan.added)} 款（可在主檔匯入紀錄復原）`, 'success');
    } catch (err) {
      s.failed = snap.revision;
      s.error = '套用失敗：' + (err?.message || err) + '。重新整理頁面會再試一次。';
      context.showAppToast('Onsight 自動同步未套用：' + (err?.message || err), 'danger');
    } finally {
      s.busy = false;
      context.renderOnsightSyncStatus();
    }
  };
}
export function initialize(context) {
  context.onsightSyncState = {
    snapshot: null,
    unsubscribe: null,
    busy: false,
    error: '',
    noChange: '',
    failed: ''
  };
  const watch = () => {
    const s = context.onsightSyncState,
      want = context.currentDataMode === 'live' && context.isAdmin() && context.storageState.loaded;
    if (want && !s.unsubscribe) {
      s.unsubscribe = context.onSnapshot(context.doc(context.db, 'app_data', 'onsight_sync_v1'), snap => {
        s.snapshot = snap.exists() ? snap.data() : null;
        s.error = '';
        context.checkOnsightSync();
      }, err => {
        s.unsubscribe = null;
        s.error = err?.code === 'permission-denied' ? '網站還不能讀取同步資料（Firebase 規則尚未更新）。' : '讀取同步資料失敗。';
        context.renderOnsightSyncStatus();
      });
    } else if (!want && s.unsubscribe) {
      try {
        s.unsubscribe();
      } catch (_) {}
      s.unsubscribe = null;
    }
    if (want) context.checkOnsightSync();
    else context.renderOnsightSyncStatus();
  };
  document.addEventListener('kaisi:storage-state', watch);
}
