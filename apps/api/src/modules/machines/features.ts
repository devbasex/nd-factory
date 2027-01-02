import type { RuntimeFeature } from "@nd-factory/contracts/machine-endpoint";
import { type MachineRow, RUNTIME_FEATURES_MAX } from "@nd-factory/contracts/rows/local";
import { compareVersions } from "./version.ts";

// nd ランタイムが使える機能（runtime-update.md の「使える機能の知らせ」）。機能の有無は、バージョンの大小でなく、nd ランタイムが知らせた名前で決める。
// 下の表だけは、機能を知らせない 0.x の nd ランタイムのための判定で、それぞれを使える最初のバージョンを持つ。新しい機能は足さない。
// サーバーが受ける最小のバージョンを 0.x より上げたら、表ごと消す

const LEGACY_SINCE: Readonly<Partial<Record<RuntimeFeature, string>>> = { runtime_update: "0.4.0", consultation: "0.8.0", continue_run: "0.12.0" };

function legacyFeatures(version: string | undefined): string[] {
  const since = (than: string): boolean => (compareVersions(version ?? "", than) ?? -1) >= 0;
  return since("1.0.0") ? [] : Object.entries(LEGACY_SINCE).flatMap(([feature, first]) => (since(first) ? [feature] : []));
}

// 行の形に収まる分だけを読む。知らない名前は、戻した API が読めるよう残す
const NAME = /^[a-z_]{1,64}$/;

// 要求のヘッダから、マシンの行に書くバージョンと機能を組む。0.x へ戻ったときに古い知らせを残さないよう、知らせが無くても書く
export type RuntimeFacts = { readonly runtime_version: string; readonly runtime_features: string[] };
export const runtimeFacts = (version: string, header: string | null): RuntimeFacts => ({
  runtime_version: version,
  runtime_features: header === null ? legacyFeatures(version) : header.split(",").filter((name) => NAME.test(name)).slice(0, RUNTIME_FEATURES_MAX),
});

// クラウドの自動設定を使える nd ランタイムが知らせる名前。data/runtime-features/ に足すと今の nd ランタイムが知らせ始めるので、
// nd ランタイムの側を作る Pull Request が足すまで、ここにだけ置く。足したら、この定数と下の型の和を消す
export const CLOUD_SETUP_FEATURE = "cloud_setup";

// この判定より前に書いた行は、機能を持たない
export const supportsFeature = (machine: Pick<MachineRow, "runtime_version" | "runtime_features">, feature: RuntimeFeature | typeof CLOUD_SETUP_FEATURE): boolean =>
  (machine.runtime_features ?? legacyFeatures(machine.runtime_version)).includes(feature);
