import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import { compareContract, mainNdfContractCheck } from "../checks/src/ndf-contract-check.ts";
import { ARGS_PATH, CONTRACT_DIR, ContractFetchError, type ContractFiles, fetchContract, LOCAL_ENV_SAMPLES, MATERIAL_PATH, PIN_KEY, RESULT_PATH, VERSION_SOURCES, versionIn } from "../checks/src/ndf-contract-fetch.ts";

type Json = Record<string, unknown>;

/** 固定の点の、引数と結果のスキーマとその参照先を、説明の文の列を除いて写したもの。パスは契約のディレクトリからの相対 */
const PINNED_DIR = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "ndf-contract-00509e3");
/** 結果のスキーマが参照するファイル */
const REF_PATHS = [MATERIAL_PATH, "schemas/usage.schema.json", "schemas/ask.schema.json", "schemas/result.schema.json"];

/** 固定の点の契約。`edit` で、上流が変えた所を作る */
function contract(edit: (args: Json, item: Json) => void = () => undefined): Record<string, Json> {
  const read = (path: string) => JSON.parse(readFileSync(join(PINNED_DIR, path), "utf8"));
  const args = read(ARGS_PATH);
  const result = read(RESULT_PATH);
  edit(args.oneOf[0].properties, result.properties.items.items.properties);
  return { [ARGS_PATH]: args, [RESULT_PATH]: result, ...Object.fromEntries(REF_PATHS.map((path) => [path, read(path)])) };
}

const addResult = (_args: Json, item: Json) => void (item.result as { enum: string[] }).enum.push("paused");

const roots: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "acme",
  GIT_AUTHOR_EMAIL: "ops@example.com",
  GIT_COMMITTER_NAME: "acme",
  GIT_COMMITTER_EMAIL: "ops@example.com",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" }).trim();
}

function writeContract(repo: string, contract: Record<string, Json>): void {
  for (const [path, body] of Object.entries(contract)) {
    const file = join(repo, CONTRACT_DIR, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(body, null, 2)}\n`);
  }
}

type Versions = ContractFiles["versions"];
/** 固定の点の NDF（12.4.19）が返す形の版 */
const VERSIONS: Versions = { run: 1, supervisor: 1 };

/** 形の版を決めるコードを、NDF と同じ場所に書く。null の版は、コードを置かない */
function writeVersions(repo: string, versions: Versions): void {
  for (const [kind, { path, name }] of Object.entries(VERSION_SOURCES)) {
    const file = join(repo, path);
    const value = versions[kind as keyof Versions];
    if (value === null) {
      rmSync(file, { force: true });
      continue;
    }
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `"""作り物"""\n${name} = ${value}  # 形の版\n`);
  }
}

/** 環境定義の見本。固定の点の NDF（12.20.4）の Web の見本と同じ項目を持つ */
const SAMPLE = JSON.stringify({
  version: 1,
  open: "web",
  services: {
    web: { image: "node:24-slim", command: ["sh", "-c", "npm install && exec npm run dev"], port: 3000, code: "/app", caches: { modules: "/app/node_modules" }, env: { PGHOST: "db" }, memory_mb: 1024, needs: ["db"] },
    db: { image: "postgres:17", port: 5432, env: { POSTGRES_PASSWORD: "example" }, volumes: { data: "/var/lib/postgresql/data" } },
  },
});
const SAMPLES: ContractFiles["samples"] = Object.fromEntries(LOCAL_ENV_SAMPLES.map((path) => [path, SAMPLE]));

type Upstream = { url: string; fixed: string; tip: string; repo: string };

/**
 * NDF のリポジトリの代わりの git のリポジトリを作る。固定の点のコミットを作り、その後に既定の枝（main）を
 * 先端のコミットへ進める
 */
function makeUpstream(fixed: Record<string, Json>, tip: Record<string, Json>, fixedVersions: Versions = VERSIONS, tipVersions: Versions = VERSIONS): Upstream {
  const repo = tempDir("ndf-upstream-");
  git(repo, ["init", "-q", "-b", "main"]);
  writeContract(repo, fixed);
  writeVersions(repo, fixedVersions);
  for (const path of LOCAL_ENV_SAMPLES) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), SAMPLE);
  }
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", "fixed"]);
  const fixedCommit = git(repo, ["rev-parse", "HEAD"]);
  rmSync(join(repo, CONTRACT_DIR), { recursive: true, force: true });
  writeContract(repo, tip);
  writeVersions(repo, tipVersions);
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "--allow-empty", "-m", "tip"]);
  return { url: `file://${repo}`, fixed: fixedCommit, tip: git(repo, ["rev-parse", "HEAD"]), repo };
}

/** `ndf-pin.json` だけを持つ作業の木を作る */
function makeRoot(commit: string): string {
  const root = tempDir("ndf-root-");
  writeFileSync(join(root, "ndf-pin.json"), `${JSON.stringify({ [PIN_KEY]: commit })}\n`);
  return root;
}

function capture(): { out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    out.push(String(chunk));
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
    err.push(String(chunk));
    return true;
  });
  return { out, err };
}

/** 食い違いの番号と id */
const compared = (json: Record<string, unknown>, versions: Versions = VERSIONS, samples = SAMPLES) => compareContract({ commit: "c".repeat(40), json, versions, samples }).map((f) => `${f.check} ${f.id ?? ""}`);

describe("compareContract", () => {
  it("固定の点の契約と食い違わない", () => {
    expect(compared(contract())).toEqual([]);
  });

  it("1: Issue の番号の型が文字列の版（12.16.0 から）とも食い違わない。ほかの型なら食い違う", () => {
    const typed = (type: string) => contract((args) => void ((args.issues as { items: Json }).items = { type }));
    expect(compared(typed("string"))).toEqual([]);
    expect(compared(typed("boolean"))).toEqual(["1 approve", "1 reject", "1 run_once"]);
  });

  it("1: 打つ引数がスキーマから消えるか、値の形が変わると、打つものごとに食い違う", () => {
    expect(compared(contract((args) => delete args["--detach"]))).toEqual(["1 approve", "1 reject", "1 run_once"]);
    expect(compared(contract((args) => delete args["--status"]))).toEqual(["1 status"]);
    expect(compared(contract((args) => void (args["--reject"] = { type: "boolean" })))).toEqual(["1 reject"]);
    expect(compared(contract((args) => void (args["--reject"] = { type: "string", enum: ["no"] })))).toEqual(["1 reject"]);
  });

  it("1: Issue の番号は、整数でも文字列でも通り、ほかの型なら食い違う", () => {
    const issuesOf = (type: string) => contract((args) => void ((args.issues as Json).items = { type }));
    expect(compared(issuesOf("integer"))).toEqual([]);
    expect(compared(issuesOf("string"))).toEqual([]);
    expect(compared(issuesOf("object"))).toEqual(["1 approve", "1 reject", "1 run_once"]);
  });

  it("2: 読む項目がスキーマから消えると食い違う", () => {
    expect(compared(contract((_args, item) => delete item.step)).filter((line) => line.startsWith("2"))).toEqual(["2 items[].step"]);
  });

  it("3: result の値が足されても消えても食い違う", () => {
    expect(compared(contract(addResult))).toEqual(["3 paused"]);
    const removed = contract((_args, item) => void ((item.result as { enum: string[] }).enum = (item.result as { enum: string[] }).enum.filter((value) => value !== "refused")));
    expect(compared(removed)).toEqual(["3 refused"]);
  });

  it("4: 読む項目の型が変わると、見本がスキーマに通らない", () => {
    expect(new Set(compared(contract((_args, item) => void (item.usd = { type: "string" }))).map((line) => line[0]))).toEqual(new Set(["4"]));
    // 承認の材料の形を参照できなければ、読める見本と確かめられない
    const { [MATERIAL_PATH]: _material, ...noMaterial } = contract();
    expect(new Set(compared(noMaterial).map((line) => line[0]))).toEqual(new Set(["4"]));
  });

  it("5: 固定の NDF が、読めない形の版を返すか、版を読めなければ食い違う（#1608）", () => {
    // `ndf supervisor --status` は 1 と 2 を読む。`ndf run --status` の版は別の値で、1 だけを読む
    expect(compared(contract(), { run: 1, supervisor: 2 })).toEqual([]);
    expect(compared(contract(), { run: 1, supervisor: 3 })).toEqual(["5 supervisor"]);
    expect(compared(contract(), { run: 2, supervisor: 1 })).toEqual(["5 run"]);
    expect(compared(contract(), { run: null, supervisor: null })).toEqual(["5 run", "5 supervisor"]);
  });

  it("版の値は、コードの行頭の `<名前> = <整数>` から読む", () => {
    expect(versionIn('"""x"""\nSTATE_FORMAT = 2  # 2: 項目をやめた\n', "STATE_FORMAT")).toBe(2);
    expect(versionIn("    STATE_FORMAT = 2\nOLD_STATE_FORMAT = 1\n", "STATE_FORMAT")).toBeNull();
    expect(versionIn("STATE_FORMAT = load()\n", "STATE_FORMAT")).toBeNull();
  });

  it("契約のファイルの形が読めなければ、食い違いにする", () => {
    expect(compared({ [ARGS_PATH]: {}, [RESULT_PATH]: null })).toEqual(["1 ", "2 "]);
  });

  it("6: 環境定義の見本が無いか、受けない項目を持てば食い違う（#2903）", () => {
    const [web = "", expo = "", flutter = ""] = LOCAL_ENV_SAMPLES;
    const unknown = JSON.stringify({ ...JSON.parse(SAMPLE), networks: {} });
    expect(compared(contract(), VERSIONS, { [web]: unknown, [expo]: null, [flutter]: "{" })).toEqual(["6 networks", "6 ", "6 "]);
  });
});

describe("fetchContract", () => {
  const work = () => tempDir("ndf-work-");

  it("固定の点と既定の枝の先端の契約と、形の版を読む", async () => {
    const up = makeUpstream(contract(), contract(addResult), VERSIONS, { run: 1, supervisor: null });
    expect(await fetchContract({ kind: "fixed", commit: up.fixed }, up.url, work())).toEqual({ commit: up.fixed, json: contract(), versions: VERSIONS, samples: SAMPLES });
    expect(await fetchContract({ kind: "tip" }, up.url, work())).toEqual({ commit: up.tip, json: contract(addResult), versions: { run: 1, supervisor: null }, samples: SAMPLES });
  });

  it("契約のファイルが無い・JSON でない・固定の点がコミットの形でないと ContractFetchError", async () => {
    const { [RESULT_PATH]: _result, ...argsOnly } = contract();
    const up = makeUpstream(argsOnly, contract());
    await expect(fetchContract({ kind: "fixed", commit: up.fixed }, up.url, work())).rejects.toThrow(ContractFetchError);
    await expect(fetchContract({ kind: "fixed", commit: "--upload-pack=x" }, up.url, work())).rejects.toThrow(ContractFetchError);
    writeFileSync(join(up.repo, CONTRACT_DIR, ARGS_PATH), "{ not json");
    git(up.repo, ["commit", "-q", "-am", "broken"]);
    await expect(fetchContract({ kind: "tip" }, up.url, work())).rejects.toThrow("JSON");
  });
});

describe("mainNdfContractCheck", () => {
  async function run(url: string, pin: string) {
    const summary = join(tempDir("ndf-summary-"), "summary.md");
    writeFileSync(summary, "# 前の手順の要約\n");
    const io = capture();
    const code = await mainNdfContractCheck(["--root", makeRoot(pin), "--summary", summary], {}, { repoUrl: url });
    return { code, out: io.out.join(""), err: io.err.join(""), summary: readFileSync(summary, "utf8") };
  }

  it("食い違いが無ければ 0。固定の点と先端を照らしたことを、出力と要約に書く", async () => {
    const up = makeUpstream(contract(), contract());
    const result = await run(up.url, up.fixed);
    expect(result.code).toBe(0);
    expect(result.out).toBe(`read: fixed ${up.fixed}\nread: tip ${up.tip}\nchecked: fixed ${up.fixed} 1-6\nchecked: tip ${up.tip} 1-6\n`);
    expect(result.summary.startsWith("# 前の手順の要約\n")).toBe(true);
    expect(result.summary).toContain("食い違いの行は無い");
  });

  // 上流の作成と照合は本物の git を 1 回ずつ打つ。2 つを 1 件にまとめると、混んだ CI で時間の上限を超えたので分ける
  it("固定の点で食い違えば 1", async () => {
    const fixed = makeUpstream(contract(addResult), contract());
    const failed = await run(fixed.url, fixed.fixed);
    expect(failed.code).toBe(1);
    expect(failed.out).toContain(`mismatch: fixed 3 ${CONTRACT_DIR}/${RESULT_PATH} paused:`);
  });

  it("固定の点の NDF が読めない形の版を返せば 1（#1608）", async () => {
    const up = makeUpstream(contract(), contract(), { run: 1, supervisor: 3 });
    const failed = await run(up.url, up.fixed);
    expect(failed.code).toBe(1);
    expect(failed.out).toContain(`mismatch: fixed 5 ${VERSION_SOURCES.supervisor.path} supervisor: 読めない形の版 3 を返す`);
  });

  it("先端だけで食い違えば、要約に並べて 0", async () => {
    const tip = makeUpstream(contract(), contract(addResult));
    const passed = await run(tip.url, tip.fixed);
    expect(passed.code).toBe(0);
    expect(passed.summary).toContain(`| 先端 | 3 | ${CONTRACT_DIR}/${RESULT_PATH} | paused |`);
  });

  it("先端を取れなければ、警告を出して固定の点の結果で終わる", async () => {
    const up = makeUpstream(contract(), contract());
    // 既定の枝を消し、固定の点はタグから辿れるようにする（HEAD が指す枝が無い）
    git(up.repo, ["tag", "pinned", up.fixed]);
    git(up.repo, ["checkout", "-q", "--detach"]);
    git(up.repo, ["branch", "-q", "-D", "main"]);
    git(up.repo, ["symbolic-ref", "HEAD", "refs/heads/gone"]);
    const result = await run(up.url, up.fixed);
    expect(result.code).toBe(0);
    expect(result.out).not.toContain("checked: tip");
    expect(result.summary).toContain("先端は照らさなかった");
  });

  it("固定の点を取れない・読めない、引数が違う、要約を書けないと 2", async () => {
    const up = makeUpstream(contract(), contract());
    expect((await run(up.url, "0".repeat(40))).code).toBe(2);
    expect(await mainNdfContractCheck(["--root", tempDir("ndf-empty-")], {})).toBe(2);
    expect(await mainNdfContractCheck(["--nope"], {})).toBe(2);
    expect(await mainNdfContractCheck(["--root", makeRoot(up.fixed), "--summary", join(tempDir("ndf-summary-"), "none", "s.md")], {}, { repoUrl: up.url })).toBe(2);
  });
});
