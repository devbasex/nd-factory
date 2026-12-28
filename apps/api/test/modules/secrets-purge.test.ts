import { describe, expect, it } from "vitest";
import { purgeMovedProjectSecrets } from "../../src/modules/secrets/purge.ts";
import { human, OTHER_PRJ, OTHER_TEAM, OUTSIDER, OWNER, PRJ, TEAM, world } from "./world.ts";

// 移したかアーカイブしたプロジェクトのシークレットの行を、定期の処理が消す（#1206。docs/nd-factory/detail/secrets.md の「移したかアーカイブしたプロジェクトの行を消す」）

const [ME, OUT] = [human(OWNER), human(OUTSIDER)];
const settings = { kind: "env", delivery: "always", value: "acme-registry-value-1" };
const inProject = { holder: "project", project_id: PRJ };

function purgeWorld() {
  const lines: string[] = [];
  const w = world({ encrypt: async () => ({ ciphertext: new Uint8Array([1]) }), logSink: (line) => lines.push(line) });
  const purge = (outOfTime: () => boolean = () => false) => purgeMovedProjectSecrets({ db: w.db, log: w.log }, outOfTime);
  // 表 secrets の行を、区切りと種類（SECRET・VALUE・NAME・DELETED）で並べる
  const rows = () => w.table.rows("secrets").map((r) => `${String(r["pk"])} ${String(r["sk"]).split("#")[0]} ${String(r["team_id"] ?? "-")}`).sort();
  const create = async (principal: ReturnType<typeof human>, item: object) => (await w.call(principal, "secrets.create", { ...settings, description: "見本", ...item })).item["secret_id"];
  return { ...w, lines, purge, rows, create };
}

describe("移したかアーカイブしたプロジェクトのシークレットを消す", () => {
  it("移したプロジェクトの前のチームの行だけを消し、移した先のチームの行・ほかのプロジェクト・チームと利用者の置き場の行は残す", async () => {
    const w = purgeWorld();
    await w.create(ME, { ...inProject, name: "NPM_TOKEN" });
    await w.create(ME, { ...inProject, name: "DB_URL" });
    await w.create(ME, { holder: "team", team_id: TEAM, name: "NPM_TOKEN", project_ids: [PRJ] });
    await w.create(ME, { holder: "user", name: "NPM_TOKEN", project_ids: [PRJ] });
    await w.create(OUT, { holder: "project", project_id: OTHER_PRJ, name: "NPM_TOKEN" });
    w.project(PRJ, OTHER_TEAM);
    await w.create(OUT, { ...inProject, name: "NPM_TOKEN" });
    const ofPrj = (row: string) => row.startsWith(`HOLDER#${PRJ} `);
    const others = w.rows().filter((row) => !ofPrj(row));
    expect(w.rows().filter(ofPrj)).toHaveLength(9);

    await w.purge();

    // 前のチームの 2 件の行（シークレット・暗号文・名前）が消え、移した先のチームが登録した 1 件は暗号文とともに残る
    expect(w.rows().filter(ofPrj)).toEqual([`HOLDER#${PRJ} NAME ${OTHER_TEAM}`, `HOLDER#${PRJ} SECRET ${OTHER_TEAM}`, `HOLDER#${PRJ} VALUE -`]);
    expect(w.rows().filter((row) => !ofPrj(row))).toEqual(others);
    expect(others).toHaveLength(9);
    expect((await w.read(OUT, "secrets.list", inProject)).items.map((i) => i["name"])).toEqual(["NPM_TOKEN"]);
    expect(w.lines.map((l) => JSON.parse(l) as Record<string, unknown>).find((r) => r["msg"] === "移したかアーカイブしたプロジェクトのシークレットを消した")).toMatchObject({ deleted: 2, left: 0 });
  });

  it("アーカイブしたプロジェクトの行をすべて消し、消した記録の行は残す", async () => {
    const w = purgeWorld();
    await w.create(ME, { ...inProject, name: "NPM_TOKEN" });
    const removed = await w.create(ME, { ...inProject, name: "DB_URL" });
    expect(await w.read(ME, "secrets.delete", { ...inProject, secret_id: removed, version: 1 })).toMatchObject({ ok: true });
    expect(await w.read(ME, "projects.archive", { project_id: PRJ, version: 1 })).toMatchObject({ ok: true });

    await w.purge();

    expect(w.rows().filter((row) => row.startsWith(`HOLDER#${PRJ} `))).toEqual([`HOLDER#${PRJ} DELETED ${TEAM}`]);
  });

  it("動いているプロジェクトの行は消さず、何度呼んでも変わらない", async () => {
    const w = purgeWorld();
    await w.create(ME, { ...inProject, name: "NPM_TOKEN" });
    await w.create(OUT, { holder: "project", project_id: OTHER_PRJ, name: "NPM_TOKEN" });
    const before = w.rows();

    await w.purge();
    await w.purge();

    expect(w.rows()).toEqual(before);
    expect(before).toHaveLength(6);
  });

  it("残り時間が足りなければ消さずに次の回へ回し、次の回が消す", async () => {
    const w = purgeWorld();
    await w.create(ME, { ...inProject, name: "NPM_TOKEN" });
    w.project(PRJ, OTHER_TEAM);
    const before = w.rows();

    await w.purge(() => true);
    expect(w.rows()).toEqual(before);

    await w.purge();
    expect(w.rows()).toEqual([]);
  });
});
