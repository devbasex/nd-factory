import type { CommandResult, CommandRunner } from "../../src/command.ts";
import { ok } from "./fake-docker.ts";

/** この PC の、tailnet の中での名前 */
export const TAILNET_HOST = "pc.tail1234.ts.net";
/** `tailscale status --json` に入るログイン情報。どこにも出してはならない */
export const LOGIN_SECRETS = ["ops@example.com", "nodekey:0123", "login.tailscale.com/a/0123"];

type Config = { TCP?: Record<string, unknown>; Web?: Record<string, { Handlers: Record<string, Record<string, unknown>> }>; AllowFunnel?: Record<string, boolean> };
export const webServe = (port: number, target: string, host = TAILNET_HOST): Required<Pick<Config, "TCP" | "Web">> => ({ TCP: { [port]: { HTTPS: true } }, Web: { [`${host}:${port}`]: { Handlers: { "/": { Proxy: target } } } } });

/** `serve` の設定を覚える、偽の Tailscale */
export function fakeTailscale() {
  const state = {
    isInstalled: true,
    /** Tailscale のサービスが動いていて、コマンドに答えるか */
    isAnswering: true,
    /** 張る頼みに答えるか。偽なら、張らずに失敗する */
    isServable: true,
    backend: "Running",
    /** 全体の `serve` の設定。本人が張ったものも入る */
    config: {} as Config & { Foreground?: Record<string, Config> },
    calls: [] as string[],
    /** 張る直前に呼ぶ */
    onServe: (): void => undefined,
  };
  const failed: CommandResult = { code: 1, stdout: "", stderr: `To authenticate, visit: https://${LOGIN_SECRETS[2]}` };
  const serve = (args: readonly string[]): CommandResult => {
    const port = args.find((arg) => arg.startsWith("--https="))!.split("=")[1]!;
    const { TCP = {}, Web = {} } = state.config;
    if (args.at(-1) === "off") {
      state.config = { ...state.config, TCP: Object.fromEntries(Object.entries(TCP).filter(([key]) => key !== port)), Web: Object.fromEntries(Object.entries(Web).filter(([key]) => !key.endsWith(`:${port}`))) };
      return ok();
    }
    state.onServe();
    if (!state.isServable) return failed;
    const added = webServe(Number(port), args.at(-1)!);
    state.config = { ...state.config, TCP: { ...TCP, ...added.TCP }, Web: { ...Web, ...added.Web } };
    return ok(`Available within your tailnet:\nhttps://${TAILNET_HOST}:${port}/\n`);
  };
  const run: CommandRunner = async (args) => {
    if (!state.isInstalled) throw Object.assign(new Error("spawn tailscale ENOENT"), { code: "ENOENT" });
    state.calls.push(args.join(" "));
    if (!state.isAnswering) return failed;
    if (args[0] === "status") return ok(JSON.stringify({ BackendState: state.backend, AuthURL: `https://${LOGIN_SECRETS[2]}`, Self: { DNSName: `${TAILNET_HOST}.`, PublicKey: LOGIN_SECRETS[1] }, User: { 1: { LoginName: LOGIN_SECRETS[0] } } }));
    return args[1] === "status" ? ok(JSON.stringify(state.config)) : serve(args);
  };
  return { state, run };
}
