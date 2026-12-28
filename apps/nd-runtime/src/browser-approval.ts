import { type BrowserApproval, browserApproval } from "@nd-factory/contracts/rows/local";
import type { CommandRunner } from "./command.ts";
import { codeIn, urlIn } from "./ndf-auth-outputs.ts";

// セッションのコンテナの中のコマンドが、人のブラウザーでの承認を待っているかを見る部分（docs/nd-factory/detail/machine-conversations.md の「ブラウザーでの承認」）。
// 会話ログにも hook にも出ないので、承認を待つと分かっているコマンドのプロセスを探し、その出力の行き先のファイルから URL とコードを拾う。
// 承認されても期限が切れてもコマンドは終わるので、プロセスが無くなれば待っていない。出力の文字は判断にだけ使い、ログに書かない

type DeviceLogin = {
  /** `/proc/<番号>/comm` の値 */
  program: string;
  args: RegExp;
  /** フロントに出す名前。引数の値を載せない */
  command: (subcommand: string) => string;
  /** 開いてよい URL の頭。ほかの URL は、騙して開かせるものかもしれないので載せない */
  url: string;
  /** コードの有効な長さ（秒）。コマンドはコードを出してすぐ待ち始めるので、プロセスの始まりから数える */
  lifetime: number;
};

/** 承認を待つと分かっているコマンド。GitHub のデバイスのコードは 15 分で切れる */
const DEVICE_LOGINS: readonly DeviceLogin[] = [
  { program: "gh", args: /\bauth (login|refresh)\b/, command: (subcommand) => `gh auth ${subcommand}`, url: "https://github.com/login/device", lifetime: 900 },
];

const READ_TIMEOUT_MS = 10_000;
/** 記録・欄の区切り。コマンドの引数と出力に現れない制御文字にする */
const RECORD = "\u001e";
const FIELD = "\u001f";

// 出力の行き先は、裏で動かしたコマンドなら Claude Code の作ったファイルになる。`| tee` などでパイプに出していれば、親のシェルの行き先を見る。
// /proc/<番号>/stat の 22 番目の欄は、起動からの刻み（1 秒に 100）で書いた始まりの時刻
const SCRIPT = `
for p in /proc/[0-9]*; do
  name=$(cat "$p/comm" 2>/dev/null) || continue
  case "$name" in ${DEVICE_LOGINS.map(({ program }) => program).join("|")}) ;; *) continue ;; esac
  stat=$(cat "$p/stat" 2>/dev/null) || continue
  set -- \${stat##*) }
  up=$(cut -d. -f1 /proc/uptime)
  printf '\\036%s\\037%s\\037%s\\037' "$name" "$((up - \${20} / 100))" "$(tr '\\000' ' ' < "$p/cmdline" 2>/dev/null)"
  q=$p
  for _ in 1 2 3 4; do
    found=
    for fd in 1 2; do
      if [ -f "$q/fd/$fd" ]; then tail -c 4096 "$q/fd/$fd" 2>/dev/null; found=1; fi
    done
    [ -z "$found" ] || break
    parent=$(sed -n 's/^PPid:[[:space:]]*//p' "$q/status" 2>/dev/null)
    [ "\${parent:-0}" -gt 1 ] || break
    q=/proc/$parent
  done
done
exit 0
`;

/** 読んだ記録から、期限の切れていない承認の 1 つ目を返す。URL かコードがまだ出ていなければ null */
export function browserApprovalOf(stdout: string, nowMs: number): BrowserApproval | null {
  for (const record of stdout.split(RECORD).slice(1)) {
    const [program, age, args, ...output] = record.split(FIELD);
    const login = DEVICE_LOGINS.find((known) => known.program === program);
    const subcommand = login?.args.exec(args ?? "")?.[1];
    if (login === undefined || subcommand === undefined) continue;
    const text = output.join("");
    const startedMs = nowMs - Number(age) * 1000;
    const expiresMs = startedMs + login.lifetime * 1000;
    if (urlIn(text) !== login.url || !(expiresMs > nowMs)) continue;
    const found = browserApproval.safeParse({ command: login.command(subcommand), url: login.url, code: codeIn(text), expires_at: new Date(expiresMs).toISOString(), since: new Date(startedMs).toISOString() });
    if (found.success) return found.data;
  }
  return null;
}

/** コンテナの中のコマンドが待っている、ブラウザーでの承認。無いか、読めなければ null */
export async function readBrowserApproval(sh: CommandRunner, nowMs: number): Promise<BrowserApproval | null> {
  const result = await sh(["-c", SCRIPT], { timeoutMs: READ_TIMEOUT_MS }).catch(() => null);
  return result?.code === 0 ? browserApprovalOf(result.stdout, nowMs) : null;
}
