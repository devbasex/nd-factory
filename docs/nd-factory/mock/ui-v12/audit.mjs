// モックの辻褄を確かめる。使い方: node audit.mjs http://localhost:8017/
/* global URL, console, process */
import { createRequire } from 'node:module';
const { chromium } = createRequire(new URL('../../../../apps/web/package.json',import.meta.url))('@playwright/test');
const b=await chromium.launch(),U=process.argv[2];const p=await b.newPage({viewport:{width:1500,height:950}});p.setDefaultTimeout(3000);const e=[];p.on('pageerror',x=>e.push(x.message));
const t=async s=>(await p.locator(s).allInnerTexts()).map(x=>x.replace(/\s+/g,' ').trim());
await p.goto(U);await p.waitForTimeout(150);
console.log('== 一覧',await t('#cls .ci'));console.log('== 下端',await t('footer'));
for(let i=0;i<await p.locator('#cls .ci').count();i++){await p.locator('#cls .ci').nth(i).click();await p.waitForTimeout(60);console.log('\n== 会話',i,await t('.ch'),await t('.strip'),'\n',(await t('#ms2')).join().slice(0,420));
 const q=p.locator('.ch [data-p=queue]');if(await q.count())await q.click();console.log(' キュー:',(await t('.side')).join().slice(0,700))}
await p.click('#tb');console.log('\n== チームのメニュー',await t('#tm'));await p.click('#tb');
await p.click('#cls [data-new]');console.log('\n== ダイアログ',await t('#nw'));
for(const v of await p.locator('#np option').evaluateAll(a=>a.map(x=>x.value))){if(v=='new')continue;if(!await p.locator('#nw[open]').count())await p.click('#cls [data-new]');await p.selectOption('#np',v);const m=await p.locator('#nm2').evaluate(x=>x.selectedOptions[0].text);await p.click('#nw .pri');await p.waitForTimeout(3700);console.log(v,'/',m,'→',(await t('.ch')).join(),'|',(await t('.wl')).join().slice(0,160))}
for(const h of ['home','runs','setup','auth','install']){await p.goto(U+'#'+h);await p.reload();await p.waitForTimeout(100);console.log('\n== #'+h,(await t('#main')).join().slice(0,200))}
console.log('errors',e);await b.close();
