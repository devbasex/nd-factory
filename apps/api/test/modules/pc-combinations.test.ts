import { type ApprovalRequest, WAITING_APPROVALS_MAX, type WaitingPlace } from "@nd-factory/contracts/machine-endpoint";
import { type MachineRow, PLACES_MAX, type SessionContainerRow } from "@nd-factory/contracts/rows/local";
import { describe, expect, it } from "vitest";
import { asksAt, type CombinationAsk, type CombinationSession, type CombinationTrouble, combinationName, expectOutcome, PC_COMBINATIONS, type PlacesCombination, type SessionsCombination } from "../../../../packages/core/test/fixtures/pc-combinations.ts";
import { ndfSettingReportsCreate } from "../../src/modules/local/ndf-settings.ts";
import { sessionMessageCreate } from "../../src/modules/local/session-messages.ts";
import { mergePlaces } from "../../src/modules/machines/heartbeats.ts";
import { human, id, MCH, MCH2, OTHER_PRJ, OTHER_TEAM, OUTSIDER, OWNER, PRJ, T0, TEAM, uuid, world } from "./world.ts";

// 1 台の PC で起きる組み合わせ（docs/nd-factory/refusal-rules.md）を、待ちの一覧を続けて届けた後の依頼の行で確かめる。表は nd ランタイムの側と共有する

type World = ReturnType<typeof world>;
const PCS = { first: { machineId: MCH, owner: OWNER }, second: { machineId: MCH2, owner: OWNER }, stranger: { machineId: id("mch", 4), owner: OUTSIDER } } as const;
const PROJECTS = { own: { project_id: PRJ, team_id: TEAM }, another: { project_id: id("prj", 3), team_id: TEAM }, strangers: { project_id: OTHER_PRJ, team_id: OTHER_TEAM } } as const;
const SHORT_IDS = { a: 1, b: 2, c: 3 } as const;
const sessionId = (name: CombinationSession["name"]) => `ses_${uuid(0x60 + SHORT_IDS[name])}` as const;
/** 要約値は中身だけで決まるので、同じ PR を待つ 2 つのセッションで同じになる */
const digestOf = ({ issue }: CombinationAsk): string => issue.toString(16).padStart(64, "0");

function seeded(sessions: readonly CombinationSession[]): World {
  const w = world();
  w.machine(PCS.stranger.machineId, OUTSIDER);
  w.project(PROJECTS.another.project_id, TEAM);
  for (const { name, pc, project, role, version, main } of sessions) {
    if (version === "old") w.machine(PCS[pc].machineId, PCS[pc].owner, { runtime_version: "0.3.0" });
    const mission: Partial<SessionContainerRow> = role === "mission" ? { consultation: { theme_id: `thm_${uuid(1)}`, web: true, mission: true } } : {};
    w.session({ machine_id: PCS[pc].machineId, session_id: sessionId(name), ...PROJECTS[project], repository: main, short_id: SHORT_IDS[name], name, ...mission });
  }
  return w;
}

/**
 * 1 つのセッションの待ちの一覧。計画を読めないセッションと止まったセッションは一覧に載らず（null）、サブリポジトリを読めないか上限で切った一覧には、
 * 全部ではない印（`complete` が偽）が付く
 */
function listed(session: CombinationSession, phase: number, trouble: CombinationTrouble | undefined): WaitingPlace | null {
  const isPartial = trouble === "origin_unreadable" || trouble === "tracker_unreadable";
  if (trouble !== undefined && !isPartial) return null;
  const digests = asksAt(session, phase).filter(({ repo }) => !isPartial || repo === session.main).map(digestOf);
  const incomplete = isPartial || digests.length > WAITING_APPROVALS_MAX ? { complete: false } : {};
  return { container_id: sessionId(session.name), repository: session.main, digests: digests.slice(0, WAITING_APPROVALS_MAX), ...incomplete };
}

const requestOf = (session: CombinationSession, ask: CombinationAsk): ApprovalRequest => ({
  container_id: sessionId(session.name),
  repository: ask.repo,
  issue: ask.issue,
  pr: ask.issue,
  step: "approve_merge",
  what: "本番へのマージ",
  digest: digestOf(ask),
  material: { summary: "作り物の資料", design_review: null, diff: null, merge: null, unknown_fields: [], truncated: [] },
});

/** 取り消していない依頼（`<セッション>#<Issue>`）。二重に作れば 2 つ並ぶ */
const keptIn = (w: World): string[] =>
  approvalRows(w)
    .filter(({ state }) => state !== "canceled")
    .map(({ origin, issue }) => `${Object.keys(SHORT_IDS).find((name) => sessionId(name as CombinationSession["name"]) === origin.container_id)}#${issue.split("#")[1]}`)
    .sort();
const approvalRows = (w: World) => w.table.rows("decisions").filter(({ sk }) => String(sk).startsWith("APPROVAL#")) as unknown as { approval_id: string; state: string; issue: string; origin: { owner_id: string; container_id: string } }[];

/** 段階ごとに、PC ごとのハートビートと、求められた資料を届ける。残っている依頼を段階ごとに返す */
async function keptByPhase(w: World, { sessions, phases }: SessionsCombination): Promise<string[][]> {
  const out: string[][] = [];
  for (const [phase, { trouble }] of phases.entries()) {
    w.now.ms += 60_000;
    for (const [pc, { machineId, owner }] of Object.entries(PCS)) {
      const on = sessions.filter((session) => session.pc === pc && trouble[session.name] !== "away");
      if (on.length === 0) continue;
      const waiting = on.flatMap((session) => listed(session, phase, trouble[session.name]) ?? []);
      const { approvals_wanted = [] } = await w.waits(waiting, on.map(({ name }) => sessionId(name)), machineId);
      for (const { container_id, digest } of approvals_wanted) {
        const session = on.find(({ name }) => sessionId(name) === container_id)!;
        await w.requestApproval(requestOf(session, session.asks.find((ask) => digestOf(ask) === digest)!), machineId, owner);
      }
    }
    out.push(keptIn(w));
  }
  return out;
}

/** 別のチームの人の一覧に出るか、無い依頼と違う返しになる依頼 */
async function leaked(w: World): Promise<string[]> {
  const out: string[] = [];
  for (const viewer of [OWNER, OUTSIDER]) {
    const seen = (await w.read(human(viewer), "approvals.list", { state: "waiting" })).items.map((row) => row["approval_id"]);
    const missing = await w.read(human(viewer), "approvals.get", { approval_id: `apr_${uuid(0xfff)}` });
    for (const { approval_id, origin } of approvalRows(w)) {
      if (origin.owner_id === viewer) continue;
      const found = await w.read(human(viewer), "approvals.get", { approval_id });
      if (seen.includes(approval_id) || JSON.stringify(found) !== JSON.stringify(missing)) out.push(approval_id);
    }
  }
  return out;
}

/** 上限まで覚えた置き場がすべて動いたまま 1 つ増え、上限で切った報告が届いた後に、消えたものとして扱われる置き場の数 */
async function gonePlaces({ count }: PlacesCombination): Promise<number> {
  const at = new Date(T0).toISOString();
  const all = Array.from({ length: count }, (_, n) => ({ container_id: `dev-${n}`, container_name: null, state: "running" as const, last_seen_at: at }));
  const places = [...mergePlaces(all.slice(0, PLACES_MAX), all.slice(-PLACES_MAX), T0, true)];
  const w = world();
  const reading = { ndf_version: "12.0.0", definitions_digest: null, problem: null, values: [], unknown: [], read_at: at };
  let gone = 0;
  for (const { container_id } of all) {
    const { result } = await ndfSettingReportsCreate(w.db, { machine_id: MCH, places, places_partial: true }, { reading: { place: container_id, ...reading } }, T0);
    if (result === "closed" || places.some((place) => place.container_id === container_id && place.state === "removed")) gone += 1;
  }
  return gone;
}

describe("1 台の PC で起きる組み合わせ（API）", () => {
  it.each(PC_COMBINATIONS.map((combination) => [combinationName(combination, "api"), combination] as const))("%s", async (_name, combination) => {
    if (combination.kind === "places") return expectOutcome(combination, "api", await gonePlaces(combination), 0);
    const w = seeded(combination.sessions);
    expectOutcome(combination, "api", await keptByPhase(w, combination), combination.phases.map(({ kept }) => [...kept].sort()));
    expect(await leaked(w)).toEqual([]);
    if (combination.refused === null) return;
    const { from, to, reason } = combination.refused;
    const { result } = await sessionMessageCreate(w.db, { machine_id: MCH, user_id: OWNER } as MachineRow, { request_id: uuid(0x100), session_id: sessionId(from), to_short_id: SHORT_IDS[to], to_name: to, text: "作り物の文" }, w.clock);
    expect(result).toEqual({ result: "refused", reason });
  });
});
