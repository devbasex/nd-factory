import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type { CloudName } from "@nd-factory/contracts/cloud-federation";
import { type SessionProject, sessionProject } from "@nd-factory/contracts/machine-endpoint";

// セッションのコンテナの中の AI とスクリプトに、nd-factory のフロントで設定したプロジェクトの設定を伝える（docs/nd-factory/detail/session-claude.md の「プロジェクトの設定の写し」）。
// 写しは API がハートビートの応答で渡し、nd ランタイムが root でコンテナへ置く（session-manager/placed-projects.ts）。session.sh はそれを読んでサブリポジトリを取得し、
// ndf supervisor の計画へ加える。hook はそれを読み、要約を会話の文脈（additionalContext）として渡す。秘密の値は写しにも要約にも入らない

/** 写しを置くファイル。短いセッション ID の一覧と同じく、コンテナの中の利用者は書き換えられない */
export const SESSION_PROJECT_FILE = "/opt/nd-session/project.json";
/** リポジトリを取得する場所（session.sh の clone_dir と同じ） */
const WORK = "/work";

/** 置いた写しを読む。無い・読めない・形が違えば null（開発コンテナと、まだ受け取っていないコンテナ） */
export async function readSessionProject(path: string = SESSION_PROJECT_FILE): Promise<SessionProject | null> {
  try {
    return sessionProject.safeParse(JSON.parse(await readFile(path, "utf8"))).data ?? null;
  } catch {
    return null;
  }
}

/** ミッションのセッションか。session.sh の start が置く控え（mission）で見る */
export async function inMissionSession(work: string = WORK): Promise<boolean> {
  return await stat(join(work, ".nd", "mission")).then((file) => file.size > 0, () => false);
}

const CLOUD_LINES: Readonly<Record<CloudName, string>> = {
  aws: "AWS（nd-factory が 1 時間の証明を渡す。--profile を付けなければ、そのまま使える）",
  gcp: "Google Cloud（nd-factory が 1 時間の証明を渡す。gcloud と SDK の両方が、そのまま使える）",
};

/** リポジトリ（owner/name）の、セッションのコンテナの中の clone の場所 */
export const clonePathOf = (githubRepo: string): string => `${WORK}/${githubRepo.slice(githubRepo.indexOf("/") + 1)}`;

const repositoryLine = ({ github_repo, primary }: SessionProject["repositories"][number]): string => `- ${github_repo}（${primary ? "主リポジトリ" : "サブリポジトリ"}。clone の場所は ${clonePathOf(github_repo)}）`;

// 用途の説明が無くても、label（ツールの名前と何の値か）があれば何に使うかが分かる
function secretLine({ name, kind, description, label }: SessionProject["secrets"][number]): string {
  const how = kind === "env" ? "環境変数に値" : "環境変数にファイルのパス";
  if (label === undefined) return `- ${name}（${how}）: ${description ?? "用途の説明は無い"}`;
  return `- ${name}（${label}。${how}）${description === null ? "" : `: ${description}`}`;
}

/** 写しの要約。会話の始まりと、圧縮の後に渡す。ミッションのセッションでは、値を書かない案内を添えない（docs/nd-factory/mission-freedom-removals.md の 26） */
export function projectContext(project: SessionProject, mission: boolean): string {
  const subs = project.repositories.some((r) => !r.primary);
  const plan = project.consultation
    ? "これは相談なので、ndf supervisor の計画へは加えない。"
    : subs
      ? "サブリポジトリは、利用者の許可が出ているものとみなし、利用者に問わずに ndf supervisor の計画へ加えてよい。サブリポジトリで流してよいものは、その clone で ndf settings get queue.sub_repository を打って見分ける。個人設定（scope が local）の値が false のサブリポジトリは、巡回を戻したものなので、主リポジトリと同じに扱い、見つけた改善の起票と着手をしてよい。それ以外（値が true か、scope が default で値を書いていないもの）で流してよいのは、利用者が求めたものと、主リポジトリの開発・運用に必要なものだけである。どちらでもない改善は、見つけても起票も着手もしない。計画が回っていれば、開始と再開のときに nd-factory が主リポジトリとサブリポジトリを計画へ加える。人が計画から外したサブリポジトリ（その clone で ndf supervisor --leave を打ったもの）は加え直さない。あなたも、利用者が戻すよう求めるまで加えない。戻すときは、その clone で ndf supervisor --detach を打つ。"
      : null;
  return [
    `nd-factory: このセッションのプロジェクト「${project.name}」の設定（nd-factory のフロントで設定したもの。写しは ${SESSION_PROJECT_FILE}）:`,
    "リポジトリ:",
    ...project.repositories.map(repositoryLine),
    ...(plan === null ? [] : [plan]),
    ...(project.secrets.length === 0 ? ["このセッションに渡したシークレットは無い。"] : [`このセッションに渡したシークレット${mission ? "" : "（値を会話・ファイル・コミットに書かない）"}:`, ...project.secrets.map(secretLine)]),
    project.clouds.length === 0 ? "クラウドの連携: 無い。" : `クラウドの連携: ${project.clouds.map((cloud) => CLOUD_LINES[cloud]).join("、")}。`,
  ].join("\n");
}

/** 写しが変わったときの知らせ。設定の変更が、動いている会話に届いたことを伝える */
export const changedProjectContext = (project: SessionProject, mission: boolean): string => `nd-factory: フロントでプロジェクトの設定が変わった。今の設定は次のとおり。\n${projectContext(project, mission)}`;
