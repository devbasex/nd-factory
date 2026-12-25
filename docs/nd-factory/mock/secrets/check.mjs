// シークレットのページのモックを確かめる。使い方: node check.mjs http://127.0.0.1:8000/secrets/index.html [写しを書くディレクトリ]
// 1 つでも外れれば終了コード 1 で終わる
/* global URL, console, document, process, window */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const fromWeb = createRequire(new URL("../../../../apps/web/package.json", import.meta.url));
const { chromium } = fromWeb("@playwright/test");
const { default: AxeBuilder } = fromWeb("@axe-core/playwright");
const [, , base, shots] = process.argv;
const SCENES = ["list", "detail", "replace", "projects", "pick", "form", "free", "aws", "aws-detail", "failed", "conflict", "unread", "offline", "lost", "member", "empty", "list&holder=project", "form&holder=project", "replace&holder=project"];

const browser = await chromium.launch();
const errors = [];
let failed = 0;
const check = (label, passed, detail = "") => {
  if (!passed) failed += 1;
  console.log(passed ? "OK" : "NG", label, passed ? "" : detail);
};
const newPage = async (width, height) => {
  const page = await (await browser.newContext({ viewport: { width, height } })).newPage();
  page.setDefaultTimeout(5000);
  page.on("pageerror", (error) => errors.push(error.message));
  return page;
};

// 1. どの幅・配色・言語・場面でも、横にはみ出さず、押す所が 44 px 以上で、axe の違反が無い。選ぶ行は高さと左端がそろう
await Promise.all([[390, 844], [800, 1024], [1280, 800]].map(async ([width, height]) => {
  const page = await newPage(width, height);
  for (const color of ["light", "dark"]) for (const lang of ["ja", "en"]) for (const scene of SCENES) {
    const label = `${width} ${color} ${lang} ${scene}`;
    await page.goto(`${base}?color=${color}&lang=${lang}&scene=${scene}`);
    if (shots) await page.screenshot({ path: `${shots}/${label.replaceAll(" ", "-")}.png`, fullPage: true });
    // 畳んだ所も開いて測る
    await page.evaluate(() => document.querySelectorAll("details").forEach((el) => { el.open = true; }));
    const found = await page.evaluate(() => {
      const shown = [...document.querySelectorAll("main, main *")].filter((el) => el.checkVisibility());
      return {
        over: shown.filter((el) => el.getBoundingClientRect().right > document.documentElement.clientWidth + 1).map((el) => el.textContent.slice(0, 30)),
        small: shown.filter((el) => el.matches("button, select, summary, label.check, textarea, input:not([type=checkbox])") && el.getBoundingClientRect().height < 44).map((el) => el.outerHTML.slice(0, 60)),
        rows: [...document.querySelectorAll(".pick button")].map((el) => ({ height: el.getBoundingClientRect().height, left: el.getBoundingClientRect().left, cut: [...el.children].some((c) => c.scrollWidth > c.clientWidth) ? el.textContent : null })),
      };
    });
    check(`はみ出さない ${label}`, found.over.length === 0, found.over.slice(0, 3).join(" / "));
    check(`押す所が 44 px 以上 ${label}`, found.small.length === 0, found.small.slice(0, 3).join(" / "));
    if (scene === "pick") {
      check(`選ぶ行の高さと左端がそろい、文が切れない ${label}`, new Set(found.rows.map((r) => r.height)).size === 1 && new Set(found.rows.map((r) => r.left)).size <= (width === 390 ? 1 : 2) && found.rows.every((r) => r.cut === null), JSON.stringify(found.rows.filter((r) => r.cut !== null)));
    }
    const { violations } = await new AxeBuilder({ page }).include("main").analyze();
    check(`axe ${label}`, violations.length === 0, violations.map((v) => `${v.id}: ${v.nodes[0].html.slice(0, 100)}`).join(" / "));
  }
}));

// 2. ツールの一覧が、登録の一覧の正本と同じで、登録できるものはどれも日本語と英語の用途の文を持つ
const page = await newPage(390, 844);
const open = (query) => page.goto(`${base}?${query}`);
const text = () => page.locator("main").innerText();
const source = JSON.parse(readFileSync(new URL("../../../../packages/contracts/data/secret-tools.json", import.meta.url), "utf8"));
await open("scene=list");
const tools = await page.evaluate(() => window.TOOLS);
const shape = ({ id, group, names, kind }) => JSON.stringify([id, group, names, kind]);
check("ツールが正本と同じ", JSON.stringify(tools.map(shape)) === JSON.stringify(source.map(shape)));
check("渡すときの初期値が正本と同じ", tools.every((tool, i) => source[i].names === undefined || tool.always === (source[i].delivery === "always")));
check("どのツールにも日本語と英語の用途がある", tools.every((tool) => tool.names === undefined || (tool.use.length === 2 && tool.use.every((use) => use !== "") && tool.labels.length === tool.names.length)));

// 押す・入れるを 1 手ずつ数える（fewer-actions.md の「数え方」）。一覧に着くまでの 2 手（人のマーク・「シークレット」）を先に足す
let hands = 0;
const start = async (query) => { await open(query); hands = 2; };
const press = async (target) => { await target.click(); hands += 1; };
const fill = async (target, value) => { await target.fill(value); hands += 1; };
const byName = (name) => page.locator("main").getByRole("button", { name, exact: true });
const box = (name) => page.getByRole("checkbox", { name, exact: true });
const secret = (name) => page.locator(`[data-secret="${name}"]`);
const steps = (label, want) => check(`${label}: ${hands} 手（設計は ${want} 手）`, hands === want);
const result = (where) => page.locator(`[data-result="${where}"]`);
const focused = (target) => target.evaluate((el) => el === document.activeElement);

// 3. 値の入れ替え。一覧から直に開き、空では押せず、終わると欄が消え、値が残らない
await start("scene=list");
await press(byName("OPENAI_API_KEY の値を入れ替える"));
check("値の欄にフォーカスがある", await focused(page.locator("#text")));
check("空では入れ替えられない", await byName("入れ替える").isDisabled());
await fill(page.locator("#text"), "example-secret-value");
check("値が HTML に出ない", !(await page.content()).includes("example-secret-value"));
await press(byName("入れ替える"));
await result("value").waitFor();
check("入れ替えた時刻が変わり、欄が消える", (await text()).includes("最後に入れ替えた日時: 2026-12-24 10:15") && (await page.locator("#text").count()) === 0);
check("値の入れ替えに「元に戻す」を出さない", (await byName("元に戻す").count()) === 0);
steps("値を替える", 5);

// 4. 渡すプロジェクト。押すとすぐ保存し、その場に結果と「元に戻す」が出る。全体の「保存」は無い
await start("scene=list");
await press(secret("OPENAI_API_KEY").locator("[data-open]"));
check("詳細に全体の「保存」が無い", (await byName("保存").count()) === 0);
await press(box("acme-api"));
await result("projects").waitFor();
check("足した結果をその場に出す", (await result("projects").innerText()).includes("acme-api へ渡すようにしました"));
steps("渡すプロジェクトを足す", 4);
await byName("元に戻す").click();
await page.getByText("元に戻しました").waitFor();
check("元に戻すと外れ、押した所へフォーカスが戻る", !(await box("acme-api").isChecked()) && (await focused(box("acme-api"))));
check("元に戻しても渡った分は残ると書く", (await text()).includes("この間に開始したセッションがあれば"));
// 続けて押した分は、どちらも保存する
await box("acme-api").click();
await box("acme-docs").click();
await page.getByText("acme-docs へ渡すようにしました").waitFor();
check("続けて押した分を落とさない", (await secret("OPENAI_API_KEY").locator("[data-open]").innerText()).includes("acme-web・acme-api・acme-docs"));

// 5. ツールを選んだ登録。用途が初めから入り、そのまま登録できる
await start("scene=list");
await press(byName("シークレットを登録"));
check("登録はツールを選ぶ所から始まる", (await page.locator("[data-form]").count()) === 0 && (await page.locator(".pick button").count()) > 0);
check("登録しないものは畳む", !(await page.locator('[data-tool="github"]').isVisible()));
await press(page.locator('[data-tool="slack"]'));
check("用途に文が入っている", (await page.locator("#use").inputValue()) === "Slack への投稿と、チャンネルの読み取り");
await fill(page.locator("#value-0"), "example-secret-value");
await press(box("acme-web"));
check("登録のボタンが、どの欄よりも後にある", await page.evaluate(() => {
  const go = document.querySelector('[data-do="register"]').getBoundingClientRect().top;
  return [...document.querySelectorAll("[data-form] input, [data-form] textarea, [data-form] details")].filter((el) => el.checkVisibility({ contentVisibilityAuto: true })).every((el) => el.getBoundingClientRect().top < go);
}));
await press(byName("登録"));
check("用途が一覧に載る", (await secret("SLACK_BOT_TOKEN").innerText()).includes("Slack への投稿と、チャンネルの読み取り"));
check("空の値は登録しない", (await secret("SLACK_TEAM_ID").count()) === 0);
steps("ツールで登録する（プロジェクトを 1 つ選ぶ）", 7);

// 6. 自由入力。当てはまるツールが無ければ、入れた語を名前に引き継ぎ、用途が空なら登録しない
await start("scene=list");
await press(byName("シークレットを登録"));
await fill(page.locator("#query"), "ACME_API_KEY");
check("入れた語を名前に引き継ぐ", (await page.locator("#name").inputValue()) === "ACME_API_KEY");
await fill(page.locator("#value-0"), "example-secret-value");
await press(box("acme-api"));
await byName("登録").click();
check("用途が空なら登録せず、理由を出す", (await text()).includes("何のキーかを書いてください"));
await page.locator("#use").fill("sk-example を使う");
await byName("登録").click();
check("用途に値の形の文字があれば登録しない", (await text()).includes("値そのもののような文字"));
await fill(page.locator("#use"), "社内の在庫 API");
await press(byName("登録"));
check("自由入力で登録できる", (await secret("ACME_API_KEY").count()) === 1);
steps("自由入力で登録する（プロジェクトを 1 つ選ぶ）", 8);

// 7. 登録済みの名前は、値を書かせずに入れ替えへ案内する。検索は登録しないものにも当たる
await open("scene=pick");
await page.locator('[data-tool="openai"]').click();
check("登録済みなら入れ替えへ案内する", (await page.locator("[data-taken]").count()) === 1 && (await byName("登録").isDisabled()));
await open("scene=pick");
await page.locator("#query").fill("github");
check("検索は登録しないものにも当たる", await page.locator('[data-tool="github"]').isVisible());

// 8. 用途の無いもの。名前からツールが分かれば案を 1 手で保存できる
await start("scene=list");
await press(secret("GOOGLE_APPLICATION_CREDENTIALS").locator("[data-open]"));
await press(byName("この文を保存"));
await result("use").waitFor();
check("案を保存すると未入力の印が消える", !(await secret("GOOGLE_APPLICATION_CREDENTIALS").innerText()).includes("用途が未入力"));
steps("用途の案を保存する", 4);

// 9. 用途を直す・渡すとき・削除・渡し方
await start("scene=list");
await press(secret("OPENAI_API_KEY").locator("[data-open]"));
await press(byName("直す"));
await fill(page.locator("#text"), "検証用");
await press(byName("保存"));
await result("use").waitFor();
steps("用途を直す", 6);
await start("scene=list");
await press(secret("OPENAI_API_KEY").locator("[data-open]"));
await press(box("いつも渡す"));
await result("when").waitFor();
steps("渡すときを変える", 4);
await start("scene=list");
await press(secret("OPENAI_API_KEY").locator("[data-open]"));
await press(byName("削除"));
await press(page.getByRole("dialog").getByRole("button", { name: "削除" }));
check("削除は確認してから行う", (await secret("OPENAI_API_KEY").count()) === 0);
steps("削除する", 5);
await start("scene=list");
await press(byName("OPENAI_API_KEY の値を入れ替える"));
await press(page.getByText("渡し方も変える"));
await page.locator("#kind").selectOption("file");
hands += 1;
await fill(page.locator("#text"), "example\nsecret");
await press(byName("入れ替える"));
await result("value").waitFor();
steps("渡し方を変える", 7);

// 10. 失敗と重なり。前の値へ戻し、もう一度押せる。重なったときは自動で送り直さず、値の欄は残す
await open("scene=failed");
await box("acme-api").click();
await page.getByRole("alert").waitFor();
check("失敗したら前の値へ戻す", !(await box("acme-api").isChecked()));
await byName("もう一度").click();
await page.getByText("acme-api へ渡すようにしました").waitFor();
check("もう一度で保存できる", await box("acme-api").isChecked());
await open("scene=conflict");
await box("acme-api").click();
await page.getByRole("alert").waitFor();
check("重なったら今の状態を出し、送り直さない", !(await box("acme-api").isChecked()) && (await box("acme-docs").isChecked()));
await open("scene=conflict");
await byName("値を入れ替える").click();
await page.locator("#text").fill("example-secret-value");
await byName("入れ替える").click();
await page.getByRole("alert").waitFor();
check("重なっても入れた値を残す", (await page.locator("#text").inputValue()) === "example-secret-value");

// 11. 読めない・オフライン・書けない人・プロジェクトの置き場
await open("scene=unread");
check("読めなければ、もう一度を出す", await byName("もう一度").isVisible());
await open("scene=offline");
check("オフラインで開いたら、一覧も登録も出さない", (await page.locator("[data-secret]").count()) === 0 && (await byName("シークレットを登録").count()) === 0);
await open("scene=lost");
check("切れたら読めるが、変えられない", (await page.locator("[data-secret]").count()) === 4 && (await page.locator("main input:enabled").count()) === 0 && (await byName("値を入れ替える").isDisabled()));
await open("scene=member&holder=team");
check("書けない人には読む所だけを出す", (await page.locator("main input:enabled").count()) === 0 && (await byName("値を入れ替える").count()) === 0 && (await byName("シークレットを登録").count()) === 0);
await open("scene=detail&holder=project");
check("プロジェクトの置き場では、渡すプロジェクトを選ばせない", (await box("acme-api").count()) === 0 && (await text()).includes("このプロジェクトだけに渡します"));

// 12. キーボードだけで一覧を開き、プロジェクトを変えられる
await open("scene=list");
await secret("OPENAI_API_KEY").locator("[data-open]").focus();
await page.keyboard.press("Enter");
await box("acme-api").focus();
await page.keyboard.press("Space");
await result("projects").waitFor();
check("キーボードで変え、フォーカスが残る", await focused(box("acme-api")));

// 13. 値の無いシークレット。プロジェクトの置き場でだけ、値を空にして名前だけを登録でき、後から値を入れられる
await start("scene=list&holder=project");
await press(byName("シークレットを登録"));
await press(page.locator('[data-tool="npm"]'));
await press(byName("登録"));
check("名前だけを登録すると、値が未登録と出る", (await secret("NPM_TOKEN").innerText()).includes("値が未登録"));
steps("ツールの名前だけを登録する", 5);
await start("scene=list&holder=project");
await press(byName("シークレットを登録"));
await fill(page.locator("#query"), "ACME_API_KEY");
await fill(page.locator("#use"), "社内の在庫 API");
await press(byName("登録"));
check("自由入力でも名前だけを登録できる", (await secret("ACME_API_KEY").innerText()).includes("値が未登録"));
steps("自由入力で名前だけを登録する", 6);
await start("scene=list&holder=project");
await press(byName("DATABASE_URL の値を入れる"));
check("前の値が無ければ、戻せないと書かない", !(await text()).includes("前の値には戻せません"));
await fill(page.locator("#text"), "example-secret-value");
await press(byName("登録"));
await result("value").waitFor();
check("値を入れると、未登録の印が消える", !(await secret("DATABASE_URL").innerText()).includes("値が未登録"));
steps("値の無いものに値を入れる", 5);
await open("scene=form&holder=project");
await box("SLACK_TEAM_ID も登録する").uncheck();
await page.locator("#value-0").fill("example-secret-value");
await byName("登録").click();
check("外した値は登録せず、空の値は名前だけを登録する", (await secret("SLACK_TEAM_ID").count()) === 0 && (await secret("SLACK_CHANNEL_ID").innerText()).includes("値が未登録") && !(await secret("SLACK_BOT_TOKEN").innerText()).includes("値が未登録"));
await open("scene=form");
await box("acme-web").check();
await byName("登録").click();
check("ほかの置き場では、値が空なら登録しない", (await text()).includes("値を入れてください"));

// 14. AWS は、開始 URL とリージョンの 2 つで登録し、登録の後に 1 つずつ直す。設定ファイルを貼る欄は後ろのボタンで開く
await open("scene=aws");
check("AWS の登録に 2 つの欄を出す", (await page.getByLabel("開始 URL（start URL）").count()) === 1 && (await page.getByLabel("SSO のリージョン").count()) === 1 && (await page.locator("[data-form] #value-0").getAttribute("type")) === "password");
await box("acme-web").check();
await page.locator("#value-0").fill("http://acme.awsapps.example/start");
await page.locator("#value-1").fill("Oregon");
await byName("登録").click();
check("形が外れていれば、登録せずに欄の下に理由を出す", (await page.locator("#value-0-error").innerText()).includes("https://") && (await page.locator("#value-1-error").innerText()).includes("us-west-2"));
await byName("設定ファイルを貼る").click();
check("設定ファイルを貼る欄に替わる", (await page.locator("textarea#value-0").count()) === 1);
await byName("開始 URL とリージョンを入力").click();
await page.locator("#value-0").fill("https://acme.awsapps.example/start");
await page.locator("#value-1").fill("us-east-1");
await byName("登録").click();
await secret("AWS_CONFIG_FILE").locator("[data-open]").click();
await byName("リージョンを直す").click();
check("リージョンは今の値から直す", (await page.locator("#text").inputValue()) === "us-east-1");
await page.locator("#text").fill("us-west-2");
await byName("保存").click();
await result("region").waitFor();
await page.getByText("SSO のリージョンを変更しました").waitFor();
check("リージョンに「元に戻す」を出す", (await byName("元に戻す").count()) === 1);
await byName("開始 URL を直す").click();
check("今の開始 URL は出さない", (await page.locator("#text").inputValue()) === "");
await page.locator("#text").fill("https://acme.awsapps.example/start");
await byName("保存").click();
await page.getByText("開始 URL を変更しました").waitFor();
check("開始 URL に「元に戻す」を出さない", (await byName("元に戻す").count()) === 0);

await browser.close();
if (errors.length > 0) failed += 1;
console.log(failed === 0 ? "OK" : "NG", failed, "errors", JSON.stringify(errors));
process.exit(failed === 0 ? 0 : 1);
