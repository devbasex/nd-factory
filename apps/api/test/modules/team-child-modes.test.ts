import { writeRow } from "@nd-factory/contracts/row-codec";
import { globalFlagCodec } from "@nd-factory/contracts/rows/saas";
import { GUARDIAN_PROMISE_VERSION } from "@nd-factory/contracts/values";
import { describe, expect, it } from "vitest";
import { delegation, human, INC, MEMBER, mission, OUTSIDER, OWNER, refusal, T0, TEAM, world } from "./world.ts";

// チャイルドモードを許すチーム（team_child_modes.update。docs/nd-factory/kids-mode.md の「チャイルドモードを許すチーム」）

const AT = "2026-12-01T00:00:00.000Z";
const OPERATION = "team_child_modes.update";

function setup(on = true) {
  const w = world();
  if (on) w.table.seed("saas", writeRow(globalFlagCodec, { schema_version: 1, version: 1, incarnation: INC, name: "guide.kids_mode", on: true, updated_at: AT }));
  const teamRow = () => w.table.row("teams", { pk: `TEAM#${TEAM}`, sk: "TEAM" })!;
  const allow = (over: object = {}, who = human(OWNER)) => w.read(who, OPERATION, { team_id: TEAM, version: teamRow()["version"], child_mode: true, promise_version: GUARDIAN_PROMISE_VERSION, ...over });
  const stop = (who = human(OWNER)) => w.read(who, OPERATION, { team_id: TEAM, version: teamRow()["version"], child_mode: false });
  const consents = () => w.table.rows("teams").filter((row) => String(row["sk"]).startsWith("CONSENT#"));
  const team = async () => (await w.read(human(OWNER), "teams.get", { team_id: TEAM })).item;
  return { ...w, allow, stop, consents, team };
}

describe("チャイルドモードを許す", () => {
  it("持ち主が許すと teams.get に印が付き、だれが・いつ・どの版の約束に同意したかが 1 行残る", async () => {
    const w = setup();
    expect(await w.team()).not.toHaveProperty("child_mode");
    expect(await w.allow()).toMatchObject({ ok: true, item: { team_id: TEAM, child_mode: true } });
    expect(await w.team()).toMatchObject({ child_mode: true });
    expect(w.consents()).toEqual([expect.objectContaining({ team_id: TEAM, agreed_by: OWNER, agreed_at: new Date(T0).toISOString(), promise_version: GUARDIAN_PROMISE_VERSION })]);
  });

  it("やめても同意は残り、もう一度許すと前の行を変えずに 1 行増える", async () => {
    const w = setup();
    await w.allow();
    const [first] = w.consents();
    expect(await w.stop()).toMatchObject({ ok: true, item: { child_mode: false } });
    expect(await w.team()).not.toHaveProperty("child_mode");
    expect(w.consents()).toEqual([first]);
    w.now.ms += 1000;
    await w.allow();
    expect(w.consents()).toHaveLength(2);
    expect(w.consents()).toContainEqual(first);
  });

  it.each([
    ["メンバー", human(MEMBER), 403, "role_insufficient"],
    ["席の無い人", human(OUTSIDER), 404, "not_found"],
    ["持ち主の委任", delegation(OWNER), 403, "human_only"],
    ["持ち主のミッションの証明", mission(OWNER), 403, "human_only"],
  ])("%s は、許すこともやめることもできず、何も書かれない", async (_who, principal, status, reason) => {
    const w = setup();
    expect(await w.allow({}, principal)).toMatchObject({ status, reason });
    expect(await w.stop(principal)).toMatchObject({ status, reason });
    expect(await w.team()).not.toHaveProperty("child_mode");
    expect(w.consents()).toEqual([]);
  });

  it("同意した版が無いか今の版と違えば 400、読んだチームの版が古ければ 409 で、同意も残らない", async () => {
    const w = setup();
    expect(await w.allow({ promise_version: undefined })).toMatchObject({ ok: false, status: 400 });
    expect(await w.allow({ promise_version: GUARDIAN_PROMISE_VERSION + 1 })).toMatchObject({ ok: false, status: 400 });
    expect(await w.allow({ version: 99 })).toMatchObject(refusal(409, "version_mismatch"));
    expect(w.consents()).toEqual([]);
  });

  it("トグル guide.kids_mode が Off の環境では 404 feature_disabled で、何も書かれない", async () => {
    const w = setup(false);
    expect(await w.allow()).toMatchObject(refusal(404, "feature_disabled"));
    expect(w.consents()).toEqual([]);
  });

  it("名前を変えても、チャイルドモードの印は残る", async () => {
    const w = setup();
    const { item } = await w.allow();
    expect(await w.read(human(OWNER), "teams.update", { team_id: TEAM, name: "acme-new", version: item["version"] })).toMatchObject({ ok: true });
    expect(await w.team()).toMatchObject({ name: "acme-new", child_mode: true });
  });
});
