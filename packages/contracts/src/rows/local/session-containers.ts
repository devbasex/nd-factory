import { z } from "zod";
import { cloudName } from "../../cloud-federation.ts";
import { idOf } from "../../ids.ts";
import { rowCodec } from "../../row-codec.ts";
import { githubLogin, utcDateTime } from "../../values.ts";
import { groupedRowCodecs, sessionAccountGroup } from "../account-groups.ts";
import { expireAt, overwriteRow, restCount, type RowKey } from "../common.ts";
import { secretName } from "../secrets.ts";
import { consultation, consultationHandover, consultationPush } from "./consultations.ts";
import { contextExtension } from "./context-extension.ts";
import { firstMessage } from "./conversation-ids.ts";
import { inputFromSession } from "./inputs.ts";
import { continueFrom, SESSION_HANDOFFS_MAX } from "./session-handoffs.ts";
import { sessionNumber } from "./session-numbers.ts";
import { sessionRefusals } from "./session-refusals.ts";
import { containerProblem, dockerProblem, projectImageProblem } from "./session-problems.ts";
import { localEnvName } from "./local-envs.ts";
import { QUEUE_ADDS_MAX, queueAdd } from "./own-issues.ts";
import { continuedRun, DISMISSED_RUNS_MAX, dismissedItem, dismissedRun, escalatedFailure, queueOrder } from "./session-queues.ts";

// セッションのコンテナと、渡したシークレットの行

// 1 台のマシンに作れるセッションのコンテナの数の上限
export const SESSION_CONTAINERS_MAX = 64;

// セッションのコンテナ（MACHINE#<マシン> / CONTAINER#<セッションの ID>）。フロントから始めたセッション 1 つに 1 行で、削除が終わると消す。1 台のマシンに作れる数の上限は SESSION_CONTAINERS_MAX
// failed は、途中の段階で失敗した（problem を持つ）。止める・再開する・削除するをやり直せる。
// pausing・paused・unpausing は、一時停止している途中・一時停止中・一時停止から再開している途中（docs/nd-factory/session-pause.md）。会話とプロセスは凍ったまま残る。
// moved は、別の PC で再開した後の元の PC の行（移動済み。docs/nd-factory/session-move.md）で、再開できない。移すのを取りやめた移す先の行も、この状態にする
export const sessionContainerState = z.enum(["preparing", "running", "stopping", "stopped", "resuming", "deleting", "failed", "moved", "pausing", "paused", "unpausing"]);
export type SessionContainerState = z.infer<typeof sessionContainerState>;
// 止まったものとして扱うセッションのコンテナの状態。失敗は、再開するまで会話へ何も渡せないので含める。フロントの一覧の停止中と、local_sessions.list の state の絞り込みが使う
export const STOPPED_CONTAINER_STATES: readonly SessionContainerState[] = ["stopped", "failed", "deleting", "moved"];
/** 一時停止の途中か一時停止中のセッションか。docker exec が通らないので、会話へ渡すものは再開まで待たせる */
export const isPausedContainer = ({ state }: { readonly state: SessionContainerState }): boolean => state === "pausing" || state === "paused" || state === "unpausing";
/** まだ動いているかもしれないセッションか。準備中と止めている途中のほか、止めるか消すのに失敗したものを含む。プロジェクトのアーカイブと ndf-home の登録の解除を断る */
export const isContainerActive = ({ state, step }: { readonly state: SessionContainerState; readonly step: string | null }): boolean => (state === "failed" ? step === "stop" || step === "delete" : state !== "stopped" && state !== "moved");
// 始めるときと再開するときに順に進む段階と、止める・削除する段階。project_image は、プロジェクトの Dockerfile を読み、そのイメージを用意する段階（project-images.md の「プロジェクトのイメージ」）。settle は、止める前の支度で裏の処理（計画と実行）を区切る段階で、
// carry は、別の PC から移ってきたときだけ、再開用のコピーを作業場所へ戻す段階（session-move.md の「移した先での戻し方」）。sidecar は、Docker を使うリポジトリでセッション専用の Docker（サイドカー）を起こす段階。
// 支度の引継ぎ文書は handoff（始めるときは引継ぎ文書を置く段階）、支度の push は push で知らせる（session-restarts.md の「支度の進みと切り替え」）
export const sessionStep = z.enum(["image", "access", "project_image", "container", "repository", "carry", "sidecar", "handoff", "secrets", "claude", "stop", "delete", "push", "run", "hand", "settle"]);
export type SessionStep = z.infer<typeof sessionStep>;
// 削除で失われるもの。保存していない変更・push していないコミット・stash の数と、調べられなかったか
export const unsavedWork = z.strictObject({ changes: z.int().min(0), commits: z.int().min(0), stashes: z.int().min(0), unknown: z.boolean() });
export type UnsavedWork = z.infer<typeof unsavedWork>;
/** 失うものがあるか。調べられなかったときも、あるものとして扱う */
export const hasUnsavedWork = ({ changes, commits, stashes, unknown }: UnsavedWork): boolean => changes > 0 || commits > 0 || stashes > 0 || unknown;
// push と hand は、相談のセッションだけ。run は、止まった実行（ndf run）の続きを流す。hand は、人が読んだ文を既存のプロジェクトの Issue にする。
// pause と unpause は、動いているコンテナを凍らせる・凍った所から続ける
export const sessionInstructionKind = z.enum(["start", "stop", "delete", "push", "run", "hand", "pause", "unpause"]);

// ブランチの名前。git の引数に渡すので、- で始まるものと、git が受けない文字を断つ
export const BRANCH_NAME_SHAPE = /^(?![-/.])(?!.*(?:\.\.|\/\/|@\{|\.lock$|[/.]$))[A-Za-z0-9._/@{}#+=-]+$/;
export const branchName = z.string().max(200).regex(BRANCH_NAME_SHAPE);

// 止める前の支度で済まなかったもの（#1494。docs/nd-factory/detail/session-restarts.md の「止める前の支度と強制」）。unsaved は push できなかったブランチで、
// コミットはボリュームに残る。repository は作業場所の中のリポジトリのフォルダの名前、reason は protected 保護されたブランチ（develop・main・既定のブランチ）で
// push しない・rejected GitHub が断った（先へ進んでいた・保護の決まり）・failed ほかの失敗か上限の時間を過ぎた。runs は上限の時間までに区切れなかった、主リポジトリの実行の Issue の番号。
// sub_runs は同じくサブリポジトリの実行で、番号が主リポジトリと重なるので、リポジトリのフォルダの名前を添える（#2450）。無ければ無い。
// queue は、上限の時間までに中断しなかったスーパーバイザー（ndf supervisor）があったときだけ true。無ければ無い（前の版の nd ランタイムも出さない）。
// handoff_missed は、上限の時間までに引継ぎ文書を直さなかった対話の会話（ndf relay の名前つきのラッパーの名前）。handoff_skipped は、引継ぎ文書の支度ができなかったわけで、
// unsupported はコンテナの NDF が口（ndf relay handoff）を持たない、failed は結果を読めなかった。どちらも、無ければ無い
export const STOP_LEFT_MAX = 32;
export const unpushedReason = z.enum(["protected", "rejected", "failed"]);
export const handoffSkipped = z.enum(["unsupported", "failed"]);
export const stopLeft = z.strictObject({
  unpushed: z.array(z.strictObject({ repository: z.string().regex(/^[\w.-]{1,100}$/), branch: branchName, reason: unpushedReason })).max(STOP_LEFT_MAX),
  runs: z.array(z.int().min(1)).max(STOP_LEFT_MAX),
  sub_runs: z.array(z.strictObject({ repository: z.string().regex(/^[\w.-]{1,100}$/), issue: z.int().min(1) })).min(1).max(STOP_LEFT_MAX).optional(),
  queue: z.literal(true).optional(),
  handoff_missed: z.array(z.string().regex(/^[\w.-]{1,100}$/)).min(1).max(STOP_LEFT_MAX).optional(),
  handoff_skipped: handoffSkipped.optional(),
});
export type StopLeft = z.infer<typeof stopLeft>;

// セッションの名前。フロントで決め、一覧と会話の見出しに出す
export const SESSION_NAME_MAX = 64;
export const sessionName = z.string().min(1).max(SESSION_NAME_MAX);

// マシンがクローンして確かめた、リポジトリの値。GitHub App には中身を読む権限が無いので、始めるたびに nd ランタイムが知らせる。
// ndf は .ndf/ のファイルがあるか、branches はリモートのブランチ（最後のコミットの新しい順）、branches_remaining は branches に載せなかった残りの数、github_login はセッションに連携した GitHub の
// アカウントの名前（本人が担当者の Issue を数えるのに使う。#2235）。読めなかったときと、前の nd ランタイムでは無い。
// 次の 3 つは、承認の範囲の値（docs/nd-factory/detail/users-and-teams.md の「既定のブランチの承認の範囲」）。phase は既定のブランチの .ndf/project.json の値、approval_elsewhere は承認の要り方を
// 別に設定してあるか、phase_recommended は NDF が勧める値である。読めなかった値と、前の nd ランタイムでは無い。
// approval_elsewhere があれば、既定のブランチを読んだ知らせで、ndf も既定のブランチの値である。そのとき phase が無ければ、phase は設定されていない。
// phase が読めない値だったときは、設定されていないことと混ざらないよう、approval_elsewhere の false も付けない
export const REPOSITORY_BRANCHES_MAX = 30;
const approvalPhase = z.enum(["initial", "early", "production"]);
export const repositoryFacts = z.strictObject({
  ndf: z.boolean(),
  branches: z.array(branchName).max(REPOSITORY_BRANCHES_MAX),
  branches_remaining: restCount,
  github_login: githubLogin.optional(),
  phase: approvalPhase.optional(),
  approval_elsewhere: z.boolean().optional(),
  phase_recommended: approvalPhase.optional(),
});
export type RepositoryFacts = z.infer<typeof repositoryFacts>;
// 行に置く値。branches が無い行は、ブランチの一覧を sessionBranchesRow に分けた新しい形である
const storedRepositoryFacts = repositoryFacts.partial({ branches: true });

// 1 つのセッションに選んで渡せるシークレットの数。アカウントの全部を渡すミッションのセッションでは、1 回に届ける数
export const SESSION_SECRETS_MAX = 64;

const sessionContainerColumns = {
  machine_id: idOf("mch"),
  session_id: idOf("ses"),
  project_id: idOf("prj"),
  team_id: idOf("team"),
  repository: z.string().min(1).max(141),
  // 始めるブランチ。決めていなければ null（リポジトリの既定のブランチ）
  branch: branchName.nullable(),
  // セッションの名前。人が決めなければ、始めたときにリポジトリの名前と始めた時刻を一度だけ付け、その後は自動で変えない。
  // 名前を付ける前に作った行には、持ち主のマシンの次のハートビートまで無い（containers.ts の名前の補い）
  name: sessionName.optional(),
  // 始めた人。始める操作を受けたときに書く。この欄より前に作った行には無く、そのマシンの持ち主が始めたものとみなす（docs/nd-factory/stopped-session-reading.md の「読んでよい相手」）
  started_by: idOf("usr").optional(),
  // 短いセッション ID の番号。付ける前に作った行には、持ち主のマシンの次のハートビートまで無い
  short_id: sessionNumber.optional(),
  // このセッションに渡すと決めたシークレット（docs/nd-factory/detail/secrets.md の「渡し方の決まり」）。渡すものが無ければ無いか空
  secret_ids: z.array(idOf("sec")).max(SESSION_SECRETS_MAX).optional(),
  // 渡す組の版。動いているセッションへ後から足すか、渡した値の変更か削除を見つけるたびに 1 上げる。どちらも無ければ無い。nd ランタイムが置けた版より新しければ、今の組を届け直す
  secrets_revision: z.int().min(1).optional(),
  // ミッションのセッションだけ: 最後に照らした、アカウントのシークレットの一覧の要約値。渡す ID は並べず、今の一覧の要約値と違えば、登録・変更・削除があったとして版を上げる。
  // 再起動の後など、古いままでも無くても、届け直すだけである
  account_secrets_seen: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  // 渡す組の版を最後に上げた時刻。始めた時刻と再開した時刻も合わせた最も新しいものより後に変わった値を、届け直す。版を上げていなければ無い
  secrets_revised_at: utcDateTime.optional(),
  // nd ランタイムがコンテナの置き場へ置けた組の版（secrets_revision。後から足していなければ 0）と、その組の ID。始めるか再開して動いたときと、後から渡した組を置けたときに書く。
  // 次に置けたときに、ここに無い ID を「足した」として会話へ知らせる。この欄を書く前に始めたセッションには無い
  // ミッションのセッションでは ID を持たず、at（置けた版に上げた時刻）より後に登録したものを「足した」とする
  secrets_placed: z.strictObject({ revision: z.int().min(0), secret_ids: z.array(idOf("sec")).max(SESSION_SECRETS_MAX), at: utcDateTime.optional() }).optional(),
  // 会話へ知らせたことのあるシークレットの ID（新しい SESSION_SECRETS_MAX 件）。渡す組から外れても残し、渡し直したときの知らせを人に見せない。知らせたことが無ければ無い
  secrets_noticed: z.array(idOf("sec")).max(SESSION_SECRETS_MAX).optional(),
  // 後から渡した値を、シェルが始まるたびに読む仕組み（読み込みのスクリプト）を、始めるか再開したときに置けた。無ければ、後から渡すと 1 回の再開が要る
  live_secrets: z.literal(true).optional(),
  // 最後に始めたか再開したときに、プロジェクトのイメージを用意できず、共通のイメージで始めた理由（project-images.md の「組み立ての失敗」）。用意できたか Dockerfile が無ければ無い
  project_image: projectImageProblem.optional(),
  // 最後に始めたか再開したときに、サイドカーを起こせず Docker の無いまま始めた理由。ミッションのセッションだけ。起こせれば無い
  docker_problem: dockerProblem.optional(),
  // 最後に届いた引継ぎ文書のうち、プロジェクトに登録していないリポジトリのもので、写しを残さなかった数（session-handoffs.md の「写しの決まり」）。無ければ無い
  handoffs_unregistered: z.int().min(1).max(SESSION_HANDOFFS_MAX).optional(),
  // 会話へ知らせた、API が断ったこと（#3830）。同じ理由と次にすることは 1 つにまとめ、再開を始めると消す。無ければ無い
  refusals: sessionRefusals.optional(),
  // このセッションに証明を出すと決めたクラウド（docs/nd-factory/detail/secrets.md の「渡し方」）。無ければ、どの証明も出さない。始める・再開するときに書く
  clouds: z.array(cloudName).max(cloudName.options.length).optional(),
  // マシンがまだ知らせていなければ無い
  repository_facts: storedRepositoryFacts.optional(),
  // 相談のセッションだけ
  consultation: consultation.optional(),
  push: consultationPush.optional(),
  handover: consultationHandover.optional(),
  continued_run: continuedRun.optional(),
  dismissed_runs: z.array(dismissedRun).max(DISMISSED_RUNS_MAX).optional(),
  dismissed_items: z.array(dismissedItem).max(DISMISSED_RUNS_MAX).optional(),
  escalated_failures: z.array(escalatedFailure).max(DISMISSED_RUNS_MAX).optional(),
  // キューの失敗の段の期限のうち最も早いもの（#1656）。ハートビートのたびに今の時刻と比べ、過ぎたときだけキューを読んで次の段へ頼む。受け持たれている失敗が無ければ無い
  failure_due: utcDateTime.nullable().optional(),
  // 最後に指示した順番待ちの並び順。指示していなければ無い
  queue_order: queueOrder.optional(),
  // 計画に無い自分の Issue / チケットを計画に入れる頼み（#2275）。古い順。上限に達したら、終わったものの古い方から落とす。頼んでいなければ無い
  queue_adds: z.array(queueAdd).max(QUEUE_ADDS_MAX).optional(),
  // 最後に再開を指示した時刻。これより前に届いたキューは、止まる前の値である。再開していなければ無い
  resumed_at: utcDateTime.optional(),
  // 再起動を受けた時刻（#1494）。止まった知らせを受けたら、再開の指示に替えて消す。別の指示を出したときも消す（途中の停止・削除では再開しない）
  restart_at: utcDateTime.optional(),
  // 指示の無いまま、マシンのコンテナが止まったと分かった時刻（Docker が落ちたなど。#1762）。人が止めたセッションには無い。
  // nd ランタイムが頼む再開は、この印のある停止中のセッションにだけ当てる。次の指示か、動いていると分かったときに消す
  fell_at: utcDateTime.optional(),
  // 今の始める指示を、人でなく AI か仕組みが頼んだ。ストレージが空くのを待つことになったとき、空いたら自動で続けるかを決める。人が押した指示と、前の版の行には無い
  start_automatic: z.literal(true).optional(),
  // 人が、止まっている間・止める途中・PC がつながっていない間に送った文で、再開を求めた時刻（#3599）。求めた文の作った時刻で、後の文では上書きしない。
  // 止まった知らせか PC が戻ったハートビートを受けたら、この時刻から後の人の文がまだ待っているときだけ再開する。次の指示・「停止」・待つ文が無いと分かったときに消す
  resume_wanted_at: utcDateTime.optional(),
  // 人の回答で再開を求めた時刻（#3834）。すぐ再開できないときに回答したか、停止の指示の後に回答が会話へ渡ったときに付ける。回答は渡ると待っている入力に残らないので、上の印と違い、待っているものを照らさずに再開する。
  // 次の指示・「停止」・再開しないと分かったときに消す
  resume_answered_at: utcDateTime.optional(),
  // 止める途中に、人がもう一度「停止」を押した時刻（#3834）。これより前の回答は、後から渡っても再開を求めない。次の指示で消す
  resume_declined_at: utcDateTime.optional(),
  // 待機モードに入った時刻（#1568。session-restarts.md の「待機モード」）。nd ランタイムがハートビートで知らせ、戻ったと知らせたら null にする。
  // 知らせない前の版の nd ランタイムでは無い。新しい指示を出したときに消す
  standby_at: utcDateTime.nullable().optional(),
  // 会話の量の上限の延長の待ち（#2333。docs/nd-factory/context-extension.md）。最新の 1 つだけを持つ。答えの無い待ちが終わったときと、動いている状態でなくなったときに消す
  context_extension: contextExtension.optional(),
  // 強制で止める指示（#1494。強制再起動・強制停止・強制削除）。区切りを待たずに止める。強制でない指示を出したときに消す
  force: z.literal(true).optional(),
  // 最後に一時停止した時刻と、最後に一時停止から再開した時刻。したことが無ければ無い。今も一時停止中かは state で見る。
  // 応答の停止を渡す長さから、一時停止の間を除くのに使う（inputs.ts）
  paused_at: utcDateTime.optional(),
  unpaused_at: utcDateTime.optional(),
  // 最後に止めたときの、支度で済まなかったもの（#1494）。無ければ無い。次の指示を出したときに消す（再起動で再開しても、再開の後に残す）
  stop_left: stopLeft.optional(),
  // 最後に止めたときに、最後のセッションだったので連れて止めた検証環境の名前（docs/nd-factory/local-environment.md の「最後のセッションが止まったとき」）。止めていなければ無い。次の指示を出したときに消す
  stopped_local_env: localEnvName.optional(),
  // 「前のセッションから続ける」で選んだ引継ぎ文書。選ばずに始めたら無い。始める段階 handoff で、マシンがこの文書を受け取って置く
  continue_from: continueFrom.optional(),
  // 始めるときに添えた最初の文。会話ができたら手元の入力の行に移し、同じトランザクションでこの欄を消す（1 回だけ送る）。添えなかったか、送った後は無い
  first_message: firstMessage.optional(),
  // 最初の文を書いた、ミッションのセッション。本人が始めたセッションには無い。最初の文と一緒に消す
  first_message_from: inputFromSession.optional(),
  // 元のミッション。ミッションの証明で始めたときの、証明が指すセッション。後で消えても、この欄は残る。本人が始めたセッションには無い
  mission_session_id: idOf("ses").optional(),
  // 別の PC で再開する（docs/nd-factory/session-move.md の「2 台で動かさない守り」）。移していなければ、どれも無い。
  // moving_to は、停止中の元の行に付ける移す準備中の印で、移す先の PC を持つ。取りやめるか、準備に失敗するか、moved になったら消す
  moving_to: idOf("mch").optional(),
  // moved_to は、移動済みの行が持つ、今そのセッションの行がある PC（移した先か、取りやめた移す先なら元の PC）
  moved_to: idOf("mch").optional(),
  // moved_from は、移した先の行が持つ、元の PC。会話の前の分は、この PC の行から読む
  moved_from: idOf("mch").optional(),
  // carried は、移した先の行が持つ、受け取ったコピーの作った時刻と外した数。コピーの行は受け取り終えると消えるので、後から数を出すために写す。
  // 後の分を足した数は、受け取り終えたときに書き直す
  carried: z.strictObject({ created_at: utcDateTime, omitted: z.int().min(0) }).optional(),
  // carry_settled は、元の PC の移動済みの行が持つ、移した先の PC が後の分まで受け取り終えたか。移した時に false、受け取り終えたら true にし、false の間は元の PC に残る分を消させない。
  // 取りやめたか失敗した移す先の行と、移していない行には無い。もう一度この PC へ移してくると、行ごと置き換わって消える
  carry_settled: z.boolean().optional(),
  state: sessionContainerState,
  // 今進めている段階か、失敗した段階。進めていなければ null
  step: sessionStep.nullable(),
  problem: containerProblem.nullable(),
  // 停止したときに残っていたか、確認の無い削除を止めた未保存の変更。無いか、まだ数えていなければ null
  unsaved: unsavedWork.nullable(),
  // 指示のたびに 1 つ進める。マシンは受けた指示の世代を付けて知らせ、前の世代の知らせは捨てる
  generation: z.int().min(1),
  // マシンがまだ終えていない指示。無ければ null
  instruction: sessionInstructionKind.nullable(),
  // 削除の指示で、人が失うと確かめた中身。確かめていなければ null
  confirmed: unsavedWork.nullable(),
  // ミッションのセッションの AI が始めて、そのセッションのアカウントグループを引き継いだ印。本人が選んだものではないので、「前に使ったもの」に数えない
  account_group_inherited: z.literal(true).optional(),
  // コネクタに使うチーム。ミッションのセッションを始めるときに選んだときだけあり、無ければ「なし」である。
  // プロジェクトのセッションは team_id（始めたときのチーム）を使うので持たない。元のミッションのものも引き継がない
  connector_team_id: idOf("team").optional(),
  created_at: utcDateTime,
  updated_at: utcDateTime,
};
// 版 2 は、始めるときに決めたアカウントグループを持てる。始めた後に変える操作は無い
const sessionContainerRowV1 = overwriteRow(1, sessionContainerColumns);
export const sessionContainerRow = overwriteRow(2, { ...sessionContainerColumns, account_group: sessionAccountGroup.optional() });
export type SessionContainerRow = z.infer<typeof sessionContainerRow>;
export const sessionContainerKey = (row: Pick<SessionContainerRow, "machine_id" | "session_id">): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: `CONTAINER#${row.session_id}` });

// セッションのコンテナの行から分けた、リポジトリのブランチの一覧（MACHINE#<マシン> / BRANCHES#<セッションの ID>）。上書き。
// 読むのは、session_containers.list でブランチの一覧を頼まれたときだけ
export const SESSION_BRANCHES_PREFIX = "BRANCHES#";
/** ブランチの一覧を分けた形で書き始めたデータの形の番号。安定版がこれを読めない間は、書く前に選ぶ（docs/nd-factory/detail/database.md の「新しい形で書く前に選ぶ」） */
export const SESSION_BRANCHES_FORM = 46;
export const sessionBranchesRow = overwriteRow(1, { machine_id: idOf("mch"), session_id: idOf("ses"), branches: repositoryFacts.shape.branches });
export type SessionBranchesRow = z.infer<typeof sessionBranchesRow>;
export const sessionBranchesKey = (row: Pick<SessionBranchesRow, "machine_id" | "session_id">): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: `${SESSION_BRANCHES_PREFIX}${row.session_id}` });
export const sessionBranchesCodec = rowCodec({ latest: { version: 1, schema: sessionBranchesRow }, writeVersion: 1, keyOf: sessionBranchesKey });

// 渡したことのあるシークレット（TEAM#<チーム> / GIVEN#<利用者>#<シークレット>）。プロジェクトとチームの置き場の分だけを、その人のセッションへ渡すたびに上書きする。
// 席を外すときに、元のサービスで替える値の名前を持ち主に出す。操作の記録は ID だけを持ち、人とチームで引けないので分けて持つ
export const givenSecretRow = overwriteRow(1, {
  team_id: idOf("team"),
  user_id: idOf("usr"),
  secret_id: idOf("sec"),
  name: secretName,
  given_at: utcDateTime,
  expire_at: expireAt,
});
export type GivenSecretRow = z.infer<typeof givenSecretRow>;
export const givenSecretKey = (row: Pick<GivenSecretRow, "team_id" | "user_id" | "secret_id">): RowKey => ({ pk: `TEAM#${row.team_id}`, sk: `GIVEN#${row.user_id}#${row.secret_id}` });
export const { codec: sessionContainerCodec, writerOf: sessionContainerWriterOf } = groupedRowCodecs({ v1: sessionContainerRowV1, v2: sessionContainerRow, keyOf: sessionContainerKey });
export const givenSecretCodec = rowCodec({ latest: { version: 1, schema: givenSecretRow }, writeVersion: 1, keyOf: givenSecretKey });
