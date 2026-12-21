import type { OsNoticeResult } from "@nd-factory/contracts/rows/local";
import type { CommandRunner } from "./command.ts";

// PC の OS の通知（docs/nd-factory/disk-space.md の「PC の OS の通知」）。外のライブラリを使わず、OS の標準のコマンドを引数の配列で打つ。
// 文はコマンドの文に埋めず、引数か base64 で渡す（文の中の記号で、打つものが変わらないようにする）

/** OS の通知を 1 つ出す。どう出せたかを返す */
export type OsNotifier = (title: string, body: string) => Promise<OsNoticeResult>;

/** コマンドの名前から実行器を作る（本物は createCommandRunner） */
export type RunnerOf = (command: string) => CommandRunner;

const TIMEOUT_MS = 20_000;

/** WSL2 から出す Windows のトースト。PowerShell の既定のアプリの ID で出す（WinRT の Windows.UI.Notifications） */
const POWERSHELL_APP_ID = "{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe";
export function windowsToastScript(title: string, body: string): string {
  const text = (value: string): string => `[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(value, "utf8").toString("base64")}'))`;
  return [
    "$ErrorActionPreference = 'Stop'",
    "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null",
    "$x = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)",
    "$n = $x.GetElementsByTagName('text')",
    `$n.Item(0).AppendChild($x.CreateTextNode(${text(title)})) | Out-Null`,
    `$n.Item(1).AppendChild($x.CreateTextNode(${text(body)})) | Out-Null`,
    `[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('${POWERSHELL_APP_ID}').Show([Windows.UI.Notifications.ToastNotification]::new($x))`,
  ].join("; ");
}

/** 打つ。終わったら終了コード、起動できない（コマンドが無い）・時間内に終わらなければ null */
async function tryRun(runnerOf: RunnerOf, command: string, args: readonly string[]): Promise<number | null> {
  return await runnerOf(command)(args, { timeoutMs: TIMEOUT_MS }).then(
    (result) => result.code,
    () => null,
  );
}

/**
 * OS ごとの出し方。macOS は osascript、Linux のデスクトップは notify-send、WSL2 は powershell.exe のトースト。
 * 出せなければ（デスクトップが無い・相互運用を切っている）、ログインした端末へ wall で書き、それも無ければ unavailable
 */
export function createOsNotifier(os: "darwin" | "linux" | "wsl" | null, runnerOf: RunnerOf): OsNotifier {
  const terminal = async (title: string, body: string): Promise<OsNoticeResult> => {
    const code = await tryRun(runnerOf, "wall", [`${title}: ${body}`]);
    return code === null ? "unavailable" : code === 0 ? "terminal" : "failed";
  };
  return async (title, body) => {
    if (os === "darwin") {
      const code = await tryRun(runnerOf, "osascript", ["-e", "on run argv", "-e", "display notification (item 2 of argv) with title (item 1 of argv)", "-e", "end run", title, body]);
      return code === null ? "unavailable" : code === 0 ? "shown" : "failed";
    }
    if (os === "wsl") {
      const code = await tryRun(runnerOf, "powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", windowsToastScript(title, body)]);
      if (code === 0) return "shown";
    } else if (os === "linux") {
      if ((await tryRun(runnerOf, "notify-send", ["--app-name=nd-factory", title, body])) === 0) return "shown";
    } else {
      return "unavailable";
    }
    return await terminal(title, body);
  };
}
