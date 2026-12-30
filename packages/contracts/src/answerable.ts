// 人が今答えればそのまま進むものか（docs/nd-factory/detail/decisions.md の「人が今答えられるものだけを出す」）。
// 「承認待ち・問い合わせ」の一覧・ベル・通知は、どれもこの 1 つの判定で出すものを決める。種類ごとの例外を足さない

/** Pull Request の今の値（GitHub から読む） */
export type PullNow = { readonly head_sha: string; readonly ci: "success" | "failure" | "pending" | "none" };

/** 判定に渡す、人を待つもの 1 つ */
export type Waiting =
  // 承認・質問の依頼。pull は、PR を持たなければ null。asked_head は承認資料の先頭（資料に無ければ null）、now は PR の今の値（読めなければ null）。
  // waited は、依頼を出した実行が今もその依頼を待っているか（待ちの行があり、同じ承認を後から別の依頼が出し直していない）（#1181）
  // held は、オーガナイザーが先に捌いている（オーガナイザー待ちで、期限の前の）依頼か（#1385）。受け持つ者がいる失敗（handed）と同じく、人は答えられない
  | { readonly kind: "request"; readonly waited: boolean; readonly held?: boolean; readonly pull: { readonly asked_head: string | null; readonly now: PullNow | null } | null }
  // 止まった実行。step は止まった工程の ID、waits は待つ理由の種類、settled は Issue が閉じたか PR がマージされたか。
  // handed は、計画・レフェリー・会話のどれかが受け持っていて、期限の前の失敗か（#1084・#1507）
  | { readonly kind: "stopped"; readonly step: string | null; readonly waits: readonly string[]; readonly settled: boolean; readonly handed?: boolean };

// 人が手を打たなくても、待てば進む理由。blocked_by は先に終わるべき Issue、other_machine は他のマシンの受け持ち
const ONLY_WAIT: ReadonlySet<string> = new Set(["blocked_by", "other_machine"]);
// 他のマシンが受け持っていて止まった工程（#1103）。そちらで進むので、ここで打つ手は無い
const NOT_OURS_STEPS: ReadonlySet<string> = new Set(["claim"]);
// 資料の先頭として照らせる形。NDF は短い SHA を書くことがある
const SHA = /^[0-9a-f]{7,40}$/;

/** 資料の先頭が、PR の今の先頭と同じか。短い SHA は先頭の一致で見る */
export const sameHead = (asked: string, now: string): boolean => {
  const head = asked.trim().toLowerCase();
  return SHA.test(head) && now.toLowerCase().startsWith(head);
};

/** PR を持つ依頼を、PR の今の値のせいで答えられない理由。unreadable は PR を読めない、head_moved は先頭が資料の先頭と違う */
export type PullBlock = "unreadable" | `ci_${Exclude<PullNow["ci"], "success">}` | "head_moved";

/** PR の今の値のせいで答えられない理由。無ければ null。asked は資料の先頭（資料に無ければ null で、CI だけで決める）、now は PR の今の値（読めなければ null） */
export function pullBlockOf(asked: string | null, now: PullNow | null): PullBlock | null {
  if (now === null) return "unreadable";
  if (now.ci !== "success") return `ci_${now.ci}`;
  return asked === null || sameHead(asked, now.head_sha) ? null : "head_moved";
}

/**
 * 答えられるか。依頼を出した実行が待っていない依頼と、オーガナイザーが先に捌いている依頼は答えられない。待っていれば、PR を持たない依頼は答えられる。PR を持つ依頼は、CI が success で、資料の先頭が今の先頭と同じときだけ答えられる
 * （資料が先頭を持たなければ CI だけで決める）。止まった実行は、済んだもの・待てば進むもの・他のマシンの受け持ち・受け持つ者がいるものを除いて答えられる
 */
export function isAnswerable(waiting: Waiting): boolean {
  if (waiting.kind === "stopped") return waiting.handed !== true && !waiting.settled && !waiting.waits.some((kind) => ONLY_WAIT.has(kind)) && !NOT_OURS_STEPS.has(waiting.step ?? "");
  const { pull, waited } = waiting;
  if (!waited || waiting.held === true) return false;
  return pull === null || pullBlockOf(pull.asked_head, pull.now) === null;
}
