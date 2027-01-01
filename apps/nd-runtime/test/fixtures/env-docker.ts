import type { CommandResult, CommandRunner } from "../../src/command.ts";
import { LOCAL_ENV_LABEL } from "../../src/local-env/containers.ts";
import { ok } from "./fake-docker.ts";

/** PC にあるイメージ。`unique` と `shared` は、ほかのイメージと共有しない量と、する量（バイト） */
type FakeImage = { id: string; unique: number; shared: number };
type FakeVolume = { env: string; kind: string; bytes: number };
type FakeCache = { id: string; parent?: string; bytes: number; createdAt: number; lastUsedAt: number };
type FakeBuild = { env?: string; from: number; to: number };
const GB = 1_000_000_000;
const NOT_FOUND: CommandResult = { code: 1, stdout: "", stderr: "Error response from daemon: No such image" };
const failed = (stderr = ""): CommandResult => ({ code: 1, stdout: "", stderr });
const dockerTime = (ms: number): string => new Date(ms).toISOString().replace("T", " ").replace("Z", " +0000 UTC");

type Fake = { env: string; settings?: string; status: string; exit: number; restarts: number; startedAt: string };
const lines = (rows: Iterable<string>): CommandResult => ok([...rows].map((row) => `${row}\n`).join(""));
const after = (args: readonly string[], flag: string): string => args[args.indexOf(flag) + 1] ?? "";

/** コンテナ・ボリューム・ネットワークを覚える、偽の Docker */
export function fakeEnvDocker(now: () => number) {
  const containers = new Map<string, Fake>();
  const labeled = { volume: new Map<string, string>(), network: new Map<string, string>(), image: new Map<string, string>() };
  const ports = new Map<string, string>();
  /** `logs --follow` で読み続けているもの。受付のコンテナの名前で引く */
  const followers = new Map<string, { take: (text: string) => void; end: () => void }>();
  const state = {
    containers,
    labeled,
    memoryGb: 16,
    /** 受付の記録 */
    gateLog: "",
    /** 「起こす」を、次に解くまで待たせる */
    hold: null as Promise<void> | null,
    /** 待たせている所に着いた */
    held: (): void => undefined,
    /** 止まったセッションのコンテナの、Docker が持つ終わりの時刻 */
    finishedAt: "",
    /** PC にあるイメージ。名前か ID で引く。無い名前は、レジストリにあるものとして取れる */
    images: new Map<string, FakeImage>(),
    /** レジストリの、圧縮した層。無い名前は、大きさを読めない */
    registry: new Map<string, readonly { digest: string; size: number }[]>(),
    /** ボリュームの種類と量 */
    volumes: new Map<string, FakeVolume>(),
    cache: [] as FakeCache[],
    builds: [] as FakeBuild[],
    /** 写すコードの量 */
    codeBytes: 0,
    /** Docker が答えないイメージの操作 */
    isImageUnread: false,
    /** 起きてもすぐ落ちるサービス */
    broken: false,
    alive: (): string[] => [...containers].filter(([, { status }]) => status === "running").map(([name]) => name),
    /** PC か Docker の再起動 */
    reboot: (): void => containers.forEach((container) => (container.status = "exited")),
    /** 開く URL が受付に届いた */
    opened: (number: string): void => {
      const line = `${JSON.stringify({ msg: "handled request", ts: now() / 1000, duration: 0, status: 303, opened_number: number })}\n`;
      state.gateLog += line;
      for (const { take } of followers.values()) take(line);
    },
    /** 受付の記録を読み続けているコンテナ */
    followed: (): string[] => [...followers.keys()],
    requested: (atMs: number, tookMs = 0): void => {
      state.gateLog += `${JSON.stringify({ msg: "handled request", ts: (atMs + tookMs) / 1000, duration: tookMs / 1000, status: 200 })}\n`;
    },
  };
  const envOf = (args: readonly string[]): string => (args.find((arg) => arg.startsWith(`label=${LOCAL_ENV_LABEL}=`)) ?? "").split("=")[2] ?? "";
  const run = async (args: readonly string[]): Promise<CommandResult> => {
    if (!args.includes("--detach")) return ok();
    if (state.hold !== null) {
      state.held();
      await state.hold;
    }
    const env = after(args, "--label").split("=")[1]!;
    const service = args.includes("--network-alias");
    containers.set(after(args, "--name"), { env, settings: after(args, "--env"), status: state.broken && service ? "exited" : "running", exit: state.broken && service ? 3 : 0, restarts: 0, startedAt: new Date(now()).toISOString() });
    return ok();
  };
  /** コンテナが使っているイメージの名前 */
  const inUse = new Map<string, readonly string[]>();
  const image = (args: readonly string[]): CommandResult => {
    const [, second = "", , format = ""] = args;
    if (second === "rm") {
      for (const target of args.slice(2)) {
        const found = state.images.get(target) ?? [...state.images.values()].find(({ id }) => id === target);
        if (found === undefined) return NOT_FOUND;
        if ([...inUse].some(([name, refs]) => containers.has(name) && refs.includes(target))) return failed("conflict");
        for (const [ref, { id }] of [...state.images]) if (ref === target || (id === target && ref === `<none>@${id}`)) state.images.delete(ref);
      }
      return ok();
    }
    if (second !== "inspect") return ok();
    if (state.isImageUnread) return failed("Cannot connect to the Docker daemon");
    if (format === "{{json .Config}}") return ok("{}");
    const rows = args.slice(4).map((name) => state.images.get(name) ?? [...state.images.values()].find(({ id }) => id === name));
    if (rows.includes(undefined)) return NOT_FOUND;
    if (format === "{{json .RepoTags}}") return ok(JSON.stringify([...state.images].flatMap(([ref, { id }]) => (id === rows[0]!.id && !ref.startsWith("<none>") ? [ref] : []))));
    return lines(rows.map((row) => (format === "{{.Id}}" ? row!.id : `${row!.id} ${row!.unique + row!.shared}`)));
  };
  const df = (): CommandResult =>
    ok(
      JSON.stringify({
        Images: [...state.images.values()].map(({ id, unique, shared }) => ({ ID: id, UniqueSize: `${unique}B`, SharedSize: `${shared}B` })),
        Containers: [...containers.values()].map(({ env }) => ({ Labels: `${LOCAL_ENV_LABEL}=${env}`, Size: "1MB (virtual 1GB)" })),
        Volumes: [{ Labels: "", Size: "9GB" }, ...[...state.volumes.values()].map(({ env, kind, bytes }) => ({ Labels: `${LOCAL_ENV_LABEL}=${env},${LOCAL_ENV_LABEL}.kind=${kind}`, Size: `${bytes}B` }))],
        BuildCache: state.cache.map(({ id, parent, bytes, createdAt, lastUsedAt }) => ({ ID: id, Parent: parent ?? "", Size: `${bytes}B`, Shared: "false", CreatedAt: dockerTime(createdAt), LastUsedAt: dockerTime(lastUsedAt) })),
      }),
    );
  const buildx = (args: readonly string[]): CommandResult => {
    if (args[1] === "prune") {
      const pattern = new RegExp(args.at(-1)!.replace("id~=", ""));
      state.cache = state.cache.filter(({ id }) => !pattern.test(id));
      return ok();
    }
    if (args[2] === "ls") return lines(state.builds.map((_, index) => String(index)));
    const { env, from, to } = state.builds[Number(args.at(-1))]!;
    return ok(JSON.stringify({ StartedAt: new Date(from).toISOString(), CompletedAt: new Date(to).toISOString(), Labels: env === undefined ? null : [{ Name: LOCAL_ENV_LABEL, Value: env }] }));
  };
  const manifest = (ref: string): CommandResult => {
    // 名前は PC の種類ごとの一覧、`@` の付いたものは 1 つの種類の層
    if (ref.includes("@")) return ok(JSON.stringify({ layers: [...state.registry].find(([name]) => ref === `${name.split(":")[0]}@sha256:${name}`)?.[1] }));
    const platforms = [["linux", "s390x", "sha256:other"], ["linux", "arm64", `sha256:${ref}`]].map(([os, architecture, digest]) => ({ digest, platform: { os, architecture } }));
    return state.registry.has(ref) ? ok(JSON.stringify({ manifests: platforms })) : failed("unauthorized");
  };
  const volumeKind = (args: readonly string[]): string | undefined => args.find((arg) => arg.startsWith(`label=${LOCAL_ENV_LABEL}.kind=`))?.split("=")[2];

  const docker: CommandRunner = async (args, opts) => {
    const [first = "", second = ""] = args;
    const kind = labeled[first as keyof typeof labeled];
    if (kind !== undefined && second === "ls" && args.includes("--quiet")) return lines([...kind].filter(([name, env]) => env === envOf(args) && (volumeKind(args) ?? state.volumes.get(name)?.kind) === state.volumes.get(name)?.kind).map(([name]) => name));
    if (kind !== undefined && second === "rm") args.slice(2).forEach((name) => (kind.delete(name), ports.delete(name), state.volumes.delete(name)));
    if (kind !== undefined && second === "create") kind.set(args.at(-1)!, after(args, "--label").split("=")[1]!);
    if (first === "volume" && second === "create") state.volumes.set(args.at(-1)!, state.volumes.get(args.at(-1)!) ?? { env: after(args, "--label").split("=")[1]!, kind: args.at(-2)!.split("=")[1]!, bytes: 0 });
    switch (first) {
      case "info":
        return ok(String(state.memoryGb * 1024 ** 3));
      case "image":
        return image(args);
      case "pull":
        state.images.set(args.at(-1)!, { id: `sha256:pulled-${args.at(-1)!}`, unique: GB / 10, shared: 0 });
        return ok();
      case "system":
        return df();
      case "buildx":
        return buildx(args);
      case "manifest":
        return manifest(args.at(-1)!);
      case "version":
        return ok("linux/arm64\n");
      case "network":
        if (second === "create") ports.set(args.at(-1)!, args.at(-2)!.split("=")[1]!);
        return second === "ls" ? lines([...ports].map(([name, port]) => `${name} ${port}`)) : ok();
      case "ps":
        return args.includes("--all") ? lines([...containers].filter(([, { env }]) => env === envOf(args)).map(([name]) => name)) : lines(state.alive().map((name) => containers.get(name)!.env));
      case "run":
        // 写すコードの量
        if (args.some((arg) => /^size "\$2"$/m.test(arg))) return ok(`${state.codeBytes}\n`);
        if (args.includes("--detach")) inUse.set(after(args, "--name"), args);
        // 起こしたコンテナが応えるかの確かめ
        return args.includes("nc") && state.broken ? { code: 1, stdout: "", stderr: "" } : await run(args);
      case "container":
        // 受付の設定・セッションのイメージ・セッションの終わりの時刻
        if (args[3]!.startsWith("{{range")) return ok(containers.get(args.at(-1)!)?.settings);
        if (args[3] === "{{.Image}}") return ok("sha256:tools\n");
        if (args[3] === "{{.State.FinishedAt}}") return ok(state.finishedAt);
        return lines(args.slice(4).map((name) => ({ name, ...containers.get(name)! })).map(({ name, status, exit, restarts, startedAt }) => (args[3]!.startsWith("{{.Name}}") ? `/${name} ${status} ${exit} ${restarts} ${startedAt}` : `${status} ${exit}`)));
      case "rm":
        args.slice(2).forEach((name) => (containers.delete(name), followers.get(name)?.end()));
        return ok();
      case "logs":
        if (args.includes("--follow")) {
          const name = args.at(-1)!;
          await new Promise<void>((resolve) => {
            const take = (text: string): void => void opts?.takeStdout?.(Buffer.from(text));
            followers.set(name, { take, end: resolve });
            opts?.signal?.addEventListener("abort", () => resolve(), { once: true });
            take(state.gateLog);
          });
          followers.delete(name);
          return ok();
        }
        return ok(state.gateLog);
      case "stats":
        return lines(args.slice(4).map((name) => `${name} ${name.endsWith("_db") ? "60.4MiB" : "0.25GiB"} / 16GiB`));
      default:
        return ok();
    }
  };
  /** 組み立ての代わり。タグを新しいイメージへ付け替え、前のものは名前の外れたイメージにする */
  const build = (tag: string, id: string): void => {
    const before = state.images.get(tag);
    if (before !== undefined) state.images.set(`<none>@${before.id}`, before);
    state.images.set(tag, { id, unique: GB, shared: 0 });
  };
  return { ...state, state, docker, build };
}
