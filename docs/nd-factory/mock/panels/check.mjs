// パネルの配置のモックを確かめる。使い方: node check.mjs http://127.0.0.1:8000/panels/index.html
// 写しは shots/ に書く（Git には入れない）。1 つでも外れれば終了コード 1 で終わる
/* global URL, console, document, process */
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const { chromium } = createRequire(new URL("../../../../apps/web/package.json", import.meta.url))("@playwright/test");
const SHOTS = fileURLToPath(new URL("shots/", import.meta.url));
const base = process.argv[2];
const SCENES = ["initial", "two", "inbox", "settings", "doc", "terminal", "workspace", "search", "folded"];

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

// 8. 会話を見たまま、問い合わせ・設定・共有文書を開く
await open("fresh");
await page.click("[data-act=inbox]");
check("ベルで問い合わせを開いても会話が見えている", (await visible("text=承認: #1589 パネルの配置の設計")) && (await visible(".composer textarea")));
check("URL は問い合わせを指す", (await url()) === "/approvals", await url());
await page.click(".top [data-act=settings]");
check("設定は会話の組のタブで開く（#1679）", (await groupWith("設定").locator("[role=tab]", { hasText: "nd-factory: パネルの設計" }).count()) === 1 && (await visible("[data-setting=machines]")));
check("設定は上に探す欄、左に分類、右に項目", (await visible("[aria-label=設定を探す]")) && (await visible("nav[aria-label=設定の分類]")) && (await visible("[data-part=setting-items]")));
await page.click("[data-setting=machines]");
check("設定の項目は URL に出る", (await url()) === "/me?item=machines", await url());
await tab("nd-factory: パネルの設計").click();
await page.click(".msg [data-doc=d1]");
check("会話の共有文書の URL を押すと、会話の横のパネルで開く", (await tab("パネルの配置の比較").count()) === 1 && (await visible(".composer textarea")));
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
check("ベルで問い合わせだけを出す", await visible("[data-single=inbox]"));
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

await browser.close();
console.log(failed ? "NG" : "OK", failed, "errors", errors);
process.exit(failed || errors.length ? 1 : 0);
