import { z } from "zod";
import { cloudName } from "../cloud-federation.ts";
import { FEATURE_DISABLED } from "../feature-flags.ts";
import { idOf } from "../ids.ts";
import { AFTER_ROWS, itemWith, okItem, okList } from "../operation.ts";
import { accountGroupRef, sessionAccountGroupRef } from "../rows/account-groups.ts";
import { restCount, uuid as uuidValue } from "../rows/common.ts";
import { branchName, consultation, consultationDiff, consultationHandover, handoverTexts, CONSULTATION_MATERIALS_MAX, continueFrom, handoffFacts, SESSION_HANDOFFS_MAX, consultationPush, continuedRun, DISMISSED_RUNS_MAX, dismissedItem, dismissedRun, dockerProblem, escalatedFailure, FAILURE_ASKS_MAX, failureAsk, firstMessage, projectImageProblem, ownIssuesAuthored, ownIssuesFound, QUEUE_ADDS_MAX, queueAdd, queueOrder, repositoryFacts, SESSION_CARRY_RECIPIENTS_MAX, SESSION_SECRETS_MAX, sessionContainerState, sessionName, sessionNumber, containerProblem, sessionRefusals, QUEUE_ITEMS_MAX, QUEUE_RUNS_MAX, queueRunTarget, sessionQueue, type SessionQueue, sessionStep, stopLeft, talkId, unsavedWork } from "../rows/local.ts";
import { frontNotice } from "../rows/local/front-watches.ts";
import { contextExtensionAnswer, contextExtensionResult, contextExtensionWait } from "../rows/local/context-extension.ts";
import { localEnvName } from "../rows/local/local-envs.ts";
import { disconnection } from "../rows/local/machines.ts";
import { DISCONNECTIONS_MAX } from "../triage-window.ts";
import { commitSha, githubRepo, repoDirectory } from "../values.ts";
import { at } from "./fields.ts";
import { IDEMPOTENT, missionClosed, ownedBy } from "./marks.ts";
import { TEAM_NOT_ENABLED } from "./machines.ts";
import { list, MACHINE, one, PROJECT_A, uuid } from "./samples.ts";

// F30: セッションのコンテナ（#617）。始める・停止する・再開する・削除するのは、マシンの持ち主本人のログインだけ。
// どれも指示を残すだけで、コンテナはマシンの nd ランタイムが作る（session-containers.md の「セッションのコンテナ」）
const { read, human } = ownedBy("#617");
// F31: セッションのキューと実行の詳細を読む（#625）。nd ランタイムが送った値を読む
const { read: readQueue } = ownedBy("#625");
// F31: 止まった実行の続きを流す・「承認待ち・問い合わせ」から外す（#865）。キューの並びは操作しない
const { human: humanRun } = ownedBy("#865");
// F31: 実行の無い止まったキューの項目（リリースの失敗など）を、対処済みにして「承認待ち・問い合わせ」から外す（#974）
const { human: humanItem } = ownedBy("#974");
// F31: 進捗のパネルで、順番待ちの Issue の並び順を変える（#1580）。順は NDF の計画が持ち、nd ランタイムを通して渡す
const { human: humanOrder } = ownedBy("#1580");
// F31: 進捗のパネルで、計画に無い自分の Issue / チケットを読み、計画に入れる（#2275）
const { read: readOwn, human: humanAdd } = ownedBy("#2275");
// F43: 仕事のリポジトリのテーマの相談（docs/nd-factory/mission-work.md の「相談のコンテナ」）。止める・再開する・削除するのは F30 の操作を使う
const { human: humanConsult } = ownedBy("#818");
// F43: テーマのページでの相談と「文書に書く」（#819）。push していない差分を読む
const { read: readDiff } = ownedBy("#819");
// F43: 相談から既存のプロジェクトへ伝える（#821）。人が読んだ文だけを、本人の GitHub のログインで Issue にする
const { human: humanHand } = ownedBy("#821");
// F30: セッションのエディター（#681。session-editor.md の「セッションのエディター」）。開く・閉じるのは、マシンの持ち主本人のログインだけ
const { human: humanEditor } = ownedBy("#681");
// F30: ターミナルパネル（#2047。docs/nd-factory/terminal-panel.md の「API の操作」）。開く・閉じるのは、マシンの持ち主本人のログインだけ
const { human: humanTerminal } = ownedBy("#2047");
// F31: 進捗のパネルで、実行の会話（ndf run と ndf supervisor が工程の中で呼ぶ AI の会話）を読むだけの形で開く（#1458。session-queues.md の「実行の会話の履歴」）
const { read: readTalk } = ownedBy("#1458");
// F30: 前のセッションから続ける（#1162。session-handoffs.md の「前のセッションから続ける」）。前のセッションの引継ぎ文書の写しを読む
const { read: readHandoffs } = ownedBy("#1162");
// F30: 会話の量の上限の延長（#2333。docs/nd-factory/context-extension.md）。答えられるのは、セッションの持ち主本人のログインだけ
const { human: humanExtension } = ownedBy("#2333");

const sessionContainer = z.strictObject({
  machine_id: idOf("mch"),
  session_id: idOf("ses"),
  project_id: idOf("prj"),
  repository: githubRepo,
  branch: branchName.nullable(),
  // セッションの名前。人が決めなければ、始めたときに付けた名前（リポジトリの名前と始めた時刻）。付ける前に作ったセッションは、持ち主のマシンの次のハートビートまで null
  name: sessionName.nullable(),
  // 短いセッション ID の番号（フロントと会話では S<番号>）。持ち主ごとの連番で変わらない。付ける前に作ったセッションは、持ち主のマシンの次のハートビートまで null
  short_id: sessionNumber.nullable(),
  // マシンがクローンして確かめた、NDF の設定の有無とブランチ。まだ知らせていなければ null
  repository_facts: repositoryFacts.nullable(),
  // 相談のセッションなら、そのテーマと最後の push と、最後に既存のプロジェクトへ渡した Issue（渡す文は返さない）。ふつうのセッションなら null
  consultation: z.strictObject({ ...consultation.shape, push: consultationPush.nullable(), handover: consultationHandover.omit({ texts: true }).nullable().optional() }).nullable(),
  state: sessionContainerState,
  // 最後に指示した、止まった実行の続き。まだ無ければ null
  continued_run: continuedRun.nullable(),
  // 「承認待ち・問い合わせ」から外した実行
  dismissed_runs: z.array(dismissedRun).max(DISMISSED_RUNS_MAX),
  // 「承認待ち・問い合わせ」で対処済みにした、実行の無いキューの項目
  dismissed_items: z.array(dismissedItem).max(DISMISSED_RUNS_MAX),
  // 最後に指示した順番待ちの並び順と、NDF へ渡せたか。指示していなければ無い
  queue_order: queueOrder.optional(),
  // 計画に無い自分の Issue / チケットを計画に入れる頼みと、NDF が受けたか。古い順。頼んでいなければ無い
  queue_adds: z.array(queueAdd.omit({ github_user_ids: true })).max(QUEUE_ADDS_MAX).optional(),
  // 最後に再開を指示した時刻。これより前に届いたキューは、止まる前の値である。再開していなければ無い
  resumed_at: at.optional(),
  // 再起動の途中（停止の後に、サーバーが再開を指示する）。再起動していなければ無い
  restarting: z.literal(true).optional(),
  // 人の文か回答を受けて、止まった後か PC がつながった後に、サーバーが自動で再開する（#3834）。求めていなければ無い
  resume_wanted: z.literal(true).optional(),
  // 待機モード（計画の見張りとバトラーを止めて休んでいる）に入った時刻（#1568。session-restarts.md の「待機モード」）。動いていて待機モードにいるときだけある
  standby_at: at.optional(),
  // 一時停止した時刻（docs/nd-factory/session-pause.md）。一時停止の途中と一時停止中だけある
  paused_at: at.optional(),
  // 今 session_containers.pause を受けるか。持ち主本人が読んだ、動いていて指示の途中でないセッションのうち、nd ランタイムが一時停止を扱え、フィーチャートグル session_pause が On のものだけにある
  pausable: z.literal(true).optional(),
  // pausable の条件のうち、nd ランタイムが一時停止を扱えないことだけが外れているか。フロントは、押せない一時停止と、更新へ進む一手を出す
  pause_outdated: z.literal(true).optional(),
  // 強制（支度をせずに止める・消す）で止めているか消している途中。強制でなければ無い。フロントは、無ければ支度の進みから強制に切り替えさせる
  force: z.literal(true).optional(),
  // このセッションに渡すと決めたシークレットの ID（始めるときに選んだものと、後から渡したもの）。渡すものが無ければ無い。フロントの「シークレットを渡す」が、まだ渡していないものを選ばせ、再開のダイアログが初めの選択に使う
  secret_ids: z.array(idOf("sec")).max(SESSION_SECRETS_MAX).optional(),
  // このセッションに 1 時間の証明を渡すと決めたクラウド。渡すものが無ければ無い。再開のダイアログが初めの選択に使う
  clouds: z.array(cloudName).max(cloudName.options.length).optional(),
  // 後から渡したシークレットを、次の Bash の呼び出しと新しいシェルが読める（読み込みの仕組みを置いて始めた）。無ければ、後から渡すと 1 回の再開が要る（secrets.md の「フロント」）
  live_secrets: z.literal(true).optional(),
  // 最後に始めたか再開したときに、プロジェクトのイメージ（主リポジトリの .ndf/session.Dockerfile）を用意できず、共通のイメージで始めた理由。
  // フロントは「プロジェクトのイメージを組み立てられず、共通のイメージで始めました」と理由を出す（project-images.md の「組み立ての失敗」）。用意できたか Dockerfile が無ければ無い
  project_image: projectImageProblem.optional(),
  docker_problem: dockerProblem.optional(),
  // プロジェクトに登録していないリポジトリの引継ぎ文書で、写しを残さなかった数。フロントは理由と登録の案内を出す。無ければ無い
  handoffs_unregistered: z.int().min(1).max(SESSION_HANDOFFS_MAX).optional(),
  // 会話へ知らせた、API が断ったことの理由と次にすること（#3830）。人のログインで読んだときだけ持つ。無ければ無い
  refusals: sessionRefusals.optional(),
  // このセッションの、フロントとの食い違いか PC の途絶えを持ち主へ知らせたこと（#3991）。人のログインで読んだときだけ持つ。無ければ無い
  front_notices: z.array(frontNotice).min(1).optional(),
  // 「前のセッションから続ける」で選んだ引継ぎ文書。選ばずに始めたら無い
  continue_from: continueFrom.optional(),
  // 今進めている段階か、失敗した段階
  step: sessionStep.nullable(),
  // 失敗の種類と、コマンドの出力の末尾。repository_broken なら、壊れたリポジトリと、載せなかった残りの数
  problem: containerProblem.nullable(),
  // 停止したときに残っていたか、確認の無い削除を止めたときの、失われるもの。この値を confirmed に渡すと削除できる
  unsaved: unsavedWork.nullable(),
  // 最後に止めたときに、止める前の支度で済まなかったもの（push できなかったブランチ・区切れなかった実行）。無ければ無い
  stop_left: stopLeft.optional(),
  // 最後に止めたときに、連れて止めた検証環境の名前。止めていないか、フィーチャートグル local_environment が Off なら無い
  stopped_local_env: localEnvName.optional(),
  // このセッションの待っている承認の依頼が変わると変わる値。フロントは、これが変わったときだけ approvals.list を読み直す（web-reload.md の「承認待ちの読み直し」）。
  // GitHub を読まずに作り、中身に意味は無い。委任での読み出しと、値を作れなかったときは無い
  approvals_mark: z.string().min(1).max(64).optional(),
  // 別の PC で再開する（docs/nd-factory/session-move.md）。移していなければ、どれも無い。
  // moving_to は移す準備中の元の行が持つ移す先の PC、moved_to は移動済みの行が持つ今そのセッションのある PC、moved_from は移した先の行が持つ元の PC。
  // 移す準備の間と移した後は、同じ session_id の行が PC ごとにある
  moving_to: idOf("mch").optional(),
  moved_to: idOf("mch").optional(),
  moved_from: idOf("mch").optional(),
  // 停止中のセッションを別の PC で再開できるコピー。今の停止のもので、期限の前のものだけを出す。無ければ無い。フィーチャートグル session_move が Off の間も無い。
  // expires_at は期限、recipients はコピーを開ける自分のほかの PC、omitted は引き継がないものの数（名前は API が知らない）
  carry: z.strictObject({ expires_at: at, recipients: z.array(idOf("mch")).min(1).max(SESSION_CARRY_RECIPIENTS_MAX), omitted: z.int().min(0) }).optional(),
  // 別の PC から移ってきたセッションが受け取ったコピー。移した先の行だけが持つ。フィーチャートグル session_move が Off の間は無い。
  // created_at はコピーを作った時刻（どの移しのものかを見分ける）、omitted は引き継がなかったものの数、receiving は後の分をまだ受け取り終えていないか
  carried: z.strictObject({ created_at: at, omitted: z.int().min(0), receiving: z.boolean() }).optional(),
  // 別の PC へ移したセッションの、元の PC に残る分を削除できるか。元の PC の行だけが持つ（取りやめたか失敗した移す先の行には無い）。フィーチャートグル session_move が Off の間は無い。
  // false は、移した先がまだ受け取り終えていない（削除を 409 state_mismatch で断る）。移した先の行がもう無ければ、受け取る所が無いので true
  carry_settled: z.boolean().optional(),
  // 会話の量の上限の延長の待ち（docs/nd-factory/context-extension.md の「API とフロント」）。until は NDF が決めた期限。答えの無い待ちは期限まで、答えた待ちは期限の 60 秒後まで返す。
  // 人のログインで読んだ、動いているセッションだけが持つ。フィーチャートグル context_extension が Off の間は無い
  context_extension: z.strictObject({ ...contextExtensionWait.shape, answer: contextExtensionAnswer.nullable(), result: contextExtensionResult.nullable() }).optional(),
  // 使っているアカウントグループと、AI が自分のセッションのものを引き継いで始めた印（docs/nd-factory/work-teams.md の「セッションが使うものの決め方」）。
  // none は、2 つ以上の人が選ばずに始めた印。本人のログインで読んだときだけあり、委任とミッションのセッションの AI には、どちらも返さない
  account_group: sessionAccountGroupRef.optional(),
  account_group_inherited: z.literal(true).optional(),
  // 元のミッション（ミッションのセッションの AI がこのセッションを始めたときの、そのセッションの ID）。本人のログインで読んだときだけあり、
  // 委任とミッションのセッションの AI には、元のミッションが無いときと同じく返さない。元のセッションがもう無いこともある
  mission_session_id: idOf("ses").optional(),
  created_at: at,
  updated_at: at,
});
type SessionContainer = z.infer<typeof sessionContainer>;

const THEME = `thm_${uuid(0xc001)}`;
const COMMIT = "0123456789abcdef0123456789abcdef01234567";

const container = (n: number, over: Partial<SessionContainer>): SessionContainer => ({
  machine_id: MACHINE,
  session_id: `ses_${uuid(0xe400 + n)}`,
  project_id: PROJECT_A,
  repository: "acme/web",
  branch: null,
  name: null,
  short_id: 0x10 + n,
  repository_facts: null,
  consultation: null,
  continued_run: null,
  dismissed_runs: [],
  dismissed_items: [],
  state: "running",
  step: null,
  problem: null,
  unsaved: null,
  created_at: "2026-01-02T23:00:00.000Z",
  updated_at: "2026-01-02T23:59:00.000Z",
  ...over,
});

const CONTAINERS: SessionContainer[] = [
  container(1, { name: "ログインの改善", repository_facts: { ndf: true, branches: ["main", "feature/login"] }, approvals_mark: "0123456789abcdef", account_group: "default" }),
  container(2, { state: "preparing", step: "repository", branch: "feature/login" }),
  container(3, { state: "failed", step: "access", problem: { code: "github_login_required", text: "gh auth login" } }),
  container(4, { state: "stopped", short_id: null, unsaved: { changes: 2, commits: 1, stashes: 0, unknown: false }, stop_left: { unpushed: [{ repository: "web", branch: "main", reason: "protected" }], runs: [] } }),
];
// 延長の待ちがあるセッション。答えていないもの・ほかの端末も含めて答えたもの・結果を受けたもの
const WAIT = { wait_id: "ab".repeat(32), until: "2026-01-03T00:02:41.000Z" };
const EXTENDING: SessionContainer[] = [
  container(8, { context_extension: { ...WAIT, answer: null, result: null } }),
  container(9, { context_extension: { ...WAIT, answer: "extend", result: null } }),
  container(10, { context_extension: { ...WAIT, answer: "extend", result: "extended" } }),
];
// 一時停止できるセッションと、一時停止中のセッション
const PAUSING: SessionContainer[] = [container(11, { pausable: true }), container(12, { state: "paused", paused_at: "2026-01-02T23:59:00.000Z" })];
// push していない差分。received_at は nd ランタイムから受けた時刻
const consultationDiffView = z.strictObject({ machine_id: idOf("mch"), session_id: idOf("ses"), theme_id: idOf("thm"), ...consultationDiff.shape, received_at: at });
const DIFF: z.infer<typeof consultationDiffView> = {
  machine_id: MACHINE,
  session_id: `ses_${uuid(0xe405)}`,
  theme_id: `thm_${uuid(0xc001)}`,
  commit: "0123456789abcdef0123456789abcdef01234567",
  base: "89abcdef0123456789abcdef0123456789abcdef",
  behind: false,
  complete: true,
  files: [
    { path: "support/theme.md", change: "modified", patch: "@@ -8,2 +8,4 @@\n ## 決めたことと理由\n \n+- 2026-01-03 まず請求の問い合わせから始める\n+  - 理由: 件数が最も多く、答えの型が決まっている\n" },
    { path: "support/figure.png", change: "added", patch: null },
  ],
  received_at: "2026-01-03T00:00:00.000Z",
};
// 別の PC（2 台目）で再開できる停止中のセッションと、2 台目へ移した後の 1 台目と 2 台目の行
const OTHER_MACHINE = `mch_${uuid(0xe202)}`;
const MOVABLE: SessionContainer[] = [
  container(6, { state: "stopped", carry: { expires_at: "2026-01-05T23:59:00.000Z", recipients: [OTHER_MACHINE], omitted: 3 } }),
  container(7, { state: "moved", moved_to: OTHER_MACHINE, carry_settled: false }),
  container(7, { machine_id: OTHER_MACHINE, moved_from: MACHINE, carried: { created_at: "2026-01-02T23:58:00.000Z", omitted: 3, receiving: true } }),
];
const CONSULTING = container(5, {
  repository: "acme/notes",
  consultation: {
    theme_id: THEME,
    push: { commit: COMMIT, state: "failed", problem: { code: "push_conflict", text: "" } },
    handover: { project_id: `prj_${uuid(0xb002)}`, repository: "acme/web", private: true, count: 2, state: "created", urls: ["https://github.com/acme/web/issues/41", "https://github.com/acme/web/issues/42"], problem: null },
  },
});

// 始めたばかりのコンテナ。成功の結果の k 件目と、一覧の書いた後の見本の k 件目が同じ ID を持つ
const CREATED: SessionContainer[] = Array.from({ length: AFTER_ROWS }, (_, k) => container(0x10 + k, { state: "preparing", step: "repository", created_at: "2026-01-02T23:59:00.000Z" }));

// 会話へ自動で対処を頼んだ失敗（#1084・#1656）。キューの項目と理由で失敗を指し、asks は頼んだ時刻と会話の役の並び（初めの頼みから順。段の数だけ）。
// 頼んだ文が残っている間（24 時間）だけ返す。行には持たず、読むたびに会話への文から決める。数はキューの失敗の数を超えない
const triager = z.enum(["butler", "organizer"]);
const askedFailure = dismissedItem.extend({ asks: z.array(failureAsk).min(1).max(FAILURE_ASKS_MAX) });
// セッションのキュー。received_at は nd ランタイムから受けた時刻。asked は、そのキューの失敗のうち会話へ対処を頼んだもの。
// triager は今失敗を捌ける会話の役（無ければ null）、escalated は捌く者が人へ回した失敗（#1507）。
// disconnections は PC の接続が切れていた間（古い順。to が null なら今も切れている）で、フロントが捌く期限を API と同じに数えるのに使う（#3606）。失敗が無ければ返さない
const sessionQueueRow = z.strictObject({ machine_id: idOf("mch"), session_id: idOf("ses"), queue: sessionQueue, received_at: at, asked: z.array(askedFailure).max(QUEUE_ITEMS_MAX + QUEUE_RUNS_MAX).optional(), triager: triager.nullable().optional(), escalated: z.array(escalatedFailure).max(DISMISSED_RUNS_MAX).optional(), disconnections: z.array(disconnection.extend({ to: at.nullable() })).max(DISCONNECTIONS_MAX + 1).optional() });

// run_talk_messages.list の 1 ページの上限（チャンクの数）
export const RUN_TALK_MESSAGES_PAGE_MAX = 50;
// 実行の会話の会話ログのチャンク 1 つ。offset は会話ログの中のバイトの位置、body は本文のバイト列の base64（手を加えない）
const runTalkMessage = z.strictObject({ offset: z.int().min(0), length: z.int().min(1), received_at: at, body: z.string().min(1) });

const QUEUE: SessionQueue = {
  command: "supervisor",
  status_version: "1",
  state: "running",
  concurrency: 2,
  running: 3,
  order: true,
  items: [
    { kind: "issue", repo: "web", name: "#101", result: "asking", reason: "本番へのマージの承認を待っている", title: "ログインの後に元のページへ戻す", position: null, waits: null },
    { kind: "issue", repo: "web", name: "#102", result: "stuck", reason: "検査が 3 回落ちた", title: "一覧の並び順を直す", position: null, waits: null },
    { kind: "issue", repo: "web", name: "#103", result: "running", reason: null, title: "CSV で書き出す", position: null, waits: null },
    { kind: "issue", repo: "web", name: "#104", result: "queued", reason: null, title: "用語集を足す", position: 1, waits: [{ kind: "slot", issues: [] }] },
    { kind: "issue", repo: "web", name: "#108", result: "queued", reason: null, title: "ログインの改善の確かめ", position: 2, waits: [{ kind: "slot", issues: [] }], verifies: [100, 102] },
    { kind: "issue", repo: "web", name: "#105", result: "blocked", reason: null, title: "手順に WSL2 を足す", position: null, waits: [{ kind: "blocked_by", issues: [{ repo: "acme/web", number: 104 }] }] },
  ],
  runs: [
    {
      repo: "web",
      issue: 103,
      result: "running",
      step: "check",
      reason: null,
      pr: null,
      usd: 0.8,
      tokens: { used: 1_800_000, cache_read: 42_000_000 },
      started_at: "2026-01-02T23:30:00.000Z",
      updated_at: "2026-01-02T23:50:00.000Z",
      steps: [
        { id: "build", label: "コードを書く", state: "done", seconds: 1200, retries: 0, output: null },
        { id: "check", label: "検査する", state: "running", seconds: 540, retries: 0, output: null },
        { id: "pr", label: "PR を作る", state: "pending", seconds: null, retries: 0, output: null },
      ],
    },
    {
      repo: "web",
      issue: 102,
      result: "stopped",
      step: "check",
      reason: "検査が 3 回落ちた",
      pr: null,
      usd: 1.2,
      tokens: { used: 950_000, cache_read: 12_500_000 },
      usd_metered: 1.2,
      started_at: "2026-01-02T23:00:00.000Z",
      updated_at: "2026-01-02T23:40:00.000Z",
      steps: [
        { id: "build", label: "コードを書く", state: "done", seconds: 600, retries: 0, output: null },
        { id: "check", label: "検査する", state: "failed", seconds: 412, retries: 3, output: { text: "1 failed, 210 passed", truncated: true } },
        { id: "pr", label: "PR を作る", state: "pending", seconds: null, retries: 0, output: null },
      ],
    },
    { repo: "web", issue: 106, title: "ヘルプのリンクを直す", result: "done", step: "close", reason: null, pr: 120, usd: 2.5, started_at: null, updated_at: "2026-01-02T22:00:00.000Z", steps: null },
  ],
};

// 引継ぎ文書の写し（#1162）。本文は返さない。session_state は前のセッションの今の状態で、動いていれば始めると停止する
const sessionHandoff = z.strictObject({
  machine_id: idOf("mch"),
  session_id: idOf("ses"),
  short_id: sessionNumber.nullable(),
  session_name: sessionName.nullable(),
  session_state: sessionContainerState,
  ...handoffFacts.shape,
  received_at: at,
  // 一覧を上限で切って返さなかった残りの数。先頭の行だけが持ち、切っていなければ無い
  handoffs_remaining: restCount,
});
const HANDOFFS: z.infer<typeof sessionHandoff>[] = [
  { machine_id: MACHINE, session_id: container(1, {}).session_id, short_id: 0x11, session_name: "ログインの改善", session_state: "running", repository: "acme/web", name: "organizer-acme", purpose: "ログインの改善を続ける", written_at: "2026-01-02T23:50:00.000Z", received_at: "2026-01-02T23:51:00.000Z" },
  { machine_id: MACHINE, session_id: container(4, {}).session_id, short_id: null, session_name: null, session_state: "stopped", repository: "acme/web", name: "dev-acme", purpose: null, written_at: null, received_at: "2026-01-02T22:00:00.000Z" },
];

// 渡すシークレット。指定すると、その通りに渡す（渡せないものを含めば state_mismatch）。省くと、非公開のリポジトリの「いつも渡す」だけを渡す
const secretIds = z.array(idOf("sec")).max(SESSION_SECRETS_MAX);
// 1 時間の証明を渡すクラウド（docs/nd-factory/detail/secrets.md の「渡し方」）。決め方は secret_ids と同じで、指定すると、その通りに渡す（設定の無いクラウドを含めば state_mismatch）。
// 省くと、非公開のリポジトリの「いつも渡す」だけを渡す。相談には渡さない
const clouds = z.array(cloudName).max(cloudName.options.length);

// 始めるセッションが使うアカウントグループ（docs/nd-factory/work-teams.md の「保存する形と操作」）。始めた後は変えられない。省くと、2 つ以上の人には「どのグループでも使う」ものだけを渡し、
// ミッションのセッションの AI には、そのセッションのものを引き継ぐ。フィーチャートグル account_groups が Off の間は、指定すると 404 feature_disabled で断る
const accountGroup = accountGroupRef.optional();
const CREATE_FIELDS = z.strictObject({
  machine_id: idOf("mch"),
  repository: githubRepo,
  // 省くと、リポジトリの既定のブランチ
  branch: branchName.optional(),
  name: sessionName.optional(),
  secret_ids: secretIds.optional(),
  clouds: clouds.optional(),
  // 前のセッションの引継ぎ文書を選んで、その続きから始める。前のセッションが準備の途中か動いていれば、停止の指示を残す
  continue_from: continueFrom.optional(),
  // 最初の文。始めたセッションの会話ができたら、会話の文として 1 回だけ送る
  first_message: firstMessage.optional(),
  account_group: accountGroup,
});
// 名前は外せない（空の名前と、自動で変わる名前を持たない）
const RENAME_FIELDS = z.strictObject({ name: sessionName });
// to_machine_id は、停止中のセッションを移して再開する、自分の別の PC（docs/nd-factory/session-move.md）。省くと、今ある PC で再開する。移すときに secret_ids と clouds を省くと、今の組を写す。
// 今ある PC を指す machine_id とは別の欄にする。フィーチャートグル session_move が Off の間は、指定すると 404 feature_disabled で断る
const RESUME_FIELDS = z.strictObject({ secret_ids: secretIds.optional(), clouds: clouds.optional(), to_machine_id: idOf("mch").optional() });
const TARGET = { machine_id: idOf("mch"), session_id: idOf("ses") };
// 強制（強制再起動・強制停止・強制削除）。止める前の区切りを待たず、会話の ID と止めた実行の番号だけを残して止める（session-restarts.md の「止める前の支度と強制」）
const force = z.literal(true).optional();
const STOP_FIELDS = z.strictObject({ force });
const DELETE_FIELDS = z.strictObject({ confirmed: unsavedWork.optional(), force });

// 実行 1 つを指す。updated_at はフロントが見せた最終更新で、その後に動いていれば断る
const RUN_ITEM = z.strictObject({ ...TARGET, issue: z.int().min(1), updated_at: at });
// 実行の無いキューの項目 1 つを指す。repo・name はキューの項目の値、reason はフロントが見せた理由で、理由が変われば新しい失敗として、また出す
const QUEUE_ITEM = z.strictObject({ ...TARGET, repo: dismissedItem.shape.repo, name: dismissedItem.shape.name, reason: dismissedItem.shape.reason });

const result = okItem(z.strictObject({ session_id: idOf("ses"), state: sessionContainerState }));
// 順番待ちの並び順の指示。repo はキューの項目のリポジトリ、names はそのリポジトリの順番待ちの項目の名前を、先に流すものから並べたもの（全部を並べる）
const ORDER_ITEM = z.strictObject({ ...TARGET, repo: queueOrder.shape.repo, names: queueOrder.shape.names });
const ordered = okItem(z.strictObject({ session_id: idOf("ses"), order_id: queueOrder.shape.order_id }));
// コンテナの NDF が並び順を受けない（前の NDF か、前の nd ランタイム）か、項目のリポジトリの GitHub の owner/name が分からない
const ORDER_UNAVAILABLE = { code: "order_unavailable", status: 409, when: "always", ground: "wait" } as const;
// 計画に無い自分の Issue / チケット。reading は nd ランタイムの結果を待っている間で、前の結果があれば一緒に返す。read_at は読んだ時刻で、まだ無ければ null
// repositories_rest は、上限のために読まないプロジェクトのリポジトリの数。上限に収まれば無い（#3687）
const ownIssues = z.strictObject({ ...TARGET, reading: z.boolean(), read_at: at.nullable(), ...ownIssuesFound.shape, repositories_rest: z.int().min(1).optional() });
const ADD_ITEM = z.strictObject({ ...TARGET, ...queueAdd.pick({ github: true, tracker: true, number: true, how: true }).shape, idempotency_key: uuidValue });
const added = okItem(z.strictObject({ session_id: idOf("ses"), add_id: queueAdd.shape.add_id }));
// マシンとつながっていないか、マシンで Docker を使えない
const UNAVAILABLE = { code: "containers_unavailable", status: 409, when: "always", ground: "wait" } as const;
// プロジェクトを別のチームへ移している
const TRANSFERRING = { code: "project_transfer_in_progress", status: 409, when: "always", ground: "wait" } as const;
// マシンで始めてよいかの照らし。再開のときも同じものを見る
const REPO_NOT_IN_PROJECT = { code: "repo_not_in_project", status: 409, when: "always", ground: "wait" } as const;

// 登録を解除した ndf-home のセッション。会話は残るが、再開できない
const WORK_REMOVED = { code: "work_repository_removed", status: 409, when: "always", ground: "corruption" } as const;
// マシンの nd ランタイムが、相談のセッションを扱えない古い版
const RUNTIME_TOO_OLD = { code: "runtime_outdated", status: 409, when: "always", ground: "wait" } as const;

// 一時停止の途中か一時停止中で、コンテナが凍っている（docs/nd-factory/session-pause.md の「止める順と戻す順」）
export const SESSION_PAUSED = { code: "session_paused", status: 409, when: "always", ground: "wait" } as const;

// 利用者が PC を休ませている（pc-stop.md の「自動では動き出さない」）
const MACHINE_STOPPED = { code: "machine_stopped", status: 409, when: "always", ground: "wait" } as const;

// 1 台のマシンに作れる数の上限に達している
const CONTAINERS_FULL = { code: "session_containers_full", status: 409, when: "always", ground: "capacity" } as const;

// 移す先の PC を選んだ再開で、元の PC の再開用のコピーが無いか期限が切れた・コピーがその PC では開けない
const CARRY_MISSING = { code: "carry_missing", status: 409, when: "always", ground: "corruption" } as const;
const CARRY_NOT_FOR_MACHINE = { code: "carry_not_for_machine", status: 409, when: "always", ground: "identity" } as const;

const START_REASONS = [UNAVAILABLE, MACHINE_STOPPED, REPO_NOT_IN_PROJECT, TEAM_NOT_ENABLED, TRANSFERRING, { code: "too_many_secrets", status: 409, when: "always", ground: "capacity" }] as const;

// セッションのエディター。開くと、ブラウザー用の接続チケットを 1 回だけ返す（サーバーは SHA-256 の要約値だけを持つ）。
// ticket は 60 秒で切れ、エディターのパネルが relay_url へ Sec-WebSocket-Protocol に載せてつなぐ。URL には入れない
const editorOpened = z.strictObject({
  editor_id: idOf("edt"),
  session_id: idOf("ses"),
  relay_url: z.url({ protocol: /^wss$/ }),
  ticket: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  ticket_expires_at: at,
});
const EDITOR = `edt_${uuid(0xed01)}`;
const RELAY_URL = "wss://relay.example.com/acme-dev-ws";
// 見本のチケット（作り物の値）
const EXAMPLE_TICKET = "EXAMPLE-ticket-EXAMPLE-ticket-EXAMPLE-ticke";
// 中継の無い設置か、マシンがつながっていない・一時停止中か、nd ランタイムがエディターを受けない版
const EDITOR_REASONS = [{ code: "editors_unavailable", status: 409, when: "always", ground: "off" }, UNAVAILABLE, TEAM_NOT_ENABLED, REPO_NOT_IN_PROJECT, RUNTIME_TOO_OLD, SESSION_PAUSED] as const;

// ターミナルパネル。持ち主でない人には、マシンとセッションがあるかも同じ理由で隠す
const TERMINAL = `trm_${uuid(0x7e01)}`;
const TERMINAL_NOT_OWNER = { code: "terminal_not_owner", status: 403, when: "always", ground: "identity" } as const;
const TERMINAL_CLOSED = { code: "terminal_closed", status: 409, when: "always", ground: "corruption" } as const;
const TERMINAL_AUDIT = { auditKeys: ["machine_id", "session_id", "terminal_id"] } as const;

const target = (n: number, state: SessionContainer["state"]) => one({ session_id: container(n, {}).session_id, state });

const OWN_ISSUES: z.infer<typeof ownIssues> = {
  machine_id: MACHINE,
  session_id: container(1, {}).session_id,
  reading: false,
  read_at: "2026-01-02T23:59:00.000Z",
  problem: null,
  repositories: [
    { github: "acme/web", rest: { count: 12, url: "https://github.com/acme/web/issues?q=is%3Aopen+assignee%3A%40me" } },
    { github: "acme/api", tracker: { kind: "redmine", url: "https://redmine.example.com" } },
  ],
  issues: [
    { github: "acme/web", number: 210, title: "検索の結果を並べ替える", url: "https://github.com/acme/web/issues/210", updated_at: "2026-01-02T22:00:00.000Z", reason: "out_of_scope" },
    { github: "acme/api", number: 4321, title: "請求の一覧を直す", url: "https://redmine.example.com/issues/4321", updated_at: "2026-01-01T09:00:00.000Z", reason: "repo_left" },
  ],
};

export const SESSION_CONTAINER_OPERATIONS = [
  // 自分のマシンのセッションのコンテナ。machine_id を省くと、すべてのマシンの分。1 台の数に上限があるので、ページ送りは無い
  read("session_containers.list", ["F30"], {
    // branches は、ブランチの一覧を別の行に分けたセッションでも読む印（#3574）。付けなければ、分けたセッションの repository_facts.branches は空になる
    item: z.strictObject({ machine_id: idOf("mch").optional(), branches: z.literal(true).optional() }),
    result: okList(sessionContainer),
    rowId: "session_id",
    examples: { normal: [list(CONTAINERS)], edge: [list([]), list([CONSULTING]), list(MOVABLE), list(EXTENDING), list(PAUSING)], after: { "session_containers.create": CREATED } },
  }),
  // 自分のマシンの 1 つのセッションのキュー。まだ届いていなければ空の一覧。run は、フロントが詳細を開いている実行で、人が読むと、
  // nd ランタイムにその 1 件の工程ごとの経過を読むよう頼む（#1371）
  readQueue("session_queues.list", ["F31"], {
    item: z.strictObject({ machine_id: idOf("mch"), session_id: idOf("ses"), run: queueRunTarget.optional() }),
    result: okList(sessionQueueRow),
    rowId: "session_id",
    examples: {
      normal: [list([{ machine_id: MACHINE, session_id: container(1, {}).session_id, queue: QUEUE, received_at: "2026-01-02T23:59:00.000Z", asked: [{ repo: "web", name: "#102", reason: "検査が 3 回落ちた", asks: [{ at: "2026-01-02T23:41:00.000Z", by: "butler" }] }] }])],
      edge: [list([])],
    },
  }),
  // 計画に無い自分の Issue / チケット（#2275）。持ち主本人だけが読める。5 分以内に読んだ結果があればそれを返し、無ければ nd ランタイムに読むよう頼んで reading を返す。
  // フロントは reading が false になるまで読み直す。refresh は「更新」で、覚えた結果を使わずに頼み直す（結果を待つ間は付けない）。
  // authored は、自分が担当のものの代わりに、自分が起票し自分が担当でないものを読む印（#3063）。読めない理由は、断らずに problem で返す
  readOwn("session_own_issues.get", ["F31"], {
    item: z.strictObject({ ...TARGET, authored: ownIssuesAuthored, refresh: z.literal(true).optional() }),
    result: okItem(ownIssues),
    targetId: "session_id",
    reasons: [TEAM_NOT_ENABLED, TRANSFERRING],
    examples: { normal: [one(OWN_ISSUES)], edge: [one({ ...OWN_ISSUES, reading: true, read_at: null, repositories: [], issues: [] }), one({ ...OWN_ISSUES, problem: "not_linked", read_at: null, repositories: [], issues: [] })] },
  }),
  // 自分のマシンの 1 つのセッションの、実行の会話 1 つの会話ログを、古い順に 50 チャンクか本文の合計 4 MB の早い方まで返す。cursor は前のページの next_cursor。
  // 人が読むと、nd ランタイムにその会話ログの続きを送るよう頼む（開いた会話だけを届ける）。届いていなければ空の一覧。
  // 入力・停止の操作は無い（読むだけ）。手元の会話の行を作らないので、セッションの一覧・検索・通知・承認待ちには出ない
  readTalk("run_talk_messages.list", ["F31"], {
    item: z.strictObject({ machine_id: idOf("mch"), session_id: idOf("ses"), talk: talkId, limit: z.int().min(1).max(RUN_TALK_MESSAGES_PAGE_MAX).optional(), cursor: z.string().regex(/^\d{1,16}$/).optional() }),
    result: okList(runTalkMessage),
    examples: {
      normal: [list([{ offset: 0, length: 4, received_at: "2026-01-02T23:59:00.000Z", body: "eyJ9" }])],
      edge: [list([])],
    },
  }),
  // 持ち主の引継ぎ文書の写しを、プロジェクトとリポジトリで絞って、最後に書いた時刻の新しい順に返す。本文は返さない
  readHandoffs("session_handoffs.list", ["F30"], {
    item: z.strictObject({ project_id: idOf("prj"), repository: githubRepo }),
    result: okList(sessionHandoff),
    rowId: "session_id",
    examples: { normal: [list(HANDOFFS)], edge: [list([])] },
  }),
  human("session_containers.create", ["F30"], "session_containers.list", IDEMPOTENT, {
    fields: CREATE_FIELDS,
    item: itemWith(CREATE_FIELDS, { project_id: idOf("prj"), idempotency_key: uuidValue }),
    sameTarget: "item",
    result,
    // handoff_not_found: 選んだ引継ぎ文書の写しが無いか、持ち主・プロジェクト・リポジトリが違う。runtime_outdated: 続きから始めるマシンの nd ランタイムが引継ぎ文書を扱えない
    reasons: [...START_REASONS, CONTAINERS_FULL, { code: "handoff_not_found", status: 409, when: "always", ground: "corruption" }, RUNTIME_TOO_OLD, FEATURE_DISABLED],
    after: [{ read: "session_containers.list", target: "result.item.session_id" }],
    examples: { normal: CREATED.map((c) => one({ session_id: c.session_id, state: c.state })), edge: [] },
  }),
  human("session_containers.stop", ["F30"], "session_containers.list", {}, {
    fields: STOP_FIELDS,
    item: itemWith(STOP_FIELDS, TARGET),
    sameTarget: ["session_id"],
    result,
    examples: { normal: [target(1, "stopping")], edge: [] },
  }),
  human("session_containers.resume", ["F30"], "session_containers.list", {}, {
    fields: RESUME_FIELDS,
    item: itemWith(RESUME_FIELDS, TARGET),
    sameTarget: ["session_id"],
    result,
    // session_containers_full・carry_missing・carry_not_for_machine・feature_disabled: 移す先の PC を選んだときだけ
    reasons: [...START_REASONS, WORK_REMOVED, RUNTIME_TOO_OLD, CONTAINERS_FULL, CARRY_MISSING, CARRY_NOT_FOR_MACHINE, FEATURE_DISABLED],
    examples: { normal: [target(4, "resuming")], edge: [] },
  }),
  // 停止の指示を残し、止まった知らせを受けたら、今渡している組のまま再開を指示する。動いているセッションだけが受ける。止める前に再開と同じ照らしを通す
  human("session_containers.restart", ["F30"], "session_containers.list", {}, {
    fields: STOP_FIELDS,
    item: itemWith(STOP_FIELDS, TARGET),
    sameTarget: ["session_id"],
    result,
    reasons: [...START_REASONS, RUNTIME_TOO_OLD],
    examples: { normal: [target(1, "stopping")], edge: [] },
  }),
  // 一時停止（docs/nd-factory/session-pause.md）。動いているセッションだけが受け、支度をせずに凍らせる。フィーチャートグル session_pause が Off の間は 404 feature_disabled、
  // 機能 pause を知らせない nd ランタイムのマシンには 409 runtime_outdated で断る。一時停止中の停止・削除・再起動は、それぞれの操作が受ける
  human("session_containers.pause", ["F30"], "session_containers.list", missionClosed("/sessions"), {
    item: z.strictObject(TARGET),
    sameTarget: ["session_id"],
    result,
    reasons: [RUNTIME_TOO_OLD, FEATURE_DISABLED],
    examples: { normal: [target(1, "pausing")], edge: [] },
  }),
  // 一時停止中のセッションを、凍った所から続ける。停止中のセッションの再開（resume）とは別の操作
  human("session_containers.unpause", ["F30"], "session_containers.list", missionClosed("/sessions"), {
    item: z.strictObject(TARGET),
    sameTarget: ["session_id"],
    result,
    reasons: [RUNTIME_TOO_OLD, FEATURE_DISABLED],
    examples: { normal: [target(12, "unpausing")], edge: [] },
  }),
  // 名前（タイトル）を変える。マシンへの指示を残さないので、止めたセッションとマシンがつながっていないセッションも変えられる。削除の途中は断る
  human("session_containers.rename", ["F30"], "session_containers.list", {}, {
    fields: RENAME_FIELDS,
    item: itemWith(RENAME_FIELDS, TARGET),
    sameTarget: ["session_id"],
    result,
    examples: { normal: [target(1, "running")], edge: [target(4, "stopped")] },
  }),
  // 保存していないものが見つかると、消さずに list の unsaved で知らせる。人が確かめた unsaved を confirmed に渡すと消す。
  // 別の PC へ移したセッションの元の PC の行は、移した先が受け取り終えるまで（list の carry_settled が false の間）state_mismatch で断る
  human("session_containers.delete", ["F30"], "session_containers.list", missionClosed("/sessions", "per_item"), {
    fields: DELETE_FIELDS,
    item: itemWith(DELETE_FIELDS, TARGET),
    sameTarget: ["session_id"],
    result,
    examples: { normal: [target(4, "deleting")], edge: [] },
  }),
  // 止まった実行の続きを、止まった工程から流す。動いているセッションだけが受ける。結果は list の continued_run で知らせる
  humanRun("session_runs.continue", ["F31"], "session_containers.list", {}, {
    item: RUN_ITEM,
    sameTarget: ["session_id", "issue"],
    result,
    reasons: [...START_REASONS, RUNTIME_TOO_OLD, SESSION_PAUSED],
    examples: { normal: [target(1, "running")], edge: [] },
  }),
  // 実行の記録・Issue・PR は変えない。同じ実行がもう一度動いて止まれば、また出る
  humanRun("session_runs.dismiss", ["F31"], "session_containers.list", {}, {
    item: RUN_ITEM,
    sameTarget: ["session_id", "issue"],
    result,
    examples: { normal: [target(1, "running")], edge: [] },
  }),
  // 実行の記録・Issue・PR は変えない。フロントが見せたものと違う理由で止まれば、また出る
  humanItem("session_queue_items.dismiss", ["F31"], "session_containers.list", {}, {
    item: QUEUE_ITEM,
    sameTarget: ["session_id", "repo", "name"],
    result,
    examples: { normal: [target(1, "running")], edge: [] },
  }),
  // 順番待ちの並び順を変える。動いているセッションで、マシンがつながっていて、最後に届いたキューの NDF が並び順を受けるときだけ受ける。
  // names が最後に届いたキューのそのリポジトリの順番待ちの項目とそろわなければ（フロントが見せた後に変わった）state_mismatch。結果は list の queue_order で知らせる
  humanOrder("session_queue_order.update", ["F31"], "session_containers.list", {}, {
    item: ORDER_ITEM,
    sameTarget: ["session_id", "repo"],
    result: ordered,
    reasons: [UNAVAILABLE, ORDER_UNAVAILABLE, RUNTIME_TOO_OLD],
    examples: { normal: [one({ session_id: container(1, {}).session_id, order_id: uuid(0x0d01) })], edge: [] },
  }),
  // 計画に無い自分の Issue / チケットを計画に入れる（計画から外したリポジトリでは、その 1 件だけ実行する。#2275）。同じ Issue の待っている頼みがあれば、同じ ID を返す。
  // before が最後に届いたキューのそのリポジトリの順番待ちに無ければ state_mismatch。結果は list の queue_adds で知らせる
  humanAdd("session_queue_issues.add", ["F31"], "session_containers.list", IDEMPOTENT, {
    item: ADD_ITEM,
    sameTarget: ["session_id", "github", "number"],
    result: added,
    // github_not_linked: 本人が GitHub のアカウントをつないでいない。queue_adds_full: 結果を待つ頼みが上限に達している。order_unavailable: 位置を決めたのに、NDF が並び順を受けない
    reasons: [UNAVAILABLE, ORDER_UNAVAILABLE, REPO_NOT_IN_PROJECT, RUNTIME_TOO_OLD, TEAM_NOT_ENABLED, TRANSFERRING, { code: "github_not_linked", status: 409, when: "always", ground: "wait" }, { code: "queue_adds_full", status: 409, when: "always", ground: "wait" }],
    examples: { normal: [one({ session_id: container(1, {}).session_id, add_id: uuid(0x0d02) })], edge: [] },
  }),
  // 会話の量の上限の延長の待ちに答える。答えは待ちに 1 つだけで、先に届いた方が通る。同じ答えの 2 回目は、受けたものとして返す。
  // 結果は list の context_extension.result で知らせる。wait_id が今の待ちと違うか、セッションが動いていなければ state_mismatch
  humanExtension("session_context_extensions.answer", ["F30"], "session_containers.list", { auditKeys: ["machine_id", "session_id"] }, {
    item: z.strictObject({ ...TARGET, wait_id: contextExtensionWait.shape.wait_id, answer: contextExtensionAnswer }),
    sameTarget: ["session_id"],
    result: okItem(z.strictObject({ session_id: idOf("ses"), wait_id: contextExtensionWait.shape.wait_id, answer: contextExtensionAnswer })),
    reasons: [FEATURE_DISABLED, { code: "extension_expired", status: 409, when: "always", ground: "corruption" }, { code: "extension_answered", status: 409, when: "always", ground: "corruption" }],
    examples: { normal: [one({ session_id: container(8, {}).session_id, wait_id: WAIT.wait_id, answer: "extend" })], edge: [] },
  }),
  // テーマの相談を始める。テーマごとに 1 つで、どのマシンかにあれば、それを再開して返す（machine_id・folder は、新しく作るときだけ使う）。
  // web は前の版のフロントが送る値で、受けても使わない（Web はいつも使える）。
  // folder は、theme.md がまだ無いテーマで、AI が theme.md の案を置くフォルダ（「テーマにする」「新しく考えはじめる」）。
  // materials は「材料を足す」で選んだプロジェクト（#820）。今の自分に見えるプロジェクトだけを選べ、見えないものと仕事のリポジトリは、無いときと同じに 404 で断る。
  // 止まった相談を再開するときは、選び直した値に置き換える（省くと前の値のまま）。
  // theme_id を省くと、「新しいセッション」のミッションのセッションを、いつも新しく始める（1 人がいくつでも持てる。テーマの ID は新しく付ける）。
  // name はセッションの名前で、新しく作るときだけ使う（決めなければ、リポジトリの名前と始めた時刻）。
  // connector_team_id は、ミッションのセッションがコネクタに使うチームで、始めた後は変えられない。省くと「なし」。席の無いチームは、無いチームと同じに 404 で断る。
  // テーマの相談（theme_id を指したもの）では受けず、409 state_mismatch で断る。フィーチャートグル connectors が Off の間は、指定すると 404 feature_disabled で断る
  humanConsult("consultations.create", ["F43"], "session_containers.list", IDEMPOTENT, {
    item: z.strictObject({ project_id: idOf("prj"), theme_id: idOf("thm").optional(), name: sessionName.optional(), machine_id: idOf("mch"), web: z.boolean().optional(), folder: repoDirectory.optional(), materials: z.array(idOf("prj")).max(CONSULTATION_MATERIALS_MAX).optional(), account_group: accountGroup, connector_team_id: idOf("team").optional(), idempotency_key: uuidValue }),
    sameTarget: "item",
    result,
    reasons: [...START_REASONS, { code: "session_containers_full", status: 409, when: "always", ground: "capacity" }, RUNTIME_TOO_OLD, { code: "version_not_found", status: 409, when: "always", ground: "corruption" }, FEATURE_DISABLED],
    examples: { normal: [target(5, "preparing")], edge: [] },
  }),
  // 人が差分を見て確かめたコミットだけを push する。結果は list の consultation.push で知らせる。
  // diff_changed は、最後に届いた差分のコミットが commit と違う（読み直しを求める）。diff_behind は、GitHub のブランチが差分の元より先へ進んだ（取り込んで作り直す）。
  // diff_incomplete は、差分が大きすぎてフロントに全部を出せていない
  humanConsult("consultations.push", ["F43"], "session_containers.list", missionClosed("/"), {
    item: z.strictObject({ ...TARGET, commit: commitSha }),
    sameTarget: ["session_id"],
    result,
    reasons: [...START_REASONS, RUNTIME_TOO_OLD, { code: "diff_changed", status: 409, when: "always", ground: "irreversible" }, { code: "diff_behind", status: 409, when: "always", ground: "corruption" }, { code: "diff_incomplete", status: 409, when: "always", ground: "irreversible" }],
    examples: { normal: [target(5, "running")], edge: [] },
  }),
  // 人が読んだ文を、既存のプロジェクトの Issue にする。結果は list の consultation.handover で知らせる。動いている相談だけが受ける。
  // read は、人が「読みました」に印を付けたときの送信先・公開の範囲・文の要約値（packages/core の handoverDigest）。今の値と違えば read_changed。
  // visibility_changed は、送信先の公開の範囲が private と違う（読んだときから変わった）。handover_blocked は、仕事のリポジトリの名前・URL・テーマの ID・パスか、
  // 秘密の形の文字がある。repository_is_work は、送信先が仕事のリポジトリ。応答が無くても二重に作らないよう、同じ文は nd ランタイムへ 1 回だけ渡す
  humanHand("consultations.hand", ["F43"], "session_containers.list", { ...IDEMPOTENT, ...missionClosed("/") }, {
    item: z.strictObject({ ...TARGET, project_id: idOf("prj"), repository: githubRepo, private: z.boolean(), texts: handoverTexts, read: z.string().regex(/^[0-9a-f]{64}$/), idempotency_key: uuidValue }),
    sameTarget: "item",
    result,
    reasons: [
      REPO_NOT_IN_PROJECT,
      RUNTIME_TOO_OLD,
      { code: "read_changed", status: 409, when: "always", ground: "irreversible" },
      { code: "visibility_changed", status: 409, when: "always", ground: "visibility" },
      { code: "handover_blocked", status: 409, when: "always", ground: "visibility" },
      { code: "repository_is_work", status: 409, when: "always", ground: "visibility" },
      { code: "mvv_prerequisite_missing", status: 409, when: "always", ground: "corruption" },
    ],
    examples: { normal: [target(5, "running")], edge: [] },
  }),
  // 相談 1 つの、push していない差分。無ければ空の一覧。本人だけが読め、仕事のリポジトリを名指しで選んでいない委任には空を返す（I36）
  readDiff("consultation_diffs.list", ["F43"], {
    item: z.strictObject(TARGET),
    result: okList(consultationDiffView),
    rowId: "session_id",
    examples: { normal: [list([DIFF])], edge: [list([]), list([{ ...DIFF, behind: true }]), list([{ ...DIFF, complete: false, files: [] }])] },
  }),
  // 動いているセッションのエディターを開く。持ち主本人だけで、委任は 403、ほかの人とほかの人のマシンは 404。持ち主がセッションのチームに今も席を持ち、
  // そのチームをこのマシンで使用することも確かめる。動いていないセッションは state_mismatch。
  // 移動済みのセッションだけは、フィーチャートグル session_move が On なら、引き継がなかったものの一覧だけに答える接続を開ける。冪等キーを持たない（応答のチケットを残さない）
  humanEditor("session_editors.open", ["F30"], "session_containers.list", missionClosed("/sessions", "per_item"), {
    item: z.strictObject(TARGET),
    sameTarget: ["session_id"],
    result: okItem(editorOpened),
    reasons: EDITOR_REASONS,
    examples: {
      normal: [one({ editor_id: EDITOR, session_id: container(1, {}).session_id, relay_url: RELAY_URL, ticket: EXAMPLE_TICKET, ticket_expires_at: "2026-01-02T23:59:00.000Z" })],
      edge: [],
    },
  }),
  // エディターを閉じ、中継の両方の接続を切る。もう閉じたエディターも、同じ結果を返す
  humanEditor("session_editors.close", ["F30"], "session_containers.list", missionClosed("/sessions", "per_item"), {
    item: z.strictObject({ ...TARGET, editor_id: idOf("edt") }),
    sameTarget: ["editor_id"],
    result: okItem(z.strictObject({ editor_id: idOf("edt") })),
    examples: { normal: [one({ editor_id: EDITOR })], edge: [] },
  }),
  // フロントがパネルを開いている間、結んだ接続の期限を今から 15 分へ延ばす（10 分ごとに呼ぶ）。持ち主本人だけで、ほかの人とほかの人のマシンは 404。
  // もう閉じたか期限を過ぎたエディターは editor_closed（延ばさない。フロントは開き直す）
  humanEditor("session_editors.extend", ["F30"], "session_containers.list", missionClosed("/sessions", "per_item"), {
    item: z.strictObject({ ...TARGET, editor_id: idOf("edt") }),
    sameTarget: ["editor_id"],
    result: okItem(z.strictObject({ editor_id: idOf("edt"), link_expires_at: at })),
    reasons: [{ code: "editor_closed", status: 409, when: "always", ground: "corruption" }],
    examples: { normal: [one({ editor_id: EDITOR, link_expires_at: "2026-01-03T00:15:00.000Z" })], edge: [] },
  }),
  // ターミナルを開くか、terminal_id を渡して続きから使う。nd ランタイムへ、その ID を開いてよいと渡す。持ち主本人のログインだけで、委任とミッションの証明は 403。
  // editor_id は、このブラウザーが今つないでいる中継（エディターと同じ 1 本）。渡した中継が生きていれば link は null、無いか期限を過ぎていれば新しい中継のチケットを返す。
  // 冪等キーを持たない（応答のチケットを残さない）。入力と出力は、この操作にも操作の記録にも載らない
  humanTerminal("session_terminals.open", ["F30"], "session_containers.list", { ...TERMINAL_AUDIT, ...missionClosed("/sessions") }, {
    item: z.strictObject({ ...TARGET, terminal_id: idOf("trm").optional(), editor_id: idOf("edt").optional() }),
    sameTarget: ["session_id"],
    result: okItem(z.strictObject({ terminal_id: idOf("trm"), session_id: idOf("ses"), link: editorOpened.omit({ session_id: true }).nullable() })),
    reasons: [
      FEATURE_DISABLED,
      TERMINAL_NOT_OWNER,
      { code: "session_not_running", status: 409, when: "always", ground: "wait" },
      { code: "machine_offline", status: 409, when: "always", ground: "wait" },
      RUNTIME_TOO_OLD,
      { code: "terminal_limit", status: 409, when: "always", ground: "capacity" },
      TERMINAL_CLOSED,
      { code: "editors_unavailable", status: 409, when: "always", ground: "off" },
      TEAM_NOT_ENABLED,
      REPO_NOT_IN_PROJECT,
    ],
    examples: {
      normal: [one({ terminal_id: TERMINAL, session_id: container(1, {}).session_id, link: { editor_id: EDITOR, relay_url: RELAY_URL, ticket: EXAMPLE_TICKET, ticket_expires_at: "2026-01-02T23:59:00.000Z" } })],
      edge: [one({ terminal_id: TERMINAL, session_id: container(1, {}).session_id, link: null })],
    },
  }),
  // ターミナルを閉じ、nd ランタイムにシェルと子のプロセスを終えさせる。中継は切らない（同じ 1 本をエディターとほかのターミナルが使う。どれも閉じたら session_editors.close で切る）
  humanTerminal("session_terminals.close", ["F30"], "session_containers.list", { ...TERMINAL_AUDIT, ...missionClosed("/sessions") }, {
    item: z.strictObject({ ...TARGET, terminal_id: idOf("trm") }),
    sameTarget: ["terminal_id"],
    result: okItem(z.strictObject({ terminal_id: idOf("trm") })),
    reasons: [TERMINAL_NOT_OWNER, TERMINAL_CLOSED],
    examples: { normal: [one({ terminal_id: TERMINAL })], edge: [] },
  }),
] as const;
