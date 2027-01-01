import { z } from "zod";
import { idOf } from "../../ids.ts";
import { heldTransferResult, SECRET_TRANSFER_ENTRIES_MAX, secretTransferPlanEntry } from "../../rows/local.ts";
import { SECRET_VALUE_MAX_BYTES, secretKind, secretName } from "../../rows/secrets.ts";
import { foundCandidatesShape, secretLocation } from "../../secret-sources.ts";
import { ownedBy } from "../marks.ts";
import { requestIntervalSeconds } from "./shared.ts";

const { self } = ownedBy("#1505");

export const SECRET_TRANSFERS_OPERATIONS = [
  // 確定した転送を読み、確定した候補の値を送る。どの確定に送ったかと、作るか置き換えたシークレットの ID だけを操作の記録に残し、名前・場所・値は残さない。
  // 値を受けるのは、暗号化だけができる受け取りの関数（secret-intake-fn）である
  self("machine", "machine.secret_transfers.list", "write", { auditKeys: ["machine_id", "transfer_ids"] }),
  self("machine", "machine.secret_transfers.deliver", "write", { auditKeys: ["machine_id", "transfer_id", "secret_ids"] }),
  // 「ndf-home」のセッションの中のコマンドが探した候補と、AI が書いた送るものを出す。どのセッションのどの探した結果と転送かだけを操作の記録に残し、名前と場所は残さない
  self("machine", "machine.secret_transfer_plans.create", "write", { auditKeys: ["machine_id", "session_id", "scan_id", "transfer_id"] }),
] as const;

// ---- PC の認証情報の転送の確定と値（#1505。docs/nd-factory/secret-transfer.md の「値の届け方」） ----

// 1 回に渡す確定の数の上限。残りは次の回に渡す
export const SECRET_TRANSFER_BATCH_MAX = 4;
export const secretTransfersRequest = z.strictObject({});
// 確定した候補 1 件の読み方。index は確定の候補の並びの番号。値は含まない
export const secretTransferOrderEntry = z.strictObject({ index: z.int().min(0).max(SECRET_TRANSFER_ENTRIES_MAX - 1), kind: secretKind, location: secretLocation, source_name: secretName.nullable() });
export type SecretTransferOrderEntry = z.infer<typeof secretTransferOrderEntry>;
export const secretTransferOrder = z.strictObject({ transfer_id: idOf("stf"), entries: z.array(secretTransferOrderEntry).min(1).max(SECRET_TRANSFER_ENTRIES_MAX) });
export type SecretTransferOrder = z.infer<typeof secretTransferOrder>;
// 確定した、預けた値の登録 1 件の読み方。値は、そのセッションのコンテナのメモリの上にある。送るときの番号（index）は 0
const heldTransferOrder = z.strictObject({ transfer_id: idOf("stf"), session_id: idOf("ses"), held: idOf("hld") });
export type HeldTransferOrder = z.infer<typeof heldTransferOrder>;
// まだ値を送っていない、期限の内の確定。held_transfers は、機能 held_secrets を知らせた nd ランタイムにだけ返す
export const secretTransfersResponse = z.strictObject({ transfers: z.array(secretTransferOrder).max(SECRET_TRANSFER_BATCH_MAX), held_transfers: z.array(heldTransferOrder).max(SECRET_TRANSFER_BATCH_MAX).optional(), request_interval_seconds: requestIntervalSeconds });
export type SecretTransfersResponse = z.infer<typeof secretTransfersResponse>;

// 候補 1 件の値。読めなかったか上限を超えた候補は、値を持たずに problem を持つ。値の長さはバイトで数えるので、正しい上限は受け取りの関数が照らす。
// 環境変数に入れられない NUL は受けない
// eslint-disable-next-line no-control-regex
const transferValue = z.string().min(1).max(SECRET_VALUE_MAX_BYTES).regex(/^[^\u0000]*$/);
export const secretTransferValue = z.union([
  z.strictObject({ index: z.int().min(0).max(SECRET_TRANSFER_ENTRIES_MAX - 1), value: transferValue }),
  z.strictObject({ index: z.int().min(0).max(SECRET_TRANSFER_ENTRIES_MAX - 1), problem: z.enum(["unreadable", "value_too_long", "held_value_missing"]) }),
]);
export type SecretTransferValue = z.infer<typeof secretTransferValue>;
// 確定 1 回の値。確定の候補の部分集合でなければ、受け取りの関数が全体を断る
export const secretTransferDeliverRequest = z
  .strictObject({ transfer_id: idOf("stf"), values: z.array(secretTransferValue).min(1).max(SECRET_TRANSFER_ENTRIES_MAX) })
  .refine((v) => new Set(v.values.map((value) => value.index)).size === v.values.length, { message: "index が重なる" });
export type SecretTransferDeliverRequest = z.infer<typeof secretTransferDeliverRequest>;
// recorded は登録を終えた（entries は確定の候補の並びの順の結果）。closed は、期限を過ぎたか、もう値を受けたか、無い確定で、何も登録していない。預けた値の登録の結果がもうあれば、entries に入れる（初めの応答が届かなかった PC が、登録できた値を消せる）
export const secretTransferDeliverResponse = z.strictObject({
  result: z.enum(["recorded", "closed"]),
  entries: z.array(heldTransferResult.nullable()).max(SECRET_TRANSFER_ENTRIES_MAX),
  request_interval_seconds: requestIntervalSeconds,
});
export type SecretTransferDeliverResponse = z.infer<typeof secretTransferDeliverResponse>;

// ---- 相談しながら送る転送の案（#1505。docs/nd-factory/secret-transfer.md の「相談しながら送る」） ----

// 「ndf-home」のセッションの中の `nd-secret-transfer` が探した候補と、AI が書いた案。entries が空なら、探した候補を残すだけで案は無い。
// 候補は nd ランタイムが PC で探したもので、コンテナの書いたものを使わない。案の行は候補の番号で指し、値の欄を形の上で持たない
export const secretTransferPlanRequest = z.strictObject({
  session_id: idOf("ses"),
  ...foundCandidatesShape,
  entries: z.array(secretTransferPlanEntry).max(SECRET_TRANSFER_ENTRIES_MAX),
});
export type SecretTransferPlanRequest = z.infer<typeof secretTransferPlanRequest>;
// recorded は探した結果（と案）を残した。transferred はミッションのセッションで、確定を待たずに転送を始めた。refused の理由は、not_solo「ndf-home」のセッションでない・
// not_found 動いているセッションが無い・not_copyable「写す」でない候補か無い候補を指した。転送を始めるときに断った理由は、操作の理由のコードのまま返し、
// index はそれが当たる行の番号。transferred と、この 3 つのほかの理由と index は、機能 direct_transfer を知らせた nd ランタイムにだけ返す
export const secretTransferPlanResponse = z.strictObject({
  result: z.discriminatedUnion("result", [
    z.strictObject({ result: z.literal("recorded"), scan_id: idOf("scn") }),
    z.strictObject({ result: z.literal("transferred"), scan_id: idOf("scn"), transfer_id: idOf("stf") }),
    z.strictObject({ result: z.literal("refused"), reason: z.string().regex(/^[a-z_]{1,64}$/), index: z.int().min(0).optional() }),
  ]),
  request_interval_seconds: requestIntervalSeconds,
});
export type SecretTransferPlanResponse = z.infer<typeof secretTransferPlanResponse>;
export type SecretTransferPlanOutcome = SecretTransferPlanResponse["result"];
