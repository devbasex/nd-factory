import { connectorAppKey, connectorCompanyKey } from "@nd-factory/contracts/rows/connectors";
import type { Principal } from "@nd-factory/core/auth";
import { describe, expect, it } from "vitest";
import { API_FN_CONNECTOR_GRANTS, MACHINE_API_GRANTS } from "../../../../packages/contracts/test/fixtures/machine-tables.ts";
import { grantedDb } from "../../../../packages/core/test/fakes/granted-db.ts";
import { createConnectorCipher } from "../../src/modules/connectors/cipher.ts";
import { fakeKms, flagRows } from "./connector-harness.ts";
import { delegation, human, MEMBER, mission, OUTSIDER, OWNER, refusal, TEAM, world } from "./world.ts";

// チームの会社の操作（docs/nd-factory/connector-connections.md の「チームの会社の操作」）。偽にするのは表の中身と KMS だけである

const [ME, HIM] = [human(OWNER), human(MEMBER)];
const VALUES = { company_domains: ["example.com", "example.org"], google_cloud_projects: ["acme-prod", "example.com:acme-data"], aws_accounts: ["123456789012"] };
const UNSET = { team_id: TEAM, company_domains: [], google_cloud_projects: [], aws_accounts: [], version: null };
const APP = { team_id: TEAM, connector: "figma", client_id: "acme-client", client_secret: "acme-secret" };

function setup({ on = ["connectors", "connectors.figma"] }: { on?: readonly string[] } = {}) {
  const w = world({ sealAppSecret: createConnectorCipher("acme-key", fakeKms()).sealAppSecret });
  for (const row of flagRows(on)) w.table.seed("saas", row);
  // 表 connectors は、スタックが api-fn に許す操作の外を拒む
  const others = Object.fromEntries(["users", "teams", "projects", "saas", "audit", "idempotency", "secrets", "local"].map((name) => [name, [...MACHINE_API_GRANTS.local!]]));
  Object.assign(w.deps, { db: grantedDb(w.db, { ...others, connectors: API_FN_CONNECTOR_GRANTS }) });
  return {
    ...w,
    get: (by: Principal = ME) => w.read(by, "connector_companies.get", { team_id: TEAM }),
    update: (item: object = {}, by: Principal = ME) => w.read(by, "connector_companies.update", { team_id: TEAM, ...VALUES, version: null, ...item }),
    register: (item: object = {}, by: Principal = ME) => w.call(by, "connector_apps.create", { ...APP, ...item }),
    row: () => w.table.row("connectors", connectorCompanyKey({ holder_id: TEAM })),
    app: () => w.table.row("connectors", connectorAppKey({ holder_id: TEAM, connector: "figma" })),
  };
}

describe("チームの会社のドメインと使ってよい先", () => {
  it("オーナーが保存すると、オーナーもメンバーも同じ値を読み直せる", async () => {
    const w = setup();
    expect(await w.get()).toEqual({ ok: true, item: UNSET });
    const saved = { ok: true, item: { team_id: TEAM, ...VALUES, version: 1 } };
    expect(await w.update()).toEqual(saved);
    expect([await w.get(), await w.get(HIM)]).toEqual([saved, saved]);
    expect(w.row()).toMatchObject({ updated_by: OWNER });
    const next = { company_domains: ["example.org"], google_cloud_projects: [], aws_accounts: [] };
    await w.update({ ...next, version: 1 });
    expect(await w.get()).toEqual({ ok: true, item: { team_id: TEAM, ...next, version: 2 } });
  });

  it("メンバー・委任・ミッションのセッションの AI の変更は断られ、値が変わらない。チームの外の人には見えない", async () => {
    const w = setup();
    await w.update();
    const before = w.row();
    const change = { company_domains: ["example.net"], version: 1 };
    const outsider = human(OUTSIDER);
    expect(await w.update(change, HIM)).toEqual(refusal(403, "role_insufficient"));
    for (const ai of [delegation(OWNER), mission(OWNER)]) expect(await w.update(change, ai)).toMatchObject({ status: 403, reason: "human_only" });
    expect([await w.update(change, outsider), await w.get(outsider), await w.get(delegation(OWNER))]).toEqual(Array(3).fill(refusal(404, "not_found")));
    expect(w.row()).toEqual(before);
  });

  it("読んだ後に変わっていれば、上書きせずに断る", async () => {
    const w = setup();
    await w.update();
    const before = w.row();
    for (const version of [null, 2]) expect(await w.update({ company_domains: ["example.net"], version })).toEqual(refusal(409, "version_mismatch"));
    expect(w.row()).toEqual(before);
  });

  it.each([
    ["空のドメイン", { company_domains: [] }],
    ["空の文字列のドメイン", { company_domains: [""] }],
    ["サブドメインを含める印", { company_domains: ["*.example.com"] }],
    ["形の違うプロジェクト", { google_cloud_projects: ["Acme"] }],
    ["形の違うアカウント", { aws_accounts: ["1234"] }],
  ])("%sは、保存しない", async (_name, item) => {
    const w = setup();
    expect((await w.update(item)).ok).toBe(false);
    expect(w.row()).toBeUndefined();
  });

  it.each([[[]], [["connectors"]], [["connectors.figma"]]])("On のトグルが %j だけなら、読む操作も変える操作も断る", async (on) => {
    const w = setup({ on });
    expect([await w.get(), await w.update()]).toEqual(Array(2).fill(refusal(404, "feature_disabled")));
    expect(w.row()).toBeUndefined();
  });
});

describe("アプリの登録に添える会社のドメイン", () => {
  it("添えると同じ行に保存し、使ってよい先は変えない", async () => {
    const w = setup();
    await w.update();
    expect(await w.register({ company_domains: ["example.net"] })).toMatchObject({ ok: true });
    expect(await w.get()).toEqual({ ok: true, item: { team_id: TEAM, ...VALUES, company_domains: ["example.net"], version: 2 } });
  });

  it("まだ決めていないチームでも、添えたドメインを保存する", async () => {
    const w = setup();
    expect(await w.register({ company_domains: ["example.com"] })).toMatchObject({ ok: true });
    expect(await w.get()).toEqual({ ok: true, item: { ...UNSET, company_domains: ["example.com"], version: 1 } });
  });

  it("Google は、会社のドメインが空のチームでは、添えるまで登録を断る", async () => {
    const w = setup({ on: ["connectors", "connectors.google_workspace"] });
    const google = (item: object) => w.register({ connector: "google_workspace", ...item });
    expect(await google({})).toEqual(refusal(409, "domain_missing"));
    expect(await google({ company_domains: [] })).toMatchObject({ ok: false, status: 400 });
    expect(await w.read(ME, "connector_apps.list", { team_id: TEAM })).toMatchObject({ items: [] });
    expect(w.row()).toBeUndefined();
    expect(await google({ company_domains: ["example.com"] })).toMatchObject({ ok: true });
    expect(await w.get()).toMatchObject({ item: { company_domains: ["example.com"] } });
  });

  it("Google も、会社のドメインを決めてあるチームでは、省いて登録でき、値は変わらない", async () => {
    const w = setup({ on: ["connectors", "connectors.google_workspace"] });
    await w.update();
    expect(await w.register({ connector: "google_workspace" })).toMatchObject({ ok: true });
    expect(await w.get()).toMatchObject({ item: { ...VALUES, version: 1 } });
  });

  it("会社を見分けない種類では、省くと、会社の値を変えずに登録する", async () => {
    const w = setup();
    expect(await w.register()).toMatchObject({ ok: true });
    expect(w.row()).toBeUndefined();
  });

  it("登録が断られたら、添えたドメインも保存しない", async () => {
    const w = setup();
    expect(await w.register({ company_domains: ["example.com"] }, HIM)).toEqual(refusal(403, "role_insufficient"));
    expect(await w.register({ company_domains: ["example.com"] }, mission(OWNER))).toMatchObject({ status: 403, reason: "human_only" });
    expect([w.row(), w.app()]).toEqual([undefined, undefined]);
  });
});
