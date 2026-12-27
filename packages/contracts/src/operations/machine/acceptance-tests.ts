import { z } from "zod";
import { idOf } from "../../ids.ts";
import { ACCEPTANCE_REPOSITORIES_MAX, ACCEPTANCE_TESTS_MAX, acceptanceTest, acceptanceTestId, acceptanceTestsHeading } from "../../rows/local/acceptance-tests.ts";
import { githubRepo } from "../../values.ts";
import { ownedBy } from "../marks.ts";
import { requestIntervalSeconds } from "./shared.ts";

const { self } = ownedBy("#2520");

export const ACCEPTANCE_TESTS_OPERATIONS = [
  // 受け入れテストの一覧を受ける。どのセッションの分を受けたかだけを残し、中身は残さない
  self("machine", "machine.acceptance_tests.create", "write", { auditKeys: ["machine_id", "session_id"] }),
] as const;

// ---- 受け入れテスト（#2520。acceptance-tests.md） ----

// ハートビートに載せる、セッション 1 つの一覧の要約値と数。lists は、そのセッションで読んだリポジトリの全部で、サーバーは、ここに無いリポジトリの一覧を消す。
// 読めなかったリポジトリは、前に読んだ要約値のまま載せる
const acceptanceSummary = z.strictObject({ github: githubRepo, ...acceptanceTestsHeading.pick({ digest: true, total: true }).shape });
export const acceptanceSummaries = z.strictObject({ session_id: idOf("ses"), lists: z.array(acceptanceSummary).max(ACCEPTANCE_REPOSITORIES_MAX) });
export type AcceptanceSummaries = z.infer<typeof acceptanceSummaries>;
export const acceptanceWanted = z.strictObject({ session_id: idOf("ses"), github: githubRepo });
export type AcceptanceWanted = z.infer<typeof acceptanceWanted>;

/** 1 つの要求で送る受け入れテストの行の数の上限。要求と DynamoDB のトランザクションの大きさの上限に収める */
export const ACCEPTANCE_BATCH_MAX = 50;
const isUnique = (values: readonly string[]): boolean => new Set(values).size === values.length;
// 1 つのリポジトリの一覧（machine.acceptance_tests.create）。行を ACCEPTANCE_BATCH_MAX 件ずつ先に送り、最後の要求に見出し（heading）を添える。見出しを受けるまで、前の一覧を出す。
// test_ids は出す行の全部で、並びの順（待っているものがある行は後ろ）。伏せ字と、欄と数の上限で切ることは、nd ランタイムが先に行う
export const acceptanceTestsCreateRequest = z.strictObject({
  session_id: idOf("ses"),
  github: githubRepo,
  tests: z.array(acceptanceTest).max(ACCEPTANCE_BATCH_MAX).refine((tests) => isUnique(tests.map(({ test_id }) => test_id)), { message: "同じ行の ID が 2 つある" }),
  heading: acceptanceTestsHeading.extend({ test_ids: z.array(acceptanceTestId).max(ACCEPTANCE_TESTS_MAX).refine(isUnique, { message: "同じ行の ID が 2 つある" }) }).optional(),
});
export type AcceptanceTestsCreateRequest = z.infer<typeof acceptanceTestsCreateRequest>;
// incomplete は、見出しの test_ids に、まだ受けていない行がある。見出しは書かないので、nd ランタイムは一覧を初めから送り直す
export const acceptanceTestsCreateResponse = z.strictObject({ result: z.enum(["recorded", "incomplete"]), request_interval_seconds: requestIntervalSeconds });
