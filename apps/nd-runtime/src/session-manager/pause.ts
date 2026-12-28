import type { SessionInstruction, SessionReport } from "@nd-factory/contracts/machine-endpoint";
import type { SessionPart } from "@nd-factory/contracts/runtime-channel/session-containers";
import { type Inspected, isUp, SessionFailure, sessionNames, Superseded } from "../session-containers.ts";
import type { ManagerDeps, SessionHost } from "./host.ts";
import type { Step } from "./queue.ts";

// セッションを一時停止し、凍った所から続ける（docs/nd-factory/session-pause.md の「止める順と戻す順」）

type Parts = Readonly<Record<SessionPart, Inspected | null>>;

/** 凍らせる順。コンテナの中の `docker` がサイドカーを呼ぶので、サイドカーだけが凍った間にコンテナを動かさない。戻す順は逆 */
const FREEZE_ORDER = ["session", "sidecar"] as const satisfies readonly SessionPart[];
const THAW_ORDER = FREEZE_ORDER.toReversed();

/** 一時停止と、そこからの再開の手順 */
export function createPauses({ machineId }: Pick<ManagerDeps, "machineId">, { inspectContainer, mustOperate }: SessionHost) {
  const partsOf = async (sessionId: string): Promise<Parts> => {
    const names = sessionNames(sessionId, machineId);
    return { session: await inspectContainer(names.container, sessionId), sidecar: await inspectContainer(names.sidecar, sessionId) };
  };

  /** 動いている部品を凍らせる。サイドカーは無くてよい */
  const freezeParts = async (session_id: string, parts: Parts): Promise<void> => {
    for (const part of FREEZE_ORDER) if (parts[part]?.running === true) await mustOperate("pause_failed", { name: "session_part_pause", session_id, part });
  };
  /** 凍っている部品を戻す */
  const thawParts = async (session_id: string, parts: Parts): Promise<void> => {
    for (const part of THAW_ORDER) if (parts[part]?.paused === true) await mustOperate("unpause_failed", { name: "session_part_unpause", session_id, part });
  };

  /** `change` に失敗したら、今の状態を読み直して `revert` で両方を元の形へ戻し、失敗を投げる。戻すのにも失敗したら pause_partial を投げる */
  const changeOrRevert = async (sessionId: string, parts: Parts, change: typeof freezeParts, revert: typeof freezeParts): Promise<void> => {
    try {
      await change(sessionId, parts);
    } catch (error) {
      if (error instanceof Superseded) throw error;
      try {
        await revert(sessionId, await partsOf(sessionId));
      } catch (left) {
        if (left instanceof Superseded) throw left;
        throw new SessionFailure("pause_partial", left instanceof SessionFailure ? left.text : "");
      }
      throw error;
    }
  };

  const pause = async (i: SessionInstruction, step: Step): Promise<SessionReport> => {
    step("container");
    const parts = await partsOf(i.session_id);
    if (!isUp(parts.session)) throw new SessionFailure("pause_failed", "");
    await changeOrRevert(i.session_id, parts, freezeParts, thawParts);
    return { session_id: i.session_id, generation: i.generation, kind: "paused" };
  };

  /** 凍っていれば戻す。止める・削除する前にも打つ（支度の `docker exec` は、凍ったままでは打てない）。戻せなければ、凍ったまま残して投げる */
  const thaw = async (sessionId: string): Promise<void> => await changeOrRevert(sessionId, await partsOf(sessionId), thawParts, freezeParts);

  const unpause = async (i: SessionInstruction, step: Step): Promise<SessionReport> => {
    step("container");
    if (!isUp(await inspectContainer(sessionNames(i.session_id, machineId).container, i.session_id))) throw new SessionFailure("unpause_failed", "");
    await thaw(i.session_id);
    return { session_id: i.session_id, generation: i.generation, kind: "running" };
  };

  return { pause, unpause, thaw };
}
export type Pauses = ReturnType<typeof createPauses>;
