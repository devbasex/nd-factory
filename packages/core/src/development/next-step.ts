import type { DevelopmentRecord } from "@nd-factory/contracts/development/record";

// 開発への移行で次にすることを、移行の記録の ID と今の状態だけから決める（issues/3476/design.md の「順と、だれが行うか」）。
// 今の状態を読むのは呼ぶ側で、読めなかったものを「無い」として渡さない

export type RepositoryContents = "no_commits" | "readme_only" | "code";

/** GitHub の作成のページが足せるファイル */
const CREATED_WITH: ReadonlySet<string> = new Set(["README.md", "LICENSE", ".gitignore"]);

/** コミットのあるリポジトリの中身。own は、この移行が入れたファイル */
export const contentsOf = (paths: readonly string[], own: ReadonlySet<string> = new Set()): RepositoryContents =>
  paths.every((path) => CREATED_WITH.has(path) || own.has(path)) ? "readme_only" : "code";

/** Pull Request で入れるものの状態。settled は、入ったか、入れる必要が無い */
type PullState = "missing" | "open" | "settled";

export type DevelopmentNow = {
  /** missing は、消えたか見る権限が無い */
  readonly repository: "missing" | RepositoryContents;
  readonly project: "missing" | "ready";
  /** 渡してよい印が、今の中身と渡す先に付いているか */
  readonly confirmed: boolean;
  /** セッションを始める PC を、プロジェクトのチームが使えるか */
  readonly machine_ready: boolean;
  /** 直に入れられないときだけ Pull Request にするので、open なら人のマージを待つ */
  readonly documents: PullState;
  readonly ndf: PullState;
  /** 印の付いたコミットにある Issue の文のファイル。作らない始まりなら空 */
  readonly issue_files: readonly string[];
  readonly session_failed: boolean;
};

export type DevelopmentStep = {
  readonly step: "repository" | "project" | "confirm" | "machine" | "documents" | "ndf" | "issues" | "session" | "done";
  /** 次に動くのはだれか。person なら、AI は待つ */
  readonly by: "ai" | "person";
};

/** プロジェクトのセッションまで始め終えたか */
export const isHandedOver = (record: DevelopmentRecord): boolean => record.session?.session_id !== undefined;

/** `.ndf/` の Pull Request を人がマージする中身か。コードがあれば、チームの進め方が変わるので人が決める */
export const isNdfForPerson = (repository: DevelopmentNow["repository"]): boolean => repository === "code";

/** 次にすること。記録に ID のあるものが見つからないときは、作り直さずに人へ戻す */
export function nextDevelopmentStep(record: DevelopmentRecord, now: DevelopmentNow): DevelopmentStep {
  if (isHandedOver(record)) return { step: now.session_failed ? "session" : "done", by: "ai" };
  if (record.repository?.id === undefined) return { step: "repository", by: "ai" };
  if (now.repository === "missing") return { step: "repository", by: "person" };
  if (now.repository === "no_commits") return { step: "repository", by: "ai" };
  if (record.project_id === undefined || now.project === "missing") return { step: "project", by: "person" };
  if (!now.confirmed) return { step: "confirm", by: "person" };
  if (!now.machine_ready) return { step: "machine", by: "ai" };
  if (now.documents !== "settled") return { step: "documents", by: now.documents === "open" ? "person" : "ai" };
  if (now.ndf !== "settled") return { step: "ndf", by: now.ndf === "open" && isNdfForPerson(now.repository) ? "person" : "ai" };
  const made = new Set(record.issues.flatMap(({ file, url }) => (url === undefined ? [] : [file])));
  if (now.issue_files.some((file) => !made.has(file))) return { step: "issues", by: "ai" };
  return { step: "session", by: "ai" };
}
