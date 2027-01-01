import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type { CloudName } from "@nd-factory/contracts/cloud-federation";
import { type SessionProject, sessionProject } from "@nd-factory/contracts/machine-endpoint";
import { z } from "zod";
import type { CommandRunner } from "./command.ts";
import { readSubPatrols, SUB_ISSUE_RULE, type SubPatrols, subPatrols, subPatrolsText, subPlanText } from "./sub-patrols.ts";
import { sha256Hex } from "./tail.ts";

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

/** 開発のセッションか。ミッションのセッションと、テーマの相談（session.sh の `consultation`）では偽 */
export async function inDevelopmentSession(work: string = WORK): Promise<boolean> {
  return !(await inMissionSession(work)) && (await stat(join(work, ".nd", "consultation")).then(() => false, () => true));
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

const PLAN_RULE =
  "計画が回っていれば、開始と再開のときに nd-factory が主リポジトリと、加えてよいサブリポジトリを計画へ加える。人が計画から外したサブリポジトリ（その clone で ndf supervisor --leave を打ったもの）は加え直さない。あなたも、利用者が戻すよう求めるまで加えない。戻すときは、その clone で ndf supervisor --detach を打つ。";

/** 上限で切った一覧の下に足す、残りの数と、全部を見る方法の行。切っていないか、残りの数が届いていなければ空 */
export const remainingLines = (remaining: number | undefined, all: string): string[] => (remaining === undefined ? [] : [`- ほかに ${String(remaining)} 件ある（ここには載せていない）。${all}`]);

/** サブリポジトリの扱い。サブリポジトリが無ければ null */
function planText(project: SessionProject, patrols: SubPatrols): string | null {
  if (project.consultation) return "これは相談なので、ndf supervisor の計画へは加えない。";
  const subs = project.repositories.filter((r) => !r.primary).map((r) => r.github_repo);
  if (subs.length === 0) return null;
  return [subPlanText(patrols, subs), subPatrolsText(patrols, subs), SUB_ISSUE_RULE, PLAN_RULE].join("\n");
}

/** 説明に要る、サブリポジトリごとの巡回の設定を読む。計画へ加えるサブリポジトリが無ければ、読まずに null */
export async function readProjectPatrols(project: SessionProject, ndf: CommandRunner): Promise<SubPatrols | null> {
  const main = project.repositories.find((r) => r.primary);
  if (project.consultation || main === undefined || project.repositories.length === 1) return null;
  return await readSubPatrols(ndf, clonePathOf(main.github_repo));
}

/** 写しの要約。会話の始まりと、圧縮の後に渡す。`patrols` は readProjectPatrols で読んだもの。ミッションのセッションでは、値を書かない案内を添えない（docs/nd-factory/mission-freedom-removals.md の 26） */
function projectContext(project: SessionProject, patrols: SubPatrols | null, mission: boolean): string {
  const plan = planText(project, patrols ?? { state: "unread" });
  return [
    `nd-factory: このセッションのプロジェクト「${project.name}」の設定（nd-factory のフロントで設定したもの。写しは ${SESSION_PROJECT_FILE}）:`,
    "リポジトリ:",
    ...project.repositories.map(repositoryLine),
    ...remainingLines(project.repositories_remaining, "全部は、nd-factory のフロントのプロジェクトの設定の「リポジトリ」で見られる"),
    ...(plan === null ? [] : [plan]),
    ...(project.secrets.length === 0 ? ["このセッションに渡したシークレットは無い。"] : [`このセッションに渡したシークレット${mission ? "" : "（値を会話・ファイル・コミットに書かない）"}:`, ...project.secrets.map(secretLine), ...remainingLines(project.secrets_remaining, "渡したシークレットの全部の名前は、環境変数 ND_SECRET_NAMES で見られる")]),
    project.clouds.length === 0 ? "クラウドの連携: 無い。" : `クラウドの連携: ${project.clouds.map((cloud) => CLOUD_LINES[cloud]).join("、")}。`,
  ].join("\n");
}

/** 要約 `summary` が変わったときの知らせ。フロントでの変更か、マージされた巡回の設定が、動いている会話に届いたことを伝える */
const changedProjectContext = (summary: string): string => `nd-factory: プロジェクトの設定が変わった。今の設定は次のとおり。\n${summary}`;

/** 会話へ最後に伝えたものの控え（sessions.ts の projectToldPath）。`summary` は要約の SHA-256、`patrols` は要約に入れた巡回の設定 */
const toldProject = z.object({ summary: z.string(), patrols: subPatrols.nullable() });
type ToldProject = z.infer<typeof toldProject>;

/** 控えを読む。無いか形が違えば（前の版が書いた控え）null で、まだ伝えていないとみなす */
export function parseToldProject(text: string | null): ToldProject | null {
  try {
    return toldProject.safeParse(JSON.parse(text ?? "null")).data ?? null;
  } catch {
    return null;
  }
}

/**
 * 前に伝えたもの `before`（会話の始まりと、まだ伝えていなければ null）と比べ、会話へ伝える文と、残す控えを返す。伝えることが無ければ null。
 * 巡回の設定を今回読めなければ、前に伝えた値のままとみなす。読めないことは、設定が変わったことではない
 */
export function projectNewsSince(before: ToldProject | null, project: SessionProject, read: SubPatrols | null, mission: boolean): { readonly text: string; readonly told: ToldProject } | null {
  const patrols = read?.state === "unread" ? (before?.patrols ?? read) : read;
  const summary = projectContext(project, patrols, mission);
  const told = { summary: sha256Hex(summary), patrols };
  if (before?.summary === told.summary) return null;
  // 「読めなかった」と伝えた後に初めて読めた値は、変わったとは限らない
  const firstRead = before?.patrols?.state === "unread" && patrols?.state !== "unread";
  return { text: before === null || firstRead ? summary : changedProjectContext(summary), told };
}
