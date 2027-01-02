import { z } from "zod";
import { capacity } from "../../capacity.ts";

// セッションのコンテナの失敗の理由

// 失敗の種類。フロントは、これで「何をすればよいか」の文を選ぶ
export const sessionProblemCode = z.enum([
  "team_not_enabled",
  "docker_unavailable",
  "docker_too_old",
  "image_failed",
  "github_login_required",
  "repo_not_writable",
  "name_taken",
  "container_failed",
  "container_missing",
  "clone_failed",
  "issue_authors_open",
  "secrets_unavailable",
  // 渡すシークレットがあるのに、nd ランタイムがシークレットを受け取れない版
  "runtime_outdated",
  "claude_login_required",
  "claude_failed",
  "stop_failed",
  "delete_failed",
  // 仕事のリポジトリが private でないか、確かめられない（I38）
  "repo_not_private",
  // push の失敗。人が確かめたコミットから先へ進んでいた・リモートが先に進んでいた・GitHub が断った（保護されたブランチなど）・ほかの失敗
  "push_changed",
  "push_conflict",
  "push_refused",
  "push_failed",
  // 止まった実行の続きを始められなかった
  "run_not_started",
  // 既存のプロジェクトへ渡す Issue を作れなかった。送信先の公開の範囲が、人が読んだときと変わっていた・ほかの失敗・
  // 作ったかを確かめられない（渡した後に応答が無いまま、ほかの指示に替わった）
  "visibility_changed",
  "hand_failed",
  "hand_unknown",
  // 再起動の停止の後か、満杯で Docker が止まった後の再開を、再開の照らしで断った。text は断った理由
  "resume_refused",
  // 再起動の途中に利用者が「停止」を押したので、止まった後に再開しない。止める途中から停止中まで残し、次の指示で消す
  "restart_cancelled",
  // PC が止まった後の確かめで、壊れた Git のリポジトリが見つかったので再開しなかった（pc-stop.md の「操作せずに止まるとき」）。text は壊れたリポジトリ
  "repository_broken",
  // 利用者が PC を休ませている（PC の止めた印がある）ので、始める指示を行わなかった（pc-stop.md の「自動では動き出さない」）
  "machine_stopped",
  // PC の予備タンクを確かめる前なので、コンテナを起こさなかった（disk-space.md の「予備タンクが無い間」）
  "storage_reserving",
  // PC のストレージが停止の段階にあり、新しいセッションと再開を止めている（docs/nd-factory/disk-space.md の「段階と動き」）
  "storage_low",
  // 別の PC から移すときの失敗（docs/nd-factory/session-move.md の「移した先での戻し方」）。コピーが壊れているか、/work の外を指す中身がある・
  // コピーを受け取れないか戻せない・会話を起こしてよいかを確かめられない。text は、ファイルの名前が混ざらないよう、いつも空にする
  "carry_invalid",
  "carry_failed",
  "claim_failed",
  // 一時停止・一時停止からの再開の失敗（docs/nd-factory/session-pause.md の「止める順と戻す順」）。pause_failed は動いている形へ、unpause_failed は一時停止中へ戻した。
  // pause_partial は、コンテナとサイドカーの片方だけが凍ったまま戻せなかった
  "pause_failed",
  "unpause_failed",
  "pause_partial",
]);
export type SessionProblemCode = z.infer<typeof sessionProblemCode>;
export const SESSION_PROBLEM_TEXT_MAX = 1_000;
// text は、打ったコマンドの出力の末尾
export const sessionProblem = z.strictObject({ code: sessionProblemCode, text: z.string().max(SESSION_PROBLEM_TEXT_MAX) });
/**
 * 始める指示の失敗の知らせに載せる理由。ストレージの上限で始められなかったときは、待てば空くなら waiting、待っても通らないなら capacity（今の値・上限・減らし方）が付く
 * （docs/nd-factory/refusal-rules.md の「断る・待たせる・減らすときに出すもの」）。ほかの失敗と、前の版の nd ランタイムでは、どちらも無い
 */
export const failedProblem = sessionProblem.extend({ waiting: z.literal(true).optional(), capacity: capacity.optional() });
// 始める指示をストレージの上限で始められなかったときの理由と、失敗の知らせに添えるもの（docs/nd-factory/detail/storage-reserve.md の「ストレージの上限で始められないとき」）
export const startLimitCode = sessionProblemCode.extract(["storage_reserving", "storage_low"]);
export type StartLimitCode = z.infer<typeof startLimitCode>;
export const startLimit = z.union([z.strictObject({ waiting: z.literal(true) }), z.strictObject({ capacity })]);
export type StartLimit = z.infer<typeof startLimit>;
/** セッションのコンテナの行に残す理由。repositories_remaining は、repository_broken の text に載せなかった、壊れたリポジトリの残りの数（#4047）。載せきったか、前の版の行なら無い。
 * waiting は、断ったのでなく、ストレージが空くのを待っていること。resumes が真なら AI か仕組みが頼んだもので、空いたら自動で続け、偽なら人が押したもので、もう一度押すと通る。
 * capacity は、待っても通らない上限の今の値・上限・減らし方 */
export const containerProblem = sessionProblem.extend({ repositories_remaining: z.int().min(1).optional(), waiting: z.strictObject({ resumes: z.boolean() }).optional(), capacity: capacity.optional() });
// サイドカーを起こせず、Docker の無いままミッションのセッションを始めた理由（docs/nd-factory/detail/session-containers.md の「サイドカーを起こせないとき」）。サイドカーの出力の末尾
export const dockerProblem = z.string().max(SESSION_PROBLEM_TEXT_MAX);
// プロジェクトのイメージを用意できず、共通のイメージで始めた理由（docs/nd-factory/detail/project-images.md の「組み立ての失敗」）。invalid は守りの検査に外れた（text は外れた行と決まり）、
// build_failed は組み立てが落ちた（text は出力の末尾）、timed_out は上限の時間を過ぎた、check_failed は起動の確かめに外れた、unreadable は Dockerfile を読めなかった
export const projectImageProblemCode = z.enum(["invalid", "build_failed", "timed_out", "check_failed", "unreadable"]);
export type ProjectImageProblemCode = z.infer<typeof projectImageProblemCode>;
export const projectImageProblem = z.strictObject({ code: projectImageProblemCode, text: z.string().max(SESSION_PROBLEM_TEXT_MAX) });
export type ProjectImageProblem = z.infer<typeof projectImageProblem>;
