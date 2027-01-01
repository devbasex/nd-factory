import { z } from "zod";

// ほかの端末から検証環境を開く道の元（docs/nd-factory/local-environment-routes.md の「試す順」「SSH のポートフォワード」）。フロントと `nd-app open` が同じものを読む

/** 端末ごとの、試す順。手元にあるもので済む道を先に、入れるものや入口が増える道を後にする */
export const LOCAL_ENV_ROUTES = {
  pc: ["ssh", "tailscale", "enable_ssh", "install_tailscale"],
  phone: ["tailscale", "ssh_app", "install_tailscale"],
} as const;
export type LocalEnvDevice = keyof typeof LOCAL_ENV_ROUTES;
export type LocalEnvRoute = (typeof LOCAL_ENV_ROUTES)[LocalEnvDevice][number];

/** SSH の宛先（`利用者名@PC の名前` か、SSH の設定の名前）。`-` で始まると SSH の引数になり、手元で好きなコマンドが動く */
export const sshDestination = z
  .string()
  .max(255)
  .regex(/^[A-Za-z0-9_.@][A-Za-z0-9_.@-]*$/);

/** 宛先が分からないときに、コマンドに置く印。本人がターミナルで書き替える */
export const DESTINATION_MARK = "<宛先>";

const LOCAL_PORT_STEP = 10_000;
/** 手元の番号が使われているときに、次に試す番号（18081 の次は 28081）。上限を超えたら小さい番号へ戻る */
export const nextLocalPort = (port: number): number => (port + LOCAL_PORT_STEP > 65_535 ? port - 5 * LOCAL_PORT_STEP : port + LOCAL_PORT_STEP);

type Forward = {
  /** 所有PC の受付の番号 */
  readonly port: number;
  /** 手元で待つ番号。省けば受付と同じ */
  readonly localPort?: number;
  /** 省けば `<宛先>` のまま。形に合わなければ投げる */
  readonly destination?: string;
};

/** 転送のコマンド。macOS・Linux・Windows で同じ形。引数ごとの理由は、設計書の「SSH のポートフォワード」にある */
export function sshForwardCommand({ port, localPort = port, destination }: Forward): string {
  const to = destination === undefined ? DESTINATION_MARK : sshDestination.parse(destination);
  return `ssh -N -S none -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 -L 127.0.0.1:${localPort}:127.0.0.1:${port} -L "[::1]:${localPort}:127.0.0.1:${port}" ${to}`;
}

/** Windows に `ssh` が無いときに、PowerShell で打つコマンド。WSL の中の `ssh` は Windows の側の番号のぶつかりに気づけないので、先に調べる */
export function wslForwardCommand(forward: Forward): string {
  return `if (Get-NetTCPConnection -State Listen -LocalPort ${forward.localPort ?? forward.port} -ErrorAction SilentlyContinue) { "Address already in use" } else { wsl -e ${sshForwardCommand(forward)} }`;
}
