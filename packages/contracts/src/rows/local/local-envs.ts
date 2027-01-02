import { z } from "zod";
import { capacity } from "../../capacity.ts";
import { idOf } from "../../ids.ts";
import { rowCodec } from "../../row-codec.ts";
import { utcDateTime } from "../../values.ts";
import { overwriteRow, type RowKey } from "../common.ts";

// ローカル検証環境（docs/nd-factory/local-environment.md）の状態の写し。正本は所有PC の Docker で、ここには nd ランタイムが最後に知らせた値を置く

// 検証環境の名前。<名前>.localhost のホスト名になるので、DNS のラベルの形に限る
export const localEnvName = z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/);
// 準備中・動作中・停止中・起動できません
export const localEnvState = z.enum(["preparing", "running", "stopped", "failed"]);
// 止まった理由（同じ文書の「持ち主と寿命」）。止まっているときだけ入る
export const localEnvStopReason = z.enum(["user", "last_session", "idle", "machine", "storage"]);
// 本人が頼み、nd ランタイムがまだ済ませていないこと
// serve は、ほかの端末から開けるよう、Tailscale の serve を張る頼み
export const localEnvRequestKind = z.enum(["start", "stop", "remove", "serve"]);
export type LocalEnvRequestKind = z.infer<typeof localEnvRequestKind>;
export const localEnvRequest = z.strictObject({ kind: localEnvRequestKind, requested_at: utcDateTime });

const megabytes = z.int().min(0);
// 開く先。フロントは合言葉をここへ送るので、本人の PC（localhost）と本人の tailnet のほかは受けない
const localUrl = z.string().regex(/^http:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.localhost:[1-9]\d{0,4}$/);
const TAILNET_HOST = /(?:[a-z0-9-]{1,63}\.){2,}ts\.net/.source;
const tailnetUrl = z.string().max(300).regex(new RegExp(`^https://${TAILNET_HOST}:[1-9]\\d{0,4}$`));
// 所有PC の、本人の tailnet の中での名前
export const localEnvTailnetHost = z.string().max(253).regex(new RegExp(`^${TAILNET_HOST}$`));

// Tailscale の serve を張れなかった理由。Tailscale が無い・ログインしていない
const tailnetUnavailable = z.enum(["not_installed", "not_logged_in"]);

// 待っても通らない上限で始められなかった理由と、今の値・上限・減らし方（docs/nd-factory/refusal-rules.md の「断る・待たせる・減らすときに出すもの」）
export const LOCAL_ENV_CAPACITY_CODES = ["memory_limit", "images_too_large", "code_too_large", "storage_short"] as const;
const localEnvRefused = z.strictObject({ code: z.enum(LOCAL_ENV_CAPACITY_CODES), capacity });
// 待てば空く上限。storage_reserving は予備タンクの確保の途中、storage_recovering は空きは足りてストレージの段階が戻る前、too_many は同時に動かせる数。
// resumes は、空いたら自動で続けるか。真は AI が nd-app で頼んだもの、偽は人が押したもので、もう一度押すと通る
export const LOCAL_ENV_WAIT_CODES = ["storage_reserving", "storage_recovering", "too_many"] as const;
export const localEnvWaiting = z.strictObject({ code: z.enum(LOCAL_ENV_WAIT_CODES), resumes: z.boolean() });

// 利用者に見せる写し
export const localEnvStatus = z.strictObject({
  name: localEnvName,
  state: localEnvState,
  reason: localEnvStopReason.nullable(),
  // 使っているメモリと、そのうちの DB の分。止まっているときは前に動いたときの量で、まだ測っていなければ null
  memory_mb: z.strictObject({ total: megabytes, db: megabytes }).nullable(),
  // データと、作り直せるもの。まだ測っていなければ null
  storage_mb: z.strictObject({ data: megabytes, rebuildable: megabytes }).nullable(),
  // local は受付のポートを決めるまで、tailnet は Tailscale の serve を張るまで null
  urls: z.strictObject({ local: localUrl.nullable(), tailnet: tailnetUrl.nullable() }),
  // 頼まれた serve を張れなかった理由。張れたか、頼まれていなければ省く。Tailscale のログイン情報（認証の鍵・アカウント）は、どの項目にも置かない
  tailnet_unavailable: tailnetUnavailable.optional(),
  // 動かしているコードを写した時刻。まだ写していなければ null
  code_at: utcDateTime.nullable(),
  // 最後に使った時刻。一度も起こしていなければ省く
  last_used_at: utcDateTime.optional(),
  // ストレージの空きが見込みに足りずに始められなかったときの、足りない量。ほかのときは省く
  storage_shortage_mb: megabytes.optional(),
  // 待っても通らない上限で始められなかったときだけ入る
  refused: localEnvRefused.optional(),
  // 待てば空く上限に達して、始めるのを待っているときだけ入る
  waiting: localEnvWaiting.optional(),
});

// 合言葉。受付が照らす乱数で、起こすたびに替わる
export const localEnvGateKey = z.string().regex(/^[A-Za-z0-9_-]{32,128}$/);

// 届いた番号。フロントが「アプリを開く」を押すたびに作り、開く URL に付ける。受付の記録に残すので、合言葉（32 文字以上）の入らない短い数字に限る
export const LOCAL_ENV_OPENED_NUMBER = /^[0-9]{8,20}$/;
export const localEnvOpenedNumber = z.string().regex(LOCAL_ENV_OPENED_NUMBER);

// 検証環境（MACHINE#<マシン> / LOCAL_ENV#<プロジェクト>）。プロジェクトと所有PC の組に 1 行で、消し終えると行も消す。
// gate_key は、本人が local_envs.open を呼んだときだけ返す。一覧とログには出さない。動いていなければ null。
// opened_number は、受付に最後に届いた番号。まだ届いていないか、知らせない版の nd ランタイムなら省く
export const localEnvRow = overwriteRow(1, {
  machine_id: idOf("mch"),
  project_id: idOf("prj"),
  ...localEnvStatus.shape,
  gate_key: localEnvGateKey.nullable(),
  opened_number: localEnvOpenedNumber.optional(),
  request: localEnvRequest.nullable(),
  reported_at: utcDateTime,
});
export type LocalEnvRow = z.infer<typeof localEnvRow>;
export const LOCAL_ENV_PREFIX = "LOCAL_ENV#";
export const localEnvKey = (row: Pick<LocalEnvRow, "machine_id" | "project_id">): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: `${LOCAL_ENV_PREFIX}${row.project_id}` });
export const localEnvCodec = rowCodec({ latest: { version: 1, schema: localEnvRow }, writeVersion: 1, keyOf: localEnvKey });
