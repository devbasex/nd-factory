import { z } from "zod";
import { FEATURE_DISABLED } from "../feature-flags.ts";
import { idOf } from "../ids.ts";
import { okItem, okList } from "../operation.ts";
import { inputFailure, localInputState } from "../rows/local.ts";
import { actualEnvironment } from "../rows/local/acceptance-environments.ts";
import { acceptanceStart, acceptanceTest, acceptanceTestId, acceptanceTestsHeading, ACCEPTANCE_TESTS_MAX } from "../rows/local/acceptance-tests.ts";
import { githubRepo } from "../values.ts";
import { missionClosed, ownedBy } from "./marks.ts";
import { APPROVAL_A, list, MACHINE, one, uuid } from "./samples.ts";

// F31: 受け入れテスト（docs/nd-factory/detail/acceptance-tests.md）。フィーチャートグル acceptance_tests が Off の間は 404 feature_disabled で断る
const { read, human } = ownedBy("#2520");

// 会話へ送った文が届いたか（delivered で届いた）
const delivery = z.strictObject({ state: localInputState, failure: inputFailure.nullable() });

const listedTest = z.strictObject({
  ...acceptanceTest.shape,
  // 始めた記録。始めていなければ null
  started: acceptanceStart.nullable(),
  // 始めていなければ null
  delivery: delivery.nullable(),
  // 答えを待つ依頼。無ければ null
  approval_id: idOf("apr").nullable(),
});
// リポジトリ 1 つの見出しと行。rest は tests に入らなかった数（待っているものがある行は数えない）で、url で全部を読む
const acceptanceList = z.strictObject({ machine_id: idOf("mch"), session_id: idOf("ses"), github: githubRepo, ...acceptanceTestsHeading.omit({ digest: true }).shape, rest: z.int().min(0), tests: z.array(listedTest).max(ACCEPTANCE_TESTS_MAX) });
type ListedTest = z.infer<typeof listedTest>;
type AcceptanceList = z.infer<typeof acceptanceList>;

const SESSION = `ses_${uuid(0xe401)}`;
const AT = "2026-01-03T00:00:00.000Z";
const TEST: ListedTest = {
  test_id: "EXAMPLE-test-1",
  issue: 42,
  title: "通知から承認待ちを開く",
  url: "https://github.com/acme/web/issues/42",
  check: "通知を押すと、その承認待ちが開く",
  environment: { place: "phone", os: null, note: null },
  steps: { open: "https://staging.example.com", do: "届いた通知を押す", expect: "その承認待ちが開く" },
  document: null,
  waiting: null,
  truncated: [],
  started: null,
  delivery: null,
  approval_id: null,
};
const START: z.infer<typeof acceptanceStart> = { start_id: uuid(0x2520), kind: "test", machine_id: MACHINE, session_id: SESSION, required: TEST.environment, actual: { device: "pc", os: "macos", browser: "Chrome" }, substituted: true, same_chrome: false, input_id: `inp_${uuid(0xe501)}`, requested_at: AT };
const STARTED: ListedTest = {
  ...TEST,
  started: START,
  delivery: { state: "delivered", failure: null },
  approval_id: APPROVAL_A,
};
const listOf = (over: Partial<AcceptanceList>): AcceptanceList => ({ machine_id: MACHINE, session_id: SESSION, github: "acme/web", read_at: AT, total: 1, url: "https://github.com/acme/web/issues", rest: 0, tests: [TEST], ...over });

export const ACCEPTANCE_TEST_OPERATIONS = [
  // 自分のマシンの 1 つのセッションの一覧を、リポジトリごとに 1 件で返す。読める人は session_queues.list と同じで、ほかの人のセッションは、無いセッションと同じ空の一覧にする。
  // 応答の大きさの上限に収まらないリポジトリは、次のページに回す。cursor は前のページの next_cursor
  read("acceptance_tests.list", ["F31"], {
    item: z.strictObject({ machine_id: idOf("mch"), session_id: idOf("ses"), cursor: z.string().min(1).max(256).optional() }),
    result: okList(acceptanceList),
    rowId: "github",
    reasons: [FEATURE_DISABLED],
    examples: {
      normal: [list([listOf({ tests: [STARTED] })])],
      edge: [list([]), list([listOf({ total: 230, rest: 229, tests: [{ ...TEST, steps: null, waiting: { for: "ai_check", note: null }, truncated: ["check"] }, TEST] })])],
    },
  }),
  // 「テスト開始」（kind が test）か「このテストは要らない」（drop）を、セッションのオーガナイザーへ文で送り、始めた記録を残す。持ち主本人だけができる。
  // もう始めていれば、ほかのセッションで始めたものでも、送らずに今の記録を返す（だから冪等キーは要らない）。「もう一度送る」は、見ていた記録の start_id を replace_start_id に入れる。
  // 送り直すのは、それが今の記録で、文が届いたか、届かなかったときだけ。local_browser_id は押したブラウザーの登録済みの Chrome で、登録していないか分からなければ null
  human("acceptance_tests.start", ["F31"], "acceptance_tests.list", { auditKeys: ["machine_id", "session_id"], ...missionClosed("/m/{machine_id}/c/{session_id}/sessions/{session_id}") }, {
    item: z.strictObject({
      machine_id: idOf("mch"),
      session_id: idOf("ses"),
      github: githubRepo,
      test_id: acceptanceTestId,
      ...acceptanceStart.pick({ kind: true, substituted: true }).shape,
      actual: actualEnvironment,
      local_browser_id: idOf("lbr").nullable(),
      replace_start_id: acceptanceStart.shape.start_id.optional(),
    }),
    sameTarget: ["github", "test_id"],
    result: okItem(z.strictObject({ started: acceptanceStart, delivery })),
    reasons: [
      FEATURE_DISABLED,
      // リリース・届くこと・AI の確認のどれかを待つ行
      { code: "acceptance_test_waiting", status: 409, when: "always" },
      // 停止中。フロントは、先に session_containers.resume で再開してから送る
      { code: "session_not_running", status: 409, when: "always" },
      { code: "no_organizer", status: 409, when: "always" },
      // 会話へ文を送るとき（local_inputs.create）と同じ
      { code: "local_machine_read_only", status: 409, when: "always" },
      { code: "repository_not_private", status: 409, when: "always" },
    ],
    examples: { normal: [one({ started: START, delivery: { state: "pending", failure: null } })], edge: [] },
  }),
] as const;
