// パネルの配置のモックを確かめる。使い方: node check.mjs http://127.0.0.1:8000/panels/index.html
// 写しは shots/ に書く（Git には入れない）。1 つでも外れれば終了コード 1 で終わる
/* global URL, console, document, localStorage, process */
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const { chromium } = createRequire(new URL("../../../../apps/web/package.json", import.meta.url))("@playwright/test");
const SHOTS = fileURLToPath(new URL("shots/", import.meta.url));
const base = process.argv[2];
const SCENES = ["initial", "panes", "request", "moved", "reset", "two", "inbox", "answered", "notice", "run", "settings", "docs", "doc", "doclink", "docsub", "terminal", "termwide", "termwide-nosub", "termwide-nomain", "workspace", "search", "folded"];

const browser = await chromium.launch();
const page = await browser.newPage();
page.setDefaultTimeout(5000);
const errors = [];
page.on("pageerror", (error) => errors.push(error.message));
let failed = 0;
const check = (label, passed, detail = "") => {
  if (!passed) failed += 1;
  console.log(passed ? "OK" : "NG", label, passed ? "" : detail);
};
const open = async (query) => {
  await page.goto("about:blank");
  await page.goto(`${base}?${query}`);
};
const groups = () => page.locator(".dock [data-group]").count();
const tabs = () => page.locator(".dock [role=tab]").allInnerTexts();
const url = () => page.locator("#url").textContent();
const visible = async (selector) => (await page.locator(selector).count()) > 0 && page.locator(selector).first().isVisible();
const tab = (name) => page.locator(".dock [role=tab]", { hasText: name === "進捗" ? /^進捗$/ : name });
const inner = (name) => page.locator("[role=tab]", { hasText: new RegExp(`^${name}$`) });
const groupWith = (name) => page.locator("[data-group]", { has: inner(name) });
const pane = (id) => page.locator(`[data-group=${id}]`);
const tabsIn = (id) => pane(id).locator("[role=tab]").allInnerTexts();
const paneMenu = async (id, op) => { await pane(id).locator("[data-menu]").click(); await page.click(`[data-op=${op}]`); };
const dragTo = async (from, id, x, y) => { const box = await pane(id).boundingBox(); await from.dragTo(pane(id), { targetPosition: { x: box.width * x, y: box.height * y } }); };

// 1. どの幅・配色・場面でも、横にはみ出さない
for (const [width, height] of [[390, 844], [800, 1000], [1280, 800]]) {
  await page.setViewportSize({ width, height });
  for (const color of ["light", "dark"]) {
    for (const scene of SCENES) {
      await open(`fresh&color=${color}&scene=${scene}`);
      const over = await page.evaluate(() => {
        const wide = document.documentElement.clientWidth;
        const out = document.documentElement.scrollWidth > wide ? ["ページ全体"] : [];
        return out.concat([...document.querySelectorAll("body *")]
          .filter((el) => el.checkVisibility() && !el.closest(".tablist") && !el.closest(".body"))
          .filter((el) => el.getBoundingClientRect().right > wide + 1)
          .map((el) => `${el.tagName}.${el.className}: ${el.textContent.slice(0, 30)}`));
      });
      check(`はみ出さない ${width} ${color} ${scene}`, over.length === 0, over.slice(0, 3).join(" / "));
      await page.screenshot({ path: `${SHOTS}${width}-${color}-${scene}.webp` });
    }
  }
}

// 2. PC の幅: 初めの配置は今の並び（一覧・会話・進捗）と同じ
await page.setViewportSize({ width: 1280, height: 800 });
await open("fresh");
check("初めの配置は、サイドバー・メインペイン・サブペインの 3 つ", (await groups()) === 3, String(await groups()));
check("初めの配置のタブ", JSON.stringify(await tabs()) === JSON.stringify(["nd-factory: パネルの設計", "進捗"]), JSON.stringify(await tabs()));
check("初めのサイドバーはセッション", (await pane("side").getAttribute("aria-label")) === "セッション");
check("URL は会話を指す", (await url()).startsWith("/m/my-pc/c/devc/sessions/s1"), await url());

// 3. セッションのタブ: 一覧で選ぶとプレビューのタブで開き、次に選ぶと入れ替わる。ダブルクリックで固定する
await page.click("[data-session=s2]");
check("選んだセッションがプレビューのタブで開く", await tab("ai-plugins").locator("xpath=..").evaluate((el) => el.classList.contains("preview")));
await page.click("[data-session=s3]");
check("次に選ぶとプレビューが入れ替わる", (await tab("ai-plugins").count()) === 0 && (await tab("carte").count()) === 1, JSON.stringify(await tabs()));
await tab("carte").dblclick();
await page.click("[data-session=s2]");
check("固定したタブは残り、新しいプレビューが足される", (await tab("carte").count()) === 1 && (await tab("ai-plugins").count()) === 1, JSON.stringify(await tabs()));
await page.click("[data-session=s1]");
check("開いているセッションを選ぶと、そのタブへ移る", (await tab("nd-factory: パネルの設計").getAttribute("aria-selected")) === "true" && (await tab("nd-factory: パネルの設計").count()) === 1);

// 4. ドラッグと「⋯」で別のペインへ動かす。ペインは 4 つから増えない
const dragged = (name) => tab(name).locator("xpath=..");
await dragTo(dragged("carte"), "sub", 0.95, 0.5);
check("タブをサブペインの端へ落としても分かれず、サブペインのタブになる", (await groups()) === 3 && (await tabsIn("sub")).join().includes("carte"), JSON.stringify(await tabsIn("sub")));
await dragTo(dragged("ai-plugins"), "main", 0.5, 0.95);
check("メインペインの下端へ落とすと、出ていなかったターミナルペインが現れる", (await groups()) === 4 && (await tabsIn("term")).join().includes("ai-plugins"));
await dragTo(dragged("ai-plugins"), "main", 0.5, 0.5);
check("4 つとも出ていても、真ん中へ落とせば分かれず、そのペインのタブになる", (await groups()) === 3 && (await tabsIn("main")).length === 2, JSON.stringify(await tabs()));
await dragTo(page.locator("[data-drag='session:s4']"), "sub", 0.5, 0.5);
check("一覧のセッションをサブペインへ落とすと、そこに固定のタブで開く", (await tabsIn("sub")).join().includes("進捗の直し") && !(await dragged("進捗の直し").evaluate((el) => el.classList.contains("preview"))));

// 5. 境目で大きさを変える
const widthOf = async (id) => (await pane(id).boundingBox()).width;
const before = await widthOf("side");
const sash = await page.locator("[data-sash=side]").boundingBox();
await page.mouse.move(sash.x + 3, sash.y + 100);
await page.mouse.down();
await page.mouse.move(sash.x + 103, sash.y + 100, { steps: 5 });
await page.mouse.up();
const after = await widthOf("side");
check("境目をドラッグすると幅が変わる", after > before + 50, `${before} → ${after}`);
await page.locator("[data-sash=side]").focus();
await page.keyboard.press("ArrowLeft");
check("境目は矢印キーでも動く", (await widthOf("side")) < after);

// 6. 最大化して戻す・閉じる・配置を覚える
await paneMenu("sub", "max");
check("最大化すると 1 つのペインだけになる", (await groups()) === 1);
await paneMenu("sub", "max");
check("元の大きさに戻す", (await groups()) === 3);
await page.click(`[aria-label="nd-factory: 進捗の直し を閉じる"]`);
await page.click(`[aria-label="carte: 調べもの を閉じる"]`);
await page.click(`[aria-label="進捗 を閉じる"]`);
check("最後のパネルを閉じたペインは出さず、残りが場所を埋める", (await groups()) === 2 && (await pane("sub").count()) === 0);
await page.click("[data-act=progress]");
check("閉じたパネルを開くと、出現場所のペインが現れる", (await tabsIn("sub")).join() === "進捗");
await page.goto(base);
check("読み直しても配置を覚えている", (await groups()) === 3 && (await tab("ai-plugins").count()) === 1, JSON.stringify(await tabs()));
await page.click("#broken");
check("読めない配置は捨てて初めの配置にする", (await groups()) === 3 && (await tabs()).length === 2);

// 7. キーボード
await pane("sub").locator("[data-menu]").click();
await page.keyboard.press("Escape");
check("Escape で「⋯」を閉じ、ボタンへフォーカスを戻す", (await page.locator("[data-part=menu]").count()) === 0 && (await page.evaluate(() => document.activeElement?.dataset.menu ?? "")) !== "");

// 8. メインペインに、設定・共有文書を開く
await open("fresh");
await page.click(".top [data-act=settings]");
check("設定はメインペインのタブで開く", (await tabsIn("main")).join() === "nd-factory: パネルの設計,設定" && (await visible("[data-setting=machines]")));
check("設定は上に探す欄、左に分類、右に項目", (await visible("[aria-label=設定を探す]")) && (await visible("nav[aria-label=設定の分類]")) && (await visible("[data-part=setting-items]")));
await page.click("[data-setting=machines]");
check("設定の項目は URL に出る", (await url()) === "/me?item=machines", await url());
await tab("nd-factory: パネルの設計").click();
await page.click(".msg [data-doc=d1]");
check("会話の共有文書の URL を押すと、メインペインのタブで開き、サイドバーは替わらない", (await pane("main").locator("[role=tab][aria-selected=true]").innerText()) === "パネルの配置の比較" && (await groups()) === 3 && (await pane("side").getAttribute("aria-label")) === "セッション");
check("URL は共有文書を指す", (await url()) === "/p/acme/docs?doc=d1", await url());
await page.click("#back");
check("「戻る」で前に開いた中身へ戻る", (await url()).startsWith("/m/my-pc/c/devc/sessions/s1"), await url());

// 9. 進捗は今見ている会話に合わせ、固定するとそのセッションに留まる
await open("fresh&scene=two");
check("片方をサブペインへ動かすと、2 つの会話を並べられる", (await groups()) === 3 && (await page.locator(".composer textarea").count()) === 2);
await page.locator(".composer textarea").nth(1).click();
await inner("進捗").click();
check("進捗は今見ている会話に合わせる", (await page.locator("[data-part=progress-of]").innerText()).includes("ai-plugins"));
await page.click("[data-act=pin]");
await inner("ai-plugins: リリースの準備").click();
await page.locator(".composer textarea").nth(0).click();
await page.locator("[role=tab]", { hasText: /^進捗: / }).click();
check("固定した進捗は、ほかの会話を見ても変わらない", (await page.locator("[data-part=progress-of]").innerText()).includes("ai-plugins"));
check("入力欄は送る先のセッションの名前を出す", (await page.locator(".composer textarea").nth(0).getAttribute("placeholder")).includes("nd-factory: パネルの設計"));

// 10. 640 px 以上 1024 px 未満: サイドバーと、ほかをまとめた 1 つのペイン。出現場所の記憶は変えない
await page.setViewportSize({ width: 800, height: 1000 });
await open("fresh&scene=moved");
check("800 px では、サイドバーと 1 つのペインだけ", (await groups()) === 2 && (await tabsIn("one")).length === 4, JSON.stringify(await tabs()));
await page.click("[data-item=a3]");
check("800 px では、出現場所に依らず同じペインのタブで開く", (await tabsIn("one")).join().includes("検証依頼"));
await pane("one").locator("[data-menu]").click();
check("800 px の「⋯」に、ほかのペインへ移す項目が無い", (await page.locator("[data-op^=move-]").count()) === 0 && (await visible("[data-op=reset]")));
await page.click("[data-op=reset]");
check("800 px で初めの配置に戻しても 1 つのペインのまま、会話を選ぶ", (await groups()) === 2 && (await visible(".composer textarea")));
await page.setViewportSize({ width: 1280, height: 800 });
await pane("sub").waitFor();
check("1280 px へ広げると、800 px で開いたパネルは覚えた出現場所（サブペイン）にある", (await tabsIn("sub")).join().includes("検証依頼"), JSON.stringify(await tabsIn("sub")));

// 11. スマートフォンの幅: 1 つずつ出す
await page.setViewportSize({ width: 390, height: 844 });
await open("fresh");
await page.click("[data-act=list]");
check("「一覧」でセッションの一覧を出す", await visible("[data-single=list]"));
await page.click("[data-session=s2]");
check("選ぶと会話だけを出す", (await visible("[data-single=chat]")) && !(await visible("[data-single=list]")));
await page.click("[data-act=inbox]");
check("ベルで承認待ちの一覧だけを出す", await visible("[data-single=waiting]"));
check("スマートフォンでは分ける操作が無い", (await page.locator("[data-menu]").count()) === 0);

// 12. アクティビティバーとサイドバー（#1679）
await page.setViewportSize({ width: 1280, height: 800 });
await open("fresh");
const ab = (k) => page.locator(`#abar [data-ab=${k}]`);
// リポジトリはツリーの上の 1 行、ほかの中身は読み上げの領域の名前
const sideTitle = async () => ((await visible("[data-part=place]")) ? page.locator("[data-part=place]").innerText() : pane("side").getAttribute("aria-label"));
const sideShown = () => page.locator(".group.side").isVisible();
check("アイコンに名前とツールチップがある", (await ab("workspace").getAttribute("aria-label")) === "リポジトリ" && (await ab("workspace").getAttribute("title")) === "リポジトリ" && (await ab("settings").getAttribute("aria-label")) === "設定");
check("今の中身のアイコンを押した印", (await ab("sessions").getAttribute("aria-pressed")) === "true");
check("要対応のセッションをアイコンの点で出す", (await page.locator("#abar [data-ab=sessions] .badge").count()) === 1);
await ab("workspace").click();
check("アイコンでリポジトリに替わり、今見ている会話のセッションを出す", (await sideTitle()) === "リポジトリ: nd-factory: パネルの設計" && (await ab("workspace").getAttribute("aria-pressed")) === "true");
const sideWidth = (await page.locator(".group.side").boundingBox()).width;
await ab("workspace").click();
check("今の中身のアイコンをもう一度押すと畳む", !(await sideShown()) && (await groups()) === 2);
await ab("workspace").click();
check("もう一度押すと同じ幅で開く", (await sideShown()) && Math.abs((await page.locator(".group.side").boundingBox()).width - sideWidth) < 2);
await page.locator(".composer textarea").click();
await page.keyboard.press("Control+b");
check("Ctrl B で畳む", !(await sideShown()));
await page.keyboard.press("Control+b");
check("Ctrl B で開く", await sideShown());
await ab("sessions").focus();
await page.keyboard.press("ArrowDown");
await page.keyboard.press("ArrowDown");
await page.keyboard.press("ArrowDown");
await page.keyboard.press("Enter");
check("矢印と Enter で検索を選べる", (await sideTitle()) === "検索");
await ab("workspace").click();
await page.click("[data-file='apps/web/src/panels.ts']");
check("ツリーでファイルを押すと、そのセッションのエディターのパネルがメインペインに開く", (await tabsIn("main")).join().includes("エディター: nd-factory: パネルの設計") && (await page.locator("[data-part=files] [aria-pressed=true]").innerText()) === "panels.ts");
check("1 回押しはプレビュー（斜体）", (await page.locator("[data-part=files] [aria-pressed=true]").getAttribute("style") ?? "").includes("italic"));
await page.click("[data-file='README.md']");
check("次のファイルでプレビューが入れ替わる", (await page.locator("[data-part=files] button").count()) === 1);
check("エディターのパネルにツリーが無い", (await groupWith("エディター: nd-factory: パネルの設計").locator("[role=tree]").count()) === 0);
await ab("sessions").click();
await page.click("[data-session=s2]");
await ab("workspace").click();
check("会話を替えるとリポジトリもそのセッションに替わる", (await sideTitle()) === "リポジトリ: ai-plugins: リリースの準備", await sideTitle());
check("サイドバーにタブの列と「⋯」が無い", (await page.locator(".group.side :is([data-tabbar], [role=tab], [data-menu])").count()) === 0);
check("サイドバーの中身はペインの上端から始まる", (await page.locator("[data-body=side]").boundingBox()).y - (await pane("side").boundingBox()).y <= 1);
await dragTo(tab("ai-plugins").locator("xpath=.."), "side", 0.5, 0.5);
check("サイドバーへは、ほかのパネルを落とせない", (await tabsIn("main")).join().includes("ai-plugins") && (await sideTitle()).startsWith("リポジトリ"));
await ab("settings").click();
check("歯車で設定のパネルをメインペインに開く", (await tabsIn("main")).join().includes("設定"));
await page.goto(base);
check("読み直しても選んだ中身を覚えている", (await sideTitle()).startsWith("リポジトリ"));
await ab("workspace").click();
await page.goto(base);
check("読み直しても畳んだことを覚えている", !(await sideShown()));
// 会話を閉じると、リポジトリは選ぶ文を出す
await open("fresh");
await page.click(`[aria-label="nd-factory: パネルの設計 を閉じる"]`);
await ab("workspace").click();
check("会話が無いとき、リポジトリはセッションを選ぶ文を出す", await visible("text=会話を開くと、そのセッションのリポジトリを出します"));
await page.locator(".group.side [data-ab=sessions]").click();
check("「セッションを選ぶ」でセッションに替わる", (await sideTitle()) === "セッション");

// 13. スマートフォン: アイコンの列を出さず、下端の帯に「セッション」「リポジトリ」
await page.setViewportSize({ width: 390, height: 844 });
await open("fresh");
check("390 px でアイコンの列が無い", !(await page.locator("#abar").isVisible()));
await page.click("[data-act=ws]");
check("下端の「リポジトリ」でツリーを 1 つで出す", (await visible("[data-single=workspace]")) && (await visible("[role=tree]")));
await page.click("[data-file='README.md']");
check("ファイルを押すとエディターを 1 つで出す", await visible("[data-single=editor]"));
await page.click("[data-act=phone-back]");
check("「戻る」でリポジトリへ戻る", await visible("[data-single=workspace]"));
await page.locator("[data-single=workspace] [data-ab=search]").click();
check("リポジトリの上の「検索」で検索を出す", await visible("[data-single=search]"));

// 14. 承認待ちの一覧（サイドバー）と承認待ちの詳細（#2100）。PC の幅
await page.setViewportSize({ width: 1280, height: 800 });
await open("fresh");
const LIST = "承認待ち・問い合わせ";
const row = (id) => page.locator(`.row[data-item=${id}]`);
const isPreview = (name) => tab(name).locator("xpath=..").evaluate((el) => el.classList.contains("preview"));
check("アイコンとベルに同じ件数を出す", (await page.locator("#abar [data-ab=waiting] .num").innerText()) === "3" && (await page.locator("#bellCount").innerText()) === "3");
const urlBefore = await url();
await ab("waiting").click();
check("アイコンでサイドバーが承認待ちの一覧に替わり、URL は変わらない", (await sideTitle()) === LIST && (await url()) === urlBefore, await url());
await ab("waiting").click();
check("アイコンをもう一度押すと畳む", !(await sideShown()));
await page.click(".top [data-act=inbox]");
check("ベルは畳んだサイドバーを開いて一覧を出す", (await sideShown()) && (await sideTitle()) === LIST);
await page.click(".top [data-act=inbox]");
check("ベルをもう一度押しても畳まない", await sideShown());
await row("a1").click();
check("行を押すと、メインペインに詳細のプレビューのタブが開く", (await isPreview("承認: #1589")) && (await tabsIn("main")).join().includes("承認: #1589"));
check("一覧と進捗を見たまま読める", (await visible("[data-part=progress-of]")) && (await row("a1").isVisible()));
check("詳細の行に印が付く", (await row("a1").getAttribute("aria-current")) === "true" && (await row("a2").getAttribute("aria-current")) === null);
check("URL は詳細の行を指す", (await url()) === "/approvals?item=approval:a1", await url());
check("フォーカスが詳細の題へ移る", (await page.evaluate(() => document.activeElement?.dataset.part)) === "request-title");
await row("a2").click();
check("次の行でプレビューが入れ替わる", (await tab("承認: #1589").count()) === 0 && (await tab("質問: リリース").count()) === 1, JSON.stringify(await tabs()));
await page.locator(".detail textarea").fill("水曜は祝日");
await row("a1").click();
check("理由を書き始めた詳細は固定され、残る", (await tab("質問: リリース").count()) === 1 && !(await isPreview("質問: リリース")) && (await tab("承認: #1589").count()) === 1);
await tab("質問: リリース").click();
check("書きかけの理由が残る", (await page.locator(".detail textarea").inputValue()) === "水曜は祝日");
await tab("承認: #1589").click();
await page.click("[data-answer=承認]");
check("答えた後も詳細は残り、結果を出す", (await page.locator("[data-part=result]").innerText()).includes("承認") && (await tab("承認: #1589").getAttribute("aria-selected")) === "true");
check("答えた行は一覧から外れ、件数が減る", (await row("a1").count()) === 0 && (await page.locator("#bellCount").innerText()) === "2");
await row("a3").dblclick();
check("行のダブルクリックで固定する", (await tab("検証依頼").count()) === 1 && !(await isPreview("検証依頼")));
await tab("nd-factory: パネルの設計").click();
check("会話のタブを 1 回押すと会話へ戻る", await visible(".composer textarea"));
// 出現場所の記憶（#2205）: 別のペインへ動かすと、次からそこに開く
await open("fresh");
await ab("waiting").click();
await row("a1").click();
await pane("main").locator("[data-menu]").click();
check("「⋯」に、今の種類が開くペインを出す", (await page.locator("[data-part=home]").innerText()) === "承認待ちの詳細はメインペインに開きます");
await page.click("[data-op=move-sub]");
check("「サブペインへ移す」で詳細がサブペインのタブになり、会話が見える", (await tabsIn("sub")).join().includes("承認: #1589") && (await visible(".composer textarea")));
await row("a2").click();
check("次の詳細もサブペインに開く", (await tabsIn("sub")).join().includes("質問: リリース") && (await visible(".composer textarea")));
await ab("doclist").click();
await page.locator(".row[data-doc=d1]").click();
check("ほかの種類の出現場所は変わらない", (await tabsIn("main")).join().includes("パネルの配置の比較"));
await page.goto(base);
await ab("waiting").click();
await row("a3").click();
check("読み直しても、出現場所を覚えている", (await tabsIn("sub")).join().includes("検証依頼"));
await dragTo(tab("検証依頼").locator("xpath=.."), "main", 0.5, 0.5);
await row("a1").click();
await tab("承認: #1589").click();
check("開いているパネルは、覚えた所と違うペインにあっても、そのタブへ移る", (await tabsIn("sub")).join().includes("承認: #1589") && (await tabsIn("main")).join().includes("検証依頼"));
await row("a2").click();
check("最後に動かしたペイン（メイン）に開く", (await tabsIn("main")).join().includes("質問: リリース"));
await paneMenu("main", "reset");
check("初めの配置に戻すと、開いているパネルを閉じずに初期値のペインへ戻す", (await tabsIn("sub")).join() === "進捗" && (await tabsIn("main")).length === 5 && (await visible(".composer textarea")), JSON.stringify(await tabs()));
// 会話を 1 つだけサブペインへ動かした後
await open("fresh&scene=two");
await page.click("[data-session=s3]");
check("次の会話はサブペインに開き、メインペインの会話は残る", (await tabsIn("sub")).join().includes("carte") && (await tabsIn("main")).join() === "nd-factory: パネルの設計");
await paneMenu("sub", "move-main");
await page.click("[data-session=s4]");
check("会話をメインペインへ動かすと、次からメインペインに開く", (await tabsIn("main")).join().includes("進捗の直し"));
await open("fresh&scene=notice");
check("通知からは詳細を直に開き、畳んだサイドバーは畳んだまま", (await visible("[data-part=request-title]")) && !(await sideShown()));

// 15. 進捗の一覧から実行の詳細（#2100）。PC の幅
await open("fresh");
await page.click(".row[data-run='1589']");
check("実行の詳細はサブペインのプレビューのタブで開き、会話は見えたまま", (await isPreview("#1589 パネルの配置")) && (await tabsIn("sub")).join() === "進捗,#1589 パネルの配置" && (await visible(".composer textarea")));
check("URL は実行の詳細を指す", (await url()).endsWith("?panel=run&repo=acme/app&issue=1589"), await url());
await inner("進捗").click();
check("進捗のタブで一覧へ戻り、行に印が付く", (await page.locator(".row[data-run='1589']").getAttribute("aria-current")) === "true");
await page.click(".row[data-run='1590']");
check("次の行でプレビューが入れ替わる（実行）", (await tab("#1589 パネルの配置").count()) === 0 && (await tab("#1590").count()) === 1);
await ab("waiting").click();
await row("a1").click();
check("承認待ちの詳細を開いても、実行の詳細は入れ替わらない", (await tab("#1590").count()) === 1 && (await tab("承認: #1589").count()) === 1);
// 進捗をメインペインへ動かしても、実行の詳細は自分の出現場所に開く
await inner("進捗").click();
await paneMenu("sub", "move-main");
await page.click(".row[data-run='1589']");
check("進捗を動かすと、一覧と実行の詳細を並べられる", (await visible(".row[data-run='1589']")) && (await tabsIn("sub")).join() === "#1589 パネルの配置");

// 16. 前の配置（版 2 の木）は、近いペインへ移す。サイドバーの中身はサイドバーへ戻し、やめた 1 つだけの承認待ちのパネルと、文書の一覧のタブは外す
await page.evaluate(() => {
  const g = (id, tabs, side) => ({ t: "g", id, tabs, a: tabs[0], side });
  const panels = {
    p1: { k: "sessions", p: {} }, p2: { k: "chat", p: { sid: "s1" } }, p3: { k: "progress", p: {} }, p4: { k: "workspace", p: {} }, p5: { k: "chat", p: { sid: "s2" } },
    p6: { k: "inbox", p: { item: "a1" } }, p7: { k: "docs", p: { doc: "d1" } }, p8: { k: "docs", p: {} }, p9: { k: "editor", p: { sid: "s1" } },
  };
  const root = { t: "row", s: [20, 30, 25, 25], c: [g("gL", ["p1"], true), { t: "col", s: [50, 50], c: [g("gM", ["p2", "p5"]), g("gB", ["p9"])] }, g("gW", ["p4"]), { t: "col", s: [50, 50], c: [g("gR", ["p3", "p6"]), g("gD", ["p8", "p7"])] }] };
  localStorage.setItem("nd-mock-panels", JSON.stringify({ v: 2, seq: 9, panels, root, focus: "gW", lastChat: "p2", side: { open: true }, hist: [] }));
});
await page.goto(base);
check("前の配置は、会話のあった所をメイン、その右をサブへ移す", (await tabsIn("main")).join() === "nd-factory: パネルの設計,ai-plugins: リリースの準備,エディター: nd-factory: パネルの設計" && (await tabsIn("sub")).join() === "進捗,パネルの配置の比較", JSON.stringify([await tabsIn("main"), await tabsIn("sub")]));
await ab("workspace").click();
check("前に動かしたリポジトリはサイドバーへ戻る", (await sideTitle()).startsWith("リポジトリ") && (await groups()) === 3);

// 17. タブレットの幅: サイドバーの一覧と、1 つのペインの詳細のタブ
await page.setViewportSize({ width: 800, height: 1000 });
await open("fresh");
await page.click(".top [data-act=inbox]");
await row("a1").click();
check("800 px は一覧と詳細の 2 列", (await groups()) === 2 && (await row("a1").isVisible()) && (await visible("[data-part=request-title]")));
await page.locator(".detail textarea").fill("よい");
check("800 px でも書き始めると固定する", !(await isPreview("承認: #1589")));
await page.click("[data-answer=承認]");
check("800 px でも答えた後に詳細が残る", await visible("[data-part=result]"));
await inner("進捗").click();
await page.click(".row[data-run='1589']");
check("800 px で実行の詳細が同じペインのタブで開く", (await groups()) === 2 && (await visible("[data-part=run-title]")));

// 18. スマートフォンの幅: 1 つずつ。詳細に一覧へ戻る操作
await page.setViewportSize({ width: 390, height: 844 });
await open("fresh");
await page.click(".top [data-act=inbox]");
check("390 px のベルは一覧を 1 つで出し、URL は R16", (await visible("[data-single=waiting]")) && (await url()) === "/approvals", await url());
await row("a1").click();
check("390 px で行を押すと詳細を 1 つで出す", (await visible("[data-single=request]")) && !(await visible("[data-single=waiting]")));
await page.click("[data-answer=承認]");
check("390 px でも答えた後に詳細が残る", await visible("[data-single=request] [data-part=result]"));
await page.click("[aria-label=一覧へ戻る]");
check("「一覧へ戻る」で一覧へ戻り、答えた行が無い", (await visible("[data-single=waiting]")) && (await row("a1").count()) === 0);
await open("fresh");
await page.click("[data-single=chat] [data-act=progress]");
await page.click(".row[data-run='1589']");
check("390 px で実行の詳細を 1 つで出す", await visible("[data-single=run]"));
await page.click("[aria-label=進捗へ戻る]");
check("「進捗へ戻る」で進捗の一覧へ戻る", await visible("[data-single=progress]"));

check("390 px には、ペインの操作が無い", (await page.locator("[data-menu]").count()) === 0);
await open("fresh&scene=moved");
check("390 px では、出現場所に依らず、開いたものを 1 つで出す", (await page.locator("[data-single]").count()) === 1 && (await visible("[data-single=request]")));

// 19. 文書の一覧（サイドバー）と文書のタブ（#2111）。PC の幅
await page.setViewportSize({ width: 1280, height: 800 });
await open("fresh");
const docRow = (id) => page.locator(`.row[data-doc=${id}]`);
const pick = (key) => page.locator(`[data-docsel=${key}]`);
const CHAT = "nd-factory: パネルの設計";
const urlOfChat = await url();
await ab("doclist").click();
check("アイコンでサイドバーが文書の一覧に替わり、URL は変わらない", (await sideTitle()) === "文書" && (await url()) === urlOfChat && (await visible(".composer textarea")));
check("一覧は今見ている会話のプロジェクトに合わせる", (await docRow("d1").isVisible()) && (await docRow("d3").count()) === 0);
await docRow("d1").click();
check("行を押すと、メインペインのプレビューのタブで開く", (await isPreview("パネルの配置の比較")) && (await tabsIn("main")).join() === `${CHAT},パネルの配置の比較` && (await groups()) === 3);
check("開いた行に印が付き、フォーカスが文書の題へ移る", (await docRow("d1").getAttribute("aria-current")) === "true" && (await page.evaluate(() => document.activeElement?.dataset.part)) === "docs-title");
await docRow("r1").click();
check("次の文書でプレビューが入れ替わる", (await tab("パネルの配置の比較").count()) === 0 && (await tab("全体の設計").count()) === 1 && (await docRow("d1").getAttribute("aria-current")) === null);
check("URL はリポジトリの文書を指す", (await url()) === "/p/acme/docs?repo=acme/app&path=docs/design.md", await url());
await pick("ref").selectOption("pr:1589");
check("版を替えると同じタブがその版になり、一覧にフォーカスが残る", (await page.locator("[data-part=doc-ref]").innerText()) === "Pull Request #1589" && (await tab("全体の設計").count()) === 1 && (await url()).includes("&ref=pr:1589") && (await page.evaluate(() => document.activeElement?.dataset.docsel)) === "ref", await url());
await tab(CHAT).click();
check("会話のタブを 1 回押すと会話へ戻る", (await visible(".composer textarea")) && (await url()) === urlOfChat, await url());
await page.click("#back");
check("「戻る」で前の文書へ戻る", await visible("[data-part=docs-title]"));
await docRow("r1").dblclick();
await docRow("d2").click();
check("ダブルクリックで固定した文書は残る", (await tab("全体の設計").count()) === 1 && !(await isPreview("全体の設計")) && (await isPreview("リリースの手順の案")));
// サブペインへ動かすと会話と並び、次の文書もサブペインに開く
await dragTo(tab("リリースの手順の案").locator("xpath=.."), "sub", 0.5, 0.5);
await tab(CHAT).click();
check("文書のタブをサブペインへ動かすと、会話と並べて読める", (await groups()) === 3 && (await visible(".composer textarea")) && (await visible("[data-part=docs-title]")));
await docRow("d1").click();
check("文書を動かした後は、次の文書もサブペインに開く", (await tabsIn("sub")).join().includes("パネルの配置の比較") && (await visible(".composer textarea")));
await page.click(".top [data-act=inbox]");
await row("a1").click();
check("承認待ちの詳細を開いても、文書は入れ替わらない", (await tab("パネルの配置の比較").count()) === 1);
// 一覧のプロジェクト
await open("fresh");
await ab("doclist").click();
await pick("proj").selectOption("plugins");
check("一覧の上でプロジェクトを替えられる", (await docRow("d3").isVisible()) && (await docRow("d1").count()) === 0);
await page.click(".msg [data-doc=d1]");
check("会話のリンクで開いても、一覧のプロジェクトは替わらない", (await visible("[data-part=docs-title]")) && (await docRow("d3").isVisible()));
await pick("proj").selectOption("");
check("「今見ている会話に合わせる」で元に戻る", await docRow("d1").isVisible());
await page.click(`[aria-label="${CHAT} を閉じる"]`);
check("会話が無いときは、プロジェクトを選ぶ文を出す", await visible("text=プロジェクトを選ぶと、その文書を出します"));
// 20. 文書: タブレットの幅
await page.setViewportSize({ width: 800, height: 1000 });
await open("fresh");
await ab("doclist").click();
await docRow("d1").click();
check("800 px はサイドバーの一覧と、1 つのペインの文書のタブ", (await groups()) === 2 && (await docRow("d1").isVisible()) && (await visible("[data-part=docs-title]")));
await docRow("d2").click();
check("800 px でも次の文書でプレビューが入れ替わる", (await tab("パネルの配置の比較").count()) === 0 && (await isPreview("リリースの手順の案")));
await pick("proj").selectOption("plugins");
check("800 px で一覧を触っても、読んでいる文書は替わらない", (await visible("[data-part=docs-title]")) && (await docRow("d3").isVisible()));
await tab(CHAT).click();
check("800 px でも会話のタブで会話へ戻る", await visible(".composer textarea"));

// 21. 文書: スマートフォンの幅。1 つずつ
await page.setViewportSize({ width: 390, height: 844 });
await open("fresh");
await page.click("[data-act=ws]");
await page.locator("[data-single=workspace] [data-ab=doclist]").click();
check("390 px は一覧を 1 つで出し、URL は R22", (await visible("[data-single=doclist]")) && (await url()) === "/p/acme/docs", await url());
await docRow("d1").click();
check("390 px で行を押すと文書を 1 つで出す", (await visible("[data-single=docs]")) && !(await visible("[data-single=doclist]")));
await page.click("[aria-label=一覧へ戻る]");
check("390 px の「← 一覧」で一覧へ戻り、読んだ行に印がある", (await visible("[data-single=doclist]")) && (await docRow("d1").getAttribute("aria-current")) === "true");
await docRow("d2").click();
check("390 px で次の文書へ移れる", (await page.locator("[data-part=docs-title]").innerText()) === "リリースの手順の案");
await open("fresh");
await page.click(".msg [data-doc=d1]");
await page.click("[aria-label=一覧へ戻る]");
check("390 px で会話のリンクから開いても一覧へ行ける", await visible("[data-single=doclist]"));
await page.click("#back");
await page.click("#back");
check("390 px の「戻る」で会話へ戻る", await visible("[data-single=chat]"), await url());

// 11. ターミナルペインの 2 つの形（#3409）。メインペインかサブペインの下の端へ落として選ぶ
await page.setViewportSize({ width: 1280, height: 800 });
const near = (a, b) => Math.abs(a - b) <= 8;
const boxOf = (id) => pane(id).boundingBox();
const isWide = async () => {
  const [side, term, dockBox] = [await boxOf("side"), await boxOf("term"), await page.locator("#dock").boundingBox()];
  return near(term.x, side.x + side.width) && near(term.x + term.width, dockBox.x + dockBox.width);
};
const isNarrow = async () => { const [main, term] = [await boxOf("main"), await boxOf("term")]; return near(term.x, main.x) && near(term.width, main.width); };
// ドラッグの途中の枠を読んでから落とす
const dragSlowly = async (from, id, x, y, shot) => {
  const [start, box] = [await from.boundingBox(), await boxOf(id)];
  await page.mouse.move(start.x + 20, start.y + 10);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * x, box.y + box.height * y, { steps: 8 });
  const drop = page.locator(".drop");
  const frame = { text: await drop.innerText(), box: await drop.boundingBox() };
  if (shot) await page.screenshot({ path: `${SHOTS}${shot}.webp` });
  await page.mouse.up();
  return frame;
};
const sameBox = (a, b) => ["x", "y", "width", "height"].every((key) => near(a[key], b[key]));

await open("fresh&scene=panes");
check("初めはメインペインの下だけの形", await isNarrow());
await page.locator("textarea").first().fill("書きかけの文");
const output = await pane("term").locator(".shell").innerText();
let frame = await dragSlowly(inner("ターミナル"), "sub", 0.5, 0.9, "3409-drag-wide");
check("ターミナルをサブペインの下の端へ落とすと、右端まで広がる", (await isWide()) && (await groups()) === 4);
check("落とす前の枠は、右端までの形と名前を示す", frame.text === "ターミナルペイン（右端まで）" && sameBox(frame.box, await boxOf("term")), JSON.stringify([frame, await boxOf("term")]));
check("形を替えても、会話の書きかけとターミナルの出力が残る", (await page.locator("textarea").first().inputValue()) === "書きかけの文" && (await pane("term").locator(".shell").innerText()) === output);
const wideTerm = await boxOf("term");
await page.locator("[data-sash=term]").focus();
await page.keyboard.press("ArrowUp");
const taller = await boxOf("term");
check("広げた形でも、境目で高さを変えられる", taller.height > wideTerm.height);
const subBefore = await widthOf("sub");
await page.locator("[data-sash=sub]").focus();
await page.keyboard.press("ArrowLeft");
check("広げた形でも、メインペインとサブペインの境目を動かせる", (await widthOf("sub")) > subBefore);
await page.goto(base);
check("読み直しても、選んだ形と大きさに戻る", (await isWide()) && sameBox(taller, await boxOf("term")));
await page.click(`[aria-label="ターミナル を閉じる"]`);
await paneMenu("main", "terminal");
check("ターミナルを閉じて開き直しても、選んだ形と大きさに戻る", (await isWide()) && sameBox(taller, await boxOf("term")));
await pane("term").locator("[data-menu]").click();
const items = await page.locator("[data-part=menu] button").allInnerTexts();
check("「⋯」に、形を切り替える項目が無い", !items.some((text) => /右端|広げ|下だけ/.test(text)), items.join());
await page.keyboard.press("Escape");
frame = await dragSlowly(inner("ターミナル"), "main", 0.5, 0.9, "3409-drag-narrow");
check("メインペインの下の端へ落とすと、メインペインの下だけに戻る", (await isNarrow()) && (await groups()) === 4);
check("落とす前の枠は、メインペインの下だけの形と名前を示す", frame.text === "ターミナルペイン（メインペインの下だけ）" && near(frame.box.x, (await boxOf("term")).x) && near(frame.box.width, (await boxOf("term")).width), JSON.stringify(frame));
await dragTo(inner("進捗"), "main", 0.5, 0.9);
check("ほかのタブも、下の端へ落とすとターミナルペインに入る", (await tabsIn("term")).join() === "ターミナル,進捗");
await open("fresh&scene=two");
await dragTo(dragged("ai-plugins"), "sub", 0.5, 0.9);
check("ターミナルペインが出ていなくても、サブペインの下の端へ落とすと右端まで広がった形で開く", (await isWide()) && (await tabsIn("term")).join().includes("ai-plugins"));
await paneMenu("term", "reset");
await paneMenu("main", "terminal");
check("初めの配置に戻すと、次に開くターミナルはメインペインの下だけに出る", await isNarrow());
for (const [scene, left] of [["termwide-nosub", "main"], ["termwide-nomain", "sub"]]) {
  await open(`fresh&scene=${scene}`);
  const [top, term] = [await boxOf(left), await boxOf("term")];
  check(`広げた形で片方が空なら、残ったペインが上の段を埋める（${left}）`, (await groups()) === 3 && near(top.x, term.x) && near(top.width, term.width) && (await isWide()));
}
await page.setViewportSize({ width: 800, height: 1000 });
await open("fresh&scene=termwide");
check("800 px では、広げた形を選んだ後も 2 列", (await groups()) === 2 && (await page.locator("[data-group=one]").count()) === 1);
await page.setViewportSize({ width: 390, height: 844 });
await open("fresh&scene=termwide");
check("390 px では、広げた形を選んだ後も 1 つずつ", (await visible("[data-single=terminal]")) && (await groups()) === 0);

await browser.close();
console.log(failed ? "NG" : "OK", failed, "errors", errors);
process.exit(failed || errors.length ? 1 : 0);
