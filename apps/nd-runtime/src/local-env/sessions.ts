import { join } from "node:path";
import { idOf } from "@nd-factory/contracts/ids";
import type { HeartbeatContainers } from "@nd-factory/contracts/machine-endpoint";
import { z } from "zod";
import type { CommandRunner } from "../command.ts";
import { SHORT_MS } from "../session-containers.ts";
import { readTextOrNull, writeSmall } from "../state.ts";
import type { ProjectSession } from "./lifetime.ts";

// 検証環境を止めるかの判定に使う、プロジェクトごとのセッションの様子（docs/nd-factory/local-environment.md の「最後のセッションが止まったとき」）。
// どのプロジェクトのセッションかは API だけが知るので、ハートビートの応答で覚える。nd ランタイムが止まっている間に止まったセッションにも
// 起きたときに気づけるよう、検証環境のあるプロジェクトの分は状態ディレクトリの `local-env-sessions.json` に残す

const SESSIONS_FILE = "local-env-sessions.json";

export const localEnvSession = z.object({
  session_id: idOf("ses"),
  project_id: idOf("prj"),
  /** 止まった時刻。動いていれば null */
  ended_at: z.int().min(0).nullable(),
});
type Known = { readonly project_id: string | null; readonly ended_at: number | null };
type Place = { readonly session_id: string; readonly place: { readonly project_id: string } };
type Containers = NonNullable<HeartbeatContainers["sessions"]>;

type EnvSessionsDeps = {
  readonly dir: string;
  readonly docker: CommandRunner;
  readonly now: () => number;
  readonly containerOf: (sessionId: string) => string;
  /** 今のセッションのコンテナ。Docker を読めなければ undefined */
  readonly containers: () => Promise<Containers | undefined>;
  /** 始める・止める・消す指示の途中のセッション。動いているものに数える */
  readonly underway: () => readonly string[];
};

async function readSaved(dir: string): Promise<Map<string, Known>> {
  try {
    return new Map(z.array(localEnvSession).parse(JSON.parse((await readTextOrNull(join(dir, SESSIONS_FILE))) ?? "[]")).map(({ session_id, ...known }) => [session_id, known]));
  } catch {
    return new Map();
  }
}

export type EnvSessions = Awaited<ReturnType<typeof createEnvSessions>>;
export async function createEnvSessions({ dir, docker, now, containerOf, containers, underway }: EnvSessionsDeps) {
  /** プロジェクトは変わらないので、覚えたものを使い続ける。プロジェクトの無いセッション（テーマの相談）は project_id が null */
  const known = await readSaved(dir);
  /** 最後に見た、動いているセッション（一時停止も含む）。Docker を読めなければ null */
  let up: ReadonlySet<string> | null = null;
  /** コンテナはまだ動いていないが、始める・再開・再起動の途中のもの */
  let expected: ReadonlySet<string> = new Set();
  let saved = "";

  const isActive = (sessionId: string): boolean => up === null || up.has(sessionId) || expected.has(sessionId) || underway().includes(sessionId);
  const finishedAt = async (sessionId: string): Promise<number> => {
    const found = await docker(["container", "inspect", "--format", "{{.State.FinishedAt}}", containerOf(sessionId)], { timeoutMs: SHORT_MS }).catch(() => null);
    const at = Date.parse(found?.code === 0 ? found.stdout.trim() : "");
    // 一度も終わっていないコンテナは、西暦 1 年を返す
    return at > 0 ? at : now();
  };

  return {
    projectOf: (sessionId: string): string | null => known.get(sessionId)?.project_id ?? null,

    /** ハートビートで送った様子と、応答の、始めるか動いているセッションの一覧から覚える。`isUnsent` は、止まった知らせをまだ送っていないか */
    learn: (places: readonly Place[], running: Containers, isUnsent: (sessionId: string) => boolean): void => {
      const alive = new Set<string>(running.filter(({ state }) => state !== "stopped").map(({ session_id }) => session_id));
      for (const { session_id, place } of places) known.set(session_id, { project_id: place.project_id, ended_at: known.get(session_id)?.ended_at ?? null });
      for (const sessionId of alive) if (!known.has(sessionId)) known.set(sessionId, { project_id: null, ended_at: null });
      // 再起動で止めた知らせが届く前の一覧には、そのセッションがまだ載らない
      expected = new Set([...places.map(({ session_id }) => session_id).filter((id) => !alive.has(id)), ...[...expected].filter(isUnsent)]);
    },

    /** 指示で止めたか消した。再起動の途中は、動いているものに数え続ける */
    ended: (sessionId: string, isRestarting: boolean): void => {
      expected = new Set([...expected].filter((id) => id !== sessionId).concat(isRestarting ? [sessionId] : []));
      const session = known.get(sessionId);
      if (session !== undefined && !isRestarting) known.set(sessionId, { ...session, ended_at: now() });
    },

    /** Docker の今に合わせ、`projects` の分を残す */
    refresh: async (projects: ReadonlySet<string>): Promise<void> => {
      const found = await containers();
      up = found === undefined ? null : new Set(found.filter(({ state }) => state !== "stopped").map(({ session_id }) => session_id));
      if (up === null) return;
      for (const [sessionId, session] of known) {
        if (isActive(sessionId)) known.set(sessionId, { ...session, ended_at: null });
        else if (session.project_id === null || !projects.has(session.project_id)) known.delete(sessionId);
        else if (session.ended_at === null) known.set(sessionId, { ...session, ended_at: await finishedAt(sessionId) });
      }
      const text = `${JSON.stringify([...known].flatMap(([session_id, { project_id, ended_at }]) => (project_id === null || !projects.has(project_id) ? [] : [{ session_id, project_id, ended_at }])))}\n`;
      if (text !== saved && (await writeSmall(join(dir, SESSIONS_FILE), text))) saved = text;
    },

    /** プロジェクトのセッション。プロジェクトのまだ分からない動いているセッションは、どのプロジェクトにも数える（誤って止めない） */
    of: (projectId: string): readonly ProjectSession[] => {
      if (up === null) return [{ active: true }];
      return [...new Set([...known.keys(), ...up, ...expected, ...underway()])].flatMap((sessionId): ProjectSession[] => {
        const session = known.get(sessionId);
        if (session !== undefined && session.project_id !== projectId) return [];
        if (isActive(sessionId)) return [{ active: true }];
        return session?.ended_at == null ? [] : [{ active: false, endedAtMs: session.ended_at }];
      });
    },
  };
}
