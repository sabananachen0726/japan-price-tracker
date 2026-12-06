import {installProtectionManager} from '../protection-manager.js';
import {installImportHub} from '../import-hub.js';
import {installStorageUpgrade} from '../storage-upgrade.js';
import {installPurchasePoolActions} from '../purchase-pool-actions.js';
import {installMasterFill} from '../master-fill.js';
import {commitOrderDraft} from '../../shared/order-version.js';
import {withTemporaryImages} from '../temporary-image-store.js';
import {isUploadedImage,validImageBarcode} from '../../shared/temporary-image.js';
import {editTemporaryProduct} from '../pi-temporary-editor.js';
import {validateTemporaryProduct} from '../../shared/product-identity.js';
import {reviewPiProducts} from '../pi-review.js';
import {createProductResolver} from '../../shared/product-identity.js';
// shell: frame-commands. Declare dependencies here when adding cross-feature calls.
export const definition = {
  "id": "frame-commands",
  "owns": [],
  "imports": ["exportProposalExcel", "rebuildItemToBarcode", "chooseImportView", "chooseProductView412", "deleteField", "exportToCSV", "PI_REF", "QUOTES_REF", "storageState", "getDoc", "PROD_DOC_REF", "requestDataDeletion", "openDataManager","saveFirebaseData", "refreshUI", "catalogData", "savePiAndShelf", "runTransaction", "db", "CONTAINER_TRACKER_REF", "FieldPath", "ORDER_PLANNER_REF", "arrayRemove", "arrayUnion", "auth", "canPlan", "currentDataMode", "currentRole", "deleteProposal", "events", "frozenSignature", "isAdmin", "loadEmbeddedOrderPlanner", "normalizeContainerNo", "refreshCustomerSource", "routePlannerWorkspace", "safeCatalogKey", "sendContainerSnapshot", "sendPlannerSnapshot", "sendSharedOrderDrafts", "setDoc", "sharedOrderDrafts", "updateDoc", "updateFrozenHeader"],
  "writes": ["frozenSignature"]
};
export function register(context) {}
export function initialize(context) {
  installProtectionManager(context);
  installImportHub(context);
  installStorageUpgrade(context);
  installPurchasePoolActions(context);
  installMasterFill(context);
  let containerReturnScroll = null;
  const containerFrame = document.getElementById('containerTrackerFrame');
  const detailBar = document.createElement('div');
  detailBar.id = 'containerDetailBar';
  detailBar.hidden = true;
  detailBar.innerHTML = '<div><strong data-detail-title></strong><div data-detail-summary></div><div data-detail-feedback role="status" aria-live="polite"></div></div><div class="detail-bar-actions"><button type="button" class="btn btn-outline-secondary" data-detail-action="back">← 返回列表</button><button type="button" class="btn btn-primary" data-detail-action="save">儲存變更</button></div>';
  containerFrame?.parentElement.before(detailBar);
  detailBar.addEventListener('click', e => {
    const action = e.target.closest('[data-detail-action]')?.dataset.detailAction;
    if (action) containerFrame?.contentWindow?.postMessage({type: 'KAISI_CONTAINER_ACTION', action}, '*');
  });
  // Save a PI-only product's temporary name / image (dialog and 商品詳細 share this).
  const saveTemporary = async (barcode, mode, next) => {
    if(!context.isAdmin() || mode!==context.currentDataMode)throw Error('帳號或資料模式已變更，請關閉後重新開啟');
    if(!createProductResolver(window.appData)({barcode}).pending)throw Error('此商品已配對主檔，請關閉後查看正式資料');
    window.appData.piTemporaryProducts ||= {};
    const old=window.appData.piTemporaryProducts[barcode] || {}, now=new Date().toISOString();
    const record={name:next.name,imgUrl:next.imgUrl,updatedAt:now};
    let image;
    if(next.replaceImage && next.imageData){if(!validImageBarcode(barcode)||!isUploadedImage(next.imageData))throw Error('圖片資料無效');if(mode==='live'){record.imageRevision=now;image={barcode,dataUrl:next.imageData}}else record.imageData=next.imageData}
    else if(!next.replaceImage){if(old.imageRevision)record.imageRevision=old.imageRevision;if(mode==='test'&&old.imageData)record.imageData=old.imageData}
    if(record.name||record.imgUrl||record.imageRevision||record.imageData)window.appData.piTemporaryProducts[barcode]=record;
    else delete window.appData.piTemporaryProducts[barcode];
    const ok=await context.saveFirebaseData({temporaryImage:image});
    if(ok){context.refreshUI();context.sendPlannerSnapshot();}
    return ok;
  };
  context.events.onMessage(e => {
    if (!context.auth.currentUser) return;
    const plannerWindow = document.getElementById('plannerFrame')?.contentWindow;
    const containerWindow = document.getElementById('containerTrackerFrame')?.contentWindow;
    if(e.source===containerWindow&&e.data?.type==='KAISI_OPEN_DATA_MANAGER'){if(context.isAdmin())context.openDataManager({container:e.data.container});return;}
    if (e.source === plannerWindow && e.data?.type === 'KAISI_PI_TEMP_EDIT') {
      if(!context.isAdmin() || document.querySelector('.pi-temporary-dialog'))return;
      const barcode=String(e.data.barcode||'');
      const exists=Object.values(window.appData.finalPiContainers||{}).some(p=>(p.rows||[]).some(r=>String(r.barcode)===barcode));
      if(!exists || !createProductResolver(window.appData)({barcode}).pending)return;
      const mode=context.currentDataMode;
      editTemporaryProduct({barcode,value:withTemporaryImages(window.appData,mode).piTemporaryProducts?.[barcode],save:next=>saveTemporary(barcode,mode,next)});
      return;
    }
    // 採購單總覽 → 下載 Excel uses the same supplier proposal export (Admin only).
    if (e.source === plannerWindow && e.data?.type === 'KAISI_PROPOSAL_EXPORT') {
      if (context.isAdmin() && context.sharedOrderDrafts?.[e.data.code]) context.exportProposalExcel(e.data.code);
      return;
    }
    // 商品詳細 saves a name / image URL for a PI-only product without opening the dialog.
    if (e.source === plannerWindow && e.data?.type === 'KAISI_PI_TEMP_SAVE') {
      const reply=(ok,error='')=>plannerWindow.postMessage({type:'KAISI_MASTER_FILL_RESULT',requestId:e.data.requestId,ok,error,changed:ok?['temporary']:[]},'*');
      if(!context.isAdmin())return reply(false,'只有 Admin 可以暫填');
      const barcode=String(e.data.barcode||'');
      const exists=Object.values(window.appData.finalPiContainers||{}).some(p=>(p.rows||[]).some(r=>String(r.barcode)===barcode));
      if(!exists)return reply(false,'找不到這個 PI 商品，請重新整理');
      let next;try{next=validateTemporaryProduct({name:e.data.name||'',imgUrl:e.data.imgUrl||''})}catch(err){return reply(false,err.message)}
      saveTemporary(barcode,context.currentDataMode,{...next,replaceImage:false}).then(ok=>reply(ok,ok?'':'儲存失敗，請重試'),err=>reply(false,err.message||String(err)));
      return;
    }
    if (e.source === plannerWindow && e.data?.type === 'KAISI_PI_MATCH') {
      if(!context.isAdmin())return;
      const barcode=String(e.data.barcode||'');
      const found=Object.values(window.appData.finalPiContainers||{}).some(p=>(p.rows||[]).some(r=>String(r.barcode)===barcode));
      if(!found)return;
      void (async()=>{const review=await reviewPiProducts(window.appData,context.catalogData,[{rows:[{barcode}]}],{chooseOnly:true});if(!review||!Object.keys(review.links).length)return;
        const previous=structuredClone(window.appData);
        if(await context.savePiAndShelf({changes:[],issues:[],review},previous))context.sendPlannerSnapshot();})();
      return;
    }
    if (e.source === plannerWindow && e.data?.type === 'KAISI_PLANNER_HEIGHT') {
      const h = Number(e.data.height);
      if (Number.isFinite(h) && h >= 760 && h <= 400000) {
        const f = document.getElementById('plannerFrame');
        if (f && Math.abs(f.getBoundingClientRect().height - h) > 3) f.style.height = h + 'px';
        context.updateFrozenHeader();
      }
      return;
    }
    if (e.source === plannerWindow && e.data?.type === 'KAISI_PLANNER_READY') {
      context.updateFrozenHeader();
      context.sendPlannerSnapshot();
      context.sendSharedOrderDrafts();
      plannerWindow.postMessage({
        type: 'KAISI_PLANNER_ROLE',
        role: context.currentRole,
        uid: context.auth.currentUser?.uid || ''
      }, '*');
      context.routePlannerWorkspace();
    }
    if (e.source === plannerWindow && e.data?.type === 'KAISI_FREEZE_SYNC') {
      context.frozenSignature = '';
      context.updateFrozenHeader();
      return;
    }
    if (e.source === plannerWindow && e.data?.type === 'KAISI_ORDER_PRESET_SAVE') {
      const code = context.normalizeContainerNo(e.data.code),
        p = e.data.preset || {};
      const reply = (ok, error = '') => plannerWindow.postMessage({
        type: 'KAISI_ORDER_PRESET_RESULT',
        code,
        ok,
        error
      }, '*');
      if (!context.isAdmin() || !code || code.startsWith('__') || !['dry', 'frozen', 'unknown'].includes(p.kind) || !Number.isFinite(Number(p.coverage))) return reply(false, '設定無效或沒有 Admin 權限');
      if (context.currentDataMode !== 'live') return reply(false, 'TEST 模式不會更新共享工作設定');
      const fields = {
        kind: p.kind,
        arrival: String(p.arrival || ''),
        coverage: Number(p.coverage),
        preparedAt: new Date().toISOString(),
        preparedBy: context.auth.currentUser.email || ''
      };
      context.setDoc(context.ORDER_PLANNER_REF, {
        drafts: {
          [code]: fields
        }
      }, {
        merge: true
      }).then(() => reply(true)).catch(err => reply(false, err.code || err.message));
      return;
    }
    if (e.source === plannerWindow && e.data?.type === 'KAISI_ORDER_NOTE_ADD') {
      const code = context.normalizeContainerNo(e.data.code),
        noteText = String(e.data.text || '').trim();
      const reply = (ok, error = '') => plannerWindow.postMessage({
        type: 'KAISI_ORDER_NOTE_RESULT',
        code,
        text: noteText,
        ok,
        error
      }, '*');
      if (!context.canPlan()) return reply(false, '目前帳號沒有留言權限，請使用 Admin 或 Editor 帳號。');
      if (context.currentDataMode !== 'live') return reply(false, 'TEST 模式不會送出共享留言，請切換 LIVE。');
      if (!code || code.startsWith('__')) return reply(false, '請先選擇或儲存工作單，再留言。');
      if (!noteText) return reply(false, '請輸入留言內容。');
      if (noteText.length > 1000) return reply(false, '留言最多 1000 個字，目前 ' + noteText.length + ' 字。');
      const note = {
        id: crypto.randomUUID(),
        by: context.auth.currentUser.email || '',
        uid: context.auth.currentUser.uid,
        at: new Date().toISOString(),
        text: noteText
      };
      context.runTransaction(context.db, async transaction => {
        const snapshot = await transaction.get(context.ORDER_PLANNER_REF);
        const drafts = snapshot.exists() ? snapshot.data().drafts || {} : {};
        if (!Object.hasOwn(drafts, code)) throw Error('這張工作單尚未儲存到雲端或已刪除。請先儲存工作單，再留言。');
        const notes = Array.isArray(drafts[code].notes) ? drafts[code].notes : [];
        transaction.set(context.ORDER_PLANNER_REF, {drafts:{[code]:{notes:[...notes, note]}}}, {mergeFields:[new context.FieldPath('drafts', code, 'notes')]});
      }).then(() => reply(true)).catch(err => reply(false, err.code === 'permission-denied' ? '雲端拒絕留言寫入，請確認帳號權限；留言內容已保留。' : err.message || err.code));
      return;
    }
    if (e.source === plannerWindow && e.data?.type === 'KAISI_ORDER_NOTE_DELETE') {
      const code = context.normalizeContainerNo(e.data.code),
        id = String(e.data.id || '');
      const reply = (ok, error = '') => plannerWindow.postMessage({
        type: 'KAISI_ORDER_NOTE_DELETE_RESULT',
        code,
        id,
        ok,
        error
      }, '*');
      if (!context.isAdmin() || context.currentDataMode !== 'live' || !Object.hasOwn(context.sharedOrderDrafts, code) || !id) return reply(false, '僅 Admin 可以刪除已儲存工作單的留言');
      const notes = context.sharedOrderDrafts[code]?.notes || [];
      const note = notes.find((n, index) => (n.id || 'legacy-' + index) === id);
      if (!note) return reply(false, '找不到這則留言，可能已由其他人刪除');
      context.updateDoc(context.ORDER_PLANNER_REF, new context.FieldPath('drafts', code, 'notes'), context.arrayRemove(note)).then(() => reply(true)).catch(err => reply(false, err.code || err.message));
      return;
    }
    if (e.source === plannerWindow && e.data?.type === 'KAISI_ORDER_DELETE') {
      const code = context.normalizeContainerNo(e.data.code);
      if (!context.isAdmin() || !code || code.startsWith('__')) {
        plannerWindow.postMessage({
          type: 'KAISI_ORDER_DELETE_RESULT',
          code,
          ok: false,
          error: context.isAdmin() ? '請選擇有效的工作單' : '僅 Admin 可刪除'
        }, '*');
        return;
      }
      // A local draft has never been shared. Clear it locally instead of rejecting an Admin.
      if (context.currentDataMode === 'test' || !Object.hasOwn(context.sharedOrderDrafts, code)) {
        context.requestDataDeletion({container:code,localWork:true}).then(ok=>plannerWindow.postMessage({type:'KAISI_ORDER_DELETE_RESULT',code,ok,localOnly:true,error:ok?'':'已取消刪除'},'*'));
        return;
      }
      context.deleteProposal(code).catch(err => plannerWindow.postMessage({
        type: 'KAISI_ORDER_DELETE_RESULT',
        code,
        ok: false,
        error: err.message
      }, '*'));
    }
    if (e.source === plannerWindow && e.data?.type === 'KAISI_ORDER_SAVE') {
      const code = context.normalizeContainerNo(e.data.code),
        draft = e.data.draft;
      const requestId = e.data.requestId;
      const expectedVersion = e.data.expectedVersion;
      if (!context.canPlan()) {
        plannerWindow.postMessage({
          type: 'KAISI_ORDER_SAVE_RESULT',
          code,
          ok: false,
          requestId,
          error: '唯讀帳號不能儲存'
        }, '*');
        return;
      }
      if (!code || code.startsWith('__') || !draft || typeof draft.rows !== 'object') return;
      const cleaned = {
        kind: draft.kind === 'frozen' ? 'frozen' : 'dry',
        arrival: String(draft.arrival || ''),
        coverage: Number(draft.coverage) || 0,
        rows: {},
        itemNotes: {},
        snapshot: {},
        submittedBy: context.auth.currentUser.email || '',
        revision: typeof e.data.revision === 'string' ? e.data.revision : crypto.randomUUID(),
        updatedAt: new Date().toISOString()
      };
      Object.entries(draft.rows).forEach(([item, q]) => {
        if (context.safeCatalogKey(item) && Number.isInteger(Number(q)) && Number(q) >= 0) {
          cleaned.rows[item.toUpperCase()] = Number(q);
          const identity = createProductResolver(window.appData)({itemCode:item,barcode:item.startsWith('__JAN_')?item.slice(6):window.appData.itemToBarcode?.[item]||''});
          const barcode = identity.barcode || identity.product.primaryBarcode || '';
          const piRow = Object.values(window.appData.finalPiContainers||{}).flatMap(p=>p.rows||[]).find(r=>createProductResolver(window.appData)(r).key===item);
          cleaned.snapshot[item.toUpperCase()] = {
            barcode,
            name: identity.product.name || piRow?.name || (item.startsWith('__JAN_') ? '待補商品資料 · '+barcode : item)
          };
        }
      });
      // Final customer orders added on top of this container, by store (read-only source).
      cleaned.customerFinal = {};
      cleaned.customerSource = ['live', 'cache', 'none'].includes(e.data.customerSource) ? e.data.customerSource : 'none';
      Object.entries(e.data.customerFinal && typeof e.data.customerFinal === 'object' ? e.data.customerFinal : {}).forEach(([item, stores]) => {
        const code = String(item || '').toUpperCase();
        if (!context.safeCatalogKey(code) || !stores || typeof stores !== 'object') return;
        const clean = {};
        for (const [store, boxes] of Object.entries(stores)) {
          const name = String(store || '').trim().slice(0, 120), n = Number(boxes);
          if (name && Number.isInteger(n) && n > 0 && n <= 1e6) clean[name] = n;
        }
        if (!Object.keys(clean).length) return;
        cleaned.customerFinal[code] = clean;
        const barcode = window.appData.itemToBarcode?.[code] || '';
        cleaned.snapshot[code] ||= {barcode, name: window.appData.products?.[barcode]?.name || code};
      });
      Object.entries(draft.itemNotes || {}).forEach(([item, note]) => {
        const code = String(item || '').toUpperCase();
        const message = String(note || '').trim();
        if (context.safeCatalogKey(code) && message && message.length <= 250) {
          cleaned.itemNotes[code] = message;
          const barcode = window.appData.itemToBarcode?.[code] || '';
          cleaned.snapshot[code] ||= {barcode, name: window.appData.products?.[barcode]?.name || code};
        }
      });
      if (context.currentDataMode === 'test') {
        plannerWindow.postMessage({
          type: 'KAISI_ORDER_SAVE_RESULT',
          code,
          ok: true,
          localOnly: true, requestId
        }, '*');
        return;
      }
      const mode = context.currentDataMode, uid = context.auth.currentUser.uid;
      commitOrderDraft({runTransaction: context.runTransaction, db: context.db,
        ref: context.ORDER_PLANNER_REF, code, cleaned, expectedVersion, FieldPath: context.FieldPath,
        protection:{ref:context.PROD_DOC_REF, field:"customerProtection", uid, isAdmin:context.isAdmin()},
        // A work order whose name has no PI yet is a sales request: it enters 處理中.
        pool:{enter:!Object.entries(window.appData.finalPiContainers || {}).some(([k, p]) => context.normalizeContainerNo(p?.container || k) === context.normalizeContainerNo(code)), at:cleaned.updatedAt, by:cleaned.submittedBy}
      }).then(saved => {
        if (mode !== context.currentDataMode || uid !== context.auth.currentUser?.uid) return;
        plannerWindow.postMessage({type: 'KAISI_ORDER_SAVE_RESULT', code, requestId, ok: true, draft: saved}, '*');
      }).catch(err => {
        if (mode !== context.currentDataMode || uid !== context.auth.currentUser?.uid) return;
        plannerWindow.postMessage({type: 'KAISI_ORDER_SAVE_RESULT', code, requestId, ok: false,
          conflict: err.code === 'order-conflict', latest: err.latest || null, error: err.code || err.message}, '*');
      });
    }
    if (e.source === containerWindow && e.data?.type === 'KAISI_CONTAINER_HEADER') {
      detailBar.querySelector('[data-detail-title]').textContent = String(e.data.title || '').slice(0, 120);
      detailBar.querySelector('[data-detail-summary]').textContent = String(e.data.summary || '').slice(0, 240);
      return;
    }
    if (e.source === containerWindow && e.data?.type === 'KAISI_CONTAINER_FEEDBACK') {
      const el = detailBar.querySelector('[data-detail-feedback]');
      el.textContent = String(e.data.message || '').slice(0, 400);
      el.className = ['ok', 'bad', 'pending'].includes(e.data.kind) ? e.data.kind : '';
      const saving = e.data.kind === 'pending';
      detailBar.querySelectorAll('button').forEach(b => b.disabled = saving);
      return;
    }
    if (e.source === containerWindow && e.data?.type === 'KAISI_CONTAINER_VIEW') {
      const frame = document.getElementById('containerTrackerFrame');
      const height = Number(e.data.height);
      if (!frame || !['detail', 'overview'].includes(e.data.view) || !Number.isFinite(height) || height < 760 || height >= 180000) return;
      if (e.data.view === 'detail' && containerReturnScroll === null) containerReturnScroll = window.scrollY;
      detailBar.hidden = e.data.view !== 'detail';
      detailBar.querySelector('[data-detail-action="save"]').hidden = !context.isAdmin();
      frame.style.height = height + 'px';
      const target = e.data.view === 'detail' ? window.scrollY + frame.getBoundingClientRect().top - 110 : containerReturnScroll;
      if (e.data.view === 'overview') containerReturnScroll = null;
      requestAnimationFrame(() => window.scrollTo({top: Math.max(0, target ?? window.scrollY), behavior: 'instant'}));
      return;
    }
    if (e.source === containerWindow && e.data?.type === 'KAISI_CONTAINER_HEIGHT') {
      const h = Number(e.data.height);
      if (Number.isFinite(h) && h >= 760 && h < 180000) {
        const f = document.getElementById('containerTrackerFrame');
        if (f && Math.abs(f.getBoundingClientRect().height - h) > 5) f.style.height = h + 'px';
      }
      return;
    }
    if (e.source === containerWindow && e.data?.type === 'KAISI_CONTAINER_READY') {
      detailBar.hidden = true;
      containerReturnScroll = null;
      context.sendContainerSnapshot();
    }
    if (e.source === containerWindow && e.data?.type === 'KAISI_CONTAINER_SAVE') {
      const id = e.data.id,
        data = e.data.data;
      if (!context.isAdmin()) {
        containerWindow.postMessage({
          type: 'KAISI_CONTAINER_SAVE_RESULT',
          id,
          ok: false,
          error: '僅 Admin 可修改貨櫃'
        }, '*');
        return;
      }
      if (context.currentDataMode === 'test') {
        containerWindow.postMessage({
          type: 'KAISI_CONTAINER_SAVE_RESULT',
          id,
          ok: false,
          error: 'TEST 模式不能修改正式貨櫃'
        }, '*');
        return;
      }
      if (!data || !Array.isArray(data.containers) || !data.settings) return;
      context.setDoc(context.CONTAINER_TRACKER_REF, data).then(() => containerWindow.postMessage({
        type: 'KAISI_CONTAINER_SAVE_RESULT',
        id,
        ok: true
      }, '*')).catch(err => containerWindow.postMessage({
        type: 'KAISI_CONTAINER_SAVE_RESULT',
        id,
        ok: false,
        error: err.code || err.message
      }, '*'));
    }
  });
  document.addEventListener('shown.bs.tab', e => {
    if (e.target?.id === 'planner-tab') {
      context.loadEmbeddedOrderPlanner();
      context.refreshCustomerSource();
    }
  });
}
