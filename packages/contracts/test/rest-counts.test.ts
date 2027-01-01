import { describe, expect, it } from "vitest";
import { z } from "zod";
import { operationByName } from "../src/operations/index.ts";
import { heartbeatRequest, ndfSettingReportRequest, secretScanResultsRequest, secretTransferPlanRequest, sessionNumbers, sessionPluginsOf, sessionProject } from "../src/operations/machine-endpoint.ts";
import { type NdfSettingReading, ndfValuesRow, secretScanRow, sessionCommandsRow } from "../src/rows/local.ts";
import { browserConnectionRow } from "../src/rows/local/browser-connections.ts";
import { machineRowV2 } from "../src/rows/local/machine-parts.ts";
import { candidateOf } from "../src/secret-sources.ts";
import { readTolerant } from "../src/tolerant.ts";
import { ROW_CASES } from "./fixtures/rows.ts";

// 上限で切った一覧の、残りの数の欄（docs/nd-factory/refusal-rules.md の「断る・待たせる・減らすときに出すもの」、#3689・#4025）。
// 数を送らない前の版のデータも、数を持つデータも、変えずに読める

const SCAN = "scn_01890a5d-ac96-774b-bcce-000000000001";
const SESSION = "ses_01890a5d-ac96-774b-bcce-000000000001";
const candidates = [candidateOf({ name: "ACME_TOKEN", kind: "env", location: "~/.zshrc", bytes: null, reason: "secret_suffix" })];
const value = { key: "sample.limit", scope: "pc", value: "3", path: null, merged: [], unused: [] };
const definition = { key: "sample.limit", description: "", description_en: null, unit: null, class: "normal", scopes: ["pc"], pending: false };
const reading: NdfSettingReading = { place: "pc", ndf_version: "12.3.19", definitions_digest: "d".repeat(64), problem: null, values: [value], unknown: [], read_at: "2026-12-10T00:00:00.000Z" };

const TALK = { container_id: SESSION, session_id: "organizer-1" };
const commands = { skills: [{ name: "ndf:release", description: "Release." }], builtins: ["compact"] };
const beat = (count?: number) => ({
  sessions: [{ ...TALK, name: "acme", role: "organizer", started_at: "2026-12-10T00:00:00.000Z", commands }],
  paused: false,
  collector: "running",
  no_organizer: false,
  rejected_sessions: 0,
  key_storage: "secure_enclave",
  ...(count === undefined ? {} : { session_skills_remaining: [{ ...TALK, count }] }),
});
const sessionsList = operationByName("local_sessions.list");
const sessionsResult = sessionsList?.result as z.ZodType;
const sessionsPage = (count?: number) => {
  const page = structuredClone(sessionsList?.examples?.normal?.[0]) as { items: Record<string, unknown>[] };
  if (count !== undefined) Object.assign(page.items[0]!, { open_questions_remaining: count, skills_remaining: count, subagents_remaining: count });
  return page;
};

const connectionsList = operationByName("browser_connections.list");
const connectionsPage = (count?: number) => {
  const page = structuredClone(connectionsList?.examples?.normal?.[0]) as { items: Record<string, unknown>[] };
  if (count !== undefined) page.items[0]!["origins_remaining"] = count;
  return page;
};
const numbers = (count?: number) => ({ short_id: 12, sessions: [{ short_id: 3, name: null, repository: "acme/web", branch: null, state: "stopped" }], ...(count === undefined ? {} : { sessions_remaining: count }) });
const project = (count?: number) => ({
  name: "acme-web",
  consultation: false,
  repositories: [{ github_repo: "acme/web", primary: true }],
  secrets: [],
  clouds: [],
  ...(count === undefined ? {} : { repositories_remaining: count, secrets_remaining: count }),
});

const sha = "a".repeat(40);
const failedPlugins = [{ name: "release-notes", commit_sha: sha, reason: "not_fetched", session_ids: [SESSION] }];
const unplacedBeat = (count?: number) => ({ ...beat(), unplaced_plugins: failedPlugins, ...(count === undefined ? {} : { unplaced_plugins_remaining: [{ session_id: SESSION, remaining: count }] }) });
const givenPlugins = (count?: number) => ({ session_id: SESSION, plugins: [{ name: "release-notes", repository: "acme/skills", path: "skills/release-notes", commit_sha: sha }], ...(count === undefined ? {} : { plugins_remaining: count }) });
/** 一覧の操作の見本のページ。count があれば、先頭の行に残りの数を付ける */
const pageWith = (operation: string, field: string) => (count?: number) => {
  const page = structuredClone(operationByName(operation)?.examples?.normal?.[0]) as { items: Record<string, unknown>[] };
  if (count !== undefined) page.items[0]![field] = count;
  return page;
};
const pluginsPage = pageWith("plugins.list", "unplaced_remaining");
const handoffsPage = pageWith("session_handoffs.list", "handoffs_remaining");

const CASES: readonly [string, z.ZodType, (count?: number) => object][] = [
  [
    "ndf設定の読み取り",
    ndfSettingReportRequest,
    (count) =>
      count === undefined
        ? { reading, definitions: [definition] }
        : { reading: { ...reading, values: [{ ...value, rest: { merged: count, unused: count } }], rest: { definitions: count, values: count, unknown: count } }, definitions: [{ ...definition, scopes_rest: count }] },
  ],
  ["ndf設定の行", ndfValuesRow, (count) => ({ ...ROW_CASES["ndf_values"]?.sample, ...(count === undefined ? {} : { rest: { values: count } }) })],
  ["探した候補の返し", secretScanResultsRequest, (count) => ({ scans: [{ scan_id: SCAN, candidates, ...(count === undefined ? {} : { candidates_rest: count }) }] })],
  ["会話から探した候補", secretTransferPlanRequest, (count) => ({ session_id: SESSION, candidates, entries: [], ...(count === undefined ? {} : { candidates_rest: count }) })],
  ["ハートビートの使える命令", heartbeatRequest, beat],
  ["使える命令の行", sessionCommandsRow, (count) => ({ ...ROW_CASES["session_commands"]?.sample, ...(count === undefined ? {} : { skills_remaining: count }) })],
  ["会話の一覧", sessionsResult, sessionsPage],
  ["短いセッション ID の一覧（#4026）", sessionNumbers, numbers],
  ["プロジェクトの設定の写し（#4026）", sessionProject, project],
  ["ブラウザの接続の一覧（#4026）", connectionsList?.result as z.ZodType, connectionsPage],
  ["ハートビートの置けなかったプラグイン（#4027）", heartbeatRequest, unplacedBeat],
  ["セッションに渡すプラグインの一覧（#4027）", sessionPluginsOf, givenPlugins],
  ["プラグインの一覧（#4027）", operationByName("plugins.list")?.result as z.ZodType, pluginsPage],
  ["引継ぎ文書の一覧（#4027）", operationByName("session_handoffs.list")?.result as z.ZodType, handoffsPage],
  ["探した結果の行", secretScanRow, (count) => ({ ...ROW_CASES["secret_scan"]?.sample, ...(count === undefined ? {} : { candidates_rest: count }) })],
];

describe.each(CASES)("%s", (_name, schema, of) => {
  it("残りの数の無い前の版のデータを、変えずに読む", () => {
    expect(schema.parse(of())).toEqual(of());
  });

  it("残りの数を読む。切っていないことを 0 では送らない", () => {
    expect(schema.parse(of(3))).toEqual(of(3));
    expect(schema.safeParse(of(0)).success).toBe(false);
  });
});

describe("残りの数を知らない前の版（#4025）", () => {
  it("API は、残りの数の付いたハートビートを断らず、使える命令も残りの中身も今と同じに読む。会話の中に足した項目は断るので、外に置く", () => {
    const { session_skills_remaining: _added, ...olderShape } = heartbeatRequest.shape;
    const older = z.object(olderShape);
    expect(older.parse(beat(3))).toEqual(older.parse(beat()));
    const [session] = beat().sessions;
    expect(older.safeParse({ ...beat(), sessions: [{ ...session, skills_remaining: 3 }] }).success).toBe(false);
  });

  it("API は、残りの数の付いた使える命令の行を、付いていない行と同じに読む", () => {
    const { skills_remaining: _added, ...olderShape } = sessionCommandsRow.shape;
    const sample = ROW_CASES["session_commands"]?.sample;
    expect(z.object(olderShape).parse({ ...sample, skills_remaining: 3 })).toEqual(sample);
  });

  it("フロントは、残りの数の付いた会話の一覧を断らず、使える命令とサブエージェントの会話を今と同じに読む", () => {
    // 前の版の行の形。知らない項目を断る形のまま、応答を読む側の緩め方で読む
    const row = (sessionsResult as unknown as { shape: { items: { element: z.ZodObject } } }).shape.items.element;
    const { open_questions_remaining: _questions, skills_remaining: _skills, subagents_remaining: _agents, ...olderRow } = row.shape;
    const older = z.strictObject({ ok: z.literal(true), items: z.array(z.strictObject(olderRow)), next_cursor: z.null() });
    expect(older.safeParse(sessionsPage(3)).success).toBe(false);
    expect(readTolerant(older, sessionsPage(3)).data).toEqual(sessionsPage());
  });

  it("nd ランタイムは、残りの数の付いたセッションの一覧と設定の写しを断らず、今と同じに読む（#4026）", () => {
    const { sessions_remaining: _sessions, ...olderNumbers } = sessionNumbers.shape;
    expect(z.object(olderNumbers).parse(numbers(3))).toEqual(numbers());
    const { repositories_remaining: _repositories, secrets_remaining: _secrets, ...olderProject } = sessionProject.shape;
    expect(z.object(olderProject).parse(project(3))).toEqual(project());
  });

  it("API は、外したオリジンの付いた接続の行を、付いていない行と同じに読む（#4026）", () => {
    const { dropped_origins: _dropped, ...olderShape } = browserConnectionRow.shape;
    const sample = ROW_CASES["browser_connection"]?.sample;
    expect(z.object(olderShape).parse({ ...sample, dropped_origins: ["https://docs.example.com"] })).toEqual(sample);
  });

  it("API は、置けなかったプラグインの残りの数の付いたハートビートとマシンの行を断らず、今と同じに読む。一覧の中に足した項目は断るので、外に置く（#4027）", () => {
    const { unplaced_plugins_remaining: _added, ...olderShape } = heartbeatRequest.shape;
    const older = z.object(olderShape);
    expect(older.parse(unplacedBeat(3))).toEqual(unplacedBeat());
    expect(older.safeParse({ ...beat(), unplaced_plugins: [{ ...failedPlugins[0], remaining: 3 }] }).success).toBe(false);
    const { unplaced_plugins_remaining: _column, ...olderRow } = machineRowV2.shape;
    const sample = ROW_CASES["machine"]?.sample;
    expect(z.object(olderRow).parse({ ...sample, unplaced_plugins_remaining: [{ session_id: SESSION, remaining: 3 }] })).toEqual(sample);
  });

  it("nd ランタイムは、残りの数の付いた渡すプラグインの一覧を断らず、今と同じに読む（#4027）", () => {
    const { plugins_remaining: _added, ...olderShape } = sessionPluginsOf.shape;
    expect(z.object(olderShape).parse(givenPlugins(3))).toEqual(givenPlugins());
  });

  it.each([
    ["plugins.list", "unplaced_remaining", pluginsPage],
    ["session_handoffs.list", "handoffs_remaining", handoffsPage],
  ] as const)("フロントは、残りの数の付いた %s の応答を断らず、今と同じに読む（#4027）", (operation, field, page) => {
    const row = (operationByName(operation)?.result as unknown as { shape: { items: { element: z.ZodObject } } }).shape.items.element;
    const olderRow = Object.fromEntries(Object.entries(row.shape).filter(([key]) => key !== field));
    const older = z.strictObject({ ok: z.literal(true), items: z.array(z.strictObject(olderRow)), next_cursor: z.null() });
    expect(readTolerant(older, page(3)).data).toEqual(page());
  });
});
