import { join } from "node:path";
import { type MachineStorage, type OsNoticeResult, storageAlert, type StorageAlertLevel, type StorageNoticeKind, type StorageStage } from "@nd-factory/contracts/rows/local";
import { STORAGE_NOTICE_TOP_MAX } from "@nd-factory/contracts/rows/notices";
import { acknowledgeStorageAlert, nextStorageAlert, storageAlertLevelOf, storageNoticeText } from "@nd-factory/contracts/storage-alerts";
import type { Logger } from "@nd-factory/core/log";
import { z } from "zod";
import type { OsNotifier } from "./os-notice.ts";
import { readTextOrNull, writeSmall } from "./state.ts";

// PC の側のストレージの通知（docs/nd-factory/disk-space.md の「知らせ方」「PC の OS の通知」）。サーバーと同じ決まり（contracts の storage-alerts.ts）で、
// サーバーに届かなくても、通知先が無くても、Docker が止まっていても、PC の OS の通知に出す。出したかどうかは推移の記録の出来事に残す

const ALERT_FILE = join("storage", "alert.json");

const savedSchema = z.object({
  alert: storageAlert.nullable(),
  docker_stopped: z.boolean(),
  // 許可の待ちを知らせたか（#1907）。前の版が書いた状態には無い
  docker_settings_blocked: z.boolean().optional(),
  // 最後にサーバーから受けた、持ち主の言語とマシンの名前
  language: z.enum(["ja", "en"]).optional(),
  machine_name: z.string().min(1).max(64).optional(),
});
type Saved = z.infer<typeof savedSchema>;

export type StorageNotifierDeps = {
  readonly dir: string;
  readonly now: () => number;
  /** OS の通知を出す。無ければ出さず、出せなかったと残す */
  readonly show: OsNotifier | null;
  /** 出来事を推移の記録に書く */
  readonly note: (line: { type: "os_notice"; at: string; notice: StorageNoticeKind; result: OsNoticeResult }) => Promise<void>;
  /** サーバーからマシンの名前を受けるまでの名前 */
  readonly hostname: () => string;
  readonly logger: Pick<Logger, "info" | "warn">;
};

export type StorageFacts = {
  /** 今の段階。まだ測っていなければ null */
  readonly stage: StorageStage | null;
  readonly reserveMissing: boolean;
  /** Docker が止まっていて、利用者が休ませているのでもない */
  readonly dockerStopped: boolean;
  /** macOS の許可が無く、Docker Desktop の設定を読めていない。まだ分からなければ null */
  readonly dockerSettingsBlocked: boolean | null;
  readonly report: MachineStorage | null;
};

export type StorageNotifier = {
  /** 今の様子から、知らせる時刻が来ていれば OS の通知に出す */
  tick(facts: StorageFacts): Promise<void>;
  /** 持ち主が確認した段階（ハートビートの応答）。その段階までの繰り返しを止める */
  acknowledged(level: StorageAlertLevel): Promise<void>;
  /** 持ち主の言語とマシンの名前（ハートビートの応答） */
  owner(owner: { readonly language: "ja" | "en"; readonly machine_name: string }): Promise<void>;
  /** サーバーに持ち主の言語を求めるか */
  wantsOwner(): boolean;
};

export function createStorageNotifier(deps: StorageNotifierDeps): StorageNotifier {
  let saved: Saved | null = null;
  const load = async (): Promise<Saved> => {
    if (saved !== null) return saved;
    const text = await readTextOrNull(join(deps.dir, ALERT_FILE)).catch(() => null);
    let parsed: Saved | undefined;
    try {
      parsed = savedSchema.safeParse(JSON.parse(text ?? "null")).data;
    } catch {
      parsed = undefined;
    }
    saved = parsed ?? { alert: null, docker_stopped: false };
    return saved;
  };
  const save = async (next: Saved): Promise<void> => {
    if (JSON.stringify(next) === JSON.stringify(saved)) return;
    saved = next;
    // 満杯で書けなければメモリに持つ。起こし直すと、同じ段階をもう一度知らせる
    await writeSmall(join(deps.dir, ALERT_FILE), JSON.stringify(next));
  };
  const show = async (state: Saved, notice: StorageNoticeKind, report: MachineStorage | null): Promise<void> => {
    const facts = {
      notice,
      machine_name: state.machine_name ?? deps.hostname().slice(0, 64),
      free_bytes: report?.free_bytes ?? null,
      forecast_seconds: report?.forecast_seconds ?? null,
      top: report?.top.slice(0, STORAGE_NOTICE_TOP_MAX) ?? [],
    };
    const { title, body } = storageNoticeText(facts, state.language ?? "ja");
    const result: OsNoticeResult = deps.show === null ? "unavailable" : await deps.show(title, body).catch((): OsNoticeResult => "failed");
    deps.logger[result === "shown" || result === "terminal" ? "info" : "warn"]("storage_os_notice", { notice, result });
    await deps.note({ type: "os_notice", at: new Date(deps.now()).toISOString(), notice, result });
  };

  return {
    tick: async (facts) => {
      const state = await load();
      let next = { ...state, docker_stopped: facts.dockerStopped };
      // まだ測っていなければ、段階が分からないので知らせを動かさない
      if (facts.stage !== null || facts.reserveMissing) {
        const level = storageAlertLevelOf(facts.stage, facts.reserveMissing);
        const decided = nextStorageAlert(state.alert, level, deps.now());
        next = { ...next, alert: decided.alert };
        if (decided.notify && level !== null) await show(next, level, facts.report);
      }
      if (facts.dockerStopped && !state.docker_stopped) await show(next, "docker_stopped", facts.report);
      // 分からない間は前の値を保ち、起き直しても同じ待ちをもう一度知らせない
      if (facts.dockerSettingsBlocked !== null) {
        next = { ...next, docker_settings_blocked: facts.dockerSettingsBlocked };
        if (facts.dockerSettingsBlocked && state.docker_settings_blocked !== true) await show(next, "docker_settings_blocked", facts.report);
      }
      await save(next);
    },
    acknowledged: async (level) => {
      const state = await load();
      if (state.alert !== null) await save({ ...state, alert: acknowledgeStorageAlert(state.alert, level, deps.now()) });
    },
    owner: async ({ language, machine_name }) => await save({ ...(await load()), language, machine_name }),
    wantsOwner: () => saved !== null && saved.language === undefined,
  };
}
