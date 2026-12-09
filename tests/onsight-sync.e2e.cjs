const assert=require('node:assert/strict');
module.exports=({test})=>{
 const base={suppliers:['SilkRoad','Tencho'],products:{'4901071404000':{itemCode:'ACE005',sourceBarcode:'4901071404000',name:'Acecook',kind:'dry',manualFields:{name:true}}},itemToBarcode:{ACE005:'4901071404000'},quotes:[],finalPiContainers:{}};
 const snapshot={version:1,complete:true,revision:'rev00000000000a1',syncedAt:'2026-12-09T19:41:00.000Z',rowsJson:JSON.stringify([['ACE005','4901071404000','Acecook 正式名','https://img/1.jpg','JAPAN','Dry',1],['ZZZ001','4901234567894','新凍品','', 'JAPAN','Frozen',1]]),stats:{total:5,japan:2},warnings:[]};
 const store=snap=>({store:{'app_data/main_config':structuredClone(base),'app_data/onsight_sync_v1':snap}});
 const main=s=>s.page.evaluate(()=>window.__store['app_data/main_config']);
 test('ONSIGHT-01','Onsight 同步','Admin 開 LIVE 時自動套用新清單：覆蓋暫時補的名稱、新增品項、留下可復原紀錄',async s=>{
  await s.page.waitForFunction(()=>window.__store['app_data/main_config'].onsightSync?.revision==='rev00000000000a1');
  const m=await main(s);
  assert.equal(m.products['4901071404000'].name,'Acecook 正式名');
  assert(!m.products['4901071404000'].manualFields,'暫時補的名稱被 Onsight 資料取代');
  assert.equal(m.products['4901234567894'].itemCode,'ZZZ001');
  assert.equal(m.products['4901234567894'].kind,'frozen');
  assert.deepEqual(m.masterJapanCodes,['ACE005','ZZZ001']);
  assert.equal(m.masterImportBatches.length,1);
  assert(m.masterImportBatches[0].fileName.startsWith('Onsight 自動同步 10/12/2026 05:41'));
  await s.imports('master');
  await s.page.locator('#onsightSyncStatus').filter({hasText:'已套用'}).waitFor();
  const before=await s.page.evaluate(()=>window.__writes.length);
  await s.page.evaluate(()=>document.dispatchEvent(new CustomEvent('kaisi:storage-state')));
  await s.page.waitForTimeout(300);
  assert.equal(await s.page.evaluate(()=>window.__writes.length),before,'同一版不重複套用');
  assert.equal((await main(s)).masterImportBatches.length,1);
 },store(snapshot));
 test('ONSIGHT-02','Onsight 同步','清單沒讀完（complete=false）不套用',async s=>{
  await s.imports('master');
  await s.page.locator('#onsightSyncStatus').filter({hasText:'分批讀取'}).waitFor();
  await s.page.waitForTimeout(500);
  const m=await main(s);
  assert(!m.onsightSync);
  assert.equal(m.products['4901071404000'].name,'Acecook');
 },store({...snapshot,complete:false}));
 test('ONSIGHT-03','Onsight 同步','非 Admin 不會套用',async s=>{
  await s.page.waitForTimeout(800);
  const m=await main(s);
  assert(!m.onsightSync);
  assert.equal(await s.page.evaluate(()=>window.__writes.filter(w=>String(w.path||w).includes('main_config')).length),0);
 },{...store(snapshot),role:'editor'});
};
