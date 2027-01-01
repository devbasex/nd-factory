import { describe, expect, it } from "vitest";
import { appliedSettingChange, sessionSettingChange, settingChange } from "../src/rows/local/setting-proposals.ts";

// シークレットの入力のカードの案の形（#2184。docs/nd-factory/mission-scenarios.md の「守り」）。値の欄が無いことを固定する

const ENTRY = { kind: "secret_entry", place: { holder: "user", project_ids: [] }, name: "NPM_TOKEN", secret_kind: "env", delivery: "ask", tool: "npm", description: "見本の用途" };
const SECRET_ID = "sec_01890a5d-ac96-774b-bcce-000000000001";
const VALUE = "example-secret-value";
const SHAPES = [
  ["AI が書く案", sessionSettingChange, ENTRY],
  ["案の行", settingChange, ENTRY],
  ["確定", appliedSettingChange, { ...ENTRY, secret_id: SECRET_ID }],
] as const;

it("secret_move は、移す先を確定だけが持ち、AI の案と案の行には書けない", () => {
  const move = { kind: "secret_move", secret_id: SECRET_ID };
  for (const shape of [sessionSettingChange, settingChange]) expect([move, { ...move, account_group: "any" }].map((change) => shape.safeParse(change).success)).toEqual([true, false]);
  expect([move, { ...move, account_group: "any" }].map((change) => appliedSettingChange.safeParse(change).success)).toEqual([false, true]);
});

it("secret_share は、元のプロジェクト・名前・渡し先だけを持ち、値の欄を足すと案・案の行・確定のどれでも受けない", () => {
  const [project_id, to_project_id] = ["prj_01890a5d-ac96-774b-bcce-000000000011", "prj_01890a5d-ac96-774b-bcce-000000000012"];
  const share = { kind: "secret_share", project_id, name: "ACME_API_KEY", to_project_id };
  for (const shape of [sessionSettingChange, settingChange, appliedSettingChange]) {
    expect(shape.safeParse(share).success).toBe(true);
    for (const more of [{ value: VALUE }, { secret: VALUE }, { name: undefined }, { to_project_id: undefined }]) expect(shape.safeParse({ ...share, ...more }).success, JSON.stringify(more)).toBe(false);
  }
});

describe("secret_entry の形", () => {
  it.each(SHAPES)("%s は、値の無いものだけを受ける", (_name, shape, entry) => {
    expect(shape.safeParse(entry).success).toBe(true);
    for (const more of [{ value: VALUE }, { secret: VALUE }, { place: { ...entry.place, value: VALUE } }]) expect(shape.safeParse({ ...entry, ...more }).success, JSON.stringify(more)).toBe(false);
  });

  it("登録したシークレットの ID は確定だけが持つ（無い確定は API が断る。apps/api の setting-plans-held.test.ts）", () => {
    expect(sessionSettingChange.safeParse({ ...ENTRY, secret_id: SECRET_ID }).success).toBe(false);
    expect(settingChange.safeParse({ ...ENTRY, secret_id: SECRET_ID }).success).toBe(false);
    expect(appliedSettingChange.safeParse({ ...ENTRY, secret_id: SECRET_ID }).success).toBe(true);
  });
});
