import type { AreaJobs, DockerOperation } from "@nd-factory/contracts/runtime-channel";
import { sessionOutcome, sessionValuesPlaced } from "@nd-factory/contracts/runtime-channel/session-containers";
import type { z } from "zod";
import { diffOf } from "../consultation-diffs.ts";
import { readHandoffNote } from "../session-handoffs.ts";
import type { SessionJobsDeps, UnknownResults } from "./area.ts";
import { createLoginJobs, UNKNOWN_LOGIN_RESULTS } from "./auth-logins.ts";

// 認証と文書の範囲の仕事。引継ぎ文書の写しの読み取り・共有文書の置き場・相談の差分・クラウドの証明の入れ替えと、NDF の認証（auth-logins.ts）
// （docs/nd-factory/runtime-split.md の「4 で作っている形」）。証明の値は、本体が持ったまま、書く操作だけを頼む

/** コマンドが終わったときの結果 */
const commandDone = sessionOutcome.options[0];
/** 操作の答えを待つ長さ。本体が相手を確かめてから打つ時間を含む */
const OPERATION_MS = 180_000;

export function createJobs({ operate, readRelayFile }: SessionJobsDeps): AreaJobs<"auth"> {
  /** 操作を頼み、結果の形を確かめる。断られたか、終わらなかったか、形が違えば null */
  const ask = async <T>(operation: DockerOperation, shape: z.ZodType<T>): Promise<T | null> => {
    const result = await operate(operation, OPERATION_MS).catch(() => null);
    return shape.safeParse(result).data ?? null;
  };
  return {
    ...createLoginJobs(operate),
    read_handoffs: async ({ session_id }) => await readHandoffNote(readRelayFile, session_id),
    place_documents: async ({ session_id, place }) => (await ask({ name: "session_documents_place", session_id, place }, commandDone))?.code ?? null,
    read_consultation_diff: async ({ session_id }) => {
      const made = await ask({ name: "one_off_run", task: { kind: "consult_diff", session_id } }, commandDone);
      const diff = made?.code === 0 ? diffOf(made.stdout) : undefined;
      return diff === undefined ? null : { diff };
    },
    renew_cloud_tokens: async ({ session_id, tokens }) => (await ask({ name: "session_cloud_tokens_renew", session_id, tokens }, sessionValuesPlaced))?.problem === null,
  };
}

export const UNKNOWN_RESULTS: UnknownResults<"auth"> = UNKNOWN_LOGIN_RESULTS;
