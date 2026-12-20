import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { listOf, type LocalWorld, machineRow, newWorld, serveLocal, sessionRow } from "./support/local-server.ts";
import { overflowingLabels, smallTargets } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// ndf設定（R23。#752。docs/nd-factory/detail/ndf-settings.md）。本番の配信の画面で、効いている値と決めたスコープ・
// PC で変えた値・オフラインの前の値を確かめる

const SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000c001";
const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const TURNS = "implement.fix_turns";
const LONG = "review.reviewers_that_have_a_rather_long_key_name";

const CHANGE = "nsc_01935b4e-7c2a-7d10-8f3e-00000000f001";

type Row = Record<string, unknown>;

const changesOf = (changes: Row[] = [], over: Row = {}): Row => ({ ok: true, item: { machine_id: MACHINE, repository_writable: true, user_values: [{ key: TURNS, value: "3" }], user_problems: [], changes, pulls: [], ...over } });
const pull = (over: Row = {}): Row => ({ change_id: CHANGE, repository: "acme/web", changes: [{ key: TURNS, value: "8" }], state: "open", number: 42, conflicts: [], problem: null, text: "", created_at: new Date().toISOString(), updated_at: new Date().toISOString(), ...over });
const change = (over: Row = {}): Row => ({ change_id: CHANGE, scope: "pc", key: TURNS, value: "8", state: "pending", current: null, text: "", delivered: null, created_at: new Date().toISOString(), updated_at: new Date().toISOString(), ...over });

const definition = (key: string, over: Row = {}): Row => ({ key, description: "", description_en: null, unit: null, class: "normal", scopes: ["user", "pc", "repo"], pending: false, ...over });
const value = (key: string, over: Row = {}): Row => ({ key, scope: "default", value: "null", path: null, merged: [], unused: [], ...over });

const reading = (over: Row = {}): Row => ({
  machine_id: MACHINE,
  place: SES,
  ndf_version: "12.3.19",
  problem: null,
  definitions: [
    definition(TURNS, { description: "失敗を直す回数の上限", unit: "回", settable: true, rule: { type: "integer", minimum: 1, maximum: 9 } }),
    definition(LONG, { description: "レビューに使う AI の一覧です。長い説明でも、狭い画面の横にはみ出さずに折り返して表示します。" }),
    definition("test.command", { class: "command", scopes: ["repo"] }),
  ],
  values: [
    value(TURNS, { scope: "repo", value: "5", path: ".ndf/config.toml", unused: [{ scope: "user", value: "3", path: "~/.config/ndf/settings/user.toml", reason: "overridden" }], after_removal: [{ removed: "user", scope: "repo", value: "5", path: ".ndf/config.toml" }, { removed: "repo", scope: "user", value: "3", path: "~/.config/ndf/settings/user.toml" }] }),
    value(LONG, { value: JSON.stringify(["codex", "kiro", "claude", "a-very-long-reviewer-name-without-any-break-in-it"]) }),
    value("test.command", { scope: "repo", value: null, omitted: "command", path: ".ndf/config.toml" }),
  ],
  unknown: [{ key: "old.key", scope: "repo", path: ".ndf/config.toml" }],
  read_at: new Date().toISOString(),
  received_at: new Date().toISOString(),
  ...over,
});

const PROJECT = "prj_01935b4e-7c2a-7d10-8f3e-00000000a011";
const TEAM = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";

async function serve(page: Page, rows: Row[] = [reading()]): Promise<LocalWorld> {
  // 自分で作成したコンテナ（dev-0）もマシンにあるが、表示する場所には出さない（#1374）
  const world = newWorld({ session: sessionRow({ container_id: SES, session_id: SES, name: "acme-web" }), machine: machineRow({ runtime_version: "0.10.0", places: [{ container_id: "dev-0", container_name: "acme-dev", state: "running", last_seen_at: "2026-01-02T00:00:00.000Z", removed_at: null }] }) });
  world.replies = {
    "teams.list": listOf([{ team_id: TEAM, name: "acme", my_role: "owner" }]),
    "projects.list": listOf([{ project_id: PROJECT, team_id: TEAM, name: "acme-web", shared_document_repository: null }]),
    "repositories.list": listOf([
      { repo_id: "repo_01935b4e-7c2a-7d10-8f3e-00000000a021", project_id: PROJECT, github_repo: "acme/web", primary: true, added_at: "2026-01-01T00:00:00.000Z", doc_branch: null, doc_paths: ["docs"] },
      { repo_id: "repo_01935b4e-7c2a-7d10-8f3e-00000000a022", project_id: PROJECT, github_repo: "acme/api", primary: false, added_at: "2026-01-01T00:00:00.000Z", doc_branch: null, doc_paths: ["docs"] },
    ]),
    "session_containers.list": listOf([
      {
        machine_id: MACHINE,
        session_id: SES,
        project_id: PROJECT,
        repository: "acme/web",
        branch: null,
        state: "running",
        step: null,
        problem: null,
        unsaved: null,
        name: "画面の直し",
        short_id: null, repository_facts: null, continued_run: null, dismissed_runs: [], dismissed_items: [],
        consultation: null,
        created_at: "2026-01-02T00:00:00.000Z",
        updated_at: "2026-01-02T00:00:00.000Z",
      },
    ]),
    "ndf_settings.list": listOf(rows),
    "ndf_setting_changes.get": changesOf(),
    "ndf_setting_changes.create": { ok: true, item: { change_id: CHANGE, state: "pending" } },
    "ndf_setting_pulls.create": { ok: true, item: { change_id: CHANGE, state: "pending" } },
    "ndf_setting_changes.withdraw": { ok: true, item: { change_id: CHANGE, state: "withdrawn" } },
  };
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  return world;
}

const setting = (page: Page, key: string) => page.locator(`[data-ndf-key="${key}"]`);
const effective = (page: Page, key: string) => setting(page, key).locator('[data-part="effective"]');
const userValue = (page: Page, key: string) => setting(page, key).locator('[data-part="user-value"]');
const scopeButton = (page: Page, name: string) => page.getByRole("group", { name: "スコープ" }).getByRole("button", { name, exact: true });

test("スコープを先に選び、ユーザーでは場所を選ばせず、リポジトリでは今効いている値と決めたスコープを出す。開くと使わなかった値と理由を出す（#1571）", async ({ page }) => {
  const world = await serve(page);
  await signIn(page, "/me");
  await page.locator('[data-tab="ndf"]').click();
  // 初めはユーザー。所有PC もリポジトリも選ばせず、効いている値も出さない
  await expect(scopeButton(page, "ユーザー")).toHaveAttribute("aria-pressed", "true");
  await expect(userValue(page, TURNS)).toHaveText("3 回");
  await expect(userValue(page, LONG)).toContainText("未設定（既定:");
  await expect(page.locator('[data-part="ndf-place"]')).toHaveCount(0);
  await expect(page.locator('[data-part="effective"]')).toHaveCount(0);
  await scopeButton(page, "リポジトリ").click();
  // リポジトリ・所有PC の順に、スコープより下に出す。PC は 1 台なので名前だけを書く。コンテナの名前と種類は出さない（#1374）
  const placeBox = page.locator('[data-part="ndf-place"]');
  await expect(page.getByLabel("リポジトリ", { exact: true })).toHaveValue("acme/web");
  await expect(page.getByLabel("リポジトリ", { exact: true }).locator("option")).toHaveText(["acme/api", "acme/web"]);
  await expect(placeBox.locator('[data-part="ndf-only-choice"]')).toHaveText("所有PC: acme-pc");
  const scopeBox = (await page.getByRole("group", { name: "スコープ" }).boundingBox())!;
  const repositoryBox = (await page.getByLabel("リポジトリ", { exact: true }).boundingBox())!;
  const machineBox = (await placeBox.locator('[data-part="ndf-only-choice"]').boundingBox())!;
  expect([scopeBox.y < repositoryBox.y, repositoryBox.y < machineBox.y]).toEqual([true, true]);
  await expect(placeBox).not.toContainText("コンテナ");
  await expect(placeBox).not.toContainText("acme-dev");
  await expect(placeBox).not.toContainText("画面の直し");
  await expect(placeBox).not.toContainText("PC だけ");
  await expect(page.locator('[data-part="ndf-no-session"]')).toHaveCount(0);
  await expect(effective(page, TURNS)).toHaveText("5 回");
  expect(world.calls.filter((call) => call.name === "ndf_settings.list").at(-1)?.item).toEqual({ machine_id: MACHINE, place: SES });
  await expect(setting(page, TURNS)).toContainText("リポジトリで決定");
  await expect(setting(page, LONG)).toContainText("既定で決定");
  // コマンドのキーは、初めは隠れている
  await expect(setting(page, "test.command")).toHaveCount(0);
  await expect(page.locator('[data-part="ndf-count"]')).toContainText("2 件 ・ ほかに設定できない項目 1 件");
  await page.getByLabel("リポジトリで設定可能な項目だけ").uncheck();
  await expect(effective(page, "test.command")).toHaveText("設定あり（値は表示しません）");
  await expect(page.locator('[data-part="ndf-unknown"]')).toContainText("old.key");

  await setting(page, TURNS).getByRole("button").click();
  const table = setting(page, TURNS).getByRole("table", { name: "スコープごとの値" });
  await expect(table.getByRole("row", { name: /リポジトリ/ })).toContainText("今効いている値");
  await expect(table.getByRole("row", { name: /ユーザー/ })).toContainText("ほかのスコープの値を優先");
  await expect(table.getByRole("row", { name: /所有PC/ })).toContainText("値なし");
  // 廃止したコンテナのスコープの行は無い（#1196）
  await expect(table.getByRole("row", { name: /コンテナ/ })).toHaveCount(0);

  // スコープの絞り込みと検索
  await expect(page.locator("[data-ndf-key]")).toHaveCount(3);
  await page.getByLabel("リポジトリで設定可能な項目だけ").check();
  await expect(page.locator("[data-ndf-key]")).toHaveCount(2);
  await page.getByLabel("設定を検索").fill("test.command");
  await page.getByRole("button", { name: "設定できない項目に 1 件あります" }).click();
  await expect(setting(page, "test.command")).toBeVisible();
  await page.getByLabel("リポジトリで設定可能な項目だけ").check();
  await page.getByLabel("設定を検索").fill("回数");
  await expect(page.locator("[data-ndf-key]")).toHaveCount(1);
});

test("画面を使わず PC の ndf settings で変えた値も、画面を開き直さずに出る", async ({ page }) => {
  const old = new Date(Date.now() - 10 * 60_000).toISOString();
  const world = await serve(page, [reading({ read_at: old })]);
  await signIn(page, "/me/ndf-settings?scope=repo");
  await expect(effective(page, TURNS)).toHaveText("5 回");
  await expect(page.locator('[data-part="ndf-read"]')).toContainText("PC から読み直しています");
  // PC が読み直して送った後の値
  world.replies["ndf_settings.list"] = listOf([reading({ read_at: new Date().toISOString(), values: [value(TURNS, { scope: "local", value: "8", path: ".ndf/local.toml" })] })]);
  await expect(effective(page, TURNS)).toHaveText("8 回", { timeout: 15_000 });
  await expect(setting(page, TURNS)).toContainText("個人設定で決定");
  await expect(page.locator('[data-part="ndf-read"]')).not.toContainText("PC から読み直しています");
});

test("オフラインでは、読み取った時刻と前の値を出す", async ({ page, context }) => {
  await serve(page);
  await signIn(page, "/me/ndf-settings?scope=repo");
  await expect(effective(page, TURNS)).toHaveText("5 回");
  await expect(page.locator('[data-part="ndf-old"]')).toHaveCount(0);
  // 写しが端末に入るのを待ってから切る
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          new Promise<boolean>((resolve) => {
            const open = indexedDB.open("nd-device");
            open.onsuccess = () => {
              const all = open.result.transaction("snapshots").objectStore("snapshots").getAll();
              all.onsuccess = () => {
                open.result.close();
                resolve((all.result as { kind: string }[]).some((row) => row.kind === "ndf-settings"));
              };
            };
          }),
      ),
    )
    .toBe(true);
  await context.setOffline(true);
  await page.locator('[data-tab="me"]').click();
  await page.locator('[data-tab="ndf"]').click();
  await scopeButton(page, "リポジトリ").click();
  await expect(effective(page, TURNS)).toHaveText("5 回");
  await expect(page.locator('[data-part="ndf-old"]')).toBeVisible();
  await expect(page.locator('[data-part="ndf-read"] time').first()).toHaveText(/\d{4}\/\d{2}\/\d{2}/);
});

test("PC がオフラインのときも、時刻と前の値を出す", async ({ page }) => {
  const world = await serve(page, [reading({ read_at: "2026-01-02T00:00:00.000Z" })]);
  world.machine = { ...world.machine, state: "offline" };
  await signIn(page, "/me/ndf-settings?scope=repo");
  await expect(effective(page, TURNS)).toHaveText("5 回");
  await expect(page.locator('[data-part="ndf-old"]')).toContainText("PC がオフライン");
  await expect(page.locator('[data-part="ndf-read"]')).toContainText("2026/01/02");
});

test("NDF が古いときと、まだ値が無いときは、その旨を出す", async ({ page }) => {
  const world = await serve(page, [reading({ ndf_version: "12.2.9", definitions: null, values: [], unknown: [], problem: { code: "unsupported", text: "" } })]);
  await signIn(page, "/me/ndf-settings?scope=repo");
  await expect(page.locator('[data-problem="unsupported"]')).toContainText("この NDF では設定を表示できません");
  world.replies["ndf_settings.list"] = listOf([]);
  await scopeButton(page, "所有PC").click();
  await expect(page.locator('[data-part="ndf-missing"]')).toContainText("PC から読み取っています");
});

test("この NDF では設定を表示できないときは、そこから確かめずにセッションを再起動できる（#1494）", async ({ page }) => {
  const world = await serve(page, [reading({ ndf_version: "12.2.9", definitions: null, values: [], unknown: [], problem: { code: "unsupported", text: "" } })]);
  world.replies["session_containers.restart"] = { ok: true, item: { session_id: SES, state: "stopping" } };
  await signIn(page, "/me/ndf-settings?scope=repo");
  const problem = page.locator('[data-problem="unsupported"]');
  await expect(problem).toContainText("セッションを再起動するか");
  await problem.locator('[data-control="restart"]').click();
  await expect(problem).toContainText("再起動を指示しました");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(world.calls.filter((call) => call.name === "session_containers.restart").map((call) => call.item)).toEqual([{ machine_id: MACHINE, session_id: SES }]);
  // 止まっているセッションの値には、再起動を出さない
  world.replies["session_containers.list"] = listOf([{ ...(world.replies["session_containers.list"] as { items: Row[] }).items[0], state: "stopped" }]);
  await page.reload();
  await expect(page.locator('[data-problem="unsupported"]')).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('[data-problem="unsupported"] [data-control="restart"]')).toHaveCount(0);
});

test("選んだリポジトリに動いているセッションが無いと、repo の値を読めない理由と読む方法を出し、ユーザーと所有PC の値は読む（#1374）", async ({ page }) => {
  const world = await serve(page);
  await signIn(page, "/me/ndf-settings?scope=repo");
  await expect(effective(page, TURNS)).toHaveText("5 回");
  world.replies["ndf_settings.list"] = listOf([reading({ place: "pc", values: [value(TURNS, { scope: "user", value: "3", path: "~/.config/ndf/settings/user.toml" })], unknown: [] })]);
  await page.getByLabel("リポジトリ", { exact: true }).selectOption("acme/api");
  const notice = page.locator('[data-part="ndf-no-session"]');
  await expect(notice).toContainText("acme/api のセッションがこの所有PC にないため、リポジトリの値を読めません");
  await expect(notice).toContainText("このリポジトリのセッションを始めると読めます");
  // repo の値はセッションのコンテナから読むので、セッションの無いリポジトリでは「PC だけ」の値を読む。リポジトリの値を変えられないので、絞り込みを外して見る
  await page.getByLabel("リポジトリで設定可能な項目だけ").uncheck();
  await expect(effective(page, TURNS)).toHaveText("3 回");
  expect(world.calls.filter((call) => call.name === "ndf_settings.list").at(-1)?.item).toEqual({ machine_id: MACHINE, place: "pc" });
  // 止まったセッションしか無いと、最後に届いた値を出していると添える
  world.replies["session_containers.list"] = listOf([{ ...(world.replies["session_containers.list"] as { items: Row[] }).items[0], state: "stopped" }]);
  await page.goto(`/me/ndf-settings?scope=repo&place=${MACHINE}/acme/web`);
  await expect(page.locator('[data-part="ndf-no-session"]')).toContainText("acme/web の動いているセッションがないため、最後に届いたリポジトリの値を表示しています", { timeout: 15_000 });
});

test("所有PC の値を追加すると「反映前」と出し、PC が反映すると値が変わる（#752）", async ({ page }) => {
  const world = await serve(page);
  await signIn(page, `/me/ndf-settings?scope=pc&key=${TURNS}`);
  const edit = page.locator('[data-part="ndf-edit"]');
  await expect(edit).toContainText("今はリポジトリの値が効いています");
  const field = edit.getByLabel("値（回）");
  // 範囲の外の値は送らない
  await field.fill("10");
  await edit.getByRole("button", { name: "保存" }).click();
  await expect(edit).toContainText("設定できない値です");
  expect(world.calls.some((call) => call.name === "ndf_setting_changes.create")).toBe(false);
  await field.fill("8");
  world.replies["ndf_setting_changes.get"] = changesOf([change()]);
  await edit.getByRole("button", { name: "保存" }).click();
  await expect(edit.locator('[data-part="ndf-change"]')).toContainText("反映前");
  expect(world.calls.find((call) => call.name === "ndf_setting_changes.create")?.item).toMatchObject({ machine_id: MACHINE, scope: "pc", key: TURNS, value: "8", expected: null });
  await expect(page.locator('[data-part="ndf-changes"]')).toContainText(`所有PCの ${TURNS} を 8 回 に変更`);
  // PC が書き、読み直した値が届いた後
  world.replies["ndf_setting_changes.get"] = changesOf([change({ state: "applied", updated_at: new Date(Date.now() - 1_000).toISOString() })]);
  world.replies["ndf_settings.list"] = listOf([reading({ values: [value(TURNS, { scope: "pc", value: "8", path: "~/.config/ndf/settings/pc.json" })] })]);
  await expect(effective(page, TURNS)).toHaveText("8 回", { timeout: 15_000 });
  await expect(edit.locator('[data-part="ndf-change"]')).toHaveCount(0);
  await expect(page.locator('[data-part="ndf-changes"]')).toContainText("反映済み");
});

test("ユーザーの値を追加して編集でき、オフラインの PC に渡るまで「反映前」と渡せた台数を出す（#752）", async ({ page }) => {
  const world = await serve(page);
  const onUser = (saved: string | null, changes: Row[]): Row => changesOf(changes, { user_values: saved === null ? [] : [{ key: TURNS, value: saved }] });
  const sent = () => world.calls.filter((call) => call.name === "ndf_setting_changes.create").map((call) => call.item);
  world.machine = { ...world.machine, state: "offline" };
  world.replies["ndf_setting_changes.get"] = onUser(null, []);
  await signIn(page, `/me/ndf-settings?scope=user&key=${TURNS}`);
  const edit = page.locator('[data-part="ndf-edit"]');
  // PC のファイルにだけある値は、保存の前に見せる
  await expect(edit.locator('[data-part="ndf-file-only"]')).toContainText("3 回");
  await edit.getByLabel("値（回）").fill("4");
  world.replies["ndf_setting_changes.get"] = onUser("4", [change({ scope: "user", value: "4", state: "applied", delivered: { done: 1, total: 2, here_at: null } })]);
  await edit.getByRole("button", { name: "保存" }).click();
  await expect(edit.locator('[data-part="ndf-change"]')).toContainText("反映前");
  await expect(edit.locator('[data-part="ndf-change"]')).toContainText("反映済み 1 / 2 台");
  await expect(edit.getByLabel("値（回）")).toHaveValue("4");
  await edit.getByLabel("値（回）").fill("6");
  await edit.getByRole("button", { name: "保存" }).click();
  await expect.poll(sent).toMatchObject([
    { scope: "user", key: TURNS, value: "4", expected: null },
    { scope: "user", key: TURNS, value: "6", expected: "4" },
  ]);
});

test("ユーザーでは、PC ごとに NDF の版が違っても所有PC を選ばせず、いちばん新しい NDF の定義で同じ 1 つの値を出して保存できる（#1571）", async ({ page }) => {
  const OTHER = "mch_01935b4e-7c2a-7d10-8f3e-00000000e202";
  const ADDED = "review.added_in_newer";
  const world = await serve(page);
  world.replies["machines.list"] = listOf([world.machine, { ...world.machine, machine_id: OTHER, name: "acme-note", state: "offline" }]);
  // もう 1 台の PC（オフライン）には、前に届いた新しい NDF の定義がある
  const base = reading();
  const newer = reading({ machine_id: OTHER, ndf_version: "12.10.0", definitions: [...(base["definitions"] as Row[]), definition(ADDED, { settable: true, rule: { type: "integer" } })], values: [...(base["values"] as Row[]), value(ADDED, { value: "2" })] });
  world.replies["ndf_settings.list"] = (item: Row) => listOf([item["machine_id"] === OTHER ? { ...newer, place: item["place"] } : { ...base, place: item["place"] }]);
  await signIn(page, "/me/ndf-settings");
  await expect(page.locator('[data-part="ndf-read"]')).toContainText("acme-note の NDF 12.10.0");
  await expect(page.locator('[data-part="ndf-place"]')).toHaveCount(0);
  await expect(userValue(page, TURNS)).toHaveText("3 回");
  await expect(userValue(page, ADDED)).toHaveText("未設定（既定: 2）");
  await setting(page, ADDED).getByRole("button").first().click();
  const edit = setting(page, ADDED).locator('[data-part="ndf-edit"]');
  await edit.getByLabel("値").fill("4");
  world.replies["ndf_setting_changes.get"] = changesOf([change({ scope: "user", key: ADDED, value: "4", state: "applied", delivered: { done: 1, total: 2, here_at: null } })], { user_values: [{ key: TURNS, value: "3" }, { key: ADDED, value: "4" }] });
  await edit.getByRole("button", { name: "保存" }).click();
  await expect(userValue(page, ADDED)).toHaveText("4");
  expect(world.calls.find((call) => call.name === "ndf_setting_changes.create")?.item).toMatchObject({ machine_id: OTHER, scope: "user", key: ADDED, value: "4", expected: null });
  // 読み取りは、どの PC も「PC だけ」で、リポジトリを読まない
  expect(new Set(world.calls.filter((call) => call.name === "ndf_settings.list").map((call) => call.item["place"]))).toEqual(new Set(["pc"]));
});

test("ユーザーの値の削除は、確かめてから送る（#752）", async ({ page }) => {
  const world = await serve(page);
  await signIn(page, `/me/ndf-settings?key=${TURNS}`);
  await page.getByRole("button", { name: "値を削除" }).click();
  const dialog = page.getByRole("dialog");
  // ユーザーの値を消した後に効く値は、PC とリポジトリによって違うので 1 つを挙げない（#1571）
  await expect(dialog).toContainText("所有PC かリポジトリの値、無ければ既定の値が効きます");
  await dialog.getByRole("button", { name: "値を削除" }).click();
  await expect.poll(() => world.calls.find((call) => call.name === "ndf_setting_changes.create")?.item).toMatchObject({ scope: "user", key: TURNS, value: null, expected: "3" });
});

test("コンテナのスコープは選べず、そこに残っている値は使われないと読むだけで出す（#1196）", async ({ page }) => {
  const world = await serve(page);
  world.replies["ndf_settings.list"] = listOf([reading({ unknown: [{ key: TURNS, scope: "container", path: "~/.config/ndf/settings/container.json" }] })]);
  await signIn(page, `/me/ndf-settings?scope=container&key=${TURNS}`);
  const scopes = page.getByRole("group", { name: "スコープ" });
  await expect(scopes.getByRole("button")).toHaveText(["ユーザー", "所有PC", "リポジトリ"]);
  await expect(page.getByLabel("ユーザーで設定可能な項目だけ")).toBeChecked();
  const retired = page.locator('[data-part="ndf-retired"]');
  await expect(retired).toContainText(TURNS);
  await expect(retired).toContainText("所有PC かリポジトリのスコープに書き直してください");
  await expect(retired.locator("input, button")).toHaveCount(0);
});

test("行き違いは 2 つの値を見せて選び直せ、待っている変更は取り下げられ、変えられないキーは理由を出す（#752）", async ({ page }) => {
  const world = await serve(page);
  world.replies["ndf_setting_changes.get"] = changesOf([change({ state: "conflict", current: "6" })], { user_problems: [{ machine_id: MACHINE, name: "acme-pc", text: "形が違う" }] });
  await signIn(page, `/me/ndf-settings?scope=pc&key=${TURNS}`);
  const edit = page.locator('[data-part="ndf-edit"]');
  await expect(edit).toContainText("今の値は 6 回、保存しようとした値は 8 回");
  await expect(page.locator('[data-part="ndf-user-problem"]')).toContainText("acme-pc");
  world.replies["ndf_setting_changes.get"] = changesOf([change()]);
  await edit.getByRole("button", { name: "8 回 に変更" }).click();
  await expect.poll(() => world.calls.find((call) => call.name === "ndf_setting_changes.create")?.item).toMatchObject({ value: "8", expected: "6" });
  await edit.getByRole("button", { name: "変更を取り下げる" }).click();
  await expect.poll(() => world.calls.find((call) => call.name === "ndf_setting_changes.withdraw")?.item).toEqual({ machine_id: MACHINE, change_id: CHANGE });
  await page.getByLabel("所有PCで設定可能な項目だけ").uncheck();
  await setting(page, "test.command").getByRole("button").click();
  await expect(setting(page, "test.command").locator("[data-blocked]")).toHaveAttribute("data-blocked", "notAllowed");
});

test("リポジトリの値の変更と削除をためて、1 つの Pull Request にする。マージするまで番号を出す（#752）", async ({ page }) => {
  const MODE = "review.mode";
  const world = await serve(page, [
    reading({
      definitions: [definition(TURNS, { unit: "回", settable: true, rule: { type: "integer", minimum: 1, maximum: 9 } }), definition(MODE, { settable: true, rule: { type: "string", enum: ["low", "high"] } })],
      values: [value(TURNS, { scope: "repo", value: "5", after_removal: [{ removed: "repo", scope: "user", value: "3", path: null }] }), value(MODE, { value: '"low"' })],
    }),
  ]);
  const sent = () => world.calls.filter((call) => call.name === "ndf_setting_pulls.create").map((call) => call.item);
  await signIn(page, `/me/ndf-settings?scope=repo&key=${TURNS}`);
  const edit = page.locator('[data-part="ndf-edit"]');
  const bar = page.locator('[data-part="ndf-drafts"]');
  await expect(edit).toContainText("acme/web の .ndf/ を Pull Request で変更します");
  // 編集を加えて取り消し、削除に替える
  await edit.getByLabel("値（回）").fill("8");
  await edit.getByRole("button", { name: "変更に加える" }).click();
  await expect(setting(page, TURNS)).toContainText("Pull Request の作成前");
  await expect(bar).toContainText("リポジトリの変更 1 件");
  await edit.getByRole("button", { name: "取り消す" }).click();
  await expect(bar).not.toContainText("リポジトリの変更");
  await expect(edit.getByLabel("値（回）")).toHaveValue("5");
  await edit.getByRole("button", { name: "値を削除" }).click();
  await expect(page.getByRole("dialog")).toContainText("ユーザーの値（3 回）が効きます");
  await page.getByRole("dialog").getByRole("button", { name: "値を削除" }).click();
  // 値の無いキーに足す
  await setting(page, MODE).getByRole("button").first().click();
  await setting(page, MODE).getByRole("combobox").selectOption('"high"');
  await edit.getByRole("button", { name: "変更に加える" }).click();
  await expect(bar).toContainText("リポジトリの変更 2 件");
  expect(sent()).toEqual([]);
  const changes = [{ key: TURNS, value: null }, { key: MODE, value: '"high"' }];
  world.replies["ndf_setting_changes.get"] = changesOf([], { pulls: [pull({ changes, state: "handed", number: null })] });
  await bar.getByRole("button", { name: "Pull Request を作成" }).click();
  await expect.poll(sent).toMatchObject([{ project_id: PROJECT, machine_id: MACHINE, place: SES, changes: [{ key: TURNS, value: null, expected: "5" }, { key: MODE, value: '"high"', expected: null }] }]);
  await expect(bar).not.toContainText("リポジトリの変更 2 件");
  await expect(setting(page, MODE)).toContainText("Pull Request を作成中");
  // PC が作ると、番号を出す
  world.replies["ndf_setting_changes.get"] = changesOf([], { pulls: [pull({ changes })] });
  await expect(setting(page, MODE)).toContainText("Pull Request で変更中", { timeout: 15_000 });
  await expect(edit.getByRole("link", { name: "#42" })).toHaveAttribute("href", "https://github.com/acme/web/pull/42");
  // 次の変更は、開いている Pull Request の値から始める
  await expect(setting(page, MODE).getByRole("combobox")).toHaveValue('"high"');
  await expect(page.locator('[data-part="ndf-pulls"]')).toContainText(`${TURNS} を削除`);
});

test("リポジトリの値の行き違いは今の値から選び直せ、作る前の変更は取り下げられる（#752）", async ({ page }) => {
  const world = await serve(page);
  world.replies["ndf_setting_changes.get"] = changesOf([], { pulls: [pull({ state: "pending", number: null, change_id: CHANGE.replace("f001", "f002"), changes: [{ key: LONG, value: "1" }] }), pull({ state: "conflict", number: null, conflicts: [{ key: TURNS, current: "6" }] })] });
  await signIn(page, `/me/ndf-settings?scope=repo&key=${TURNS}`);
  const edit = page.locator('[data-part="ndf-edit"]');
  await expect(edit).toContainText("今の値は 6 回、保存しようとした値は 8 回");
  await edit.getByRole("button", { name: "変更に加え直す" }).click();
  await page.locator('[data-part="ndf-drafts"]').getByRole("button", { name: "Pull Request を作成" }).click();
  await expect.poll(() => world.calls.find((call) => call.name === "ndf_setting_pulls.create")?.item).toMatchObject({ changes: [{ key: TURNS, value: "8", expected: "6" }] });
  await page.locator('[data-part="ndf-pulls"]').getByRole("button", { name: "変更を取り下げる" }).click();
  await expect.poll(() => world.calls.find((call) => call.name === "ndf_setting_changes.withdraw")?.item).toEqual({ machine_id: MACHINE, change_id: CHANGE.replace("f001", "f002") });
  // セッションの無いリポジトリでは、変えるリポジトリが無い
  await page.getByLabel("リポジトリ", { exact: true }).selectOption("acme/api");
  await expect(page.locator('[data-part="ndf-none-settable"]')).toContainText("セッション（相談でないもの）を始めてください");
  await page.getByLabel("リポジトリで設定可能な項目だけ").uncheck();
  await expect(setting(page, TURNS).locator("[data-blocked]")).toHaveAttribute("data-blocked", "noRepository");
});

for (const width of [390, 834]) {
  test(`幅 ${width} px で、リポジトリの変更の欄とためた変更の帯が、はみ出さず重ならない`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    const world = await serve(page);
    world.replies["ndf_setting_changes.get"] = changesOf([], { pulls: [pull({ changes: [{ key: LONG, value: '"a-very-long-value-without-any-break-in-it-a-very-long-value-without-any-break"' }], state: "failed", number: null, problem: "push_refused", text: "a-very-long-reason-without-any-break-in-it-a-very-long-reason-without-any-break-in-it" }), pull()] });
    await signIn(page, `/me/ndf-settings?scope=repo&key=${TURNS}`);
    const edit = page.locator('[data-part="ndf-edit"]');
    await edit.getByLabel("値（回）").fill("7");
    await edit.getByRole("button", { name: "変更に加える" }).click();
    await expect(page.locator('[data-part="ndf-drafts"]').getByRole("button", { name: "Pull Request を作成" })).toBeInViewport();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    expect(await smallTargets(page)).toEqual([]);
    expect(await overflowingLabels(page)).toEqual([]);
    expect((await new AxeBuilder({ page }).include('[data-settings="ndf"]').analyze()).violations).toEqual([]);
    await page.screenshot({ path: `/tmp/ndf752-repo-${width}.png` });
    await page.screenshot({ path: `/tmp/ndf752-repo-full-${width}.png`, fullPage: true });
  });
}

for (const width of [390, 834]) {
  for (const [colorScheme, open] of [["light", LONG], ["dark", TURNS]] as const) {
    test(`幅 ${width} px で、長いキーと値でも横にはみ出さず、文字の対比を満たす（${colorScheme}）`, async ({ page }) => {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ colorScheme });
      const world = await serve(page);
      world.replies["ndf_setting_changes.get"] = changesOf([change(), change({ change_id: CHANGE.replace("f001", "f002"), key: LONG, state: "failed", text: "a-very-long-reason-without-any-break-in-it-a-very-long-reason-without-any-break-in-it" })]);
      await signIn(page, `/me/ndf-settings?scope=pc&key=${open}`);
      await expect(setting(page, open).getByRole("table")).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      expect(await smallTargets(page)).toEqual([]);
      expect(await overflowingLabels(page)).toEqual([]);
      expect((await new AxeBuilder({ page }).include('[data-settings="ndf"]').analyze()).violations).toEqual([]);
      await page.screenshot({ path: `/tmp/ndf752-${width}-${colorScheme}.png`, fullPage: true });
    });
  }
}
