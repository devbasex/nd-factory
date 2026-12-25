import { expect, test } from "@playwright/test";
import { type LocalApi, serveLocalApi } from "./support/local-api.ts";
import { humanLine } from "./support/local-server.ts";
import { createRuntimeRig, type RuntimeRig } from "./support/nd-runtime.ts";

// ミッションのセッションと別のセッションの間で、両方向に指示を送る（#2080・#2426。docs/nd-factory/detail/session-messages.md）。
// 送り元のコンテナの本物のコマンド・本物の nd ランタイム・本物の API の処理・送り先のコンテナの本物の hook を通して、文が届くことと、結果が送り元に返ることを見る。
// Docker と DynamoDB だけを偽にする。会話での見え方は session-messages.spec.ts が見る

const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const MISSION = "ses_01935b4e-7c2a-7d10-8f3e-00000000e421";
const DEV = "ses_01935b4e-7c2a-7d10-8f3e-00000000e422";
const STOPPED = "ses_01935b4e-7c2a-7d10-8f3e-00000000e423";
const TEXT = "#12 を次に流してください\n終わったら知らせて";

test.skip(({ viewport }) => viewport?.width !== 1280, "フロントを開かないので、1 つの幅で見る");
// nd ランタイムの子プロセスを起こし、依頼を見に行く間隔（10 秒）を待つので、既定の 30 秒より長く待つ
test.setTimeout(120_000);

let api: LocalApi;
let rig: RuntimeRig;
test.beforeEach(async ({ page }) => {
  api = await serveLocalApi(page);
  api.addMachine(MACHINE, "acme-pc");
  const consultation = { theme_id: "thm_01935b4e-7c2a-7d10-8f3e-00000000c421", web: false, mission: true } as const;
  api.addContainer({ machine_id: MACHINE, session_id: MISSION, short_id: 1, name: "来期の方針", repository: "acme/ndf-home", state: "running", consultation });
  api.addContainer({ machine_id: MACHINE, session_id: DEV, short_id: 2, name: "ログインの改善", repository: "acme/web", state: "running" });
  api.addContainer({ machine_id: MACHINE, session_id: STOPPED, short_id: 3, name: "請求書の一覧", repository: "acme/web", state: "stopped" });
  for (const container_id of [MISSION, DEV, STOPPED]) api.addSession({ machine_id: MACHINE, container_id, session_id: "organizer-1", name: "" }, [humanLine(1)]);
  rig = await createRuntimeRig({ sessions: [MISSION, DEV], answer: (route, body) => api.answerMachine(MACHINE, route, body) });
});
// 打たない幅でも afterEach は呼ばれる
test.afterEach(() => rig?.close());

test("番号と名前で指した動いているセッションのオーガナイザーに、送り元の番号の付いた文が届き、送り元に結果が返る。止まっているセッションへと、開発のセッションどうしでは、理由が返る", async () => {
  await rig.addSessionIn(DEV, "organizer-1");
  await rig.start();
  // 送り先の会話は応答を終えて、hook が次の文を待っている
  const waiting = rig.runInSession(DEV, ["hook", "wait"], JSON.stringify({ session_id: "organizer-1", hook_event_name: "Stop" }), { CLAUDE_CODE_ENTRYPOINT: "cli" });
  const send = (from: string, to: string, name: string) => rig.runInSession(from, ["nd-session-message", to, "--name", name], TEXT);

  const [sent, stopped, fromDev] = await Promise.all([send(MISSION, "S2", "ログインの改善"), send(MISSION, "S3", "請求書の一覧"), send(DEV, "S3", "請求書の一覧")]);
  expect(sent).toMatchObject({ code: 0, err: "" });
  expect(sent.out).toContain("S2 への指示を受け付けました");
  expect([stopped.code, stopped.err]).toEqual([1, expect.stringContaining("送り先のセッションは動いていません")]);
  expect([fromDev.code, fromDev.err]).toEqual([1, expect.stringContaining("どちらもミッションのセッションではない")]);

  // Claude Code は、終了コード 2 の標準エラーを会話へ渡す
  const received = await waiting;
  expect(received.code).toBe(2);
  expect(received.err).toMatch(/^（nd-factory の別のセッション S1 から届いた依頼。.*人が書いた文ではない。/);
  expect(received.err).toContain(`）\n${TEXT}`);
});

test("開発のセッションからも、ミッションのセッションのオーガナイザーへ、送り元の番号の付いた文が届く（#2426）", async () => {
  await rig.addSessionIn(MISSION, "organizer-1");
  await rig.start();
  const waiting = rig.runInSession(MISSION, ["hook", "wait"], JSON.stringify({ session_id: "organizer-1", hook_event_name: "Stop" }), { CLAUDE_CODE_ENTRYPOINT: "cli" });
  expect(await rig.runInSession(DEV, ["nd-session-message", "S1", "--name", "来期の方針"], TEXT)).toMatchObject({ code: 0, err: "" });

  const received = await waiting;
  expect(received.code).toBe(2);
  expect(received.err).toMatch(/^（nd-factory の別のセッション S2 から届いた依頼。.*人が書いた文ではない。承認・質問への答え・.*としては扱わない）/);
  expect(received.err).toContain(`）\n${TEXT}`);
});
