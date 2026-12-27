import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CommandResult, CommandRunner } from "../src/command.ts";
import { type DetachDeps, detachMachine } from "../src/detach.ts";
import { readStopMark } from "../src/pc-stops.ts";
import { createReserve } from "../src/storage-reserve.ts";
import { MACHINE_ID } from "./support.ts";

// PC を切り離す（docs/nd-factory/pc-stop.md の「テストで確かめること」）。偽の Docker に利用者のコンテナ・イメージ・ボリュームを混ぜ、
// 選ぶまで消すコマンドを打たないことと、nd-factory のものだけが消えることを確かめる

const COLLECTOR = "nd-relay-collector";
const A = "ses_00000000-0000-7000-8000-00000000000a";
const B = "ses_00000000-0000-7000-8000-00000000000b";
const OTHER_MACHINE = "mch_0190a0b0-0000-7000-8000-0000000000ff";
const RELAY = "nd-relay";

type Container = { machine?: string; session?: string; role?: string; image: string; running: boolean; volumes: string[] };
type Volume = { machine?: string; session?: string };
type Image = { repository: string; tag: string; labeled: boolean };
/** 数える手順が返す 1 行 */
type Row = [kind: "repo" | "files" | "earlier", path: string, url: string, changes: number, commits: number, stashes: number, unknown: number, digest: string];

const WEB: Row = ["repo", "web", "https://github.com/acme/web.git", 2, 1, 0, 0, "d1"];
const FILES: Row = ["files", "", "", 1, 0, 0, 0, "d2"];
const EARLIER: Row = ["earlier", ".nd/earlier/20261201T000000Z", "", 7, 0, 0, 0, "d3"];

const session = (id: string, running: boolean): [string, Container][] => [
  [`nd-${id}`, { machine: MACHINE_ID, session: id, role: "session", image: "nd-session:1", running, volumes: [`nd-${id}-work`, `nd-auth-${MACHINE_ID}`, RELAY] }],
  [`nd-${id}-docker`, { machine: MACHINE_ID, session: id, role: "docker", image: "docker:dind-rootless", running, volumes: [`nd-${id}-docker`] }],
];

function fakeDocker(rows: Record<string, Row[]> = {}) {
  const containers = new Map<string, Container>([
    ...session(A, true),
    ...session(B, false),
    [COLLECTOR, { image: "node:alpine", running: true, volumes: [RELAY] }],
    ["nd-runtime", { machine: MACHINE_ID, role: "runtime", image: "node:24", running: true, volumes: [RELAY] }],
    ["my-postgres", { image: "postgres", running: true, volumes: ["pgdata"] }],
    ["my-dev", { image: "my-dev", running: true, volumes: [] }],
  ]);
  const volumes = new Map<string, Volume>([
    ...[A, B].flatMap((id): [string, Volume][] => ["work", "docker", "exchange"].map((kind) => [`nd-${id}-${kind}`, { machine: MACHINE_ID, session: id }])),
    [`nd-auth-${MACHINE_ID}`, { machine: MACHINE_ID, session: "shared" }],
    [RELAY, {}],
    ["pgdata", {}],
    ["nd-notes", {}],
  ]);
  const images = new Map<string, Image>([
    ["i1", { repository: "nd-session-base", tag: "1", labeled: true }],
    ["i2", { repository: "nd-session", tag: "1", labeled: true }],
    ["i3", { repository: "nd-project", tag: "1", labeled: true }],
    ["i4", { repository: "<none>", tag: "<none>", labeled: true }],
    ["i5", { repository: "postgres", tag: "17", labeled: false }],
    ["i6", { repository: "my-dev", tag: "latest", labeled: true }],
  ]);
  const calls: string[][] = [];
  const scripts: string[][] = [];
  const hooks: string[] = [];
  let failSave = false;
  const ok = (stdout = ""): CommandResult => ({ code: 0, stdout, stderr: "" });
  const no = (stderr: string): CommandResult => ({ code: 1, stdout: "", stderr });
  const idOf = (name: string): string => `id-${name}`;
  const byRef = (ref: string): [string, Container] | undefined => [...containers.entries()].find(([name]) => name === ref || idOf(name) === ref);
  const valueOf = (args: readonly string[], flag: string): string[] => args.flatMap((a, i) => (args[i - 1] === flag ? [a] : []));

  const runner: CommandRunner = async (args) => {
    calls.push([...args]);
    const [first = "", second = ""] = args;
    const format = valueOf(args, "--format")[0] ?? "";
    const filters = valueOf(args, "--filter");
    if (first === "ps") {
      const found = [...containers.entries()].filter(
        ([, c]) =>
          (args.includes("--all") || c.running) &&
          filters.every((f) => (f === `label=dev.nd-factory.machine=${MACHINE_ID}` ? c.machine === MACHINE_ID : f === "label=dev.nd-factory.role=session" ? c.role === "session" : f.startsWith("volume=") ? c.volumes.includes(f.slice("volume=".length)) : true)),
      );
      return ok(
        found
          .map(([name, c]) =>
            format
              .replace("{{.ID}}", idOf(name))
              .replace("{{.Names}}", name)
              .replace("{{.Image}}", c.image)
              .replace('{{.Label "dev.nd-factory.machine"}}', c.machine ?? "")
              .replace('{{.Label "dev.nd-factory.session"}}', c.session ?? "")
              .replace('{{.Label "dev.nd-factory.repository"}}', c.role === "session" ? "acme/web" : ""),
          )
          .join("\n"),
      );
    }
    if (first === "volume" && second === "ls") {
      return ok(
        [...volumes.entries()]
          .filter(([, v]) => filters.length === 0 || v.machine === MACHINE_ID)
          .map(([name, v]) => format.replace("{{.Name}}", name).replace('{{.Label "dev.nd-factory.machine"}}', v.machine ?? "").replace('{{.Label "dev.nd-factory.session"}}', v.session ?? ""))
          .join("\n"),
      );
    }
    if (first === "image" && second === "ls") return ok([...images.entries()].filter(([, i]) => i.labeled).map(([id, i]) => `${id}\t${i.repository}\t${i.tag}`).join("\n"));
    if (first === "container" && second === "inspect") {
      const found = byRef(args.at(-1) ?? "");
      return found === undefined ? no("No such container") : ok(format.includes("Image") ? found[1].image : String(found[1].running));
    }
    if (first === "exec" && args.includes("pgrep")) return no("");
    if (first === "exec" && args.some((a) => a.includes("managed-settings.d"))) hooks.push(args[3] ?? "");
    if (first === "stop") {
      const found = byRef(second);
      if (found !== undefined) found[1].running = false;
    }
    if (first === "run") {
      const work = /src=nd-(ses_[^,]+)-work/.exec(args.join(" "))?.[1] ?? "";
      const own = args.slice(args.indexOf("bash", args.indexOf("-c")) + 1);
      if (own.length === 1) return ok([...(rows[work] ?? []).flat().map(String), "end", ""].join("\0"));
      scripts.push(own);
      if (failSave) return { code: 1, stdout: "", stderr: "remote: push を断りました" };
      return own[0] === "push" ? ok(`${own[3]}-1\n`) : ok(`${createHash("sha256").update("saved").digest("hex")}  repository.bundle\n`);
    }
    if (first === "cp") await writeFile(join(args[2] ?? "", "repository.bundle"), "saved");
    if (first === "rm" && args.includes("--volumes")) {
      for (const ref of args.slice(2)) {
        const found = byRef(ref);
        if (found !== undefined && !found[1].running) containers.delete(found[0]);
      }
    }
    if (first === "volume" && second === "rm") for (const name of args.slice(2)) if (![...containers.values()].some((c) => c.volumes.includes(name))) volumes.delete(name);
    if (first === "image" && second === "rm") for (const ref of args.slice(2)) for (const [id, i] of images) if (id === ref || `${i.repository}:${i.tag}` === ref) images.delete(id);
    return ok();
  };
  return { runner, calls, scripts, hooks, containers, volumes, images, rows, failSaves: (fail: boolean) => void (failSave = fail) };
}
type FakeDocker = ReturnType<typeof fakeDocker>;

const removals = (docker: FakeDocker): string[][] => docker.calls.filter(([first = "", second = "", ...rest]) => (first === "rm" && !rest.concat(second).some((a) => a.startsWith("nd-detach-"))) || first === "rmi" || second === "rm" || second === "prune");
const kept = (docker: FakeDocker) => ({ containers: [...docker.containers.keys()], volumes: [...docker.volumes.keys()], images: [...docker.images.keys()] });
const USERS_OWN = { containers: ["my-postgres", "my-dev"], volumes: ["pgdata", "nd-notes"], images: ["i5", "i6"] };

let root: string;
let dir: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nd-detach-"));
  dir = join(root, "nd-runtime");
  await mkdir(dir);
  await writeFile(join(dir, "device-key.jwk"), "{}");
  await writeFile(join(root, "users-file.txt"), "mine");
  await writeFile(join(root, "nd-runtime.service"), "[Service]");
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** `answers` を順に答える。足りなければ q でやめる */
function depsOf(docker: FakeDocker, answers: string[], over: Partial<DetachDeps> = {}) {
  const lines: string[] = [];
  const asked: string[] = [];
  let now = Date.parse("2026-12-27T03:30:00.000Z");
  const deps: DetachDeps = {
    dir,
    machineId: MACHINE_ID,
    collectorName: COLLECTOR,
    docker: docker.runner,
    out: (line) => void lines.push(line),
    now: () => now,
    wait: async (ms) => void (now += ms),
    interactive: true,
    ask: async (question) => {
      asked.push(question);
      return answers.shift() ?? "q";
    },
    exportRoot: join(root, "nd-factory-export"),
    pcName: "Taro's Mac",
    reserve: createReserve({ dir, sizeBytes: 4096 }),
    serviceFile: join(root, "nd-runtime.service"),
    removeService: async () => {
      await rm(join(root, "nd-runtime.service"));
      return true;
    },
    ...over,
  };
  return { deps, lines, asked, text: () => lines.join("\n") };
}
const exists = async (path: string): Promise<boolean> => await access(path).then(() => true, () => false);

describe("選ぶまで消さない", () => {
  it("止めた後に、セッションとリポジトリごとの数を出す。選んでいないものが 1 つでもあれば、消すコマンドを打たない", async () => {
    const docker = fakeDocker({ [A]: [WEB], [B]: [WEB, FILES] });
    const { deps, text } = depsOf(docker, ["d", "d", "q"]);
    expect(await detachMachine(deps)).toBe(1);
    expect(text()).toContain(`セッション ${A}（acme/web） web: 未コミット 2・未 push 1・stash 0`);
    expect(text()).toContain("リポジトリの外に置いたファイル: 1 個");
    expect([...docker.containers.values()].filter((c) => c.running && c.machine === MACHINE_ID)).toEqual([]);
    expect(removals(docker)).toEqual([]);
    expect([await exists(dir), await exists(deps.serviceFile)]).toEqual([true, true]);
    expect((await readStopMark(dir))?.phase).toBe("stopped");
  });

  it("空の答えと、選べない残し方では進まずに聞き直す", async () => {
    const docker = fakeDocker({ [A]: [FILES] });
    const { deps, asked } = depsOf(docker, ["", "y", "p"]);
    expect(await detachMachine(deps)).toBe(1);
    expect(asked).toHaveLength(4);
    expect(asked[0]).not.toContain("push");
    expect(removals(docker)).toEqual([]);
  });

  it("よけてある前の作業場所しか残っていなくても、書き出すか捨てるかを選ぶまで進まない", async () => {
    const docker = fakeDocker({ [A]: [EARLIER] });
    const { deps, asked, text } = depsOf(docker, ["", "p"]);
    expect(await detachMachine(deps)).toBe(1);
    expect(text()).toContain("前の作業場所（.nd/earlier/20261201T000000Z）: ファイル 7 個");
    expect(asked).toHaveLength(3);
    expect(asked[0]).not.toContain("push");
    expect(removals(docker)).toEqual([]);
  });

  it("中を読めない作業場所も、捨てると選ぶまで進まない", async () => {
    const docker = fakeDocker();
    const broken: CommandRunner = async (args, opts) => (args[0] === "run" ? { code: 1, stdout: "", stderr: "" } : await docker.runner(args, opts));
    const { deps, asked, text } = depsOf(docker, ["p", "e"], { docker: broken });
    expect(await detachMachine(deps)).toBe(1);
    expect(text()).toContain("数えられません");
    expect(asked).toHaveLength(3);
    expect(removals(docker)).toEqual([]);
  });

  it("消す直前の確認は 1 回だけ出し、断れば何も消さない", async () => {
    const docker = fakeDocker({ [A]: [WEB] });
    const { deps, asked, text } = depsOf(docker, ["d", ""]);
    expect(await detachMachine(deps)).toBe(1);
    expect(asked.filter((q) => q.includes("削除しますか"))).toHaveLength(1);
    expect(text()).toContain("ほかのコンテナ 2 個");
    expect(removals(docker)).toEqual([]);
  });

  it.each([
    ["残し方を選んでいる間", "をどうしますか"],
    ["消す直前の確認を待つ間", "削除しますか"],
  ])("%sに変わったら一覧へ戻り、変わったものだけを聞き直す", async (_name, moment) => {
    const docker = fakeDocker({ [A]: [WEB], [B]: [FILES] });
    const { deps, asked } = depsOf(docker, []);
    let changed = false;
    const ask = async (question: string): Promise<string> => {
      asked.push(question);
      if (changed) return "q";
      // 2 件目を選んだ後か、確認に答えたときに変わる
      if (question.includes(moment) && asked.length >= 2) {
        docker.rows[A] = [["repo", "web", "https://github.com/acme/web.git", 3, 1, 0, 0, "d9"]];
        changed = true;
      }
      return question.includes("削除しますか") ? "y" : "d";
    };
    expect(await detachMachine({ ...deps, ask })).toBe(1);
    expect(changed).toBe(true);
    expect(asked.at(-1)).toMatch(/^1\. /);
    expect(removals(docker)).toEqual([]);
  });

  it("端末でなければ、止めもせずに終わる", async () => {
    const docker = fakeDocker();
    expect(await detachMachine(depsOf(docker, [], { interactive: false }).deps)).toBe(1);
    expect(docker.calls).toEqual([]);
  });

  it("止まったと確かめられなければ、先へ進まない", async () => {
    const docker = fakeDocker({ [A]: [WEB] });
    const stuck: CommandRunner = async (args, opts) => (args[0] === "stop" ? { code: 1, stdout: "", stderr: "" } : await docker.runner(args, opts));
    const { deps, asked } = depsOf(docker, ["d", "y"], { docker: stuck });
    expect(await detachMachine(deps)).toBe(1);
    expect(asked).toEqual([]);
    expect(removals(docker)).toEqual([]);
  });
});

describe("選んだとおりに残す", () => {
  it("push は新しいブランチへ、書き出しは PC の新しいフォルダへ行い、前に書き出したものを上書きしない", async () => {
    const docker = fakeDocker({ [A]: [WEB], [B]: [WEB] });
    const { deps, text } = depsOf(docker, ["p", "e", "y"]);
    // 実行する PC の日付（sv-SE は YYYY-MM-DD の形）
    const day = new Date(deps.now()).toLocaleDateString("sv-SE");
    await mkdir(join(deps.exportRoot, day, "web"), { recursive: true });
    expect(await detachMachine(deps)).toBe(0);
    expect(docker.scripts[0]).toEqual(["push", "/work", "web", expect.stringMatching(new RegExp(`^nd-detach/Taro-s-Mac/${day}-\\d{6}-1$`)), expect.any(String), "https://github.com/acme/web.git"]);
    expect(await readFile(join(deps.exportRoot, day, "web-2", "repository.bundle"), "utf8")).toBe("saved");
    expect(await readdir(join(deps.exportRoot, day, "web"))).toEqual([]);
    expect(text()).toContain("web-2");
  });

  it("よけてある前の作業場所は、時刻の付いたフォルダへ、その分だけを書き出す", async () => {
    const docker = fakeDocker({ [A]: [EARLIER] });
    const { deps } = depsOf(docker, ["e", "y"]);
    const day = new Date(deps.now()).toLocaleDateString("sv-SE");
    expect(await detachMachine(deps)).toBe(0);
    expect(docker.scripts[0]).toEqual(["/work", expect.any(String), ".nd/earlier/20261201T000000Z"]);
    expect(await readdir(join(deps.exportRoot, day))).toEqual(["earlier-20261201T000000Z"]);
  });

  it("push に失敗したら理由を出して選び直させ、済んだものはもう一度行わない", async () => {
    const docker = fakeDocker({ [A]: [WEB], [B]: [WEB] });
    const answers = ["d", "p", "d", "y"];
    const { deps, asked, text } = depsOf(docker, answers);
    docker.failSaves(true);
    expect(await detachMachine(deps)).toBe(0);
    expect(text()).toContain("push を断りました");
    expect(asked.map((q) => q.slice(0, 2))).toEqual(["1.", "2.", "2.", "削除"]);
  });

  it("作業場所は読むだけでマウントし、GitHub のログインは push にだけ渡す", async () => {
    const docker = fakeDocker({ [A]: [WEB], [B]: [WEB] });
    await detachMachine(depsOf(docker, ["p", "e", "y"]).deps);
    const runs = docker.calls.filter(([first]) => first === "run").map((args) => args.join(" "));
    expect(runs.every((run) => /dst=\/work,readonly/.test(run) && run.includes("--cap-drop ALL"))).toBe(true);
    expect(runs.filter((run) => run.includes("nd-auth-"))).toHaveLength(1);
    expect(runs.filter((run) => !run.includes("nd-auth-")).every((run) => run.includes("--network none"))).toBe(true);
  });
});

describe("切り離した後", () => {
  it("nd-factory のコンテナ・ボリューム・イメージ・予備タンク・常駐・状態ディレクトリが残らず、利用者のものは残る", async () => {
    const docker = fakeDocker();
    const { deps, text } = depsOf(docker, ["y"]);
    expect(await createReserve({ dir, sizeBytes: 4096 }).create(dir)).toBe("created");
    expect(await detachMachine(deps)).toBe(0);
    expect(kept(docker)).toEqual(USERS_OWN);
    expect(await readdir(root)).toEqual(["users-file.txt"]);
    expect(text()).toContain("切り離しました");
    expect(text()).toContain("フロントの所有PC で、このPC の登録を解除してください");
  });

  it("動いているものを強制で消すことも、全体の掃除もしない", async () => {
    const docker = fakeDocker();
    await detachMachine(depsOf(docker, ["y"]).deps);
    expect(removals(docker).flat().filter((a) => /^(?:-f|--force|prune)$/.test(a))).toEqual([]);
  });

  it("会話の受け渡しのボリュームを利用者のコンテナが使っていれば、先に知らせ、残ったものの名前を出して、続きを行えるように状態を残す", async () => {
    const docker = fakeDocker();
    docker.containers.get("my-dev")?.volumes.push(RELAY);
    const first = depsOf(docker, ["y"]);
    expect(await detachMachine(first.deps)).toBe(1);
    expect(first.text()).toMatch(/先にコンテナを削除してください: my-dev/);
    expect(first.text()).toContain(`  - ${RELAY}`);
    expect(first.text()).not.toContain("切り離しました");
    expect([...docker.containers.keys()]).toEqual(USERS_OWN.containers);
    expect(await exists(join(dir, "device-key.jwk"))).toBe(true);

    docker.containers.delete("my-dev");
    const second = depsOf(docker, ["y"], { removeService: async () => true });
    expect(await detachMachine(second.deps)).toBe(0);
    expect(await exists(dir)).toBe(false);
  });

  it("同じ Docker に別の登録のものがあれば、それと、一緒に使っているものに触れない", async () => {
    const docker = fakeDocker();
    docker.containers.set("nd-other", { machine: OTHER_MACHINE, role: "session", image: "nd-session:1", running: true, volumes: ["nd-other-work", RELAY] });
    docker.volumes.set("nd-other-work", { machine: OTHER_MACHINE });
    expect(await detachMachine(depsOf(docker, ["y"]).deps)).toBe(0);
    expect(kept(docker)).toEqual({ containers: [COLLECTOR, ...USERS_OWN.containers, "nd-other"], volumes: [RELAY, ...USERS_OWN.volumes, "nd-other-work"], images: ["i1", "i2", "i3", "i4", ...USERS_OWN.images] });
  });

  it("収集コンテナと同じ名前でも、利用者が別のイメージで作ったコンテナは消さない", async () => {
    const docker = fakeDocker();
    docker.containers.set(COLLECTOR, { image: "my-image", running: false, volumes: [] });
    expect(await detachMachine(depsOf(docker, ["y"]).deps)).toBe(0);
    expect([...docker.containers.keys()]).toContain(COLLECTOR);
  });

  it("会話の表示で hook を置いたコンテナは、動いていれば hook を消し、止まっていれば起こさずに名前を出す", async () => {
    const docker = fakeDocker();
    const choice = (name: string) => ({ unit: name, container_id: `${name}-abc123`, shown: true, installed: { docker_container_id: `id-${name}`, name } });
    await writeFile(join(dir, "state.json"), JSON.stringify({ dev_container_choices: [choice("my-dev"), choice("my-postgres"), choice("gone")] }));
    (docker.containers.get("my-postgres") as Container).running = false;
    const { deps, text } = depsOf(docker, ["y"]);
    expect(await detachMachine(deps)).toBe(1);
    expect(docker.hooks).toEqual(["id-my-dev"]);
    expect(text()).toContain("my-postgres の中の hook");
    expect(docker.calls.filter(([first]) => first === "start")).toEqual([]);
  });

  it("常駐サービスを消せないか、常駐がまだ動いていれば、コンテナとボリュームを消さない", async () => {
    const docker = fakeDocker();
    expect(await detachMachine(depsOf(docker, ["y"], { removeService: async () => false }).deps)).toBe(1);
    await writeFile(join(dir, "lock"), String(process.pid));
    const running = depsOf(docker, ["y"]);
    expect(await detachMachine(running.deps)).toBe(1);
    expect(running.text()).toContain(`プロセス ${process.pid}`);
    expect(removals(docker)).toEqual([]);
  });
});
