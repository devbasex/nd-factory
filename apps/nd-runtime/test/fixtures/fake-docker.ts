import type { CommandResult, CommandRunner } from "../../src/command.ts";
import { sessionNames } from "../../src/session-containers.ts";
import { MACHINE_ID } from "../support.ts";

export const SES = "ses_01890a5d-ac96-774b-bcce-0000000000a1" as const;
export const SES2 = "ses_01890a5d-ac96-774b-bcce-0000000000a2" as const;
export const NAMES = sessionNames(SES, MACHINE_ID);
export const COMMIT = "0123456789abcdef0123456789abcdef01234567";

/** paused は、一時停止で凍っているか。本物と同じく、`running` は真のままにする */
export type Made = { running: boolean; paused?: boolean; labels: Record<string, string>; args: string[]; memory?: number };
export const ok = (stdout = ""): CommandResult => ({ code: 0, stdout, stderr: "" });
export const bad = (code: number, stderr: string): CommandResult => ({ code, stdout: "", stderr });

/** 偽の Docker のイメージの ID。タグごとに別のイメージとみなす */
const imageId = (tag: string): string => `sha256:${tag}`;

/** 偽の Docker。コンテナ・ボリューム・イメージを持ち、本物と同じく、同じ名前の 2 つ目を拒む。session.sh の手順の結果は `scripts` で替える */
export function fakeDocker() {
  const fake = {
    version: "29.4.3",
    /** `docker info` の MemTotal。空なら読めない */
    memTotal: "",
    /** コンテナの中の `/proc/self/uid_map`。空なら読めない */
    uidMap: "",
    /** サイドカーが起動してすぐ終わるときの、サイドカーの出力 */
    sidecarError: null as string | null,
    /** サイドカーの cgroup の `oom_kill` */
    memoryKills: 0,
    containers: new Map<string, Made>(),
    volumes: new Map<string, Record<string, string>>([["nd-relay", {}]]),
    images: new Set<string>(),
    /** 組み立て直して名前の外れた、nd ランタイムのラベルの付いたイメージの ID */
    dangling: [] as string[],
    /** イメージを組み立てた時刻（`image inspect` の Created）。無いタグは読めないものとする */
    created: new Map<string, string>(),
    /** 公開のイメージを取った後の、手元のイメージの ID */
    latest: new Map<string, string>(),
    calls: [] as string[][],
    inputs: [] as { args: string[]; input: string }[],
    /** コンテナに、後から渡した値を読む読み込みのスクリプトがあるか。無いものは、この仕組みの前のコンテナとみなす */
    loader: false,
    /**
     * 作業場所（/work。持ち主はセッションの利用者 node、755）へ書けない利用者。セッションのコンテナは `--cap-drop ALL` で動くので、
     * 0 番でも CAP_DAC_OVERRIDE が無く、他人のディレクトリには書けない（#1886）
     */
    workDenied: new Set(["0"]),
    /** 止まっていたコンテナを始め直すときの `/tmp` の片付け（sh -c の手順を受け、残った数と量を返す） */
    clearTmp: (_script: string): CommandResult => ok("0 4\n"),
    scripts: { clone: ok("docker: no\n"), "plugins-keep": ok('{"placed":[],"removed":false}\n'), "project-dockerfile": ok(`${JSON.stringify({ commit: COMMIT, dockerfile: null })}\n`), unsaved: ok(JSON.stringify({ changes: 0, commits: 0, stashes: 0, unknown: false })) } as Record<string, CommandResult | (() => CommandResult)>,
    runner: (async (args, opts): Promise<CommandResult> => {
      fake.calls.push([...args]);
      if (opts?.input !== undefined) fake.inputs.push({ args: [...args], input: opts.input });
      const [first, second, third] = args as [string, string, string];
      const option = (name: string) => args.flatMap((arg, i) => (arg === name ? [String(args[i + 1])] : []));
      const labels = Object.fromEntries(option("--label").map((l) => l.split("=") as [string, string]));
      // 本物と同じく、凍ったコンテナへの exec は断る
      if (first === "exec" && [...fake.containers].some(([name, c]) => c.paused === true && args.includes(name))) return bad(1, "Error response from daemon: Container is paused, unpause the container before exec");
      const script = args.indexOf("/opt/nd-session/session.sh");
      if (script !== -1) {
        const result = fake.scripts[args[script + 1] ?? ""] ?? ok();
        return typeof result === "function" ? result() : result;
      }
      if (first === "exec" && args.includes("sh") && String(args.at(-2)).startsWith("/work/") && fake.workDenied.has(option("--user")[0] ?? "node")) return bad(2, `sh: 1: cannot create ${String(args.at(-2))}.1: Permission denied`);
      if (first === "version") return ok(`${fake.version}\n`);
      if (first === "info") return ok(`${fake.memTotal}\n`);
      if (first === "run" && args.at(-1) === "/proc/self/uid_map") return ok(fake.uidMap);
      if (first === "logs") return bad(0, fake.sidecarError ?? "");
      if (first === "exec" && third === "docker" && args[3] === "version" && fake.sidecarError !== null) return bad(1, "Cannot connect to the Docker daemon");
      if (first === "start" && second === NAMES.sidecar && fake.sidecarError !== null) return ok();
      if (first === "exec" && args[2] === "sh" && args[3] === "-c" && String(args[4]).includes("find /tmp")) return fake.clearTmp(String(args[4]));
      if (first === "exec" && args.at(-1) === "/opt/nd-session/secrets-env.sh") return fake.loader ? ok() : bad(1, "");
      if (first === "exec" && args.at(-1) === "/sys/fs/cgroup/memory.events") return ok(`max 9\noom 1\noom_kill ${fake.memoryKills}\noom_group_kill 0\n`);
      if (first === "update") {
        (fake.containers.get(String(args.at(-1))) as Made).memory = Number(option("--memory")[0]);
        return ok();
      }
      // 組み立て直して名前の外れたイメージは、偽の Docker では残らない
      if (first === "image" && second === "ls" && args.includes("dangling=true")) return ok(fake.dangling.join("\n"));
      // 一覧は名前の絞り込みを効かせず、すべてを返す（絞り込みの外のものにも触れないことを、呼ぶ側で確かめる）
      if (first === "image" && second === "ls") return ok([...fake.images].map((tag) => `${tag} ${imageId(tag)}`).join("\n"));
      if (first === "image" && second === "inspect" && third === "--format") {
        const tag = String(args.at(-1));
        // 組み立てたイメージの ID は、組み立てた時刻ごとに替わる（同じタグで組み立て直すと替わる）
        const id = fake.latest.get(tag) ?? (fake.images.has(tag) ? `sha256:${fake.created.get(tag) ?? tag}` : undefined);
        const value = id === undefined || args[3] === "{{.Id}}" ? id : `${id} ${fake.created.get(tag) ?? ""}`;
        return value === undefined ? bad(1, "No such image") : ok(`${value}\n`);
      }
      if (first === "image") return fake.images.has(third) ? ok() : bad(1, "No such image");
      if (first === "rmi") {
        for (const tag of args.slice(1)) fake.images.delete(tag);
        return ok();
      }
      if (first === "ps" && args.includes("--quiet")) return ok([...fake.containers.keys()].join("\n"));
      if (first === "container" && args.includes("{{.Image}}")) return ok(args.slice(4).map((name) => imageId(String(fake.containers.get(name)?.args.at(-1)))).join("\n"));
      if (first === "build") {
        fake.images.add(option("--tag")[0] ?? "");
        fake.created.set(option("--tag")[0] ?? "", new Date(Date.now() + fake.calls.length).toISOString());
        return ok();
      }
      if (first === "container" && args.includes("--format")) {
        const found = fake.containers.get(String(args.at(-1)));
        // 決めた操作が、打つ前に相手を確かめる読み取り。ID は名前と同じにする。始める手順を通さずに配置だけを見るテストのために、まだ作っていないセッションのコンテナも自分のものと答える（断る場合は session-operations.test.ts が見る）
        if (found === undefined && third === "--format" && String(args[3]).includes("{{.Id}}") && args.at(-1) === NAMES.container) return ok(`${NAMES.container} ${MACHINE_ID} session\n`);
        if (found === undefined) return bad(1, "Error: No such container");
        if (args.some((a) => a.includes("{{.Id}}"))) return ok(`${String(args.at(-1))} ${found.labels["dev.nd-factory.machine"]} ${found.labels["dev.nd-factory.role"]}\n`);
        if (args.includes("{{.State.Running}} {{.State.Paused}}")) return ok(`${found.running} ${found.paused === true}\n`);
        // 収集コンテナは、作ったイメージの名前を `sh` の前に持つ。ID は作った名前ごとに 1 つとする
        const from = found.args[found.args.indexOf("sh") - 1] ?? "";
        return ok(args.some((a) => a.includes("{{.Config.Image}}")) ? `${found.running} sha256:${from} ${from}\n` : `${found.running}\n`);
      }
      if (first === "container") {
        const found = fake.containers.get(third);
        return found === undefined ? bad(1, "Error: No such container") : ok(JSON.stringify([{ Config: { Labels: found.labels, Env: found.args.flatMap((arg, i) => (found.args[i - 1] === "--env" ? [arg] : [])) }, State: { Running: found.running, Paused: found.paused === true }, Mounts: found.args.flatMap((arg) => (/^type=volume/.test(arg) ? [{ Destination: /,dst=([^,]+)/.exec(arg)?.[1] }] : [])), Image: "sha256:made", HostConfig: { Memory: found.memory ?? 0, Tmpfs: found.args.includes("--tmpfs") ? { "/run/nd-secrets": "" } : null } }]));
      }
      if (first === "volume" && second === "inspect") {
        const found = fake.volumes.get(third);
        return found === undefined ? bad(1, "Error: no such volume") : ok(JSON.stringify([{ Labels: found }]));
      }
      if (first === "volume" && second === "create") fake.volumes.set(String(args.at(-1)), fake.volumes.get(String(args.at(-1))) ?? labels);
      if (first === "volume" && second === "rm") fake.volumes.delete(third);
      if (first === "create" || (first === "run" && args.includes("--detach"))) {
        const name = option("--name")[0] ?? "";
        if (fake.containers.has(name)) return bad(1, `Conflict. The container name "/${name}" is already in use`);
        fake.containers.set(name, { running: first === "run", labels, args: [...args], memory: Number(option("--memory")[0] ?? 0) });
      }
      if (first === "pause" || first === "unpause") {
        const found = fake.containers.get(second);
        if (found?.running !== true || (found.paused === true) !== (first === "unpause")) return bad(1, `Error response from daemon: cannot ${first} ${second}`);
        found.paused = first === "pause";
      }
      if (first === "start" || first === "stop") (fake.containers.get(second) as Made).running = first === "start";
      if (first === "rm") fake.containers.delete(String(args.at(-1)));
      if (first === "ps") {
        // ラベルの絞り込み（label=<キー>=<値>）にすべて当たるもの
        const wanted = option("--filter").flatMap((f) => {
          const [, key, value] = /^label=(.+?)=(.+)$/.exec(f) ?? [];
          return key === undefined ? [] : [{ key, value }];
        });
        const found = [...fake.containers.entries()].filter(([, c]) => wanted.every(({ key, value }) => c.labels[key] === value));
        if (args.includes("status=running")) return ok(found.flatMap(([, c]) => (c.running && c.paused !== true ? [c.labels["dev.nd-factory.session"]] : [])).join("\n"));
        if (args.includes("{{.Names}}")) return ok(found.map(([name]) => name).join("\n"));
        if (args.includes('{{.Label "dev.nd-factory.repository"}}')) return ok(found.map(([, c]) => c.labels["dev.nd-factory.repository"] ?? "").join("\n"));
        return ok(found.map(([, c]) => `${c.labels["dev.nd-factory.session"]} ${c.paused === true ? "paused" : c.running ? "running" : "exited"}`).join("\n"));
      }
      return ok();
    }) as CommandRunner,
  };
  return fake;
}

export type FakeDocker = ReturnType<typeof fakeDocker>;

/** このマシンの動いているセッションのコンテナを `count` 個置く */
export function seedSessions(docker: FakeDocker, count: number): void {
  for (let n = 1; n <= count; n += 1) {
    const session = `ses_01890a5d-ac96-774b-bcce-${String(n).padStart(12, "0")}`;
    docker.containers.set(sessionNames(session, MACHINE_ID).container, { running: true, labels: { "dev.nd-factory.machine": MACHINE_ID, "dev.nd-factory.role": "session", "dev.nd-factory.session": session }, args: [] });
  }
}
