import { localSessionCodec, secretScanCodec } from "@nd-factory/contracts/rows/local";
import { candidateOf } from "@nd-factory/contracts/secret-sources";
import { writeRow } from "@nd-factory/contracts/row-codec";
import type { Id } from "@nd-factory/core/ids";
import { describe, expect, it } from "vitest";
import { machineAuditItem } from "../../src/modules/machines/machine-auth.ts";
import { hasSecretScans, planNoticeText, secretScansList, secretScansUpdate, secretTransferPlansCreate } from "../../src/modules/local/secret-scans.ts";
import { bodyOf, heartbeatBody, newEnv, send, serverNonceOf } from "./machine-harness.ts";
import { delegation, human, INC, MCH, MEMBER, OTHER_PRJ, OWNER, PRJ, refusal, SES, T0, TEAM, uuid, world } from "./world.ts";

// PC の認証情報の候補を探す依頼と、マシンとの受け渡し（docs/nd-factory/secret-transfer.md の「操作と行」「守ること」）

const NOT_FOUND = refusal(404, "not_found");
const CANDIDATES = [
  candidateOf({ name: "ACME_API_TOKEN", kind: "env", location: "~/.zshrc", bytes: null, reason: "secret_suffix" }),
  candidateOf({ name: "SSH_PRIVATE_KEY_FILE", kind: "file", location: "~/.ssh/id_ed25519", bytes: 411, reason: "ssh_key", tool: "ssh" }),
];

const setup = () => {
  const logs: string[] = [];
  const w = world({ logSink: (line) => logs.push(line) });
  const create = (principal = human(OWNER), machineId: string = MCH) => w.call(principal, "secret_scans.create", { machine_id: machineId });
  const list = (principal = human(OWNER)) => w.read(principal, "secret_scans.list", { machine_id: MCH });
  const handed = async () => (await secretScansList(w.db, MCH, w.now.ms)).scans;
  const answer = (scanId: string, candidates = CANDIDATES) => secretScansUpdate(w.db, MCH, { scans: [{ scan_id: scanId as `scn_${string}`, candidates }] }, w.now.ms);
  const audits = () => JSON.stringify(w.table.rows("audit" as never));
  return { ...w, logs, create, list, handed, answer, audits };
};

describe("探す依頼と探した結果", () => {
  it("転送を扱えない前の版の PC でも、探す依頼は断らず、候補を受け取れる", async () => {
    const at = setup();
    at.machine(MCH, OWNER, { runtime_features: [] });
    const { item } = await at.create();
    expect(await at.handed()).toEqual([{ scan_id: item["scan_id"] }]);
    expect(await at.answer(item["scan_id"] as string)).toEqual(["recorded"]);
  });

  it("依頼する → マシンが依頼を受け取り候補を返す → フロントが名前・種類・場所・推す扱いを読む", async () => {
    const at = setup();
    const created = await at.create();
    expect(created).toMatchObject({ ok: true, item: { machine_id: MCH, state: "requested", candidates: [], scanned_at: null } });
    const scanId = created.item["scan_id"] as string;
    expect(await hasSecretScans(at.db, MCH, at.now.ms)).toBe(true);
    expect(await at.handed()).toEqual([{ scan_id: scanId }]);

    expect(await at.answer(scanId)).toEqual(["recorded"]);
    const listed = await at.list();
    expect(listed.items).toEqual([expect.objectContaining({ scan_id: scanId, state: "scanned", candidates: CANDIDATES })]);
    const [token, ssh] = listed.items[0]!["candidates"] as Record<string, unknown>[];
    expect(token).toMatchObject({ name: "ACME_API_TOKEN", kind: "env", location: "~/.zshrc", advice: "copy", selected: true });
    // SSH の秘密鍵は、はじめは選ばない（T5）
    expect(ssh).toMatchObject({ advice: "copy", reason: "ssh_key", selected: false });
    // 返し終えた依頼は、もう渡さない
    expect(await hasSecretScans(at.db, MCH, at.now.ms)).toBe(false);
    expect(await at.handed()).toEqual([]);
  });

  it("nd ランタイムが数えた候補の残りの数を返す。数を送らない前の版の返しでは付けない", async () => {
    const at = setup();
    const answerWith = async (rest: object) => {
      const scanId = (await at.create()).item["scan_id"] as `scn_${string}`;
      await secretScansUpdate(at.db, MCH, { scans: [{ scan_id: scanId, candidates: CANDIDATES, ...rest }] }, at.now.ms);
      return (await at.list()).items.find((item) => item["scan_id"] === scanId);
    };
    expect(await answerWith({ candidates_rest: 7 })).toMatchObject({ candidates: CANDIDATES, candidates_rest: 7 });
    expect(await answerWith({})).not.toHaveProperty("candidates_rest");
  });

  it("まだ候補を返していない依頼があれば、押し直しても新しく作らずにそれを返す。返した後は新しく探せる", async () => {
    const at = setup();
    const first = await at.create();
    const again = await at.create();
    expect(again.item["scan_id"]).toBe(first.item["scan_id"]);
    expect(await at.handed()).toHaveLength(1);
    await at.answer(first.item["scan_id"] as string);
    const next = await at.create();
    expect(next.item["scan_id"]).not.toBe(first.item["scan_id"]);
    expect((await at.list()).items.map((item) => item["scan_id"])).toEqual([next.item["scan_id"], first.item["scan_id"]]);
  });

  it("1 日を過ぎた依頼はマシンへ渡さず、フロントにも出さず、候補を返しても closed になる", async () => {
    const at = setup();
    const scanId = (await at.create()).item["scan_id"] as string;
    at.now.ms += 24 * 60 * 60_000;
    expect(await at.handed()).toEqual([]);
    expect(await hasSecretScans(at.db, MCH, at.now.ms)).toBe(false);
    expect((await at.list()).items).toEqual([]);
    expect(await at.answer(scanId)).toEqual(["closed"]);
  });

  it("無い依頼と、2 回目の候補は closed で返し、前の候補を書き換えない", async () => {
    const at = setup();
    const scanId = (await at.create()).item["scan_id"] as string;
    expect(await at.answer(`scn_${uuid(0x99)}`)).toEqual(["closed"]);
    expect(await at.answer(scanId)).toEqual(["recorded"]);
    expect(await at.answer(scanId, [])).toEqual(["closed"]);
    expect((await at.list()).items[0]!["candidates"]).toEqual(CANDIDATES);
  });
});

describe("本人だけ（T3・Value 9）", () => {
  it("ほかの人は依頼も読み出しも 404。持ち主の委任は読み出しが 404 で、依頼は人に限る操作として断られる", async () => {
    const at = setup();
    await at.create();
    expect(await at.create(human(MEMBER))).toEqual(NOT_FOUND);
    expect(await at.list(human(MEMBER))).toEqual(NOT_FOUND);
    expect(await at.list(delegation(OWNER))).toEqual(NOT_FOUND);
    expect(await at.create(delegation(OWNER))).toMatchObject({ status: 403, reason: "human_only" });
    expect(await at.handed()).toHaveLength(1);
  });
});

describe("値と名前を残さない（T1）", () => {
  it("操作の記録とログに、候補の名前と場所を書かない", async () => {
    const at = setup();
    const scanId = (await at.create()).item["scan_id"] as string;
    await at.answer(scanId);
    await at.list();
    const written = JSON.stringify([at.audits(), at.logs]);
    for (const text of ["ACME_API_TOKEN", "~/.zshrc", "id_ed25519"]) expect(written).not.toContain(text);
  });
});

describe("HTTP の経路", () => {
  it("マシンが依頼を読み、候補を返す。形の違う候補（値の欄を持つもの）は 400 で断る", async () => {
    const e = await newEnv();
    const first = await send(e, { body: heartbeatBody({}, e.key) });
    expect(first.statusCode).toBe(200);
    const token = bodyOf(first)["token"] as string;
    const listed = await send(e, { path: "/v1/machine/secret_scans/list", body: {}, token, nonce: serverNonceOf(first) });
    expect([listed.statusCode, bodyOf(listed)["scans"]]).toEqual([200, []]);
    const updated = await send(e, { path: "/v1/machine/secret_scans/update", body: { scans: [{ scan_id: `scn_${uuid(1)}`, candidates: CANDIDATES }] }, token, nonce: serverNonceOf(listed) });
    expect([updated.statusCode, bodyOf(updated)["results"]]).toEqual([200, ["closed"]]);
    const withValue = { scan_id: `scn_${uuid(1)}`, candidates: [{ ...CANDIDATES[0], value: "example-secret-value" }] };
    const invalid = await send(e, { path: "/v1/machine/secret_scans/update", body: { scans: [withValue] }, token, nonce: serverNonceOf(updated) });
    expect(invalid.statusCode).toBe(400);
  });
});

// 「ndf-home」のミッションでないセッションの中のコマンドが探した候補と、AI が書いた案（secret-transfer.md の「相談しながら送る」）。ミッションのセッションの転送は secret-transfers.test.ts にある
describe("相談しながら送る転送の案", () => {
  const SSO = candidateOf({ name: null, kind: "file", location: "~/.aws/sso/cache", bytes: null, reason: "session_login", tool: "aws_sso" });
  const GH = candidateOf({ name: "GH_TOKEN", kind: "env", location: "~/.zshrc", bytes: null, reason: "name_not_allowed" });
  const PLAN_CANDIDATES = [...CANDIDATES, SSO, GH];
  const planEntry = (candidate: number, over: Record<string, unknown> = {}) => ({ candidate, holder: "user" as const, team_id: null, name: "ACME_API_TOKEN", project_ids: [PRJ], delivery: "ask" as const, replace: false, note: "acme の API を呼ぶ作業に使う", ...over });

  const planSetup = async (over: { solo?: boolean; materials?: string[]; conversation?: boolean } = {}) => {
    const at = setup();
    at.machine(MCH, OWNER, { runtime_features: ["secret_transfer"] });
    const team = over.solo === false ? TEAM : ((await at.call(human(OWNER), "teams.create", { name: "ndf-home", solo: true })).item["team_id"] as Id<"team">);
    at.session({ team_id: team, ...(over.materials === undefined ? {} : { consultation: { theme_id: `thm_${uuid(0x71)}`, web: false, materials: over.materials as Id<"prj">[] } }) });
    if (over.conversation !== false) at.table.seed("local", writeRow(localSessionCodec, { schema_version: 1, version: 1, incarnation: INC, machine_id: MCH, container_id: SES, session_id: "organizer-1", name: "", role: "organizer", started_at: new Date(T0).toISOString(), files: {}, next_seq: 1, expire_at: Math.floor(T0 / 1000) + 86_400 }));
    const audit = (more: object) => machineAuditItem({ clock: at.clock }, { userId: OWNER, machineId: MCH, requestId: "req-1", operation: "machine.secret_transfer_plans.create", status: 200, reasons: [], outcome: "ok", targetIds: {}, ...more });
    const plan = (entries: ReturnType<typeof planEntry>[], sessionId: string = SES, rest: object = {}) =>
      secretTransferPlansCreate({}, at.db, { machine_id: MCH, user_id: OWNER }, { session_id: sessionId as Id<"ses">, candidates: PLAN_CANDIDATES, entries, ...rest }, at.now.ms, { clock: at.clock, audit, webOrigin: "https://app.example.com", direct: true });
    const inputs = () => at.table.rows("local" as never).filter((row) => (row as Record<string, unknown>)["origin"] === "secret_transfer_plan") as Record<string, unknown>[];
    // 案の付いた最新の探した結果と、その案の確定。人が確定した行は理由の文を持たない
    const latest = async () => (await at.list()).items[0] as { scan_id: string; plan: { plan_id: string | null } | null };
    const targetOf = ({ note: _, ...target }: ReturnType<typeof planEntry>) => target;
    const confirmedOf = (entry: ReturnType<typeof planEntry>) => ({ ...targetOf(entry), description: "acme の API の読み取り" });
    const apply = async (entries: ReturnType<typeof planEntry>[], over: { principal?: ReturnType<typeof human>; plan_id?: string; change?: object } = {}) => {
      const { scan_id, plan: open } = await latest();
      return at.call(over.principal ?? human(OWNER), "setting_plans.apply", { plan_id: over.plan_id ?? open?.plan_id, index: 0, change: { kind: "secret_transfer", machine_id: MCH, scan_id, entries: entries.map(confirmedOf), ...over.change } });
    };
    const transfers = async () => (await at.read(human(OWNER), "secret_transfers.list", { machine_id: MCH })).items;
    return { ...at, plan, inputs, latest, targetOf, confirmedOf, apply, transfers };
  };

  it("会話から探した候補の残りの数も、探した結果に残してフロントへ返す", async () => {
    const at = await planSetup();
    await at.plan([], SES, { candidates_rest: 9 });
    expect((await at.list()).items[0]).toMatchObject({ candidates: PLAN_CANDIDATES, candidates_rest: 9 });
  });

  it("案を受けると、探した結果に案が付いてフロントに出て、会話へ「フロントで読んで確定する」1 行だけを送る。確定の行は作らない", async () => {
    const at = await planSetup();
    const result = await at.plan([planEntry(0), planEntry(1, { name: "SSH_PRIVATE_KEY_FILE", project_ids: [], delivery: "always", note: "GitHub への push に使う" })]);
    expect(result).toMatchObject({ result: "recorded" });
    const [scan] = (await at.list()).items;
    expect(scan).toMatchObject({ state: "scanned", candidates: PLAN_CANDIDATES, plan: { session_id: SES, entries: [planEntry(0), expect.objectContaining({ candidate: 1, delivery: "always" })] } });
    // 会話へは決まった 1 行だけ。名前・場所は書かない
    const [input] = at.inputs();
    expect(input).toMatchObject({ container_id: SES, session_id: "organizer-1", state: "pending" });
    expect(input!["answers"]).toEqual([planNoticeText("https://app.example.com")]);
    expect(String(input!["answers"])).toContain("https://app.example.com/me?item=secrets");
    for (const text of ["ACME_API_TOKEN", "SSH_PRIVATE_KEY_FILE", "~/.zshrc", "id_ed25519"]) expect(String(input!["answers"])).not.toContain(text);
    // 案は設定の案の行に 1 つだけ残り、探した結果の行には書かない
    const plans = (await at.read(human(OWNER), "setting_plans.list", { machine_id: MCH, session_id: SES })).items;
    expect(plans).toEqual([expect.objectContaining({ plan_id: (scan!["plan"] as { plan_id: string }).plan_id, direct: false, changes: [expect.objectContaining({ state: "open", change: expect.objectContaining({ kind: "secret_transfer", scan_id: scan!["scan_id"] }) })] })]);
    expect((at.table.rows("local") as Record<string, unknown>[]).filter((row) => String(row["sk"]).startsWith("SECRET_SCAN#")).map((row) => row["plan"])).toEqual([undefined]);
    // 案は何も送らない。確定はフロントの本人の操作だけ（T2・T3）
    expect((await at.read(human(OWNER), "secret_transfers.list", { machine_id: MCH })).items).toEqual([]);
  });

  it("設定の案として確定すると、人が直した行だけの転送の確定ができる。2 回は確定できず、探した結果はその後も読める", async () => {
    const at = await planSetup();
    await at.plan([planEntry(0)]);
    const planId = (await at.latest()).plan!.plan_id!;
    const edited = [planEntry(0, { name: "ACME_TOKEN", delivery: "always" }), planEntry(1, { name: "SSH_PRIVATE_KEY_FILE" })];
    const applied = await at.apply(edited);
    expect(applied).toMatchObject({ ok: true, item: { plan_id: planId, index: 0, transfer_id: expect.stringMatching(/^stf_/) } });
    expect(await at.transfers()).toEqual([expect.objectContaining({ transfer_id: applied.item["transfer_id"], state: "confirmed", entries: edited.map((entry) => expect.objectContaining({ target: at.targetOf(entry), result: null })) })]);

    expect((await at.latest()).plan).toBeNull();
    expect(await at.apply(edited, { plan_id: planId })).toEqual(refusal(409, "state_mismatch"));
    expect(await at.transfers()).toHaveLength(1);
    // 記録には案と確定の ID が残り、名前と場所と理由の文は、記録にもログにも出ない
    const audits = at.audits();
    for (const id of [planId, applied.item["transfer_id"] as string]) expect(audits).toContain(id);
    for (const text of ["ACME_TOKEN", "ACME_API_TOKEN", "~/.zshrc", "id_ed25519", "acme の API"]) expect(audits + at.logs.join()).not.toContain(text);
  });

  it("転送の案の確定は、本人のログインだけで、案と同じ探した結果にだけ通り、断る理由は直の確定と同じ", async () => {
    const at = await planSetup();
    const entries = [planEntry(0)];
    await at.plan(entries);
    expect(await at.apply(entries, { principal: delegation(OWNER) as never })).toMatchObject({ status: 403, reason: "human_only" });
    expect(await at.apply(entries, { principal: human(MEMBER) })).toEqual(NOT_FOUND);
    expect(await at.apply(entries, { change: { scan_id: `scn_${uuid(0x97)}` } })).toEqual(refusal(409, "state_mismatch"));
    expect(await at.apply([planEntry(3)])).toEqual(refusal(400, "not_copyable"));
    expect(await at.apply(entries, { change: { value: "example-secret-value" } })).toMatchObject({ ok: false, reason: "item_invalid" });
    at.machine(MCH, OWNER);
    expect(await at.apply(entries)).toEqual(refusal(409, "runtime_outdated"));
    expect(await at.transfers()).toEqual([]);
    expect((await at.latest()).plan).not.toBeNull();
  });

  it("前の版が探した結果の行に書いた案は、plan_id の無い案として読め、secret_transfers.create で確定できる", async () => {
    const at = await planSetup();
    const now = new Date(T0).toISOString();
    const scanId = `scn_${uuid(0x96)}` as const;
    at.table.seed("local", writeRow(secretScanCodec, { schema_version: 1, version: 1, incarnation: INC, machine_id: MCH, scan_id: scanId, state: "scanned", candidates: PLAN_CANDIDATES, scanned_at: now, plan: { session_id: SES, entries: [planEntry(0)], created_at: now }, created_at: now, updated_at: now, expire_at: Math.floor(T0 / 1000) + 86_400 }));
    expect(await at.latest()).toMatchObject({ scan_id: scanId, plan: { plan_id: null, session_id: SES, entries: [planEntry(0)] } });
    expect(await at.call(human(OWNER), "secret_transfers.create", { machine_id: MCH, scan_id: scanId, entries: [at.confirmedOf(planEntry(0))] })).toMatchObject({ ok: true });
    expect(await at.transfers()).toHaveLength(1);
  });

  it("候補だけ（案の行が空）なら、探した結果を残し、会話へは送らない", async () => {
    const at = await planSetup();
    expect(await at.plan([])).toMatchObject({ result: "recorded" });
    expect((await at.list()).items[0]).toMatchObject({ candidates: PLAN_CANDIDATES, plan: null });
    expect(at.inputs()).toEqual([]);
  });

  it("渡すプロジェクトは、セッションのプロジェクトと人が材料に選んだプロジェクトだけを残す", async () => {
    const at = await planSetup({ materials: [OTHER_PRJ] });
    const unknown = `prj_${uuid(0x99)}`;
    await at.plan([planEntry(0, { project_ids: [PRJ, OTHER_PRJ, unknown] })]);
    expect(((await at.list()).items[0]!["plan"] as { entries: { project_ids: string[] }[] }).entries[0]!.project_ids).toEqual([PRJ, OTHER_PRJ]);
    const plain = await planSetup();
    await plain.plan([planEntry(0, { project_ids: [PRJ, OTHER_PRJ] })]);
    expect(((await plain.list()).items[0]!["plan"] as { entries: { project_ids: string[] }[] }).entries[0]!.project_ids).toEqual([PRJ]);
  });

  it("「ndf-home」でないセッション・動いていないセッション・「写す」でない候補を指す案は断り、何も残さない", async () => {
    const company = await planSetup({ solo: false });
    expect(await company.plan([planEntry(0)])).toEqual({ result: "refused", reason: "not_solo" });
    expect(await company.plan([])).toEqual({ result: "refused", reason: "not_solo" });
    expect((await company.list()).items).toEqual([]);

    const at = await planSetup();
    expect(await at.plan([planEntry(0)], `ses_${uuid(0x98)}`)).toEqual({ result: "refused", reason: "not_found" });
    for (const candidate of [2, 3, 9]) expect(await at.plan([planEntry(candidate)])).toEqual({ result: "refused", reason: "not_copyable" });
    expect((await at.list()).items).toEqual([]);
    expect(at.inputs()).toEqual([]);
  });

  it("ほかの人と委任は、案の付いた探した結果を読めない（Value 9）", async () => {
    const at = await planSetup();
    await at.plan([planEntry(0)]);
    expect(await at.list(human(MEMBER))).toEqual(NOT_FOUND);
    expect(await at.list(delegation(OWNER))).toEqual(NOT_FOUND);
  });

  it("HTTP: 動いていないセッションの案は refused で返し、値の欄を持つ案は 400 で断る", async () => {
    const e = await newEnv();
    const first = await send(e, { body: heartbeatBody({}, e.key) });
    const token = bodyOf(first)["token"] as string;
    const body = { session_id: SES, candidates: CANDIDATES, entries: [planEntry(0)] };
    const refused = await send(e, { path: "/v1/machine/secret_transfer_plans/create", body, token, nonce: serverNonceOf(first) });
    expect([refused.statusCode, bodyOf(refused)["result"]]).toEqual([200, { result: "refused", reason: "not_found" }]);
    const withValue = { ...body, entries: [{ ...planEntry(0), value: "example-secret-value" }] };
    expect((await send(e, { path: "/v1/machine/secret_transfer_plans/create", body: withValue, token, nonce: serverNonceOf(refused) })).statusCode).toBe(400);
  });
});
