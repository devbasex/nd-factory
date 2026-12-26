import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { listOf, type LocalWorld, newWorld, pushLines, serveLocal, sessionRow, urlOf } from "./support/local-server.ts";
import { overflowingLabels, smallTargets } from "./support/measure.ts";
import { createRuntimeRig, type RuntimeRig } from "./support/nd-runtime.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// オンボーディングの要件の案のカードと「作り始める」（#1814。docs/nd-factory/onboarding.md の「要件の案を見せて決める」「作り始める」）。
// 案と、Issue とセッションの作成は、本物の nd ランタイムのコマンドを、偽の gh と偽の API で動かす。AI の代わりに、案内の決まりのとおりにコマンドを打つ

type Row = Record<string, unknown>;
const id = (prefix: string, tail: string) => `${prefix}_01935b4e-7c2a-7d10-8f3e-00000000${tail}`;
const [PROJECT, MACHINE, STARTED, SESSION] = [id("prj", "a103"), id("mch", "e201"), id("ses", "e901"), id("ses", "e421")];
const REPOSITORY = "acme-user/my-game";
const ISSUE = `https://github.com/${REPOSITORY}/issues/1`;
const BODY = "## 作るもの\n\n岩をよけるゲーム\n\n## 遊び方\n\nぶつかるまで続ける\n\n## 最初に作る範囲\n\n- 主役が動く\n- 点数を出す\n\n## 後で足すもの\n\n- 音を付ける\n";

/** 偽の gh。リポジトリは作れたことにし、作った Issue の引数と文を `issues` へ 1 行ずつ残す */
const FAKE_GH = (dir: string) => `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const file = ${JSON.stringify(join(dir, "issues"))};
if (args[0] === "issue") {
  fs.appendFileSync(file, JSON.stringify({ title: args[args.indexOf("--title") + 1], text: fs.readFileSync(0, "utf8") }) + "\\n");
  console.log(${JSON.stringify(ISSUE)});
} else if (args[0] !== "repo") { console.error("gh: Not Found (HTTP 404)"); process.exit(1); }
`;

type Talk = { dir: string; file: string; onboarding: (args: readonly string[], input?: string) => Promise<{ out: string; json: Row }>; started: Row[]; close: () => Promise<void> };

/** ミッションのセッションのコンテナの中で、聞き取りを済ませた所。主役の見た目は「おまかせ」 */
async function openTalk(): Promise<Talk> {
  const dir = await mkdtemp(join(tmpdir(), "nd-onboarding-start-"));
  const started: Row[] = [];
  const api = createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on("data", (part: Buffer) => parts.push(part));
    req.on("end", () => {
      const items = JSON.parse(Buffer.concat(parts).toString("utf8")) as Row[];
      const allowed = req.url === "/v1/session_containers/create" && req.headers.authorization === "Bearer example-proof";
      if (allowed) started.push(...items);
      res.writeHead(allowed ? 200 : 404, { "content-type": "application/json" }).end(JSON.stringify(items.map(() => ({ ok: true, item: { session_id: STARTED, state: "preparing" } }))));
    });
  });
  api.listen(0, "127.0.0.1");
  await once(api, "listening");
  const rig: RuntimeRig = await createRuntimeRig({ sessions: [SESSION] });
  await mkdir(join(dir, "mission"));
  await writeFile(join(dir, "mission", "api"), `http://127.0.0.1:${(api.address() as AddressInfo).port}`);
  await writeFile(join(dir, "mission", "header"), "Authorization: Bearer example-proof\n");
  await writeFile(join(dir, "gh"), FAKE_GH(dir), { mode: 0o755 });
  await writeFile(join(dir, "issues"), "");
  await writeFile(join(dir, "theme.md"), "---\nid: thm_1\nstatus: active\n---\n\n# 岩をよけるゲーム\n\n## 渡したもの\n");
  const file = join(dir, "requirements.md");
  const onboarding: Talk["onboarding"] = async (args, input = "") => {
    const { code, out, err } = await rig.runInSession(SESSION, ["onboarding", ...args], input, { PATH: `${dir}:${process.env["PATH"]}`, ND_SECRETS: dir });
    expect({ code, err }).toEqual({ code: 0, err: "" });
    return { out, json: JSON.parse(out) as Row };
  };
  await onboarding(["start", dir, "browser-game"]);
  await onboarding(["repository", file, REPOSITORY]);
  const answers = Object.fromEntries(["play", "look", "control", "goal", "save", "share"].map((q) => [q, { text: q === "look" ? "動物を主役にする" : `自分で選んだ ${q}`, ai: q === "look" }]));
  await onboarding(["answer", file], JSON.stringify({ answers }));
  await onboarding(["finish", file, "none"], "{}");
  return {
    dir,
    file,
    onboarding,
    started,
    close: async () => {
      api.closeAllConnections();
      api.close();
      await rig.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

/** AI が打ったコマンドと、その結果の 2 行 */
const drafted = (n: number, out: string): string[] => [
  JSON.stringify({ type: "assistant", uuid: `a-${n}`, timestamp: `2026-12-26T00:00:0${n}.000Z`, message: { id: `msg-${n}`, role: "assistant", model: "example-model", content: [{ type: "tool_use", id: `toolu_draft_${n}`, name: "Bash", input: { command: "onboarding draft" } }] } }),
  JSON.stringify({ type: "user", uuid: `r-${n}`, timestamp: `2026-12-26T00:00:0${n}.500Z`, message: { role: "user", content: [{ type: "tool_result", tool_use_id: `toolu_draft_${n}`, content: out }] } }),
];
const said = (n: number, text: string): string => JSON.stringify({ type: "user", uuid: `h-${n}`, timestamp: `2026-12-26T00:00:0${n}.800Z`, message: { role: "user", content: text } });

async function open(page: Page, lines: readonly string[]): Promise<LocalWorld> {
  const world = newWorld({ session: sessionRow() });
  world.replies["local_inputs.create"] = { ok: true, item: { input_id: id("inp", "1814") } };
  world.replies["local_inputs.list"] = listOf([]);
  pushLines(world, lines);
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, urlOf());
  return world;
}

const card = (page: Page) => page.locator(".nd-requirements-card");
const sent = (world: LocalWorld): string[] => world.calls.filter((c) => c.name === "local_inputs.create").map((c) => (c.item as { answers: string[] }).answers[0] ?? "");

for (const [width, viewport] of [["PC", { width: 1280, height: 800 }], ["スマートフォン", { width: 390, height: 844 }]] as const) {
  test.describe(width, () => {
    test.use({ viewport });

    test("要件の案を直して「作り始める」を押すと、直した文のまま Issue ができ、計画に入れるよう頼む文でセッションが始まる", async ({ page }) => {
      // nd ランタイムの子プロセスを何度も起こすので、既定の 30 秒より長く待つ
      test.setTimeout(90_000);
      const talk = await openTalk();
      try {
        const world = await open(page, drafted(1, (await talk.onboarding(["draft", talk.file], BODY)).out));
        // 「AI が決めたこと」には、おまかせにしたものだけが出て、自分で選んだ答えは出ない
        const decided = card(page).locator('[data-part="ai-decided"]');
        await expect(decided.getByRole("listitem")).toHaveText([/動物を主役にする/]);
        await expect(card(page)).not.toContainText("自分で選んだ");
        // 横にはみ出さず、指で押せる大きさがある
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
        expect(await card(page).evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
        expect(await overflowingLabels(page)).toEqual([]);
        expect(await smallTargets(page)).toEqual([]);

        await card(page).getByLabel("作るもの").fill("ねこが岩をよけるゲーム");
        await card(page).getByLabel("最初に作る範囲 1").fill("ねこが左右に動く");
        await card(page).getByRole("button", { name: "後にする: 点数を出す" }).click();
        await card(page).getByRole("button", { name: "作り始める" }).click();
        await expect(page.getByRole("dialog")).toHaveCount(0);
        await expect.poll(() => sent(world)).toHaveLength(1);

        const [message = ""] = sent(world);
        expect((await talk.onboarding(["issue", talk.file], message)).json).toEqual({ state: "created", url: ISSUE });
        const issues = (await readFile(join(talk.dir, "issues"), "utf8")).trim().split("\n").map((line) => JSON.parse(line) as { title: string; text: string });
        expect(issues).toEqual([{ title: "ねこが岩をよけるゲーム", text: expect.stringContaining("## 受け入れ条件\n\n- [ ] ねこが左右に動く\n\n## 後で足すもの\n\n- 音を付ける\n- 点数を出す\n") }]);
        expect(await readFile(talk.file, "utf8")).toContain("state: decided");
        expect(await readFile(join(talk.dir, "theme.md"), "utf8")).toContain(ISSUE);

        expect((await talk.onboarding(["session", talk.file, PROJECT, MACHINE])).json).toMatchObject({ state: "preparing", session_id: STARTED });
        expect(talk.started).toEqual([expect.objectContaining({ project_id: PROJECT, machine_id: MACHINE, repository: REPOSITORY, first_message: expect.stringContaining(`Issue #1（${ISSUE}）を小さな Issue に分け、計画に入れて始めてください`) })]);

        // 送った文が会話に載ると、案はもう直せない
        pushLines(world, [said(2, message)]);
        await expect(card(page)).toHaveAttribute("data-state", "answered", { timeout: 15_000 });
        await expect(card(page).getByRole("button", { name: "作り始める" })).toHaveCount(0);
      } finally {
        await talk.close();
      }
    });

    test("「もう少し話す」で、直した文と直したいことを送り、AI が作り直した案だけを直せる", async ({ page }) => {
      const draft = (what: string) =>
        JSON.stringify({ card: "onboarding_requirements", headings: { what: "作るもの", usage: "遊び方", first: "最初に作る範囲", later: "後で足すもの" }, body: { what, usage: "", first: ["動く"], later: [] }, ai_decided: [], repository: null });
      const world = await open(page, drafted(1, draft("岩をよけるゲーム")));
      await card(page).getByLabel("作るもの").fill("星を集めるゲーム");
      await card(page).getByRole("button", { name: "もう少し話す" }).click();
      await card(page).getByLabel("直したいこと").fill("敵も出したい");
      await card(page).getByRole("button", { name: "送信" }).click();
      await expect.poll(() => sent(world)).toEqual([expect.stringMatching(/^要件の案を直してください。\n敵も出したい\n\n## 作るもの\n\n星を集めるゲーム\n/)]);
      pushLines(world, [said(2, sent(world)[0] ?? ""), ...drafted(3, draft("星を集めて敵をよけるゲーム"))]);
      await expect(card(page)).toHaveCount(2, { timeout: 15_000 });
      await expect(card(page).first()).toHaveAttribute("data-state", "replaced");
      await expect(card(page).last().getByLabel("作るもの")).toHaveValue("星を集めて敵をよけるゲーム");
    });
  });
}
