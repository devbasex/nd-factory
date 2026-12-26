import { z } from "zod";
import { idOf } from "../../ids.ts";
import { rowCodec } from "../../row-codec.ts";
import { githubRepo, utcDateTime } from "../../values.ts";
import { expireAt, ISSUE_TITLE_MAX, overwriteRow, type RowKey, sha256Hex, uuid } from "../common.ts";
import { verifyStep } from "../decisions.ts";

// 受け入れテスト（#2520。docs/nd-factory/detail/acceptance-tests.md）。行と見出しは、セッションとリポジトリの組ごとに置く。
// リポジトリの名前は大文字と小文字を区別しないので、キーには小文字で入れる

/** 1 つのセッションの 1 つのリポジトリに置く行の数の上限。超えた分は、残りの数と、全部を読む先の URL にする */
export const ACCEPTANCE_TESTS_MAX = 200;
/** 1 つのセッションの、受け入れテストを読むリポジトリの数の上限（own-issues.ts の上限と同じ理由） */
export const ACCEPTANCE_REPOSITORIES_MAX = 100;

// 行の ID。NDF が、リポジトリ・Issue の番号・手順を除いた文から決める。行のキーに入れるので、区切りの # を含まない形に限る
export const acceptanceTestId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const webUrl = z.url({ protocol: /^https$/ }).max(500);
const note = z.string().min(1).max(500);

const deviceOs = z.enum(["macos", "windows", "linux", "chromeos", "ios", "android"]);
// 要る環境（NDF の「行える場所」）。os_device は特定の OS の実機、permission は権限の要る設定、occasion は場面が来たとき。os は OS が決まっているときだけ
const requiredEnvironment = z.strictObject({ place: z.enum(["phone", "pc_browser", "os_device", "permission", "occasion"]), os: deviceOs.nullable(), note: note.nullable() });
// 「テスト開始」を押したブラウザーの環境。見分けられなければ、device は unknown、os と browser は null
export const actualEnvironment = z.strictObject({ device: z.enum(["phone", "tablet", "pc", "unknown"]), os: deviceOs.nullable(), browser: z.string().min(1).max(64).nullable() });

// 行の中身。check（確認すること）と steps（開く所・すること・よい状態）の 1 つの欄の上限は、検証依頼の手順と同じ 2,000 文字で、
// nd ランタイムが切り、切った欄の名前を truncated に入れる（続きは url の Issue で読む）。steps は手順の無い行、document はテスト手順書の無い行で null
export const acceptanceTest = z.strictObject({
  test_id: acceptanceTestId,
  issue: z.int().min(1),
  title: z.string().max(ISSUE_TITLE_MAX),
  url: webUrl,
  check: verifyStep.shape.do,
  environment: requiredEnvironment,
  steps: verifyStep.nullable(),
  document: z.strictObject({ path: z.string().min(1).max(500), heading: z.string().min(1).max(ISSUE_TITLE_MAX).nullable() }).nullable(),
  // 待っているもの（リリース・届くこと・AI の確認）と、その説明。待っていなければ null
  waiting: z.strictObject({ for: z.enum(["release", "delivery", "ai_check"]), note: note.nullable() }).nullable(),
  truncated: z.array(z.enum(["check", "open", "do", "expect"])).max(4),
});
export type AcceptanceTest = z.infer<typeof acceptanceTest>;

// 見出しの中身。digest は要約値で、一覧が変わったかを照らす。total は全部の数（待っているものがある行は数えない）、url は全部を読む先
export const acceptanceTestsHeading = z.strictObject({ digest: sha256Hex, read_at: utcDateTime, total: z.int().min(0), url: webUrl });

const listColumns = { machine_id: idOf("mch"), session_id: idOf("ses"), github: githubRepo };
type ListId = { readonly machine_id: string; readonly session_id: string; readonly github: string };

/** セッション 1 つの行のソートキーの頭。github を渡すと、そのリポジトリの行だけの頭 */
export const acceptanceTestPrefix = (sessionId: string, github?: string): string => `ACCEPTANCE#${sessionId}#${github === undefined ? "" : `${github.toLowerCase()}#`}`;
/** セッション 1 つの見出しのソートキーの頭 */
export const acceptanceTestsPrefix = (sessionId: string): string => `ACCEPTANCES#${sessionId}#`;

// 行（MACHINE#<マシン> / ACCEPTANCE#<セッションの ID>#<リポジトリ>#<行の ID>）
export const acceptanceTestRow = overwriteRow(1, { ...listColumns, ...acceptanceTest.shape, expire_at: expireAt });
export type AcceptanceTestRow = z.infer<typeof acceptanceTestRow>;
export const acceptanceTestKey = (row: ListId & Pick<AcceptanceTestRow, "test_id">): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: `${acceptanceTestPrefix(row.session_id, row.github)}${row.test_id}` });
export const acceptanceTestCodec = rowCodec({ latest: { version: 1, schema: acceptanceTestRow }, writeVersion: 1, keyOf: acceptanceTestKey });

// 見出し（MACHINE#<マシン> / ACCEPTANCES#<セッションの ID>#<リポジトリ>）。一覧に出す行とその順は test_ids が決める。
// 行を先に書き、見出しを最後に書くので、受ける途中の一覧は前のまま読める
export const acceptanceTestsRow = overwriteRow(1, { ...listColumns, ...acceptanceTestsHeading.shape, test_ids: z.array(acceptanceTestId).max(ACCEPTANCE_TESTS_MAX), expire_at: expireAt });
export type AcceptanceTestsRow = z.infer<typeof acceptanceTestsRow>;
export const acceptanceTestsKey = (row: ListId): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: `${acceptanceTestsPrefix(row.session_id)}${row.github.toLowerCase()}` });
export const acceptanceTestsCodec = rowCodec({ latest: { version: 1, schema: acceptanceTestsRow }, writeVersion: 1, keyOf: acceptanceTestsKey });

// 始めた記録の中身。kind は test（テスト開始）か drop（このテストは要らない）。substituted は、要る環境の代わりに今の環境で行うこと。
// same_chrome は、押したブラウザーが、セッションにつないでいる Chrome と同じと確かめられたときだけ真（つないでいない・見分けられないときは偽）。
// requested_at は押した時刻。started_at とすると、手元の会話の行だけが載る索引 local-sessions に載ってしまう
export const acceptanceStart = z.strictObject({
  start_id: uuid,
  kind: z.enum(["test", "drop"]),
  machine_id: idOf("mch"),
  session_id: idOf("ses"),
  required: requiredEnvironment,
  actual: actualEnvironment,
  substituted: z.boolean(),
  same_chrome: z.boolean(),
  requested_at: utcDateTime,
});

/** 始めた記録のソートキーの頭 */
export const ACCEPTANCE_START_PREFIX = "ACCEPTANCE_START#";
// 始めた記録（USER#<始めた人> / ACCEPTANCE_START#<リポジトリ>#<行の ID>）。持ち主・リポジトリ・行の ID の組に 1 つだけ置く。始めた人は持ち主本人なので、キーの利用者が兼ねる。
// input_id は会話へ送った文（同じマシンの INPUT# の行）。その行は 24 時間で消えるので、会話に渡ったら delivered_at にも残す
export const acceptanceStartRow = overwriteRow(1, { user_id: idOf("usr"), github: githubRepo, test_id: acceptanceTestId, ...acceptanceStart.shape, input_id: idOf("inp"), delivered_at: utcDateTime.nullable(), expire_at: expireAt });
export type AcceptanceStartRow = z.infer<typeof acceptanceStartRow>;
export const acceptanceStartKey = (row: Pick<AcceptanceStartRow, "user_id" | "github" | "test_id">): RowKey => ({ pk: `USER#${row.user_id}`, sk: `${ACCEPTANCE_START_PREFIX}${row.github.toLowerCase()}#${row.test_id}` });
export const acceptanceStartCodec = rowCodec({ latest: { version: 1, schema: acceptanceStartRow }, writeVersion: 1, keyOf: acceptanceStartKey });
