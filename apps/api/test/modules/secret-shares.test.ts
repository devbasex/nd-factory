import { sessionSecrets } from "@nd-factory/contracts/machine-endpoint";
import type { MachineRow } from "@nd-factory/contracts/rows/local";
import { createOpeningKey } from "@nd-factory/core/sealed-code";
import { describe, expect, it } from "vitest";
import { sessionSecretsWanted } from "../../src/modules/local/containers.ts";
import { deliverSecrets, machineSecretNames } from "../../src/modules/local/session-secrets.ts";
import { readSessionSecrets } from "../../src/modules/secrets/delivery.ts";
import { purgeMovedProjectSecrets } from "../../src/modules/secrets/purge.ts";
import { dropShare, putShare, type Share } from "./secret-share-rows.ts";
import { human, id, MCH, OTHER_PRJ, OTHER_TEAM, OUTSIDER, OWNER, PRJ, refusal, SES, TEAM, world } from "./world.ts";

// 別のプロジェクトへ渡したシークレット（#3674）を、渡し先が使えることと、使えなくなること。元は OTHER_PRJ（OTHER_TEAM）、渡し先は PRJ（TEAM）。
// 渡し先のセッションを始める OWNER は、元のチームに席が無い

const [ME, SOURCE_OWNER] = [human(OWNER), human(OUTSIDER)];
const UNSHARED_PRJ = id("prj", 77) as typeof PRJ;
const source = { holder: "project", project_id: OTHER_PRJ };
const decrypt = async ({ ciphertext }: { ciphertext: Uint8Array }) => Buffer.from(ciphertext).toString("utf8");

async function setup(options: { isPrivate?: () => boolean } = {}) {
  const lines: string[] = [];
  const w = world({ encrypt: async (value) => ({ ciphertext: new Uint8Array(Buffer.from(value)) }), logSink: (line) => lines.push(line), ...options });
  w.machine(MCH, OWNER, { containers: "ready" });
  w.project(UNSHARED_PRJ, TEAM);
  const made = await w.call(SOURCE_OWNER, "secrets.create", { ...source, name: "ACME_API_KEY", kind: "env", delivery: "always", description: "見本の用途", value: "source-value-1" });
  const secret_id = made.item["secret_id"] as string;
  const share: Share = { secret_id, name: "ACME_API_KEY", from: { project: OTHER_PRJ, team: OTHER_TEAM }, to: { project: PRJ, team: TEAM } };
  const machineRow = () => w.table.row("local", { pk: `USER#${OWNER}`, sk: `MACHINE#${MCH}` }) as unknown as MachineRow;
  const create = (item: object = {}) => w.call(ME, "session_containers.create", { project_id: PRJ, machine_id: MCH, repository: "acme/web", ...item });
  // そのセッションが受け取った名前と値。渡らなければ、断った理由
  const receive = async (session_id: string) => {
    const key = await createOpeningKey("session-secrets");
    const delivered = await deliverSecrets(w.db, machineRow(), { session_id: session_id as never, generation: 1, public_key: key.publicKey }, w.now.ms, decrypt);
    return delivered.ok ? sessionSecrets.parse(JSON.parse(await key.open(delivered.sealed))).map(({ name, value }) => `${name}=${value}`) : delivered.refusal;
  };
  // 渡し先で次に始めるセッションが受け取るもの
  const next = async () => receive((await create()).item["session_id"] as string);
  const usableIn = async (projectId: string, teamId: string) => (await readSessionSecrets(w.db, { userId: null, projectId, teamId, accountGroup: undefined })).map(({ row }) => row.secret_id);
  const shareRows = () => w.table.rows("secrets").filter((row) => String(row["sk"]).startsWith("SHARED") || (row["pk"] === `HOLDER#${PRJ}` && String(row["sk"]).startsWith("NAME#")));
  const purge = (outOfTime: () => boolean = () => false) => purgeMovedProjectSecrets({ db: w.db, log: w.log }, outOfTime);
  const removeSource = async () => expect(await w.read(SOURCE_OWNER, "secrets.delete", { ...source, secret_id, version: 1 })).toMatchObject({ ok: true });
  // 渡されたものを含む組を置いて動いている、読み込みの仕組みのあるセッション
  const running = (ids: readonly string[]) => {
    w.session({ secret_ids: ids as never, live_secrets: true, resumed_at: new Date(w.now.ms).toISOString(), secrets_placed: { revision: 0, secret_ids: ids as never } });
    w.now.ms += 1000;
  };
  const wanted = () => sessionSecretsWanted(w.db, { row: machineRow() }, w.now.ms);
  return { ...w, lines, secret_id, share, machineRow, create, receive, next, usableIn, shareRows, purge, removeSource, running, wanted };
}

type World = Awaited<ReturnType<typeof setup>>;
// 元の側で、渡しが使えなくなる出来事
const ENDINGS: readonly (readonly [string, (w: World) => unknown])[] = [
  ["元のシークレットの削除", (w) => w.removeSource()],
  ["元のプロジェクトの移し", (w) => w.project(OTHER_PRJ, TEAM)],
  ["元のプロジェクトのアーカイブ", async (w) => expect(await w.read(SOURCE_OWNER, "projects.archive", { project_id: OTHER_PRJ, version: 1 })).toMatchObject({ ok: true })],
];

describe("渡し先のセッションへ渡す（#3674）", () => {
  it("渡しの行があるときだけ、渡し先のセッションが元の値を受け取り、渡していないプロジェクトには渡らない", async () => {
    const w = await setup();
    expect(await w.create({ secret_ids: [w.secret_id] })).toEqual(refusal(409, "state_mismatch"));
    await putShare(w.db, w.share);
    expect(await w.next()).toEqual(["ACME_API_KEY=source-value-1"]);
    expect(await w.usableIn(UNSHARED_PRJ, TEAM)).toEqual([]);
  });

  it("始めるページの一覧にはプロジェクトのものとして出し、元のプロジェクト・チーム・人を出さない。公開のリポジトリでは選択制にする", async () => {
    const w = await setup({ isPrivate: () => false });
    await putShare(w.db, w.share);
    const listed = await w.read(ME, "session_secrets.list", { project_id: PRJ, repository: "acme/web" });
    expect(listed.items).toMatchObject([{ secret_id: w.secret_id, name: "ACME_API_KEY", holder: "project", delivery: "ask", has_value: true }]);
    for (const hidden of [OTHER_PRJ, OTHER_TEAM, OUTSIDER]) expect(JSON.stringify(listed)).not.toContain(hidden);
  });

  it("元の値を入れ替えると、次のセッションが入れ替えた後の値を受け取る", async () => {
    const w = await setup();
    await putShare(w.db, w.share);
    expect(await w.read(SOURCE_OWNER, "secrets.update", { ...source, secret_id: w.secret_id, version: 1, value: "source-value-2" })).toMatchObject({ ok: true });
    expect(await w.next()).toEqual(["ACME_API_KEY=source-value-2"]);
  });

  it("渡しの行を消すと、次のセッションにも動いているセッションの組にも入らず、元ではそのまま使える", async () => {
    const w = await setup();
    await putShare(w.db, w.share);
    w.running([w.secret_id]);
    expect(await w.wanted()).toEqual([]);
    await dropShare(w.db, w.share);
    expect(await w.wanted()).toMatchObject([{ session_id: SES, revision: 1 }]);
    expect(await w.receive(SES)).toEqual([]);
    expect(await w.next()).toBe("nothing_chosen");
    expect(await w.usableIn(OTHER_PRJ, OTHER_TEAM)).toEqual([w.secret_id]);
  });

  it("渡されたものがそのままなら、チームのシークレットを渡すプロジェクトから外しただけでは、動いているセッションの組を変えない", async () => {
    const w = await setup();
    await putShare(w.db, w.share);
    const team = { holder: "team", team_id: TEAM };
    const made = await w.call(ME, "secrets.create", { ...team, name: "ACME_URL", kind: "env", delivery: "always", description: "見本の用途", value: "url-value-123", project_ids: [PRJ] });
    const teamSecret = made.item["secret_id"] as string;
    w.running([w.secret_id, teamSecret]);
    expect(await w.read(ME, "secrets.update", { ...team, secret_id: teamSecret, project_ids: [], version: 1 })).toMatchObject({ ok: true });
    expect(await w.wanted()).toEqual([]);
  });

  it.each(ENDINGS)("%sの直後から、行の片付けを待たずに渡らない", async (_name, end) => {
    const w = await setup();
    await putShare(w.db, w.share);
    await end(w);
    expect(await w.next()).toBe("nothing_chosen");
  });

  it("渡し先を別のチームへ移すと、移した先のチームには渡らない", async () => {
    const w = await setup();
    await putShare(w.db, w.share);
    expect(await w.usableIn(PRJ, TEAM)).toEqual([w.secret_id]);
    expect(await w.usableIn(PRJ, OTHER_TEAM)).toEqual([]);
  });

  it("解除した PC に渡した名前の一覧に、渡されたものを含め、セッションへ渡していなければ含めない", async () => {
    const w = await setup();
    await putShare(w.db, w.share);
    expect(await machineSecretNames(w.db, w.machineRow())).toEqual([]);
    w.running([w.secret_id]);
    expect(await machineSecretNames(w.db, w.machineRow())).toEqual(["ACME_API_KEY"]);
  });
});

describe("使えなくなった渡しの行を、定期ジョブが消す（#3674）", () => {
  // 元の削除は渡しの行も消す（secret-share-operations.test.ts）。残るのは、削除が渡しの行を読んだ直後に別の渡しが通ったとき
  const LEFT_BEHIND = ["渡しを残した元の削除", (w: World) => w.db.transactWrite([{ op: "delete", table: "secrets", key: { pk: `HOLDER#${OTHER_PRJ}`, sk: `SECRET#${w.secret_id}` }, condition: { kind: "exists", path: "pk" } } as never])] as const;
  it.each([LEFT_BEHIND, ...ENDINGS.slice(1), ["渡し先のプロジェクトの移し", (w: World) => w.project(PRJ, OTHER_TEAM)] as const])("%sの後に、3 つの行をまとめて消す", async (_name, end) => {
    const w = await setup();
    await putShare(w.db, w.share);
    await end(w);
    expect(w.shareRows()).toHaveLength(3);
    await w.purge();
    expect(w.shareRows()).toEqual([]);
    expect(w.lines.map((line) => JSON.parse(line) as Record<string, unknown>).find((r) => r["msg"] === "使えなくなったシークレットの渡しを消した")).toMatchObject({ deleted: 1, left: 0 });
    expect(w.lines.join("\n")).not.toContain("ACME_API_KEY");
  });

  it("使える渡しと元のシークレットは消さない", async () => {
    const w = await setup();
    await putShare(w.db, w.share);
    const before = w.table.rows("secrets");
    await w.purge();
    expect(w.table.rows("secrets")).toEqual(before);
    expect(await w.next()).toEqual(["ACME_API_KEY=source-value-1"]);
  });

  it("残り時間が足りなければ次の回へ回し、次の回が消す", async () => {
    const w = await setup();
    await putShare(w.db, w.share);
    await w.project(OTHER_PRJ, TEAM);
    // 行を読み終えた後に、残り時間が足りなくなる
    let calls = 0;
    await w.purge(() => (calls += 1) > 1);
    expect(w.shareRows()).toHaveLength(3);
    await w.purge();
    expect(w.shareRows()).toEqual([]);
  });
});
