const assert=require('node:assert/strict');
module.exports=({test})=>{
 // ASA270 / ASA271 are real hits for "ASA27"; the others only contain A, S, A, 2, 7 scattered.
 const products={
  '4901000000011':{itemCode:'ASA270',name:'Asahi 270',imgUrl:''},
  '4901000000028':{itemCode:'ASA271',name:'Asahi 271',imgUrl:''},
  '4901000000035':{itemCode:'AKS012',name:'Asahi Super Dry 27 cans',imgUrl:''},
  '4901000000042':{itemCode:'SAP207',name:'Sapporo A 7',imgUrl:''},
  '4901000000059':{itemCode:'KIR001',name:'UL 爽健美茶',imgUrl:''}
 };
 const base={suppliers:['SilkRoad'],products,itemToBarcode:Object.fromEntries(Object.entries(products).map(([b,p])=>[p.itemCode,b])),quotes:Object.keys(products).map((b,i)=>({id:'q'+i,barcode:b,supplier:'SilkRoad',price:100+i,container:'JSR27B0101',date:'2026-12-01'})),finalPiContainers:{}};
 const options={store:{'app_data/main_config':base}};
 async function search(s,q){await s.page.locator('#compare-tab').click();await s.page.locator('#searchInput').fill(q);await s.page.locator('#searchInput').press('Enter');await s.page.locator('#compareResultsContainer > .card, #compareResultsContainer > .alert').first().waitFor();await s.page.waitForTimeout(400);return s.page.locator('#compareResultsContainer').innerText()}
 test('SEARCH-01','商品價格比對','輸入品號片段（ASA27）只列出品號真的含 ASA27 的商品',async s=>{const t=await search(s,'ASA27');assert(t.includes('ASA270'));assert(t.includes('ASA271'));for(const c of ['AKS012','SAP207','KIR001'])assert(!t.includes(c),c+' 不應出現');assert.equal(await s.page.locator('#compareResultsContainer > .card').count(),2)},options);
 test('SEARCH-02','商品價格比對','中文名稱的跳字搜尋仍可用（UL爽）',async s=>{const t=await search(s,'UL爽');assert(t.includes('KIR001'))},options);
 test('SEARCH-03','商品價格比對','商品縮圖完整顯示，不裁切',async s=>{const fit=await s.page.evaluate(()=>{const i=document.createElement('img');i.className='product-img-thumb';document.body.appendChild(i);const v=getComputedStyle(i).objectFit;i.remove();return v});assert.equal(fit,'contain')},options);
};
