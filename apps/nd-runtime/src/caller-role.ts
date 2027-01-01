import type { SettingPlanRequest } from "@nd-factory/contracts/machine-endpoint";
import type { CommandRunner } from "./command.ts";
import { AI_PROGRAMS } from "./machine-roles.ts";
import { sameProcess } from "./processes.ts";
import type { SessionNotice } from "./sessions.ts";

// コンテナの中のコマンドが書いた依頼を、どの役の会話が出したかを見分ける部分（docs/nd-factory/mission-setting-plans.md の「開発のセッションから読む設定」）。
// 依頼に書いた申告は使わず、依頼のファイルを今開いているプロセスの親をたどる。引数には秘密が入りうるので、コンテナの外へは番号と始まった時刻の印だけを出す

type CallerRole = NonNullable<SettingPlanRequest["role"]>;

const READ_TIMEOUT_MS = 10_000;
const OTHER_AI = AI_PROGRAMS.filter((name) => name !== "claude").join("|");

/**
 * 依頼のファイル（$1）を開いているただ 1 つのプロセスから親をたどり、最初の Claude Code の番号と始まった時刻の印を出す。$2 は `/proc`。
 * 開いているプロセスが 1 つでない・先に `ndf run`・`ndf supervisor` かほかの AI の CLI に当たる・Claude Code に届かないときは、何も出さない
 */
const SCRIPT = `
file=$1 proc=$2 at=
for dir in "$proc"/[0-9]*; do
  for fd in "$dir"/fd/*; do
    [ "$fd" -ef "$file" ] || continue
    [ -z "$at" ] || exit 0
    at=\${dir##*/}
    break
  done
done
while [ "\${at:-0}" -gt 1 ]; do
  stat=$(cat "$proc/$at/stat" 2> /dev/null) || exit 0
  set -- \${stat##*) }
  parent=$2 started=\${20}
  for name in "$(cat "$proc/$at/comm")" "$(tr '\\000' '\\n' < "$proc/$at/cmdline" | sed -n 1p)" "$(tr '\\000' '\\n' < "$proc/$at/cmdline" | sed -n 2p)"; do
    case "$name" in */claude-code/cli.js) name=claude ;; esac
    case "\${name##*/}" in
      claude) echo "$at $started"; exit 0 ;;
      ${OTHER_AI}) exit 0 ;;
    esac
  done
  case "$(tr '\\000' ' ' < "$proc/$at/cmdline")" in
    *"/bin/start.py run "* | *"/bin/start.py supervisor "* | *"/src run "* | *"/src supervisor "*) exit 0 ;;
  esac
  at=$parent
done
`;

/** 依頼のファイル file を出した会話の役。conversations は、そのコンテナの会話の一覧。見分けられないか、コンテナの中を読めなければ other */
export async function callerRole(sh: CommandRunner, file: string, conversations: readonly Pick<SessionNotice, "role" | "process">[]): Promise<CallerRole> {
  const result = await sh(["-c", SCRIPT, "sh", file, "/proc"], { timeoutMs: READ_TIMEOUT_MS }).catch(() => null);
  const [pid, started] = result?.code === 0 ? result.stdout.trim().split(" ") : [];
  if (pid === undefined || started === undefined) return "other";
  const claude = { pid: Number(pid), started };
  const role = conversations.find(({ process }) => process !== undefined && sameProcess(process, claude))?.role;
  return role === "organizer" || role === "butler" ? role : "other";
}
