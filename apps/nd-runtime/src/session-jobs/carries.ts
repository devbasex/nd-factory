import type { AreaJobs } from "@nd-factory/contracts/runtime-channel";
import type { CARRY_REFUSALS } from "@nd-factory/contracts/session-carry";
import { CarryRefused } from "../session-carry-git.ts";
import { type CarryOpening, openCarry } from "../session-carry-open.ts";
import { sealCarry } from "../session-carry-seal.ts";
import type { SessionJobsDeps, UnknownResults } from "./area.ts";

// 再開用のコピーの範囲の仕事（docs/nd-factory/session-move.md の「本体とコンテナの分け方」）。まとめて暗号化する途中のものと、開いて戻す途中のものを、番号ごとに持つ。
// 通り道は要求と応答だけなので、本体が続きを頼むたびに 1 かたまりずつ渡す

/** 続きが出るのを待つ長さ。本体が仕事 1 つを待つ長さより短くする */
const READ_WAIT_MS = 60_000;

const WAITING = { state: "waiting" } as const;
type Refused = { readonly state: "refused"; readonly reason: (typeof CARRY_REFUSALS)[number] };
/** 誤りの文にはファイルの名前が入りうるので、種類だけを返す */
const refusedBy = (error: unknown): Refused => ({ state: "refused", reason: error instanceof CarryRefused ? error.code : "failed" });
const UNKNOWN: Refused = { state: "refused", reason: "failed" };

/** `work` の結果。しばらく出なければ、もう一度頼ませる。失敗は種類に直す */
async function soon<T>(work: Promise<T>): Promise<T | Refused | typeof WAITING> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<typeof WAITING>((resolve) => {
    timer = setTimeout(() => resolve(WAITING), READ_WAIT_MS).unref();
  });
  try {
    return await Promise.race([work.catch(refusedBy), late]);
  } finally {
    clearTimeout(timer);
  }
}

type Sealing = { readonly events: ReturnType<typeof sealCarry>; readonly stop: () => Promise<void>; next: ReturnType<ReturnType<typeof sealCarry>["next"]> | null };

export function createJobs({ operate }: SessionJobsDeps): AreaJobs<"carries"> {
  const sealings = new Map<number, Sealing>();
  const openings = new Map<number, CarryOpening>();

  return {
    carry_seal_open: async ({ carry_id, facts, recipients }) => {
      const stopping = new AbortController();
      const events = sealCarry(operate, { facts, recipients }, stopping.signal);
      const sealing: Sealing = {
        events,
        next: null,
        stop: async () => {
          stopping.abort();
          // まとめている途中のコマンドは、コンテナごと消して終わらせる
          if (sealing.next !== null) await operate({ name: "carry_container_remove", session_id: facts.session_id }, READ_WAIT_MS * 2).catch(() => undefined);
          await events.return(undefined).catch(() => undefined);
        },
      };
      sealings.set(carry_id, sealing);
      return null;
    },
    carry_seal_read: async ({ carry_id }) => {
      const sealing = sealings.get(carry_id);
      if (sealing === undefined) return UNKNOWN;
      sealing.next ??= sealing.events.next();
      const read = await soon(sealing.next);
      if ("state" in read) return read;
      sealing.next = null;
      return read.done === true ? UNKNOWN : read.value;
    },
    carry_restore_open: async ({ carry_id, part, facts, file_key }) => {
      const opening = openCarry(operate, { part, facts, fileKey: new Uint8Array(Buffer.from(file_key, "base64")) });
      // 結果は carry_restore_read が返す
      opening.restored.catch(() => undefined);
      openings.set(carry_id, opening);
      return null;
    },
    carry_restore_write: async ({ carry_id, pass, data, end }) => ({ over: (await openings.get(carry_id)?.write(pass, Buffer.from(data, "base64"), end)) ?? true }),
    carry_restore_read: async ({ carry_id }) => {
      const opening = openings.get(carry_id);
      return opening === undefined ? UNKNOWN : await soon(opening.restored.then((restored) => ({ state: "restored" as const, restored })));
    },
    carry_close: async ({ carry_id }) => {
      const [sealing, opening] = [sealings.get(carry_id), openings.get(carry_id)];
      sealings.delete(carry_id);
      openings.delete(carry_id);
      await sealing?.stop();
      await opening?.close();
      return null;
    },
  };
}

// 本体の中の実装でやり直さない仕事は無い。途中のものは始めた側だけが持つので、どちらに頼むかは ../session-carry-work.ts が決める
export const UNKNOWN_RESULTS: UnknownResults<"carries"> = {};
