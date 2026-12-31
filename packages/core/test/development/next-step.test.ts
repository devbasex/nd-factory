import type { DevelopmentRecord } from "@nd-factory/contracts/development/record";
import { describe, expect, it } from "vitest";
import { contentsOf, type DevelopmentNow, nextDevelopmentStep } from "../../src/development/next-step.ts";

// 開発への移行で次にすることの規則（issues/3476/design.md の「順と、だれが行うか」「途中で止まったとき」）

const id = (kind: string) => `${kind}_01935b4e-7c2a-7d10-8f3e-00000000a001`;
const KEY = "01935b4e-7c2a-7d10-8f3e-00000000b001";
const ISSUE = "issues/1.md";
const URL = "https://github.com/acme/sample/issues/1";

const STARTED: DevelopmentRecord = { key: KEY, theme: null, from: "conversation", issues: [] };
const WITH_PROJECT: DevelopmentRecord = { ...STARTED, repository: { name: "acme/sample", id: 7 }, project_id: id("prj") };
const WITH_ISSUE: DevelopmentRecord = { ...WITH_PROJECT, issues: [{ file: ISSUE, key: KEY, url: URL }] };
const SESSION = { key: KEY, project_id: id("prj"), machine_id: id("mch") };

/** セッションを始める所まで済んだ状態 */
const READY: DevelopmentNow = { repository: "readme_only", project: "ready", confirmed: true, machine_ready: true, documents: "settled", ndf: "settled", issue_files: [ISSUE], session_failed: false };

describe("次にすること", () => {
  it.each<[string, DevelopmentRecord, Partial<DevelopmentNow>, string, string]>([
    ["リポジトリを決めていない", STARTED, {}, "repository", "ai"],
    ["リポジトリの作成を頼んだが、できたか分からない", { ...STARTED, repository: { name: "acme/sample" } }, {}, "repository", "ai"],
    ["コミットが無い", WITH_PROJECT, { repository: "no_commits" }, "repository", "ai"],
    ["プロジェクトが無い", { ...STARTED, repository: { name: "acme/sample", id: 7 } }, {}, "project", "person"],
    ["渡してよい印が無いか、合わなくなった", WITH_PROJECT, { confirmed: false }, "confirm", "person"],
    ["PC をチームが使えない", WITH_PROJECT, { machine_ready: false }, "machine", "ai"],
    ["文書を入れていない", WITH_PROJECT, { documents: "missing" }, "documents", "ai"],
    [".ndf/ の Pull Request が開いている", WITH_PROJECT, { ndf: "open" }, "ndf", "ai"],
    ["Issue を頼んだが、できたか分からない", { ...WITH_PROJECT, issues: [{ file: ISSUE, key: KEY }] }, {}, "issues", "ai"],
    ["Issue まで済んだ", WITH_ISSUE, {}, "session", "ai"],
    ["Issue を作らない始まり", WITH_PROJECT, { issue_files: [] }, "session", "ai"],
    ["セッションを頼んだが、始まったか分からない", { ...WITH_ISSUE, session: SESSION }, {}, "session", "ai"],
    ["セッションが始まった", { ...WITH_ISSUE, session: { ...SESSION, session_id: id("ses") } }, {}, "done", "ai"],
    ["始まったセッションが失敗して止まった", { ...WITH_ISSUE, session: { ...SESSION, session_id: id("ses") } }, { session_failed: true }, "session", "ai"],
  ])("%s", (_, record, now, step, by) => {
    expect(nextDevelopmentStep(record, { ...READY, ...now })).toEqual({ step, by });
  });

  it("README だけのリポジトリでも、渡す文書が Pull Request になっていれば、人のマージを待つ", () => {
    expect(nextDevelopmentStep(WITH_PROJECT, { ...READY, documents: "open" })).toEqual({ step: "documents", by: "person" });
  });

  it("コードのあるリポジトリでは、開いた Pull Request のマージを人に任せる", () => {
    const code = { ...READY, repository: "code" } as const;
    expect(nextDevelopmentStep(WITH_PROJECT, { ...code, documents: "open" })).toEqual({ step: "documents", by: "person" });
    expect(nextDevelopmentStep(WITH_PROJECT, { ...code, ndf: "open" })).toEqual({ step: "ndf", by: "person" });
  });

  it("記録に ID のあるリポジトリかプロジェクトが見つからなければ、作り直さずに人へ戻す", () => {
    expect(nextDevelopmentStep(WITH_PROJECT, { ...READY, repository: "missing" })).toEqual({ step: "repository", by: "person" });
    expect(nextDevelopmentStep(WITH_PROJECT, { ...READY, project: "missing" })).toEqual({ step: "project", by: "person" });
  });
});

describe("リポジトリの中身", () => {
  it("GitHub の作成のページが足せるファイルと、移行が入れたファイルだけなら、README だけと見る", () => {
    expect(contentsOf(["README.md", "LICENSE", ".gitignore"])).toBe("readme_only");
    expect(contentsOf(["README.md", "docs/requirements.md"], new Set(["docs/requirements.md"]))).toBe("readme_only");
  });

  it.each(["src/index.ts", "docs/README.md", "package.json"])("%s があれば、コードがあると見る", (path) => {
    expect(contentsOf(["README.md", path])).toBe("code");
  });
});
