import { join } from "node:path";
import { idOf } from "@nd-factory/contracts/ids";
import { type LocalEnvDefinition, parseLocalEnvDefinition } from "@nd-factory/contracts/local-env-definition";
import { localEnvName, localEnvStatus, localEnvTailnetHost, localEnvWaiting } from "@nd-factory/contracts/rows/local/local-envs";
import { z } from "zod";
import { readTextOrNull, writeSmall } from "../state.ts";

// 検証環境ごとの覚え書き（状態ディレクトリの `local-envs.json`）。Docker から読めないことだけを持つ。受付の合言葉は書かない

const RECORDS_FILE = "local-envs.json";

const time = z.int().min(0);
export const localEnvRecord = z.object({
  name: localEnvName,
  project_id: idOf("prj"),
  /** starting のまま残っていたら、起こす途中で nd ランタイムが終わった */
  phase: z.enum(["starting", "running", "stopped", "failed"]),
  /** 止まっているときだけ入る */
  reason: localEnvStatus.shape.reason,
  /** 最後に検査を通った環境定義。まだ無ければ null */
  definition: z.unknown(),
  /** 最後に起こし始めた時刻 */
  started_at: time,
  /** 最後に使った時刻 */
  used_at: time,
  /** 起こした受付の、Docker が持つ起きた時刻。再起動の見分けに使う */
  gate_started_at: z.string().nullable(),
  code_at: time.nullable(),
  memory_mb: localEnvStatus.shape.memory_mb,
  /** 止まるか起動できなくなった時刻。動いているか起こしている間は null。片付けの期限を数える元にする */
  stopped_at: time.nullable().default(null),
  /** 最後に測った、データと作り直せるもの */
  storage_mb: localEnvStatus.shape.storage_mb.default(null),
  /** そのうちの、`caches` とコンテナの書き込みの層 */
  caches_mb: time.default(0),
  /** 最後に始めようとしたとき、空きが足りなかった量 */
  shortage_mb: time.nullable().default(null),
  /** 最後に始めようとしたとき、待っても通らない上限で断った理由と、今の値・上限・減らし方 */
  refused: localEnvStatus.shape.refused.unwrap().nullable().default(null),
  /** 待てば空く上限に達して、始めるのを待っている */
  waiting: localEnvWaiting.nullable().default(null),
  /** 自分で張った Tailscale の `serve`。adding は張る途中、removing は外せずに残っている。本人がほかの用で張ったものは書かない */
  serve: z.object({ host: localEnvTailnetHost, port: z.int().min(1).max(65_535), phase: z.enum(["adding", "on", "removing"]) }).nullable().default(null),
  /** 頼まれた `serve` を張れなかった理由 */
  tailnet_unavailable: localEnvStatus.shape.tailnet_unavailable.unwrap().nullable().default(null),
});
/** 環境定義のサービス。検査に外れる環境定義なら空 */
export function servicesOf(definition: unknown): LocalEnvDefinition["services"] {
  const parsed = parseLocalEnvDefinition(definition);
  return parsed.ok ? parsed.definition.services : {};
}
/** 起こし始めたことがまだ無く、待っていることを出すためだけの覚え書きか */
export const isUnstarted = ({ started_at }: Pick<LocalEnvRecord, "started_at">): boolean => started_at === 0;
/** 止まっているか、起動できなかったか */
export const isAtRest = ({ phase }: Pick<LocalEnvRecord, "phase">): boolean => phase === "stopped" || phase === "failed";
export type LocalEnvStatus = z.infer<typeof localEnvStatus>;
export type LocalEnvRecord = z.infer<typeof localEnvRecord>;

const recordsText = async (dir: string): Promise<string | null> => await readTextOrNull(join(dir, RECORDS_FILE));
const parseRecords = (text: string | null): readonly LocalEnvRecord[] => (text === null ? [] : z.array(localEnvRecord).parse(JSON.parse(text)));

/** 無ければ空にし、あるのに読めなければ投げる */
export const readLocalEnvRecordsOrThrow = async (dir: string): Promise<readonly LocalEnvRecord[]> => parseRecords(await recordsText(dir));

/** 無いか読めなければ空にする */
export async function readLocalEnvRecords(dir: string): Promise<readonly LocalEnvRecord[]> {
  const text = await recordsText(dir);
  try {
    return parseRecords(text);
  } catch {
    return [];
  }
}

/** 満杯などで書けなければ偽を返す */
export const writeLocalEnvRecords = async (dir: string, records: readonly LocalEnvRecord[]): Promise<boolean> => await writeSmall(join(dir, RECORDS_FILE), `${JSON.stringify(records)}\n`);
