import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEV_CONTAINERS_MAX } from "@nd-factory/contracts/rows/local";
import type { CommandRunner } from "../src/command.ts";
import { type DevContainerHints, devContainersCommand, devContainersInputCommand, type ProbeCache, readDevContainerChoices, scanDevContainers } from "../src/dev-containers.ts";
import { writeState } from "../src/state.ts";
import { fakeIo, MACHINE_ID } from "./support.ts";

// 開発コンテナの持ち主の判定と一覧（#792）。本物の docker は打たず、コンテナの値と、フォルダとソケットの持ち主を渡す

const ME = 1000;
const OTHER = 2000;
const READY = "claude\nv24.1.0 /usr/bin/node\nend\n";
const idOf = (n: number): string => n.toString(16).padStart(64, "0");

type Box = { name: string; labels?: Record<string, string>; running?: boolean; paused?: boolean; startedAt?: string; readOnly?: boolean; probe?: string | number };

/** 偽の docker。コンテナの ID は、並びの番号から決める。`execs` に、中でコマンドを動かしたコンテナの名前を残す */
function fakeDocker(boxes: Box[], host = "unix:///var/run/docker.sock") {
  const execs: string[] = [];
  const at = (id: string): Box => boxes[Number.parseInt(id, 16) - 1]!;
  const run: CommandRunner = async (args) => {
    const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" });
    if (args[0] === "ps") return ok(boxes.map((_, i) => `${idOf(i + 1)}\n`).join(""));
    if (args[0] === "context") return ok(`${host}\n`);
    if (args[0] === "container") {
      return ok(
        args
          .slice(4)
          .map((id) => {
            const box = at(id);
            return `${JSON.stringify({ id, name: `/${box.name}`, running: box.running ?? true, paused: box.paused ?? false, started_at: box.startedAt ?? "t1", read_only: box.readOnly ?? false, labels: box.labels ?? null })}\n`;
          })
          .join(""),
      );
    }
    const box = at(args[3]!);
    execs.push(box.name);
    const probe = box.probe ?? READY;
    return typeof probe === "number" ? { code: probe, stdout: "", stderr: "" } : ok(probe);
  };
  return { run, execs };
}

const OWNERS: Record<string, number> = { "/var/run/docker.sock": 0, "/run/user/1000/docker.sock": ME, "/home/me/web": ME, "/home/other/app": OTHER };
const ownerOf = async (path: string): Promise<number | null> => OWNERS[path] ?? null;
const compose = (folder: string, project = "web"): Record<string, string> => ({ "com.docker.compose.project": project, "com.docker.compose.project.working_dir": folder });
const MINE = compose("/home/me/web");
/** 一覧に出せるコンテナを、上限より `over` 件多く持つ PC */
const crowded = (over: number): Box[] => Array.from({ length: DEV_CONTAINERS_MAX + over }, (_, i) => ({ name: `dev-${String(i).padStart(3, "0")}`, labels: MINE }));
const NONE: DevContainerHints = { added: new Set(), known: new Set(), collected: new Set() };

async function scan(docker: ReturnType<typeof fakeDocker>, hints: Partial<DevContainerHints> = {}, cache: ProbeCache = new Map()) {
  const result = await scanDevContainers({ docker: docker.run, uid: ME, collectorName: "nd-relay-collector", ownerOf }, { ...NONE, ...hints }, cache);
  return {
    listed: Object.fromEntries((result?.listed ?? []).map((c) => [c.name, c.state])),
    excluded: Object.fromEntries((result?.excluded ?? []).map((c) => [c.name, c.reason])),
    items: result?.listed ?? [],
    remaining: result?.remaining,
  };
}

describe("自分のものの判定", () => {
  it("ほかの OS ユーザーのもの・確かめられないもの・nd ランタイムのものを外し、その中ではコマンドを 1 つも動かさない", async () => {
    const docker = fakeDocker([
      { name: "mine", labels: MINE },
      { name: "theirs", labels: compose("/home/other/app") },
      { name: "no-label" },
      { name: "folder-elsewhere", labels: compose("/home/gone/app") },
      { name: "relative", labels: compose("home/me/web") },
      { name: "conflict", labels: { ...MINE, "devcontainer.local_folder": "/home/other/app" } },
      { name: "nd-session", labels: { ...MINE, "dev.nd-factory.machine": MACHINE_ID } },
      { name: "nd-relay-collector", labels: MINE },
    ]);
    const { listed, excluded } = await scan(docker);
    expect(listed).toEqual({ mine: "not_installed" });
    expect(excluded).toEqual({ theirs: "not_mine", "no-label": "not_mine", "folder-elsewhere": "not_mine", relative: "not_mine", conflict: "not_mine", "nd-session": "managed", "nd-relay-collector": "managed" });
    expect(docker.execs).toEqual(["mine"]);
  });

  it("Docker のソケットが自分のものなら、ラベルの無いコンテナも自分のものとする。ソケットでない接続先ではしない", async () => {
    const boxes = [{ name: "no-label" }];
    expect((await scan(fakeDocker(boxes, "unix:///run/user/1000/docker.sock"))).listed).toEqual({ "no-label": "not_installed" });
    for (const host of ["tcp://127.0.0.1:2375", "ssh://me@example.com"]) expect((await scan(fakeDocker(boxes, host))).excluded).toEqual({ "no-label": "not_mine" });
  });
});

describe("一覧の状態", () => {
  it("未設置・表示中・Node.js 24 以降が無い・書き込めない・停止中を見分け、Claude Code の無いものを外す", async () => {
    const docker = fakeDocker([
      { name: "new", labels: MINE },
      { name: "collected", labels: MINE },
      { name: "old-node", labels: MINE, probe: "claude\nv18.20.0 /a/node\nv22.1.0 /b/node\nend\n" },
      { name: "no-node", labels: MINE, probe: "claude\nend\n" },
      { name: "read-only", labels: MINE, readOnly: true },
      { name: "stopped", labels: MINE, running: false },
      { name: "paused", labels: MINE, paused: true },
      { name: "never-seen", labels: MINE, running: false },
      { name: "db", labels: MINE, probe: "end\n" },
      { name: "no-shell", labels: MINE, probe: 127 },
      { name: "broken", labels: MINE, probe: 1 },
    ]);
    const { listed, excluded } = await scan(docker, { collected: new Set([idOf(2)]), known: new Set([idOf(6), idOf(7)]) });
    expect(listed).toEqual({ new: "not_installed", collected: "shown", "old-node": "node_missing", "no-node": "node_missing", "read-only": "read_only", stopped: "stopped", paused: "stopped" });
    expect(excluded).toEqual({ "never-seen": "not_seen_running", db: "no_claude", "no-shell": "no_claude", broken: "unreadable" });
  });

  it("送る値に、フォルダのパスを含めない", async () => {
    const { items } = await scan(fakeDocker([{ name: "a", labels: MINE }, { name: "b", labels: { "devcontainer.local_folder": "/home/me/web" } }]));
    expect(items.map((c) => c.source)).toEqual([{ kind: "compose", name: "web" }, { kind: "devcontainer", name: "web" }]);
    expect(JSON.stringify(items)).not.toContain("/home");
  });

  it("コンテナの中は 1 回だけ見る。起動し直したものと、確かめられなかったものは見直す", async () => {
    const boxes: Box[] = [{ name: "a", labels: MINE }, { name: "b", labels: MINE, probe: 1 }];
    const docker = fakeDocker(boxes);
    const cache: ProbeCache = new Map();
    await scan(docker, {}, cache);
    await scan(docker, {}, cache);
    expect(docker.execs).toEqual(["a", "b", "b"]);
    boxes[0]!.startedAt = "t2";
    await scan(docker, {}, cache);
    expect(docker.execs.filter((name) => name === "a")).toHaveLength(2);
  });

  it.each([
    ["上限ちょうど", 0],
    ["上限より 3 件多い", 3],
  ])("一覧を上限で切り、残りの数を返す。外したコンテナは数えない: %s（#3931）", async (_name, over) => {
    const { items, remaining } = await scan(fakeDocker([...crowded(over), { name: "others-db" }]));
    expect([items.length, remaining]).toEqual([DEV_CONTAINERS_MAX, over]);
  });

  it("docker を使えなければ null", async () => {
    const docker: CommandRunner = async () => Promise.reject(Object.assign(new Error("spawn docker ENOENT"), { code: "ENOENT" }));
    expect(await scanDevContainers({ docker, uid: ME, collectorName: "c", ownerOf }, NONE, new Map())).toBeNull();
  });
});

describe("nd-runtime dev-containers", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "nd-runtime-dev-"));
    await writeState(dir, { machine_id: MACHINE_ID, dev_containers: [{ docker_container_id: idOf(2), shown: false }] });
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const boxes: Box[] = [{ name: "mine", labels: MINE }, { name: "sleeping", labels: MINE, running: false }, { name: "run-by-hand" }, { name: "db", labels: MINE, probe: "end\n" }, { name: "nd-session", labels: { "dev.nd-factory.machine": MACHINE_ID } }];
  const command = async (add: string | null, docker = fakeDocker(boxes)) => {
    const fake = fakeIo({ home: dir });
    const code = await devContainersCommand(dir, add, fake.io, { docker: docker.run, ownerOf, nowMs: () => 7 });
    return { code, out: fake.out, err: fake.err.join("\n") };
  };
  const lineOf = (out: string[], name: string) => out.find((line) => line.startsWith(`  ${name}:`));

  it("一覧に出すものと、外したものを理由と一緒に出し、run に見直しを知らせる", async () => {
    const { code, out } = await command(null);
    expect(code).toBe(0);
    const border = out.findIndex((line) => line.startsWith("フロントに出さないコンテナ"));
    expect(out.slice(0, border).join("\n")).toMatch(/mine[^]*sleeping: 停止中/);
    const excluded = out.slice(border);
    expect(lineOf(excluded, "run-by-hand")).toContain("自分のコンテナと確認できません");
    expect(lineOf(excluded, "db")).toContain("Claude Code がありません");
    expect(lineOf(excluded, "nd-session")).toContain("nd ランタイムが作成した");
    expect(await readDevContainerChoices(dir)).toEqual({ added: [], rechecked_at: 7, input: false });
    expect(out.at(-1)).toContain("許可していません");
  });

  it("一覧を上限で切ったときだけ、残りの数と全部を見る方法を出す（#3931）", async () => {
    const rest = async (over: number) => (await command(null, fakeDocker(crowded(over)))).out.filter((line) => line.includes("docker ps --all"));
    expect(await rest(0)).toEqual([]);
    expect(await rest(3)).toEqual([expect.stringContaining("ほかに 3 件")]);
  });

  it("input on と off で送信と回答の許しを替え、add で選んだものを保つ。登録していなければ断る（#794）", async () => {
    await command("run-by-hand");
    const set = (input: boolean, at = dir) => devContainersInputCommand(at, input, fakeIo({ home: at }).io);
    expect(await set(true)).toBe(0);
    expect(await readDevContainerChoices(dir)).toEqual({ added: [idOf(3)], rechecked_at: 7, input: true });
    // 一覧の見直しは、許しを替えない
    expect((await command(null)).out.at(-1)).toContain("許可しています");
    expect(await set(false)).toBe(0);
    expect(await readDevContainerChoices(dir)).toMatchObject({ added: [idOf(3)], input: false });
    expect(await set(true, join(dir, "unregistered"))).toBe(1);
  });

  it("add は、コンテナを ID で覚えて一覧に出す。同じ名前で作り直したものは含めない", async () => {
    const { code, out } = await command("run-by-hand");
    expect(code).toBe(0);
    expect(lineOf(out, "run-by-hand")).toContain("起動中");
    const { added } = await readDevContainerChoices(dir);
    expect(added).toEqual([idOf(3)]);
    const recreated = fakeDocker([{ name: "x" }, { name: "y" }, { name: "z" }, { name: "run-by-hand" }]);
    expect((await scan(recreated, { added: new Set(added) })).excluded["run-by-hand"]).toBe("not_mine");
  });

  it("add は、無いコンテナと、nd ランタイムのコンテナを断る", async () => {
    for (const name of ["nothing", "nd-session"]) {
      const { code, err } = await command(name);
      expect(code).toBe(1);
      expect(err).toContain(name);
    }
    expect((await readDevContainerChoices(dir)).added).toEqual([]);
  });
});
