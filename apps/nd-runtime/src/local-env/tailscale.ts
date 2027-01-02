import { localEnvTailnetHost } from "@nd-factory/contracts/rows/local/local-envs";
import { z } from "zod";
import { type CommandResult, type CommandRunner, createCommandRunner } from "../command.ts";
import { jsonOrNull } from "./lifetime.ts";

// Tailscale の `serve` を張る・外すコマンド（docs/nd-factory/local-environment-routes.md の「Tailscale の決まり」）。
// インターネットに公開する `funnel` は使わない。`tailscale` の出力はログイン情報を含むので、要る項目だけを読み、ログにも結果にも出さない

/** 様子を読む・外すコマンドの上限 */
const READ_MS = 10_000;
/** 張るコマンドの上限。tailnet で `https` を有効にしていないと、`tailscale` は本人が有効にするまで待ち続ける */
const SERVE_MS = 30_000;
/** 探す順。macOS の常駐サービスの PATH には、Homebrew とアプリの中のものが入らないことがある */
const PLACES = ["tailscale", "/opt/homebrew/bin/tailscale", "/Applications/Tailscale.app/Contents/MacOS/Tailscale"];

const isMissing = (error: unknown): boolean => (error as NodeJS.ErrnoException | null)?.code === "ENOENT";

/** 本物の実行器。どこにも無ければ `code: "ENOENT"` で投げる */
export function createTailscaleRunner(env: NodeJS.ProcessEnv): CommandRunner {
  // macOS のアプリの中のものは、この値が無いと、コマンドでなくアプリとして起きることがある
  const runners = PLACES.map((place) => createCommandRunner(place, { ...env, TAILSCALE_BE_CLI: "1" }));
  return async (args, opts) => {
    let missing: unknown;
    for (const run of runners) {
      try {
        return await run(args, opts);
      } catch (error) {
        if (!isMissing(error)) throw error;
        missing = error;
      }
    }
    throw missing;
  };
}

/** 張った `serve`。受付のポートと同じ番号で待つ */
export type Serve = { readonly host: string; readonly port: number };
/** 張れない理由。port_in_use は、本人がほかの用でその番号を使っている */
export type ServeRefusal = "not_installed" | "not_logged_in" | "port_in_use" | "failed";

export const tailnetUrl = ({ host, port }: Serve): string => `https://${host}:${port}`;
const targetOf = (port: number): string => `http://127.0.0.1:${port}`;

const nodeStatus = z.object({ BackendState: z.string(), Self: z.object({ DNSName: z.string() }).nullish() });
const serveConfig = z.object({
  TCP: z.record(z.string(), z.unknown()).nullish(),
  Web: z.record(z.string(), z.object({ Handlers: z.record(z.string(), z.record(z.string(), z.unknown())).nullish() })).nullish(),
  AllowFunnel: z.record(z.string(), z.boolean()).nullish(),
});
/** 端末で打ったままの `serve` は Foreground に入る。1 つも張っていなければ、全体が null のことがある */
const serveStatus = serveConfig.extend({ Foreground: z.record(z.string(), serveConfig).nullish() }).nullable();
type ServeStatus = z.infer<typeof serveStatus>;

/** 打って、成功したときの出力を読む。コマンドが無ければ not_installed、ほかの失敗と読めない出力は failed */
async function read<T>(tailscale: CommandRunner, args: readonly string[], shape: z.ZodType<T>): Promise<{ readonly value: T } | "not_installed" | "failed"> {
  let found: CommandResult;
  try {
    found = await tailscale(args, { timeoutMs: READ_MS });
  } catch (error) {
    return isMissing(error) ? "not_installed" : "failed";
  }
  const text = found.stdout.trim();
  // 読めない出力を、1 つも張っていない（`null`）と取り違えない
  const { success, data } = shape.safeParse(text === "null" ? null : (jsonOrNull(text) ?? undefined));
  return found.code === 0 && success ? { value: data } : "failed";
}
const readServes = async (tailscale: CommandRunner) => await read(tailscale, ["serve", "status", "--json"], serveStatus);

/** その番号を、どれかの `serve` か `funnel` が使っているか */
const isPortUsed = (status: ServeStatus, port: number): boolean =>
  status !== null &&
  [status, ...Object.values(status.Foreground ?? {})].some(
    ({ TCP, Web, AllowFunnel }) => String(port) in (TCP ?? {}) || [...Object.keys(Web ?? {}), ...Object.keys(AllowFunnel ?? {})].some((place) => place.endsWith(`:${port}`)),
  );

/** 張ったときのままの `serve` があるか。本人が中身を変えていれば偽 */
function isOurs(status: ServeStatus, { host, port }: Serve): boolean {
  const handlers = Object.entries(status?.Web?.[`${host}:${port}`]?.Handlers ?? {});
  return handlers.length === 1 && handlers[0]![0] === "/" && handlers[0]![1]["Proxy"] === targetOf(port);
}

/** その番号に張れるかを見て、張る名前を返す。何も変えない */
export async function planServe(tailscale: CommandRunner, port: number): Promise<Serve | ServeRefusal> {
  const node = await read(tailscale, ["status", "--json", "--peers=false"], nodeStatus);
  if (typeof node === "string") return node;
  const { BackendState, Self } = node.value;
  if (BackendState === "NeedsLogin") return "not_logged_in";
  const host = localEnvTailnetHost.safeParse(Self?.DNSName.toLowerCase().replace(/\.$/, ""));
  if (BackendState !== "Running" || !host.success) return "failed";
  const serves = await readServes(tailscale);
  if (typeof serves === "string") return serves;
  return isPortUsed(serves.value, port) ? "port_in_use" : { host: host.data, port };
}

/** 張る。張れなければ偽 */
export async function addServe(tailscale: CommandRunner, { port }: Serve): Promise<boolean> {
  const done = await tailscale(["serve", "--bg", `--https=${port}`, targetOf(port)], { timeoutMs: SERVE_MS }).catch(() => null);
  return done?.code === 0;
}

/** 張った `serve` を外す。もう無いか、本人が別の中身に替えていれば触れない。外れていると言えなければ偽 */
export async function dropServe(tailscale: CommandRunner, serve: Serve): Promise<boolean> {
  const serves = await readServes(tailscale);
  // Tailscale ごと消えていれば、外すものも無い
  if (typeof serves === "string") return serves === "not_installed";
  if (!isOurs(serves.value, serve)) return true;
  const done = await tailscale(["serve", `--https=${serve.port}`, "off"], { timeoutMs: READ_MS }).catch(() => null);
  return done?.code === 0;
}
