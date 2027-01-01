import { z } from "zod";
import { cloudName } from "../../cloud-federation.ts";
import { idOf } from "../../ids.ts";
import { PLUGINS_MAX, pluginManifest, pluginName, pluginPath } from "../../plugins.ts";
import { restCount } from "../../rows/common.ts";
import { branchName, SESSION_CONTAINERS_MAX, sessionContainerState, sessionName, sessionNumber } from "../../rows/local.ts";
import { githubUserId } from "../../rows/local/own-issues.ts";
import { secretDescription, secretKind, secretName } from "../../rows/secrets.ts";
import { commitSha, githubRepo } from "../../values.ts";

// セッションのコンテナの `nd-doc` に伝える、共有文書の置き場（docs/nd-factory/shared-documents.md の「置き場をコンテナへ伝える」）。秘密は入らない。
// github_repo は、決めていなければ null。team_id は、置き場を決めるページの URL に使う
export const sharedDocumentPlace = z.object({ web_origin: z.url(), team_id: idOf("team"), project_id: idOf("prj"), github_repo: githubRepo.nullable() });
export type SharedDocumentPlace = z.infer<typeof sharedDocumentPlace>;
export const sessionDocumentPlace = z.object({ session_id: idOf("ses"), place: sharedDocumentPlace });
export type SessionDocumentPlace = z.infer<typeof sessionDocumentPlace>;
// 開発コンテナの `nd-doc` に伝える、プロジェクト 1 つの置き場。repositories は登録したリポジトリの全部で、今いるリポジトリの origin からプロジェクトを選ぶのに使う
export const projectDocumentPlace = sharedDocumentPlace.extend({ repositories: z.array(githubRepo) });
export type ProjectDocumentPlace = z.infer<typeof projectDocumentPlace>;

// セッションのコンテナの中の AI に伝える、短いセッション ID（session-claude.md の「短いセッション ID」）。sessions は、同じ一覧に載せるほかのセッションで、
// 新しい番号から SESSION_NUMBER_ENTRIES_MAX 件まで。name は人が付けた名前で、付けていなければ null。
// sessions_remaining は、上限で切って載せなかった残りの数。切っていないときと、前の版の API の応答には無い
export const SESSION_NUMBER_ENTRIES_MAX = 100;
export const sessionNumberEntry = z.object({ short_id: sessionNumber, name: sessionName.nullable(), repository: githubRepo, branch: branchName.nullable(), state: sessionContainerState });
export type SessionNumberEntry = z.infer<typeof sessionNumberEntry>;
export const sessionNumbers = z.object({ short_id: sessionNumber, sessions: z.array(sessionNumberEntry).max(SESSION_NUMBER_ENTRIES_MAX), sessions_remaining: restCount });
export type SessionNumbers = z.infer<typeof sessionNumbers>;
export const sessionNumbersOf = z.object({ session_id: idOf("ses"), numbers: sessionNumbers });
export type SessionNumbersOf = z.infer<typeof sessionNumbersOf>;

// セッションごとの、会話が始まる前に止まったときに状態と端末の表示を読んでよい相手（docs/nd-factory/stopped-session-reading.md の「読んでよい相手」）。
// 載っていない相手は、理由を分けずに「無い」と扱う
export const readableSession = z.object({ session_id: idOf("ses"), short_id: sessionNumber });
export const readableSessionsOf = z.object({ session_id: idOf("ses"), sessions: z.array(readableSession).max(SESSION_CONTAINERS_MAX) });
export type ReadableSessionsOf = z.infer<typeof readableSessionsOf>;

// セッションのコンテナの中の AI とスクリプトに伝える、プロジェクトの設定の写し（session-claude.md の「プロジェクトの設定の写し」）。秘密の値は入れない。
// repositories は登録したリポジトリの全部で、主（primary）を先に置く。secrets と clouds は、このセッションに渡すと決めたものだけ。
// consultation は相談のセッションか（相談では ndf supervisor の計画へ加えない）。リポジトリの追加には上限が無いので、写しは主から SESSION_PROJECT_REPOSITORIES_MAX 件までにする
export const SESSION_PROJECT_REPOSITORIES_MAX = 100;
// 写しに名前と用途を載せるシークレットの数。ミッションのセッションに渡す数には上限が無いので、写しだけを切る。載らない分も値は渡り、名前は環境変数 ND_SECRET_NAMES にある
export const SESSION_PROJECT_SECRETS_MAX = 200;
// label はシークレットの「ツールの名前 の 何の値か」。文にするのは API で、ツールを足しても nd ランタイムの更新を待たない。ツールの分からないものと、前の版の API の応答には無い
export const sessionProjectSecret = z.object({ name: secretName, kind: secretKind, description: secretDescription.nullable(), label: z.string().min(1).max(200).optional() });
// repositories_remaining と secrets_remaining は、上限で切って写しに載せなかった残りの数。切っていないときと、前の版の API の応答には無い
export const sessionProject = z.object({
  name: z.string().min(1).max(100),
  consultation: z.boolean(),
  repositories: z.array(z.object({ github_repo: githubRepo, primary: z.boolean() })).min(1).max(SESSION_PROJECT_REPOSITORIES_MAX),
  repositories_remaining: restCount,
  secrets: z.array(sessionProjectSecret).max(SESSION_PROJECT_SECRETS_MAX),
  secrets_remaining: restCount,
  clouds: z.array(cloudName).max(cloudName.options.length),
});
export type SessionProject = z.infer<typeof sessionProject>;
export const sessionProjectOf = z.object({ session_id: idOf("ses"), project: sessionProject });
export type SessionProjectOf = z.infer<typeof sessionProjectOf>;

// セッションの Claude Code に渡すプラグインと Skill の一覧（docs/nd-factory/plugins.md の「1 つを置くまで」）。中身は入れず、nd ランタイムが repository の commit_sha から取る
// manifest は、フォルダに plugin.json の無いプラグインに nd ランタイムが作る plugin.json の中身。知らない版の nd ランタイムは読み落とし、そのプラグインだけを置けない
export const sessionPlugin = z.object({ name: pluginName, repository: githubRepo, path: pluginPath, commit_sha: commitSha, manifest: pluginManifest.optional() });
export type SessionPlugin = z.infer<typeof sessionPlugin>;
// plugins_remaining は、plugins を上限で切って載せなかった残りの数。前の版の nd ランタイムは読み落とす
export const sessionPluginsOf = z.object({ session_id: idOf("ses"), plugins: z.array(sessionPlugin).max(PLUGINS_MAX), plugins_remaining: restCount });
export type SessionPluginsOf = z.infer<typeof sessionPluginsOf>;

// セッションごとの、今プロジェクトを割り当てているチームのメンバー（docs/nd-factory/detail/session-claude.md の「チームのメンバーの一覧」）。呼び名とメールアドレスは入れない。
// version はマシンの行の members_version で、マシンごとに数える。members は、渡せる一覧が無ければ（プロジェクトがどのチームにも無いか、持ち主の席がそのチームに無い）null。unlinked は GitHub をつないでいない人数
export const membersVersion = z.int().min(0);
export const sessionMembersOf = z.object({
  session_id: idOf("ses"),
  version: membersVersion,
  members: z.object({ github_user_ids: z.array(githubUserId), unlinked: z.int().min(0) }).nullable(),
});
export type SessionMembersOf = z.infer<typeof sessionMembersOf>;
// nd ランタイムが持つ一覧の版と、確かめ直しの求め（confirm）。版の違うセッションと held に無いセッションの分だけを返し、confirm があれば全部を読み直して返す
export const sessionMembersAsk = z.strictObject({
  held: z.array(z.strictObject({ session_id: idOf("ses"), version: membersVersion })).max(SESSION_CONTAINERS_MAX),
  confirm: z.literal(true).optional(),
});
export type SessionMembersAsk = z.infer<typeof sessionMembersAsk>;
