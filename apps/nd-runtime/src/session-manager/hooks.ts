import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { receiveFile } from "../command.ts";
import type { CommandResult } from "../command.ts";
import { exitCodeOf, HOME, IMAGE_RUNTIME, type SessionManager, sessionNames, SHORT_MS } from "../session-containers.ts";
import type { ManagerDeps, SessionHost } from "./host.ts";
import type { ContainerFiles } from "./container-files.ts";

// 動いているコンテナの hook と手順を、会話を起こし直さずに今の版へ入れ替える

/** コンテナの中の hook が呼ぶ配布物の写し（`hook-install` が置く） */
const HOOK_RUNTIME = `${HOME}/.local/state/nd-runtime/nd-runtime.mjs`;
/** 写しを入れ替え、その写しで設定（hook と statusLine など）を入れ直す。まだ写しが無ければ変えない */
const REPLACE_HOOK = `test -f "$1" || exit 0; ${receiveFile("600")}; node "$1" hook-install > /dev/null`;

/** 動いているコンテナの hook */
export function createHooks(deps: ManagerDeps, { run }: SessionHost, { replaceScript }: ContainerFiles) {
  const { docker, machineId, signal } = deps;
  /** hook を今の版に入れ替えたセッションと、置いた写しの SHA-256。入れ替えているか、写しを確かめている間は null */
  const refreshed = new Map<string, string | null>();

  const refreshHook = async (sessionId: string): Promise<void> => {
    refreshed.set(sessionId, null);
    let result: CommandResult | undefined;
    try {
      const runtime = await readFile(deps.bundlePath);
      const { container } = sessionNames(sessionId, machineId);
      result = await docker(["exec", "--interactive", container, "sh", "-c", REPLACE_HOOK, "sh", HOOK_RUNTIME, String(runtime.length)], { input: runtime.toString("utf8"), timeoutMs: SHORT_MS, ...(signal === undefined ? {} : { signal }) });
      if (result.code === 0) {
        settleHook(sessionId, createHash("sha256").update(runtime).digest("hex"));
        return;
      }
    } catch {
      // 下で、次の機会に試し直す
    }
    refreshed.delete(sessionId);
    if (signal?.aborted !== true) deps.onProblem("session_hook_not_refreshed", { session_id: sessionId, ...exitCodeOf(result) });
  };

  /** 置いた写しの SHA-256 を覚える。待つ間にセッションが止まって印が消えていれば、消えたままにする */
  const settleHook = (sessionId: string, placed: string): void => {
    if (refreshed.has(sessionId)) refreshed.set(sessionId, placed);
  };

  /**
   * 写しの中身が、置いたもの（SHA-256 が `placed`）ともイメージの版とも違えば、記録に残して置き直す（#2104）。
   * イメージの版は、会話を起動する手順が写しにするので正しい。写しが無いか読めなければ、次の見回りに任せる
   */
  const keepHook = async (sessionId: string, placed: string): Promise<void> => {
    refreshed.set(sessionId, null);
    const result = await run(["exec", sessionNames(sessionId, machineId).container, "sha256sum", HOOK_RUNTIME, IMAGE_RUNTIME], SHORT_MS).catch(() => null);
    const digestOf = (path: string) => result?.stdout.split("\n").find((line) => line.endsWith(`  ${path}`))?.split(" ")[0];
    const copy = digestOf(HOOK_RUNTIME);
    if (copy === undefined || copy === placed || copy === digestOf(IMAGE_RUNTIME)) {
      settleHook(sessionId, placed);
      return;
    }
    deps.onProblem("session_hook_broken", { session_id: sessionId });
    await refreshHook(sessionId);
  };

  /** 動いているコンテナの hook と手順を今の版にする。会話が切り替わると、中継が起動し直す `claude` に今の案内が渡る（#1099） */
  const refreshRunning = async (sessionId: string): Promise<void> => {
    await refreshHook(sessionId);
    const done = await replaceScript(sessionId);
    if (done?.code === 0) return;
    refreshed.delete(sessionId);
    if (signal?.aborted !== true) deps.onProblem("session_guide_not_refreshed", { session_id: sessionId, ...exitCodeOf(done) });
  };

  const refreshHooks: SessionManager["refreshHooks"] = (sessions) => {
    for (const { session_id, state } of sessions) {
      const placed = refreshed.get(session_id);
      if (state !== "running") refreshed.delete(session_id);
      else if (placed === undefined) void refreshRunning(session_id);
      else if (placed !== null) void keepHook(session_id, placed);
    }
  };

  return { refreshHook, refreshHooks };
}
export type Hooks = ReturnType<typeof createHooks>;
