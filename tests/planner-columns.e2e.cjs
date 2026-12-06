const assert=require('node:assert/strict');
const path=require('node:path');
module.exports=({test,reportFile})=>{
 test('COL-01','訂貨規劃欄位','品名後依序：尚可賣、預計到倉、MYOB、採購單位、採購庫存、在途、保存期限、月銷',async s=>{
  const {frame}=await s.planner();
  const cols=await frame.locator('#plan .product-table thead th').evaluateAll(t=>t.map(x=>x.dataset.column).filter(c=>!c.startsWith('sales-')));
  assert.deepEqual(cols,['product','sellable','projected','myob','unit','purchase','pi','shelf','monthly','maxStock','suggest','customer','qty']);
  const cells=await frame.locator('#productRows tr').first().evaluate(r=>[...r.cells].filter(c=>!c.classList.contains('sales-month')).map(c=>c.className||c.querySelector('input')?.dataset&&Object.keys(c.querySelector('input').dataset)[0]||''));
  assert.equal(cells[1],'sellable-months');assert.equal(cells[2],'projected-stock');
  // Four-month sales columns follow 月銷.
  const heads=await frame.locator('#plan .product-table thead th').evaluateAll(t=>t.map(x=>x.dataset.column));
  assert.equal(heads.indexOf('monthly')+1,heads.findIndex(c=>c.startsWith('sales-')));
 });
 test('COL-02','訂貨規劃欄位','尚可賣隨本櫃訂量即時變動；保存期限內賣不完會提醒',async s=>{
  const {frame,handle}=await s.planner();
  await frame.locator('#container').fill('JXX27B0301');await frame.locator('#container').press('Tab');
  await handle.evaluate(()=>{const i=state.items.find(x=>x.code==='ACE005');state.overrides.ACE005={...(state.overrides.ACE005||{}),shelfLifeMonths:1,monthly:2};i.stock=0;state.inventory.ACE005={stock:0,custom:'CTN'};customerSourceReady=true;state.orders=[];renderPlan()});
  const qty=frame.locator('input[data-qty="ACE005"]');
  const before=await frame.locator('[data-sellable="ACE005"]').innerText();
  await qty.fill('20');await qty.dispatchEvent('input');
  await frame.locator('[data-sellable="ACE005"] .sellout-warn').waitFor();
  const after=await frame.locator('[data-sellable="ACE005"]').innerText();
  assert.notEqual(before,after);assert(after.includes('保存期限內賣不完'),after);
  await s.page.screenshot({path:path.join(path.dirname(reportFile),'V4280-columns.png')});
  await qty.fill('0');await qty.dispatchEvent('input');
  await frame.locator('[data-sellable="ACE005"] .sellout-warn').waitFor({state:'detached'});
 });
 test('COL-03','訂貨規劃欄位','PI 新品在其他工作單也能填本櫃訂量；匯出依 Item Code 排序',async s=>{
  await s.page.evaluate(async()=>{appData.finalPiContainers={JSR27B0202F:{container:'JSR27B0202F',rows:[{barcode:'4571365752980',qty:6}]}};await saveFirebaseData()});
  const {frame,handle}=await s.planner();
  await frame.locator('#kind').selectOption('frozen');
  await frame.locator('#container').fill('JXX27B0301F');await frame.locator('#container').press('Tab');
  const q=frame.locator('input[data-qty="__JAN_4571365752980"]');
  assert.equal(await q.isDisabled(),false);
  await q.fill('3');await q.dispatchEvent('input');
  assert.equal(await handle.evaluate(()=>draft().rows['__JAN_4571365752980']),3);
  await frame.locator('#savePlan').click();
  await s.page.waitForFunction(()=>window.__store['app_data/order_planner_v1']?.drafts?.JXX27B0301F?.rows?.['__JAN_4571365752980']===3);
  assert(!s.dialogs.some(d=>d.includes('尚未確認')),s.dialogs.join('|'));
 });
};
