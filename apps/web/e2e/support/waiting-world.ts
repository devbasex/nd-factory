import { readFileSync } from "node:fs";
import { join } from "node:path";
import { humanLine, listOf, type LocalWorld, newWorld, pushLines, sessionRow } from "./local-server.ts";

// 承認・質問・検証依頼を待つ会話と、待っていない会話の 2 つを持つ世界。dock-panels.spec.ts と test/waiting-app.test.tsx が使う

type Row = Record<string, unknown>;
const sampleOf = (op: string): unknown => JSON.parse(readFileSync(join(import.meta.dirname, `../../../../packages/contracts/generated/dummy/${op}.json`), "utf8"));
// 承認・質問・検証依頼は、フロントから始めたセッションのコンテナの中で待つ
export const CONTAINER = "ses_01935b4e-7c2a-7d10-8f3e-000000001645";
const inSession = (row: Row): Row => (row["place"] === null ? row : { ...row, place: { ...(row["place"] as Row), container_id: CONTAINER } });
export const DETAILS = (sampleOf("approvals.get") as { normal: { item: Row }[] }).normal.map((sample) => inSession(sample.item));
const ROWS = (sampleOf("approvals.list") as { normal: { items: Row[] }[] }).normal[0]!.items.map(inSession);
const PROJECTS = (sampleOf("projects.list") as { normal: { items: Row[] }[] }).normal[0]!.items;
export const MERGE = DETAILS[2]!;
const { machine_id: MACHINE } = MERGE["place"] as { machine_id: string };
const PROJECT = String(MERGE["project_id"]);
const idOf = (gate: string) => String(DETAILS.find((item) => item["gate"] === gate)!["approval_id"]);
export const IDS = { approval: String(MERGE["approval_id"]), question: idOf("ask"), verification: idOf("verify") } as const;
export const OPEN: readonly string[] = Object.values(IDS);

export const NAMES = { "organizer-1": "acme-organizer", "organizer-2": "beta-organizer" } as const;
export type Id = keyof typeof NAMES;
// 承認などを待つのは 1 つ目の会話だけ
const PLACE: Record<Id, string> = { "organizer-1": CONTAINER, "organizer-2": "dev-2" };
const pathOf = (id: Id) => `/m/${MACHINE}/c/${PLACE[id]}/sessions/${id}`;
export const FIRST = pathOf("organizer-1");
export const SECOND = pathOf("organizer-2");
const at = "2026-01-02T00:00:00.000Z";

export function twoSessions(): LocalWorld {
  const rowOf = (id: Id) => sessionRow({ container_id: PLACE[id], place: { name: "dev" }, session_id: id, name: NAMES[id] });
  const world = newWorld({ session: rowOf("organizer-1"), others: [rowOf("organizer-2")] });
  (Object.keys(NAMES) as Id[]).forEach((id, i) => {
    const lines = newWorld();
    pushLines(lines, [humanLine(i + 1)]);
    world.chunksOf[id] = lines.chunks;
  });
  const run = { repo: "-", issue: 569, title: "請求の一覧", result: "running", step: "code", reason: null, pr: null, usd: 0.4, started_at: at, updated_at: at, steps: null };
  const runs = [run, { ...run, issue: 570, title: "請求の締め" }];
  world.replies = {
    "projects.list": listOf(PROJECTS.filter((row) => row["project_id"] === PROJECT)),
    "session_queues.list": listOf([{ machine_id: MACHINE, session_id: CONTAINER, queue: { status_version: "1", state: "running", concurrency: 1, running: 2, items: [], runs }, received_at: at }]),
    "approvals.list": listOf(ROWS.filter((row) => OPEN.includes(String(row["approval_id"])))),
    "approvals.get": ({ approval_id }: Row) => ({ ok: true, item: DETAILS.find((item) => item["approval_id"] === approval_id) }),
    "notices.list": listOf([]),
    // 件数は、チームとセッションのコンテナも読み終えてから決まる
    "session_containers.list": listOf([]),
    "teams.list": (sampleOf("teams.list") as { normal: unknown[] }).normal[0],
  };
  return world;
}

/** 「承認」と答えた後の、依頼の答え */
export const ANSWER = { word: "approved", reason: null, option: null, step: null, answered_by_name: "acme", developer_mode: null, answered_at: "2026-01-02T03:10:00.000Z" };

// kind の依頼に答えると、一覧から消えて答え済みになる
export function answeringWorld(kind: keyof typeof IDS = "approval"): LocalWorld {
  const world = twoSessions();
  const answered = () => world.calls.some((c) => c.name === "approvals.answer");
  world.replies["approvals.answer"] = { ok: true, item: { approval_id: IDS[kind] } };
  world.replies["approvals.list"] = () => listOf(ROWS.filter((row) => OPEN.includes(String(row["approval_id"])) && !(answered() && row["approval_id"] === IDS[kind])));
  world.replies["approvals.get"] = ({ approval_id }: Row) => {
    const item = DETAILS.find((detail) => detail["approval_id"] === approval_id);
    return { ok: true, item: answered() && approval_id === IDS[kind] ? { ...item, state: "answered", delivery: "delivered", answer: ANSWER } : item };
  };
  return world;
}

export const MERGE_TITLE = "請求の API の本番へのマージ";
