import { NOTICE_BODY_MAX, NOTICE_NAME_MAX, NOTICE_TITLE_MAX, noticeLine } from "./notice-text.ts";
import type { MachineStorage, StorageAlert, StorageAlertLevel, StorageNoticeKind, StorageStage } from "./rows/local.ts";
import { STORAGE_ALERT_LEVELS } from "./rows/local.ts";
import { STORAGE_NOTICE_TOP_MAX, type StorageNoticeFacts } from "./rows/notices.ts";

// 所有PC のストレージの通知（docs/nd-factory/disk-space.md の「知らせ方」）。いつ知らせるかと、知らせの文を決める。
// 同じ出し方を、サーバー（帯・Web Push・Slack）と nd ランタイム（PC の OS の通知）の両方が使う。読み書きはしない

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
/** 確認されるか空きが戻るまで、知らせを繰り返す間隔。注意は繰り返さない */
const REPEAT_MS: Readonly<Record<StorageAlertLevel, number | null>> = { attention: null, throttle: 3 * HOUR_MS, stop: 30 * MINUTE_MS, reserve_missing: 30 * MINUTE_MS };
/** 平常にこれだけとどまったら、1 回の満杯のまとめを終える */
const SETTLE_MS = HOUR_MS;

const rank = (level: StorageAlertLevel): number => STORAGE_ALERT_LEVELS.indexOf(level);

/** ストレージの段階と予備タンクから決まる、知らせの段階。平常で予備タンクがあれば null */
export function storageAlertLevelOf(stage: StorageStage | null, reserveMissing: boolean): StorageAlertLevel | null {
  if (reserveMissing) return "reserve_missing";
  return stage === null || stage === "normal" ? null : stage;
}

/**
 * 今の段階から、次の知らせの記録と、今知らせるかを決める。
 * 1 回の満杯の間（平常に 1 時間とどまるまで）は同じ段階を 1 つにまとめ、知らせたことのない悪い段階へ上がったときと、
 * 抑制以上で確認されないまま間隔が過ぎたときだけ知らせる。境目で行き来しても続けて知らせない
 */
export function nextStorageAlert(prev: StorageAlert | null, level: StorageAlertLevel | null, nowMs: number): { alert: StorageAlert | null; notify: boolean } {
  const now = new Date(nowMs).toISOString();
  if (level === null) {
    if (prev === null) return { alert: null, notify: false };
    const since = prev.normal_since ?? now;
    return nowMs - Date.parse(since) >= SETTLE_MS ? { alert: null, notify: false } : { alert: { ...prev, normal_since: since }, notify: false };
  }
  if (prev === null || rank(level) > rank(prev.level)) return { alert: { level, notified_at: now, acknowledged_at: null, normal_since: null }, notify: true };
  const alert = { ...prev, normal_since: null };
  const every = REPEAT_MS[level];
  const due = every !== null && prev.acknowledged_at === null && nowMs - Date.parse(prev.notified_at) >= every;
  return due ? { alert: { ...alert, notified_at: now }, notify: true } : { alert, notify: false };
}

/** 確認された段階が今の知らせに届いていれば、繰り返しを止める */
export function acknowledgeStorageAlert(prev: StorageAlert, level: StorageAlertLevel, nowMs: number): StorageAlert {
  return prev.acknowledged_at !== null || rank(level) < rank(prev.level) ? prev : { ...prev, acknowledged_at: new Date(nowMs).toISOString() };
}

/** 内訳の全部が残る、推移の記録の置き場（nd ランタイムの状態ディレクトリの storage/）。最新の記録の breakdown の行が、最後に測った内訳の全部である */
export const STORAGE_HISTORY_PLACES = { linux: "~/.local/state/nd-runtime/storage/", mac: "~/Library/Application Support/nd-runtime/storage/" } as const;

/** 通知に載せる内訳の上位と、載せない残りの数。残りの数が無い報告（前の版の nd ランタイム）では、報告で切った数が分からないので数えない */
export function storageNoticeTop(storage: Pick<MachineStorage, "top" | "top_remaining"> | null): Pick<StorageNoticeFacts, "top" | "top_remaining"> {
  if (storage === null) return { top: [] };
  const top = storage.top.slice(0, STORAGE_NOTICE_TOP_MAX);
  return { top, ...(storage.top_remaining === undefined ? {} : { top_remaining: storage.top_remaining + storage.top.length - top.length }) };
}

// ---- 知らせの文 ----

type Language = "ja" | "en";

/** 内訳の名前の種類（nd ランタイムの storage.ts が付ける名前）。セッションの ID と検証環境の名前は文に出さない */
export type StorageItemKind = "outside" | "docker_images" | "docker_containers" | "docker_volumes" | "docker_build_cache" | "nd_images" | "nd_volumes" | "nd_containers" | "local_env_data" | "local_env_rebuildable" | "session";
const ITEM_KINDS: Readonly<Record<string, StorageItemKind>> = {
  outside: "outside",
  "docker:Images": "docker_images",
  "docker:Containers": "docker_containers",
  "docker:Local Volumes": "docker_volumes",
  "docker:Build Cache": "docker_build_cache",
  "nd:images": "nd_images",
  "nd:volumes": "nd_volumes",
  "nd:containers": "nd_containers",
};
export function storageItemKind(name: string): StorageItemKind {
  if (name.startsWith("local_env:")) return name.endsWith(":data") ? "local_env_data" : "local_env_rebuildable";
  return ITEM_KINDS[name] ?? "session";
}

/** 利用者にできること 1 つ */
export type StorageAction = "start_docker" | "clean_outside" | "delete_sessions" | "clean_docker" | "check_pc";

/** 段階と内訳から、利用者にできることを 1 つ選ぶ。nd-factory の外がいちばん多ければ、そちらを先にする */
export function storageActionOf(notice: StorageNoticeKind, top: readonly { readonly name: string }[]): StorageAction {
  if (notice === "docker_stopped") return "start_docker";
  if (notice === "silent") return "check_pc";
  const kinds = top.map((item) => storageItemKind(item.name));
  if (kinds.length === 0 || kinds[0] === "outside") return "clean_outside";
  return kinds.some((kind) => kind === "session" || kind.startsWith("nd_")) ? "delete_sessions" : "clean_docker";
}

/** 量を GB で書く。10 GB 未満は小数 1 桁 */
export const storageGigabytes = (bytes: number): string => {
  const gb = bytes / 1_000_000_000;
  return gb < 10 ? gb.toFixed(1) : String(Math.round(gb));
};
/** 見込みを、切り上げた時間で書く */
export const forecastHours = (seconds: number): number => Math.max(1, Math.ceil(seconds / 3600));

type Words = {
  /** 何が起きたか。題は、この後ろに PC の名前を付ける。切れても何が起きたかは残る */
  readonly event: Readonly<Record<StorageNoticeKind, string>>;
  /** そのままにすると何が止まるか */
  readonly stops: Readonly<Record<StorageNoticeKind, string>>;
  readonly free: (free: string) => string;
  /** 途絶えの知らせは、空きを最後に受けた値として書く */
  readonly lastFree: (free: string) => string;
  readonly forecast: (hours: number) => string;
  readonly top: (items: readonly string[], remaining: number) => string;
  readonly item: Readonly<Record<StorageItemKind, string>>;
  readonly action: Readonly<Record<StorageAction, string>>;
  readonly end: string;
};

const WORDS: Readonly<Record<Language, Words>> = {
  ja: {
    event: {
      attention: "PC の空きが減っています",
      throttle: "空き不足で同時実行を半減",
      stop: "空き不足で新しい作業を停止",
      reserve_missing: "空き不足で起動できません",
      silent: "PC と連絡が取れません",
      was_full: "空き不足で止まっていました",
      docker_stopped: "Docker が止まっています",
    },
    stops: {
      attention: "放っておくと、新しい作業を始められなくなります",
      throttle: "片付くまで、同時に進む作業は半分です",
      stop: "片付くまで、新しいセッションと再開が止まります。動いている作業は続きます",
      reserve_missing: "片付くまで、コンテナは起動しません",
      silent: "つながるまで、作業の様子が分かりません",
      was_full: "片付けないと、また止まります",
      docker_stopped: "起動するまで、セッションは動きません",
    },
    free: (free) => `空き ${free} GB`,
    lastFree: (free) => `最後の空きは ${free} GB でした`,
    forecast: (hours) => `約 ${hours} 時間以内に新しい作業が止まる見込みです`,
    top: (items, remaining) => `多く使っているもの: ${items.join("、")}${remaining === 0 ? "" : `、ほか ${remaining} 件`}`,
    item: {
      outside: "nd-factory の外",
      docker_images: "Docker のイメージ",
      docker_containers: "Docker のコンテナ",
      docker_volumes: "Docker のボリューム",
      docker_build_cache: "Docker のビルドキャッシュ",
      nd_images: "nd-factory のイメージ",
      nd_volumes: "nd-factory のボリューム",
      nd_containers: "nd-factory のコンテナ",
      local_env_data: "検証環境のデータ",
      local_env_rebuildable: "検証環境のイメージとキャッシュなど",
      session: "セッションのデータ",
    },
    action: {
      start_docker: "Docker を起動してください",
      clean_outside: "nd-factory の外のファイルやコンテナを片付けてください",
      delete_sessions: "使い終わったセッションを削除してください",
      clean_docker: "使わない Docker のイメージとコンテナを片付けてください",
      check_pc: "PC の電源と通信と、ディスクの空きを確認してください",
    },
    end: "。",
  },
  en: {
    event: {
      attention: "Low storage",
      throttle: "Low storage, concurrency halved",
      stop: "Storage full, new work paused",
      reserve_missing: "Storage full, cannot start",
      silent: "PC unreachable",
      was_full: "Storage was full",
      docker_stopped: "Docker is stopped",
    },
    stops: {
      attention: "If space keeps shrinking, new work cannot start",
      throttle: "Until space is freed, only half as much work runs at once",
      stop: "Until space is freed, new and resumed sessions are on hold. Running work continues",
      reserve_missing: "Until space is freed, containers cannot start",
      silent: "Until it reconnects, you cannot see how work is going",
      was_full: "Without a cleanup, it will stop again",
      docker_stopped: "Sessions cannot run until it starts",
    },
    free: (free) => `${free} GB free`,
    lastFree: (free) => `The last known free space was ${free} GB`,
    forecast: (hours) => `New work is expected to stop within about ${hours} ${hours === 1 ? "hour" : "hours"}`,
    top: (items, remaining) => `Largest: ${items.join(", ")}${remaining === 0 ? "" : `, and ${remaining} more`}`,
    item: {
      outside: "outside nd-factory",
      docker_images: "Docker images",
      docker_containers: "Docker containers",
      docker_volumes: "Docker volumes",
      docker_build_cache: "Docker build cache",
      nd_images: "nd-factory images",
      nd_volumes: "nd-factory volumes",
      nd_containers: "nd-factory containers",
      local_env_data: "local environment data",
      local_env_rebuildable: "local environment images and caches",
      session: "session data",
    },
    action: {
      start_docker: "Start Docker",
      clean_outside: "Clean up files or containers outside nd-factory",
      delete_sessions: "Delete sessions you no longer need",
      clean_docker: "Clean up unused Docker images and containers",
      check_pc: "Check the power, the network, and the free space of the PC",
    },
    end: ". ",
  },
};

/**
 * 知らせの題と本文。サービスの通知（Web Push・Slack）と PC の OS の通知で同じ文にする。本文は、すること・止まること・空きの順で、上限を超えた分は後ろから切る。
 * プロジェクトとブランチの名前は持たない。内訳の全部を見る場所は、上限に収まらないので書かない（所有PC に出す）
 */
export function storageNoticeText(facts: StorageNoticeFacts, language: Language): { title: string; body: string } {
  const words = WORDS[language];
  const free = facts.free_bytes === null ? null : storageGigabytes(facts.free_bytes);
  const items = facts.top.map((item) => `${words.item[storageItemKind(item.name)]} ${storageGigabytes(item.bytes)} GB`);
  const measured = facts.notice !== "docker_stopped" && facts.notice !== "silent";
  const parts = [
    words.action[storageActionOf(facts.notice, facts.top)],
    words.stops[facts.notice],
    ...(facts.notice === "silent" && free !== null ? [words.lastFree(free)] : []),
    ...(measured && free !== null ? [words.free(free)] : []),
    ...(measured && facts.forecast_seconds !== null && facts.forecast_seconds > 0 ? [words.forecast(forecastHours(facts.forecast_seconds))] : []),
    ...(measured && items.length > 0 ? [words.top(items, facts.top_remaining ?? 0)] : []),
  ];
  return {
    title: noticeLine(`${words.event[facts.notice]}: ${noticeLine(facts.machine_name, NOTICE_NAME_MAX)}`, NOTICE_TITLE_MAX),
    body: noticeLine(parts.map((part) => `${part}${words.end}`).join(""), NOTICE_BODY_MAX),
  };
}
