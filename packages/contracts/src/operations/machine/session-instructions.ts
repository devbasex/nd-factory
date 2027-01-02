import { z } from "zod";
import { docPaths } from "../../document-outline.ts";
import { idOf } from "../../ids.ts";
import { branchName, consultation, CONSULTATION_MATERIALS_MAX, dockerProblem, failedProblem, HANDOVER_ISSUES_MAX, handoverTexts, issueUrl, projectImageProblem, QUEUE_ITEMS_MAX, QUEUE_RUNS_MAX, queueItem, queueRun, repositoryFacts, SESSION_CONTAINERS_MAX, sessionInstructionKind, sessionProblem, sessionStep, stopLeft, unsavedWork } from "../../rows/local.ts";
import { localEnvName } from "../../rows/local/local-envs.ts";
import { TERMINALS_PER_SESSION } from "../../rows/local/session-terminals.ts";
import { restCount } from "../../rows/common.ts";
import { commitSha, conversationLanguage, githubRepo } from "../../values.ts";
import { ownedBy, PERIODIC } from "../marks.ts";
import { BROWSER_CONNECTIONS_MAX, browserConnectionInstruction } from "./browser-connections.ts";
import { batchItemResult, containerIdent, EDITOR_TICKET_PATTERN, requestIntervalSeconds } from "./shared.ts";

const { self } = ownedBy("#617");

export const SESSION_INSTRUCTIONS_OPERATIONS = [
  self("machine", "machine.session_instructions.list", "write", PERIODIC),
  self("machine", "machine.session_reports.create", "write", PERIODIC),
] as const;

// ---- セッションのコンテナの指示と知らせ（session-containers.md の「セッションのコンテナ」） ----

// セッションのコンテナに、要るときだけ入れるクラウドの CLI
export const sessionCli = z.enum(["aws", "gcloud"]);
export type SessionCli = z.infer<typeof sessionCli>;
// クラウドの CLI を入れる手順（nd ランタイムの session/clis.sh）の段の名前。会話の知らせと nd ランタイムのログにも、この名前のまま出す
export const cliStep = z.enum(["version_lookup", "download", "signature_download", "key_download", "signature_verify", "checksum_download", "checksum_verify", "extract", "update_check_off", "place", "launch"]);
// 入れられなかったクラウドの CLI の、失敗した段と終了コード
export const cliFailure = z.strictObject({ cli: sessionCli, step: cliStep, exit_code: z.int() });
export type CliFailure = z.infer<typeof cliFailure>;
// 渡すと、その設定を読むクラウドの CLI が要るシークレットの名前（docs/nd-factory/detail/secrets.md の「AWS と Google Cloud」）
const CLI_OF_SECRET: Readonly<Partial<Record<string, SessionCli>>> = { AWS_CONFIG_FILE: "aws", GOOGLE_APPLICATION_CREDENTIALS: "gcloud" };
/** シークレットの名前の並びを渡すのに要るクラウドの CLI。並びは sessionCli の順で、要らなければ空 */
export const clisOfSecretNames = (names: readonly string[]): SessionCli[] => sessionCli.options.filter((cli) => names.some((name) => Object.hasOwn(CLI_OF_SECRET, name) && CLI_OF_SECRET[name] === cli));

// 相談の材料のプロジェクト 1 つ（docs/nd-factory/detail/work-repository.md の「材料を足す」）。nd ランタイムが、リポジトリから Issue・文書・MVV を読んで写しを作る。
// repositories は登録したリポジトリで主を先に置き、branch と doc_paths は文書ビューアと同じ版と置き場（branch が null なら既定のブランチ）。
// progress は、持ち主のマシンのそのプロジェクトのセッションのキューと実行（フロントの進捗と同じ値。工程の細目は載せない）。
// repositories_rest と progress の rest は、上限のために載せなかった数で、収まれば無い（#3687）
export const consultationMaterial = z.strictObject({
  project_id: idOf("prj"),
  name: z.string().min(1).max(100),
  repositories: z.array(z.strictObject({ github_repo: githubRepo, primary: z.boolean(), branch: branchName.nullable(), doc_paths: docPaths })).min(1).max(100),
  repositories_rest: restCount,
  progress: z.strictObject({ items: z.array(queueItem).max(QUEUE_ITEMS_MAX), runs: z.array(queueRun).max(QUEUE_RUNS_MAX), rest: z.strictObject({ items: restCount, runs: restCount }).optional() }),
});
export type ConsultationMaterial = z.infer<typeof consultationMaterial>;
// teams は、使用するチームを判定できる nd ランタイムだけが付ける。付けない前の版には、使用するチームの外の start を返さず、team_id と enabled_team_ids も載せない
// consultations は、相談のセッションを扱える nd ランタイムだけが付ける。付けない前の版は GitHub のログインを渡して始めるので、相談の start と push を返さず、consultation と commit も載せない
// secrets は、シークレットを受け取れる nd ランタイムだけが付ける。付けない前の版には、渡すシークレットのある start を返さず、失敗にして更新を案内する
// runs は、止まった実行の続きを流せる nd ランタイムだけが付ける。付けない前の版には run を返さない
// clis は、クラウドの CLI を入れられる nd ランタイムだけが付ける。付けない前の版には clis を載せず、CLI の無いまま始めさせる
// cloud_tokens は、クラウドの 1 時間の証明を受け取って入れ替えられる nd ランタイムだけが付ける。付けない前の版には cloud_tokens を載せず、連携を渡さない
// handoffs は、引継ぎ文書を受け取って置ける nd ランタイムだけが付ける。付けない前の版には handoff を載せない
// languages は、対話の言語を Claude Code へ渡せる nd ランタイムだけが付ける。付けない前の版には language を載せない
// editors は、セッションのエディターの中継へつなげる nd ランタイムだけが付ける。付けない前の版には editors を載せない
// browsers は、手元の Chrome への接続の中継へつなげる nd ランタイムだけが付ける。付けない前の版には browsers を載せない
// terminals は、ターミナルパネルの指示（下の sessionTerminalInstruction）を読める nd ランタイムだけが付ける。付けない前の版には terminals を載せない
// machine_statuses は、「ステータス」パネルの中継へつなげる nd ランタイムだけが付ける。付けない前の版には machine_statuses を載せない
// materials は、相談の材料の写しを作れる nd ランタイムだけが付ける。付けない前の版には materials を載せない
// handovers は、既存のプロジェクトへ Issue を渡せる nd ランタイムだけが付ける。付けない前の版には hand を返さない
// forces は、強制で止められる nd ランタイムだけが付ける。付けない前の版には force を載せず、区切ってから止めさせる
export const sessionInstructionsRequest = z.strictObject({ forces: z.literal(true).optional(),  materials: z.literal(true).optional(), teams: z.literal(true).optional(), consultations: z.literal(true).optional(), secrets: z.literal(true).optional(), runs: z.literal(true).optional(), clis: z.literal(true).optional(), cloud_tokens: z.literal(true).optional(), handoffs: z.literal(true).optional(), languages: z.literal(true).optional(), editors: z.literal(true).optional(), browsers: z.literal(true).optional(), handovers: z.literal(true).optional(), terminals: z.literal(true).optional(), machine_statuses: z.literal(true).optional() });
// pause と unpause（一時停止と、そこからの再開）は、機能 pause を知らせた版にだけ返す
// まだ終えていない指示を、終えたと知らせるまで同じ形で返す。start は、始めるときと再開するときの両方。
// confirmed は、人が失うと確かめた中身（delete のときだけ。確かめていなければ null）。consultation は相談のセッションの印、commit は人が確かめた、push するコミット（push のときだけ）。
// consultation.web は、これを必ず読む前の版の nd ランタイムのために、いつも true を載せる。今の版は読まない。
// base は、人が読んだ差分の元のコミット（push のときだけ。空のリポジトリなら null）。GitHub のブランチの先端がこれと違えば push しない。consultation_diff を知らせた版にだけ載せる。
// secrets は、受け取るシークレットがある start と、アカウントのシークレットをすべて受け取るミッションのセッションの start にだけ付く（テーマの相談には付かない）。issue は、続きを流す Issue の番号（run のときだけ）。
// clis は、渡すシークレットに AWS か Google Cloud の設定がある start にだけ付く。
// cloud_tokens は、クラウドの 1 時間の証明を渡すと決めた start にだけ付く（docs/nd-factory/detail/secrets.md の「渡し方」）。
// handoff は、「前のセッションから続ける」で始めた start にだけ付く。段階 handoff で machine.session_handoffs.get から文書を受け取って置く（session-handoffs.md の「置く決まり」）。
// language は、持ち主の対話の言語（選んでいなければフロントの表示の言語）で、start にだけ付く（session-claude.md の「対話の言語」）。
// carry は、別の PC から移す準備の途中の start にだけ付く。再開用のコピーを受け取り、作業場所を作り直して戻してから起こす（session-move.md の「移した先での戻し方」）。起こしてよいと確かめた後の start には付かない。
// force は、強制再起動・強制停止・強制削除の stop と delete にだけ付く。区切りを待たず、会話の ID と止めた実行の番号だけを残して止める（session-restarts.md の「止める前の支度と強制」）。
// restart は、再起動の途中の stop にだけ付く。すぐ再開するので、最後のセッションでもローカル検証環境を止めない。機能 local_environment を知らせた版にだけ載せる。
// handover は、人が読んだ文と送信先と、そのときの公開の範囲（hand のときだけ）。同じ指示は 1 回だけ返し、返した後は texts をサーバーに残さない（work-repository.md の「既存のプロジェクトへ伝える」）
export const handoverInstruction = z.strictObject({ repository: githubRepo, private: z.boolean(), texts: handoverTexts });
export type HandoverInstruction = z.infer<typeof handoverInstruction>;
// context_extension は、会話の量の上限の延長に答えられると NDF へ名乗る start にだけ付く（docs/nd-factory/context-extension.md）。機能 context_extension を知らせた版にだけ載せる。
// materials は、相談の start にだけ付く、人が選んだプロジェクトのうち持ち主に今も見えるもの（work-repository.md の「材料を足す」）。consultation には選んだ ID を載せない
export const sessionInstruction = z.strictObject({ materials: z.array(consultationMaterial).max(CONSULTATION_MATERIALS_MAX).optional(), ...containerIdent, kind: sessionInstructionKind, repository: githubRepo, branch: branchName.nullable(), confirmed: unsavedWork.nullable(), team_id: idOf("team").optional(), consultation: consultation.optional(), commit: commitSha.optional(), base: commitSha.nullable().optional(), secrets: z.literal(true).optional(), clis: z.array(sessionCli).min(1).max(sessionCli.options.length).optional(), cloud_tokens: z.literal(true).optional(), handoff: z.literal(true).optional(), issue: z.int().min(1).optional(), language: conversationLanguage.optional(), handover: handoverInstruction.optional(), force: z.literal(true).optional(), context_extension: z.literal(true).optional(), carry: z.literal(true).optional(), restart: z.literal(true).optional() });
export type SessionInstruction = z.infer<typeof sessionInstruction>;
// 開いたセッションのエディター 1 つへ、nd ランタイムがつなぐための値（docs/nd-factory/detail/session-editor.md の「開くまでの流れ」）。
// ticket は nd ランタイム用の接続チケットで、渡すのは 1 回だけ（サーバーは SHA-256 の要約値だけを持ち、60 秒で切れる）。ヘッダー nd-editor-ticket に載せて relay_url へつなぐ。
// repository は、ファイルを開くセッションのリポジトリ。carry_only は移動済みのセッションの接続で、引き継がなかったものの一覧だけに答え、ファイルの操作には答えない
export const sessionEditorInstruction = z.strictObject({ session_id: idOf("ses"), editor_id: idOf("edt"), repository: githubRepo, relay_url: z.url({ protocol: /^wss$/ }), ticket: z.string().regex(EDITOR_TICKET_PATTERN), carry_only: z.literal(true).optional() });
export type SessionEditorInstruction = z.infer<typeof sessionEditorInstruction>;
// 「ステータス」パネルの中継 1 本へ、nd ランタイムがつなぐための値（docs/nd-factory/detail/machine-status.md）。チケットの扱いはエディターと同じで、セッションに付かない
export const machineStatusInstruction = z.strictObject({ editor_id: idOf("edt"), relay_url: z.url({ protocol: /^wss$/ }), ticket: z.string().regex(EDITOR_TICKET_PATTERN) });
export type MachineStatusInstruction = z.infer<typeof machineStatusInstruction>;
// ターミナルパネルのターミナル 1 つを、開いてよい（open）か、すぐ終えるか（close）。nd ランタイムは、open を受けた ID だけを開く（docs/nd-factory/terminal-panel.md の「API の操作」）。
// close は、nd ランタイムがその ID を持たないとハートビートで知らせるまで、受け取りのたびに載せる
export const sessionTerminalInstruction = z.strictObject({ session_id: idOf("ses"), terminal_id: idOf("trm"), action: z.enum(["open", "close"]) });
export type SessionTerminalInstruction = z.infer<typeof sessionTerminalInstruction>;
// 1 回の応答で渡すエディターの数の上限
export const SESSION_EDITORS_MAX = 16;
// 1 回の応答で渡す「ステータス」パネルの中継の数の上限
export const MACHINE_STATUS_LINKS_MAX = 16;
// 1 回の応答で渡すターミナルの指示の数の上限（エディターの数 × セッションごとの 8 つ）
export const SESSION_TERMINALS_MAX = SESSION_EDITORS_MAX * TERMINALS_PER_SESSION;
// enabled_team_ids は、指示に出るチームのうち、持ち主が今席を持ち、このマシンで使用するもの。editors と terminals と browsers と machine_statuses は、要求に同じ名前を付けた nd ランタイムにだけ載せる
export const sessionInstructionsResponse = z.strictObject({ instructions: z.array(sessionInstruction).max(SESSION_CONTAINERS_MAX), enabled_team_ids: z.array(idOf("team")).max(SESSION_CONTAINERS_MAX).optional(), editors: z.array(sessionEditorInstruction).max(SESSION_EDITORS_MAX).optional(), terminals: z.array(sessionTerminalInstruction).max(SESSION_TERMINALS_MAX).optional(), browsers: z.array(browserConnectionInstruction).max(BROWSER_CONNECTIONS_MAX).optional(), machine_statuses: z.array(machineStatusInstruction).max(MACHINE_STATUS_LINKS_MAX).optional(), request_interval_seconds: requestIntervalSeconds });

// step は段階が進んだこと、それ以外は指示が終わったこと。unsaved は、確認の要る中身が見つかり、消さなかった（state は今のコンテナの状態）
// paused は一時停止の終わりで、一時停止からの再開の終わりは running（ほかの項目は付けない）。一時停止と、そこからの再開の失敗は failed（step は container）で知らせる
export const sessionReport = z.discriminatedUnion("kind", [
  z.strictObject({ ...containerIdent, kind: z.literal("step"), step: sessionStep }),
  // repository は、クローンして確かめた値。知らせない前の版の nd ランタイムは付けない。live_secrets は、後から渡した値をシェルが始まるたびに読む仕組みを置けたこと。
  // project_image は、プロジェクトのイメージを用意できず、共通のイメージで始めた理由（project-images.md の「組み立ての失敗」）。用意できたか Dockerfile が無ければ付けない。
  // docker_problem は、ミッションのセッションでサイドカーを起こせず、Docker の無いまま始めた理由
  z.strictObject({ ...containerIdent, kind: z.literal("running"), repository: repositoryFacts.optional(), live_secrets: z.literal(true).optional(), project_image: projectImageProblem.optional(), docker_problem: dockerProblem.optional() }),
  // 動いているセッションへ後から渡した組（版 revision）を、コンテナの置き場へ置けた（secrets.md の「届ける道」）。指示とは別に、動いている間に送る。
  // missing_clis は、組を使うのに要るのに入れられなかったクラウドの CLI（secrets.md の「クラウドの CLI」）。どれも入ったか要らなければ付けない。
  // cli_failures は、そのうち失敗した段が分かるもの。段を読めなかったか、段を知らせない前の版の nd ランタイムなら付けない
  z.strictObject({ ...containerIdent, kind: z.literal("secrets_placed"), revision: z.int().min(1), missing_clis: z.array(sessionCli).min(1).max(sessionCli.options.length).optional(), cli_failures: z.array(cliFailure).min(1).max(sessionCli.options.length).optional() }),
  // unsaved は、止めた後に残っている未保存の変更。無いか、数えない前の版の nd ランタイムなら付けない。
  // left は、止める前の支度で済まなかったもの（push できなかったブランチ・区切れなかった実行）。無いか、支度をしない強制と前の版の nd ランタイムなら付けない
  z.strictObject({ ...containerIdent, kind: z.literal("stopped"), unsaved: unsavedWork.optional(), left: stopLeft.optional(), local_env: localEnvName.optional() }),
  z.strictObject({ ...containerIdent, kind: z.enum(["deleted", "pushed", "run_started", "paused"]) }),
  z.strictObject({ ...containerIdent, kind: z.literal("unsaved"), state: z.enum(["running", "stopped"]), unsaved: unsavedWork }),
  // hand の結果。urls は作った Issue（作った順）、problem は途中で止まった理由で、全部を作れたら null
  z.strictObject({ ...containerIdent, kind: z.literal("handed"), urls: z.array(issueUrl).max(HANDOVER_ISSUES_MAX + 1), problem: sessionProblem.nullable() }),
  z.strictObject({ ...containerIdent, kind: z.literal("failed"), step: sessionStep, problem: failedProblem }),
]);
export type SessionReport = z.infer<typeof sessionReport>;
export const sessionReportsRequest = z.strictObject({ reports: z.array(sessionReport).min(1).max(SESSION_CONTAINERS_MAX) });
// closed は、前の世代の指示か、もう無いセッションの知らせ。何も変えない
export const sessionReportsResponse = z.strictObject({ results: z.array(batchItemResult).max(SESSION_CONTAINERS_MAX), request_interval_seconds: requestIntervalSeconds });
