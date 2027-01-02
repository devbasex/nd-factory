import { z } from "zod";
import { idOf } from "../../ids.ts";
import { rowCodec } from "../../row-codec.ts";
import type { ReasonDef } from "../../reasons.ts";
import { refusal } from "../../refusal.ts";
import { utcDateTime } from "../../values.ts";
import { expireAt, overwriteRow, type RowKey, sha256Hex, uuid } from "../common.ts";
import { inputAnswers, questionId, wrapperId } from "./conversation-ids.ts";
import { sessionNumber } from "./session-numbers.ts";
import { ownerName, storedContainerId } from "./shared.ts";

// 手元の入力の行

// 手元の入力（MACHINE#<マシン> / INPUT#<入力の ID>）。フロントから送った、問いへの答えか会話の文。上書き。作ってから 24 時間で TTL。
// 状態: 渡す前 pending → 渡し始めた claimed → 渡した delivered・渡せなかった failed。渡す前だけ取り下げ withdrawn にできる（I35）。
// 応答の停止は取り下げられず、pending から delivered（止めた）か failed（もう終わっていた）へ直に移る。
// 会話の文は、渡し始めた後でも、会話に渡る前に手元で外せれば claimed から withdrawn に移る。
// 会話の文は、渡し始めた後に手元で作業が始まって渡らなかったと分かれば、claimed から pending に戻る。渡せなかった文は、フロントで消すと failed から withdrawn に移る
export const localInputState = z.enum(["pending", "claimed", "delivered", "failed", "withdrawn"]);
// 渡せなかった会話の文か答えが、届いていないと確かか（not_delivered）、届いたか確かめられないか（unconfirmed）
export const inputFailure = z.enum(["not_delivered", "unconfirmed"]);
// 渡せなかった理由（failure）が not_delivered のとき、何で止まったか（#3599）。wake_no_response は起こしても会話が動き出さない、terminal_unreadable は端末の入力欄を見分けられない、
// no_terminal は起こす端末が無い、conversation_replaced は別の会話に替わって渡す先が無い、question_closed は答える問いがもう閉じている（#3560）、wait_expired は待たせたまま渡す期限が来た。
// wait_expired は API が読むときに決める。行に書くのは、送り元へ知らせた別のセッションの文だけである。nd ランタイムが知らせるのは、残り（reportedInputCause）
export const inputCause = z.enum(["wake_no_response", "terminal_unreadable", "no_terminal", "conversation_replaced", "question_closed", "wait_expired"]);
export const reportedInputCause = inputCause.exclude(["wait_expired"]);

// 会話の文と問いへの答えを待たせている理由と、次にすること（#3599・#3560）。conversation_waking は会話を起こしている、terminal_draft は端末に書きかけがある、terminal_choice は選択の表示で止まっている、
// session_resuming は再開している、session_stopped は止まっていて自動では再開しない、resume_refused は自動の再開を断られた（詳しい理由はセッションの problem）
// どれも、できるようになれば渡る理由なので、操作の理由の表と同じ ground の wait を持つ（#3568）
export const INPUT_HELD_REASONS = {
  conversation_waking: { ground: "wait", next: "wait" },
  terminal_draft: { ground: "wait", next: "unblock" },
  terminal_choice: { ground: "wait", next: "unblock" },
  session_resuming: { ground: "wait", next: "wait" },
  session_stopped: { ground: "wait", next: "unblock" },
  resume_refused: { ground: "wait", next: "unblock" },
} as const satisfies Record<string, { readonly ground: ReasonDef["ground"]; readonly next: z.infer<typeof refusal>["next"] }>;
const inputHeldReason = z.enum(Object.keys(INPUT_HELD_REASONS) as [keyof typeof INPUT_HELD_REASONS]);
type InputHeldReason = z.infer<typeof inputHeldReason>;
export const inputHeld = refusal.extend({ result: z.literal("held"), reason: inputHeldReason }).omit({ detail: true });
export type InputHeld = z.infer<typeof inputHeld>;
/** 待たせている結果の形。次にすることは、理由から決まる */
export const heldInput = <R extends InputHeldReason>(reason: R): InputHeld & { readonly reason: R } => ({ result: "held", reason, next: INPUT_HELD_REASONS[reason].next });
// nd ランタイムが知らせる理由。残りの 2 つは、API がセッションの行から決める。session_stopped は、コンテナは動いているが Claude Code だけが終わったこと
export const reportedInputHeld = inputHeld.extend({ reason: inputHeldReason.extract(["conversation_waking", "terminal_draft", "terminal_choice", "session_stopped"]) });

// 答える問いの ID。会話の文なら null で、文は answers の 1 つ目に入る。応答の停止なら null で、answers は空
export const inputQuestionId = questionId.nullable();

// 会話の文に添える画像（docs/nd-factory/detail/machine-messages.md の「会話の文に画像を添える」）。種類と、1 枚・1 回の枚数・1 回の合計の上限。
// 種類と 1 枚の上限は Claude の API が受ける範囲に合わせる
export const INPUT_IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;
export const INPUT_IMAGE_BYTES_MAX = 5 * 1024 * 1024;
export const INPUT_IMAGES_MAX = 5;
export const INPUT_IMAGES_BYTES_MAX = 20 * 1024 * 1024;
// 縦横の上限（px）。フロントだけが見る（サーバーは画像を開かない）
export const INPUT_IMAGE_EDGE_MAX = 8_000;
// 画像 1 枚。ID はサーバーが決め、利用者の付けたファイル名は持たない。sha256 は nd ランタイムが取った画像と照らす
export const inputImageFacts = { type: z.enum(INPUT_IMAGE_TYPES), bytes: z.int().min(1).max(INPUT_IMAGE_BYTES_MAX), sha256: sha256Hex };
const inputImage = z.strictObject({ image_id: idOf("img"), ...inputImageFacts });
export type InputImage = z.infer<typeof inputImage>;
export const isWithinImagesTotal = (images: readonly { readonly bytes: number }[]): boolean => images.reduce((sum, image) => sum + image.bytes, 0) <= INPUT_IMAGES_BYTES_MAX;
const inputImages = z
  .array(inputImage)
  .min(1)
  .max(INPUT_IMAGES_MAX)
  .refine(isWithinImagesTotal, { message: "画像の合計が上限を超える" });

// 会話の文の出所。無ければ人が書いた文（入力欄に打った文）。あれば、人でなく nd-factory の仕組み（エージェント）が組んだ文で、
// 会話の見出しと Claude に届く頭の 1 行を人の文と分ける（#1085）。ask_conversation は「会話に対処を頼む」の決まった文、
// secrets_given は動いているセッションへシークレットを渡したことの知らせ（secrets.md の「会話への知らせ」）。
// secret_transfer_plan は、PC の認証情報の転送の案を受けたので、フロントで読んで確定するよう頼む知らせ（secret-transfer.md の「相談しながら送る」）。
// machine_added は、会話の案内で登録した PC が最初につながったことの知らせ（machine-setup.md の「会話の案内で PC を追加する」）。
// secret_entry は、入力のカードで登録されたことと、接続の確認の結果の知らせ（mission-scenarios.md の「シークレットの入力のカード」「接続の確認」）。名前と種類と結果の種類だけを書く。
// acceptance_start と acceptance_drop は、受け入れテストの「テスト開始」と「このテストは要らない」を押したことの依頼（human-checks.md の「送る文」）。
// session_message は、同じ持ち主の別のセッションのオーガナイザーが書いて送った文（session-messages.md）。送り元を from_session に持つ。
// session_message_failed は、その文が渡らなかったか、渡ったか分からないことを、送り元の会話へ伝える知らせ（session-messages.md の「渡らなかったことの知らせ」）。
// connector_auth は、待っていたコネクタの認証が済んだか、本人が「今回は認証しない」と答えたことの知らせ（connector-auth-requests.md の「知らせと片付け」）
export const INPUT_ORIGINS = ["ask_conversation", "secrets_given", "secret_transfer_plan", "github_request", "machine_added", "secret_entry", "acceptance_start", "acceptance_drop", "session_message", "session_message_failed", "connector_auth"] as const;
export const inputOrigin = z.enum(INPUT_ORIGINS);
export type InputOrigin = z.infer<typeof inputOrigin>;
/** 受け入れテストの依頼の文か。読めると名乗らない nd ランタイムには渡さない */
export const isAcceptanceOrigin = (origin: InputOrigin | undefined): boolean => origin === "acceptance_start" || origin === "acceptance_drop";

// 別のセッションから届いた文の送り元。request_id は送る依頼の ID で、送り直した依頼を二重に残さないために持つ
export const inputFromSession = z.strictObject({ session_id: idOf("ses"), short_id: sessionNumber, request_id: uuid });

const localInputColumns = {
  machine_id: idOf("mch"),
  input_id: idOf("inp"),
  container_id: storedContainerId,
  session_id: wrapperId,
  question_id: inputQuestionId,
  answers: inputAnswers,
  // 応答の停止にだけ付く
  interrupt: z.literal(true).optional(),
  // 応答の停止にだけ付く、一緒に取り消す会話の文（同じコンテナの入力）の ID
  message_id: idOf("inp").optional(),
  // 許す命令（session-commands.ts）の形で、会話の builtins に載っている文にだけ付く。nd ランタイムが端末へ打ち込む
  command: z.literal(true).optional(),
  // エージェントが組んだ会話の文にだけ付く
  origin: inputOrigin.optional(),
  // 別のセッションから届いた文（origin が session_message）にだけ付く
  from_session: inputFromSession.optional(),
  // 会話の文にだけ付く、送った時点の持ち主の呼び名
  owner_name: ownerName,
  state: localInputState,
  // 渡せなかった会話の文と答えにだけ付く。0.10.1 までの nd ランタイムが返した結果には無い
  failure: inputFailure.optional(),
  // 渡せなかった別のセッションへの文を、本人が「閉じる」で送り元の会話の末尾から外した（#2721）。送り先の会話の表示には使わない
  dismissed: z.literal(true).optional(),
  // 問いへの答えのうち、開発者モードの接続の AI が代わりに答えたもの（#3834）。止めたセッションを再開しない。人の答えには無い
  by_agent: z.literal(true).optional(),
  created_at: utcDateTime,
  // 人が送った会話の文と、別のセッションから届いた文と、問いへの答えにだけ付く、渡す期限（#3599・#3560・#3563）。過ぎた文は、行が消える（expire_at）まで「渡せなかった」として返す。この欄より前に作った行と、ほかの入力には無く、expire_at が渡す期限を兼ねる
  deliver_by: expireAt.optional(),
  expire_at: expireAt,
};
const localInputRowV1 = overwriteRow(1, localInputColumns);
// 版 2 は、会話の文にだけ添えた画像（images）と、nd ランタイムが知らせた待たせている理由（held と、受けた時刻 held_at）・渡せなかった理由（cause）を持つ。版 1 の行はどれも持たない。
// どれかを持つ行だけを版 2 で書き、ほかの行は版 1 のまま書く（下の localInputWithImagesCodec と、API の結果の受け取り）
export const localInputRow = overwriteRow(2, { ...localInputColumns, images: inputImages.optional(), held: reportedInputHeld.optional(), held_at: utcDateTime.optional(), cause: inputCause.optional() });
export type LocalInputRow = z.infer<typeof localInputRow>;
export const localInputKey = (row: LocalInputRow): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: `INPUT#${row.input_id}` });
export const localInputCodec = rowCodec({
  latest: { version: 2, schema: localInputRow },
  previous: {
    version: 1,
    schema: localInputRowV1,
    upgrade: (row) => ({ ...row, schema_version: 2 }),
    // 画像か理由を持つ行は版 1 で表せない。この書き手で書くと writeRow が value_lost で投げる
    downgrade: (row: LocalInputRow): z.infer<typeof localInputRowV1> => {
      const { images, held, held_at, cause, ...previous } = row;
      void [images, held, held_at, cause];
      return { ...previous, schema_version: 1 };
    },
  },
  writeVersion: 1,
  keyOf: localInputKey,
});
// 画像を持つ行の書き手。画像を持つ行は、画像を受け取れる nd ランタイムがつながってからしかできない。そのバージョンは、版 2 を読める API と同じ反映で配るので、
// 前の読み手が版 2 の行に当たることは無く、画像を持たない行は反映の途中でも、API を前に戻しても読める
export const localInputWithImagesCodec = rowCodec({ latest: { version: 2, schema: localInputRow }, writeVersion: 2, keyOf: localInputKey });
