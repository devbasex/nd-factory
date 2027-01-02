import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { type DataFormState, FORMS_FILE, NUMBER_FILE } from "../checks/src/data-form-check.ts";
import { numbersText } from "../checks/src/data-form-number.ts";
import { useTempTree, write } from "./support/temp-tree.ts";

// 保存する形を変える Pull Request が並行したときの流れを、本物の git と本物のスクリプトで確かめる結合テスト（#4192）。
// 形の定義の代わりに、形ごとの要約値を forms/<名前> に置く

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const START = 96;
const NAMES = ["a", "b", "c", "d", "e"];
const { tempDir } = useTempTree("data-form-number-");

type Numbers = Omit<DataFormState, "forms">;
type Change = (root: string) => void;

function spawn(root: string, command: string, args: readonly string[]) {
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
  return spawnSync(command, args, { cwd: root, encoding: "utf8", env });
}

function git(root: string, ...args: string[]): string {
  const got = spawn(root, "git", args);
  expect(got.status, `git ${args.join(" ")}\n${got.stdout}${got.stderr}`).toBe(0);
  return got.stdout.trim();
}

const numbersOf = (root: string, at: string): Numbers => JSON.parse(git(root, "show", `${at}:${NUMBER_FILE}`)) as Numbers;
const numbersIn = (root: string): Numbers => JSON.parse(readFileSync(join(root, NUMBER_FILE), "utf8")) as Numbers;
const setNumbers =
  (change: Partial<Numbers>): Change =>
  (root) =>
    write(root, NUMBER_FILE, numbersText({ ...numbersIn(root), ...change }));
const setForm =
  (name: string, written: string, readable = [written]): Change =>
  (root) =>
    write(root, `forms/${name}`, JSON.stringify({ written, readable }));

/** 形の一覧を作り直す（build-data-forms.ts の代わり。初めの要約値は、形のどれが変わっても変わる） */
function buildForms(root: string): void {
  const forms = NAMES.map((name) => `    "${name}": ${readFileSync(join(root, "forms", name), "utf8")}`).join(",\n");
  write(root, FORMS_FILE, `{\n  "digest": ${JSON.stringify(forms)},\n  "forms": {\n${forms}\n  }\n}\n`);
}

function generate(root: string): void {
  buildForms(root);
  const got = spawn(root, process.execPath, [join(ROOT, "tools/checks/src/data-form-number.ts")]);
  expect(got.status, got.stderr).toBe(0);
}

const check = (root: string, head: string) => spawn(root, process.execPath, [join(ROOT, "tools/checks/src/data-form-check.ts"), "origin/main", head]);

function commit(root: string): void {
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "変更");
}

const publishMain = (root: string): string => git(root, "update-ref", "refs/remotes/origin/main", "main");

/** 番号 START の main だけがあるリポジトリ。`prepare` は、初めの main の形を変える */
function repo(prepare: Change = () => undefined): string {
  const root = tempDir("data-form-number-");
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.name", "test");
  git(root, "config", "user.email", "ops@example.com");
  write(root, ".gitattributes", readFileSync(join(ROOT, ".gitattributes"), "utf8"));
  for (const name of NAMES) setForm(name, "old")(root);
  prepare(root);
  buildForms(root);
  write(root, NUMBER_FILE, numbersText({ writes: START, reads: { from: 2, to: START }, ndf: { writes: 5, reads: { from: 1, to: 5 } } }));
  commit(root);
  publishMain(root);
  return root;
}

/** main から枝を切り、変更して生成物を作り直す */
function branch(root: string, name: string, change: Change): void {
  git(root, "switch", "-q", "-c", name, "main");
  change(root);
  generate(root);
  commit(root);
}

/** 枝を main へ入れる。検査が通り、衝突しないことも確かめる */
function land(root: string, name: string): void {
  const checked = check(root, name);
  expect(checked.status, checked.stderr).toBe(0);
  git(root, "switch", "-q", "main");
  git(root, "merge", "-q", "--no-ff", "-m", `${name} を入れる`, name);
  publishMain(root);
}

/** 枝に main を取り込み、衝突を生成のコマンドだけで解く。`theirs` なら、ndf run と同じく、衝突したファイルをマージ先の中身にしてから作り直す */
function takeMain(root: string, name: string, theirs: boolean): void {
  git(root, "switch", "-q", name);
  expect(spawn(root, "git", ["merge", "-q", "origin/main"]).status, "衝突せずに混ざると、番号が重なったまま入る").toBe(1);
  const conflicted = git(root, "diff", "--name-only", "--diff-filter=U").split("\n");
  for (const path of conflicted) expect([NUMBER_FILE, FORMS_FILE]).toContain(path);
  if (theirs) git(root, "restore", "--theirs", "--", ...conflicted);
  generate(root);
  commit(root);
}

const both = (number: number) => ({ writes: number, reads: { from: 2, to: number } });

describe.each([
  { how: "衝突したファイルをマージ先の中身にしてから", theirs: true },
  { how: "衝突したまま", theirs: false },
])("$how、作り直す", ({ theirs }) => {
  it("2 本が並行しても、後の方の番号は手で直さずに main の番号 + 1 になる", () => {
    const root = repo();
    branch(root, "first", setForm("a", "new"));
    branch(root, "second", setForm("c", "new"));
    land(root, "first");
    expect(numbersOf(root, "main")).toMatchObject(both(START + 1));
    takeMain(root, "second", theirs);
    land(root, "second");
    expect(numbersOf(root, "main")).toMatchObject(both(START + 2));
  });

  it.each([["ndf", "form"] as const, ["form", "ndf"] as const])("NDF の記録の番号を上げる変更と並行しても、両方の番号が残る（%s が先）", (first, second) => {
    const ndf = { writes: 6, reads: { from: 1, to: 6 } };
    const root = repo();
    branch(root, "ndf", setNumbers({ ndf }));
    branch(root, "form", setForm("a", "new"));
    land(root, first);
    takeMain(root, second, theirs);
    land(root, second);
    expect(numbersOf(root, "main")).toEqual({ ...both(START + 2), ndf });
  });
});

it.each([
  { when: "そのたびに", every: true },
  { when: "最後に 1 回だけ", every: false },
])("別の変更が 3 回続けて入り、$when main を取り込んでも、直前の main の番号 + 1 になる", ({ every }) => {
  const root = repo();
  branch(root, "late", setForm("e", "new"));
  for (const [i, name] of ["a", "b", "c"].entries()) {
    branch(root, `other-${name}`, setForm(name, "new"));
    land(root, `other-${name}`);
    expect(numbersOf(root, "main")).toMatchObject(both(START + i + 1));
    if (!every && i < 2) continue;
    takeMain(root, "late", true);
    const checked = check(root, "late");
    expect(checked.status, checked.stderr).toBe(0);
    expect(numbersOf(root, "late")).toMatchObject(both(START + i + 2));
  }
  land(root, "late");
  expect(numbersOf(root, "main")).toMatchObject(both(START + 4));
});

describe("番号が合わない変更は、検査が終了コード 1 で落とす", () => {
  it.each<{ what: string; before?: Change; change: Change; says: RegExp }>([
    { what: "書く形を変えたのに writes が同じ", before: setForm("a", "old", ["new", "old"]), change: setForm("a", "new", ["new", "old"]), says: /writes が 96 のまま。書く形が変わった: a/ },
    { what: "読める形を増やしたのに reads.to が同じ", change: setForm("a", "old", ["new", "old"]), says: /reads\.to が 96 のまま。読める形が増えた: a/ },
    { what: "古い形を読めなくしたのに reads.from が同じ", before: setForm("a", "old", ["old", "older"]), change: setForm("a", "old"), says: /reads\.from が 2 のまま。古い形を読めなくした: a/ },
    { what: "writes を下げた", change: setNumbers({ writes: START - 1 }), says: /writes が 96 から 95 へ下がっている/ },
    { what: "reads.to を下げた", change: setNumbers(both(START - 1)), says: /reads\.to が 96 から 95 へ下がっている/ },
    { what: "reads.from を下げた", change: setNumbers({ reads: { from: 1, to: START } }), says: /reads\.from が 2 から 1 へ下がっている/ },
  ])("$what", ({ before, change, says }) => {
    const root = repo(before);
    git(root, "switch", "-q", "-c", "forgot");
    change(root);
    buildForms(root);
    commit(root);
    const got = check(root, "forgot");
    expect(got.status).toBe(1);
    expect(got.stderr).toMatch(says);
  });
});

it("origin/main が無い写しでは、番号を変えずに終わる", () => {
  const root = repo();
  git(root, "update-ref", "-d", "refs/remotes/origin/main");
  setForm("a", "new")(root);
  generate(root);
  expect(numbersIn(root)).toMatchObject(both(START));
});
