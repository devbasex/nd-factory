import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isPending } from "@nd-factory/contracts/operation";
import { OPERATIONS } from "@nd-factory/contracts/operations";
import { settingChange } from "@nd-factory/contracts/rows/local/setting-proposals";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createRelayQueue, readRelay } from "../src/approval-triages.ts";
import type { Io } from "../src/io.ts";
import type { SessionPlace } from "../src/session-approvals.ts";
import { ndSettingsCommand, type PlacedSettingPlan, settingPlanRequestsOf, writeSettingPlanResult } from "../src/setting-plans.ts";
import { localJobs } from "./fixtures/session-jobs.ts";

// 会話から設定を変える `nd-settings`（#2078。docs/nd-factory/detail/setting-plans.md の「設定の案」）。共有の場所へ依頼を書き、nd ランタイムの結果を待つまで

const SESSION = "ses_01890a5d-ac96-774b-bcce-000000000001";
const PLAN = "spl_01890a5d-ac96-774b-bcce-000000000002";
const REQUEST_ID = "01890a5d-ac96-474b-8cce-000000000001";
// 作り物の秘密の形の値
const SECRET = "ghp_" + "Z".repeat(36);
const MACHINE = "mch_01890a5d-ac96-774b-bcce-000000000005";
const TEAM = "team_01890a5d-ac96-774b-bcce-000000000006";
const CHANGE = { kind: "project_create", team_id: TEAM, name: "acme-docs", primary_repository: "acme/docs" };
const ENTRY = { kind: "secret_entry", place: { holder: "user", project_ids: [] }, name: "NPM_TOKEN", secret_kind: "env", delivery: "ask", tool: "npm" };

let home: string;
let relayRoot: string;
beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), "nd-runtime-settings-")));
  relayRoot = join(home, "relay");
  await mkdir(join(home, ".config", "nd-relay"), { recursive: true });
  await writeFile(join(home, ".config", "nd-relay", "container-id"), SESSION);
  await mkdir(join(relayRoot, SESSION), { recursive: true });
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

const plansDir = () => join(relayRoot, SESSION, "setting-plans");

/** nd ランタイムの代わりに、置かれた依頼を読み、決めた結果を書く */
async function command(args: string[], outcome?: object) {
  const out: string[] = [];
  const err: string[] = [];
  const seen: unknown[] = [];
  const io = { home, out: (line: string) => out.push(line), err: (line: string) => err.push(line) } as unknown as Io;
  const sleep = async () => {
    if (outcome === undefined) return;
    for (const name of (await readdir(plansDir()).catch(() => [])).filter((file) => file.endsWith(".request"))) {
      seen.push(JSON.parse(await readFile(join(plansDir(), name), "utf8")));
      await writeFile(join(plansDir(), name.replace(/\.request$/, ".result")), JSON.stringify(outcome));
    }
  };
  const code = await ndSettingsCommand(args, io, { relayRoot, pollMs: 1, waitMs: 5, sleep });
  return { code, out: out.join("\n"), err: err.join("\n"), seen };
}
const planFile = async (body: unknown): Promise<string> => {
  const path = join(home, "plan.json");
  await writeFile(path, typeof body === "string" ? body : JSON.stringify(body));
  return path;
};

describe("コンテナの中の nd-settings", () => {
  it("show は変更の無い依頼を出し、今の設定を JSON で出す", async () => {
    const settings = { session: { machine_id: MACHINE, conversation_id: "organizer-1" }, account: { display_name: "acme-dev", locale: "ja", conversation_language: "ja", time_zone: "UTC", color_theme: "standard" }, teams: [], projects: [], machines: [], plans: [] };
    const shown = await command(["show"], { result: "settings", settings });
    expect([shown.code, JSON.parse(shown.out)]).toEqual([0, settings]);
    expect(shown.seen).toEqual([{ request_id: expect.any(String), changes: [] }]);
  });

  it("開発のセッションの show は、自分のプロジェクトの設定を JSON で出す。add-pc は断る（#3877）", async () => {
    const settings = {
      session: { machine_id: MACHINE, conversation_id: "organizer-1" },
      project: { project_id: "prj_01890a5d-ac96-774b-bcce-000000000007", name: "acme-web", team: { team_id: TEAM, name: "acme", my_role: "member" }, repositories: [{ github_repo: "acme/web", primary: true, doc_branch: null, doc_paths: ["docs"] }], shared_documents: null, cloud_federation: { aws: false, gcp: false } },
      secrets: [{ holder: "project", name: "ACME_API_KEY", kind: "env", delivery: "ask", has_value: true }],
      plans: [],
    };
    const shown = await command(["show"], { result: "project_settings", settings });
    expect([shown.code, JSON.parse(shown.out)]).toEqual([0, settings]);
    const added = await command(["add-pc", "--os", "macos"], { result: "project_settings", settings });
    expect([added.code, added.out, added.err]).toEqual([1, "", expect.stringContaining("ミッションのセッションだけで使えます")]);
  });

  it.each([
    ["承認への回答", ["approve", "answer", "reject"], ["approval_answer", "approve"], /人だけ.*フロントで利用者に開いて.*nd-approvals/],
    ["シークレットの値を読む", ["get-secret", "read-secret", "secret-value"], ["secret_value", "secret_read"], /値は、nd-settings では読めません.*nd-settings show.*環境変数/],
  ])("%sは、下位の名前で頼んでも案の種類で頼んでも、理由と別の道を出して断り、依頼を出さない（#3877）", async (_name, actions, kinds, text) => {
    for (const action of actions) {
      const refused = await command([action, "ACME_API_KEY"], { result: "planned", plan_id: PLAN });
      expect([refused.code, refused.out, refused.err, refused.seen], action).toEqual([1, "", expect.stringMatching(text), []]);
    }
    for (const kind of kinds) {
      const refused = await command(["plan", "--file", await planFile({ changes: [CHANGE, { kind }] })], { result: "planned", plan_id: PLAN });
      expect([refused.code, refused.err, refused.seen], kind).toEqual([1, expect.stringMatching(text), []]);
      expect(refused.err).toContain("changes[1]");
    }
  });

  it("plan は案を出し、確定を待つことを伝える。確定する下位のコマンドは無い", async () => {
    const file = await planFile({ changes: [CHANGE] });
    const planned = await command(["plan", "--file", file], { result: "planned", plan_id: PLAN });
    expect([planned.code, planned.out]).toEqual([0, expect.stringContaining("確定するまで何も変わりません")]);
    expect(planned.seen).toEqual([{ request_id: expect.any(String), changes: [CHANGE] }]);
    for (const action of ["apply", "confirm", "revert", "allow"]) expect((await command([action])).code).toBe(2);
  });

  it("リポジトリを足す案を出すと、足した後にサブリポジトリの Issue を計画で流すのに要るラベルと行の両方を伝える（#3492）", async () => {
    const add = { kind: "repository_add", project_id: "prj_01890a5d-ac96-774b-bcce-000000000007", github_repo: "acme/tools" };
    const planned = await command(["plan", "--file", await planFile({ changes: [add] })], { result: "planned", plan_id: PLAN });
    expect([planned.code, planned.seen]).toEqual([0, [{ request_id: expect.any(String), changes: [add] }]]);
    for (const part of ["確定するまで何も変わりません", "nd-factory-needs", "必要な理由: 要望", "必要な理由: owner/repo#番号", "両方"]) expect(planned.out).toContain(part);
    // ほかの案では出さない
    expect((await command(["plan", "--file", await planFile({ changes: [CHANGE] })], { result: "planned", plan_id: PLAN })).out).not.toContain("nd-factory-needs");
  });

  it("--help の案の種類の一覧に、repository_add とその項目が出る（#3492）", async () => {
    const line = (await command(["--help"])).err.split("\n").find((text) => text.includes('"repository_add"')) ?? "";
    expect([...line.matchAll(/"([a-z_]+)":/g)].map(([, key]) => key)).toEqual(["kind", "project_id", "github_repo"]);
    expect(line).toContain('"owner/name"');
  });

  it("登録済みのリポジトリを足す案が断られたら、登録済みだと分かる文を出す（#3492）", async () => {
    const add = { kind: "repository_add", project_id: "prj_01890a5d-ac96-774b-bcce-000000000007", github_repo: "acme/tools" };
    const refused = await command(["plan", "--file", await planFile({ changes: [add] })], { result: "refused", reason: "repository_already_added", index: 0 });
    expect([refused.code, refused.err]).toEqual([1, expect.stringMatching(/changes\[0\]: .*登録済み/)]);
  });

  it("AI が直に変える設定は、案として出さずに 2 で断り、API の経路と書き方を出す（#2541）", async () => {
    const changes = [
      { kind: "team_create", name: "acme-lab" },
      { kind: "team_rename", team_id: TEAM, name: "acme-lab" },
      { kind: "project_rename", project_id: "prj_01890a5d-ac96-774b-bcce-000000000007", name: "acme-site" },
      { kind: "account", color_theme: "dark-modern" },
      { kind: "machine_team", machine_id: MACHINE, team_id: TEAM, use: "on" },
      { kind: "machine_concurrency", machine_id: MACHINE, container: 4, machine: null },
      { kind: "session_create", machine_id: MACHINE, repository: "acme/docs", name: "手引き", first_message: "README を読んでください。" },
    ];
    for (const change of changes) {
      const refused = await command(["plan", "--file", await planFile({ changes: [change] })], { result: "planned", plan_id: PLAN });
      expect([refused.code, refused.seen], change.kind).toEqual([2, []]);
      for (const path of ["teams/create", "teams/update", "projects/update", "users/update", "machine_teams/update", "machine_concurrency/update", "session_containers/create", "secrets/create", "secrets/update"]) expect(refused.err).toMatch(new RegExp(`^ +${path} +\\{`, "m"));
    }
  });

  it("断られた理由と、断られた変更の番号を出して 1 で終わる。届かなければ、届かなかったことを出す", async () => {
    const file = await planFile({ changes: [CHANGE] });
    const refused = await command(["plan", "--file", file], { result: "refused", reason: "role_insufficient", index: 0 });
    expect([refused.code, refused.err]).toEqual([1, expect.stringMatching(/changes\[0\]: .*持ち主/)]);
    await rm(plansDir(), { recursive: true });
    expect((await command(["show"], { result: "refused", reason: "some_new_reason", index: null })).err).toContain("some_new_reason");
    await rm(plansDir(), { recursive: true });
    // ミッションのセッションでないセッションからは、読み出しも断られ、その理由が出る
    const elsewhere = await command(["show"], { result: "refused", reason: "not_mission", index: null });
    expect([elsewhere.code, elsewhere.out, elsewhere.err]).toEqual([1, "", expect.stringMatching(/ミッションのセッションだけで使えます。.*nd-settings plan の project_create・repository_add・session_create/)]);
    await rm(plansDir(), { recursive: true });
    expect((await command(["show"])).code).toBe(1);
  });

  it("開発のセッションの案は、プロジェクトと PC を書かずに送れる。断られたら、理由と次にすることを出す", async () => {
    const changes = [
      { kind: "repository_add", github_repo: "acme/docs" },
      { kind: "session_create", repository: "acme/docs", name: "手引き", first_message: "README を読んでください。" },
    ];
    const file = await planFile({ changes });
    const planned = await command(["plan", "--file", file], { result: "planned", plan_id: PLAN });
    expect([planned.code, planned.err, planned.seen]).toEqual([0, "", [{ request_id: expect.any(String), changes }]]);
    expect(planned.out).toContain("確定するまで何も変わりません");
    for (const [reason, next] of [["not_in_development", "フロントの「設定」を案内"], ["not_own_project", "利用者が作成を確定した後に案を出し直して"], ["starts_directly", "直に始めてください"], ["repo_not_in_project", "先に repository_add の案"], ["role_read_only", "ndf ask の質問"], ["outside_project", "フロントの「設定」"]] as const) {
      await rm(plansDir(), { recursive: true });
      const refused = await command(["plan", "--file", file], { result: "refused", reason, index: 1 });
      expect([refused.code, refused.out, refused.err], reason).toEqual([1, "", expect.stringMatching(new RegExp(`^changes\\[1\\]: .*${next}`))]);
    }
  });

  it("秘密の形の文字が案の値か項目の名前にあっても、断らずに依頼を書く（#2823）", async () => {
    const changes = [{ ...CHANGE, name: SECRET }, { ...ENTRY, tool: undefined, name: "ASIA" + "Z".repeat(16), description: "作業に使う" }];
    for (const change of changes) {
      const planned = await command(["plan", "--file", await planFile({ changes: [change] })], { result: "planned", plan_id: PLAN });
      expect([planned.code, planned.err]).toEqual([0, ""]);
      expect(planned.seen).toEqual([{ request_id: expect.any(String), changes: [JSON.parse(JSON.stringify(change))] }]);
    }
    // 知らない欄は、名前が秘密の形かによらず、同じ形の誤りになる
    for (const key of [SECRET, "extra"]) expect(await command(["plan", "--file", await planFile({ changes: [{ ...CHANGE, [key]: "x" }] })])).toMatchObject({ code: 2, err: expect.stringContaining("案の形が違います") });
  });

  it("人に限ったままの操作・知らない欄・壊れたファイルは、依頼を書かずに 2 で断る", async () => {
    for (const body of [{ changes: [{ kind: "project_transfer", project_id: "x", team_id: "y" }] }, { changes: [{ ...CHANGE, value: "x" }] }, { changes: [] }, "{"]) {
      expect((await command(["plan", "--file", await planFile(body)])).code).toBe(2);
    }
    expect(await readdir(plansDir()).catch(() => [])).toEqual([]);
  });

  it("PC から転送の案は、案の行としては正しい形でも、依頼を書かずに 2 で断る。書けるのは nd-secret-transfer だけである", async () => {
    const target = { candidate: 0, holder: "user", team_id: null, name: "ACME_API_TOKEN", project_ids: [], delivery: "ask", replace: false, note: "作業に使う" };
    const transfer = { kind: "secret_transfer", machine_id: "mch_01890a5d-ac96-774b-bcce-000000000003", scan_id: "scn_01890a5d-ac96-774b-bcce-000000000004", entries: [target] };
    expect(settingChange.safeParse(transfer).success).toBe(true);
    expect((await command(["plan", "--file", await planFile({ changes: [transfer] })])).code).toBe(2);
    expect(await readdir(plansDir()).catch(() => [])).toEqual([]);
  });
});

describe("シークレットの入力のカードの案（#2184）", () => {
  it("値の無い案を出し、値をカードに入れてもらうよう伝える", async () => {
    const planned = await command(["plan", "--file", await planFile({ changes: [ENTRY] })], { result: "planned", plan_id: PLAN });
    expect([planned.code, planned.out]).toEqual([0, expect.stringContaining("この会話のカードに値を入れる")]);
    expect(planned.out).not.toContain("設定の案を出しました");
    expect(planned.seen).toEqual([{ request_id: expect.any(String), changes: [ENTRY] }]);
  });

  it("値を足した案は、共有の場所へ書かず、値を出さずに断る", async () => {
    const value = "example-secret-value-2184";
    const refused = await command(["plan", "--file", await planFile({ changes: [{ ...ENTRY, value }] })], { result: "planned", plan_id: PLAN });
    expect([refused.code, refused.seen]).toEqual([2, []]);
    expect(refused.out + refused.err).not.toContain(value);
  });

  it("会話で受け取った値を AI が直に登録する書き方は、API の受ける形と合う（#2429）", async () => {
    const help = (await command(["--help"])).err;
    const sample = { holder: "user", project_ids: [], name: "NPM_TOKEN", kind: "env", delivery: "ask", tool: "npm", description: "見本の用途", value: "example-secret-value-2429", idempotency_key: REQUEST_ID, secret_id: "sec_01890a5d-ac96-774b-bcce-000000000001", version: 1 };
    for (const [name, place] of [["secrets.create", ["holder", "project_ids"]], ["secrets.update", ["holder"]]] as const) {
      const line = help.split("\n").find((text) => text.trim().startsWith(name.replace(".", "/"))) ?? "";
      const keys = [...place, ...[...line.matchAll(/"([a-z_]+)"\??:/g)].map(([, key = ""]) => key)];
      const item = Object.fromEntries(Object.entries(sample).filter(([key]) => keys.includes(key)));
      expect(Object.keys(item)).toHaveLength(keys.length);
      const shape = OPERATIONS.find((op) => op.name === name)?.item;
      if (shape === undefined || isPending(shape)) throw new Error(`${name} の形が無い`);
      expect(shape.safeParse(item), name).toMatchObject({ success: true });
    }
    // 値をプロセスの引数に残さない渡し方を伝える
    expect(help).toContain("-d @-");
  });

  it("トグルが Off なら、フロントのページでの登録を案内する", async () => {
    const refused = await command(["plan", "--file", await planFile({ changes: [ENTRY] })], { result: "refused", reason: "feature_disabled", index: 0 });
    expect([refused.code, refused.err]).toEqual([1, expect.stringContaining("設定 > アカウント > シークレット")]);
  });
});

describe("シークレットを別のプロジェクトへ渡す案（#3887）", () => {
  const SHARE = { kind: "secret_share", project_id: "prj_01890a5d-ac96-774b-bcce-000000000011", name: "ACME_API_KEY", to_project_id: "prj_01890a5d-ac96-774b-bcce-000000000012" };

  it("--help の案の種類の一覧に載る項目で書いた案を出せる", async () => {
    const line = (await command(["--help"])).err.split("\n").find((text) => text.includes('"kind": "secret_share"')) ?? "";
    expect([...line.matchAll(/"([a-z_]+)":/g)].map(([, key]) => key)).toEqual(Object.keys(SHARE));
    const planned = await command(["plan", "--file", await planFile({ changes: [SHARE] })], { result: "planned", plan_id: PLAN });
    expect([planned.code, planned.seen]).toEqual([0, [{ request_id: expect.any(String), changes: [SHARE] }]]);
  });

  it("値を足した案は、共有の場所へ書かず、値を出さずに断る", async () => {
    const value = "example-secret-value-3887";
    const refused = await command(["plan", "--file", await planFile({ changes: [{ ...SHARE, value }] })], { result: "planned", plan_id: PLAN });
    expect([refused.code, refused.seen]).toEqual([2, []]);
    expect(refused.out + refused.err).not.toContain(value);
  });

  it.each([["name_taken", "削除してから"], ["role_insufficient", "両方のチームの持ち主"], ["value_required", "値を登録"], ["too_many_projects", "取りやめる"], ["received_secret", "元のプロジェクト"]])("断られた理由（%s）に、次にすることを添える", async (reason, next) => {
    const refused = await command(["plan", "--file", await planFile({ changes: [SHARE] })], { result: "refused", reason, index: 0 });
    expect([refused.code, refused.err]).toEqual([1, expect.stringContaining(next)]);
  });
});

describe("PC を追加する手順（nd-settings add-pc。#1600）", () => {
  const settings = (conversation_id: string | null) => ({ result: "settings", settings: { session: { machine_id: MACHINE, conversation_id }, account: { display_name: "acme-dev", locale: "ja", conversation_language: "ja", time_zone: "UTC", color_theme: "standard" }, teams: [], projects: [], machines: [], plans: [] } });

  it.each([["macos", "Docker Desktop"], ["linux", "usermod"], ["wsl", "PowerShell ではなく"]])("%s の手順と、この会話へ戻れる登録のページのリンクを出す。読むだけで、変更は出さない", async (os, part) => {
    const shown = await command(["add-pc", "--os", os], settings("organizer-1"));
    expect([shown.code, shown.err]).toEqual([0, ""]);
    expect(shown.out).toContain(part);
    const link = new URL(/\]\((\S+)\)/.exec(shown.out)![1]!, "https://app.example.com");
    expect([link.pathname, Object.fromEntries(link.searchParams)]).toEqual(["/me/machines/new", { os, from: `/m/${MACHINE}/c/${SESSION}/sessions/organizer-1` }]);
    expect(shown.seen).toEqual([{ request_id: expect.any(String), changes: [] }]);
  });

  it("OS が無いか知らなければ 2、会話が届いていないかミッションのセッションでなければ 1 で断る", async () => {
    for (const args of [["add-pc"], ["add-pc", "--os", "windows"], ["show", "--os", "linux"], ["add-pc", "--os", "linux", "--file", "x"]]) expect((await command(args)).code, args.join(" ")).toBe(2);
    const early = await command(["add-pc", "--os", "linux"], settings(null));
    expect([early.code, early.out]).toEqual([1, ""]);
    await rm(plansDir(), { recursive: true });
    expect(await command(["add-pc", "--os", "linux"], { result: "refused", reason: "not_mission", index: null })).toMatchObject({ code: 1, out: "" });
  });
});

describe("nd ランタイムが依頼を受け渡す", () => {
  it("コンテナの結果の無い依頼を読み、そのコンテナのものにする。形の違う依頼は読まない。結果は同じ置き場へ書き、同じ依頼を 2 回送らない", async () => {
    const other = "01890a5d-ac96-474b-8cce-000000000002";
    const stdout = [`setting-plans/${REQUEST_ID}.request\t${JSON.stringify({ request_id: REQUEST_ID, changes: [CHANGE] })}`, `setting-plans/${other}.request\t${JSON.stringify({ request_id: other, changes: [{ kind: "team_delete" }] })}`].join("\n");
    const calls: (readonly string[])[] = [];
    const place: SessionPlace = { container_id: SESSION as SessionPlace["container_id"], run: () => async (args) => (calls.push(args), { code: 0, stdout, stderr: "" }) };
    const found = settingPlanRequestsOf(await readRelay(place));
    expect(found).toEqual([{ request_id: REQUEST_ID, changes: [CHANGE], container_id: SESSION }]);
    expect(calls[0]?.at(-1)).toBe(`/nd-relay/${SESSION}`);

    const queue = createRelayQueue<PlacedSettingPlan>();
    expect([queue.add(found), queue.add(found)]).toEqual([true, false]);
    expect(await writeSettingPlanResult(localJobs(() => place.run("sh")), SESSION, REQUEST_ID, { result: "planned", plan_id: PLAN })).toBe(true);
    expect(calls[1]?.at(-2)).toBe(`/nd-relay/${SESSION}/setting-plans/${REQUEST_ID}.result`);
    queue.settle(found[0]!);
    expect([queue.next(), queue.add(found)]).toEqual([null, false]);
  });
});

// 現状固定（#4232）。期待値は ndSettingsCommand を分ける前の出力である
describe("コマンドの終わり方の現状", () => {
  it("下位のコマンドが無ければ使い方だけを、知らない引数なら誤りの文と使い方を出して 2 で終わる", async () => {
    const bare = await command([]);
    expect([bare.code, bare.out, bare.err.startsWith("使い方:"), bare.seen]).toEqual([2, "", true, []]);
    const unknown = await command(["show", "--unknown"]);
    expect([unknown.code, unknown.out, unknown.seen]).toEqual([2, "", []]);
    expect(unknown.err).toMatch(/^Unknown option '--unknown'[^\n]*\n使い方:/);
  });

  it("コンテナの外では、show も plan も、案のファイルを読む前に 1 で断る", async () => {
    await rm(join(home, ".config", "nd-relay", "container-id"));
    for (const args of [["show"], ["plan", "--file", join(home, "none.json")]]) {
      const outside = await command(args);
      expect([outside.code, outside.out, outside.err]).toEqual([1, "", "nd-settings は、セッションのコンテナの中で実行します"]);
    }
  });

  it("頼んでいない変更の結果が届いたら、例外にする", async () => {
    const setting = { kind: "project_rename", target_id: "prj_01890a5d-ac96-774b-bcce-000000000007", before: { name: "acme-web" }, after: { name: "acme-site" } };
    const changed = [{ change_id: "scg_01890a5d-ac96-774b-bcce-000000000008", setting }];
    await expect(command(["show"], { result: "changed", changed })).rejects.toThrow("頼んでいない変更の結果が届いた");
  });
});
