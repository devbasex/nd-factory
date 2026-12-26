import { join, resolve } from "node:path";
import { type FeatureUsageReport, featureUsageReport } from "@nd-factory/contracts/rows/saas";
import { createClock } from "@nd-factory/core/clock";
import { newIdempotencyKey } from "@nd-factory/core/ids";
import { z } from "zod";
import { type RelayReading, relayAndWait, relayRequestsOf, type RelayWait, writeRelayResult } from "./approval-triages.ts";
import { RELAY_ROOT } from "./collect.ts";
import { containerPlace } from "./hook.ts";
import type { Io } from "./io.ts";
import type { SessionPlace } from "./session-approvals.ts";
import { writeFileAtomic } from "./state.ts";

// 機能の使われ方をセッションの中で読む（docs/nd-factory/feature-usage.md の「セッションの中で読む」）。セッションの中の `nd-feature-usage` が、
// nd-session-message と同じく共有の場所へ頼みを書き、nd ランタイムが API から読んで結果を書き戻す。
// 集計と判定は API が済ませているので、ここでは数え直さない

const USAGE_DIR = "feature-usage";
const DAY_MS = 86_400_000;

const requestFile = z.strictObject({ request_id: z.uuid() });
/** コンテナの中の、まだ結果の無い頼み 1 件。session_id は、頼みを読んだコンテナから決める */
export type FeatureUsageAsk = z.infer<typeof requestFile> & { readonly session_id: string };

// 結果の中の 1 日の数は [日, 回数, 人の数] に詰める。結果はコマンドの引数 1 つでコンテナへ渡すので（writeRelayFile）、Linux の引数 1 つの上限（128 KiB）に収める
const dayShape = featureUsageReport.shape.features.element.shape.days.element.shape;
const packedReport = featureUsageReport.extend({
  features: z.array(featureUsageReport.shape.features.element.extend({ days: z.array(z.tuple([dayShape.day, dayShape.uses, dayShape.people])) })),
});
type PackedReport = z.infer<typeof packedReport>;
/** 結果のファイル。failed は API が要求を受けなかった */
const resultFile = z.discriminatedUnion("result", [z.strictObject({ result: z.literal("read"), usage: packedReport }), z.strictObject({ result: z.literal("failed"), status: z.int() })]);
export type FeatureUsageOutcome = z.infer<typeof resultFile>;

// ---- コンテナの中のコマンド ----

const USAGE = `使い方: nd-feature-usage [<ファイル>]
  操作とフィーチャートグルごとに、日ごとの使われた回数と使った人の数を出す。
  <ファイル> を付けると、NDF の見張り unused-features が読む形で、使われ方の少ない機能の名前をそこへ書く。回数と人の数は書かない。
  使われ方を読めなければ、ファイルには触れない`;

const STATUS_NAMES: Readonly<Record<PackedReport["features"][number]["status"], string>> = { low: "少ない", used: "使われている", recent: "出してから日が浅い", not_judged: "判定しない" };
const KIND_NAMES = { flag: "トグル", operation: "操作" } as const;

const usageLines = ({ counted_days, judged_days, features }: PackedReport): string[] => [
  `数えた日（UTC）: ${counted_days.join(" ")}`,
  ...features.map(({ status, kind, name, uses, days }) =>
    [STATUS_NAMES[status], KIND_NAMES[kind], name, `${judged_days} 日で ${uses} 回`, days.map(([day, count, people]) => `${day}: ${count} 回・${people} 人`).join("、")].join("\t"),
  ),
];

/**
 * NDF の見張り unused-features が読むファイルの中身（NDF の unused-features.schema.json の形）。見張りはこれを公開の Issue に載せるので、
 * 使われた回数と人の数は入れない。counted_at は数え終えた時点（最後に数えた日の終わり）で、集計が止まっていれば古いままになる
 */
const unusedFeatures = ({ judged_days, features }: PackedReport, lastDay: string) => {
  const names = features.filter(({ status }) => status === "low").map(({ name }) => name);
  return {
    counted_at: new Date(Date.parse(lastDay) + DAY_MS).toISOString(),
    unused: names.length,
    total: features.filter(({ status }) => status === "low" || status === "used").length,
    days: judged_days,
    names,
  };
};

const UNTOUCHED = "ファイルは変えていません";
const NOT_FOUND = 404;

/** `nd-feature-usage [<ファイル>]`。終了コード: 0 読めた（ファイルを付けたら書けた）・1 読めないか書けない・2 引数の誤り */
export async function ndFeatureUsageCommand(args: readonly string[], io: Io, deps: RelayWait & { relayRoot?: string } = {}): Promise<number> {
  const [file] = args;
  if (args.length > 1 || file?.startsWith("-") === true || file === "") {
    io.err(USAGE);
    return 2;
  }
  const place = await containerPlace(io.home, deps.relayRoot ?? RELAY_ROOT);
  if (place === null) {
    io.err("nd-feature-usage は、セッションのコンテナの中で実行します");
    return 1;
  }
  const outcome = await relayAndWait(join(place.dir, USAGE_DIR), { request_id: newIdempotencyKey(createClock()) }, resultFile, deps);
  if (outcome?.result !== "read") {
    const reason =
      outcome === null
        ? "nd ランタイムから結果が届きませんでした。PC の nd ランタイムが動いていて、サーバーにつながっているかを確かめてください"
        : outcome.status === NOT_FOUND
          ? "この PC の持ち主が SaaS オーナーでないか、サーバーがまだこの操作を持ちません"
          : `サーバーが受けませんでした（${outcome.status}）`;
    io.err(`使われ方を読めませんでした: ${reason}。${UNTOUCHED}`);
    return 1;
  }
  const { usage } = outcome;
  const [lastDay] = usage.counted_days;
  if (lastDay === undefined) {
    io.err(`まだ 1 日も数え終えていません（使われていないのではありません）。${UNTOUCHED}`);
    return 1;
  }
  for (const line of usageLines(usage)) io.out(line);
  if (file === undefined) return 0;
  const path = resolve(file);
  try {
    await writeFileAtomic(path, `${JSON.stringify(unusedFeatures(usage, lastDay), null, 2)}\n`, 0o600);
  } catch (error) {
    io.err(`${path} に書けませんでした: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  io.out(`${path} に書きました`);
  return 0;
}

// ---- nd ランタイムの側 ----

/** 読んだもののうち、まだ結果の無い頼み */
export function featureUsageAsksOf(reading: RelayReading): FeatureUsageAsk[] {
  return relayRequestsOf(reading, USAGE_DIR, requestFile).map((item) => ({ ...item, session_id: reading.container_id }));
}

/** API の応答を、コンテナへ書く結果にする。日ごとの数は、判定に使う日の分だけを渡す */
export function readOutcomeOf({ counted_days, judged_days, low_below, features }: FeatureUsageReport): FeatureUsageOutcome {
  const shown = counted_days.slice(0, judged_days);
  const packed = features.map((feature) => ({ ...feature, days: feature.days.filter(({ day }) => shown.includes(day)).map(({ day, uses, people }): [string, number, number] => [day, uses, people]) }));
  return { result: "read", usage: { counted_days: shown, judged_days, low_below, features: packed } };
}

/** 結果をコンテナの中へ書き戻す。書けなければ偽 */
export async function writeFeatureUsageOutcome(place: SessionPlace, requestId: string, outcome: FeatureUsageOutcome, signal?: AbortSignal): Promise<boolean> {
  return await writeRelayResult(place, USAGE_DIR, requestId, outcome, signal);
}
