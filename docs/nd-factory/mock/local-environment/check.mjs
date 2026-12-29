// ローカル検証環境のモックを確認する。使い方: node check.mjs http://127.0.0.1:8000/local-environment/index.html [写しを書くディレクトリ]
// 1 つでも外れれば終了コード 1 で終わる
/* global URL, console, document, process */
import { createRequire } from "node:module";

const { chromium } = createRequire(new URL("../../../../apps/web/package.json", import.meta.url))("@playwright/test");
const [, , base, shots] = process.argv;
const SCENES = ["running", "shared", "preparing", "stopped", "idle", "linked", "rested", "storage", "nospace", "failed", "offline", "none", "remote", "known", "helper", "cut", "leftover", "wsl"];
const PAGES = ["project", "machine"];

const browser = await chromium.launch();
const errors = [];
let failed = 0;
const check = (label, passed, detail = "") => {
  if (!passed) failed += 1;
  console.log(passed ? "OK" : "NG", label, passed ? "" : detail);
};
const newPage = async (width, height) => {
  const page = await browser.newPage({ viewport: { width, height } });
  page.setDefaultTimeout(5000);
  page.on("pageerror", (error) => errors.push(error.message));
  return page;
};

// 1. どの幅・配色・場面でも、横にはみ出さず、押せる部品は 44 px 以上
await Promise.all([[360, 740, "phone"], [390, 844, "phone"], [768, 1024, "pc"], [1280, 800, "pc"]].map(async ([width, height, view]) => {
  const page = await newPage(width, height);
  for (const at of PAGES) for (const color of ["light", "dark"]) for (const scene of SCENES) {
    await page.goto(`${base}?page=${at}&view=${view}&color=${color}&scene=${scene}`);
    const bad = await page.evaluate(() => {
      const shown = [...document.querySelectorAll("main *")].filter((el) => el.checkVisibility());
      const over = shown.filter((el) => !el.closest("pre") && el.getBoundingClientRect().right > document.documentElement.clientWidth + 1);
      const small = shown.filter((el) => el.matches("button, summary, input") && (el.getBoundingClientRect().width < 44 || el.getBoundingClientRect().height < 44));
      return [...over, ...small].map((el) => `${el.tagName}: ${el.textContent.slice(0, 30)}`);
    });
    const label = `${width}-${at}-${color}-${scene}`;
    check(`はみ出さず 44 px 以上 ${label}`, bad.length === 0, bad.slice(0, 3).join(" / "));
    if (shots) await page.screenshot({ path: `${shots}/${label}.webp`, fullPage: true });
  }
}));

// 2. どちらの幅でも、プロジェクトのカードと所有PC のページの両方に、状態・開く・止める・動かす・消すとメモリがあり、押すと変わる
const REASONS = { stopped: /^止めました。/, idle: /^1 時間使わなかったので、止めました。/, linked: /^最後のセッションが止まったので、止めました。/ };
for (const at of PAGES) for (const [view, width] of [["pc", 1280], ["phone", 390]]) {
  const where = `${at} ${view}`;
  const page = await newPage(width, 844);
  const card = page.getByRole("region", { name: "検証環境", exact: true });
  const press = (name) => card.getByRole("button", { name, exact: true }).click();
  const said = () => page.locator("#said").innerText();
  const state = () => card.locator("[data-label]").innerText();
  const dialogs = () => page.locator("dialog[open]").count();
  // メモリの行の次の要素が、そのボタンの並びであること
  const memoryBy = (name) => card.locator("[data-memory] + .acts").getByRole("button", { name, exact: true }).count();
  await page.goto(`${base}?page=${at}&view=${view}&scene=running`);
  check(`${where} 状態を文字で出す`, (await state()).includes("動作中"));
  check(`${where} 止めるのそばに使用中のメモリ`, (await memoryBy("止める")) === 1 && /メモリ [\d.]+ GB を使っています/.test(await card.innerText()));
  await press("アプリを開く");
  if (view === "pc") {
    await page.getByRole("button", { name: "この PC で動いている" }).click();
    // ダイアログの close は、押した後に遅れて届く
    await page.locator("#said:not([hidden])").waitFor();
    check(`${where} 同じ PC では localhost を開く`, (await said()).includes("http://shop.localhost:"), await said());
    await press("アプリを開く");
    check(`${where} 2 回目は聞かない`, (await dialogs()) === 0 && (await said()).includes("shop.localhost"));
  } else {
    check(`${where} 聞かずに、最初の道を出す`, (await dialogs()) === 0 && (await card.locator("[data-way=tailscale]").count()) === 1);
  }
  await press("止める");
  check(`${where} 止めるに確認を出さない`, (await dialogs()) === 0 && (await state()).includes("停止中"));
  check(`${where} 本人が止めたら、使わなかったとは出さない`, REASONS.stopped.test(await card.locator("[data-reason]").innerText()));
  check(`${where} 動かすのそばにメモリ`, (await memoryBy("動かす")) === 1);
  await press("動かす");
  check(`${where} 動かすと戻る`, (await state()).includes("動作中"));
  await press("消す");
  check(`${where} 消すときだけ確認を出す`, (await page.locator("dialog[open]").innerText()).includes("元に戻せません"));
  await page.locator("dialog[open]").getByRole("button", { name: "やめる" }).click();
  check(`${where} やめると消さない`, (await state()).includes("動作中"));
  await press("消す");
  await page.locator("dialog[open]").getByRole("button", { name: "消す", exact: true }).click();
  await card.locator("[data-label]").waitFor({ state: "detached" });
  check(`${where} 消すと、まだ無い状態に戻る`, (await card.getByRole("button", { name: "AI に作ってもらう" }).count()) === 1);
  const texts = [];
  for (const [scene, reason] of Object.entries(REASONS)) {
    await page.goto(`${base}?page=${at}&view=${view}&scene=${scene}`);
    const text = await card.locator("[data-reason]").innerText();
    texts.push(text);
    check(`${where} ${scene} の理由と、データが残ること`, reason.test(text) && text.includes("データは残っています"), text);
  }
  check(`${where} 3 つの理由は違う文`, new Set(texts).size === 3, texts.join(" / "));
  await page.close();
}

// セッションの停止に連れて止まるのは、最後のセッションのときだけ
for (const [view, width] of [["pc", 1280], ["phone", 390]]) {
  const page = await newPage(width, 844);
  for (const [scene, said, state] of [["running", "セッションを止めました。検証環境も止めました。", "停止中"], ["shared", "セッションを止めました。", "動作中"]]) {
    await page.goto(`${base}?view=${view}&scene=${scene}`);
    await page.getByRole("button", { name: "セッションを止める" }).click();
    const card = page.getByRole("region", { name: "検証環境", exact: true });
    check(`${view} ${scene} でセッションを止める`, (await page.locator("#said").innerText()) === said && (await card.locator("[data-label]").innerText()).includes(state) && (await page.locator("dialog[open]").count()) === 0);
  }
  await page.close();
}

// 3. 開けないときは押せず、理由と次にすることを出す
const page = await newPage(1280, 800);
for (const [scene, reason] of [["preparing", "組み立てています"], ["stopped", "動かす"], ["nospace", "あと 3 GB"], ["failed", "直して"], ["offline", "つながると操作できます"]]) {
  await page.goto(`${base}?scene=${scene}`);
  check(`${scene} では開けず、理由を出す`, (await page.getByRole("button", { name: "アプリを開く" }).isDisabled()) && (await page.locator("main").innerText()).includes(reason));
}
await page.goto(`${base}?scene=nospace`);
check("空きが足りないときは動かせない", await page.getByRole("button", { name: "動かす", exact: true }).isDisabled());

// 4. ほかの端末から開く道。決めた順に 1 つずつ進み、開けた道を覚えて次から先に出す
const LEDGER = /公開の台帳に載ります/;
for (const at of PAGES) for (const [view, width, ids] of [["pc", 1280, ["ssh", "tailscale", "enable", "install"]], ["phone", 390, ["tailscale", "app", "install"]]]) {
  const where = `${at} ${view}`;
  const page = await newPage(width, 844);
  const card = page.getByRole("region", { name: "検証環境", exact: true });
  const way = card.getByRole("region", { name: "開く道" });
  const press = (name) => card.getByRole("button", { name, exact: true }).click();
  const said = () => page.locator("#said").innerText();
  const url = (scene) => `${base}?page=${at}&view=${view}&scene=${scene}`;
  await page.goto(url("remote"));
  const seen = [];
  for (const id of ids) {
    seen.push(await way.getAttribute("data-way"));
    const text = await way.innerText();
    if (id === "tailscale" || id === "install") check(`${where} ${id} では、PC の名前が公開されることを先に出す`, LEDGER.test(text));
    if (id === "enable") check(`${where} SSH を有効にする前に、入れる口が増えることを出す`, text.includes("口が増えます"));
    await press("開けなかった・使えない");
  }
  check(`${where} 開けなければ、決めた順に次の道へ進む`, seen.join() === ids.join(), seen.join());
  check(`${where} どの道でも開けなければ、代わりにできることを出す`, (await way.innerText()).includes("この端末からは開けません"));
  await press("最初の道から試す");
  check(`${where} 最初の道に戻れる`, (await way.getAttribute("data-way")) === ids[0]);
  await press("開けなかった・使えない");
  if (view === "pc") {
    await press("両方に入っているので、開く");
    check(`${where} 2 つ目の道で開く`, (await said()).includes(".ts.net:"), await said());
    await press("アプリを開く");
    check(`${where} 覚えた Tailscale の道は、次から押すだけで開く`, (await way.count()) === 0 && (await said()).includes(".ts.net:"));
    // SSH の道。宛先を検査し、ポートを替えられる
    await page.goto(url("remote"));
    await page.getByLabel("宛先").fill("-oProxyCommand=x");
    check(`${where} 「-」で始まる宛先は、コマンドに入れない`, (await page.getByRole("alert").isVisible()) && !(await page.locator("#command").innerText()).includes("ProxyCommand"));
    await page.getByLabel("宛先").fill("taro@macbook.local");
    check(`${where} 宛先を入れると、コマンドに入る`, (await page.locator("#command").innerText()).endsWith(" taro@macbook.local"));
    await press("「Address already in use」と出た");
    check(`${where} 使われているポートを替える`, (await page.locator("#command").innerText()).includes("127.0.0.1:28081:127.0.0.1:18081"));
    check(`${where} 補助プログラムを入れられない人も、コマンドで開けると出す`, (await way.textContent()).includes("会社の決まりで入れられなくても"));
    await press("つながったので、開く");
    check(`${where} 替えたポートで開く`, (await said()).includes("http://shop.localhost:28081"), await said());
    await press("アプリを開く");
    check(`${where} SSH の道を、次から先に出す`, (await way.getAttribute("data-way")) === "ssh" && (await way.innerText()).includes("前にこの端末で開けた道"));
    await page.goto(url("remote"));
    await page.getByLabel("宛先").fill("taro@macbook.local");
    await press("「ssh が見つからない」と出た（Windows）");
    const viaWsl = await page.locator("#command").innerText();
    check(`${where} ssh が無ければ、Windows の番号を調べてから WSL を通すコマンドに替える`, /^if \(Get-NetTCPConnection .*-LocalPort 18081 .*wsl -e ssh .* taro@macbook\.local \}$/.test(viaWsl), viaWsl);
    check(`${where} WSL の側の鍵を使うことを出す`, (await card.locator("[data-wsl]").innerText()).includes("WSL の中のものを使います"));
    await press("「Address already in use」と出た");
    check(`${where} WSL を通すコマンドも、ポートを替える`, /-LocalPort 28081 .*127\.0\.0\.1:28081:127\.0\.0\.1:18081/.test(await page.locator("#command").innerText()));
    await card.getByText("WSL が無い・").click();
    await press("足したので、ふつうのコマンドに戻す");
    check(`${where} OpenSSH を足したら、ふつうのコマンドに戻る`, (await page.locator("#command").innerText()).startsWith("ssh "));
    await page.goto(url("helper"));
    await press("アプリを開く");
    check(`${where} 補助プログラムがあれば、押すだけで開く`, (await way.count()) === 0 && (await said()).includes("http://shop.localhost:"));
    await page.goto(url("known"));
    await press("アプリを開く");
    check(`${where} 前に開けた SSH の道が先に出る`, (await way.getAttribute("data-way")) === "ssh");
    await press("開けなかった・使えない");
    check(`${where} 覚えた道で開けなければ、残りの道へ進む`, (await way.getAttribute("data-way")) === "tailscale");
  } else {
    await press("つながったので、開く");
    await press("アプリを開く");
    check(`${where} 2 つ目の道で開き、次から先に出す`, (await way.getAttribute("data-way")) === "app" && (await way.innerText()).includes("前にこの端末で開けた道"));
    await page.goto(url("known"));
    await press("アプリを開く");
    check(`${where} 前に開けた Tailscale の道で、押すだけで開く`, (await way.count()) === 0 && (await said()).includes(".ts.net:"), await said());
  }
  await page.goto(url("cut"));
  check(`${where} 転送が切れたら、理由を出し、アプリは開き直せる`, (await card.locator("[data-cut]").innerText()).includes("転送が切れました") && (await card.getByRole("button", { name: "アプリを開く" }).isEnabled()));
  await page.goto(url("leftover"));
  check(`${where} 止まった後に、残った転送の終わらせ方を出す`, (await card.locator("[data-left]").innerText()).includes(view === "pc" ? "Ctrl+C" : "アプリで止めて") && (await card.getByRole("button", { name: "アプリを開く" }).isDisabled()));
  await page.close();
}

await browser.close();
if (errors.length > 0) failed += 1;
console.log(failed === 0 ? "OK" : "NG", failed, "errors", JSON.stringify(errors));
process.exit(failed === 0 ? 0 : 1);
