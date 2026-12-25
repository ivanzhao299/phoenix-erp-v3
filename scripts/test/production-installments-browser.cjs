const {createRequire}=require('node:module');const {resolve}=require('node:path');const {mkdirSync,writeFileSync}=require('node:fs');const assert=require('node:assert/strict');
const {chromium,expect}=createRequire(resolve('apps/web/package.json'))('@playwright/test');
const base=process.env.INSTALLMENT_WEB_URL||'http://127.0.0.1:3088',api=process.env.INSTALLMENT_HTTP_URL||'http://127.0.0.1:3188';
if(![base,api].every(x=>new URL(x).hostname==='127.0.0.1'))throw Error('Owned loopback browser fixture required');
const pilot=process.env.INSTALLMENT_FIRST_SITE==='1';
const out=resolve(pilot?'artifacts/production-first-site/browser':'artifacts/production-inbound-installments-20261118/browser');mkdirSync(out,{recursive:true});
(async()=>{const dates=await require('./installment-fixture-days.cjs')(api);const day=pilot?dates.firstDay:dates.day;const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN});const checks=[],menus=[],errors=[];let active,complete=false;
try{
 function observe(page){
   active=page;page.setDefaultTimeout(60000);
   page.on('pageerror',e=>errors.push(e.message));
   page.on('response',r=>{
     if(r.status()>=400&&r.url().includes('/api/'))errors.push(r.status()+' '+new URL(r.url()).pathname);
   });
   return page;
 }
 async function actor(username,mobile=false,report=false){const r=await fetch(api+'/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username,password:'owned-fixture'})});
  const auth=await r.json();if(!auth.token)throw Error('Owned fixture login failed');const context=await browser.newContext({viewport:mobile?{width:390,height:844}:{width:1440,height:1000},isMobile:mobile,hasTouch:mobile});
  await context.addCookies([{name:'phoenix_access_token',value:auth.token,url:base}]);
  await context.addInitScript(({user,token})=>{sessionStorage.setItem('phoenix_session_version','v6');for(const storage of [sessionStorage,localStorage]){storage.setItem('phoenix_token',token);storage.setItem('phoenix_user',JSON.stringify(user));}localStorage.setItem('phoenix_lang','zh');}, {user:auth.user_info,token:auth.token});
  const page=observe(await context.newPage());await page.goto(base+(report?'/mobile/production-reports':mobile?'/mobile/production-inbound':'/breeding/production-inbound'),{waitUntil:'domcontentloaded',timeout:90000});
  if(report)return {context,page,auth};
  await page.getByRole('heading',{name:'正式分次生产入库',exact:true,level:1}).waitFor();return {context,page,auth};
 }
 async function choose(page){active=page;await page.getByLabel('鸡舍',{exact:true}).selectOption('HOUSE-A');await page.getByLabel('生产日期',{exact:true}).fill(day);
  await page.getByLabel('交库仓库',{exact:true}).selectOption('WH-A');await page.getByLabel('库位',{exact:true}).selectOption('LOC-A');}
 async function fill(page,ref,qty){await page.getByLabel('实物交接编号',{exact:true}).fill(ref);await page.getByRole('button',{name:'增加档位或规格',exact:true}).click();
  await page.getByLabel('档位',{exact:true}).selectOption('GRADE_1');await page.getByLabel('规格',{exact:true}).selectOption('LOOSE');await page.getByLabel('本次枚数',{exact:true}).fill(String(qty));await page.getByLabel('实际日报来源',{exact:true}).selectOption({index:1});
  await page.locator('input[type=file]').first().setInputFiles({name:'physical-evidence.pdf',mimeType:'application/pdf',buffer:Buffer.from('%PDF-1.4\nOwned browser handover evidence\n%%EOF')});
  await page.getByText(/FILE-LEGACY/).first().waitFor();}
 async function freeze(page) {
   await page.getByRole('button',{name:'核对并冻结本单',exact:true}).click();
   await page.getByRole('button',{name:'确认冻结',exact:true}).click();
 }
 const audit={day,checks,receipts:[],balances:[],closed:[]};
 async function balance(auth,posted){
   const response=await fetch(api+'/api/v2/inventory/production-inbound-documents/balance?'+new URLSearchParams({
     companyCode:'COMP-A',houseCode:'HOUSE-A',warehouseCode:'WH-A',eggDate:day
   }),{headers:{Authorization:'Bearer '+auth.token}});
   assert.equal(response.status,200);
   const data=await response.json();
   const grade=data.grades.GRADE_1;
   assert.deepEqual(grade,{reported:1000,posted,remaining:1000-posted});
   assert.equal(Number(data.stockByGrade.GRADE_1?.warehouseQty??0),posted);
   audit.balances.push({...grade,warehouse:Number(data.stockByGrade.GRADE_1?.warehouseQty??0)});
 }
 if(pilot){
   const reporter=await actor('farm_only',true,true),page=reporter.page;
   await page.getByLabel('鸡舍',{exact:true}).selectOption('HOUSE-A');
   await page.locator('input[type=date]').fill(day);
   await page.getByLabel('日报班次',{exact:true}).selectOption('DAILY');
   for(const grade of ['GRADE_0','GRADE_1','GRADE_2','GRADE_3','GRADE_4','GRADE_5','DIRTY','BROKEN']){
     await page.getByLabel(grade,{exact:true}).fill(grade==='GRADE_1'?'1000':'0');
   }
   await page.getByRole('button',{name:'确认本班次日报',exact:true}).click();
   await page.getByText(/该班次已有原日报/).waitFor();
   await page.screenshot({path:out+'/report.png',fullPage:true});
   await reporter.context.close();
   const pc=await actor('farm_only',false,true);active=pc.page;
   await pc.page.goto(base+'/breeding/daily',{waitUntil:'domcontentloaded'});
   await pc.page.getByLabel('鸡舍',{exact:true}).selectOption('HOUSE-A');
   await pc.page.locator('input[type=date]').fill(day);
   await pc.page.getByLabel('日报班次',{exact:true}).selectOption('DAILY');
   await pc.page.getByText(/该班次已有原日报/).waitFor();
   await pc.page.getByText(/1000/).first().waitFor();
   await pc.page.screenshot({path:out+'/daily-pc.png',fullPage:true});
   menus.push('009');checks.push('PC recovers the 1000-egg daily report recorded on mobile without resubmission');
   await pc.context.close();
 }
 const maker=await actor('maker');const receiver=await actor('receiver',true);const handover=`BROWSER-${Date.now()}`;
 if(pilot){
   audit.handovers=[handover,handover+"-NEXT"];
   await balance(maker.auth,0);
   for(const path of ['/warehouse/inbound','/warehouse/outbound','/warehouse/stocktake','/warehouse/transfer','/warehouse/issues','/quality','/sales2/inventory','/breeding/feed','/breeding/production-cutovers','/mobile/production-cutovers','/breeding/egg-source-history',
     '/mobile/egg-source-history','/breeding/daily-inbound','/mobile/egg','/mobile/egglog','/mobile/packaging','/packaging','/master-data/egg-sources/verification','/mvp/inventory','/terminal']){
     const r=await maker.context.request.get(base+path,{maxRedirects:0});
     assert.equal(r.status(),403,path);audit.closed.push(path);
   }
   assert.equal(await maker.page.locator('a[href*=production-cutovers]').count(),0);
   await maker.page.getByRole('link',{name:'交库开通与扩品目'}).first().waitFor({state:'attached'});
 }
 await choose(maker.page);await fill(maker.page,handover,100);
 await maker.page.reload({waitUntil:'domcontentloaded'});assert.equal(await maker.page.getByLabel('实物交接编号',{exact:true}).inputValue(),handover);assert.equal(await maker.page.getByLabel('本次枚数',{exact:true}).inputValue(),'100');
 checks.push('PC draft identity, source quantity and uploaded evidence survive refresh');
 let registrations=0;maker.page.on('request',r=>{if(r.method()==='POST'&&new URL(r.url()).pathname.endsWith('/production-inbound-documents/handovers'))registrations++;});
 await maker.page.getByRole('button',{name:'登记实物交接',exact:true}).click({trial:true});
 await maker.page.getByRole('button',{name:'登记实物交接',exact:true}).evaluate(button=>{button.click();button.click();});await maker.page.getByText('交接已登记，请由另一名实际接收人核对分段并签认。',{exact:true}).waitFor();
 assert.equal(registrations,1,'Double tap must register one physical handover');
 await choose(receiver.page);await receiver.page.getByRole('button',{name:'核对并实名签收',exact:true}).click();
 await receiver.page.getByText('已双方签认',{exact:false}).first().waitFor();
 assert.ok(await receiver.page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth+1&&document.querySelector('main').getBoundingClientRect().width>=window.innerWidth-32),'Mobile workbench is clipped or squeezed');
 await receiver.page.screenshot({path:out+'/mobile-received.png',fullPage:true});checks.push('Synthetic receiver V+E user signs physical source segments on 390px mobile');
 active=maker.page;await maker.page.getByRole('button',{name:'刷新',exact:true}).first().click();
 const quantity=maker.page.getByLabel('本次枚数',{exact:true});
 await quantity.fill('40');
 await maker.page.getByRole('button',{name:'保存或找回本意图草稿',exact:true}).click();
 const freezeButton=maker.page.getByRole('button',{name:'核对并冻结本单',exact:true});
 await freezeButton.waitFor();
 await quantity.fill('100');
 await maker.page.reload({waitUntil:'domcontentloaded'});
 await expect(quantity).toHaveValue('100');
 await expect(freezeButton).toBeDisabled();
 await maker.page.getByRole('button',{name:'保存草稿修改',exact:true}).click();
 await expect(freezeButton).toBeEnabled();
 let freezeResponseDropped=false;
 await maker.page.route('**/production-inbound-documents/*/ready',async route=>{
   if(freezeResponseDropped)return route.continue();
   const response=await route.fetch();
   assert.ok(response.ok());
   freezeResponseDropped=true;
   return route.abort('failed');
 });
 await freeze(maker.page);
 await maker.page.getByRole('button',{name:'过账本单',exact:true}).waitFor();
 assert.ok(freezeResponseDropped);
 if(pilot){
   await balance(maker.auth,0);
   const button=maker.page.getByRole('button',{name:'按原交接续制并重新核验',exact:true});
   await button.waitFor();
   await maker.page.screenshot({path:out+'/cross-day.png',fullPage:true});
   const reissued=maker.page.waitForResponse(r=>r.url().endsWith('/reissue'));
   await button.click();
   audit.continuation=(await (await reissued).json()).documentId;
   assert.ok(audit.continuation);
   await freeze(maker.page);
   await maker.page.getByRole('button',{name:'过账本单',exact:true}).waitFor();
   assert.equal(registrations,1);
   checks.push('Original signed handover reissued on the next Singapore booking day without registering again');
 }
 let dropped=false;await maker.page.route('**/production-inbound-documents/*/post',async route=>{if(!dropped){dropped=true;await route.fetch();await route.abort('failed');}else await route.continue();});
 const posted=maker.page.waitForResponse(r=>r.url().endsWith('/post')&&r.request().method()==='POST');await maker.page.getByRole('button',{name:'过账本单',exact:true}).click();const receipt=await (await posted).json();assert.equal(receipt.totalInbound,100);assert.ok(dropped);if(pilot){audit.receipts.push(receipt);await balance(maker.auth,100);}checks.push('Committed posting response lost once: original key retries to the same receipt');
 await maker.page.getByRole('button',{name:'找回原过账回执',exact:true}).waitFor();
 await maker.page.screenshot({path:out+'/pc-posted.png',fullPage:true});checks.push('C/V/E-only maker selects controlled locations, freezes and posts one actual signed delivery');
 const viewer=await actor('view_only',true);
 await viewer.page.getByRole('link',{name:'分次入库及冲销历史',exact:true}).click();
 await viewer.page.getByLabel('查询公司',{exact:true}).selectOption('COMP-A');
 await viewer.page.getByLabel('单据类型',{exact:true}).selectOption('handoverRef');
 await viewer.page.locator('#history').getByLabel('实物交接编号',{exact:true}).fill(handover);
 await viewer.page.locator('#history').getByRole('button',{name:'搜索',exact:true}).click();
 await viewer.page.getByRole('button',{name:'查看原单',exact:true}).first().click();await viewer.page.getByRole('button',{name:'找回原过账回执',exact:true}).waitFor();
 const retry=viewer.page.waitForResponse(r=>r.url().endsWith('/post')&&r.request().method()==='POST');await viewer.page.getByRole('button',{name:'找回原过账回执',exact:true}).click();assert.deepEqual(await (await retry).json(),receipt);
 await viewer.page.screenshot({path:out+'/mobile-recovered.png',fullPage:true});checks.push('Fresh device with V-only access recovers by physical handover reference and receives the immutable original receipt');
 await maker.page.getByRole('button',{name:'新交接意图',exact:true}).click();await fill(maker.page,`${handover}-NEXT`,900);
 await maker.page.getByRole('button',{name:'登记实物交接',exact:true}).click();await maker.page.getByText('交接已登记，请由另一名实际接收人核对分段并签认。',{exact:true}).waitFor();
 await receiver.page.getByRole('button',{name:'刷新',exact:true}).first().click();await receiver.page.getByRole('button',{name:'核对并实名签收',exact:true}).click();await receiver.page.getByText('已双方签认',{exact:false}).first().waitFor();
 await maker.page.getByRole('button',{name:'刷新',exact:true}).first().click();await maker.page.getByRole('button',{name:'保存或找回本意图草稿',exact:true}).click();await freeze(maker.page);
 await maker.page.getByRole('button',{name:'过账本单',exact:true}).waitFor();const second=maker.page.waitForResponse(r=>r.url().endsWith('/post'));await maker.page.getByRole('button',{name:'过账本单',exact:true}).click();const receipt2=await (await second).json();assert.equal(receipt2.totalInbound,900);
 if(pilot){
   audit.receipts.push(receipt2);
   const desktop=await actor('view_only');
   active=desktop.page;
   assert.equal(await desktop.page.locator('a[href="/breeding/production-admissions"]').count(),0);
   for(const [id,path,kind,expected] of [
     ['006','breeding/henhouse','houses','FARM-A'],['007','breeding/flock','flocks','FLOCK-A'],
     ['008','breeding/flock-lifecycle','lifecycle','HTTP-OCC'],['038','warehouse/source-mode','source','TEMP_PRODUCTION_INBOUND'],
     ['050','warehouse/warehouses','warehouses','WH-A'],['051','warehouse/zones','zones','ZONE-A'],
     ['052','warehouse/locations','locations','LOC-A'],
   ]){
     // Separate tabs prevent a pending refresh of the previous route from replacing this navigation.
     await desktop.page.close();
     desktop.page=observe(await desktop.context.newPage());
     const response=desktop.page.waitForResponse(r=>r.url().endsWith('/first-site-review/'+kind));
     await desktop.page.goto(base+'/'+path,{waitUntil:'domcontentloaded',timeout:90000});
     assert.equal((await response).status(),200);
     const view=desktop.page.locator('[data-register="'+kind+'"]');
     await view.getByRole('cell',{name:expected,exact:true}).first().waitFor();
     if(['050','051','052'].includes(id))await view.getByRole('cell',{name:'已准入',exact:true}).first().waitFor();
     assert.equal(await view.locator('button').count(),1);
     assert.equal(await view.locator('input,select,textarea').count(),0);
     assert.doesNotMatch(await view.innerText(),/HOUSE-A2|WH-A2|HOUSE-B|WH-B/);
     await desktop.page.screenshot({path:out+'/'+kind+'.png',fullPage:true});
     menus.push(id);checks.push(path+' shows authorized facts with refresh only');
   }
   await balance(desktop.auth,1000);
   active=desktop.page;
   const report=desktop.page.waitForResponse(r=>r.url().includes('/inventory/egg-daily?'));
   await desktop.page.goto(base+'/warehouse/egg-daily',{waitUntil:'domcontentloaded',timeout:90000});
   const r=await report;assert.equal(r.status(),200);
   const {data}=await r.json();audit.daily=data.total;
   assert.equal(data.total.production,1000);assert.equal(data.total.closing,1000);
   await desktop.page.getByText(/1,?000/).first().waitFor();
   await desktop.page.screenshot({path:out+'/egg-daily.png',fullPage:true});
   assert.equal(receipt.documentId,audit.continuation);
   assert.equal(receipt.eggDate,day);
   assert.ok(receipt.postingDate>day);
   menus.push('046');checks.push('Egg daily closing equals the two receipts with zero unposted eggs');
   for(const path of ['warehouse/query','warehouse/ledger','breeding/daily-inbound-ledger']){
     await desktop.page.goto(base+'/'+path,{waitUntil:'domcontentloaded',timeout:90000});
     for(const item of audit.receipts)await desktop.page.getByText(item.batches[0].batchNo,{exact:false}).first().waitFor();
     await desktop.page.screenshot({path:out+'/'+path.split('/')[1]+'.png',fullPage:true});
     menus.push({'warehouse/query':'045','warehouse/ledger':'044','breeding/daily-inbound-ledger':'022'}[path]);checks.push(path+' shows both posted batches');
   }
   await desktop.page.getByRole('link',{name:receipt.documentNo,exact:true}).click();
   await desktop.page.getByRole('button',{name:'找回原过账回执',exact:true}).waitFor();
   checks.push('Production ledger link opens the original posted receipt');
   await desktop.context.close();
   active=maker.page;
 }
 await maker.page.getByRole('button',{name:'找回原过账回执',exact:true}).waitFor();checks.push('Same-day same-grade second installment of 900 posts independently after the first 100');
 await maker.page.screenshot({path:out+'/pc-two-installments.png',fullPage:true});
 if(pilot){
   await maker.page.getByRole('link',{name:'交库开通与扩品目',exact:true}).first().click();
   await maker.page.getByRole('heading',{name:'实盘产品总数（枚）',exact:true}).waitFor();
   await maker.page.getByLabel('查询公司',{exact:true}).selectOption('COMP-A');
   await maker.page.getByLabel('查询仓库',{exact:true}).selectOption('WH-A');
   const pageResult=maker.page.waitForResponse(r=>r.url().includes('/production-admissions/page?'));
   await maker.page.getByRole('button',{name:'查找已有盘点',exact:true}).click();
   assert.equal((await pageResult).status(),200);
   assert.equal(await maker.page.getByText('独立实物期初明细',{exact:true}).count(),0);
   await maker.page.screenshot({path:out+'/admission.png',fullPage:true});
   checks.push('Maker opens the first-site admission workbench');
   menus.push('020');
   assert.deepEqual(menus.sort(),['006','007','008','009','020','022','038','044','045','046','050','051','052']);
   writeFileSync(out+'/audit.json',JSON.stringify(audit,(k,v)=>k==='submitKey'?undefined:v,2));
 }
 await Promise.all([maker.context.close(),receiver.context.close(),viewer.context.close()]);
 if(pilot)assert.deepEqual(errors,[]);
 complete=true;
}catch(e){if(active&&!active.isClosed()){await active.screenshot({path:out+'/failure.png',fullPage:true});console.error('Browser failure:',active.url(),(await active.locator('body').innerText()).slice(-5000));}throw e;
}finally{writeFileSync(out+'/receipt.json',JSON.stringify({complete,menus,cases:checks,errors},null,2));await browser.close();}
console.log('Owned browser scenarios passed:',checks.length);
})().catch(e=>{console.error(e.stack);process.exitCode=1;});
