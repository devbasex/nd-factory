import { KMS_DIRECT_MAX_BYTES, SECRET_VALUE_MAX_BYTES } from "@nd-factory/contracts/rows/secrets";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { accountGroupsCodec, type HeldAccountGroupRef, type SessionAccountGroup } from "@nd-factory/contracts/rows/account-groups";
import { connectionCodec } from "@nd-factory/contracts/rows/local";
import { repositoryCodec } from "@nd-factory/contracts/rows/projects";
import { globalFlagCodec } from "@nd-factory/contracts/rows/saas";
import { teamCodec } from "@nd-factory/contracts/rows/teams";
import type { SecretTransferDeliverRequest } from "@nd-factory/contracts/machine-endpoint";
import { candidateOf } from "@nd-factory/contracts/secret-sources";
import type { Principal } from "@nd-factory/core/auth";
import { visibleProjectIds } from "@nd-factory/core/authorize";
import type { Id } from "@nd-factory/core/ids";
import { describe, expect, it } from "vitest";
import { SECRET_INTAKE_GRANTS } from "../../../../packages/contracts/test/fixtures/machine-tables.ts";
import { grantedDb } from "../../../../packages/core/test/fakes/granted-db.ts";
import { createApiScope } from "../../src/entries/api-fn.ts";
import { secretScansUpdate, secretTransferPlansCreate } from "../../src/modules/local/secret-scans.ts";
import { hasSecretTransfers, secretTransfersDeliver, secretTransfersList } from "../../src/modules/local/secret-transfers.ts";
import type { SecretEncryptor } from "../../src/modules/secrets/encrypt.ts";
import { createHeldRegister, createTransferCheck, createTransferRegister } from "../../src/modules/secrets/index.ts";
import { createLocalHandlers } from "../../src/modules/local/index.ts";
import { featureFlagsOf } from "../../src/modules/saas/flags.ts";
import { createOperate } from "../../src/modules/operate.ts";
import { machineAuditItem } from "../../src/modules/machines/machine-auth.ts";
import { bodyOf, MCH as ENDPOINT_MCH, newEnv, register as registerMachine, send, serverNonceOf } from "./machine-harness.ts";
import { delegation, human, INC, MCH, MCH2, MEMBER, MEMBER_MCH, mission, OTHER_PRJ, OTHER_TEAM, OWNER, PRJ, refusal, SES, T0, TEAM, uuid, world } from "./world.ts";

// PC の認証情報の転送の確定と、確定した値の受け取り（docs/nd-factory/secret-transfer.md の「値の届け方」「守ること」の T1〜T3・T6）。
// 値と名前は作り物だけを使う

const PURPOSE = "acme の API の読み取り";
const VALUE = "example-transfer-value";
const AWS_CONFIG = "[profile acme]\nsso_start_url = https://acme.example.com/start\n";
const CANDIDATES = [
  candidateOf({ name: "ACME_API_TOKEN", kind: "env", location: "~/.zshrc", bytes: null, reason: "secret_suffix" }),
  candidateOf({ name: "AWS_CONFIG_FILE", kind: "file", location: "~/.aws/config", bytes: 5_300, reason: "config_file", tool: "aws_sso" }),
  candidateOf({ name: "GH_TOKEN", kind: "env", location: "~/.zshrc", bytes: null, reason: "name_not_allowed" }),
  candidateOf({ name: "ACME_SECRET_KEY", kind: "env", location: "~/.zshrc", bytes: null, reason: "secret_suffix" }),
];
type Target = { candidate: number; holder: "user" | "team"; team_id: string | null; name: string; project_ids: string[]; delivery: "always" | "ask"; replace: boolean; description?: string; account_group?: HeldAccountGroupRef };
const target = (candidate: number, over: Partial<Target> = {}): Target => ({ candidate, holder: "user", team_id: null, name: CANDIDATES[candidate]?.name ?? "ACME_X", project_ids: [PRJ], delivery: "ask", replace: false, description: PURPOSE, ...over });
// 用途を送らない登録先
const unlabelled = (candidate: number, over: Partial<Target> = {}): Target => {
  const { description: _, ...rest } = target(candidate, over);
  return rest;
};

const setup = () => {
  const logs: string[] = [];
  const encrypted: string[] = [];
  // 本物と同じく、4 KB を超える値だけを包んだ暗号文として返す
  const encrypt: SecretEncryptor = async (value) => {
    encrypted.push(value);
    return { ciphertext: new Uint8Array([encrypted.length]), ...(Buffer.byteLength(value) > KMS_DIRECT_MAX_BYTES ? { envelope: "esdk" as const } : {}) };
  };
  const w = world({ encrypt, logSink: (line) => logs.push(line) });
  w.machine(MCH, OWNER, { runtime_features: ["secret_transfer"] });
  // 受け取りの関数は、スタックが許した表だけに触れる
  const intakeDb = grantedDb(w.db, SECRET_INTAKE_GRANTS);
  const scope = createApiScope(w.db);
  const secretDeps = { visibleProjects: (p: Principal) => visibleProjectIds(p, scope), encrypt, isPrivateRepository: async () => true };
  const registerSecret = createTransferRegister(secretDeps);
  const registerHeld = createHeldRegister(secretDeps);
  const scanned = async (machineId: Id<"mch"> = MCH, principal = human(OWNER)): Promise<string> => {
    const scanId = (await w.call(principal, "secret_scans.create", { machine_id: machineId })).item["scan_id"] as string;
    await secretScansUpdate(w.db, machineId, { scans: [{ scan_id: scanId as `scn_${string}`, candidates: CANDIDATES }] }, w.now.ms);
    return scanId;
  };
  const confirm = async (entries: Target[], principal = human(OWNER), machineId: Id<"mch"> = MCH, scanId?: string) =>
    w.call(principal, "secret_transfers.create", { machine_id: machineId, scan_id: scanId ?? (await scanned(machineId)), entries });
  const deliver = (transferId: string, values: SecretTransferDeliverRequest["values"], machine: { machine_id: Id<"mch">; user_id: Id<"usr"> } = { machine_id: MCH, user_id: OWNER }) =>
    secretTransfersDeliver(intakeDb, w.clock, machine, { transfer_id: transferId as `stf_${string}`, values }, registerSecret, registerHeld);
  const transfers = (principal = human(OWNER)) => w.read(principal, "secret_transfers.list", { machine_id: MCH });
  const userSecrets = async () => (await w.read(human(OWNER), "secrets.list", { holder: "user" })).items;
  const audit = (more: object) => machineAuditItem({ clock: w.clock }, { userId: OWNER, machineId: MCH, requestId: "req-1", operation: "machine.secret_transfer_plans.create", status: 200, reasons: [], outcome: "ok", targetIds: {}, ...more });
  return { ...w, scope, logs, encrypted, scanned, confirm, deliver, transfers, userSecrets, audit };
};

const addRepository = ({ table }: Pick<ReturnType<typeof world>, "table">, project_id: Id<"prj">) =>
  table.seed("projects", writeRow(repositoryCodec, { schema_version: 1, version: 1, incarnation: INC, repo_id: `repo_${uuid(0x92)}`, project_id, github_repo: "acme/second", installation_id: 1001, primary: true, added_at: new Date(0).toISOString() }));

describe("確定した分だけを登録する（T2）", () => {
  it("確定 → マシンが確定を受け取る → 値を送る → 候補ごとに登録され、フロントが結果を読める", async () => {
    const at = setup();
    const created = await at.confirm([target(0), target(1, { delivery: "always" })]);
    expect(created).toMatchObject({ ok: true, item: { machine_id: MCH, state: "confirmed", delivered_at: null } });
    const transferId = created.item["transfer_id"] as string;
    // 確定の行に値の欄は無い。読み方（種類・場所・PC での名前）だけをマシンへ渡す
    expect(await hasSecretTransfers(at.db, MCH, at.now.ms)).toBe(true);
    expect((await secretTransfersList(at.db, MCH, at.now.ms)).transfers).toEqual([
      {
        transfer_id: transferId,
        entries: [
          { index: 0, kind: "env", location: "~/.zshrc", source_name: "ACME_API_TOKEN" },
          { index: 1, kind: "file", location: "~/.aws/config", source_name: "AWS_CONFIG_FILE" },
        ],
      },
    ]);
    expect(at.encrypted).toEqual([]);

    const delivered = await at.deliver(transferId, [
      { index: 0, value: VALUE },
      { index: 1, value: AWS_CONFIG },
    ]);
    expect(delivered).toEqual({ result: "recorded", entries: [expect.objectContaining({ status: "registered", reason: null }), expect.objectContaining({ status: "registered", reason: null })] });
    expect(at.encrypted).toEqual([VALUE, AWS_CONFIG]);
    expect((await at.userSecrets()).map((s) => [s["name"], s["kind"], s["delivery"], s["project_ids"]])).toEqual([
      ["ACME_API_TOKEN", "env", "ask", [PRJ]],
      ["AWS_CONFIG_FILE", "file", "always", [PRJ]],
    ]);
    const [listed] = (await at.transfers()).items;
    expect(listed).toMatchObject({ transfer_id: transferId, state: "delivered" });
    expect((listed!["entries"] as { result: unknown }[]).map((entry) => entry.result)).toEqual(delivered.result === "recorded" ? delivered.entries : []);
    // 使った確定は、もうマシンへ渡さず、2 回目の値を受けない
    expect(await hasSecretTransfers(at.db, MCH, at.now.ms)).toBe(false);
    expect(await at.deliver(transferId, [{ index: 0, value: "example-second-value" }])).toEqual({ result: "closed", entries: [] });
    expect(at.encrypted).toHaveLength(2);
  });

  it("確定に無い候補の番号を含む送信は全体を断り、何も登録しない", async () => {
    const at = setup();
    const transferId = (await at.confirm([target(0)])).item["transfer_id"] as string;
    expect(await at.deliver(transferId, [{ index: 0, value: VALUE }, { index: 1, value: AWS_CONFIG }])).toEqual({ result: "invalid" });
    expect(at.encrypted).toEqual([]);
    expect(await at.userSecrets()).toEqual([]);
  });

  it("「写す」でない候補と、無い候補の番号は確定できない。探していない結果では確定できない", async () => {
    const at = setup();
    expect(await at.confirm([target(2)])).toEqual(refusal(400, "not_copyable"));
    expect(await at.confirm([target(9)])).toEqual(refusal(400, "not_copyable"));
    const requested = (await at.call(human(OWNER), "secret_scans.create", { machine_id: MCH2 })).item["scan_id"] as string;
    at.machine(MCH2, OWNER, { runtime_features: ["secret_transfer"] });
    expect(await at.confirm([target(0)], human(OWNER), MCH2, requested)).toEqual(refusal(409, "state_mismatch"));
  });

  it("転送を扱えない nd ランタイムの PC では確定できない", async () => {
    const at = setup();
    at.machine(MCH2, OWNER);
    expect(await at.confirm([target(0)], human(OWNER), MCH2)).toEqual(refusal(409, "runtime_outdated"));
  });

  it("渡すプロジェクトにリポジトリを登録していなければ、確定を書かずに断り、登録した後の同じ内容は通る", async () => {
    const at = setup();
    const bare = `prj_${uuid(0x91)}` as Id<"prj">;
    at.project(bare, TEAM);
    const entries = [target(0, { project_ids: [PRJ, bare] })];
    expect(await at.confirm(entries)).toEqual(refusal(409, "repo_not_in_project"));
    expect((await at.transfers()).items).toEqual([]);
    addRepository(at, bare);
    expect(await at.confirm(entries)).toMatchObject({ ok: true, item: { state: "confirmed" } });
  });

  it("見えないプロジェクトにリポジトリが無くても、そのことを知らせない", async () => {
    const at = setup();
    expect(await at.confirm([target(0, { project_ids: [OTHER_PRJ] })])).toMatchObject({ ok: true });
  });

  it("期限の 10 分を過ぎた確定は渡さず、値を受けず、フロントには expired と出す", async () => {
    const at = setup();
    const transferId = (await at.confirm([target(0)])).item["transfer_id"] as string;
    at.now.ms += 10 * 60_000;
    expect(await hasSecretTransfers(at.db, MCH, at.now.ms)).toBe(false);
    expect((await secretTransfersList(at.db, MCH, at.now.ms)).transfers).toEqual([]);
    expect(await at.deliver(transferId, [{ index: 0, value: VALUE }])).toEqual({ result: "closed", entries: [] });
    expect((await at.transfers()).items[0]).toMatchObject({ state: "expired" });
    expect(at.encrypted).toEqual([]);
  });
});

describe("シークレットの用途を付ける", () => {
  it("ツールの名前には tool が付き、送った用途が一覧に出る。ほかの名前は、送った用途だけが付く", async () => {
    const at = setup();
    const transferId = (await at.confirm([target(0), target(1, { description: "AWS のログの読み取り" })])).item["transfer_id"] as string;
    await at.deliver(transferId, [{ index: 0, value: VALUE }, { index: 1, value: AWS_CONFIG }]);
    const stored = at.table.rows("secrets").filter((row) => row["name"] !== undefined && row["kind"] !== undefined);
    expect(stored.map((row) => [row["name"], row["tool"], row["description"]]).sort()).toEqual([
      ["ACME_API_TOKEN", undefined, PURPOSE],
      ["AWS_CONFIG_FILE", "aws_sso", "AWS のログの読み取り"],
    ]);
  });

  it("用途が無ければ、ツールの名前でも置き換えでもない候補を含む確定の全体を断る", async () => {
    const at = setup();
    expect(await at.confirm([target(1), unlabelled(0)])).toEqual(refusal(400, "description_required"));
    expect(await at.confirm([unlabelled(1, { name: "ACME_AWS_CONFIG" })])).toEqual(refusal(400, "description_required"));
    expect((await at.transfers()).items).toEqual([]);
    expect(await at.confirm([unlabelled(1), unlabelled(0, { replace: true })])).toMatchObject({ ok: true });
  });

  it("用途に秘密の値の形の文字があれば、確定の行に書かずに断る", async () => {
    const at = setup();
    expect(await at.confirm([target(0, { description: `ghp_${"a".repeat(36)}` })])).toEqual(refusal(400, "description_looks_secret"));
    expect((await at.transfers()).items).toEqual([]);
  });

  it("前の版が受けた、用途の列の無い確定も登録できる", async () => {
    const at = setup();
    const transferId = (await at.confirm([target(0)])).item["transfer_id"] as string;
    const { descriptions, ...before } = at.table.rows("local").find((row) => row["transfer_id"] === transferId)!;
    expect(descriptions).toEqual([PURPOSE]);
    at.table.seed("local", before as Parameters<typeof at.table.seed>[1]);
    expect(await at.deliver(transferId, [{ index: 0, value: VALUE }])).toMatchObject({ entries: [{ status: "registered" }] });
    expect(await at.userSecrets()).toEqual([expect.objectContaining({ name: "ACME_API_TOKEN", description: null })]);
  });
});

describe("登録できないものには理由を返す（T6）", () => {
  it("断る名前と値はフロントからの登録と同じ理由のコードで、1 件の失敗でほかを止めない", async () => {
    const at = setup();
    const transferId = (await at.confirm([target(0), target(1), target(3, { name: "AWS_ACCESS_KEY_ID" }), target(3)])).item["transfer_id"] as string;
    const tooLong = "x".repeat(SECRET_VALUE_MAX_BYTES - 1) + "é";
    const serviceAccount = '{"type": "service_account"}';
    const delivered = await at.deliver(transferId, [
      { index: 0, value: tooLong },
      { index: 1, value: serviceAccount },
      { index: 2, value: VALUE },
    ]);
    const reasons = delivered.result === "recorded" ? delivered.entries.map((entry) => [entry?.status, entry?.reason]) : [];
    expect(reasons).toEqual([
      ["refused", "value_too_long"],
      ["refused", "cloud_key_not_allowed"],
      ["refused", "cloud_key_not_allowed"],
      // 送られなかった候補は「読めなかった」
      ["refused", "unreadable"],
    ]);
    // 同じ名前と値を secrets.create へ流すと、同じ理由で断られる
    for (const [name, value, reason] of [
      ["ACME_API_TOKEN", tooLong, "value_too_long"],
      ["AWS_CONFIG_FILE", serviceAccount, "cloud_key_not_allowed"],
      ["AWS_ACCESS_KEY_ID", VALUE, "cloud_key_not_allowed"],
    ] as const) {
      expect(await at.call(human(OWNER), "secrets.create", { holder: "user", name, kind: "env", delivery: "ask", description: "見本", project_ids: [], value })).toMatchObject({ ok: false, reason });
    }
    expect(at.encrypted).toEqual([]);
  });

  it("PC で読めなかった・上限を超えた候補は、その理由で返す", async () => {
    const at = setup();
    const transferId = (await at.confirm([target(0), target(1)])).item["transfer_id"] as string;
    const delivered = await at.deliver(transferId, [
      { index: 0, problem: "unreadable" },
      { index: 1, problem: "value_too_long" },
    ]);
    expect(delivered).toEqual({ result: "recorded", entries: [{ status: "refused", reason: "unreadable", secret_id: null }, { status: "refused", reason: "value_too_long", secret_id: null }] });
  });

  it("登録済みの名前は、置き換えを選べば値を置き換え、選ばなければ name_taken で残す", async () => {
    const at = setup();
    const existing = await at.call(human(OWNER), "secrets.create", { holder: "user", name: "ACME_API_TOKEN", kind: "env", delivery: "always", description: "社内の API", project_ids: [], value: "example-old-value" });
    const keep = (await at.confirm([target(0)])).item["transfer_id"] as string;
    expect(await at.deliver(keep, [{ index: 0, value: VALUE }])).toMatchObject({ entries: [{ status: "refused", reason: "name_taken" }] });
    const replace = (await at.confirm([target(0, { replace: true })])).item["transfer_id"] as string;
    expect(await at.deliver(replace, [{ index: 0, value: VALUE }])).toMatchObject({ entries: [{ status: "replaced", reason: null, secret_id: existing.item["secret_id"] }] });
    expect(at.encrypted).toEqual(["example-old-value", VALUE]);
    // 用途は置き換えても残し、値を入れ替えた日時を進める
    expect(await at.userSecrets()).toEqual([expect.objectContaining({ name: "ACME_API_TOKEN", description: "社内の API", value_updated_at: at.clock.iso(), version: 2 })]);
  });

  it("チームの置き場は持ち主だけが登録でき、置き場と team_id が食い違う行は not_found", async () => {
    const at = setup();
    const transferId = (await at.confirm([target(0, { holder: "team", team_id: TEAM }), target(3, { holder: "team", team_id: null })])).item["transfer_id"] as string;
    const delivered = await at.deliver(transferId, [
      { index: 0, value: VALUE },
      { index: 1, value: VALUE },
    ]);
    expect(delivered).toMatchObject({ entries: [{ status: "registered" }, { status: "refused", reason: "not_found" }] });
    expect((await at.read(human(OWNER), "secrets.list", { holder: "team", team_id: TEAM })).items.map((s) => s["name"])).toEqual(["ACME_API_TOKEN"]);
  });
});

const GROUP_B = `acg_${uuid(0xb)}` as const;
const DEFAULT = "default" as const;
const grouped = (at: ReturnType<typeof setup>, groups: readonly `acg_${string}`[] = [GROUP_B]) =>
  at.table.seed("users", writeRow(accountGroupsCodec, { schema_version: 1, version: 1, incarnation: INC, user_id: OWNER, default_name: "自社", groups: groups.map((group_id) => ({ group_id, name: "取引先 B" })) }));
const turnGroups = (at: ReturnType<typeof setup>, on: boolean) =>
  at.table.seed("saas", writeRow(globalFlagCodec, { schema_version: 1, version: 1, incarnation: INC, name: "account_groups", on, updated_at: new Date(T0).toISOString() }));

describe("登録先のアカウントグループ（docs/nd-factory/work-teams.md の「登録とつなぎ方」）", () => {
  const held = async (at: ReturnType<typeof setup>) => (await at.userSecrets()).map((secret) => [secret["name"], secret["account_group"], secret["version"]]).sort();
  const both = [{ index: 0, value: VALUE }, { index: 1, value: "example-other-value" }];

  it("同じ名前の候補 2 つを、別のグループへ登録でき、確定の一覧に登録先が出る", async () => {
    const at = setup();
    grouped(at);
    const confirmed = await at.confirm([target(0, { account_group: DEFAULT }), target(3, { name: "ACME_API_TOKEN", account_group: GROUP_B })]);
    expect((confirmed.item["entries"] as { account_group: string }[]).map((entry) => entry.account_group)).toEqual([DEFAULT, GROUP_B]);
    expect(await at.deliver(confirmed.item["transfer_id"] as string, both)).toMatchObject({ entries: [{ status: "registered" }, { status: "registered" }] });
    expect(await held(at)).toEqual([["ACME_API_TOKEN", GROUP_B, 1], ["ACME_API_TOKEN", DEFAULT, 1]]);
    // ほかのグループが在ることを、ミッションのセッションの AI には見せない
    expect(JSON.stringify((await at.transfers()).items)).toContain(GROUP_B);
    expect(JSON.stringify((await at.transfers(mission(OWNER))).items)).not.toContain("account_group");
  });

  it("同じ名前の重なりと置き換えは、登録先のグループの中だけで見る", async () => {
    const at = setup();
    grouped(at);
    const first = (await at.confirm([target(0, { account_group: DEFAULT }), target(3, { name: "ACME_API_TOKEN", account_group: GROUP_B })])).item["transfer_id"] as string;
    await at.deliver(first, both);
    const next = (await at.confirm([target(0, { account_group: GROUP_B, replace: true }), target(3, { name: "ACME_API_TOKEN", account_group: DEFAULT })])).item["transfer_id"] as string;
    expect(await at.deliver(next, both)).toMatchObject({ entries: [{ status: "replaced" }, { status: "refused", reason: "name_taken" }] });
    expect(await held(at)).toEqual([["ACME_API_TOKEN", GROUP_B, 2], ["ACME_API_TOKEN", DEFAULT, 1]]);
    // 「どのグループでも使う」にも、別に 1 つ登録できる
    const shared = (await at.confirm([target(0, { account_group: "any" })])).item["transfer_id"] as string;
    expect(await at.deliver(shared, [{ index: 0, value: VALUE }])).toMatchObject({ entries: [{ status: "registered" }] });
  });

  it("2 つ以上の人が指さなければ確定を断り、無いグループと、チームの置き場への指定は 404 にする。1 つの人は指さずに確定できる", async () => {
    const at = setup();
    expect(await at.confirm([target(0)])).toMatchObject({ ok: true });
    grouped(at);
    expect(await at.confirm([target(0)])).toEqual(refusal(400, "account_group_required"));
    expect(await at.confirm([target(0, { account_group: `acg_${uuid(0xc)}` })])).toEqual(refusal(404, "not_found"));
    expect(await at.confirm([target(0, { holder: "team", team_id: TEAM, account_group: GROUP_B })])).toEqual(refusal(404, "not_found"));
    expect(await at.confirm([target(0, { holder: "team", team_id: TEAM })])).toMatchObject({ ok: true });
  });

  it("確定の後にグループが消えたら、初めのグループへ入れずに断る", async () => {
    const at = setup();
    grouped(at);
    const transferId = (await at.confirm([target(0, { account_group: GROUP_B })])).item["transfer_id"] as string;
    grouped(at, []);
    expect(await at.deliver(transferId, [{ index: 0, value: VALUE }])).toMatchObject({ entries: [{ status: "refused", reason: "not_found" }] });
    expect(await at.userSecrets()).toEqual([]);
  });

  it("トグルが Off なら、グループを指す確定だけを断る", async () => {
    const at = setup();
    turnGroups(at, false);
    expect(await at.confirm([target(0, { account_group: DEFAULT })])).toEqual(refusal(404, "feature_disabled"));
    expect(await at.confirm([target(0)])).toMatchObject({ ok: true });
  });

  it("AI の案は、本人が確定で選んだグループへ登録し、選んだ先を案の行に残さない", async () => {
    const at = setup();
    grouped(at);
    const team = (await at.call(human(OWNER), "teams.create", { name: "ndf-home", solo: true })).item["team_id"] as Id<"team">;
    at.session({ team_id: team });
    await secretTransferPlansCreate({}, at.db, { machine_id: MCH, user_id: OWNER }, { session_id: SES, candidates: CANDIDATES, entries: [{ ...unlabelled(0), team_id: null, project_ids: [PRJ], note: PURPOSE }] }, at.now.ms, { clock: at.clock, audit: at.audit, webOrigin: null, direct: false });
    const [scan] = (await at.read(human(OWNER), "secret_scans.list", { machine_id: MCH })).items;
    const { plan_id } = scan!["plan"] as { plan_id: string };
    const applied = await at.call(human(OWNER), "setting_plans.apply", { plan_id, index: 0, change: { kind: "secret_transfer", machine_id: MCH, scan_id: scan!["scan_id"], entries: [target(0, { account_group: GROUP_B })] } });
    await at.deliver(applied.item["transfer_id"] as string, [{ index: 0, value: VALUE }]);
    expect(await held(at)).toEqual([["ACME_API_TOKEN", GROUP_B, 1]]);
    expect(JSON.stringify(at.table.rows("local").filter((row) => row["plan_id"] === plan_id))).not.toContain(GROUP_B);
  });
});

describe("AI・MCP の token・ほかの利用者からは、確定と値の送信ができない（T3）", () => {
  it("委任の確定は human_only、委任の読み出しとほかの人の確定と読み出しは 404", async () => {
    const at = setup();
    const scanId = await at.scanned();
    expect(await at.confirm([target(0)], delegation(OWNER), MCH, scanId)).toMatchObject({ status: 403, reason: "human_only" });
    expect(await at.confirm([target(0)], human(MEMBER), MCH, scanId)).toEqual(refusal(404, "not_found"));
    await at.confirm([target(0)], human(OWNER), MCH, scanId);
    expect(await at.transfers(delegation(OWNER))).toEqual(refusal(404, "not_found"));
    expect(await at.transfers(human(MEMBER))).toEqual(refusal(404, "not_found"));
  });

  it("確定の ID を当てても、ほかの PC とほかの人の PC からは値を受けない", async () => {
    const at = setup();
    const transferId = (await at.confirm([target(0)])).item["transfer_id"] as string;
    expect(await at.deliver(transferId, [{ index: 0, value: VALUE }], { machine_id: MCH2, user_id: OWNER })).toEqual({ result: "closed", entries: [] });
    expect(await at.deliver(transferId, [{ index: 0, value: VALUE }], { machine_id: MEMBER_MCH, user_id: MEMBER })).toEqual({ result: "closed", entries: [] });
    // 行は MACHINE#<マシン> の区切りにあり、持ち主の違うマシンの名乗りでも読めない
    expect(await at.deliver(transferId, [{ index: 0, value: VALUE }], { machine_id: MCH, user_id: MEMBER })).toEqual({ result: "closed", entries: [] });
    expect(at.encrypted).toEqual([]);
    expect(await hasSecretTransfers(at.db, MCH, at.now.ms)).toBe(true);
  });

  it("確定の後に席を外れたチームの置き場には登録しない", async () => {
    const at = setup();
    const transferId = (await at.confirm([target(0, { holder: "team", team_id: TEAM, project_ids: [] })])).item["transfer_id"] as string;
    await at.unseat(TEAM, OWNER);
    expect(await at.deliver(transferId, [{ index: 0, value: VALUE }])).toMatchObject({ entries: [{ status: "refused", reason: "not_found" }] });
    expect(at.encrypted).toEqual([]);
  });
});

describe("値を残さない（T1）", () => {
  it("確定・受け渡し・登録のどこでも、操作の記録とログと確定の行に値を書かず、記録とログに名前と場所を書かない", async () => {
    const at = setup();
    const transferId = (await at.confirm([target(0), target(1)])).item["transfer_id"] as string;
    await secretTransfersList(at.db, MCH, at.now.ms);
    await at.deliver(transferId, [
      { index: 0, value: VALUE },
      { index: 1, value: AWS_CONFIG },
    ]);
    await at.transfers();
    const audits = JSON.stringify(at.table.rows("audit" as never));
    const local = JSON.stringify(at.table.rows("local"));
    const logs = JSON.stringify(at.logs);
    for (const value of [VALUE, "sso_start_url"]) expect([audits, local, logs].join()).not.toContain(value);
    for (const text of ["ACME_API_TOKEN", "AWS_CONFIG_FILE", "~/.zshrc", "~/.aws/config"]) expect(audits + logs).not.toContain(text);
  });

  it("AI の案を設定の案として確定しても同じく登録でき、値は会話への文・案・確定の行・操作の記録・ログに出ない", async () => {
    const at = setup();
    const team = (await at.call(human(OWNER), "teams.create", { name: "ndf-home", solo: true })).item["team_id"] as Id<"team">;
    at.session({ team_id: team });
    const entry = { ...unlabelled(0), team_id: null, project_ids: [PRJ], note: "acme の API を呼ぶ作業に使う" };
    await secretTransferPlansCreate({}, at.db, { machine_id: MCH, user_id: OWNER }, { session_id: SES, candidates: CANDIDATES, entries: [entry] }, at.now.ms, { clock: at.clock, audit: at.audit, webOrigin: null, direct: false });
    // 案だけでは、マシンへ渡す確定ができない
    expect(await hasSecretTransfers(at.db, MCH, at.now.ms)).toBe(false);
    const [scan] = (await at.read(human(OWNER), "secret_scans.list", { machine_id: MCH })).items;
    const { plan_id } = scan!["plan"] as { plan_id: string };
    const applied = await at.call(human(OWNER), "setting_plans.apply", { plan_id, index: 0, change: { kind: "secret_transfer", machine_id: MCH, scan_id: scan!["scan_id"], entries: [target(0)] } });
    expect(await at.deliver(applied.item["transfer_id"] as string, [{ index: 0, value: VALUE }])).toMatchObject({ result: "recorded", entries: [{ status: "registered" }] });
    expect(await at.userSecrets()).toEqual([expect.objectContaining({ name: "ACME_API_TOKEN", description: PURPOSE })]);
    expect(JSON.stringify([at.table.rows("local"), at.table.rows("audit"), at.logs])).not.toContain(VALUE);
  });
});

// ミッションのセッションの中のコマンドが始める転送（secret-transfer.md の「相談しながら送る」。#2540）
describe("ミッションのセッションから、確定を待たずに転送する", () => {
  const SECOND_PRJ = `prj_${uuid(0x91)}` as Id<"prj">;
  const NOTE = "acme の API を呼ぶ作業に使う";
  const planEntry = (candidate: number, over: Partial<Target> = {}) => ({ ...unlabelled(candidate, over), team_id: (over.team_id ?? null) as Id<"team"> | null, project_ids: (over.project_ids ?? [PRJ]) as Id<"prj">[], note: NOTE });
  const missionSetup = async (over: { mission?: boolean; direct?: boolean; group?: SessionAccountGroup } = {}) => {
    const at = setup();
    at.project(SECOND_PRJ, TEAM);
    addRepository(at, SECOND_PRJ);
    const team = (await at.call(human(OWNER), "teams.create", { name: "ndf-home", solo: true })).item["team_id"] as Id<"team">;
    at.session({ team_id: team, ...(over.group === undefined ? {} : { account_group: over.group }), consultation: { theme_id: `thm_${uuid(0x71)}`, web: false, ...(over.mission === false ? {} : { mission: true as const }) } });
    // マシンの API の関数に許した表だけに触れ、値を暗号化しない
    const db = grantedDb(at.db);
    const scope = createApiScope(db);
    const posted: string[] = [];
    at.table.seed("local", writeRow(connectionCodec, { schema_version: 1, version: 1, incarnation: INC, user_id: OWNER, machine_id: MCH, connection_id: "conn-1", connected_at: new Date(T0).toISOString(), expire_at: Math.floor(T0 / 1000) + 7_200 } as never));
    const connections = { post: async (_id: string, data: string) => (posted.push(data), "sent" as const), delete: async () => {} };
    const checkTransfer = createTransferCheck({ visibleProjects: (p: Principal) => visibleProjectIds(p, scope), encrypt: () => Promise.reject(new Error("値を読む前に暗号化した")), isPrivateRepository: async () => true });
    const operate = createOperate({ scope, handlers: () => createLocalHandlers({ connections, flags: featureFlagsOf(db, at.clock, at.log) }) });
    const plan = (...entries: ReturnType<typeof planEntry>[]) =>
      secretTransferPlansCreate({ operate, checkTransfer }, db, { machine_id: MCH, user_id: OWNER }, { session_id: SES, candidates: CANDIDATES, entries }, at.now.ms, { clock: at.clock, audit: at.audit, webOrigin: null, direct: over.direct ?? true });
    const plans = async () => (await at.read(human(OWNER), "setting_plans.list", { machine_id: MCH, session_id: SES })).items;
    return { ...at, plan, plans, posted };
  };

  it("材料に選んでいないプロジェクトへも、本人が見られれば渡せる。案を作らずに PC を起こし、値が届くと登録される", async () => {
    const at = await missionSetup();
    const result = await at.plan(planEntry(0, { project_ids: [PRJ, SECOND_PRJ] }), planEntry(1, { holder: "team", team_id: TEAM, project_ids: [SECOND_PRJ] }));
    if (result.result !== "transferred") throw new Error(JSON.stringify(result));
    expect(await at.plans()).toEqual([]);
    expect(at.posted).toHaveLength(1);
    expect((await secretTransfersList(at.db, MCH, at.now.ms)).transfers.map((transfer) => transfer.transfer_id)).toEqual([result.transfer_id]);

    expect(await at.deliver(result.transfer_id, [{ index: 0, value: VALUE }, { index: 1, value: AWS_CONFIG }])).toMatchObject({ result: "recorded", entries: [{ status: "registered" }, { status: "registered" }] });
    expect(await at.userSecrets()).toEqual([expect.objectContaining({ name: "ACME_API_TOKEN", description: NOTE, project_ids: [PRJ, SECOND_PRJ] })]);
    // ツールの名前のものには、理由の文を用途として付けない
    expect((await at.read(human(OWNER), "secrets.list", { holder: "team", team_id: TEAM })).items).toEqual([expect.objectContaining({ name: "AWS_CONFIG_FILE", description: null, project_ids: [SECOND_PRJ] })]);
    // だれの転送かが操作の記録に残り、名前・場所・用途・値は残らない
    const audits = at.table.rows("audit") as Record<string, unknown>[];
    expect(audits.filter((row) => row["operation"] === "machine.secret_transfer_plans.create").map((row) => row["target_ids"])).toEqual([expect.arrayContaining([SES, result.transfer_id])]);
    for (const text of ["ACME_API_TOKEN", "~/.zshrc", NOTE, VALUE]) expect(JSON.stringify([audits, at.logs])).not.toContain(text);
  });

  it("2 つ以上の人の分は、そのセッションのグループに入れる。選ばずに始めたセッションとトグルが Off のときは、分けていることを書かずに断る", async () => {
    const at = await missionSetup({ group: GROUP_B });
    grouped(at);
    const result = await at.plan(planEntry(0));
    if (result.result !== "transferred") throw new Error(JSON.stringify(result));
    await at.deliver(result.transfer_id, [{ index: 0, value: VALUE }]);
    expect(await at.userSecrets()).toEqual([expect.objectContaining({ name: "ACME_API_TOKEN", account_group: GROUP_B })]);
    turnGroups(at, false);
    expect(await at.plan(planEntry(3))).toEqual({ result: "refused", reason: "not_found" });

    const unchosen = await missionSetup({ group: "none" });
    grouped(unchosen);
    expect(await unchosen.plan(planEntry(0))).toEqual({ result: "refused", reason: "not_found", index: 0 });
  });

  it("登録で断られるものは、値を読む前に、行の番号と理由を返して断る。1 行でも断られたら何も送らない", async () => {
    const at = await missionSetup();
    const first = await at.plan(planEntry(0));
    if (first.result !== "transferred") throw new Error(JSON.stringify(first));
    await at.deliver(first.transfer_id, [{ index: 0, value: VALUE }]);
    const good = planEntry(3);
    const cases: [ReturnType<typeof planEntry>, string][] = [
      [planEntry(0, { project_ids: [OTHER_PRJ] }), "not_found"],
      [planEntry(0, { holder: "team", team_id: OTHER_TEAM }), "not_found"],
      [planEntry(0), "name_taken"],
      [planEntry(0, { name: "GH_TOKEN" }), "name_not_allowed"],
      [{ ...planEntry(3, { name: "ACME_B_KEY" }), note: `ghp_${"Z".repeat(36)}` }, "description_looks_secret"],
    ];
    for (const [entry, reason] of cases) expect(await at.plan(good, entry), reason).toEqual({ result: "refused", reason, index: 1 });
    expect((await at.transfers()).items).toHaveLength(1);
    // 置き換えを選べば、同じ名前も送れる
    expect(await at.plan(planEntry(0, { replace: true }))).toMatchObject({ result: "transferred" });
  });

  it("転送を扱えない PC では、secret_transfers.create が断る理由をそのまま返す", async () => {
    const at = await missionSetup();
    at.machine(MCH, OWNER);
    expect(await at.plan(planEntry(0))).toEqual({ result: "refused", reason: "runtime_outdated" });
    expect((await at.transfers()).items).toEqual([]);
  });

  it("ミッションでないセッションと、始めた結果を読めない前の版の nd ランタイムでは、転送を始めずに案を残す", async () => {
    for (const over of [{ mission: false }, { direct: false }]) {
      const at = await missionSetup(over);
      expect(await at.plan(planEntry(0))).toMatchObject({ result: "recorded" });
      expect(await at.plans()).toHaveLength(1);
      expect((await at.transfers()).items).toEqual([]);
    }
  });
});

describe("HTTP の経路", () => {
  const confirmedRow = (transferId: string) => ({
    pk: `MACHINE#${MCH}`,
    sk: `SECRET_TRANSFER#${transferId}`,
    schema_version: 1,
    version: 1,
    incarnation: "5b9e2c4a-7d1f-4e3b-8a6c-0f2d4e6a8b1c",
    machine_id: MCH,
    transfer_id: transferId,
    user_id: OWNER,
    scan_id: `scn_${uuid(7)}`,
    state: "confirmed",
    entries: [{ target: unlabelled(0, { project_ids: [] }), kind: "env", location: "~/.zshrc", source_name: "ACME_API_TOKEN", result: null }],
    deliver_by: "2099-01-01T00:00:00.000Z",
    delivered_at: null,
    created_at: "2026-12-11T03:04:05.000Z",
    updated_at: "2026-12-11T03:04:05.000Z",
    expire_at: 4_102_444_800,
  });

  it("マシンが確定を読む。値の受け取りは、暗号化の権限を持たないマシンの API の関数では 503 で、何も登録しない", async () => {
    // マシンの API の関数も同じ束なので登録の部品を持つが、KMS の暗号化と表 secrets の書き込みの権限が無い
    const denied: SecretEncryptor = async () => {
      throw Object.assign(new Error("権限が無い: kms:Encrypt"), { name: "AccessDeniedException" });
    };
    const e = await newEnv({ local: { registerTransferred: createTransferRegister({ visibleProjects: async () => [], encrypt: denied, isPrivateRepository: async () => true }) } });
    const transferId = `stf_${uuid(0x71)}`;
    e.table.seed("local", confirmedRow(transferId));
    const { token, nonce } = await registerMachine(e);
    const listed = await send(e, { path: "/v1/machine/secret_transfers/list", body: {}, token, nonce });
    expect([listed.statusCode, bodyOf(listed)["transfers"]]).toEqual([200, [{ transfer_id: transferId, entries: [{ index: 0, kind: "env", location: "~/.zshrc", source_name: "ACME_API_TOKEN" }] }]]);
    const delivered = await send(e, { path: "/v1/machine/secret_transfers/deliver", body: { transfer_id: transferId, values: [{ index: 0, value: VALUE }] }, token, nonce: serverNonceOf(listed) });
    expect(delivered.statusCode).toBe(503);
    expect(e.table.rows("secrets")).toEqual([]);
  });

  it("ミッションのセッションの転送は、始めた結果を読めると知らせた nd ランタイムにだけ始め、断る理由を返す。ほかには案として残す", async () => {
    const result = async (features: string) => {
      const e = await newEnv({ local: { checkTransfer: async () => "name_taken" } });
      e.table.seed("teams", writeRow(teamCodec, { schema_version: 1, version: 1, incarnation: INC, team_id: TEAM, name: "ndf-home", plan: "unlimited", currency: "JPY", default_place: "machine", default_inference: "managed", solo: true, created_at: new Date(T0).toISOString() }));
      const { token, nonce } = await registerMachine(e);
      // 動いているコンテナの知らせの無いハートビートで止まった扱いにならないよう、登録の後に置く
      const w = world();
      w.session({ machine_id: ENDPOINT_MCH, consultation: { theme_id: `thm_${uuid(0x71)}`, web: false, mission: true } });
      e.table.seed("local", w.table.rows("local").find((row) => (row as Record<string, unknown>)["session_id"] === SES) as never);
      const body = { session_id: SES, candidates: CANDIDATES, entries: [{ ...unlabelled(0), note: PURPOSE }] };
      const response = await send(e, { path: "/v1/machine/secret_transfer_plans/create", body, token, nonce, features, version: "2026.1201.1200" });
      return [response.statusCode, bodyOf(response)["result"]];
    };
    expect(await result("secret_transfer,direct_transfer")).toEqual([200, { result: "refused", reason: "name_taken", index: 0 }]);
    expect(await result("secret_transfer")).toEqual([200, { result: "recorded", scan_id: expect.stringMatching(/^scn_/) }]);
  });

  it("登録の token と端末キーの署名の無い要求と、形の違う値は断る", async () => {
    const e = await newEnv();
    const transferId = `stf_${uuid(0x72)}`;
    e.table.seed("local", confirmedRow(transferId));
    const body = { transfer_id: transferId, values: [{ index: 0, value: VALUE }] };
    expect((await send(e, { path: "/v1/machine/secret_transfers/deliver", body, token: null })).statusCode).toBe(401);
    const { token, nonce } = await registerMachine(e);
    expect((await send(e, { path: "/v1/machine/secret_transfers/deliver", body, token, nonce, proof: false })).statusCode).toBe(401);
    const both = { transfer_id: transferId, values: [{ index: 0, value: VALUE, problem: "unreadable" }] };
    expect((await send(e, { path: "/v1/machine/secret_transfers/deliver", body: both, token, nonce })).statusCode).toBe(400);
    expect(e.table.row("local", { pk: `MACHINE#${MCH}`, sk: `SECRET_TRANSFER#${transferId}` })).toMatchObject({ state: "confirmed" });
  });
});
