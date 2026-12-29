import { operationByName } from "@nd-factory/contracts/operations";
import { describe, expect, it } from "vitest";
import { machineKeyOf, machineRowNow, newEnv, register, send, serverNonceOf, type Env } from "./machine-harness.ts";

// 現状固定: 照合を終えた後の操作ごとの処理（endpoint.ts）が、確定・記録・応答する形を、今の実装の出力で固定する（#1077）。
// 操作ごとの中身は、それぞれのモジュールのテストが見る。ハートビートは machine-endpoint.test.ts にある

const idOf = (kind: string) => `${kind}_01890a5d-ac96-774b-bcce-000000000009`;
const DIGEST = "a".repeat(64);
const AT = "2026-12-11T03:04:00.000Z";
const CONTAINER = { session_id: idOf("ses"), generation: 1 };
const APPROVAL = { container_id: idOf("ses"), repository: "acme/web", issue: 12, digest: DIGEST };
const MATERIAL = { summary: "決めたこと", design_review: null, diff: null, merge: null, unknown_fields: [], truncated: [] };
const READING = { place: "pc", ndf_version: "12.3.19", definitions_digest: DIGEST, problem: null, values: [], unknown: [], read_at: AT };
// 本文の無い欠落範囲のマーカー
const GAP = { container_id: "dev-0", session_id: "organizer-1", role: "organizer", file_id: "0000000000000001-0", offset: 10, length: 5, sha256: "", prev_tail_sha256: DIGEST, read_at: AT, gap: true, gap_reason: "missing" };
const SEALED = { ...CONTAINER, public_key: "A".repeat(87) };

type Case = { readonly route: string; readonly body: unknown; readonly reply: string; readonly reasons?: readonly string[]; readonly targets?: readonly string[] };
// 本文は、知らない対象を指すものか、最も短いもの。reply は応答の本文そのまま（鍵の順も固定する）
const CASES: readonly Case[] = [
  { route: "local_messages/create", body: { chunks: [GAP] }, reply: '{"results":[{"result":"stored","next_offset":15}],"inputs":[],"request_interval_seconds":60}' },
  { route: "local_inputs/list", body: {}, reply: '{"inputs":[],"request_interval_seconds":60}' },
  { route: "local_input_results/create", body: { results: [{ input_id: idOf("inp"), state: "delivered" }] }, reply: '{"results":["closed"],"request_interval_seconds":60}' },
  { route: "approvals/create", body: { ...APPROVAL, pr: 80, step: "approve_requirement", what: "絞り込みを作ってよいか", material: MATERIAL }, reply: '{"result":"closed","request_interval_seconds":60}' },
  { route: "approval_answers/list", body: {}, reply: '{"answers":[],"request_interval_seconds":60}' },
  { route: "approval_answer_results/create", body: { results: [{ answer_id: "5b9e2c4a-7d1f-4e3b-8a6c-0f2d4e6a8b1c", ...APPROVAL, state: "failed", reason: "launch_failed", text: null }] }, reply: '{"results":["closed"],"request_interval_seconds":60}' },
  { route: "session_instructions/list", body: {}, reply: '{"instructions":[],"request_interval_seconds":60}' },
  { route: "session_reports/create", body: { reports: [{ ...CONTAINER, kind: "deleted" }] }, reply: '{"results":["closed"],"request_interval_seconds":60}' },
  { route: "session_secrets/list", body: SEALED, reply: '{"sealed":null,"request_interval_seconds":60}', reasons: ["secrets_unavailable"], targets: [idOf("ses")] },
  { route: "cloud_tokens/list", body: SEALED, reply: '{"sealed":null,"request_interval_seconds":60}', reasons: ["cloud_tokens_unavailable"], targets: [idOf("ses")] },
  { route: "session_handoffs/create", body: { session_id: idOf("ses"), handoffs: [] }, reply: '{"result":"closed","request_interval_seconds":60}', targets: [idOf("ses")] },
  { route: "consultation_diffs/create", body: { session_id: idOf("ses"), diff: null }, reply: '{"result":"closed","request_interval_seconds":60}', targets: [idOf("ses")] },
  { route: "session_handoffs/get", body: CONTAINER, reply: '{"handoff":null,"request_interval_seconds":60}', reasons: ["handoff_unavailable"], targets: [idOf("ses")] },
  { route: "auth_logins/list", body: {}, reply: '{"logins":[],"request_interval_seconds":60}' },
  { route: "auth_reports/create", body: { reports: [], statuses: [] }, reply: '{"results":[],"request_interval_seconds":60}' },
  { route: "github_requests/update", body: { asks: [], results: [], writes: [] }, reply: '{"grants":[],"publications":[],"request_interval_seconds":60}', targets: ["mch_01890a5d-ac96-774b-bcce-000000000001"] },
  { route: "session_messages/create", body: { request_id: "5b9e2c4a-7d1f-4e3b-8a6c-0f2d4e6a8b1c", session_id: idOf("ses"), to_short_id: 2, to_name: null, text: "見本" }, reply: '{"result":{"result":"refused","reason":"not_mission"},"request_interval_seconds":60}', reasons: ["not_mission"], targets: [idOf("ses")] },
  { route: "session_messages/get", body: { request_id: "5b9e2c4a-7d1f-4e3b-8a6c-0f2d4e6a8b1c", session_id: idOf("ses") }, reply: '{"status":"unknown","request_interval_seconds":60}' },
  { route: "settings_backups/get", body: {}, reply: '{"backup":null,"request_interval_seconds":60}' },
  { route: "settings_backups/update", body: { digest: DIGEST, outcome: { state: "stopped", pull_number: 3 } }, reply: '{"result":"closed","request_interval_seconds":60}' },
  { route: "runtime_updates/create", body: {}, reply: '{"release":null,"wanted":null,"request_interval_seconds":60}' },
  { route: "ndf_setting_reports/create", body: { reading: READING }, reply: '{"result":"recorded","definitions_wanted":true,"request_interval_seconds":60}' },
  { route: "ndf_settings/list", body: {}, reply: '{"user":null,"changes":[],"request_interval_seconds":60}' },
  { route: "ndf_setting_results/create", body: { results: [{ change_id: idOf("nsc"), state: "applied", current: null, text: "" }] }, reply: '{"results":["closed"],"request_interval_seconds":60}' },
];

// 本文の形の断りと 409 は、どの操作も同じ確定（commitAndReply）を通るので、秘密を渡す操作と承認を受ける操作で確かめる
const REPRESENTATIVE_CASES = CASES.filter(({ route }) => route === "session_secrets/list" || route === "approvals/create");

const auditsOf = (e: Env, route: string) => e.table.rows("audit").filter((row) => row["operation"] === `machine.${route.replace("/", ".")}`);

async function post(e: Env, route: string, body: unknown, before: () => void = () => {}) {
  const { token, nonce } = await register(e);
  before();
  const response = await send(e, { path: `/v1/machine/${route}`, token, nonce, body });
  return { response, nonce };
}

describe("照合を終えた後の操作ごとの処理", () => {
  it.each(CASES)("$route: 1 回の確定で nonce を進め、定期の通信でなければ記録を 1 行残し、間隔を添えて返す", async ({ route, body, reply, reasons = [], targets = [] }) => {
    const e = await newEnv();
    const { response, nonce } = await post(e, route, body);
    expect([response.statusCode, response.body]).toEqual([200, reply]);
    expect(serverNonceOf(response)).not.toBe(nonce);
    expect(serverNonceOf(response)).toBe(machineRowNow(e)?.["server_nonce"]);
    const audits = auditsOf(e, route);
    // 印を持つ操作は、packages/contracts の期待の表が固定する
    if (operationByName(`machine.${route.replace("/", ".")}`)?.periodic) return expect(audits).toEqual([]);
    expect(audits).toHaveLength(1);
    expect(audits[0]?.["result"]).toEqual({ outcome: "ok", status: 200, reasons });
    expect(audits[0]?.["target_ids"]).toEqual(targets.length === 0 ? [] : expect.arrayContaining([...targets]));
  });

  it.each(REPRESENTATIVE_CASES)("$route: 本文の形が違えば 400 body_invalid で、マシンの行を書かず、断ったことを記録に残す", async ({ route }) => {
    const e = await newEnv();
    const { response, nonce } = await post(e, route, { unknown_field: 1 });
    expect([response.statusCode, response.body]).toEqual([400, '{"type":"about:blank","status":400,"reason":"body_invalid"}']);
    expect(machineRowNow(e)?.["server_nonce"]).toBe(nonce);
    expect(auditsOf(e, route)).toMatchObject([{ result: { outcome: "rejected", status: 400, reasons: ["body_invalid"] } }]);
  });

  it.each(REPRESENTATIVE_CASES)("$route: 照合の後に行が変わっていれば 409 token_conflict で、断ったことだけを記録に残す", async ({ route, body }) => {
    const e = await newEnv();
    const { response } = await post(e, route, body, () => {
      e.afterMachineRead = () => e.table.seed("local", { ...(e.table.row("local", machineKeyOf()) as Record<string, unknown>), version: 99 });
    });
    expect([response.statusCode, response.body]).toEqual([409, '{"type":"about:blank","status":409,"reason":"token_conflict"}']);
    expect(auditsOf(e, route)).toMatchObject([{ result: { outcome: "rejected", status: 409, reasons: ["token_conflict"] } }]);
  });

  it("使えない機能の要求は 404 で、断ったことを記録に残す", async () => {
    const e = await newEnv();
    const { response } = await post(e, "feature_usage/get", {});
    expect([response.statusCode, response.body]).toEqual([404, '{"type":"about:blank","status":404,"reason":"not_found"}']);
    expect(auditsOf(e, "feature_usage/get")).toMatchObject([{ result: { outcome: "rejected", status: 404, reasons: ["not_found"] } }]);
  });
});
