import { z } from "zod";
import { idOf } from "../ids.ts";
import { FEATURE_DISABLED } from "../feature-flags.ts";
import { itemWith, okItem, okList } from "../operation.ts";
import { uuid as uuidValue } from "../rows/common.ts";
import { secretCheckResult, secretCheckState, sessionRef } from "../rows/local.ts";
import { secretName } from "../rows/secrets.ts";
import { at } from "./fields.ts";
import { IDEMPOTENT, ownedBy } from "./marks.ts";
import { list, one, PROJECT_A, uuid } from "./samples.ts";

// F44: 登録したシークレットの接続の確認（#2186。docs/nd-factory/mission-scenario-checks.md の「接続の確認」）。依頼するのも読むのも本人だけ。
// 確認は、値を置けた本人のセッションのコンテナで nd ランタイムが打つ。値も相手の応答も、どの形にも欄が無い
const { read, human } = ownedBy("#2186");

const check = z.strictObject({
  check_id: idOf("sck"),
  project_id: idOf("prj"),
  secret_id: idOf("sec"),
  name: secretName,
  // expired は、マシンへ渡したのに、期限までに結果が届かなかった依頼
  state: z.enum([...secretCheckState.options, "expired"]),
  // 確認を打つセッション。渡すまでは null
  session: sessionRef.nullable(),
  // 結果を受けるまでは null
  result: secretCheckResult.nullable(),
  created_at: at,
  updated_at: at,
});
type Check = z.infer<typeof check>;

const checkOf = (n: number, over: Partial<Check>): Check => ({
  check_id: `sck_${uuid(0xeb00 + n)}`,
  project_id: PROJECT_A,
  secret_id: `sec_${uuid(0xf501)}`,
  name: "NPM_TOKEN",
  state: "requested",
  session: null,
  result: null,
  created_at: "2026-01-03T00:01:00.000Z",
  updated_at: "2026-01-03T00:01:00.000Z",
  ...over,
});
const session = { machine_id: `mch_${uuid(0xe701)}`, session_id: `ses_${uuid(0x51)}` };

// notify は、結果を知らせる会話のセッション（入力のカードを出したセッション）
const FIELDS = z.strictObject({ project_id: idOf("prj"), secret_id: idOf("sec"), notify: sessionRef.optional() });

// 依頼を読む操作。委任には、403 でなく 404 を返す（アカウントのシークレットの名前を含むため）
export const SECRET_CHECKS_HIDDEN_FROM_DELEGATION = ["secret_checks.list"] as const;

export const SECRET_CHECK_OPERATIONS = [
  // 本人の、期限の内の依頼と結果（新しい順）
  read("secret_checks.list", ["F44"], {
    item: z.strictObject({}),
    result: okList(check),
    rowId: "check_id",
    examples: { normal: [list([checkOf(2, { state: "done", session, result: "connected" })])], edge: [list([checkOf(1, {}), checkOf(3, { state: "expired", session })]), list([])] },
  }),
  // 確認を依頼する。同じシークレットとプロジェクトの、まだ渡していない依頼は置き換える
  human("secret_checks.create", ["F44"], "secret_checks.list", { ...IDEMPOTENT, auditKeys: ["check_id", "project_id", "secret_id"] }, {
    fields: FIELDS,
    item: itemWith(FIELDS, { idempotency_key: uuidValue }),
    sameTarget: ["project_id", "secret_id"],
    // runtime_outdated: 確認を打てる nd ランタイムの PC が無い。値が無い・同じ名前のほかの置き場が勝つ・ツールの分からないシークレットは state_mismatch
    reasons: [FEATURE_DISABLED, { code: "runtime_outdated", status: 409, when: "always", ground: "wait" }],
    result: okItem(check),
    examples: { normal: [one(checkOf(4, {}))], edge: [] },
  }),
] as const;
