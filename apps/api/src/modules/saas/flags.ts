import { FEATURE_FLAG_NAMES, type EvaluatedFlag, type FeatureFlagName } from "@nd-factory/contracts/feature-flags";
import { FLAGS_PK, globalFlagCodec, userFlagCodec } from "@nd-factory/contracts/rows/saas";
import type { Clock } from "@nd-factory/core/clock";
import type { Db } from "@nd-factory/core/db";
import { decideFlag } from "@nd-factory/core/feature-flags";
import type { Logger } from "@nd-factory/core/log";
import { ErrorCode, OpenFeature, StandardResolutionReasons, type EvaluationContext, type Logger as SdkLogger, type Provider, type ResolutionDetails } from "@openfeature/server-sdk";
import { loadAll } from "../projects/rows.ts";

// フィーチャートグルの評価（docs/nd-factory/detail/saas-admin.md の「評価する所」）。評価の口は OpenFeature の SDK で、
// 値は db-saas の区切り FLAGS を読む提供者（provider）から渡す。評価の文脈の targetingKey は、認証した主体の利用者の ID（委任なら委任した人）

// 読んだ値を関数の記憶に置く長さ。変えてから効くまで最大でこの長さ
export const FLAG_CACHE_MS = 30_000;

// db-saas の値。全体の値と、利用者ごとの値
type FlagTable = {
  readonly global: ReadonlyMap<string, boolean>;
  readonly users: ReadonlyMap<string, ReadonlyMap<string, boolean>>;
};

// 区切り FLAGS を強整合で読む。形の合わない行があれば投げる（評価は Off になる）
async function readFlagTable(db: Db): Promise<FlagTable> {
  const [globals, users] = await Promise.all([loadAll(db, globalFlagCodec, FLAGS_PK, "GLOBAL#", "saas"), loadAll(db, userFlagCodec, FLAGS_PK, "USER#", "saas")]);
  const byUser = new Map<string, Map<string, boolean>>();
  for (const { row } of users) byUser.set(row.user_id, (byUser.get(row.user_id) ?? new Map<string, boolean>()).set(row.name, row.on));
  return { global: new Map(globals.map(({ row }) => [row.name, row.on])), users: byUser };
}

// 読んだ値を ttlMs の間だけ使い回す。同時の評価は読みかけの 1 回を待つ。読めなかった回は置かず、次の評価で読み直す
function cachedFlagTable(read: () => Promise<FlagTable>, clock: Clock, ttlMs = FLAG_CACHE_MS): () => Promise<FlagTable> {
  let kept: { readonly table: Promise<FlagTable>; readonly at: number } | null = null;
  return () => {
    const now = clock.epochMs();
    if (kept !== null && now - kept.at < ttlMs) return kept.table;
    const entry = { table: read(), at: now };
    kept = entry;
    entry.table.catch(() => {
      if (kept === entry) kept = null;
    });
    return entry.table;
  };
}

// 真偽のほかの種類のフラグは持たない。呼ばれたら既定値を返す
const typeMismatch = async <T>(_flagKey: string, defaultValue: T): Promise<ResolutionDetails<T>> => ({ value: defaultValue, reason: StandardResolutionReasons.ERROR, errorCode: ErrorCode.TYPE_MISMATCH });

// db-saas の値を OpenFeature の SDK へ渡す提供者。判定の順は core の decideFlag に任せる
function saasFlagProvider(read: () => Promise<FlagTable>): Provider {
  return {
    metadata: { name: "nd-factory db-saas" },
    runsOn: "server",
    resolveBooleanEvaluation: async (flagKey: string, _defaultValue: boolean, context: EvaluationContext): Promise<ResolutionDetails<boolean>> => {
      const table = await read();
      const user = context.targetingKey === undefined ? undefined : table.users.get(context.targetingKey);
      return { value: decideFlag(flagKey, { ...(user === undefined ? {} : { user }), global: table.global }), reason: StandardResolutionReasons.TARGETING_MATCH };
    },
    resolveStringEvaluation: typeMismatch,
    resolveNumberEvaluation: typeMismatch,
    resolveObjectEvaluation: typeMismatch,
  };
}

export type FeatureFlags = {
  // その利用者に効く、定義のすべてのフラグの名前と真偽。ほかの利用者の値は含まない
  readonly valuesFor: (userId: string) => Promise<readonly EvaluatedFlag[]>;
  readonly isOn: (name: FeatureFlagName, userId: string) => Promise<boolean>;
};

// SDK の記録は捨て、読めなかったことだけを関数のログへ残す（値と利用者の ID は書かない）
const SILENT: SdkLogger = { error: () => {}, warn: () => {}, info: () => {}, debug: () => {} };

let domains = 0;

// 提供者ごとに SDK の別の領域（domain）を使う。同じ関数の中で組み直しても、前の提供者と混ざらない
function createFeatureFlags(provider: Provider, log: Logger): FeatureFlags {
  domains += 1;
  const domain = `nd-factory-${domains}`;
  OpenFeature.setProvider(domain, provider);
  const client = OpenFeature.getClient(domain).setLogger(SILENT);
  const isOn = async (name: FeatureFlagName, userId: string): Promise<boolean> => {
    // SDK に渡す値は、提供者が読めずに投げたときの値。定義の既定値（決めていないときの値）は decideFlag が使う
    const details = await client.getBooleanDetails(name, false, { targetingKey: userId });
    if (details.errorCode !== undefined) log.warn("フィーチャートグルの値を読めず、Off として扱う", { flag: name, error_code: details.errorCode });
    return details.value;
  };
  return {
    isOn,
    valuesFor: async (userId) => Promise.all(FEATURE_FLAG_NAMES.map(async (name) => ({ name, on: await isOn(name, userId) }))),
  };
}

// db-saas から読む、本番の組み立て
export function featureFlagsOf(db: Db, clock: Clock, log: Logger): FeatureFlags {
  return createFeatureFlags(saasFlagProvider(cachedFlagTable(() => readFlagTable(db), clock)), log);
}
