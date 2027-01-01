import { describe, expect, it } from "vitest";
import { settingPlanRequest } from "../src/operations/machine/setting-proposals.ts";
import { readRow } from "../src/row-codec.ts";
import { appliedSettingChange, developmentSettingChange, importSettingChange, proposedSettingChange, sessionSettingChange, settingPlanCodec } from "../src/rows/local/setting-proposals.ts";
import { ROW_CASES } from "./fixtures/rows.ts";

// 後の版が書く設定の案の種類（#3984）。案の行としては読め、案の要求と確定の形では受けないことを固定する

const id = (kind: string) => `${kind}_01890a5d-ac96-774b-bcce-000000000011`;
const [project_id, team_id, user_id] = [id("prj"), id("team"), id("usr")];
const AWS = { role_arn: "arn:aws:iam::123456789012:role/acme-deploy", delivery: "ask" };
const ENTRY = { kind: "secret_entry", place: { holder: "project", project_id }, name: "ACME_SIGNING_KEY", secret_kind: "env", delivery: "ask", description: "見本の用途" };
const HELD = { ...ENTRY, held: id("hld") };
const SECRET = { target: { holder: "project", project_id }, name: "ACME_API_KEY" };

// 種類ごとの変更と、変える前の値
const LATER: readonly (readonly [change: { readonly kind: string; readonly [key: string]: unknown }, before: object])[] = [
  [{ kind: "secret_update", ...SECRET, delivery: "always", description: null }, { secret_id: id("sec"), secret_kind: "env", delivery: "ask", description: "前の用途" }],
  [{ kind: "secret_update", ...SECRET, target: { holder: "team", team_id }, secret_kind: "file" }, { description: null }],
  [{ kind: "secret_delete", ...SECRET, target: { holder: "user" } }, { secret_id: id("sec") }],
  [{ kind: "repository_remove", project_id, github_repo: "acme/docs" }, {}],
  [{ kind: "repository_documents", project_id, github_repo: "acme/docs", doc_branch: null, doc_paths: ["docs", "design"] }, { doc_branch: "main", doc_paths: ["docs"] }],
  [{ kind: "seat_update", team_id, user_id, role: "owner" }, { display_name: "acme-dev", role: "member" }],
  [{ kind: "seat_delete", team_id, user_id }, { display_name: "acme-dev", role: "member" }],
  [{ kind: "cloud_federation", project_id, aws: AWS, gcp: null }, { aws: null, gcp: { provider: "//iam.googleapis.com/projects/1/locations/global/workloadIdentityPools/acme-pool/providers/acme-provider", service_account: null, delivery: "always" } }],
  [HELD, {}],
];

const PLAN_ROW = ROW_CASES["setting_plan"]!.sample;
const rowWith = (change: object, before: object = {}) => ({ ...PLAN_ROW, changes: [{ change, before, names: { team: null, project: null, machine: null }, state: "open" }] });

describe("後の版が書く設定の案", () => {
  it.each(LATER)("%j の行を読める", (change, before) => {
    expect(readRow(settingPlanCodec, rowWith(change, before))).toMatchObject({ ok: true, row: { changes: [{ change, before }] } });
  });

  it.each(LATER)("%j は、案の要求でも確定でも受けない", (change) => {
    expect(settingPlanRequest.safeParse({ session_id: id("ses"), changes: [change] }).success).toBe(false);
    for (const shape of [proposedSettingChange, sessionSettingChange, developmentSettingChange, importSettingChange, appliedSettingChange]) expect(shape.safeParse(change).success).toBe(false);
    expect(appliedSettingChange.safeParse({ ...change, secret_id: id("sec") }).success).toBe(false);
  });

  it("held の無い secret_entry は、今のとおり案として受け、確定の形にもできる", () => {
    expect(settingPlanRequest.safeParse({ session_id: id("ses"), changes: [ENTRY] }).success).toBe(true);
    expect(appliedSettingChange.safeParse({ ...ENTRY, secret_id: id("sec") }).success).toBe(true);
  });

  it("シークレットの値を足した行は読まない", () => {
    for (const [change] of LATER.filter(([{ kind }]) => kind.startsWith("secret_"))) expect(readRow(settingPlanCodec, rowWith({ ...change, value: "example-secret-value" })).ok, change.kind).toBe(false);
  });
});
