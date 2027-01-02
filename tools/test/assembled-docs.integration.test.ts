import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { assembledFindings } from "../checks/src/assembled-docs.ts";
import { documentOf, fragmentsOf } from "@nd-factory/contracts/docs-fragments";
import { requireBinary } from "./support/require-binary.ts";
import { useTempTree, write } from "./support/temp-tree.ts";

// 断片からの組み立てと、並行する 2 本のブランチの合わせと、まとめの文書を Git に足していないかの検査を、本物の ndf と git で確かめる結合テスト（#1825・#1838・#1914・#1916）。
// ndf は PATH から起こす。ci.yml の check が固定の点（ndf-pin.json）の NDF を置いてから打つ

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const DOCS = "docs/nd-factory";
const DOCUMENTS = [
  "README",
  "design",
  "disk-space",
  "requirements",
  "mock/README",
  "detail/machines",
  "detail/machine-setup",
  "detail/local-conversation",
  "detail/web-screens",
  "detail/web-settings",
  "detail/web-panels",
  "detail/web-routes",
  "detail/web-navigation",
  "detail/web-foundation",
  "detail/web-ui",
  "detail/system-messages",
  "detail/decisions",
  "detail/contracts",
  "detail/web-data",
  "detail/machine-security",
  "detail/secrets",
  "detail/storage-reserve",
  "detail/session-containers",
  "detail/work-repository",
  "detail/api",
  "detail/panel-layout",
  "detail/app-stack",
  "detail/saas-admin",
  "detail/runtime-update",
  "detail/browser-card",
  "mission-freedom",
  "local-browser",
  "panel-layout",
  "detail/ci",
  "detail/session-editor",
  "detail/session-queues",
  "detail/database",
  "detail/users-and-teams",
  "detail/machine-conversations",
  "detail/repository",
  "detail/machine-inputs",
  "detail/setting-plans",
  "detail/data-retention",
  "detail/web-reload",
  "detail/machine-sending",
  "detail/refusal-results",
];

const { tempDir } = useTempTree("assembled-docs-");

/** コマンドを起こし、0 で終わったことを確かめる */
function run(root: string, command: string, ...args: string[]): void {
  const result = spawnSync(command, args, { cwd: root, encoding: "utf8" });
  expect(result.status, `${command} ${args.join(" ")}\n${result.stdout}${result.stderr}`).toBe(0);
}

/**
 * git の自動の後片付けを切る設定。写す文書が多く、commit の後に git が裏で（detach して）gc を走らせる数を超えるので、
 * 切らないと、テストの後片付けが書いている最中の .git を消して ENOTEMPTY で落ちる
 */
const NO_AUTO_GC = ["-c", "maintenance.auto=false", "-c", "gc.auto=0"];

/** 作り物の名前とメールで git を打つ（CI のランナーは git の利用者の設定を持たない） */
const git = (root: string, ...args: string[]) => run(root, "git", ...NO_AUTO_GC, "-c", "user.name=acme", "-c", "user.email=ops@example.com", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args);

/** 今の文書・Git で追わないものの一覧・NDF の設定を写した、1 つ目のコミットを持つリポジトリ */
function repo(): string {
  const root = tempDir("assembled-docs-");
  for (const path of [DOCS, ".gitignore", ".ndf/glossary.json", ".ndf/project.json"]) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    cpSync(join(ROOT, path), join(root, path), { recursive: true });
  }
  git(root, "init", "-q", "-b", "main");
  commit(root, "base");
  return root;
}

function commit(root: string, message: string): void {
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", message);
}

/** main から 2 本のブランチを切り、それぞれにファイルを 1 つ足して、順に main へ合わせる */
function mergeBoth(root: string, files: Record<string, string>): void {
  const branches = Object.entries(files).map(([path, body], i) => ({ name: `run/${i + 1}`, path, body }));
  for (const { name, path, body } of branches) {
    git(root, "checkout", "-q", "-b", name, "main");
    write(root, path, body);
    commit(root, name);
  }
  git(root, "checkout", "-q", "main");
  for (const { name } of branches) git(root, "merge", "-q", "--no-ff", "-m", name, name);
}

const read = (root: string, path: string) => readFileSync(join(root, path), "utf8");

/** `root` の git で、ブランチ `branch` が main から足したまとめの文書と語 */
function findings(root: string, branch: string): string[] {
  const found = assembledFindings(
    (args) => {
      const got = spawnSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
      return { status: got.status, stdout: got.stdout };
    },
    "main",
    branch,
  );
  return found === null ? [] : [...found.documents, ...found.terms].map(({ path }) => path);
}

/** 断片と用語集のもとのデータから、まとめの文書を組み立てる（docs-pages.yml と同じ 2 つのコマンド） */
function assemble(root: string): void {
  run(root, "ndf", "records", "docs", "build");
  run(root, "ndf", "records", "glossary", "render");
}

/** main から `branch` を切り、ファイルを書いてコミットする */
function branchWith(root: string, branch: string, files: Record<string, string>): void {
  git(root, "checkout", "-q", "-b", branch, "main");
  for (const [path, body] of Object.entries(files)) write(root, path, body);
  commit(root, branch);
}

const term = (name: string) => `${JSON.stringify({ term: name, context: "platform", meaning: "作り物の語", source: `${DOCS}/design.md` }, null, 2)}\n`;

describe("断片からの組み立て", () => {
  beforeAll(() => {
    requireBinary(spawnSync("ndf", ["--version"], { encoding: "utf8" }), "ndf が PATH に無い");
  });

  it("どの断片の中身もまとめの文書に入り、2 回打っても差分が出ない", () => {
    const root = repo();
    // 手元で組み立てた文書が残っていても、断片だけから作り直す
    for (const document of DOCUMENTS) rmSync(join(root, DOCS, `${document}.md`), { force: true });
    run(root, "ndf", "records", "docs", "build");
    const once = DOCUMENTS.map((document) => read(root, `${DOCS}/${document}.md`));
    for (const [i, document] of DOCUMENTS.entries()) {
      const fragments = fragmentsOf(join(root, DOCS), document);
      expect(fragments).not.toEqual([]);
      expect(fragments.filter(({ text }) => !once[i]?.includes(text)).map(({ name }) => name)).toEqual([]);
    }
    // 文書の検査は手元の部品で組み立てて読む。NDF と違う組み立てだと、大きさや行の番号が公開する文書とずれる
    for (const [i, document] of DOCUMENTS.entries()) expect(documentOf(join(root, DOCS), document), document).toBe(once[i]);
    run(root, "ndf", "records", "docs", "build");
    expect(DOCUMENTS.map((document) => read(root, `${DOCS}/${document}.md`))).toEqual(once);
  });

  it("索引の同じ場所に行を足した 2 本のブランチが衝突せずに合わさり、パスの順に並ぶ", () => {
    const root = repo();
    mergeBoth(root, {
      [`${DOCS}/fragments/README/00400-new-b.md`]: "| 新しい機能 B | [B](new-b.md) |\n",
      [`${DOCS}/fragments/README/00400-new-a.md`]: "| 新しい機能 A | [A](new-a.md) |\n",
    });
    run(root, "ndf", "records", "docs", "build");
    expect(read(root, `${DOCS}/README.md`)).toContain("| 新しい機能 A | [A](new-a.md) |\n| 新しい機能 B | [B](new-b.md) |\n");
  });

  it("語を 1 つずつ足した 2 本のブランチが、用語集のもとのデータで衝突せずに合わさり、用語集の文書に両方が載る", () => {
    const root = repo();
    mergeBoth(root, {
      [`${DOCS}/glossary/terms/作り物の語 A.json`]: term("作り物の語 A"),
      [`${DOCS}/glossary/terms/作り物の語 B.json`]: term("作り物の語 B"),
    });
    expect(existsSync(join(root, DOCS, "glossary/terms/作り物の語 A.json"))).toBe(true);
    run(root, "ndf", "records", "glossary", "render");
    const rendered = read(root, `${DOCS}/glossary/platform.md`);
    expect(rendered).toContain("作り物の語 A");
    expect(rendered).toContain("作り物の語 B");
  });
});

describe("まとめの文書を Git に足していないかの検査（#1838・#1914）", () => {
  beforeAll(() => {
    requireBinary(spawnSync("ndf", ["--version"], { encoding: "utf8" }), "ndf が PATH に無い");
  });

  it("語を足すブランチと、詳細設計書に段落を足すブランチは通り、組み立てると両方が入り、組み立てた文書は Git の差に出ない", () => {
    const root = repo();
    const paragraph = "作り物の段落。断片だけを足す。\n";
    branchWith(root, "run/1", {
      [`${DOCS}/glossary/terms/作り物の語 C.json`]: term("作り物の語 C"),
      [`${DOCS}/fragments/detail/machines/00150-1838.md`]: paragraph,
    });
    expect(findings(root, "run/1")).toEqual([]);
    assemble(root);
    expect(read(root, `${DOCS}/detail/machines.md`)).toContain(paragraph);
    expect(read(root, `${DOCS}/glossary/platform.md`)).toContain("作り物の語 C");
    expect(spawnSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" }).stdout).toBe("");
  });

  it("まとめの文書と用語集の文書を、無視の一覧を越えて足したブランチを挙げる", () => {
    const root = repo();
    git(root, "checkout", "-q", "-b", "run/1", "main");
    assemble(root);
    const forced = [`${DOCS}/detail/machines.md`, `${DOCS}/glossary.md`];
    git(root, "add", "-f", "--", ...forced);
    git(root, "commit", "-q", "-m", "run/1");
    expect(findings(root, "run/1")).toEqual(forced);
  });
});

/** 設計の Pull Request が足すファイル（設計書・モック・README と design.md とモックの索引の断片・用語） */
const designFiles = (name: string) => ({
  [`${DOCS}/${name}.md`]: `# 作り物の設計 ${name}\n`,
  [`${DOCS}/mock/${name}/README.md`]: `# 作り物のモック ${name}\n`,
  [`${DOCS}/fragments/README/00400-${name}.md`]: `| 作り物の設計 ${name} | [${name}](${name}.md) |\n`,
  [`${DOCS}/fragments/design/00150-${name}.md`]: `作り物の段落 ${name}。\n`,
  [`${DOCS}/fragments/mock/README/00400-${name}-README.md`]: `| 作り物のモック ${name} | [${name}/](${name}/README.md) |\n`,
  [`${DOCS}/glossary/terms/作り物の語 ${name}.json`]: term(`作り物の語 ${name}`),
});

describe("承認を待つ設計の Pull Request（#1916）", () => {
  beforeAll(() => {
    requireBinary(spawnSync("ndf", ["--version"], { encoding: "utf8" }), "ndf が PATH に無い");
  });

  it("待つ間に別の設計が main へ入っても、衝突せずにマージでき、README・design.md・モックの索引・用語集に両方が載る", () => {
    const root = repo();
    branchWith(root, "run/1", designFiles("waiting"));
    branchWith(root, "run/2", designFiles("merged-first"));
    git(root, "checkout", "-q", "main");
    git(root, "merge", "-q", "--no-ff", "-m", "run/2", "run/2");
    expect(findings(root, "run/1")).toEqual([]);
    git(root, "merge", "-q", "--no-ff", "-m", "run/1", "run/1");
    assemble(root);
    for (const name of ["waiting", "merged-first"]) {
      expect(read(root, `${DOCS}/README.md`)).toContain(`| 作り物の設計 ${name} |`);
      expect(read(root, `${DOCS}/design.md`)).toContain(`作り物の段落 ${name}。`);
      expect(read(root, `${DOCS}/mock/README.md`)).toContain(`| 作り物のモック ${name} |`);
      expect(read(root, `${DOCS}/glossary/platform.md`)).toContain(`作り物の語 ${name}`);
    }
  });

  it("用語集の 1 つのファイルへ語を足したブランチを挙げる", () => {
    const root = repo();
    const source = JSON.parse(read(root, `${DOCS}/glossary.json`)) as { terms: unknown[] };
    source.terms.push(JSON.parse(term("作り物の語 D")));
    branchWith(root, "run/1", { [`${DOCS}/glossary.json`]: `${JSON.stringify(source, null, 2)}\n` });
    expect(findings(root, "run/1")).toEqual([`${DOCS}/glossary.json の「作り物の語 D」`]);
  });
});
