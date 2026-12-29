import type { CommandResult, CommandRunner } from "../../src/command.ts";
import { LOCAL_ENV_LABEL } from "../../src/local-env/containers.ts";
import { ok } from "./fake-docker.ts";

type Fake = { env: string; settings?: string; status: string; exit: number; restarts: number; startedAt: string };
const lines = (rows: Iterable<string>): CommandResult => ok([...rows].map((row) => `${row}\n`).join(""));
const after = (args: readonly string[], flag: string): string => args[args.indexOf(flag) + 1] ?? "";

/** コンテナ・ボリューム・ネットワークを覚える、偽の Docker */
export function fakeEnvDocker(now: () => number) {
  const containers = new Map<string, Fake>();
  const labeled = { volume: new Map<string, string>(), network: new Map<string, string>(), image: new Map<string, string>() };
  const ports = new Map<string, string>();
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
    /** 起きてもすぐ落ちるサービス */
    broken: false,
    alive: (): string[] => [...containers].filter(([, { status }]) => status === "running").map(([name]) => name),
    /** PC か Docker の再起動 */
    reboot: (): void => containers.forEach((container) => (container.status = "exited")),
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
  const docker: CommandRunner = async (args) => {
    const [first = "", second = ""] = args;
    const kind = labeled[first as keyof typeof labeled];
    if (kind !== undefined && second === "ls" && args.includes("--quiet")) return lines([...kind].filter(([, env]) => env === envOf(args)).map(([name]) => name));
    if (kind !== undefined && second === "rm") args.slice(2).forEach((name) => (kind.delete(name), ports.delete(name)));
    if (kind !== undefined && second === "create") kind.set(args.at(-1)!, after(args, "--label").split("=")[1]!);
    switch (first) {
      case "info":
        return ok(String(state.memoryGb * 1024 ** 3));
      case "image":
        return ok("{}");
      case "network":
        if (second === "create") ports.set(args.at(-1)!, args.at(-2)!.split("=")[1]!);
        return second === "ls" ? lines([...ports].map(([name, port]) => `${name} ${port}`)) : ok();
      case "ps":
        return args.includes("--all") ? lines([...containers].filter(([, { env }]) => env === envOf(args)).map(([name]) => name)) : lines(state.alive().map((name) => containers.get(name)!.env));
      case "run":
        // 起こしたコンテナが応えるかの確かめ
        return args.includes("nc") && state.broken ? { code: 1, stdout: "", stderr: "" } : await run(args);
      case "container":
        // 受付の設定・セッションのイメージ・セッションの終わりの時刻
        if (args[3]!.startsWith("{{range")) return ok(containers.get(args.at(-1)!)?.settings);
        if (args[3] === "{{.Image}}") return ok("sha256:tools\n");
        if (args[3] === "{{.State.FinishedAt}}") return ok(state.finishedAt);
        return lines(args.slice(4).map((name) => ({ name, ...containers.get(name)! })).map(({ name, status, exit, restarts, startedAt }) => (args[3]!.startsWith("{{.Name}}") ? `/${name} ${status} ${exit} ${restarts} ${startedAt}` : `${status} ${exit}`)));
      case "rm":
        args.slice(2).forEach((name) => containers.delete(name));
        return ok();
      case "logs":
        return ok(state.gateLog);
      case "stats":
        return lines(args.slice(4).map((name) => `${name} ${name.endsWith("_db") ? "60.4MiB" : "0.25GiB"} / 16GiB`));
      default:
        return ok();
    }
  };
  return { ...state, state, docker };
}
