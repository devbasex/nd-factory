// 操作の結果が、ほかの画面へ反映されるかを確かめる。使い方: node flow.mjs http://localhost:8017/
/* global URL, console, process */
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const { chromium } = createRequire(new URL('../../../../apps/web/package.json',import.meta.url))('@playwright/test');
const SHOTS=fileURLToPath(new URL('shots/',import.meta.url));
const b=await chromium.launch(),U=process.argv[2];const p=await b.newPage({viewport:{width:1360,height:860}});p.setDefaultTimeout(3000);const e=[];p.on('pageerror',x=>e.push(x.message));let ng=0,n=0;
process.on('uncaughtException',x=>{console.log(x.message.slice(0,400),e);process.exit(1)});
const tx=async s=>(await p.locator(s).allInnerTexts()).join(' ').replace(/\s+/g,' ');
const ok=async(l,s,w,not)=>{const t=await tx(s),r=t.includes(w)!==!!not;if(!r)ng++;console.log(r?'OK':'NG',l,r?'':`| ${w} | ${t.slice(0,300)}`)};
const shot=k=>p.screenshot({path:SHOTS+`f-${String(++n).padStart(2,'0')}-${k}.png`});
const prefs=async(c,m)=>{await p.click('#ac');await p.click('.mn a >> nth=0');await p.waitForTimeout(60);await p.click(`[data-ct="${c}"]`);if(m)await p.click(`[data-s="${m}"]`)};
await p.goto(U);await p.waitForTimeout(150);await shot('home');
await p.click('#nb');await ok('通知に要対応 2 件','#nl','shop-dev');await shot('notice');await p.click('#nb');
await ok('同時実行は実行中だけを数える','.side','同時実行 5 / 5');await p.click('.ap .rd');await ok('カード → 承認資料','.side','未確認のこと');await shot('material');for(const k of ['差分 4','確認結果']){await p.click(`[data-apt="${k}"]`);await shot('material-'+k[0])}
await p.click('.apf [data-say*=却下]');await ok('資料から却下 → 理由を書く入力欄','.side','却下');console.log('  入力欄:',await p.inputValue('#say'));await p.fill('#say','');await p.click('.apf [data-p="101"]');await ok('実行ログから資料へ戻れる','.side','承認資料を読む');await p.click('.side .det [data-p=ap101]');await p.click('[data-p=""]');await p.click('.ch [data-p=queue]');await p.click('.side [data-p=ap101]');await ok('キュー → 承認資料','.side','承認資料');
await p.click('#nb');await p.click('#nl [data-sx=shop-dev]');await p.waitForTimeout(60);await ok('通知 → リリースの資料','.side','含まれる PR 6');await shot('release');await p.click('.ci >> nth=0');await p.waitForTimeout(60);
await p.click('.ap .rd');await p.click('.apf [data-ok]');await ok('資料から承認 → 結果','.apf','承認しました');await p.click('.ci >> nth=0');await p.waitForTimeout(60);await ok('承認 → 一覧','#cls .ci >> nth=0','確認 1 件をお願いします');await ok('承認 → キュー','.strip','実行中 6');await ok('承認 → 承認待ちが消える','.strip','承認待ち',1);
await ok('質問: 経緯・推奨の理由がカードにある','.ask','Issue には最初の並び順の指定がありません');await ok('質問: 推奨の理由','.ask','推奨の理由');await shot('question');await p.click('.ask a >> nth=1');await ok('文中のリンク → 根拠の該当箇所','#e2[open]','2026-12-01');await shot('evidence');await p.click('.tabs [data-apt="選択肢の比較"]');await ok('選択肢の比較','.cps','ほかの一覧と同じ');await shot('compare');await p.click('[data-apt="概要"]');await ok('推奨が変わる場合','.apd','推奨が変わる場合');await shot('question-doc');await p.click('[data-p=""]');await p.click('.ch [data-p=queue]');await p.click('[data-o="1"]');await p.keyboard.press('Enter');await ok('回答 → 会話','.ask','回答: 古い順');await ok('回答 → 実行中へ移る','#cls','要対応 1');await ok('回答 → 失敗が消える','.strip','失敗',1);await ok('復活で上限を超えるのは許す','.side','同時実行 7 / 5');await shot('answered');
await prefs('チーム','監査ログ');await ok('承認 → 監査ログ','.op','#101 のマージを承認');
await p.click('[data-s="プロジェクト"]');await p.click('.op [data-np]');await ok('作成の題','#nw h2','プロジェクトを作成');await ok('登録済みは候補に出ない','#nr','web-app',1);await shot('project');await p.click('#nw .pri');await p.waitForTimeout(80);await ok('作成 → 一覧','.sl','billing');await ok('作成 → セッションは増えない','#cls','billing',1);await shot('project-done');
await p.click('#cls [data-new]');await p.selectOption('#np','shop');await ok('許可の無いマシンは選べない','#nm2','globex での使用がオフ');await shot('dialog');await p.selectOption('#np','billing');await p.click('#nw .pri');await p.waitForTimeout(300);await ok('準備中は実行中','#cls','準備しています');await p.waitForTimeout(3600);await ok('新規は NDF 未設定','.wl','NDF の設定がまだありません');
await p.click('#cls [data-new]');await p.selectOption('#np','docs');await p.click('#nw .pri');await p.waitForTimeout(3700);await p.click('.rc');await ok('中断 → 再開','.ch','docs-dev');await ok('再開 → キュー','.strip','実行中 1');await shot('resumed');
await prefs('自分のマシン','使用するチーム');await p.check('[data-al=globex]');await ok('画面でチームをオンにする','.op .sh','globex');await shot('teams');await p.click('#cls [data-new]');await p.selectOption('#np','shop');await ok('オンにしたマシンを選べる','#nm2','dev-server-1 ・ メモリ空き');await p.selectOption('#np','new');await p.selectOption('#nr','lp');await ok('公開リポジトリの注意','#pubn','公開リポジトリです');await p.click('#nw button >> nth=0');await prefs('自分のマシン');await p.click('.sc3 [data-k=inst]');await p.waitForTimeout(60);await p.click('[data-k=conn]');await p.click('[data-k=yes]');await p.click('.bk');await p.waitForTimeout(60);await ok('追加したマシンは要対応','.sl','Docker が起動していません');await p.click('[data-s="動作環境"]').catch(()=>{});if(!await p.locator('[data-k=ins2]').count())await p.click('[data-s="動作環境"]');await p.click('[data-k=ins2]');await p.waitForTimeout(60);await p.click('[data-k=fix]');await p.click('.su [data-k=auth]');await p.waitForTimeout(60);await ok('新しいマシンの認証は未設定','.su','必須の認証を設定してください');await shot('new-machine-auth');await p.click('.bk');await p.waitForTimeout(60);
await p.click('#cls [data-new]');await ok('認証の無いマシンは選べない','#nm2','NDF の認証が未設定');await p.click('#nw button >> nth=0');
await prefs('チーム','利用量と上限');await p.selectOption('#ts','ops-lab');await p.fill('#cap','50');await p.click('[data-sv=cap]');await ok('上限は選んだチームだけ','.sl','上限 $50');await p.selectOption('#ts','acme');await ok('ほかのチームは変わらない','.sl','上限 $300');
await p.selectOption('#ts','globex');await ok('メンバーには作成を出さない','.sl','GitHub で接続',1);
await p.click('#tb');await p.click('[data-t=globex]');await ok('チームで絞る','#cls','web-app-dev',1);await p.click('#cls [data-new]');await ok('絞ったチームだけ','#np','shop');await p.click('#nw button >> nth=0');
await p.keyboard.press('Control+k');await p.keyboard.type('監査');await p.keyboard.press('Enter');await p.waitForTimeout(80);await ok('検索 → 設定','.op','監査ログ');
await p.click('#ac');await p.click('.mn button');await ok('動かないボタンの知らせ','.toast','モックでは動きません');
for(const s of ['?s=first','?s=invited']){await p.goto(U+s);await p.waitForTimeout(100);await ok(s+' 下端に見本の値を出さない','footer','$9.80',1)}
console.log('NG',ng,'errors',e);await b.close();
