import test from 'node:test';import assert from 'node:assert/strict';import {register} from '../src/planner/modules/purchase-calculation.js';
function calculate({stock=0,factor=12,monthly=0,maxStock,available=0,qty=0,unknown=false,safety=999,shelf=null,months=0}={}){const item={code:'A',stock,monthly,maxStock,safety};const fields={arrival:'2026-10-21',coverage:'1',container:'WORK'};const context={$:id=>({value:fields[id]}),factor:()=>factor,val:(i,k)=>i[k],today:()=>fields.arrival,dayDiff:()=>months*30.44,shelfLife:()=>shelf,orderNeed:()=>({total:0,count:0,unknown}),incoming:()=>({sum:available}),trackerFeed:{mode:'live'},customerSourceReady:true,round:n=>Math.round(n*100)/100,draft:()=>({rows:{A:qty}}),norm:x=>x,state:{items:[item],drafts:{WORK:{rows:{A:qty}}}}};register(context);return context.calc(item)}
test('projection uses sales units and net transit, with no demand deduction',()=>{const c=calculate({stock:100,available:10,qty:5,monthly:100,maxStock:240});assert.equal(c.projected,280);assert.equal(c.excess,40);assert.equal(c.suggest,1)});
test('nearest whole boxes; maximum stock remains an upper bound',()=>{assert.equal(calculate({monthly:1.4}).suggest,1);assert.equal(calculate({monthly:1.5}).suggest,2);assert.equal(calculate({monthly:1.6,maxStock:20}).suggest,1);assert.equal(calculate({monthly:5,maxStock:0}).suggest,0)});
test('legacy safety stock is ignored, not reinterpreted as maximum',()=>{assert.equal(calculate({monthly:1.4,safety:999}).suggest,1);assert.equal(calculate({monthly:1.6}).maxStock,null)});
test('missing stock, units or unknown order conversion does not produce a guessed projection',()=>{for(const options of [{factor:null},{stock:null},{unknown:true}]){assert.equal(calculate(options).projected,null);assert.equal(calculate(options).suggest,null)}});


test('sellable months include this order; ordering past what sells before the batch expires warns', () => {
  // 120 units = 10 boxes; 10 boxes/month; arrives in 1 month; shelf life 2 months → at most 30 boxes sell in time.
  const ok = calculate({stock:120,factor:12,monthly:10,available:5,qty:15,shelf:2,months:1});
  assert.equal(ok.sellableMonths, 3);
  assert.equal(ok.sellOut, null);
  const over = calculate({stock:120,factor:12,monthly:10,available:5,qty:25,shelf:2,months:1});
  assert.equal(over.sellableMonths, 4);
  assert.deepEqual({extra: over.sellOut.extra, limit: over.sellOut.limit}, {extra: 10, limit: 3});
  assert.equal(calculate({stock:120,factor:12,monthly:0,qty:1,shelf:2}).sellOut.noSales, true);
  assert.equal(calculate({stock:120,factor:12,monthly:10,qty:0,shelf:1}).sellOut, null);
  assert.equal(calculate({stock:1200,factor:12,monthly:10,qty:5}).sellOut, null);
});
