import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "node:process";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { MachineNdfPull } from "@nd-factory/contracts/machine-endpoint";
import { createNdfSettingPulls } from "../src/ndf-setting-pulls.ts";
import { FAKE_GH } from "./fixtures/fake-gh.ts";
import { gitConfigEnv } from "./support.ts";

// ndf設定のリポジトリの変更（session.sh の settings-pull）を、本物の git で打つ。GitHub の代わりに手元の bare のリポジトリと、
// Pull Request を prs.json に持つ偽の gh を使う。偽の ndf（1 件で何回も起こすので bash で書く）は、値を .ndf/settings.json の 1 段のキーに読み書きする

const SCRIPT = fileURLToPath(new URL("../session/session.sh", import.meta.url));
const REPO = "acme/web";
const OWN = "nd-factory/ndf-settings-0001";

const SECRET = `ghp_${"A1b2".repeat(9)}`;
// ndf project は、測った値（秘密の形を含む）を --out と出力に出し、設定には項目の名前と不明の印だけを書く
const NDF = `#!/usr/bin/env bash
set -euo pipefail
say() { jq -cn "$@"; }
if [ "$1" = project ]; then
  action=$2 out='' measured=''
  while [ $# -gt 0 ]; do case $1 in --out) out=$2 ;; --measure) measured=$2 ;; esac; shift; done
  echo "${SECRET}"; echo "${SECRET}" >&2
  if [ -n "\${NO_MEASURE-}" ]; then say '{cause: {kind: "unknown", detail: "測れない"}}'; exit 1; fi
  if [ "$action" = measure ]; then
    echo '{"test": "${SECRET}"}' > "$out"
  else
    jq -e . "$measured" > /dev/null
    mkdir -p .ndf/analysis
    printf '*' > .ndf/analysis/.gitignore
    printf '%s' "${SECRET}" > .ndf/analysis/project.json
    printf '%s' '{"version":1,"test":{"unknown":"回答が無い"}}' > .ndf/project.json
    if [ -n "\${OUTSIDE-}" ]; then echo x > outside; fi
  fi
  say '{status: "ok"}'
  exit 0
fi
# 計画。plan.json の repos（[場所, 外している途中か]）を持ち、打った順を calls に残す。周が終わっていれば（ended）、--leave を 1 回断る
if [ "$1" = supervisor ]; then
  plan=$ROOT/plan.json here=$(pwd -P)
  if [ "$2" = --status ]; then
    jq -c '{metrics: {state: "running", runner: {pid: 7}, repos: map({repo: .[0], leaving: .[1]})}}' "$plan"
    exit 0
  fi
  echo "\${here##*/} \${*:2}" >> "$ROOT/calls"
  if [ "$2" = --leave ] && [ -e "$ROOT/ended" ]; then rm "$ROOT/ended"; exit 1; fi
  jq -c --arg here "$here" --arg flag "$2" --arg flowing "\${FLOWING-}" 'map(select(.[0] != $here)) + (if $flag == "--detach" then [[$here, false]] elif $flowing != "" then [[$here, true]] else [] end)' "$plan" > "$plan.new"
  mv "$plan.new" "$plan"
  exit 0
fi
if [ "$2" = schema ]; then
  say --arg keys "\${KEYS-queue.sub_patrols}" '{items: ($keys | split(" ") | map({key: .}))}'
  exit 0
fi
if [ "$2" = get ] && [ "$3" = queue.sub_patrols ]; then
  jq -c '{items: [{value: .["queue.sub_patrols"]}]}' .ndf/settings.json
  exit 0
fi
command=$2 path=.ndf/settings.json data='{"version":1}'
if [ -e "$path" ]; then data=$(cat "$path"); fi
if [ "$command" = list ]; then
  jq -c '{items: [to_entries[] | select(.key != "version") | {kind: "setting", key, value, scope: "repo"}]}' <<< "$data"
  exit 0
fi
while [ "$1" != -- ]; do shift; done
key=$2 value=\${3-}
if [ "$value" = 断る ]; then say '{items: [], cause: {kind: "invalid", detail: "値が合わない"}}'; exit 2; fi
mkdir -p .ndf
jq -c --arg command "$command" --arg key "$key" --arg value "$value" 'if $command == "unset" then del(.[$key]) else .[$key] = (if $key == "sample.mode" then $value else ($value | fromjson) end) end' <<< "$data" > "$path"
if [ "$key" = sample.outside ]; then echo x > outside; fi
say '{items: []}'
`;

let root: string;
const run = async (file: string, args: readonly string[], more: Record<string, string> = {}, input = ""): Promise<{ code: number; out: string; err: string }> =>
  await new Promise((resolve) => {
    const child = execFile(file, args, { cwd: root, env: { PATH: `${join(root, "bin")}:${env["PATH"] ?? ""}`, HOME: join(root, "home"), TMPDIR: join(root, "tmp"), GIT_CONFIG_NOSYSTEM: "1", ...gitConfigEnv(), ROOT: root, ...more } }, (error, out, err) => resolve({ code: error === null ? 0 : Number(error.code), out, err }));
    // 標準入力を読まずに終わるコマンドでは、書き込みが EPIPE になる。成否は終了コードで見る
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
  });
const IDENT = { GIT_AUTHOR_NAME: "acme-dev", GIT_AUTHOR_EMAIL: "ops@example.com", GIT_COMMITTER_NAME: "acme-dev", GIT_COMMITTER_EMAIL: "ops@example.com" };
async function sh(command: string): Promise<string> {
  const { code, out, err } = await run("bash", ["--norc", "-euc", command], IDENT);
  if (code !== 0) throw new Error(err);
  return out.trim();
}
/** GitHub の側のブランチに、.ndf/settings.json を書いたコミットを足す */
const upstream = async (settings: object, branch = "main", more = "true") => await sh(`rm -rf other && git clone -q origin.git other 2> /dev/null; cd other && git checkout -q -B ${branch} && mkdir -p .ndf && cat > .ndf/settings.json <<'X'\n${JSON.stringify({ version: 1, ...settings })}\nX\n${more}; git add -A && git commit -qm x && git push -qf origin ${branch}`);
const settingsOn = async (branch: string): Promise<unknown> => JSON.parse(await sh(`git -C origin.git show ${branch}:.ndf/settings.json`));
const prs = async (): Promise<Record<string, unknown>[]> => JSON.parse(await readFile(join(root, "prs.json"), "utf8")) as Record<string, unknown>[];
const setPrs = async (list: readonly object[]) => await writeFile(join(root, "prs.json"), JSON.stringify(list));

type Change = { key: string; value: string | null; expected: string | null };
type Dockerfile = { content: string | null; expected: string | null };
const pull = async (changes: readonly Change[] | { changes: readonly Change[]; dockerfile?: Dockerfile }, more: Record<string, string> = {}, own = OWN) => {
  const origin = gitConfigEnv({ [`url.${root}/origin.git.insteadOf`]: `https://github.com/${REPO}.git` });
  const { code, out, err } = await run("bash", [SCRIPT, "settings-pull", REPO, own], { ...origin, ...more }, JSON.stringify(changes));
  return { code, err, answer: code === 0 ? (JSON.parse(out.trim().split("\n").at(-1) ?? "") as unknown) : null };
};
const LIMIT: Change = { key: "sample.limit", value: "3", expected: "2" };

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nd-setting-pull-"));
  for (const dir of ["bin", "home", "tmp"]) await mkdir(join(root, dir));
  await writeFile(join(root, "bin", "gh"), FAKE_GH, { mode: 0o755 });
  await writeFile(join(root, "bin", "ndf"), NDF, { mode: 0o755 });
  await setPrs([]);
  await sh("git init -q --bare -b main origin.git");
  await upstream({ "sample.limit": 2, "sample.mode": "low" }, "main", "echo code > app.txt && ln -s ../app.txt .ndf/link");
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

// 1 件ごとに git と jq を何十回も起こすので、混んだ PC では既定の 5 秒に収まらない
describe("settings-pull", { timeout: 30_000 }, () => {
  it("追加・編集・削除を、.ndf/ だけを変える 1 つの Pull Request にする。2 回打っても増えない", async () => {
    const changes = [LIMIT, { key: "sample.mode", value: null, expected: '"low"' }, { key: "sample.new", value: "true", expected: null }];
    const made = { state: "open", number: 41, conflicts: [] };
    expect(await pull(changes)).toMatchObject({ code: 0, answer: made });
    expect(await settingsOn(OWN)).toEqual({ version: 1, "sample.limit": 3, "sample.new": true });
    expect(await sh(`git -C origin.git diff --name-only main ${OWN}`)).toBe(".ndf/settings.json");
    expect(await sh(`git -C origin.git log -1 --format='%an <%ae> %s' ${OWN}`)).toBe("acme-dev <7+acme-dev@users.noreply.github.com> ndf設定を変更する");
    expect(await settingsOn("main")).toEqual({ version: 1, "sample.limit": 2, "sample.mode": "low" });
    expect(await prs()).toMatchObject([{ headRefName: OWN, baseRefName: "main", body: expect.stringContaining("- `sample.mode`（削除）") as unknown }]);
    expect(await pull(changes)).toMatchObject({ code: 0, answer: made });
    expect(await prs()).toHaveLength(1);
  });

  it("nd-factory の開いている Pull Request があれば、そのブランチに足す。フォークと閉じたものには足さない", async () => {
    await pull([LIMIT]);
    await setPrs([...(await prs()), { number: 90, state: "OPEN", headRefName: "nd-factory/ndf-settings-fork", isCrossRepository: true }, { number: 91, state: "OPEN", headRefName: "other", isCrossRepository: false }]);
    const second = { key: "sample.mode", value: '"high"', expected: '"low"' };
    expect((await pull([second], {}, "nd-factory/ndf-settings-0002")).answer).toEqual({ state: "open", number: 41, conflicts: [] });
    expect(await settingsOn(OWN)).toEqual({ version: 1, "sample.limit": 3, "sample.mode": "high" });
    await setPrs((await prs()).map((p) => (p["number"] === 41 ? { ...p, state: "CLOSED" } : p)));
    expect((await pull([second], {}, "nd-factory/ndf-settings-0003")).answer).toMatchObject({ state: "open", number: 44 });
    expect(await settingsOn("nd-factory/ndf-settings-0003")).toEqual({ version: 1, "sample.limit": 2, "sample.mode": "high" });
  });

  it("宛て先の値が見ていた値と違えば、何も書かず今の値を返す。もう同じ値なら作らない", async () => {
    await upstream({ "sample.limit": 9 });
    expect((await pull([LIMIT, { key: "sample.new", value: "1", expected: null }])).answer).toEqual({ state: "conflict", number: null, conflicts: [{ key: "sample.limit", current: "9" }] });
    expect((await pull([{ ...LIMIT, value: "9" }])).answer).toEqual({ state: "unchanged", number: null, conflicts: [] });
    expect([await prs(), await sh("git -C origin.git branch --format='%(refname:short)'")]).toEqual([[], "main"]);
  });

  it("宛て先は、開発の工程が Pull Request を出すブランチ（project.branch_strategy）にする", async () => {
    await upstream({ "sample.limit": 2, "project.branch_strategy": { branches: { base: "develop" } } });
    await upstream({ "sample.limit": 5 }, "develop");
    expect((await pull([LIMIT])).answer).toMatchObject({ state: "conflict", conflicts: [{ key: "sample.limit", current: "5" }] });
    expect((await pull([{ ...LIMIT, expected: "5" }])).answer).toMatchObject({ state: "open" });
    expect(await prs()).toMatchObject([{ baseRefName: "develop" }]);
  });

  it("push の後に落ちていたら、同じブランチで Pull Request を作る", async () => {
    expect(await pull([LIMIT], { NO_CREATE: "1" })).toMatchObject({ code: 22, err: expect.stringContaining("作れません") as unknown });
    const tip = await sh(`git -C origin.git rev-parse ${OWN}`);
    expect((await pull([LIMIT])).answer).toMatchObject({ state: "open", number: 41 });
    expect(await sh(`git -C origin.git rev-parse ${OWN}`)).toBe(tip);
  });

  it("ログイン・権限・NDF・push の失敗を、終了コードで見分ける。失敗したら Pull Request を作らない", async () => {
    expect((await pull([LIMIT], { NO_LOGIN: "1" })).code).toBe(10);
    expect((await pull([LIMIT], { NO_PUSH: "1" })).code).toBe(11);
    expect(await pull([{ key: "sample.mode", value: '"断る"', expected: '"low"' }])).toMatchObject({ code: 21, err: expect.stringContaining("値が合わない") as unknown });
    expect((await pull([{ key: "sample.outside", value: "1", expected: null }])).code).toBe(21);
    await writeFile(join(root, "origin.git/hooks/pre-receive"), "#!/bin/sh\necho 保護されたブランチ >&2; exit 1\n", { mode: 0o755 });
    expect(await pull([LIMIT])).toMatchObject({ code: 20, err: expect.stringContaining("保護されたブランチ") as unknown });
    expect(await prs()).toEqual([]);
  });

  describe("プロジェクトの Dockerfile（project-images.md の「編集のしかた」）", () => {
    const TEXT = "ARG ND_SESSION_IMAGE\nFROM ${ND_SESSION_IMAGE}\nUSER root\nRUN apt-get install -y graphviz\n";
    const digest = (text: string): string => createHash("sha256").update(text).digest("hex");
    const fileOn = async (branch: string): Promise<string> => await sh(`git -C origin.git show ${branch}:.ndf/session.Dockerfile`);
    const placed = (text: string): string => `cat > .ndf/session.Dockerfile <<'X'\n${text}X\ntrue`;

    it("無いと見ていた Dockerfile を足し、ndf設定の値と同じ 1 つの Pull Request にする", async () => {
      expect((await pull({ changes: [LIMIT], dockerfile: { content: TEXT, expected: null } })).answer).toEqual({ state: "open", number: 41, conflicts: [] });
      expect(`${await fileOn(OWN)}\n`).toBe(TEXT);
      expect(await settingsOn(OWN)).toMatchObject({ "sample.limit": 3 });
      expect(await sh(`git -C origin.git diff --name-only main ${OWN}`)).toBe(".ndf/session.Dockerfile\n.ndf/settings.json");
      expect(await prs()).toMatchObject([{ body: expect.stringContaining("- `.ndf/session.Dockerfile`（プロジェクトのイメージ") as unknown }]);
    });

    it("見ていた中身の要約値が宛て先と同じなら書き換え、開いた Pull Request のブランチの中身と比べて null の中身で消す。ndf設定の値の変更が無くても作る", async () => {
      await upstream({}, "main", placed("# 前\n"));
      expect((await pull({ changes: [], dockerfile: { content: TEXT, expected: digest("# 前\n") } })).answer).toMatchObject({ state: "open", number: 41 });
      expect(`${await fileOn(OWN)}\n`).toBe(TEXT);
      expect((await pull({ changes: [], dockerfile: { content: null, expected: digest(TEXT) } }, {}, "nd-factory/ndf-settings-0002")).answer).toMatchObject({ state: "open", number: 41 });
      expect(await sh(`git -C origin.git ls-tree --name-only ${OWN} .ndf/`)).not.toContain("session.Dockerfile");
    });

    it("宛て先の中身が見ていたものと違えば、何も書かず今の中身を返す。もう同じなら作らない", async () => {
      await upstream({ "sample.limit": 2 }, "main", placed(TEXT));
      expect((await pull({ changes: [LIMIT], dockerfile: { content: "# 新\n", expected: null } })).answer).toEqual({ state: "conflict", number: null, conflicts: [], dockerfile_conflict: { current: TEXT } });
      expect((await pull({ changes: [], dockerfile: { content: TEXT, expected: null } })).answer).toEqual({ state: "unchanged", number: null, conflicts: [] });
      await upstream({}, "main", "rm .ndf/session.Dockerfile");
      expect((await pull({ changes: [], dockerfile: { content: "# 新\n", expected: digest(TEXT) } })).answer).toEqual({ state: "conflict", number: null, conflicts: [], dockerfile_conflict: { current: null } });
      expect([await prs(), await sh("git -C origin.git branch --format='%(refname:short)'")]).toEqual([[], "main"]);
    });
  });

  it("Pull Request の今の状態を答える", async () => {
    await setPrs([{ number: 41, state: "MERGED" }]);
    const { out } = await run("bash", [SCRIPT, "settings-pull-state", REPO, "41"]);
    expect(JSON.parse(out)).toEqual({ state: "merged", number: 41, conflicts: [] });
  });
});

// プロジェクトに足したリポジトリの .ndf/ の用意（docs/nd-factory/detail/ndf-settings.md の「.ndf/ の用意」）
describe("settings-prepare", { timeout: 30_000 }, () => {
  const PREPARE = "nd-factory/ndf-prepare-0001";
  const prepare = async (more: Record<string, string> = {}, own = PREPARE) => {
    const origin = gitConfigEnv({ [`url.${root}/origin.git.insteadOf`]: `https://github.com/${REPO}.git` });
    const { code, out, err } = await run("bash", [SCRIPT, "settings-prepare", REPO, own], { ...origin, ...more });
    return { code, out, err, answer: code === 0 ? (JSON.parse(out.trim().split("\n").at(-1) ?? "") as unknown) : null };
  };
  /** 既定のブランチから .ndf/ を消す */
  const without = async (more = "true") => await upstream({}, "main", `rm -rf .ndf; ${more}`);
  const made = { state: "open", number: 41, conflicts: [] };

  it(".ndf/ の無いリポジトリに、NDF の作った設定だけを足す Pull Request を出す。2 回打っても増えない", async () => {
    await without();
    expect(await prepare()).toMatchObject({ code: 0, answer: made });
    expect(await sh(`git -C origin.git diff --name-only main ${PREPARE}`)).toBe(".ndf/project.json");
    expect(await prs()).toMatchObject([{ headRefName: PREPARE, baseRefName: "main" }]);
    expect((await prepare()).answer).toEqual(made);
    // 別のプロジェクトに同じリポジトリを足しても、開いている Pull Request を使う
    expect((await prepare({}, "nd-factory/ndf-prepare-0002")).answer).toEqual(made);
    expect(await prs()).toHaveLength(1);
  });

  it(".ndf/ のあるリポジトリには、何も出さない", async () => {
    expect((await prepare()).answer).toEqual({ state: "unchanged", number: null, conflicts: [] });
    expect([await prs(), await sh("git -C origin.git branch --format='%(refname:short)'")]).toEqual([[], "main"]);
  });

  it("測った秘密の値を、リポジトリにも Pull Request の文にも出力にも出さない", async () => {
    await without();
    const { out, err } = await prepare();
    const pushed = await sh(`git -C origin.git log -p ${PREPARE}`);
    expect(pushed).toContain(".ndf/project.json");
    expect([out, err, pushed, await readFile(join(root, "prs.json"), "utf8")].filter((text) => text.includes(SECRET))).toEqual([]);
  });

  it("push の後に落ちていたら、同じブランチで Pull Request を作る", async () => {
    await without();
    expect((await prepare({ NO_CREATE: "1" })).code).toBe(22);
    const tip = await sh(`git -C origin.git rev-parse ${PREPARE}`);
    expect((await prepare()).answer).toEqual(made);
    expect(await sh(`git -C origin.git rev-parse ${PREPARE}`)).toBe(tip);
  });

  it("失敗は終了コードで見分け、Pull Request を作らない", async () => {
    await without();
    expect((await prepare({ NO_LOGIN: "1" })).code).toBe(10);
    expect((await prepare({ NO_PUSH: "1" })).code).toBe(11);
    expect(await prepare({ NO_MEASURE: "1" })).toMatchObject({ code: 21, err: expect.stringContaining("測れない") as unknown });
    expect((await prepare({ OUTSIDE: "1" })).code).toBe(21);
    await without("echo .ndf > .gitignore");
    expect(await prepare()).toMatchObject({ code: 21, err: expect.stringContaining(".gitignore") as unknown });
    await sh("rm -rf origin.git && git init -q --bare -b main origin.git");
    expect((await prepare()).code).toBe(12);
    expect(await prs()).toEqual([]);
  });
});

// プロジェクトの Dockerfile を読む手順（session.sh の project-dockerfile。docs/nd-factory/detail/project-images.md の「プロジェクトのイメージ」）。
// 設定の Pull Request と同じ取り出し方と宛て先のブランチを使うので、同じ手元の bare のリポジトリと偽の ndf で打つ
describe("project-dockerfile", () => {
  const DOCKERFILE = "ARG ND_SESSION_IMAGE\nFROM ${ND_SESSION_IMAGE}\nUSER root\nRUN apt-get install -y postgresql-client\n";
  const read = async () => {
    const origin = gitConfigEnv({ [`url.${root}/origin.git.insteadOf`]: `https://github.com/${REPO}.git` });
    const { code, out, err } = await run("bash", [SCRIPT, "project-dockerfile", REPO], origin);
    return { code, err, answer: code === 0 ? (JSON.parse(out.trim().split("\n").at(-1) ?? "") as { commit: string; dockerfile: string | null }) : null };
  };
  const writeDockerfile = (text: string): string => `cat > .ndf/session.Dockerfile <<'X'\n${text}X\ntrue`;

  it("既定のブランチの .ndf/session.Dockerfile の中身とコミットを答える", async () => {
    await upstream({}, "main", writeDockerfile(DOCKERFILE));
    const { answer } = await read();
    expect(answer).toEqual({ commit: await sh("git -C origin.git rev-parse main"), dockerfile: DOCKERFILE });
  });

  it("無ければ dockerfile を null にする", async () => {
    expect((await read()).answer).toMatchObject({ dockerfile: null });
  });

  it("宛て先のブランチ（project.branch_strategy の branches.base）があれば、そこのものだけを読む", async () => {
    await upstream({ "project.branch_strategy": { branches: { base: "develop" } } }, "main", writeDockerfile("# main\n"));
    await upstream({ "project.branch_strategy": { branches: { base: "develop" } } }, "develop", writeDockerfile(DOCKERFILE));
    const { answer } = await read();
    expect(answer).toEqual({ commit: await sh("git -C origin.git rev-parse develop"), dockerfile: DOCKERFILE });
  });

  it("シンボリックリンクは読まない", async () => {
    await upstream({}, "main", "ln -s ../app.txt .ndf/session.Dockerfile");
    expect((await read()).answer).toMatchObject({ dockerfile: null });
  });

  it("GitHub から取り出せなければ、clone の失敗の終了コードで落ちる", async () => {
    await sh("rm -rf origin.git");
    expect((await read()).code).toBe(12);
  });
});

// サブリポジトリの巡回の変更（docs/nd-factory/detail/ndf-settings.md の「サブリポジトリの巡回」）。nd ランタイムが session.sh の settings-pull を打つ所から通す
describe("サブリポジトリの巡回", { timeout: 30_000 }, () => {
  const KEY = "queue.sub_patrols";
  const TEAM = "team_01890a5d-ac96-774b-bcce-0000000000e1" as const;
  const ID = (n: number) => `nsc_01890a5d-ac96-774b-bcce-0000000000a${n}` as const;
  type Patrol = NonNullable<MachineNdfPull["sub_patrol"]>;
  let made = 0;
  const change = async (sub_patrol: Patrol, keys: readonly string[] = [KEY]) => {
    made += 1;
    const schema = { items: keys.map((key) => ({ kind: "setting-definition", key, type: "object", description: key, scopes: ["repo"], class: "normal", settable: true, pending: false })), metrics: { format: 1, ndf_version: "12.20.2" } };
    const pulls = createNdfSettingPulls({
      docker: async (args, opts) => {
        const { code, out, err } = await run("bash", [SCRIPT, ...args], gitConfigEnv({ [`url.${root}/origin.git.insteadOf`]: `https://github.com/${REPO}.git` }), opts?.input);
        return { code, stdout: out, stderr: err };
      },
      argsOf: async () => (command) => command,
      runner: async () => async (command) => ({ code: 0, stdout: JSON.stringify(command === "schema" ? schema : { ...schema, items: [] }), stderr: "" }),
      now: () => 1_000_000,
      onResult: () => undefined,
      onProblem: () => undefined,
    });
    await pulls.accept({ enabled_team_ids: [TEAM], pulls: [{ change_id: ID(made), team_id: TEAM, repository: REPO, number: null, changes: [], sub_patrol }] });
    return pulls.results()[0];
  };
  const patrolsOn = async (branch: string) => ((await settingsOn(branch)) as Record<string, unknown>)[KEY];
  const head = async () => String((await prs())[0]?.["headRefName"]);

  beforeEach(() => {
    made = 0;
  });

  it("メインのリポジトリの Pull Request にする。開いている間の次の変更は、同じ Pull Request に足す", async () => {
    expect(await change({ repository: "acme/api", value: { mode: "same_as_main" }, expected: { mode: "unset" } })).toMatchObject({ state: "open", number: 41 });
    expect([await patrolsOn(await head()), await patrolsOn("main")]).toEqual([{ "acme/api": "same_as_main" }, undefined]);
    expect(await change({ repository: "acme/docs", value: { mode: "chosen", kinds: [{ kind: "docs", frequency: [{ trigger: "changed_lines", every: 500 }] }] }, expected: { mode: "unset" } })).toMatchObject({ state: "open", number: 41 });
    expect(await change({ repository: "acme/api", value: { mode: "none" }, expected: { mode: "same_as_main" } })).toMatchObject({ state: "open", number: 41 });
    expect(await patrolsOn(await head())).toEqual({ "acme/api": {}, "acme/docs": { docs: { changed_lines: 500 } } });
    expect(await prs()).toHaveLength(1);
  });

  it("宛て先で変わっていたほかのサブリポジトリの値は、知らない形でも残す", async () => {
    await upstream({ [KEY]: { "acme/API": {}, "acme/next": { brand_new: ["?"] } } });
    expect(await change({ repository: "acme/api", value: { mode: "same_as_main" }, expected: { mode: "none" } })).toMatchObject({ state: "open", number: 41 });
    expect(await patrolsOn(await head())).toEqual({ "acme/API": "same_as_main", "acme/next": { brand_new: ["?"] } });
  });

  it.each<[string, object, Patrol["expected"], string | null]>([
    ["違う値", { "acme/api": { docs: {} } }, { mode: "none" }, '{"docs":{}}'],
    ["名前が無い", { "acme/docs": {} }, { mode: "none" }, null],
  ])("そのサブリポジトリの宛て先の値が、見ていた値と違えば（%s）、書かずに今の値を返す", async (_name, values, expected, current) => {
    await upstream({ [KEY]: values });
    expect(await change({ repository: "acme/api", value: { mode: "same_as_main" }, expected })).toMatchObject({ state: "conflict", conflicts: [{ key: KEY, current }] });
    expect(await prs()).toEqual([]);
  });

  it.each([["この設定を受けない", ["queue.scope"]], ["前の印も知っている", [KEY, "queue.sub_repository"]]])("%s NDF では、書かずに断る", async (_name, keys) => {
    expect(await change({ repository: "acme/api", value: { mode: "none" }, expected: { mode: "unset" } }, keys)).toMatchObject({ state: "failed", problem: "setting_refused" });
    expect(await prs()).toEqual([]);
  });
});

// 値の無いサブリポジトリ（docs/nd-factory/detail/ndf-settings.md の「値の無いサブリポジトリ」）。計画は偽の ndf、メインのリポジトリは本物の git で、
// 設定の写しを置き直したとき・5 分ごとの見直しの手順を通しで打つ
describe("値の無いサブリポジトリに「巡回しない」を書く（#2842）", { timeout: 30_000 }, () => {
  const KEY = "queue.sub_patrols";
  const place = (name: string) => join(root, "work", name);
  const mark = async (name: string) => await readFile(join(root, "work/.nd", `awaiting-patrol-${name}`), "utf8").catch(() => null);
  const planOf = async () => (JSON.parse(await readFile(join(root, "plan.json"), "utf8")) as [string, boolean][]).map(([path, leaving]) => `${path.split("/").at(-1) ?? ""}${leaving ? "（外している途中）" : ""}`);
  const setPlan = async (...names: string[]) => await writeFile(join(root, "plan.json"), JSON.stringify(names.map((name) => [place(name), false])));
  const callsOf = async () => (await readFile(join(root, "calls"), "utf8").catch(() => "")).split("\n").filter((line) => line !== "");
  /** 計画の周ごとに NDF が行う、メインの clone の早送り */
  const forward = async () => await sh("git -C work/web pull -q");
  const merge = async () => {
    const [pr] = await prs();
    await sh(`git clone -q origin.git merging && cd merging && git merge -q origin/${String(pr?.["headRefName"])} && git push -q origin main; cd .. && rm -rf merging`);
    await setPrs([{ ...pr, state: "MERGED" }]);
  };
  const step = async (name: string, more: Record<string, string> = {}, ...args: string[]) =>
    await run("bash", [SCRIPT, name, ...args], { ...gitConfigEnv({ [`url.${root}/origin.git.insteadOf`]: `https://github.com/${REPO}.git` }), ND_WORK: join(root, "work"), ND_PROJECT: join(root, "project.json"), ND_SECRETS: join(root, "none"), ...more });
  const synced = async (more: Record<string, string> = {}) => {
    expect((await step("project", more)).code).toBe(0);
    return await planOf();
  };
  const head = async () => String((await prs())[0]?.["headRefName"]);
  const patrolsOn = async (branch: string) => ((await settingsOn(branch)) as Record<string, unknown>)[KEY];
  const project = async (...subs: string[]) =>
    await writeFile(join(root, "project.json"), JSON.stringify({ name: "acme-web", consultation: false, repositories: [{ github_repo: REPO, primary: true }, ...subs.map((github_repo) => ({ github_repo, primary: false }))], secrets: [], clouds: [] }));

  beforeEach(async () => {
    // 裏で打つ手順を、終わるまで待つ形にする
    await writeFile(join(root, "bin", "setsid"), '#!/bin/bash\nshift\nexec "$@"\n', { mode: 0o755 });
    await sh("mkdir -p work/.nd work/plugins/.git work/docs/.git && git clone -q origin.git work/web");
    await project("acme/plugins");
    await setPlan("web");
  });

  it("足したサブリポジトリの Pull Request を作り、マージまで計画に加えず、マージの後に範囲を付けて加える", async () => {
    expect(await synced()).toEqual(["web"]);
    expect(await prs()).toMatchObject([{ number: 41, state: "OPEN", baseRefName: "main", body: expect.stringContaining("- `acme/plugins`") as unknown }]);
    expect(await patrolsOn(await head())).toEqual({ "acme/plugins": {} });
    expect(await sh(`git -C origin.git diff --name-only main ${await head()}`)).toBe(".ndf/settings.json");
    await merge();
    // メインの clone に値が入るまでは、NDF が「巡回しない」を知らない
    expect(await synced()).toEqual(["web"]);
    await forward();
    expect((await step("sub-patrols")).code).toBe(0);
    expect(await planOf()).toEqual(["web", "plugins"]);
    expect(await callsOf()).toEqual(["plugins --detach --scope label:nd-factory-needs"]);
    expect(await mark("plugins")).toBeNull();
    expect(await prs()).toHaveLength(1);
  });

  it("何度打っても、同じサブリポジトリの Pull Request を増やさない。閉じられていても、ほかのセッションでも作り直さない", async () => {
    await synced();
    await synced();
    await rm(join(root, "work/.nd/awaiting-patrol-plugins"));
    await synced();
    expect(await prs()).toHaveLength(1);
    await setPrs([{ ...(await prs())[0], state: "CLOSED" }]);
    await rm(join(root, "work/.nd/awaiting-patrol-plugins"));
    expect(await synced()).toEqual(["web"]);
    expect(await prs()).toHaveLength(1);
  });

  it("前から登録してある値の無いサブリポジトリだけを、1 つの Pull Request にまとめる。ほかの値は、知らない形でも変えない", async () => {
    await upstream({ [KEY]: { "Acme/Api": "same_as_main", "acme/next": { brand_new: ["?"] } } });
    await forward();
    await project("acme/plugins", "acme/api", "acme/docs");
    await synced();
    expect(await patrolsOn(await head())).toEqual({ "Acme/Api": "same_as_main", "acme/next": { brand_new: ["?"] }, "acme/plugins": {}, "acme/docs": {} });
    expect(await prs()).toHaveLength(1);
  });

  it("後から足したサブリポジトリは、開いている Pull Request に足す", async () => {
    await synced();
    await project("acme/plugins", "acme/docs");
    await synced();
    expect(await patrolsOn(await head())).toEqual({ "acme/plugins": {}, "acme/docs": {} });
    expect(await prs()).toHaveLength(1);
  });

  it("メインの clone がまだ早送りされていなくても、宛て先に先に書かれた値を上書きしない", async () => {
    await upstream({ [KEY]: { "acme/plugins": "same_as_main" } });
    expect(await synced()).toEqual(["web"]);
    expect(await prs()).toEqual([]);
    expect(await patrolsOn("main")).toEqual({ "acme/plugins": "same_as_main" });
  });

  it("開いている ndf設定の Pull Request で人が選んだ値を上書きしない", async () => {
    await upstream({ [KEY]: { "acme/plugins": { docs: {} } } }, OWN);
    await setPrs([{ number: 41, state: "OPEN", headRefName: OWN, baseRefName: "main", isCrossRepository: false }]);
    expect(await synced()).toEqual(["web"]);
    expect(await patrolsOn(OWN)).toEqual({ "acme/plugins": { docs: {} } });
    expect(await prs()).toHaveLength(1);
  });

  it("計画に既にあるものは外し、流している実行の途中でマージされても、計画へ戻す", async () => {
    await setPlan("web", "plugins");
    expect(await synced({ FLOWING: "1" })).toEqual(["web", "plugins（外している途中）"]);
    // nd ランタイムは、外している途中のものにも、計画に入ったことのある印を置く
    await writeFile(join(root, "work/.nd/planned-plugins"), "");
    await merge();
    await forward();
    expect(await synced()).toEqual(["web", "plugins"]);
  });

  it("計画の周が終わっていて外せなければ、スーパーバイザーが立った後にもう一度外す", async () => {
    await setPlan("web", "plugins");
    await writeFile(join(root, "ended"), "");
    expect(await synced()).toEqual(["web"]);
  });

  it("待つ間に会話が計画に加えても、次の見直しで外す", async () => {
    await synced();
    await setPlan("web", "plugins");
    expect((await step("sub-patrols")).code).toBe(0);
    expect(await planOf()).toEqual(["web"]);
  });

  it("人が計画から外したものは、Pull Request がマージされても加え直さない", async () => {
    await writeFile(join(root, "work/.nd/planned-plugins"), "");
    expect(await synced()).toEqual(["web"]);
    expect(await prs()).toHaveLength(1);
    await merge();
    await forward();
    expect(await synced()).toEqual(["web"]);
    expect(await callsOf()).toEqual([]);
  });

  it.each([
    ["メインが公開", "public", "private"],
    ["メインが組織の中だけに公開", "internal", "private"],
    ["メインが公開で、サブの公開の範囲を読めない", "public", null],
    ["メインの公開の範囲を読めない", null, "private"],
  ])("%sなら、公開と確かめられないサブリポジトリの名前をどこにも書かず、計画にも加えない", async (_name, main, sub) => {
    await writeFile(join(root, "visibility.json"), JSON.stringify({ [REPO]: main, "acme/plugins": sub, "acme/docs": "public" }));
    await project("acme/plugins", "acme/docs");
    expect(await synced()).toEqual(["web"]);
    expect(await prs()).toHaveLength(1);
    expect(await patrolsOn(await head())).toEqual({ "acme/docs": {} });
    expect(JSON.stringify(await prs())).not.toContain("plugins");
    expect(await sh("git -C origin.git log --all --format=%B%D -p")).not.toContain("plugins");
    expect([await mark("plugins"), await mark("docs")]).toEqual(["", "41\n"]);
  });

  it("公開のメインに書けるサブリポジトリが無ければ、Pull Request もブランチも作らず、公開と確かめられた後の見直しで作る", async () => {
    await writeFile(join(root, "visibility.json"), JSON.stringify({ [REPO]: "public" }));
    expect(await synced()).toEqual(["web"]);
    expect([await prs(), await mark("plugins"), await sh("git -C origin.git branch --list 'nd-factory/*'")]).toEqual([[], "", ""]);
    await writeFile(join(root, "visibility.json"), JSON.stringify({ [REPO]: "public", "acme/plugins": "public" }));
    await step("sub-patrols");
    expect(await patrolsOn(await head())).toEqual({ "acme/plugins": {} });
  });

  it("作れなかった Pull Request は、次の見直しで試し直す", async () => {
    expect(await synced({ NO_CREATE: "1" })).toEqual(["web"]);
    expect([await prs(), await mark("plugins")]).toEqual([[], ""]);
    await step("sub-patrols");
    expect(await prs()).toHaveLength(1);
    expect(await mark("plugins")).toBe("41\n");
  });

  /** 残っている理由。リポジトリの名前と種類 */
  const problems = async () => {
    const files = (await readdir(join(root, "work/.nd"))).filter((name) => name.startsWith("sub-problem-")).sort();
    const rows = await Promise.all(files.map(async (name) => JSON.parse(await readFile(join(root, "work/.nd", name), "utf8")) as { repository: string; code: string; at: string }));
    return rows.map(({ repository, code }) => `${repository} ${code}`);
  };

  it("計画に加えない理由をサブリポジトリごとに残し、値が入って見直しで加わったものだけを消す（#3684）", async () => {
    await project("acme/plugins", "acme/docs");
    await synced();
    expect(await problems()).toEqual(["acme/docs patrol_unset", "acme/plugins patrol_unset"]);
    await upstream({ [KEY]: { "acme/plugins": {} } });
    await forward();
    expect((await step("sub-patrols")).code).toBe(0);
    expect(await planOf()).toEqual(["web", "plugins"]);
    expect(await problems()).toEqual(["acme/docs patrol_unset"]);
  });

  it("見直しで初めて起きた理由も残し、同じ理由が続く間は起きた時刻を保つ（#3684）", async () => {
    await writeFile(join(place("web"), ".ndf/settings.json"), "x");
    expect((await step("sub-patrols")).code).toBe(0);
    expect(await problems()).toEqual(["acme/plugins patrols_unread"]);
    const file = join(root, "work/.nd/sub-problem-plugins");
    const first = { repository: "acme/plugins", code: "patrols_unread", at: "2026-01-02T03:04:05Z" };
    await writeFile(file, JSON.stringify(first));
    await step("sub-patrols");
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual(first);
  });

  it("プロジェクトから外したサブリポジトリと、人が計画から外したサブリポジトリの理由は残さない（#3684）", async () => {
    await project("acme/plugins", "acme/docs");
    await synced();
    await rm(join(root, "work/.nd/awaiting-patrol-plugins"));
    await writeFile(join(root, "work/.nd/planned-plugins"), "");
    await synced();
    expect(await problems()).toEqual(["acme/docs patrol_unset"]);
    await project("acme/plugins");
    await synced();
    expect(await problems()).toEqual([]);
  });

  it("メインのリポジトリの設定を読めなければ、計画に加えず、Pull Request も作らない", async () => {
    await writeFile(join(place("web"), ".ndf/settings.json"), "x");
    expect(await synced()).toEqual(["web"]);
    expect(await prs()).toEqual([]);
  });

  it.each([["この設定を受けない", "queue.scope"], ["前の印も知っている", `${KEY} queue.sub_repository`]])("%s NDF では、今までどおり計画に加え、Pull Request を作らない", async (_name, keys) => {
    expect(await synced({ KEYS: keys })).toEqual(["web", "plugins"]);
    expect(await prs()).toEqual([]);
  });
});
