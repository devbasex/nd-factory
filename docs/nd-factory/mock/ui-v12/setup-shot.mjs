// 使い方: node setup-shot.mjs http://localhost:8017/ 。shots/s-*.png を作り、2 つの道順を最後まで押す
/* global URL, console, document, innerWidth, process */
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const { chromium } = createRequire(new URL('../../../../apps/web/package.json',import.meta.url))('@playwright/test');
const SHOTS=fileURLToPath(new URL('shots/',import.meta.url));
process.on('uncaughtException',x=>{console.log(x.message.slice(0,300),e);process.exit(1)});
const b=await chromium.launch(),U=process.argv[2],e=[];
const go=async(q,w=1360,h=860)=>{const p=await b.newPage({viewport:{width:w,height:h}});p.setDefaultTimeout(3000);p.on('pageerror',x=>e.push(q+' '+x.message));await p.goto(U+q);await p.waitForTimeout(150);return p};
let n=0;const shot=(p,k)=>p.screenshot({path:SHOTS+`s-${String(++n).padStart(2,'0')}-${k}.png`});
let p=await go('?s=first');await shot(p,'first');
await p.click('#ac');await p.click('.mn a >> nth=0');await p.waitForTimeout(80);
await shot(p,'prefs-empty');await p.click('.sc2');
await p.click('[data-k=team]');await shot(p,'gh');await p.click('[data-k=ghwait]');await shot(p,'gh-wait');await p.click('[data-step=mc]');await p.click('.bd [data-k=inst]');await p.waitForTimeout(80);await shot(p,'install');
await p.click('[data-k=late]');await shot(p,'late');await p.click('[data-k=code] >> nth=0');await p.click('[data-k=conn]');await shot(p,'confirm');await p.click('[data-k=yes]');await shot(p,'tools');
await p.click('#ac');await p.click('.mn [data-go="動作環境"]');await p.waitForTimeout(80);await shot(p,'prefs-machine');await p.click('.op [data-k=ins2]');await p.waitForTimeout(80);
await p.click('[data-k=fix]');await shot(p,'done');await p.click('.su [data-k=auth]');await p.waitForTimeout(80);await shot(p,'auth-gh');await p.click('[data-k=aok]');await shot(p,'auth-claude');await p.click('[data-k=aok]');await shot(p,'auth-done');await p.click('.su .act .pri');await p.waitForTimeout(80);await p.click('[data-step=gh]');await p.click('[data-k=ghok]');await p.waitForTimeout(80);await shot(p,'ready');
await p.click('.bd [data-new]');await shot(p,'dialog');await p.click('#nw .pri');await p.waitForTimeout(300);await shot(p,'prep');await p.waitForTimeout(3600);await shot(p,'session');console.log('最初の 1 人:',await p.textContent('.wl h1'));
p=await go('?s=invited');await shot(p,'invited');await p.click('.bd [data-k=inst]');await p.waitForTimeout(80);for(const k of ['conn','yes','fix'])await p.click(`[data-k=${k}]`);await p.click('.su [data-k=auth]');await p.waitForTimeout(80);await p.click('[data-k=aok]');await p.click('[data-k=aok]');await p.click('.su [data-new]');await shot(p,'invited-dialog');await p.click('#nw .pri');await p.waitForTimeout(3900);console.log('招待された人:',await p.textContent('.wl h1'));
p=await go('#prefs');await p.waitForTimeout(80);await shot(p,'prefs-use');
for(const c of ['アカウント','自分のマシン','チーム']){await p.click(`[data-ct="${c}"]`);for(const m of await p.locator('[data-s]').evaluateAll(a=>a.map(x=>x.dataset.s))){await p.click(`[data-s="${m}"]`);if(!await p.locator('.op .bd').count())console.log('開かない',m)}await p.click('.op > .sh');await shot(p,'prefs-'+c)}
await p.click('[data-fx]');await shot(p,'prefs-fix');await p.click('[data-sv=re]');await shot(p,'prefs-fixed');console.log('対応の後の帯:',await p.locator('.nx').count());
for(const [w,h] of [[390,800],[834,1000]])for(const q of ['?s=first','?s=first#install','?s=first#prefs','?s=invited','']){p=await go(q,w,h);const o=await p.evaluate(()=>document.documentElement.scrollWidth-innerWidth);if(o>0)console.log('はみ出し',w,q,o);if(w==390&&q)await shot(p,'m'+q.replace(/\W/g,'-'))}
console.log('errors',e);await b.close();
