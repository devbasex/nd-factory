import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { DUMMY_DIR, flatJson, GENERATED_DIR, GenerateError, generateArtifacts, generateArtifactsFor, json, operationFiles } from "../scripts/generate.ts";
import { idOf } from "../src/ids.ts";
import { defineOperation, type OperationDef, okItem } from "../src/operation.ts";
import { OPERATIONS } from "../src/operations/index.ts";
import { money } from "../src/values.ts";
import { FIXTURE_OPERATIONS } from "./fixtures/operations.ts";
import { FIXTURE_REVIEW_ANSWER } from "./fixtures/screen-operations.ts";

const OUTPUTS = ["packages/contracts/schema/settings.schema.json", "infra/settings.example.json", "docs/operations/setup.md", "packages/contracts/schema/approval-evidence.schema.json", "packages/contracts/schema/help.schema.json", "packages/contracts/schema/help-page.schema.json"];
// 操作の表からの生成物。ダミーは index.json と、形を書いた操作の分だけ
const GENERATED = [
  `${GENERATED_DIR}/mission-scenarios.json`,
  `${GENERATED_DIR}/mission-scenario-files.json`,
  `${GENERATED_DIR}/operations.schema.json`,
  `${GENERATED_DIR}/openapi.json`,
  `${GENERATED_DIR}/mcp-tools.json`,
  `${GENERATED_DIR}/routes.json`,
  `${DUMMY_DIR}/index.json`,
  `${DUMMY_DIR}/sessions.create.json`,
  `${DUMMY_DIR}/sessions.delete.json`,
  `${DUMMY_DIR}/users.get.json`,
  `${DUMMY_DIR}/users.update.json`,
  `${DUMMY_DIR}/login_links.create.json`,
  `${DUMMY_DIR}/logins.create.json`,
  `${DUMMY_DIR}/logins.delete.json`,
  `${DUMMY_DIR}/users.delete.json`,
  `${DUMMY_DIR}/allowed_domains.list.json`,
  `${DUMMY_DIR}/allowed_domains.create.json`,
  `${DUMMY_DIR}/allowed_domains.delete.json`,
  `${DUMMY_DIR}/local_browsers.list.json`,
  `${DUMMY_DIR}/local_browsers.create.json`,
  `${DUMMY_DIR}/local_browsers.update.json`,
  `${DUMMY_DIR}/local_browsers.report.json`,
  `${DUMMY_DIR}/local_browsers.delete.json`,
  `${DUMMY_DIR}/plugins.list.json`,
  `${DUMMY_DIR}/plugins.create.json`,
  `${DUMMY_DIR}/plugins.update.json`,
  `${DUMMY_DIR}/plugins.delete.json`,
  `${DUMMY_DIR}/teams.list.json`,
  `${DUMMY_DIR}/teams.get.json`,
  `${DUMMY_DIR}/teams.create.json`,
  `${DUMMY_DIR}/teams.update.json`,
  `${DUMMY_DIR}/seats.list.json`,
  `${DUMMY_DIR}/seats.update.json`,
  `${DUMMY_DIR}/seats.delete.json`,
  `${DUMMY_DIR}/seats.leave.json`,
  `${DUMMY_DIR}/teams.delete.json`,
  `${DUMMY_DIR}/invitations.list.json`,
  `${DUMMY_DIR}/invitations.create.json`,
  `${DUMMY_DIR}/invitations.accept.json`,
  `${DUMMY_DIR}/invitations.delete.json`,
  `${DUMMY_DIR}/projects.list.json`,
  `${DUMMY_DIR}/projects.get.json`,
  `${DUMMY_DIR}/projects.create.json`,
  `${DUMMY_DIR}/projects.update.json`,
  `${DUMMY_DIR}/shared_document_places.update.json`,
  `${DUMMY_DIR}/cloud_federations.update.json`,
  `${DUMMY_DIR}/github_installations.list.json`,
  `${DUMMY_DIR}/github_installations.start.json`,
  `${DUMMY_DIR}/github_installations.verify.json`,
  `${DUMMY_DIR}/github_installations.link.json`,
  `${DUMMY_DIR}/repositories.list.json`,
  `${DUMMY_DIR}/repositories.get.json`,
  `${DUMMY_DIR}/repositories.add.json`,
  `${DUMMY_DIR}/repositories.update.json`,
  `${DUMMY_DIR}/repositories.remove.json`,
  `${DUMMY_DIR}/project_transfers.list.json`,
  `${DUMMY_DIR}/project_transfers.create.json`,
  `${DUMMY_DIR}/project_transfers.accept.json`,
  `${DUMMY_DIR}/project_transfers.delete.json`,
  `${DUMMY_DIR}/projects.archive.json`,
  `${DUMMY_DIR}/issue_candidates.list.json`,
  `${DUMMY_DIR}/documents.list.json`,
  `${DUMMY_DIR}/documents.get.json`,
  `${DUMMY_DIR}/documents.image.json`,
  `${DUMMY_DIR}/documents.search.json`,
  `${DUMMY_DIR}/documents.history.json`,
  `${DUMMY_DIR}/ndf_homes.list.json`,
  `${DUMMY_DIR}/work_repositories.create.json`,
  `${DUMMY_DIR}/work_repositories.update.json`,
  `${DUMMY_DIR}/work_repositories.delete.json`,
  `${DUMMY_DIR}/themes.list.json`,
  `${DUMMY_DIR}/themes.get.json`,
  `${DUMMY_DIR}/settings_backups.get.json`,
  `${DUMMY_DIR}/settings_backups.complete_import.json`,
  `${DUMMY_DIR}/settings_backups.overwrite.json`,
  `${DUMMY_DIR}/waiting_counts.get.json`,
  `${DUMMY_DIR}/approvals.list.json`,
  `${DUMMY_DIR}/approvals.get.json`,
  `${DUMMY_DIR}/approvals.answer.json`,
  `${DUMMY_DIR}/notices.list.json`,
  `${DUMMY_DIR}/notices.mark_read.json`,
  `${DUMMY_DIR}/notification_targets.list.json`,
  `${DUMMY_DIR}/notification_targets.create.json`,
  `${DUMMY_DIR}/notification_targets.update.json`,
  `${DUMMY_DIR}/notification_targets.test.json`,
  `${DUMMY_DIR}/notification_targets.delete.json`,
  `${DUMMY_DIR}/delegations.list.json`,
  `${DUMMY_DIR}/delegations.create.json`,
  `${DUMMY_DIR}/delegations.revoke.json`,
  `${DUMMY_DIR}/machines.list.json`,
  `${DUMMY_DIR}/machines.create.json`,
  `${DUMMY_DIR}/machines.delete.json`,
  `${DUMMY_DIR}/machine_detaches.create.json`,
  `${DUMMY_DIR}/machine_teams.update.json`,
  `${DUMMY_DIR}/machine_concurrency.update.json`,
  `${DUMMY_DIR}/machine_runtime.update.json`,
  `${DUMMY_DIR}/machine_auto_update.update.json`,
  `${DUMMY_DIR}/machine_session_carry.update.json`,
  `${DUMMY_DIR}/machine_stops.create.json`,
  `${DUMMY_DIR}/machine_starts.create.json`,
  `${DUMMY_DIR}/machine_storage_alerts.acknowledge.json`,
  `${DUMMY_DIR}/machine_registrations.get.json`,
  `${DUMMY_DIR}/machine_registrations.create.json`,
  `${DUMMY_DIR}/machine_registrations.confirm_code.json`,
  `${DUMMY_DIR}/machine_downloads.list.json`,
  `${DUMMY_DIR}/local_sessions.list.json`,
  `${DUMMY_DIR}/local_messages.list.json`,
  `${DUMMY_DIR}/local_inputs.list.json`,
  `${DUMMY_DIR}/local_inputs.create.json`,
  `${DUMMY_DIR}/local_input_images.create.json`,
  `${DUMMY_DIR}/local_inputs.withdraw.json`,
  `${DUMMY_DIR}/local_inputs.interrupt.json`,
  `${DUMMY_DIR}/session_containers.list.json`,
  `${DUMMY_DIR}/session_queues.list.json`,
  `${DUMMY_DIR}/session_own_issues.get.json`,
  `${DUMMY_DIR}/run_talk_messages.list.json`,
  `${DUMMY_DIR}/session_handoffs.list.json`,
  `${DUMMY_DIR}/session_containers.create.json`,
  `${DUMMY_DIR}/session_containers.stop.json`,
  `${DUMMY_DIR}/session_containers.resume.json`,
  `${DUMMY_DIR}/session_containers.restart.json`,
  `${DUMMY_DIR}/session_containers.pause.json`,
  `${DUMMY_DIR}/session_containers.unpause.json`,
  `${DUMMY_DIR}/session_containers.rename.json`,
  `${DUMMY_DIR}/session_containers.delete.json`,
  `${DUMMY_DIR}/session_runs.continue.json`,
  `${DUMMY_DIR}/session_runs.dismiss.json`,
  `${DUMMY_DIR}/session_queue_items.dismiss.json`,
  `${DUMMY_DIR}/session_queue_order.update.json`,
  `${DUMMY_DIR}/session_queue_issues.add.json`,
  `${DUMMY_DIR}/session_context_extensions.answer.json`,
  `${DUMMY_DIR}/consultations.create.json`,
  `${DUMMY_DIR}/consultations.push.json`,
  `${DUMMY_DIR}/consultations.hand.json`,
  `${DUMMY_DIR}/consultation_diffs.list.json`,
  `${DUMMY_DIR}/session_editors.open.json`,
  `${DUMMY_DIR}/session_editors.close.json`,
  `${DUMMY_DIR}/session_editors.extend.json`,
  `${DUMMY_DIR}/session_terminals.open.json`,
  `${DUMMY_DIR}/session_terminals.close.json`,
  `${DUMMY_DIR}/acceptance_tests.list.json`,
  `${DUMMY_DIR}/acceptance_tests.start.json`,
  `${DUMMY_DIR}/local_envs.list.json`,
  `${DUMMY_DIR}/local_envs.open.json`,
  `${DUMMY_DIR}/local_envs.start.json`,
  `${DUMMY_DIR}/local_envs.stop.json`,
  `${DUMMY_DIR}/local_envs.remove.json`,
  `${DUMMY_DIR}/browser_connections.list.json`,
  `${DUMMY_DIR}/browser_connections.get_session.json`,
  `${DUMMY_DIR}/browser_connections.open.json`,
  `${DUMMY_DIR}/browser_connections.choose.json`,
  `${DUMMY_DIR}/browser_connections.extend.json`,
  `${DUMMY_DIR}/browser_connections.close.json`,
  `${DUMMY_DIR}/github_requests.list.json`,
  `${DUMMY_DIR}/github_requests.answer.json`,
  `${DUMMY_DIR}/github_requests.dismiss.json`,
  `${DUMMY_DIR}/session_messages.list.json`,
  `${DUMMY_DIR}/session_messages.dismiss.json`,
  `${DUMMY_DIR}/ndf_auths.get.json`,
  `${DUMMY_DIR}/ndf_auths.delete.json`,
  `${DUMMY_DIR}/ndf_auths.update.json`,
  `${DUMMY_DIR}/ndf_auth_logins.create.json`,
  `${DUMMY_DIR}/ndf_auth_logins.code.json`,
  `${DUMMY_DIR}/ndf_auth_logins.cancel.json`,
  `${DUMMY_DIR}/dev_containers.list.json`,
  `${DUMMY_DIR}/dev_containers.update.json`,
  `${DUMMY_DIR}/ndf_settings.list.json`,
  `${DUMMY_DIR}/ndf_setting_changes.get.json`,
  `${DUMMY_DIR}/ndf_setting_changes.create.json`,
  `${DUMMY_DIR}/ndf_setting_changes.withdraw.json`,
  `${DUMMY_DIR}/ndf_setting_pulls.create.json`,
  `${DUMMY_DIR}/sub_patrols.get.json`,
  `${DUMMY_DIR}/sub_patrols.update.json`,
  `${DUMMY_DIR}/secrets.list.json`,
  `${DUMMY_DIR}/secrets.create.json`,
  `${DUMMY_DIR}/secrets.update.json`,
  `${DUMMY_DIR}/secrets.delete.json`,
  `${DUMMY_DIR}/session_secrets.list.json`,
  `${DUMMY_DIR}/session_secrets.give.json`,
  `${DUMMY_DIR}/session_clouds.list.json`,
  `${DUMMY_DIR}/given_secrets.list.json`,
  `${DUMMY_DIR}/secret_scans.list.json`,
  `${DUMMY_DIR}/secret_scans.create.json`,
  `${DUMMY_DIR}/secret_transfers.list.json`,
  `${DUMMY_DIR}/secret_transfers.create.json`,
  `${DUMMY_DIR}/secret_checks.list.json`,
  `${DUMMY_DIR}/secret_checks.create.json`,
  `${DUMMY_DIR}/setting_plans.list.json`,
  `${DUMMY_DIR}/setting_plans.apply.json`,
  `${DUMMY_DIR}/setting_plans.import.json`,
  `${DUMMY_DIR}/usage.get.json`,
  `${DUMMY_DIR}/usage_records.list.json`,
  `${DUMMY_DIR}/spend_caps.update.json`,
  `${DUMMY_DIR}/audit_records.list.json`,
  `${DUMMY_DIR}/feature_flags.get.json`,
  `${DUMMY_DIR}/saas_users.get.json`,
  `${DUMMY_DIR}/saas_flags.list.json`,
  `${DUMMY_DIR}/saas_flags.update.json`,
  `${DUMMY_DIR}/saas_owners.list.json`,
  `${DUMMY_DIR}/saas_owners.add.json`,
  `${DUMMY_DIR}/saas_owners.remove.json`,
  `${DUMMY_DIR}/saas_developer_modes.list.json`,
  `${DUMMY_DIR}/saas_developer_modes.update.json`,
  `${DUMMY_DIR}/saas_audit_records.list.json`,
  `${DUMMY_DIR}/saas_feature_usage.get.json`,
  `${DUMMY_DIR}/organizers.list.json`,
  `${DUMMY_DIR}/organizers.get.json`,
  `${DUMMY_DIR}/organizers.create.json`,
  `${DUMMY_DIR}/organizers.close.json`,
  `${DUMMY_DIR}/organizers.resume.json`,
  `${DUMMY_DIR}/organizer_messages.list.json`,
  `${DUMMY_DIR}/organizer_messages.create.json`,
  `${DUMMY_DIR}/organizer_messages.withdraw.json`,
];
// 組み立てから通すテスト（誤った定義で投げる・見本を足す）に渡す小さい操作の表。全体の表は 1 回の組み立てに CI で 1〜2.5 秒かかるので、
// 全体の表が要るテストは、下の generateBuilt で 1 回だけ組み立てた結果を使う
const FEW_OPERATIONS = OPERATIONS.filter((op) => ["sessions.create", "sessions.delete", "issue_requests.create"].includes(op.name));
const FIXTURE_DUMMIES = FIXTURE_OPERATIONS.map((op) => `${DUMMY_DIR}/${op.name}.json`);

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "contracts-generate-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("json", () => {
  it("大きい値では要素の間に空行を入れ、空行を除くと JSON.stringify と同じになる", () => {
    const value = { big: Array.from({ length: 40 }, (_, i) => ({ text: "あ".repeat(300), i, none: undefined, empty: [] })), small: { a: [1, 2] } };
    const text = json(value);
    expect(text).toContain("},\n\n    {");
    expect(text.replaceAll("\n\n", "\n")).toBe(`${JSON.stringify(value, null, 2)}\n`);
  });

  it("小さい値には空行を入れない", () => {
    expect(json({ a: [1, { b: null }] })).toBe(`${JSON.stringify({ a: [1, { b: null }] }, null, 2)}\n`);
  });
});

describe("flatJson", () => {
  it("字下げだけを除き、改行・大きい値の空行・文字列の中の空白と改行はそのまま残す", () => {
    const value = { text: "  a\n  b\u2028  c", big: Array.from({ length: 40 }, (_, i) => ({ text: "あ".repeat(300), i })), small: { a: [1, 2] } };
    const text = flatJson(value);
    expect(text).not.toMatch(/\n /);
    expect(text).toContain("},\n\n{");
    expect(text.split("\n")).toHaveLength(json(value).split("\n").length);
    expect(JSON.parse(text)).toEqual(value);
  });
});

describe("generateArtifacts", () => {
  // 操作の表の組み立ては 1 回に 1 秒を超える。ファイルの扱いだけを見るテストは、表ごとに 1 回だけ組み立てた結果を使う
  const WITH_FIXTURES: readonly OperationDef[] = [...OPERATIONS, ...FIXTURE_OPERATIONS];
  const built = new Map<readonly OperationDef[], Awaited<ReturnType<typeof operationFiles>>>();
  beforeAll(async () => {
    built.set(OPERATIONS, await operationFiles(OPERATIONS));
  });
  beforeAll(async () => {
    built.set(WITH_FIXTURES, await operationFiles(WITH_FIXTURES));
  });

  function generateBuilt(dir: string, mode: "write" | "check", ops: readonly OperationDef[] = OPERATIONS): Promise<string[]> {
    return generateArtifactsFor(dir, mode, ops, async (o) => built.get(o)!);
  }

  it("生成物の JSON は、空行と空行の間が 20 KB を超えない。超えてよいのは 12 桁の数を含まない 1 つの文字列だけ（#557）", async () => {
    await generateBuilt(root, "write");
    for (const p of [...OUTPUTS, ...GENERATED].filter((rel) => rel.endsWith(".json"))) {
      const over = readFileSync(join(root, p), "utf8").split("\n\n").filter((part) => Buffer.byteLength(part) > 20_000);
      // 1 つの文字列（上限の長さの見本）の中には、値を変えずに空行を入れられない。途中で切れても当たる数が無ければよい
      expect(over.filter((part) => part.includes("\n") || /[0-9]{12}/.test(part)).map((part) => part.slice(0, 80)), p).toEqual([]);
    }
  });

  it("write の後の check は空", async () => {
    expect(await generateBuilt(root, "write")).toEqual([]);
    expect(await generateBuilt(root, "check")).toEqual([]);
  });

  it("何も無い所の check はすべての生成物のパスを返し、書かない", async () => {
    expect(await generateBuilt(root, "check")).toEqual([...OUTPUTS, ...GENERATED]);
    expect(readdirSync(root)).toEqual([]);
  });

  it("生成物を書き換えると、そのパスだけを返す", async () => {
    await generateBuilt(root, "write");
    const schemaPath = join(root, OUTPUTS[0]!);
    writeFileSync(schemaPath, readFileSync(schemaPath, "utf8").replace('"prefix"', '"prefix_old"'));
    expect(await generateBuilt(root, "check")).toEqual([OUTPUTS[0]]);
  });

  it("setup.md の印の外は書き換えない", async () => {
    mkdirSync(join(root, "docs/operations"), { recursive: true });
    const before = "# 手順\n\n前の本文\n\n<!-- exit-codes:begin -->\n古い表\n<!-- exit-codes:end -->\n\n後の本文\n";
    writeFileSync(join(root, OUTPUTS[2]!), before);
    expect(await generateBuilt(root, "check")).toContain(OUTPUTS[2]);
    await generateBuilt(root, "write");
    const after = readFileSync(join(root, OUTPUTS[2]!), "utf8");
    expect(after.startsWith("# 手順\n\n前の本文\n\n<!-- exit-codes:begin -->\n")).toBe(true);
    expect(after.endsWith("<!-- exit-codes:end -->\n\n後の本文\n")).toBe(true);
    expect(after).not.toContain("古い表");
    expect(after).toContain("| 7 |");
  });

  it("setup.md が無ければ見出しと印だけで作る", async () => {
    await generateBuilt(root, "write");
    const text = readFileSync(join(root, OUTPUTS[2]!), "utf8");
    expect(text.startsWith("# 設置の手順\n")).toBe(true);
    expect(text).toContain("<!-- exit-codes:begin -->");
    expect(text).toContain("<!-- exit-codes:end -->");
  });

  it("印の無い setup.md は書き換えずに誤りにする", async () => {
    mkdirSync(join(root, "docs/operations"), { recursive: true });
    writeFileSync(join(root, OUTPUTS[2]!), "# 手順\n");
    await expect(generateArtifactsFor(root, "write", FEW_OPERATIONS)).rejects.toBeInstanceOf(GenerateError);
    expect(readFileSync(join(root, OUTPUTS[2]!), "utf8")).toBe("# 手順\n");
  });

  it("リポジトリに置いた生成物は今の形の正本と同じ", async () => {
    const repo = new URL("../../../", import.meta.url).pathname;
    for (const p of OUTPUTS) {
      mkdirSync(join(root, p, ".."), { recursive: true });
      cpSync(join(repo, p), join(root, p));
    }
    cpSync(join(repo, GENERATED_DIR), join(root, GENERATED_DIR), { recursive: true });
    expect(await generateArtifacts(root, "check")).toEqual([]);
  });

  it("リポジトリに置いた openapi.json の各操作の x-same-target は、操作の定義の sameTarget と同じ（#111）", () => {
    const repo = new URL("../../../", import.meta.url).pathname;
    const doc = JSON.parse(readFileSync(join(repo, GENERATED_DIR, "openapi.json"), "utf8")) as { paths: Record<string, { post: Record<string, unknown> }> };
    for (const op of OPERATIONS.filter((o) => o.endpoint === "user")) expect(doc.paths[op.route]?.post["x-same-target"], op.name).toEqual(op.sameTarget);
  });

  it("操作の定義を変えて generate を打たずに check を打つと、差のある生成物を返す", async () => {
    await generateBuilt(root, "write");
    const differ = await generateBuilt(root, "check", WITH_FIXTURES);
    expect(differ).toEqual(expect.arrayContaining([`${GENERATED_DIR}/operations.schema.json`, `${GENERATED_DIR}/routes.json`, ...FIXTURE_DUMMIES]));
    expect(differ).not.toContain(OUTPUTS[0]);
  });

  it("形のある操作はダミーのファイルを持ち、消えた操作のダミーは check で差になる", async () => {
    await generateBuilt(root, "write", WITH_FIXTURES);
    for (const p of FIXTURE_DUMMIES) expect(existsSync(join(root, p))).toBe(true);
    const index = JSON.parse(readFileSync(join(root, DUMMY_DIR, "index.json"), "utf8")) as Record<string, string | null>;
    expect(index["fixture_notes.list"]).toBe("fixture_notes.list.json");
    expect(index["issue_requests.create"]).toBeNull();
    expect(await generateBuilt(root, "check")).toEqual(expect.arrayContaining(FIXTURE_DUMMIES));
  });

  it("消えた操作のダミーは write で消え、その後の check は空", async () => {
    await generateBuilt(root, "write", WITH_FIXTURES);
    for (const p of FIXTURE_DUMMIES) expect(existsSync(join(root, p))).toBe(true);
    await generateBuilt(root, "write");
    for (const p of FIXTURE_DUMMIES) expect(existsSync(join(root, p))).toBe(false);
    expect(await generateBuilt(root, "check")).toEqual([]);
  });

  it("古いダミーの掃除は生成したダミー JSON だけを消し、サブディレクトリと .json でないファイルを残す", async () => {
    await generateBuilt(root, "write");
    const dir = join(root, DUMMY_DIR);
    mkdirSync(join(dir, "notes"), { recursive: true });
    writeFileSync(join(dir, "notes", "keep.json"), "{}\n");
    writeFileSync(join(dir, "README.md"), "メモ\n");
    writeFileSync(join(dir, "gone.json"), "{}\n");
    expect(await generateBuilt(root, "check")).toEqual([`${DUMMY_DIR}/gone.json`]);
    await generateBuilt(root, "write");
    expect(existsSync(join(dir, "gone.json"))).toBe(false);
    expect(existsSync(join(dir, "notes", "keep.json"))).toBe(true);
    expect(existsSync(join(dir, "README.md"))).toBe(true);
  });

  it("見本の誤り（通貨の無い金額）で書かずに投げる", async () => {
    const bad = defineOperation({
      name: "fixture_bills.update",
      features: ["F1"],
      access: "write",
      delegationKind: "manage",
      item: z.strictObject({ bill_id: idOf("prj") }),
      sameTarget: "item",
      result: okItem(z.strictObject({ budget: money })),
      examples: { normal: [{ ok: true, item: { budget: { amount_minor: 1 } } }] },
      owner: "#2",
    });
    await expect(generateArtifactsFor(root, "write", [...FEW_OPERATIONS, bad])).rejects.toBeInstanceOf(GenerateError);
    expect(existsSync(join(root, GENERATED_DIR))).toBe(false);
    expect(existsSync(join(root, OUTPUTS[0]!))).toBe(false);
  });

  it("JSON Schema に変換できない形で、例外のメッセージ（形の ID）を出さずに投げる", async () => {
    const id = "ghs_abcdefABCDEF0123";
    const bad = defineOperation({
      name: "fixture_bills.update",
      features: ["F1"],
      access: "write",
      delegationKind: "manage",
      item: z.strictObject({ bill_id: idOf("prj"), note: z.string().meta({ id }), count: z.int().meta({ id }) }),
      sameTarget: "item",
      result: okItem(z.strictObject({ note: z.string() })),
      owner: "#2",
    });
    const run = generateArtifactsFor(root, "write", [...FEW_OPERATIONS, bad]);
    await expect(run).rejects.toThrow(/fixture_bills\.update の schema\.item\[0\]: 形を JSON Schema に変換できない（Error）/);
    await expect(run).rejects.not.toThrow(id);
    expect(existsSync(join(root, GENERATED_DIR))).toBe(false);
  });

  it("書いた後の反映先の読み出しが表に無い定義で、書かずに投げる", async () => {
    const run = generateArtifactsFor(root, "write", [...FEW_OPERATIONS, FIXTURE_REVIEW_ANSWER]);
    await expect(run).rejects.toBeInstanceOf(GenerateError);
    await expect(run).rejects.toThrow(/fixture_reviews\.answer の after\[0\]/);
    expect(existsSync(join(root, GENERATED_DIR))).toBe(false);
  });

  it("見本は JSON Schema の必須のキーを持ち、client_id を持たない", async () => {
    await generateBuilt(root, "write");
    const example = JSON.parse(readFileSync(join(root, OUTPUTS[1]!), "utf8")) as Record<string, unknown>;
    expect(example).toEqual({
      prefix: "acme",
      environment: "test",
      login: { google: {} },
      budget: { monthly_usd: 30, scope: "tags" },
      ops: { notify_emails: [] },
    });
    const schema = JSON.parse(readFileSync(join(root, OUTPUTS[0]!), "utf8")) as { required: string[] };
    expect(schema.required).toEqual(["prefix", "environment", "login"]);
  });
});
