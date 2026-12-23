import { z } from "zod";
import { idOf } from "../ids.ts";
import { okList } from "../operation.ts";
import { containerId, inputFailure, localInputState, sessionName, sessionNumber, wrapperId } from "../rows/local.ts";
import { at } from "./fields.ts";
import { ownedBy } from "./marks.ts";
import { list, MACHINE, uuid } from "./samples.ts";

// F43: ミッションのセッションから別のセッションへ送った指示の、送り元の側の読み出し（#1983。docs/nd-factory/detail/session-messages.md）。
// 読めるのは本人のログインだけ。取り下げは、送り先の会話と同じ local_inputs.withdraw を machine_id と input_id で呼ぶ
const { read } = ownedBy("#1983");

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
] as const;
