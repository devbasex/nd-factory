import { writeRow } from "@nd-factory/contracts/row-codec";
import { localSessionCodec, type MachineRow } from "@nd-factory/contracts/rows/local";
import { describe, expect, it } from "vitest";
import { readInputs } from "../../src/modules/local/inputs.ts";
import { localLimitsOf, machineView } from "../../src/modules/machines/limits.ts";
import { bodyOf, heartbeatBody, machineRowNow, newEnv, send, serverNonceOf } from "./machine-harness.ts";
import { INC, MCH, SES, T0, world } from "./world.ts";

// 形に合わない質問の知らせ（#3490。docs/nd-factory/detail/decisions.md の「形に合わない質問の知らせ」）。ハートビートの HTTP の経路で動かす

const ASK = { container_id: SES, question_id: "0123456789abcdef0123456789abcdef", kind: "ask", fields: ["findings", "options.label"] };
const VERIFY = { container_id: SES, question_id: "fedcba9876543210fedcba9876543210", kind: "verify", fields: ["request.steps"] };
const READ = { approvals_waiting: [{ container_id: SES, repository: "acme/web", digests: [] }] };

async function setup(hasOrganizer = true) {
  const e = await newEnv();
  const rows = world();
  rows.session();
  for (const table of ["teams", "projects", "local"] as const) for (const row of rows.table.rows(table)) if (!String(row["sk"]).startsWith("MACHINE#")) e.table.seed(table, row as never);
  const talk = () =>
    e.table.seed("local", writeRow(localSessionCodec, { schema_version: 1, version: 1, incarnation: INC, machine_id: MCH, container_id: SES, session_id: "organizer-1", name: "", role: "organizer", started_at: new Date(T0).toISOString(), files: {}, next_seq: 1, expire_at: Math.floor(T0 / 1000) + 30 * 86_400 }));
  if (hasOrganizer) talk();
  let last: Awaited<ReturnType<typeof send>> | null = null;
  const beat = async (over: object) => {
    last = await send(e, last === null ? { body: heartbeatBody({ ...over }, e.key) } : { body: heartbeatBody({ ...over }), token: bodyOf(last)["token"] as string, nonce: serverNonceOf(last) });
    expect(last.statusCode).toBe(200);
  };
  /** machines.list が返す一覧（フロントが出すもの） */
  const shown = () => machineView(machineRowNow(e) as unknown as MachineRow, localLimitsOf({}), T0).malformed_asks;
  /** オーガナイザーの会話への文 */
  const told = async () => (await readInputs(e.userDb, MCH, e.deps.clock.epochMs())).map(({ session_id, origin, answers }) => ({ session_id, origin, text: answers[0] ?? "" }));
  return { beat, shown, told, talk };
}

describe("形に合わない質問の知らせ", () => {
  it.each([
    ["質問", ASK],
    ["検証依頼", VERIFY],
  ])("%s の ID と合わない項目の名前を、オーガナイザーの会話へ送り、フロントへ返す。直ると消える", async (name, ask) => {
    const { beat, shown, told } = await setup();
    await beat({ ...READ, malformed_asks: [ask] });
    expect(shown()).toEqual([ask]);
    expect(await told()).toEqual([{ session_id: "organizer-1", origin: "ask_conversation", text: expect.stringContaining(`- ${name} ${ask.question_id}・合わない項目: ${ask.fields.join(", ")}`) as string }]);
    await beat(READ);
    expect(shown()).toEqual([]);
  });

  it("同じ質問を何度読んでも、知らせは 1 回だけ。後から増えた質問は、その分だけを知らせる", async () => {
    const { beat, told } = await setup();
    for (let i = 0; i < 3; i++) await beat({ ...READ, malformed_asks: [ASK] });
    expect(await told()).toHaveLength(1);
    for (let i = 0; i < 2; i++) await beat({ ...READ, malformed_asks: [ASK, VERIFY] });
    const texts = (await told()).map(({ text }) => text);
    expect(texts.filter((text) => text.includes(ASK.question_id))).toHaveLength(1);
    expect(texts.filter((text) => text.includes(VERIFY.question_id))).toHaveLength(1);
  });

  it("オーガナイザーの会話が無い間はフロントにだけ出し、会話ができたら 1 回知らせる", async () => {
    const { beat, shown, told, talk } = await setup(false);
    await beat({ ...READ, malformed_asks: [ASK] });
    expect([shown(), await told()]).toEqual([[ASK], []]);
    talk();
    for (let i = 0; i < 2; i++) await beat({ ...READ, malformed_asks: [ASK] });
    expect(await told()).toHaveLength(1);
  });

  it("質問を読めなかった回は前のまま残し、セッションが無くなったら消す", async () => {
    const { beat, shown } = await setup();
    const sessions = [{ session_id: SES, state: "running" }];
    await beat({ ...READ, containers: { state: "ready", sessions }, malformed_asks: [ASK] });
    await beat({ approvals_waiting: [], containers: { state: "ready", sessions } });
    expect(shown()).toEqual([ASK]);
    await beat({ approvals_waiting: [], containers: { state: "ready", sessions: [] } });
    expect(shown()).toEqual([]);
  });

  it("ndf の出力が壊れていた回は前のまま残し、読めるようになっても、もう一度は知らせない", async () => {
    const { beat, shown, told } = await setup();
    await beat({ ...READ, malformed_asks: [ASK] });
    await beat({ approvals_waiting: [{ ...READ.approvals_waiting[0], complete: false, unread: [{ reason: "output_broken", count: 1 }] }] });
    expect(shown()).toEqual([ASK]);
    await beat({ ...READ, malformed_asks: [ASK] });
    expect(await told()).toHaveLength(1);
    await beat(READ);
    expect(shown()).toEqual([]);
  });

  it("項目を送らない前の版の nd ランタイムのハートビートも受け、何も出さない", async () => {
    const { beat, shown, told } = await setup();
    await beat(READ);
    expect([shown(), await told()]).toEqual([[], []]);
  });
});
