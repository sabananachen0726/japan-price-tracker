import {requestLines, requestRemaining, ageDays, staleCustomerOrders, poolKey, POOL_STALE_DAYS, CANCEL_REASONS} from '../../shared/purchase-pool.js';
import {brisbaneDate} from '../../shared/customer-protection.js';
// planner: purchase-overview (採購單總覽). Declare dependencies here when adding cross-feature calls.
export const definition = {
  "id": "purchase-overview",
  "owns": [{
    "name": "purchasePool",
    "kind": "let"
  }, {
    "name": "renderPurchaseOverview",
    "kind": "function"
  }],
  "imports": ["currentKey", "loadWork", "saveFingerprints", "orderBaselines", "orderConflicts", "orderPending", "localRecovery", "flushRecovery", "storeLocal", "updateWorkSelect", "renderAll", "$", "allPis", "compareContainerIds", "deferredDrafts", "dirtyDrafts", "esc", "events", "fmt", "plannerRole", "state", "trackerFeed"],
  "writes": ["purchasePool", "renderPurchaseOverview"]
};
// Choices made in the 結案 form and unticked boxes survive re-renders (data refreshes arrive any time).
const view = {tab: 'drafts', summaryCarried: false, closing: '', closeChoices: {}, unpicked: new Set(), allArrived: false, status: '', statusKind: '', pendingRequest: ''};
const dmy = value => {
  const m = String(value || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[3]}/${m[2]}/${m[1]}` : '—';
};
const brisbaneDay = iso => {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? String(iso).slice(0, 10) : brisbaneDate(d);
};
export function register(context) {
  context.purchasePool = {requests: {}};
  const live = () => context.trackerFeed?.mode === 'live';
  const admin = () => context.plannerRole === 'admin';
  const hasRows = d => d && (d.preparedAt || Object.values(d.rows || {}).some(x => +x > 0) || Object.values(d.itemNotes || {}).some(n => String(n).trim()));
  const piKeys = () => new Set(context.allPis().map(p => poolKey(p.container)));
  const coverageFor = container => {
    const key = poolKey(container), out = [];
    for (const [name, r] of Object.entries(context.purchasePool?.requests || {})) {
      const lines = Object.values(r.lines || {}).filter(l => Number(l.covered?.[key]) > 0);
      if (lines.length) out.push({name, items: lines.length, qty: lines.reduce((n, l) => n + Number(l.covered[key]), 0)});
    }
    return out;
  };
  // Lines of a submitted work order: own boxes plus Final customer boxes, by Item Code.
  const submittedLines = d => [...new Set([...Object.keys(d.rows || {}), ...Object.keys(d.itemNotes || {}), ...Object.keys(d.customerFinal || {})])]
    .map(code => {
      const own = Number(d.rows?.[code]) || 0, stores = d.customerFinal?.[code] || {};
      const final = Object.values(stores).reduce((n, q) => n + (Number(q) || 0), 0);
      return {code, own, final, total: own + final, stores, note: String(d.itemNotes?.[code] || '').trim()};
    })
    .filter(l => l.own > 0 || l.final > 0 || l.note)
    .sort((x, y) => (x.code.startsWith('__') - y.code.startsWith('__')) || x.code.localeCompare(y.code, 'en', {numeric: true}));
  const draftCard = ([k, d]) => {
    const own = Object.values(d.rows || {}).filter(x => +x > 0);
    const shared = context.deferredDrafts[k];
    const closed = context.purchasePool?.requests?.[k]?.closedAt;
    const status = (shared?.updatedAt ? (context.dirtyDrafts.has(k) ? '已提交 · 有本機未提交修改' : '已提交') : shared?.preparedAt ? '已安排，待提交' : '本機未提交草稿') + (closed ? ' · 已結案（不在業務的工作單選單）' : '');
    let detail = '';
    if (shared?.updatedAt) {
      const lines = submittedLines(shared), qty = lines.reduce((n, l) => n + l.total, 0), finalQty = lines.reduce((n, l) => n + l.final, 0);
      const nameOf = code => shared.snapshot?.[code]?.name || context.state.items.find(i => i.code === code)?.name || code;
      detail = `<details class="ov-detail"><summary>已提交明細：${lines.length} 款／${context.fmt(qty)} 箱${finalQty ? `（含 Final ${context.fmt(finalQty)} 箱）` : ''}${lines.some(l => !l.total && l.note) ? ' · 含僅備註品項' : ''}</summary><div class="pool-table-wrap"><table class="pool-table"><thead><tr><th>Item Code</th><th>商品</th><th class="right">本櫃</th><th>Final 客訂</th><th class="right">合計</th><th>單品備註</th></tr></thead><tbody>${lines.map(l => `<tr><td>${context.esc(l.code.startsWith('__JAN_') ? '待補（' + l.code.slice(6) + '）' : l.code)}</td><td>${context.esc(nameOf(l.code))}</td><td class="right">${context.fmt(l.own)}</td><td>${l.final ? context.esc(Object.entries(l.stores).map(([s, q]) => `${s} ${q}`).join('、')) : '—'}</td><td class="right"><b>${l.total ? context.fmt(l.total) : '僅備註'}</b></td><td>${context.esc(l.note || '')}</td></tr>`).join('')}</tbody></table></div></details>`;
    }
    return `<div class="panel"><div class="row between"><div><b>${context.esc(k)}</b> <span class="tag">${context.esc(status)}</span> · ${context.esc(d.kind === 'frozen' ? '冷凍' : '乾貨')} · 到倉 ${context.esc(d.arrival || '未設定')}<br><span class="muted">${own.length} 款 · ${context.fmt(own.reduce((n, x) => n + (+x || 0), 0))} 箱 · ${Object.values(d.itemNotes || {}).filter(n => String(n).trim()).length} 項商品備註</span></div><div class="row"><button data-open="${context.esc(k)}">開啟</button>${admin() && shared?.updatedAt ? `<button data-export-excel="${context.esc(k)}">下載 Excel</button>` : ''}${admin() ? `<button data-rename="${context.esc(k)}">改名</button>` : ''}<button data-delete="${context.esc(k)}" class="admin-only" ${admin() ? '' : 'hidden'}>刪除</button></div></div>${detail}</div>`;
  };
  const requestCard = (name, r, today) => {
    const lines = requestLines(r).sort((a, b) => (b.remaining > 0) - (a.remaining > 0) || a.code.localeCompare(b.code));
    const remaining = requestRemaining(r), open = lines.filter(l => l.remaining > 0);
    const age = ageDays(brisbaneDay(r.submittedAt), today), stale = remaining > 0 && age !== null && age > POOL_STALE_DAYS;
    const closing = view.closing === name && admin() && open.length;
    const staleOrders = staleCustomerOrders(r, context.state.orders);
    const draft = context.state.drafts[name];
    const reason = l => l.cancelled ? `取消 ${context.fmt(l.cancelled.qty)}（${context.esc(CANCEL_REASONS[l.cancelled.reason] || l.cancelled.reason)}）` : '—';
    const rows = lines.map(l => `<tr class="${l.remaining > 0 ? '' : 'pool-done'}"><td>${context.esc(String(l.code).startsWith('__JAN_') ? '待補（' + l.code.slice(6) + '）' : l.code)}</td><td>${context.esc(l.name || '')}</td><td class="right">${context.fmt(l.qty)}</td><td>${Object.entries(l.covered).map(([c, q]) => `${context.esc(c)} ${context.fmt(q)}`).join('、') || '—'}</td><td>${reason(l)}</td><td class="right"><strong>${l.remaining > 0 ? context.fmt(l.remaining) : '✓'}</strong>${l.remaining > 0 && l.carried ? '<div class="mini muted">延到下次</div>' : ''}</td>${closing ? `<td>${l.remaining > 0 ? `<select data-close-choice="${context.esc(l.code)}" aria-label="${context.esc(l.code)} 處理方式"><option value="carry">延到下次</option>${Object.entries(CANCEL_REASONS).map(([k, v]) => `<option value="${k}"${view.closeChoices[l.code] === k ? ' selected' : ''}>取消：${context.esc(v)}</option>`).join('')}</select>` : ''}</td>` : ''}</tr>`).join('');
    return `<details class="panel pool-card${stale ? ' pool-stale' : ''}" data-pool-request="${context.esc(name)}"${closing || remaining > 0 ? ' open' : ''}><summary><b>${context.esc(name)}</b> <span class="tag">${remaining > 0 ? `處理中 ${open.length} 項／${context.fmt(remaining)} 箱` : '已完成'}</span>${r.closedAt && remaining > 0 ? ' <span class="tag">已結案 · 有延後品項</span>' : ''}${stale ? ` <span class="tag pool-stale-tag">已 ${age} 天</span>` : ''} <span class="muted">已提交 ${dmy(brisbaneDay(r.submittedAt))}${r.submittedBy ? ' · ' + context.esc(r.submittedBy) : ''}</span></summary>${staleOrders.length ? `<div class="pool-warn">客訂表還有 ${staleOrders.length} 筆寫著 ${context.esc(name)}，但這些品項已轉入 PI。請把客訂更新成正式櫃號：${context.esc([...new Set(staleOrders.map(o => o.code))].join('、'))}</div>` : ''}<div class="pool-table-wrap"><table class="pool-table"><thead><tr><th>品號</th><th>商品</th><th class="right">業務單</th><th>已轉 PI</th><th>已取消</th><th class="right">處理中</th>${closing ? '<th>結案處理</th>' : ''}</tr></thead><tbody>${rows}</tbody></table></div><div class="row pool-actions">${draft ? `<button data-open="${context.esc(name)}">開啟業務單</button>` : ''}${draft && admin() && live() ? `<button data-rename="${context.esc(name)}">改名</button>` : ''}${admin() && live() && open.length && !closing ? `<button data-pool-close="${context.esc(name)}">結案…</button>` : ''}${closing ? `<button class="primary" data-pool-close-confirm="${context.esc(name)}">確認結案</button><button data-pool-close-cancel>取消</button><span class="mini muted">「延到下次」會留在處理中，下次訂貨繼續扣；取消的品項不再計算。</span>` : ''}</div></details>`;
  };
  const piCard = p => {
    const qty = (p.rows || []).reduce((n, r) => n + (Number(r.qty) || 0), 0);
    const from = coverageFor(p.container);
    const draft = context.state.drafts[p.container] || context.state.drafts[poolKey(p.container)];
    return `<details class="panel pi-card"><summary><b>${context.esc(p.container)}</b> <span class="tag">${context.esc(p.isFinal ? 'Final' : p.version || '未 Final')}</span> · ${(p.rows || []).length} 款 · ${context.fmt(qty)} 箱 · ${p.received ? '已到貨' : `到港 ${p.eta ? (p.etaEstimated ? '約 ' : '') + dmy(p.eta) : '待定'}`}${from.length ? ` · <span class="muted">來自處理中：${from.map(f => `${context.esc(f.name)} ${f.items} 項`).join('、')}</span>` : ''}</summary><div class="pool-table-wrap"><table class="pool-table"><thead><tr><th>品號</th><th>商品</th><th class="right">箱數</th></tr></thead><tbody>${(p.rows || []).map(r => `<tr><td>${context.esc(String(r.code || '').startsWith('__JAN_') ? r.barcode || '' : r.code)}</td><td>${context.esc(r.name || '')}</td><td class="right">${context.fmt(r.qty)}</td></tr>`).join('')}</tbody></table></div><div class="row pool-actions">${draft ? `<button data-open="${context.esc(p.container)}">開啟工作單</button>` : ''}${p.source !== 'tracker' ? `<button data-pidate="${context.esc(p.container)}">設定到倉日</button>` : ''}</div></details>`;
  };
  context.renderPurchaseOverview = function renderPurchaseOverview() {
    const today = brisbaneDate(), pool = context.purchasePool?.requests || {}, pis = context.allPis(), withPi = piKeys();
    const entries = Object.entries(context.state.drafts).filter(([k, d]) => k !== '__未命名草稿__' && hasRows(d));
    const drafts = entries;
    const sendable = d => Object.values(d.rows || {}).some(x => +x > 0);
    const requests = Object.entries(pool).sort((a, b) => String(a[1].submittedAt || '').localeCompare(String(b[1].submittedAt || '')) || a[0].localeCompare(b[0]));
    const pending = requests.filter(([, r]) => requestRemaining(r) > 0), finished = requests.filter(([, r]) => requestRemaining(r) <= 0).reverse();
    const unpooled = entries.filter(([k, d]) => context.deferredDrafts[k]?.updatedAt && !pool[k] && !withPi.has(poolKey(k)) && sendable(d));
    const incoming = pis.filter(p => !p.received).sort((a, b) => context.compareContainerIds(a.container, b.container));
    const arrived = pis.filter(p => p.received).sort((a, b) => context.compareContainerIds(b.container, a.container));
    const tabs = [['drafts', '工作單', drafts.length], ['pending', '處理中', pending.length], ['incoming', '已有 PI（未到貨）', incoming.length], ['arrived', '已到貨', arrived.length]];
    let body = '';
    if (view.tab === 'drafts') body = `<p class="intro">所有工作單，含本機未提交的草稿（只存在這台電腦的瀏覽器）和已提交的工作單。</p>${drafts.map(draftCard).join('') || '<p class="muted">尚無工作單。</p>'}`;
    if (view.tab === 'pending') {
      body = `<p class="intro">業務單提交後、還沒有 PI 的品項。訂貨規劃的在途會扣掉這些箱數；匯入 PI 時會依品號劃掉。超過 ${POOL_STALE_DAYS} 天標紅。</p>`;
      if (!live()) body += '<p class="pool-warn">處理中只在 LIVE 模式運作；TEST 模式不會記錄。</p>';
      if (live() && unpooled.length) body += `<div class="panel pool-migrate"><h3>還沒加入處理中的已提交工作單（${unpooled.length}）</h3><p class="intro">這些工作單已提交，但沒有同名 PI，也還沒放進處理中。${admin() ? '預設全部勾選；已經到貨或不需要的請取消勾選，再按「加入處理中」。' : '請 Admin 確認是否加入。'}</p>${unpooled.map(([k, d]) => `<label class="pool-migrate-row">${admin() ? `<input type="checkbox" data-pool-pick="${context.esc(k)}"${view.unpicked.has(k) ? '' : ' checked'}>` : ''}<b>${context.esc(k)}</b> <span class="muted">提交 ${dmy(brisbaneDay(context.deferredDrafts[k].updatedAt))} · ${Object.values(d.rows || {}).filter(x => +x > 0).length} 款</span></label>`).join('')}${admin() ? '<div class="row pool-actions"><button class="primary" data-pool-add>加入處理中</button></div>' : ''}</div>`;
      // All pending items across requests, by Item Code (延到下次 can be shown alone).
      const byItem = new Map();
      for (const [name, r] of pending) for (const l of requestLines(r)) {
        if (l.remaining <= 0) continue;
        const key = l.barcode ? 'BC:' + l.barcode : l.code;
        const row = byItem.get(key) || {code: l.code, name: l.name || '', qty: 0, carried: false, from: []};
        if (!String(l.code).startsWith('__')) row.code = l.code;
        row.qty += l.remaining; row.carried ||= !!l.carried; row.from.push({name, qty: l.remaining, carried: !!l.carried});
        byItem.set(key, row);
      }
      const items = [...byItem.values()].sort((a, b) => (a.code.startsWith('__') - b.code.startsWith('__')) || a.code.localeCompare(b.code, 'en', {numeric: true}));
      const shown = view.summaryCarried ? items.filter(i => i.carried) : items;
      if (items.length) body += `<details class="panel pool-summary"${view.summaryOpen ? ' open' : ''}><summary><b>依品項彙總</b>：${items.length} 項／${context.fmt(items.reduce((n, i) => n + i.qty, 0))} 箱處理中，其中延到下次 ${items.filter(i => i.carried).length} 項</summary><div class="row pool-actions"><button type="button" data-summary-carried="0" class="${view.summaryCarried ? '' : 'primary'}">全部</button><button type="button" data-summary-carried="1" class="${view.summaryCarried ? 'primary' : ''}">只看延到下次</button></div><div class="pool-table-wrap"><table class="pool-table"><thead><tr><th>Item Code</th><th>商品</th><th class="right">處理中</th><th>來自業務單</th></tr></thead><tbody>${shown.map(i => `<tr><td>${context.esc(i.code.startsWith('__JAN_') ? '待補（' + i.code.slice(6) + '）' : i.code)}</td><td>${context.esc(i.name)}</td><td class="right"><b>${context.fmt(i.qty)}</b></td><td>${i.from.map(f => `${context.esc(f.name)} ${context.fmt(f.qty)}${f.carried ? ' <span class="tag">延到下次</span>' : ''}`).join('、')}</td></tr>`).join('') || '<tr><td colspan="4" class="muted">沒有延到下次的品項。</td></tr>'}</tbody></table></div></details>`;
      body += pending.map(([k, r]) => requestCard(k, r, today)).join('') || '<p class="muted">目前沒有處理中的品項。</p>';
      if (finished.length) body += `<details class="panel"><summary>已完成的業務單（${finished.length}）</summary>${finished.map(([k, r]) => requestCard(k, r, today)).join('')}</details>`;
    }
    if (view.tab === 'incoming') body = `<p class="intro">已匯入 PI、還沒拆櫃到倉的貨櫃。點開看品項。</p>${incoming.map(piCard).join('') || '<p class="muted">沒有在途的 PI。</p>'}`;
    if (view.tab === 'arrived') {
      const shown = view.allArrived ? arrived : arrived.slice(0, 30);
      body = `<p class="intro">已拆櫃到倉的貨櫃，最新的在最上面。</p>${shown.map(piCard).join('') || '<p class="muted">沒有已到貨的 PI。</p>'}${arrived.length > shown.length ? `<button data-ov-all>顯示全部 ${arrived.length} 櫃</button>` : ''}`;
    }
    context.$('containerCards').innerHTML = `<nav class="overview-tabs" aria-label="採購單分類">${tabs.map(([id, label, n]) => `<button type="button" data-ov-tab="${id}" class="${view.tab === id ? 'active' : ''}" aria-pressed="${view.tab === id}">${label} <span class="count">${n}</span></button>`).join('')}</nav><div class="pool-status ${view.statusKind}" role="status" aria-live="polite">${context.esc(view.status)}</div>${body}`;
  };
}
export function initialize(context) {
  const live = () => context.trackerFeed?.mode === 'live';
  // Move every local trace of a work order from one name to another.
  const moveLocal = (from, to) => {
    if (context.state.drafts[from]) context.state.drafts[to] = context.state.drafts[from];
    delete context.state.drafts[from];
    for (const map of [context.saveFingerprints, context.orderBaselines, context.orderConflicts]) if (map?.has(from)) { map.set(to, map.get(from)); map.delete(from); }
    context.orderPending?.delete(from);
    if (context.dirtyDrafts.has(from)) { context.dirtyDrafts.delete(from); context.dirtyDrafts.add(to); }
    if (context.localRecovery.works?.[from]) { context.localRecovery.works[to] = context.localRecovery.works[from]; delete context.localRecovery.works[from]; }
    context.flushRecovery();
    context.storeLocal();
    context.updateWorkSelect();
    if (context.currentKey() === from) context.loadWork(to); else context.renderAll();
  };
  const rename = from => {
    if (context.plannerRole !== 'admin') return;
    const input = prompt(`把工作單 ${from} 改成什麼名稱？\n（品項、留言、客訂 Final 和處理中紀錄都會一起搬過去）`, from);
    if (input === null) return;
    const to = String(input).trim().toUpperCase();
    const fail = msg => { view.status = '未改名：' + msg; view.statusKind = 'bad'; context.renderPurchaseOverview(); };
    if (!to || to.startsWith('__') || to.length > 80 || /[.\/\[\]*`~]/.test(to)) return fail('名稱不能空白、不能以 __ 開頭，也不能含 . / [ ] * ` ~');
    if (to === from) return;
    if (context.state.drafts[to] || context.deferredDrafts[to] || context.purchasePool?.requests?.[to]) return fail(`${to} 已經有工作單，請換一個名稱`);
    const shared = !!context.deferredDrafts[from];
    if (!shared) { moveLocal(from, to); view.status = `已把本機草稿 ${from} 改名為 ${to}。`; view.statusKind = 'ok'; context.renderPurchaseOverview(); return; }
    if (!live()) return fail('已提交的工作單只能在 LIVE 模式改名');
    if (context.dirtyDrafts.has(from)) return fail(`${from} 有本機還沒提交的修改，請先開啟並提交，再改名`);
    view.rename = {from, to};
    send('rename', {from, to});
  };
  const send = (action, payload) => {
    const requestId = crypto.randomUUID();
    view.pendingRequest = requestId;
    view.status = '處理中，請稍候…'; view.statusKind = 'pending';
    context.renderPurchaseOverview();
    window.parent.postMessage({type: 'KAISI_POOL_ACTION', action, requestId, ...payload}, '*');
  };
  context.$('containerCards').addEventListener('toggle', e => { if (e.target.classList?.contains('pool-summary')) view.summaryOpen = e.target.open; }, true);
  context.$('containerCards').addEventListener('change', e => {
    const choice = e.target.closest('[data-close-choice]'), pick = e.target.closest('[data-pool-pick]');
    if (choice) view.closeChoices[choice.dataset.closeChoice] = choice.value;
    if (pick) { if (pick.checked) view.unpicked.delete(pick.dataset.poolPick); else view.unpicked.add(pick.dataset.poolPick); }
  });
  context.$('viewSubmitted')?.addEventListener('click', () => { view.tab = 'drafts'; view.closing = ''; context.renderPurchaseOverview(); });
  context.$('containerCards').addEventListener('click', e => {
    const t = e.target.closest('[data-ov-tab],[data-ov-all],[data-pool-close],[data-pool-close-cancel],[data-pool-close-confirm],[data-pool-add],[data-rename],[data-export-excel],[data-summary-carried]');
    if (!t) return;
    if (t.dataset.summaryCarried) { view.summaryCarried = t.dataset.summaryCarried === '1'; view.summaryOpen = true; return context.renderPurchaseOverview(); }
    if (t.dataset.exportExcel) return window.parent.postMessage({type: 'KAISI_PROPOSAL_EXPORT', code: t.dataset.exportExcel}, '*');
    if (t.dataset.rename) return rename(t.dataset.rename);
    if (t.dataset.ovTab) { view.tab = t.dataset.ovTab; view.closing = ''; view.status = ''; }
    else if (t.hasAttribute('data-ov-all')) view.allArrived = true;
    else if (t.dataset.poolClose) { view.closing = t.dataset.poolClose; view.closeChoices = {}; }
    else if (t.hasAttribute('data-pool-close-cancel')) { view.closing = ''; view.closeChoices = {}; }
    else if (t.dataset.poolCloseConfirm) {
      const card = t.closest('[data-pool-request]'), decisions = {};
      card.querySelectorAll('[data-close-choice]').forEach(s => { decisions[s.dataset.closeChoice] = s.value; });
      const cancels = Object.values(decisions).filter(v => v !== 'carry').length;
      if (!confirm(`結案 ${t.dataset.poolCloseConfirm}：${cancels} 項取消、${Object.keys(decisions).length - cancels} 項延到下次。確定？`)) return;
      return send('close', {name: t.dataset.poolCloseConfirm, decisions});
    } else if (t.hasAttribute('data-pool-add')) {
      const names = [...context.$('containerCards').querySelectorAll('[data-pool-pick]:checked')].map(i => i.dataset.poolPick);
      if (!names.length) { view.status = '請先勾選工作單'; view.statusKind = 'bad'; context.renderPurchaseOverview(); return; }
      return send('add', {names});
    }
    context.renderPurchaseOverview();
  });
  context.events.onMessage(e => {
    if (e.source !== window.parent || e.data?.type !== 'KAISI_POOL_RESULT' || e.data.requestId !== view.pendingRequest) return;
    view.pendingRequest = '';
    if (e.data.ok && e.data.action === 'rename' && view.rename) {
      const {from, to} = view.rename;
      view.rename = null;
      if (context.deferredDrafts[from]) { context.deferredDrafts[to] = context.deferredDrafts[from]; delete context.deferredDrafts[from]; }
      moveLocal(from, to);
      view.status = `已把 ${from} 改名為 ${to}。客訂表上寫 ${from} 的單，記得一起改成 ${to}。`; view.statusKind = 'ok';
    } else if (e.data.ok) { view.status = e.data.action === 'close' ? '已結案。' : '已加入處理中。'; view.statusKind = 'ok'; view.closing = ''; view.closeChoices = {}; }
    else { view.status = '未完成：' + (e.data.error || '請稍後再試'); view.statusKind = 'bad'; }
    if (!context.$('containers').classList.contains('hidden')) context.renderPurchaseOverview();
  });
}
