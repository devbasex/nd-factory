import {
  approvalAnswerResultsResponse,
  approvalTriagesResponse,
  authReportsResponse,
  batchItemResult,
  inputResultsResponse,
  type NdfPullResult,
  ndfSettingResultsResponse,
  secretScanResultsRequest,
  secretScanResultsResponse,
  sessionReportsRequest,
  sessionReportsResponse,
} from "@nd-factory/contracts/machine-endpoint";
import type { ApprovalMaterial } from "@nd-factory/contracts/rows/decisions";
import { connectionCodec, localInputCodec, localSessionCodec, ndfChangeCodec } from "@nd-factory/contracts/rows/local";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import { placeRefused, readBatch } from "../../src/modules/machines/batches.ts";
import { bodyOf, fakeConnections, heartbeatBody, newEnv, NOW, send, serverNonceOf } from "./machine-harness.ts";
import { human, INC, MCH, OWNER, SES, uuid, world } from "./world.ts";

// 束で送る操作に、形の誤った 1 件を混ぜると、その件だけを断り、ほかの件を通す（#3829）。操作ごとの中身は、それぞれのモジュールのテストが見る

const NEW = "refusal_result";
const REFUSED = { result: "refused", reason: "item_invalid", next: "none" };
const DIGEST = "a".repeat(64);
const AT = new Date(NOW).toISOString();
const EXPIRE_AT = Math.floor(NOW / 1000) + 86_400;
const BASE = { schema_version: 1, version: 1, incarnation: INC, machine_id: MCH } as const;

type World = ReturnType<typeof world>;
type Row = Record<string, unknown>;
type Batch = {
  readonly route: string;
  /** 送る件の並びの項目 */
  readonly key: string;
  readonly response: z.ZodType;
  /** 保存した先の行が変わる、正しい 1 件 */
  readonly good: (w: World) => Promise<object>;
  /** 正しい件が保存されると、当たるようになる行 */
  readonly isSaved: (row: Row) => boolean;
  /** 新しい形を読めない版に返る、断った件の結果 */
  readonly legacy: unknown;
};

const ASK: ApprovalMaterial = {
  summary: null,
  design_review: null,
  diff: null,
  merge: null,
  ask: {
    question_id: "0123456789abcdef0123456789abcdef",
    source: "ndf-ask:environment",
    question: "有料の検証環境を足すか",
    blocked: "場所が決まらない",
    findings: ["環境は 1 つ"],
    evidence: [{ kind: "file", ref: "src/env.ts:10-12", command: null, note: null, url: null, excerpt: "const ENVIRONMENTS = 1;", clipped: false, redacted: false }],
    options: [
      { label: "足す", changes: "費用が増える", compare: [{ name: "費用", value: "増える" }], sample: null },
      { label: "足さない", changes: "待つ", compare: [{ name: "費用", value: "変わらない" }], sample: null },
    ],
    recommendation: { option: "足さない", reason: "待ちは 1 日" },
    changes_if: null,
    reversible: "後から足せる",
    asked_at: AT,
  },
  unknown_fields: [],
  truncated: [],
};
const ask = async (w: World): Promise<string> => {
  w.session();
  w.table.seed("local", writeRow(localSessionCodec, { ...BASE, container_id: SES, session_id: "organizer-1", name: "", role: "organizer", started_at: AT, files: {}, next_seq: 1, expire_at: EXPIRE_AT }));
  expect(await w.requestApproval({ container_id: SES, repository: "acme/web", issue: null, pr: null, step: "ask", what: "有料の検証環境を足すか", digest: DIGEST, material: ASK, issuer: "worker" })).toBe("recorded");
  const [row] = (await w.read(human(OWNER), "approvals.list", {})).items;
  return String(row?.["approval_id"]);
};

const BATCHES: readonly Batch[] = [
  {
    route: "approval_answer_results/create",
    key: "results",
    response: approvalAnswerResultsResponse,
    good: async (w) => {
      const approval_id = await ask(w);
      const version = w.table.rows("decisions").find((row) => row["sk"] === `APPROVAL#${approval_id}`)?.["version"];
      expect(await w.call(human(OWNER), "approvals.answer", { approval_id, version, material_digest: DIGEST, answer: "reply", option: "足さない" })).toMatchObject({ ok: true });
      const [told] = await w.answers();
      return { state: "failed", answer_id: told!.answer_id, container_id: SES, repository: "acme/web", issue: null, digest: DIGEST, reason: "launch_failed", text: "動いていない" };
    },
    isSaved: (row) => row["delivery_reason"] === "launch_failed",
    legacy: "closed",
  },
  {
    route: "approval_triages/create",
    key: "triages",
    response: approvalTriagesResponse,
    good: async (w) => {
      await ask(w);
      return { request_id: uuid(0x7003), container_id: SES, digest: DIGEST, action: "answer", word: "reply", option: "足さない" };
    },
    isSaved: (row) => String(row["sk"]).startsWith("APPROVAL#") && row["state"] === "answered",
    legacy: { result: "refused", status: 400, reason: "item_invalid" },
  },
  {
    route: "local_input_results/create",
    key: "results",
    response: inputResultsResponse,
    good: async (w) => {
      const input_id = `inp_${uuid(1)}` as const;
      w.table.seed("local", writeRow(localInputCodec, { ...BASE, input_id, container_id: "dev-0", session_id: "organizer-1", question_id: `${"0123456789abcdef".repeat(2)}-1767000000000`, answers: ["答え"], state: "claimed", created_at: AT, expire_at: EXPIRE_AT }));
      return { input_id, state: "delivered" };
    },
    isSaved: (row) => String(row["sk"]).startsWith("INPUT#") && row["state"] === "delivered",
    legacy: "closed",
  },
  {
    route: "session_reports/create",
    key: "reports",
    response: sessionReportsResponse,
    good: async (w) => {
      w.session({ state: "stopping", generation: 2, instruction: "stop" });
      return { session_id: SES, generation: 2, kind: "stopped" };
    },
    isSaved: (row) => row["sk"] === `CONTAINER#${SES}` && row["state"] === "stopped",
    legacy: "closed",
  },
  {
    route: "auth_reports/create",
    key: "reports",
    response: authReportsResponse,
    good: async (w) => {
      const { item } = await w.call(human(OWNER), "ndf_auth_logins.create", { machine_id: MCH, kind: "claude", name: "main" });
      return { login_id: item["login_id"], kind: "failed", problem: "cli_failed" };
    },
    isSaved: (row) => String(row["sk"]).startsWith("AUTH#") && row["state"] === "failed",
    legacy: "closed",
  },
  {
    route: "secret_scans/update",
    key: "scans",
    response: secretScanResultsResponse,
    good: async (w) => {
      const { item } = await w.call(human(OWNER), "secret_scans.create", { machine_id: MCH });
      return { scan_id: item["scan_id"], candidates: [] };
    },
    isSaved: (row) => row["state"] === "scanned",
    legacy: "closed",
  },
  {
    route: "ndf_setting_results/create",
    key: "results",
    response: ndfSettingResultsResponse,
    good: async (w) => {
      const change_id = `nsc_${uuid(1)}` as const;
      w.table.seed("local", writeRow(ndfChangeCodec, { schema_version: 1, version: 1, incarnation: INC, change_id, user_id: OWNER, machine_id: MCH, place: "pc", key: "sample.limit", value: "3", expected: null, state: "handed", current: null, text: "", settings_version: null, created_at: AT, updated_at: AT, expire_at: EXPIRE_AT }));
      return { change_id, state: "applied", current: null, text: "" };
    },
    isSaved: (row) => row["key"] === "sample.limit" && row["state"] === "applied",
    legacy: "closed",
  },
];

/** 行を写した、本物の経路。items は、保存できる 1 件から作る */
async function posted({ route, key, good }: Pick<Batch, "route" | "key" | "good">, itemsOf: (item: object) => readonly unknown[], features?: string, more: object = {}) {
  const w = world({ connections: fakeConnections() });
  w.now.ms = NOW;
  w.machine(MCH, OWNER, { containers: "ready", last_heartbeat_at: AT });
  w.table.seed("local", writeRow(connectionCodec, { ...BASE, user_id: OWNER, connection_id: "conn-1", connected_at: AT, expire_at: EXPIRE_AT }));
  const item = await good(w);
  const e = await newEnv();
  for (const table of ["teams", "projects", "decisions"] as const) for (const row of w.table.rows(table)) e.table.seed(table, row);
  for (const row of w.table.rows("local")) if (!String(row["sk"]).startsWith("MACHINE#")) e.table.seed("local", row);
  const first = await send(e, { body: heartbeatBody({}, e.key) });
  const response = await send(e, { path: `/v1/machine/${route}`, token: String(bodyOf(first)["token"]), nonce: serverNonceOf(first), body: { [key]: itemsOf(item), ...more }, ...(features === undefined ? {} : { features }) } as Parameters<typeof send>[1]);
  const rows = (): Row[] => [...e.table.rows("local"), ...e.table.rows("decisions")];
  const reasons = e.table.rows("audit").flatMap((row) => (row["operation"] === `machine.${route.replace("/", ".")}` ? ((row["result"] as { reasons: string[] }).reasons ?? []) : []));
  const itemIndexes = e.table.rows("audit").flatMap((row) => row["item_index"] ?? []);
  return { response, body: bodyOf(response), rows, reasons, itemIndexes };
}

const BAD = { unknown_field: 1 };

describe.each(BATCHES)("$route の束に、形の誤った 1 件を混ぜる", (batch) => {
  const ownForm = typeof batch.legacy === "object";

  it("正しい件は保存され、誤った件の位置にだけ、理由の付いた断りの結果が入る", async () => {
    const { response, body, rows, reasons } = await posted(batch, (item) => [BAD, item, { ...item, ...BAD }], NEW);
    expect(response.statusCode).toBe(200);
    const refused = ownForm ? batch.legacy : REFUSED;
    expect(body["results"]).toEqual([refused, ownForm ? expect.objectContaining({ result: "recorded" }) : "recorded", refused]);
    expect(rows().filter(batch.isSaved)).toHaveLength(1);
    expect(batch.response.safeParse(body).success).toBe(true);
    expect(reasons).toEqual(["item_invalid"]);
  });

  it("新しい形を読める印を知らせない版には、正しい件を通し、誤った件を今読める形で返す", async () => {
    const { response, body, rows } = await posted(batch, (item) => [item, BAD]);
    expect(response.statusCode).toBe(200);
    expect(body["results"]).toEqual([ownForm ? expect.objectContaining({ result: "recorded" }) : "recorded", batch.legacy]);
    expect(rows().filter(batch.isSaved)).toHaveLength(1);
    expect(response.body).not.toContain('"next"');
  });

  it("正しい件が 1 つも無ければ、新しい形を読める版には件ごとに断り、読めない版には要求ごと断る", async () => {
    const { body } = await posted(batch, () => [BAD, BAD], NEW);
    expect(body["results"]).toEqual([1, 2].map(() => (ownForm ? batch.legacy : REFUSED)));
    const { response } = await posted(batch, () => [BAD, BAD]);
    expect([response.statusCode, bodyOf(response)["reason"]]).toEqual([400, "body_invalid"]);
  });
});

it("捌いた返しの記録は、断った件を除いた順でなく、送った並びの位置を持つ", async () => {
  const triages = BATCHES.find(({ route }) => route === "approval_triages/create")!;
  const { itemIndexes } = await posted(triages, (item) => [BAD, BAD, item], NEW);
  expect(itemIndexes).toEqual([2]);
});

describe("NDF の設定の結果のうち、リポジトリの変更の結果（pulls）", () => {
  const SETTINGS = BATCHES.find(({ route }) => route === "ndf_setting_results/create")!;
  const PULL: NdfPullResult = { change_id: `nsc_${uuid(2)}`, state: "failed", number: null, conflicts: [], problem: null, text: "" };

  it("誤った件だけを断り、何番目かを添えて返す。ほかの結果は保存する", async () => {
    const { body, rows } = await posted(SETTINGS, (item) => [item], NEW, { pulls: [BAD] });
    expect(body).toMatchObject({ results: ["recorded"], refused_pulls: [{ ...REFUSED, index: 0 }] });
    expect(rows().filter(SETTINGS.isSaved)).toHaveLength(1);
    expect(ndfSettingResultsResponse.safeParse(body).success).toBe(true);
  });

  it("新しい形を読めない版の応答には、読めない項目を足さない", async () => {
    const { body } = await posted(SETTINGS, (item) => [item], undefined, { pulls: [BAD, PULL] });
    expect(body).toMatchObject({ results: ["recorded"] });
    expect(body).not.toHaveProperty("refused_pulls");
  });
});

it("認証の報告は、知らせがすべて誤っていても、添えた認証の状態を保存する", async () => {
  const auth = BATCHES.find(({ route }) => route === "auth_reports/create")!;
  const { body, rows } = await posted(auth, () => [BAD], NEW, { statuses: [] });
  expect(body["results"]).toEqual([REFUSED]);
  expect(rows().some((row) => Array.isArray(row["items"]) && "reported_at" in row)).toBe(true);
});

describe("readBatch: 束の要求を 1 件ずつ読む", () => {
  const report = (n: number) => ({ session_id: `ses_${uuid(n)}`, generation: 1, kind: "stopped" });
  const scan = (n: number) => ({ scan_id: `scn_${uuid(n)}`, candidates: [] });

  it.each([
    ["物でない", null, sessionReportsRequest, "reports"],
    ["知らない項目がある", { reports: [report(1)], other: 1 }, sessionReportsRequest, "reports"],
    ["並びでない", { reports: "x" }, sessionReportsRequest, "reports"],
    ["1 件も無い", { reports: [] }, sessionReportsRequest, "reports"],
    ["誤った件のほかに、件数も超える", { reports: [...Array.from({ length: 5_000 }, (_, n) => report(n)), BAD] }, sessionReportsRequest, "reports"],
    ["誤った件のほかに、同じ ID が重なる", { scans: [scan(1), scan(1), BAD] }, secretScanResultsRequest, "scans"],
  ] as const)("どの件が正しいかを決められなければ、要求ごと断る: %s", (_name, json, schema, key) => {
    expect(readBatch(schema as z.ZodType, json, [key])).toBeNull();
  });
});

it("placeRefused: 断った件の結果を、送った並びの位置に戻す", () => {
  expect(placeRefused(["a", "b"], [0, 2, 4], "x")).toEqual(["x", "a", "x", "b", "x"]);
  expect(placeRefused(["a"], [], "x")).toEqual(["a"]);
  expect(batchItemResult.safeParse(REFUSED).success).toBe(true);
});
