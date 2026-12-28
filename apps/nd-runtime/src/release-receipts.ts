import { join } from "node:path";
import { DATA_FORMS } from "@nd-factory/contracts/data-form";
import type { ReleaseChannel, ReleaseManifest } from "@nd-factory/contracts/release-manifest";
import { z } from "zod";
import { readTextOrNull, writeFileAtomic } from "./state.ts";

// 受けた Release Manifest の記録と、渡された版を入れてよいかの判定（docs/nd-factory/release-channels.md の「古い版を拒む守りを弱めない」）。
// サーバーは信じないので、比べる値は、配布キーの署名が合った Release Manifest からだけ取る。
// state.json に足すと、この項目を知らない前の版へ戻ったときに消えるので、別のファイルに持つ

export const RECEIPTS_FILE = "release-receipts.json";

const channel = z.enum(["stable", "dev"]) satisfies z.ZodType<ReleaseChannel>;
const sequence = z.int().min(0);
/** 入れた版と、それを指していた Release Manifest */
const installed = z.object({ channel, sequence, version: z.string() });
export const receiptsSchema = z.object({
  /** チャンネルごとに受けた最大の通し番号。まだ受けていなければ 0。下げない */
  received: z.object({ stable: sequence, dev: sequence }),
  /** 最後に受けた Release Manifest の floors.stable */
  stable_floor: sequence,
  current: installed.nullable(),
  /** 見張りが戻す先の版 */
  previous: installed.nullable(),
});
export type ReleaseReceipts = z.infer<typeof receiptsSchema>;

const NONE: ReleaseReceipts = { received: { stable: 0, dev: 0 }, stable_floor: 0, current: null, previous: null };

/** まだ受けていなければ空の記録。読めなければ投げる（空とみなすと、古い版を拒む比べが外れる） */
export async function readReceipts(dir: string): Promise<ReleaseReceipts> {
  const text = await readTextOrNull(join(dir, RECEIPTS_FILE));
  return text === null ? NONE : receiptsSchema.parse(JSON.parse(text));
}

export const writeReceipts = (dir: string, receipts: ReleaseReceipts): Promise<void> => writeFileAtomic(join(dir, RECEIPTS_FILE), `${JSON.stringify(receipts)}\n`, 0o600);

export const hasReceived = ({ received }: ReleaseReceipts): boolean => received.stable > 0 || received.dev > 0;

/**
 * 今動いている版を指していた Release Manifest。見張りが前の版へ戻した後は previous が当たる。
 * Release Manifest を受ける前の版は、すべて dev で、どの通し番号よりも古い
 */
function runningOf({ current, previous }: ReleaseReceipts, version: string): z.infer<typeof installed> {
  return [current, previous].find((entry) => entry?.version === version) ?? { channel: current?.channel ?? "dev", sequence: current?.sequence ?? 0, version };
}

/** 今の版と同じ Release Manifest か */
export function isRunning(receipts: ReleaseReceipts, version: string, manifest: ReleaseManifest): boolean {
  const running = runningOf(receipts, version);
  return running.channel === manifest.channel && running.sequence === manifest.sequence;
}

export type ReleaseRefusal = "data_unreadable" | "not_newer" | "not_switched" | "below_stable_floor" | "below_received";

/** 署名の合う Release Manifest の版を入れない理由。入れてよければ null。switched は、本人がチャンネルを替えたとサービスが示したか */
export function refusalOf(receipts: ReleaseReceipts, version: string, manifest: ReleaseManifest, switched: boolean): ReleaseRefusal | null {
  const { reads } = manifest.data;
  if (DATA_FORMS.writes < reads.from || DATA_FORMS.writes > reads.to) return "data_unreadable";
  const running = runningOf(receipts, version);
  const received = receipts.received[manifest.channel];
  if (running.channel === manifest.channel) return manifest.sequence > received ? null : "not_newer";
  if (manifest.channel === "dev" && manifest.sequence <= running.sequence) return "not_newer";
  if (manifest.channel === "stable" && !switched) return "not_switched";
  if (manifest.channel === "stable" && manifest.sequence < receipts.stable_floor) return "below_stable_floor";
  return manifest.sequence < received ? "below_received" : null;
}

/** refusalOf が null を返した Release Manifest を受けた後の記録 */
export function receivedAfter(receipts: ReleaseReceipts, version: string, manifest: ReleaseManifest): ReleaseReceipts {
  const next = manifest.components.runtime.version;
  return {
    received: { ...receipts.received, [manifest.channel]: manifest.sequence },
    stable_floor: manifest.floors.stable,
    current: { channel: manifest.channel, sequence: manifest.sequence, version: next },
    previous: next === version ? receipts.previous : runningOf(receipts, version),
  };
}
