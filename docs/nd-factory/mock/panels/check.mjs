// パネルの配置のモックを確かめる。使い方: node check.mjs http://127.0.0.1:8000/panels/index.html
// 写しは shots/ に書く（Git には入れない）。1 つでも外れれば終了コード 1 で終わる
/* global URL, console, document, localStorage, process */
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const { chromium } = createRequire(new URL("../../../../apps/web/package.json", import.meta.url))("@playwright/test");
const SHOTS = fileURLToPath(new URL("shots/", import.meta.url));
const base = process.argv[2];
const SCENES = ["initial", "two", "inbox", "request", "answered", "notice", "run", "settings", "docs", "doc", "doclink", "docsplit", "terminal", "workspace", "search", "folded"];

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
const bodyOf = (name) => groupWith(name).locator("[data-body]");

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
      await page.screenshot({ path: `${SHOTS}${width}-${color}-${scene}.png` });
    }
  }
}

// 2. PC の幅: 初めの配置は今の並び（一覧・会話・進捗）と同じ
await page.setViewportSize({ width: 1280, height: 800 });
await open("fresh");
check("初めの配置は 3 つの組", (await groups()) === 3, String(await groups()));
check("初めの配置のタブ", JSON.stringify(await tabs()) === JSON.stringify(["nd-factory: パネルの設計", "進捗"]), JSON.stringify(await tabs()));
check("初めのサイドバーはセッション", (await page.locator("[data-part=side-title]").innerText()) === "セッション");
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

// 4. ドラッグで分ける・まとめる
const target = bodyOf("nd-factory: パネルの設計");
const box = await target.boundingBox();
await tab("carte").locator("xpath=..").dragTo(target, { targetPosition: { x: box.width - 10, y: box.height / 2 } });
check("タブを右端へドラッグすると右に分かれる", (await groups()) === 4, String(await groups()));
await tab("carte").locator("xpath=..").dragTo(groupWith("nd-factory: パネルの設計").locator("[data-tabbar]"));
check("タブを別の組のタブの列へドラッグするとまとまる", (await groups()) === 3, String(await groups()));
await page.locator("[data-drag='session:s4']").dragTo(target, { targetPosition: { x: box.width / 2, y: box.height - 10 } });
check("一覧のセッションを下端へドラッグすると下に分けて開く", (await groups()) === 4 && (await tab("進捗の直し").count()) === 1, String(await groups()));

// 5. 境目で大きさを変える
const before = (await page.locator("[data-group]").first().boundingBox()).width;
const sash = (await page.locator(".dock > .split > [data-sash]").first().boundingBox());
await page.mouse.move(sash.x + 3, sash.y + 100);
await page.mouse.down();
await page.mouse.move(sash.x + 103, sash.y + 100, { steps: 5 });
await page.mouse.up();
const after = (await page.locator("[data-group]").first().boundingBox()).width;
check("境目をドラッグすると幅が変わる", after > before + 50, `${before} → ${after}`);
await page.locator(".dock > .split > [data-sash]").first().focus();
await page.keyboard.press("ArrowLeft");
check("境目は矢印キーでも動く", (await page.locator("[data-group]").first().boundingBox()).width < after);

// 6. 最大化して戻す・閉じる・初めの配置に戻す
await groupWith("進捗").locator("[data-menu]").click();
await page.click("[data-op=max]");
check("最大化すると 1 つの組だけになる", (await groups()) === 1);
await page.locator("[data-menu]").click();
await page.click("[data-op=max]");
check("元の大きさに戻す", (await groups()) === 4);
await page.click(`[aria-label="nd-factory: 進捗の直し を閉じる"]`);
check("× で閉じると、空いた組も消える", (await tab("進捗の直し").count()) === 0 && (await groups()) === 3);
await page.goto(base);
check("読み直しても配置を覚えている", (await groups()) === 3 && (await tab("carte").count()) === 1, JSON.stringify(await tabs()));
await groupWith("進捗").locator("[data-menu]").click();
await page.click("[data-op=reset]");
check("初めの配置に戻す", (await groups()) === 3 && JSON.stringify(await tabs()) === JSON.stringify(["nd-factory: パネルの設計", "進捗"]), JSON.stringify(await tabs()));
await page.click("#broken");
check("読めない配置は捨てて初めの配置にする", (await groups()) === 3);

// 7. キーボード: タブの列は左右の矢印で移る
await groupWith("進捗").locator("[data-menu]").click();
await page.keyboard.press("Escape");
check("Escape で「⋯」を閉じ、ボタンへフォーカスを戻す", (await page.locator("[data-part=menu]").count()) === 0 && (await page.evaluate(() => document.activeElement?.dataset.menu ?? "")) !== "");

// 8. 会話の組のタブで、設定・共有文書を開く
await open("fresh");
await page.click(".top [data-act=settings]");
check("設定は会話の組のタブで開く（#1679）", (await groupWith("設定").locator("[role=tab]", { hasText: "nd-factory: パネルの設計" }).count()) === 1 && (await visible("[data-setting=machines]")));
check("設定は上に探す欄、左に分類、右に項目", (await visible("[aria-label=設定を探す]")) && (await visible("nav[aria-label=設定の分類]")) && (await visible("[data-part=setting-items]")));
await page.click("[data-setting=machines]");
check("設定の項目は URL に出る", (await url()) === "/me?item=machines", await url());
await tab("nd-factory: パネルの設計").click();
await page.click(".msg [data-doc=d1]");
check("会話の共有文書の URL を押すと、会話の組のタブで開き、サイドバーは替わらない", (await groupWith("設定").locator("[role=tab][aria-selected=true]", { hasText: "パネルの配置の比較" }).count()) === 1 && (await groups()) === 3 && (await page.locator("[data-part=side-title]").innerText()) === "セッション");
check("URL は共有文書を指す", (await url()) === "/p/acme/docs?doc=d1", await url());
await page.click("#back");
check("「戻る」で前に開いた中身へ戻る", (await url()).startsWith("/m/my-pc/c/devc/sessions/s1"), await url());

// 9. 進捗は今見ている会話に合わせ、固定するとそのセッションに留まる
await open("fresh&scene=two");
check("2 つのセッションを並べられる", (await groups()) === 4 && (await page.locator(".composer textarea").count()) === 2);
await page.locator(".composer textarea").nth(1).click();
check("進捗は今見ている会話に合わせる", (await page.locator("[data-part=progress-of]").innerText()).includes("ai-plugins"));
await page.click("[data-act=pin]");
await page.locator(".composer textarea").nth(0).click();
check("固定した進捗は、ほかの会話を見ても変わらない", (await page.locator("[data-part=progress-of]").innerText()).includes("ai-plugins"));
check("入力欄は送る先のセッションの名前を出す", (await page.locator(".composer textarea").nth(0).getAttribute("placeholder")).includes("nd-factory: パネルの設計"));

// 10. 640 px 以上 1024 px 未満: 分けずに、セッションとほかの 1 組で出す
await page.setViewportSize({ width: 800, height: 1000 });
await open("fresh&scene=doc");
check("800 px では 2 つの組だけ", (await groups()) === 2, String(await groups()));
await page.locator("[data-menu]").nth(1).click();
check("800 px では「右に分ける」を押せない", await page.locator("[data-op=right]").isDisabled());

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
const sideTitle = () => page.locator("[data-part=side-title]").innerText();
const sideShown = () => page.locator(".group.side").isVisible();
check("アイコンに名前とツールチップがある", (await ab("workspace").getAttribute("aria-label")) === "作業場所" && (await ab("workspace").getAttribute("title")) === "作業場所" && (await ab("settings").getAttribute("aria-label")) === "設定");
check("今の中身のアイコンを押した印", (await ab("sessions").getAttribute("aria-pressed")) === "true");
check("要対応のセッションをアイコンの点で出す", (await page.locator("#abar [data-ab=sessions] .badge").count()) === 1);
await ab("workspace").click();
check("アイコンで作業場所に替わり、今見ている会話のセッションを出す", (await sideTitle()) === "作業場所: nd-factory: パネルの設計" && (await ab("workspace").getAttribute("aria-pressed")) === "true");
const sideWidth = (await page.locator(".group.side").boundingBox()).width;
await ab("workspace").click();
check("今の中身のアイコンをもう一度押すと畳む", !(await sideShown()) && (await groups()) === 3);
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
check("ツリーでファイルを押すと、そのセッションのエディターのパネルで開く", (await tab("エディター: nd-factory: パネルの設計").count()) === 1 && (await page.locator("[data-part=files] [aria-pressed=true]").innerText()) === "panels.ts");
check("1 回押しはプレビュー（斜体）", (await page.locator("[data-part=files] [aria-pressed=true]").getAttribute("style") ?? "").includes("italic"));
await page.click("[data-file='README.md']");
check("次のファイルでプレビューが入れ替わる", (await page.locator("[data-part=files] button").count()) === 1);
check("エディターのパネルにツリーが無い", (await groupWith("エディター: nd-factory: パネルの設計").locator("[role=tree]").count()) === 0);
await ab("sessions").click();
await page.click("[data-session=s2]");
await ab("workspace").click();
check("会話を替えると作業場所もそのセッションに替わる", (await sideTitle()) === "作業場所: ai-plugins: リリースの準備", await sideTitle());
await page.locator(".group.side [data-menu]").click();
await page.click("[data-op=detach]");
check("作業場所を独立したパネルにできる", (await tab("作業場所").count()) === 1 && (await sideTitle()) !== (await tab("作業場所").innerText()));
await ab("sessions").click();
await ab("workspace").click();
check("移した中身のアイコンでその組のタブへ移る", (await tab("作業場所").getAttribute("aria-selected")) === "true");
await groupWith("作業場所: ai-plugins: リリースの準備").locator("[data-menu]").click();
await page.click("[data-op=toside]");
check("「サイドバーへ戻す」で戻る", (await tab("作業場所").count()) === 0 && (await sideTitle()).startsWith("作業場所"));
await ab("settings").click();
check("歯車で設定のパネルを会話の組のタブで開く", (await tab("設定").count()) === 1 && (await groupWith("設定").locator("[role=tab]", { hasText: "ai-plugins" }).count()) === 1);
await page.goto(base);
check("読み直しても選んだ中身を覚えている", (await sideTitle()).startsWith("作業場所"));
await ab("workspace").click();
await page.goto(base);
check("読み直しても畳んだことを覚えている", !(await sideShown()));
// 会話を閉じると、作業場所は選ぶ文を出す
await open("fresh");
await page.click(`[aria-label="nd-factory: パネルの設計 を閉じる"]`);
await ab("workspace").click();
check("会話が無いとき、作業場所はセッションを選ぶ文を出す", await visible("text=会話を開くと、そのセッションの作業場所を出します"));
await page.locator(".group.side [data-ab=sessions]").click();
check("「セッションを選ぶ」でセッションに替わる", (await sideTitle()) === "セッション");

// 13. スマートフォン: アイコンの列を出さず、下端の帯に「セッション」「作業場所」
await page.setViewportSize({ width: 390, height: 844 });
await open("fresh");
check("390 px でアイコンの列が無い", !(await page.locator("#abar").isVisible()));
await page.click("[data-act=ws]");
check("下端の「作業場所」でツリーを 1 つで出す", (await visible("[data-single=workspace]")) && (await visible("[role=tree]")));
await page.click("[data-file='README.md']");
check("ファイルを押すとエディターを 1 つで出す", await visible("[data-single=editor]"));
await page.click("[data-act=phone-back]");
check("「戻る」で作業場所へ戻る", await visible("[data-single=workspace]"));
await page.locator("[data-single=workspace] [data-ab=search]").click();
check("作業場所の上の「検索」で検索を出す", await visible("[data-single=search]"));

// 14. 承認待ちの一覧（サイドバー）と承認待ちの詳細（#2100）。PC の幅
await page.setViewportSize({ width: 1280, height: 800 });
await open("fresh");
const LIST = "承認待ち・問い合わせ";
const row = (id) => page.locator(`.row[data-item=${id}]`);
const isPreview = (name) => tab(name).locator("xpath=..").evaluate((el) => el.classList.contains("preview"));
const groupHas = (text) => page.locator("[data-group]", { has: page.locator("[role=tab]", { hasText: text }) });
const sameGroup = async (a, b) => (await groupWith(a).getAttribute("data-group")) === (await groupHas(b).getAttribute("data-group"));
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
check("行を押すと、進捗と同じ組に詳細のプレビューのタブが開く", (await isPreview("承認: #1589")) && (await sameGroup("進捗", "承認: #1589")));
check("会話と一覧を見たまま読める", (await visible(".composer textarea")) && (await row("a1").isVisible()));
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
await open("fresh&scene=notice");
check("通知からは詳細を直に開き、畳んだサイドバーは畳んだまま", (await visible("[data-part=request-title]")) && !(await sideShown()) && (await visible(".composer textarea")));

// 15. 進捗の一覧から実行の詳細（#2100）。PC の幅
await open("fresh");
await page.click(".row[data-run='1589']");
check("実行の詳細は進捗の一覧と同じ組のプレビューのタブで開く", (await isPreview("#1589 パネルの配置")) && (await sameGroup("進捗", "#1589 パネルの配置")));
check("URL は実行の詳細を指す", (await url()).endsWith("?panel=run&repo=acme/app&issue=1589"), await url());
await inner("進捗").click();
check("進捗のタブで一覧へ戻り、行に印が付く", (await page.locator(".row[data-run='1589']").getAttribute("aria-current")) === "true");
await page.click(".row[data-run='1590']");
check("次の行でプレビューが入れ替わる（実行）", (await tab("#1589 パネルの配置").count()) === 0 && (await tab("#1590").count()) === 1);
await ab("waiting").click();
await row("a1").click();
check("承認待ちの詳細を開いても、実行の詳細は入れ替わらない", (await tab("#1590").count()) === 1 && (await tab("承認: #1589").count()) === 1);
// 詳細を下へ分けると、一覧と並べて見られ、次の行はその組で入れ替わる
await groupHas("#1590").locator("[data-menu]").click();
await page.click("[data-op=down]");
check("詳細を一覧と別の組に分けられる", !(await sameGroup("進捗", "承認: #1589")));
await inner("進捗").click();
const progressBody = await bodyOf("進捗").boundingBox();
await tab("#1590").locator("xpath=..").dragTo(bodyOf("進捗"), { targetPosition: { x: progressBody.width / 2, y: 10 } });
check("実行の詳細と進捗の一覧を並べられる", (await visible(".row[data-run='1589']")) && (await visible("[data-part=run-title]")));

// 16. 前の問い合わせのパネルを持つ配置は、そのパネルだけを外して引き継ぐ
await open("fresh");
await page.click("[data-session=s2]");
await tab("ai-plugins").dblclick();
await page.evaluate(() => {
  const kept = JSON.parse(localStorage.getItem("nd-mock-panels"));
  const right = kept.root.c[2];
  kept.panels.old = { k: "inbox", p: { item: "a1" } };
  kept.root.c[2] = { t: "col", s: [50, 50], c: [right, { t: "g", id: "gOld", tabs: ["old"], a: "old" }] };
  kept.focus = "gOld";
  delete kept.panels.p6; delete kept.answered; delete kept.cur;
  kept.root.c[0].tabs = kept.root.c[0].tabs.filter((t) => t !== "p6");
  localStorage.setItem("nd-mock-panels", JSON.stringify(kept));
});
await page.goto(base);
check("前の配置の会話と進捗が残り、問い合わせのパネルだけが外れる", (await groups()) === 3 && (await tab("ai-plugins").count()) === 1 && (await inner("進捗").count()) === 1, JSON.stringify(await tabs()));
await ab("waiting").click();
check("引き継いだ配置でも一覧がサイドバーに出る", (await sideTitle()) === LIST);

// 17. タブレットの幅: サイドバーの一覧と、右の組の詳細のタブ
await page.setViewportSize({ width: 800, height: 1000 });
await open("fresh");
await page.click(".top [data-act=inbox]");
await row("a1").click();
check("800 px は一覧と詳細の 2 つの組", (await groups()) === 2 && (await row("a1").isVisible()) && (await visible("[data-part=request-title]")));
await page.locator(".detail textarea").fill("よい");
check("800 px でも書き始めると固定する", !(await isPreview("承認: #1589")));
await page.click("[data-answer=承認]");
check("800 px でも答えた後に詳細が残る", await visible("[data-part=result]"));
await inner("進捗").click();
await page.click(".row[data-run='1589']");
check("800 px で実行の詳細が同じ組のタブで開く", (await groups()) === 2 && (await visible("[data-part=run-title]")) && (await sameGroup("進捗", "#1589 パネルの配置")));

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
check("行を押すと、会話と同じ組のプレビューのタブで開く", (await isPreview("パネルの配置の比較")) && (await groupHas(CHAT).locator("[role=tab]", { hasText: "パネルの配置の比較" }).count()) === 1 && (await groups()) === 3);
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
// タブを端へ動かすと会話と並び、次の文書もその組で開く
const center = bodyOf("リリースの手順の案");
const centerBox = await center.boundingBox();
await tab("リリースの手順の案").locator("xpath=..").dragTo(center, { targetPosition: { x: centerBox.width - 10, y: centerBox.height / 2 } });
await tab(CHAT).click();
check("文書のタブを右端へ動かすと、会話と並べて読める", (await groups()) === 4 && (await visible(".composer textarea")) && (await visible("[data-part=docs-title]")));
await docRow("d1").click();
check("文書を動かした後は、次の文書もその組で開く", (await groupHas("リリースの手順の案").locator("[role=tab]", { hasText: "パネルの配置の比較" }).count()) === 1 && (await visible(".composer textarea")));
await page.click(".top [data-act=inbox]");
await row("a1").click();
check("承認待ちの詳細を開いても、文書は入れ替わらない", (await tab("パネルの配置の比較").count()) === 1 && (await sameGroup("進捗", "承認: #1589")));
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
// 前の配置: 文書のタブは残り、一覧のタブだけが外れる
await open("fresh&scene=docsplit");
await page.evaluate(() => {
  const kept = JSON.parse(localStorage.getItem("nd-mock-panels"));
  const group = kept.root.c.find((g) => g.tabs.some((t) => kept.panels[t].k === "docs"));
  kept.panels.oldList = { k: "docs", p: {} };
  group.tabs.unshift("oldList"); group.a = "oldList";
  delete kept.panels.p7; delete kept.docsel;
  kept.root.c[0].tabs = kept.root.c[0].tabs.filter((t) => t !== "p7");
  localStorage.setItem("nd-mock-panels", JSON.stringify(kept));
});
await page.goto(base);
check("前の配置の文書のタブは残り、一覧のタブだけが外れる", (await groups()) === 4 && (await tab("パネルの配置の比較").count()) === 1 && (await inner("文書").count()) === 0, JSON.stringify(await tabs()));

// 20. 文書: タブレットの幅
await page.setViewportSize({ width: 800, height: 1000 });
await open("fresh");
await ab("doclist").click();
await docRow("d1").click();
check("800 px はサイドバーの一覧と、右の組の文書のタブ", (await groups()) === 2 && (await docRow("d1").isVisible()) && (await visible("[data-part=docs-title]")));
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

await browser.close();
console.log(failed ? "NG" : "OK", failed, "errors", errors);
process.exit(failed || errors.length ? 1 : 0);
