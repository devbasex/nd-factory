import { type ApprovalEvidence, approvalEvidence } from "@nd-factory/contracts/approval-evidence";
import type { ApprovalAnswer } from "@nd-factory/contracts/machine-endpoint";
import { APPROVAL_CATEGORIES, gateOf, organizerMayAnswer } from "@nd-factory/contracts/rows/decisions";
import type { Approval } from "./approvals.ts";

// 本人の答えから、コンテナに置く承認の証拠を組む（docs/nd-factory/detail/ndf-contract.md の「承認の証拠」）。
// 材料は、答えの要約値と合った依頼の資料だけから取る。要約値に入らない項目は、人が読んだ後に中の AI が書き換えられるので使わない。
// 質問のリンク（links）は読む資料で、承認の対象を指すとは限らないので、Pull Request を決めるのに使わない

/** 着手の条件の行のうち、要求の承認を求めるもの。NDF は行の文を質問の根拠に載せる */
const REQUIREMENT_LINE = /^decide:\s*要求の承認/;
const PULL_URL = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*$/;

/** 並びの中の Pull Request の URL が 1 種類なら、それ。無いか、どれか決められなければ null */
function onlyPull(urls: readonly (string | null)[]): string | null {
  const [first, ...others] = new Set(urls.filter((url) => url !== null && PULL_URL.test(url)));
  return first === undefined || others.length > 0 ? null : first;
}

/** `ndf ask` の質問の承認の種類。要求の承認を求める行が根拠に無ければ、取り返しのつかない操作 */
const askKind = (evidence: readonly { readonly excerpt: string }[]): ApprovalEvidence["kind"] => evidence.some((e) => REQUIREMENT_LINE.test(e.excerpt)) ? "requirement" : "irreversible";

/** 人だけが答える承認か。オーガナイザーも答えられる質問と検証依頼は、証拠を持たない（本人の答えと決まらない） */
export const isHumanOnly = (waiting: Pick<Approval, "step" | "material">): boolean => !organizerMayAnswer(gateOf(waiting.step), waiting.material);

/** 本人の答え `answer` の証拠。`waiting` は、要約値が答えと同じ依頼。答えた時刻を知らせない前の版の API の答えと、証拠の形に合わないものは null */
export function evidenceOf(answer: ApprovalAnswer, waiting: Pick<Approval, "step" | "material"> & { readonly pr?: number | null }): ApprovalEvidence | null {
  const { repository, issue, answered_at } = answer;
  const { ask, merge } = waiting.material;
  const facts =
    answer.kind === "ask"
      ? { request_id: answer.question_id, kind: askKind(ask?.evidence ?? []), pull_request: onlyPull(ask?.evidence.filter((e) => e.kind !== "link").map((e) => e.url) ?? []), head: null, answer: answer.option }
      : {
          request_id: answer.digest,
          kind: APPROVAL_CATEGORIES[gateOf(waiting.step)] ?? "other",
          pull_request: waiting.pr == null ? onlyPull(merge?.pulls ?? []) : `https://github.com/${repository}/pull/${waiting.pr}`,
          head: merge?.head ?? null,
          answer: answer.word,
        };
  return approvalEvidence.safeParse({ version: 1, repository, issue, answered_at, ...facts }).data ?? null;
}
