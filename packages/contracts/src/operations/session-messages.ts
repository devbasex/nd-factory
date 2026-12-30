import { z } from "zod";
import { idOf } from "../ids.ts";
import { okItem, okList } from "../operation.ts";
import { containerId, inputCause, inputFailure, inputHeld, localInputState, sessionName, sessionNumber, wrapperId } from "../rows/local.ts";
import { at } from "./fields.ts";
import { missionClosed, ownedBy } from "./marks.ts";
import { list, MACHINE, one, uuid } from "./samples.ts";

// F43: セッションから別のセッションへ送った指示の、送り元の側の読み出しと、渡せなかった文を閉じる操作（#1983。docs/nd-factory/detail/session-messages.md）。
// 読めるのは本人のログインだけ。取り下げは、送り先の会話と同じ local_inputs.withdraw を machine_id と input_id で呼ぶ
const { read, human } = ownedBy("#1983");

const sentMessage = z.strictObject({
  // 送り先の会話を指す 3 つの ID
  machine_id: idOf("mch"),
  container_id: containerId,
  session_id: wrapperId,
  input_id: idOf("inp"),
  // 送り先のセッションの今の番号と名前。消えたか、持ち主の席が無いチームのものなら null
  to: z.strictObject({ short_id: sessionNumber, name: sessionName.nullable() }).nullable(),
  text: z.string().min(1),
  state: localInputState,
  failure: inputFailure.optional(),
  // 渡せなかった理由と、待たせている理由。local_inputs.list と同じ
  cause: inputCause.optional(),
  held: inputHeld.optional(),
  // 本人が送り元の会話の末尾から外したか
  dismissed: z.boolean(),
  created_at: at,
});
type SentMessage = z.infer<typeof sentMessage>;

const sentOf = (n: number, over: Partial<SentMessage>): SentMessage => ({
  machine_id: MACHINE,
  container_id: `ses_${uuid(0xe401)}`,
  session_id: "organizer-1",
  input_id: `inp_${uuid(0xe380 + n)}`,
  to: { short_id: 2, name: "ログインの改善" },
  text: "#12 を次に流してください",
  state: "pending",
  dismissed: false,
  created_at: "2026-01-02T23:59:00.000Z",
  ...over,
});

export const SESSION_MESSAGE_OPERATIONS = [
  // 送り元のセッション 1 つから送った文を、送った順に返す。送ってから 24 時間で消える
  read("session_messages.list", ["F43"], {
    item: z.strictObject({ machine_id: idOf("mch"), session_id: idOf("ses") }),
    result: okList(sentMessage),
    rowId: "input_id",
    examples: { normal: [list([sentOf(1, { state: "delivered" }), sentOf(2, {})])], edge: [list([sentOf(3, { to: null, state: "failed", failure: "not_delivered" })])] },
  }),
  // 渡せなかったか、渡せたか分からない文を、本人が送り元の会話の末尾から外す。状態も期限も変えず、一覧には残る。もう一度送っても変わらない。
  // machine_id は送り先のマシン。委任とミッションの証明に許すと、AI のエージェントが、渡せなかったことを本人に見せずに片付けられる
  human("session_messages.dismiss", ["F43"], "session_messages.list", missionClosed("/"), {
    item: z.strictObject({ machine_id: idOf("mch"), input_id: idOf("inp") }),
    sameTarget: ["input_id"],
    result: okItem(z.strictObject({ input_id: idOf("inp") })),
    examples: { normal: [one({ input_id: sentOf(3, {}).input_id })], edge: [] },
  }),
] as const;
