import { execFile, execFileSync } from "node:child_process";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { env } from "node:process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { IN_SUB_REPO } from "../src/session-queues.ts";
import { gitConfigEnv } from "./support.ts";
import { root, useSessionRoot } from "./fixtures/session-root.ts";
import { run, SCRIPT_TIMEOUT } from "./fixtures/session-script.ts";

useSessionRoot();

describe("session.sh", SCRIPT_TIMEOUT, () => {
  it.each([
    ["書き込める", "echo true", 0],
    ["書き込みの権限が無い", "echo false", 11],
    ["見えない", "echo 'gh: Not Found (HTTP 404)' >&2; exit 1", 11],
    ["GitHub に確かめられない", "echo 'error connecting to api.github.com' >&2; exit 1", 1],
  ])("access: %s", async (_name, gh, code) => {
    expect(await run(["access", "acme/web"], gh)).toBe(code);
  });

  it.each([
    ["private", "echo private", 0],
    ["会社の全員が読める", "echo internal", 17],
    ["公開", "echo public", 17],
    ["GitHub に確かめられない", "exit 1", 17],
  ])("access: 相談で、リポジトリが%s（I38）", async (_name, visibility, code) => {
    expect(await run(["access", "acme/web", "private"], `case "$*" in *.visibility*) ${visibility} ;; *) echo true ;; esac`)).toBe(code);
  });

  const ALL = { queue: { authors: "all" } };
  it.each([
    ["公開で、だれの Issue でも流す設定", "echo false", ALL, 15],
    ["公開かを読めず、だれの Issue でも流す設定", "exit 1", ALL, 15],
    ["公開で、既定の設定", "echo false", { queue: {} }, 0],
    ["公開で、設定が無い", "echo false", undefined, 0],
    ["非公開で、だれの Issue でも流す設定", "echo true", ALL, 0],
  ])("clone: %s", async (_name, gh, settings, code) => {
    expect(await run(["clone", "acme/web"], gh, settings)).toBe(code);
  });

  describe("プロジェクトの設定の写し（#1143）", () => {
    const written = (subs: readonly string[], consultation = false) =>
      writeFile(join(root, "project.json"), JSON.stringify({ name: "acme-web", consultation, repositories: [{ github_repo: "acme/web", primary: true }, ...subs.map((github_repo) => ({ github_repo, primary: false }))], secrets: [], clouds: [] }));
    /** clone で、最後の引数の場所に .git を作る git を置き、それを先に探す PATH を返す（run は bin の git を何もしないものに書き換える） */
    const cloningGit = async (failing = "") => {
      const first = join(root, "cloning");
      await mkdir(first, { recursive: true });
      await writeFile(join(first, "git"), `#!/bin/bash\nfor last; do :; done\n[ "$1" = clone ] || exit 0\ncase "$*" in *${failing || "-none-"}*) exit 1 ;; esac\nmkdir -p "$last/.git"\n`, { mode: 0o755 });
      return { PATH: `${first}:${join(root, "bin")}:${env["PATH"] ?? ""}` };
    };

    it.each([
      ["サブリポジトリも取得する", false, ["plugins", "docs"]],
      ["相談では取得しない", true, []],
    ])("clone: %s", async (_name, consultation, expected) => {
      await written(["acme/plugins", "acme/docs"], consultation);
      expect(await run(["clone", "acme/web"], "echo true", undefined, await cloningGit())).toBe(0);
      expect((await readdir(root)).filter((name) => ["plugins", "docs"].includes(name)).sort()).toEqual([...expected].sort());
    });

    /** 残っている理由。リポジトリの名前と種類 */
    const problems = async (): Promise<string[]> => {
      const files = (await readdir(join(root, ".nd"))).filter((name) => name.startsWith("sub-problem-")).sort();
      const rows = await Promise.all(files.map(async (name) => JSON.parse(await readFile(join(root, ".nd", name), "utf8")) as { repository: string; code: string }));
      return rows.map(({ repository, code }) => `${repository} ${code}`);
    };

    it("clone: サブリポジトリを取得できなくても、主リポジトリで始める", async () => {
      await written(["acme/plugins"]);
      expect(await run(["clone", "acme/web"], "echo true", undefined, await cloningGit("acme/plugins"))).toBe(0);
      expect(await readdir(root)).not.toContain("plugins");
    });

    it("clone: 取得できなかったサブリポジトリの理由を残して次を取得し、取得できたら、その理由だけを消す（#3684）", async () => {
      await written(["acme/plugins", "acme/tools", "acme/docs"]);
      const start = async (failing: string) => expect(await run(["clone", "acme/web"], "echo true", undefined, await cloningGit(failing))).toBe(0);
      await start("acme/[pt]");
      expect(await readdir(root)).toContain("docs");
      expect(await problems()).toEqual(["acme/plugins clone_failed", "acme/tools clone_failed"]);
      await start("acme/tools");
      expect(await problems()).toEqual(["acme/tools clone_failed"]);
    });

    /** 計画の状態 `status`（`<root>` は作業場所に置き換える）を答え、`--detach` と `settings set` を打った場所と引数を joined に残す ndf で、project の手順を打ち、打った順に返す。`old` なら、設定のキーを知らない版として断る。`local` は、clone の個人設定に書いてある queue.sub_repository の値。`patrols` なら、サブリポジトリごとの巡回の設定を受け、前の印を読むのも書くのも joined に残して断る版。`both` なら、その設定も前の印も知っている版 */
    const calls = async (status: object, more: { consultation?: boolean; gh?: string; old?: boolean; patrols?: boolean; both?: boolean; local?: Record<string, boolean> } = {}): Promise<string[]> => {
      await written(["acme/plugins", "acme/docs"], more.consultation);
      for (const name of ["plugins", "docs"]) await mkdir(join(root, name, ".git"), { recursive: true });
      for (const [name, value] of Object.entries(more.local ?? {})) await writeFile(join(root, name, "local"), String(value));
      for (const dir of [join(root, "web", ".git"), join(root, ".nd"), join(root, "bin")]) await mkdir(dir, { recursive: true });
      await writeFile(join(root, "bin", "ndf"), `#!/bin/bash\ncase "$*" in\n${more.patrols === true ? `"settings schema") echo '{"items":[{"key":"queue.scope"},{"key":"queue.sub_patrols"}]}' ;;\n"settings get queue.sub_patrols") echo '{"items":[{"value":{"acme/plugins":{},"acme/docs":"same_as_main"}}]}' ;;\n*queue.sub_repository*) echo "$PWD $*" >> "${root}/joined"; exit 2 ;;\n` : ""}${more.both === true ? `"settings schema") echo '{"items":[{"key":"queue.sub_patrols"},{"key":"queue.sub_repository"}]}' ;;\n` : ""}"supervisor --status") echo '${JSON.stringify(status).replaceAll("<root>", root)}' ;;\n"supervisor --detach"*) [ "$(cat "${root}/refusing" 2> /dev/null)" != "\${PWD##*/}" ] || exit 1; echo "$PWD $*" >> "${root}/joined" ;;\n"settings get queue.sub_repository") ${more.old === true ? "exit 2" : `if [ -e local ]; then echo '{"items":[{"scope":"local","value":'"$(cat local)"'}]}'; else echo '{"items":[{"scope":"default","value":false}]}'; fi`} ;;\n"settings set"*) echo "$PWD $*" >> "${root}/joined"; exit ${more.old === true ? 2 : 0} ;;\nesac\n`, { mode: 0o755 });
      // 立ち上がりを見る回数だけ子を起こさず、1 回見て諦めた後の判断を確かめる
      await writeFile(join(root, "bin", "seq"), "#!/bin/sh\necho 1\n", { mode: 0o755 });
      expect(await run(["project"], more.gh ?? "echo true", undefined, { ND_SECRETS: join(root, "none") })).toBe(0);
      return (await readFile(join(root, "joined"), "utf8").catch(() => "")).split("\n").filter((line) => line !== "");
    };
    /** 計画へ加えたリポジトリの場所と引数 */
    const joined = async (...args: Parameters<typeof calls>): Promise<string[]> => (await calls(...args)).filter((line) => line.includes(" supervisor --detach"));
    const RUNNING = { state: "running", runner: { pid: 7 } };
    /** 計画にあるリポジトリ（ndf supervisor --status の metrics.repos の要素の形） */
    const planned = (name: string) => ({ repo: `<root>/${name}`, priority: 1, scope: null });
    const WEB = [planned("web")];

    const marked = (name: string) => `${join(root, name)} settings set queue.sub_repository true --scope local --by nd-factory`;
    const added = (name: string) => `${join(root, name)} supervisor --detach --scope label:nd-factory-needs`;
    it.each([
      ["NDF にサブリポジトリとして扱うよう伝えてから計画へ加える", {}],
      ["サブリポジトリの設定を知らない版の NDF でも、範囲を付けて計画へ加える", { old: true }],
      ["巡回の設定も前の印も知っている版の NDF には、前の印で伝える", { both: true }],
    ])("project: %s（#2194）", async (_name, version) => {
      expect(await calls({ metrics: { ...RUNNING, repos: WEB } }, version)).toEqual([marked("plugins"), added("plugins"), marked("docs"), added("docs")]);
    });

    it("project: 計画に既にあるサブリポジトリにも、サブリポジトリとして扱うよう伝える。主リポジトリには伝えない（#2194）", async () => {
      expect(await calls({ metrics: { ...RUNNING, repos: [...WEB, planned("plugins"), planned("docs")] } })).toEqual([marked("plugins"), marked("docs")]);
    });

    it.each([false, true])("project: 個人設定に %s と書いてあるサブリポジトリの値は書き換えず、範囲を付けて計画へ加える。値の無いものには true を書く（#2682）", async (value) => {
      const local = { plugins: value };
      expect(await calls({ metrics: { ...RUNNING, repos: WEB } }, { local })).toEqual([added("plugins"), marked("docs"), added("docs")]);
    });

    it("project: 計画に既にあるサブリポジトリも、個人設定に書いてある値は書き換えない（#2682）", async () => {
      expect(await calls({ metrics: { ...RUNNING, repos: [...WEB, planned("plugins"), planned("docs")] } }, { local: { plugins: false } })).toEqual([marked("docs")]);
    });

    it.each([
      ["計画に無いサブリポジトリは、範囲を付けて加えるだけ", WEB, () => [added("plugins"), added("docs")]],
      ["計画に既にあるサブリポジトリには、何も打たない", [...WEB, planned("plugins"), planned("docs")], () => []],
    ])("project: サブリポジトリごとの巡回の設定を受ける NDF では、前の印を書かず、読みもしない。%s（#2684）", async (_name, repos, expected) => {
      expect(await calls({ metrics: { ...RUNNING, repos } }, { patrols: true, local: { plugins: false } })).toEqual(expected());
    });

    it("project: 1 つのサブリポジトリを計画へ加えられなくても、理由を残して次を加える。次に加えられたら消す（#3684）", async () => {
      await writeFile(join(root, "refusing"), "plugins");
      const status = { metrics: { ...RUNNING, repos: WEB } };
      expect(await joined(status, { patrols: true })).toEqual([added("docs")]);
      expect(await problems()).toEqual(["acme/plugins join_failed"]);
      await rm(join(root, "refusing"));
      await joined(status, { patrols: true });
      expect(await problems()).toEqual([]);
    });

    it("project: だれの Issue でも流す公開のサブリポジトリは、理由を残す。中断の間は残し、計画が無くなれば消す（#3684）", async () => {
      await mkdir(join(root, "plugins", ".ndf"), { recursive: true });
      await writeFile(join(root, "plugins", ".ndf", "release.json"), JSON.stringify(ALL));
      await joined({ metrics: { ...RUNNING, repos: WEB } }, { patrols: true, gh: "echo false" });
      expect(await problems()).toEqual(["acme/plugins issue_authors_open"]);
      await joined({ metrics: { state: "paused", repos: WEB } }, { patrols: true, gh: "echo false" });
      expect(await problems()).toEqual(["acme/plugins issue_authors_open"]);
      await joined({ metrics: { state: null, repos: [] } }, { patrols: true, gh: "echo false" });
      expect(await problems()).toEqual([]);
    });

    describe("人が計画から外したサブリポジトリ（#2191）", () => {
      /** `plan` の行を計画のリポジトリとして持ち、`--detach` で打った場所を足し、`--leave` で外す ndf を置く。`fail` があれば `--detach` を断る */
      const planning = async (...names: string[]): Promise<void> => {
        await written(["acme/plugins"]);
        for (const dir of [join(root, "web", ".git"), join(root, "plugins", ".git"), join(root, ".nd"), join(root, "bin")]) await mkdir(dir, { recursive: true });
        await writeFile(join(root, "plan"), names.map((name) => `${join(root, name)}\n`).join(""));
        await writeFile(
          join(root, "bin", "ndf"),
          `#!/bin/bash
case "$*" in
"supervisor --status") jq -Rn '{metrics: {state: "running", runner: {pid: 7}, repos: [inputs | {repo: .}]}}' < "${root}/plan" ;;
"supervisor --detach"*) [ ! -e "${root}/fail" ] || exit 1; grep -Fqx "$PWD" "${root}/plan" || echo "$PWD" >> "${root}/plan" ;;
"supervisor --leave") grep -Fvx "$PWD" "${root}/plan" > "${root}/plan.new"; mv "${root}/plan.new" "${root}/plan" ;;
"--output-format=json run --status") echo '{"items":[]}' ;;
esac
`,
          { mode: 0o755 },
        );
      };
      const inPlugins = (...args: string[]) => execFileSync(join(root, "bin", "ndf"), args, { cwd: join(root, "plugins") });
      /** 開始・再開・設定の変更で共通の、計画へ加える手順を打った後の計画のリポジトリ */
      const synced = async (): Promise<string[]> => {
        expect(await run(["project"], "echo true", undefined, { ND_SECRETS: join(root, "none") })).toBe(0);
        return (await readFile(join(root, "plan"), "utf8")).split("\n").filter((line) => line !== "").map((path) => path.slice(root.length + 1));
      };

      it("加え直さず、clone は残す。もう一度加えると計画に残り、また外せば加え直さない", async () => {
        await planning("web");
        expect(await synced()).toEqual(["web", "plugins"]);
        inPlugins("supervisor", "--leave");
        expect(await synced()).toEqual(["web"]);
        expect(await readdir(join(root, "plugins"))).toContain(".git");
        inPlugins("supervisor", "--detach");
        expect(await synced()).toEqual(["web", "plugins"]);
        inPlugins("supervisor", "--leave");
        expect(await synced()).toEqual(["web"]);
      });

      it("AI が加えたものは、キューの読み取りが計画にあることを覚え、外した後に加え直さない", async () => {
        await planning("web", "plugins");
        execFileSync("sh", ["-c", IN_SUB_REPO, "sh", join(root, "plugins"), "run", "--status"], { env: { ...env, PATH: `${join(root, "bin")}:${env["PATH"] ?? ""}`, ND_RELAY_CONTAINER_NAME: "web" } });
        inPlugins("supervisor", "--leave");
        expect(await synced()).toEqual(["web"]);
      });

      it("加えるのに失敗したものは、外したとみなさず、次に加える", async () => {
        await planning("web");
        await writeFile(join(root, "fail"), "");
        expect(await synced()).toEqual(["web"]);
        await rm(join(root, "fail"));
        expect(await synced()).toEqual(["web", "plugins"]);
      });
    });

    it("project: 計画に無い主リポジトリは、範囲を付けずに計画へ加える", async () => {
      expect(await joined({ metrics: { ...RUNNING, repos: [planned("plugins"), planned("docs")] } })).toEqual([`${join(root, "web")} supervisor --detach`]);
    });

    it.each([
      ["相談", { metrics: { ...RUNNING, repos: WEB } }, { consultation: true }],
      ["計画が無い", { metrics: { state: "running", repos: [], runner: null } }, {}],
      ["計画を中断している", { metrics: { state: "paused", repos: WEB, runner: { pid: 7 } } }, {}],
      ["スーパーバイザーが立ち上がらない", { metrics: { state: "running", repos: WEB, runner: null } }, {}],
      ["公開で、だれの Issue でも流す設定", { metrics: { ...RUNNING, repos: WEB } }, { gh: "echo false", public: true }],
    ])("project: %sなら、計画へ加えない", async (_name, status, more) => {
      if ("public" in more) for (const name of ["plugins", "docs"]) await mkdir(join(root, name, ".ndf"), { recursive: true }).then(() => writeFile(join(root, name, ".ndf", "release.json"), JSON.stringify(ALL)));
      expect(await joined(status, more)).toEqual([]);
    });
  });

  describe("settings: PC の設定のファイルの中身だけが効く NDF の設定を読む", () => {
    // 受けたスコープと中身を残し、bad を含む中身は断る偽の ndf
    const FAKE_NDF = `#!/bin/bash
if [ "$1" = --version ]; then echo "ndf 12.3.19"; exit; fi
if [ "$2" = receive ]; then body=$(cat); echo "$4 $body" >> "$ND_LOG"; [[ "$body" != *bad* ]] || { echo '{"status":"stopped"}'; exit 2; }; echo '{"status":"ok"}'; exit; fi
echo "{\\"status\\":\\"$2\\"}"
`;
    const settings = async (command: string, files: object): Promise<{ code: number; stdout: string; received: string }> => {
      await mkdir(join(root, "bin"), { recursive: true });
      await writeFile(join(root, "bin", "ndf"), FAKE_NDF, { mode: 0o755 });
      const log = join(root, "received");
      await writeFile(log, "");
      const script = fileURLToPath(new URL("../session/session.sh", import.meta.url));
      const result = await new Promise<{ code: number; stdout: string }>((resolve) => {
        const child = execFile("bash", [script, "settings", command], { env: { ...env, ND_LOG: log, PATH: `${join(root, "bin")}:${env["PATH"] ?? ""}` } }, (error, stdout) => resolve({ code: error === null ? 0 : Number(error.code), stdout: stdout.trim() }));
        child.stdin?.on("error", () => undefined); // 入力を読まずに終わった子の EPIPE は終了コードで見る
        child.stdin?.end(JSON.stringify(files));
      });
      return { ...result, received: await readFile(log, "utf8") };
    };

    it("ユーザー・所有PC の順に渡してから一覧を出す。無いファイルは渡さない", async () => {
      expect(await settings("list", { pc: '{"version":1}', user: '{"version":1,"a":"b c"}' })).toEqual({ code: 0, stdout: '{"status":"list"}', received: 'user {"version":1,"a":"b c"}\npc {"version":1}\n' });
      expect(await settings("list", {})).toEqual({ code: 0, stdout: '{"status":"list"}', received: "" });
      expect((await settings("version", {})).stdout).toBe("ndf 12.3.19");
    });

    it("NDF が受け取れない中身なら、その理由と終了コードを返す。定義は読める", async () => {
      expect(await settings("list", { pc: "{bad" })).toMatchObject({ code: 2, stdout: '{"status":"stopped"}' });
      const schema = await settings("schema", { pc: "{bad" });
      expect([schema.code, schema.stdout.split("\n").at(-1)]).toEqual([0, '{"status":"schema"}']);
    });
  });

  it("clone: 本物の git のリポジトリから、NDF の設定の有無・本人の GitHub の名前・リモートのブランチを答える", async () => {
    const sh = async (command: string): Promise<string> =>
      await new Promise((resolve, reject) => execFile("bash", ["-c", command], { cwd: root, env: { ...env, ...gitConfigEnv(), ND_WORK: root, ND_PROJECT: join(root, "project.json"), PATH: `${join(root, "bin")}:${env["PATH"] ?? ""}` } }, (error, stdout) => (error === null ? resolve(stdout) : reject(error))));
    await mkdir(join(root, "bin"));
    await writeFile(join(root, "bin", "gh"), "#!/bin/sh\ncase \"$*\" in \"api user \"*) echo acme-dev ;; *) echo true ;; esac\n", { mode: 0o755 });
    const commit = "git -c user.name=acme -c user.email=ops@example.com commit -q --allow-empty";
    await sh(`git init -q -b main origin && cd origin && ${commit} -m 1 && git branch feature/login && cd .. && git clone -q origin web`);
    const script = `bash ${fileURLToPath(new URL("../session/session.sh", import.meta.url))} clone acme/web`;
    const lines = async () => (await sh(script)).trim().split("\n").sort();
    expect(await lines()).toEqual(["branch: feature/login", "branch: main", "branches: 2", "docker: no", "login: acme-dev", "ndf: no"]);
    await sh(`cd web && mkdir .ndf && echo '{}' > .ndf/release.json && git add .ndf`);
    expect(await lines()).toContain("ndf: yes");
    // 候補は 31 個で切り、全部の数は切らずに答える
    await sh("for n in $(seq 40); do git -C web update-ref refs/remotes/origin/many/$n origin/main; done");
    const many = await lines();
    expect(many).toContain("branches: 42");
    expect(many.filter((line) => line.startsWith("branch: ")).length).toBeLessThanOrEqual(31);
  });
});
