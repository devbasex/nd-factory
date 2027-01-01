import { createHash } from "node:crypto";
import type { SessionHandoffDocument, SessionReport } from "@nd-factory/contracts/machine-endpoint";
import { type MachineRow, SESSION_HANDOFFS_LIST_MAX } from "@nd-factory/contracts/rows/local";
import type { Id } from "@nd-factory/core/ids";
import { describe, expect, it } from "vitest";
import { sessionInstructions, sessionReportsCreate } from "../../src/modules/local/containers.ts";
import { handoffsConsistent, sessionHandoffGet, sessionHandoffsCreate } from "../../src/modules/local/session-handoffs.ts";
import { bodyOf, newEnv, register, send as post } from "./machine-harness.ts";
import { human, MCH, MCH2, MEMBER, MEMBER_MCH, OWNER, PRJ, refusal, SES, TEAM, uuid, world } from "./world.ts";

// 前のセッションから続ける（#1162。session-handoffs.md の「前のセッションから続ける」）。引継ぎ文書の写しの受け取り・一覧・渡し方と、
// 続きから始めるときの前のセッションの停止

const doc = (name: string, body: string, over: Partial<SessionHandoffDocument> = {}): SessionHandoffDocument => ({ repository: "acme/web", name, purpose: `${name} の目的`, written_at: "2026-12-10T03:00:00.000Z", body, sha256: createHash("sha256").update(body).digest("hex"), ...over });
const ORGANIZER = doc("organizer-acme", "# 引継ぎ\n次に実行するコマンド: /goal 続ける\n");

const setup = () => {
  const w = world();
  // 前のセッションは MCH、続きは別の PC の MCH2 で始める
  for (const machine of [MCH, MCH2]) w.machine(machine, OWNER, { containers: "ready", runtime_features: ["handoff"] });
  w.machine(MEMBER_MCH, MEMBER, { containers: "ready", runtime_features: ["handoff"] });
  const send = (handoffs: readonly SessionHandoffDocument[], machine: Id<"mch"> = MCH, session_id: string = SES) => sessionHandoffsCreate(w.db, machine, { session_id: session_id as Id<"ses">, handoffs: [...handoffs] }, w.now.ms);
  /** 全部ではない印を付けて送る */
  const sendPart = (handoffs: readonly SessionHandoffDocument[]) => sessionHandoffsCreate(w.db, MCH, { session_id: SES as Id<"ses">, handoffs: [...handoffs], complete: false }, w.now.ms);
  const handoffs = async (repository = "acme/web", principal = human(OWNER)) => (await w.read(principal, "session_handoffs.list", { project_id: PRJ, repository })).items;
  const containers = async () => (await w.read(human(OWNER), "session_containers.list", {})).items as { session_id: string; state: string; continue_from?: unknown }[];
  const previous = async () => (await containers()).find((c) => c.session_id === SES);
  const start = (continue_from?: object, machine_id: Id<"mch"> = MCH2) => w.call(human(OWNER), "session_containers.create", { project_id: PRJ, machine_id, repository: "acme/web", ...(continue_from === undefined ? {} : { continue_from }) });
  const machineRow = (machine: Id<"mch">) => w.table.row("local", { pk: `USER#${OWNER}`, sk: `MACHINE#${machine}` }) as unknown as MachineRow;
  const instructions = async (machine: Id<"mch">, withHandoffs = true) => (await sessionInstructions(w.db, machineRow(machine), { withTeams: true, withSecrets: true, withConsultations: true, withRuns: true, withClis: false, withHandoffs, nowMs: w.now.ms })).instructions;
  const handed = (session_id: string, generation = 1) => sessionHandoffGet(w.db, machineRow(MCH2), { session_id: session_id as Id<"ses">, generation }, w.now.ms);
  return { ...w, send, sendPart, handoffs, containers, previous, start, instructions, handed };
};

describe("写しの受け取りと一覧", () => {
  it("送った写しを、本文を除いて一覧に返す。同じ中身は書き直さず、無くなった名前の写しは消す", async () => {
    const at = setup();
    at.session();
    expect(await at.send([ORGANIZER, doc("dev-acme", "# オーガナイザー\n")])).toEqual({ result: "recorded" });
    const first = await at.handoffs();
    expect(first.map((h) => h["name"]).sort()).toEqual(["dev-acme", "organizer-acme"]);
    expect(first[0]).not.toHaveProperty("body");
    expect(first.find((h) => h["name"] === "organizer-acme")).toMatchObject({ session_id: SES, machine_id: MCH, session_state: "running", purpose: "organizer-acme の目的" });

    at.now.ms += 60_000;
    await at.send([ORGANIZER]);
    const second = await at.handoffs();
    expect(second.map((h) => h["name"])).toEqual(["organizer-acme"]);
    expect(second[0]?.["received_at"]).toBe(first.find((h) => h["name"] === "organizer-acme")?.["received_at"]);
  });

  it("上限を超えたら、新しい順に上限まで返し、先頭の行に残りの数を付ける。見えないリポジトリの分は数えず、上限以下なら付けない（#4027）", async () => {
    const at = setup();
    const OTHER = `ses_${uuid(0x77)}` as Id<"ses">;
    at.session();
    at.session({ session_id: OTHER });
    const docs = (from: number, count: number, over = {}) => Array.from({ length: count }, (_, k) => doc(`d${from + k}`, "a", { written_at: new Date(Date.UTC(2026, 10, 1, from + k)).toISOString(), ...over }));
    await at.send(docs(0, 12));
    await at.send([...docs(12, 8), ...docs(40, 5, { repository: "acme/api" })], MCH, OTHER);
    const full = await at.handoffs();
    expect([full.length, full.filter((h) => "handoffs_remaining" in h)]).toEqual([SESSION_HANDOFFS_LIST_MAX, []]);

    await at.send([...docs(12, 11), ...docs(40, 5, { repository: "acme/api" })], MCH, OTHER);
    const cut = await at.handoffs();
    expect([cut.length, cut[0]?.["name"], cut[0]?.["handoffs_remaining"]]).toEqual([SESSION_HANDOFFS_LIST_MAX, "d22", 3]);
    expect(cut.slice(1).filter((h) => "handoffs_remaining" in h)).toEqual([]);
  });

  it("最後に書いた時刻の新しい順に並べる", async () => {
    const at = setup();
    at.session();
    await at.send([doc("old", "a", { written_at: "2026-12-09T00:00:00.000Z" }), doc("new", "b", { written_at: "2026-12-10T00:00:00.000Z" })]);
    expect((await at.handoffs()).map((h) => h["name"])).toEqual(["new", "old"]);
  });

  it("プロジェクトに登録していないリポジトリの文書は捨て、ほかのリポジトリの文書は一覧で絞る", async () => {
    const at = setup();
    at.session();
    await at.send([ORGANIZER, doc("api", "c", { repository: "acme/api" }), doc("stranger", "d", { repository: "acme/unknown" })]);
    expect((await at.handoffs()).map((h) => h["name"])).toEqual(["organizer-acme"]);
    expect((await at.handoffs("acme/api")).map((h) => h["name"])).toEqual(["api"]);
    expect(await at.handoffs("acme/unknown")).toEqual([]);
  });

  it("全部ではない印のある一覧では、載っていない文書の写しを残す。印の無い一覧では消す", async () => {
    const at = setup();
    at.session();
    await at.send([ORGANIZER, doc("dev-acme", "a")]);
    await at.sendPart([doc("new", "b")]);
    expect((await at.handoffs()).map((h) => h["name"]).sort()).toEqual(["dev-acme", "new", "organizer-acme"]);
    await at.sendPart([]);
    expect(await at.handoffs()).toHaveLength(3);
    await at.send([]);
    expect(await at.handoffs()).toEqual([]);
  });

  it("登録していないリポジトリの文書は、数・理由・次にすること・名前を返し、数をセッションの一覧に出す。無くなれば消す", async () => {
    const at = setup();
    at.session();
    const strangers = [doc("s1", "d", { repository: "acme/unknown" }), doc("s2", "e", { repository: "acme/unknown" })];
    const count = async () => ((await at.containers())[0] as { handoffs_unregistered?: number }).handoffs_unregistered;
    for (let n = 0; n < 2; n += 1) {
      expect(await at.send([ORGANIZER, ...strangers])).toEqual({ result: "reduced", reason: "repository_unregistered", next: "register", detail: { remaining: 2 }, unregistered: ["s1", "s2"] });
      expect(await count()).toBe(2);
    }
    expect(await at.send([ORGANIZER])).toEqual({ result: "recorded" });
    expect(await count()).toBeUndefined();
  });

  it("相談のセッションと、このマシンに無いセッションの写しは受けない", async () => {
    const at = setup();
    at.session({ consultation: { theme_id: "thm_01890a5d-ac96-774b-bcce-0000000000c1", web: false } as never });
    expect(await at.send([ORGANIZER])).toEqual({ result: "closed" });
    expect(await at.send([ORGANIZER], MCH2)).toEqual({ result: "closed" });
    expect(await at.handoffs()).toEqual([]);
  });

  it("持ち主のほかの人と、持ち主が席を失ったチームの写しは一覧に出さない", async () => {
    const at = setup();
    at.session();
    await at.send([ORGANIZER]);
    expect(await at.handoffs("acme/web", human(MEMBER))).toEqual([]);
    await at.unseat(TEAM, OWNER);
    expect(await at.handoffs()).toEqual([]);
  });

  it("名前の重なりと、本文と SHA-256 の食い違いを、形の誤りとして見分ける", () => {
    expect(handoffsConsistent([ORGANIZER])).toBe(true);
    expect(handoffsConsistent([ORGANIZER, ORGANIZER])).toBe(false);
    expect(handoffsConsistent([{ ...ORGANIZER, sha256: "0".repeat(64) }])).toBe(false);
  });

  it("削除の途中のセッションの写しは受けず、削除し終えたら写しも消す", async () => {
    const at = setup();
    at.session();
    await at.send([ORGANIZER]);
    at.session({ state: "deleting", instruction: "delete", generation: 2 });
    expect(await at.send([doc("late", "e")])).toEqual({ result: "closed" });
    expect(await sessionReportsCreate(at.db, MCH, [{ session_id: SES as Id<"ses">, generation: 2, kind: "deleted" } as SessionReport], at.now.ms)).toEqual(["recorded"]);
    expect(at.table.rows("local").filter((r) => String(r["sk"]).startsWith("HANDOFF#"))).toEqual([]);
  });
});

describe("登録していないリポジトリの文書が混ざった要求への返し", () => {
  const STRANGER = doc("stranger", "d", { repository: "acme/unknown" });

  it.each([
    ["新しい形を読める版には、数・理由・次にすることを返す", "handoff,handoff_refusals", { result: "reduced", reason: "repository_unregistered", next: "register", detail: { remaining: 1 }, unregistered: ["stranger"] }],
    ["読めない前の版には、今と同じ形で返す", "handoff", { result: "recorded" }],
  ])("%s", async (_label, features, reply) => {
    const e = await newEnv();
    const rows = world();
    rows.session();
    for (const table of ["teams", "projects", "local"] as const) for (const row of rows.table.rows(table)) if (!String(row["sk"]).startsWith("MACHINE#")) e.table.seed(table, row as never);
    const { token, nonce } = await register(e);
    const response = await post(e, { path: "/v1/machine/session_handoffs/create", token, nonce, features, body: { session_id: SES, handoffs: [ORGANIZER, STRANGER] } });
    expect([response.statusCode, bodyOf(response)]).toEqual([200, { ...reply, request_interval_seconds: 60 }]);
    expect(e.table.rows("local").flatMap((r) => (String(r["sk"]).startsWith("HANDOFF#") ? [r["name"]] : []))).toEqual(["organizer-acme"]);
  });
});

describe("前のセッションから続ける", () => {
  it("別の PC で続きから始めると、動いている前のセッションへ停止の指示を残し、新しいセッションに選んだ文書を渡す", async () => {
    const at = setup();
    at.session();
    await at.send([ORGANIZER]);
    const started = await at.start({ session_id: SES, name: "organizer-acme" });
    expect(started).toMatchObject({ ok: true, item: { state: "preparing" } });
    const session = started.item["session_id"] as string;

    expect(await at.previous()).toMatchObject({ state: "stopping" });
    expect(await at.instructions(MCH)).toMatchObject([{ session_id: SES, kind: "stop" }]);
    expect((await at.containers()).find((c) => c.session_id === session)).toMatchObject({ continue_from: { session_id: SES, name: "organizer-acme" } });

    expect(await at.instructions(MCH2)).toMatchObject([{ session_id: session, kind: "start", handoff: true }]);
    expect(await at.handed(session)).toEqual({ handoff: { repository: "acme/web", name: "organizer-acme", body: ORGANIZER.body, sha256: ORGANIZER.sha256 }, fromSessionId: SES });
  });

  it("準備の途中の前のセッションも停止する。停止中の前のセッションには指示を残さない", async () => {
    const preparing = setup();
    preparing.session({ state: "preparing", step: "repository", instruction: "start" });
    await preparing.send([ORGANIZER]);
    expect(await preparing.start({ session_id: SES, name: "organizer-acme" })).toMatchObject({ ok: true });
    expect(await preparing.previous()).toMatchObject({ state: "stopping" });

    const stopped = setup();
    stopped.session({ state: "stopped" });
    await stopped.send([ORGANIZER]);
    expect(await stopped.start({ session_id: SES, name: "organizer-acme" })).toMatchObject({ ok: true });
    expect(await stopped.previous()).toMatchObject({ state: "stopped" });
    expect(await stopped.instructions(MCH)).toEqual([]);
  });

  it("選ばずに始めると、前のセッションを止めず、文書の印も付けない", async () => {
    const at = setup();
    at.session();
    await at.send([ORGANIZER]);
    const started = await at.start();
    expect(started).toMatchObject({ ok: true });
    expect(await at.previous()).toMatchObject({ state: "running" });
    expect((await at.instructions(MCH2))[0]).not.toHaveProperty("handoff");
    expect(await at.handed(started.item["session_id"] as string)).toBeNull();
  });

  it.each<[string, (at: ReturnType<typeof setup>) => Promise<unknown>, object]>([
    ["無い名前", async () => undefined, { session_id: SES, name: "missing" }],
    ["ほかのリポジトリの文書", async (at) => at.send([doc("api", "c", { repository: "acme/api" })]), { session_id: SES, name: "api" }],
    ["持ち主の無いセッション", async () => undefined, { session_id: `ses_${uuid(0x99)}`, name: "organizer-acme" }],
  ])("選んだ文書を渡せなければ、始めずに handoff_not_found で断る: %s", async (_name, seed, from) => {
    const at = setup();
    at.session();
    await at.send([ORGANIZER]);
    await seed(at);
    expect(await at.start(from)).toEqual(refusal(409, "handoff_not_found"));
    expect(await at.previous()).toMatchObject({ state: "running" });
  });

  it("ほかの人のセッションの文書は、持ち主の新しいセッションへ渡さない", async () => {
    const at = setup();
    at.session({ machine_id: MEMBER_MCH });
    await at.send([ORGANIZER], MEMBER_MCH);
    expect(await at.start({ session_id: SES, name: "organizer-acme" })).toEqual(refusal(409, "handoff_not_found"));
  });

  it("持ち主が前のセッションのチームの席を失ったら、渡さない", async () => {
    const at = setup();
    at.session();
    await at.send([ORGANIZER]);
    const session = (await at.start({ session_id: SES, name: "organizer-acme" })).item["session_id"] as string;
    await at.unseat(TEAM, OWNER);
    expect(await at.handed(session)).toBeNull();
  });

  it("引継ぎ文書を扱えない nd ランタイムのマシンでは、続きから始められない", async () => {
    const at = setup();
    at.session();
    await at.send([ORGANIZER]);
    at.machine(MCH2, OWNER, { containers: "ready" });
    expect(await at.start({ session_id: SES, name: "organizer-acme" })).toEqual(refusal(409, "runtime_outdated"));
  });

  it("文書を渡すのは、最初の start の今の世代だけ。受け取れない前の版には印を付けない", async () => {
    const at = setup();
    at.session();
    await at.send([ORGANIZER]);
    const session = (await at.start({ session_id: SES, name: "organizer-acme" })).item["session_id"] as string;
    expect((await at.instructions(MCH2, false))[0]).not.toHaveProperty("handoff");
    expect(await at.handed(session, 2)).toBeNull();
    await sessionReportsCreate(at.db, MCH2, [{ session_id: session as Id<"ses">, generation: 1, kind: "running" }], at.now.ms);
    expect(await at.handed(session)).toBeNull();
  });
});
