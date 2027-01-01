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
  readonly title: (name: string) => string;
  readonly head: Readonly<Record<StorageNoticeKind, string>>;
  /** 途絶えの知らせは、空きを最後に受けた値として書く */
  readonly silent: (free: string | null) => string;
  readonly free: (free: string) => string;
  readonly forecast: (hours: number) => string;
  readonly top: (items: readonly string[], remaining: number) => string;
  /** 内訳の全部を見る方法。残りがあるときだけ、文の終わりに書く */
  readonly all: string;
  readonly item: Readonly<Record<StorageItemKind, string>>;
  readonly action: Readonly<Record<StorageAction, string>>;
  readonly end: string;
};

const WORDS: Readonly<Record<Language, Words>> = {
  ja: {
    title: (name) => `${name} のストレージ`,
    head: {
      attention: "空きが少なくなっています。使わないデータを自動で片付けています",
      throttle: "空きが少なくなったため、片付けに加えて同時実行の上限を半分にしました",
      stop: "空きがほとんどないため、新しいセッションと再開を止めました。動いている作業は続けます",
      reserve_missing: "空き容量を確保できないため、コンテナを起動できません",
      silent: "PC と連絡が取れません",
      was_full: "連絡が取れなかった間、ストレージ不足で止まっていました",
      docker_stopped: "Docker が止まっています。セッションは動きません",
    },
    silent: (free) => `${free === null ? "" : `最後の空きは ${free} GB でした。`}通信の切断か、ストレージ不足で止まったおそれがあります`,
    free: (free) => `空き ${free} GB`,
    forecast: (hours) => `約 ${hours} 時間以内に新しい作業が止まる見込みです`,
    top: (items, remaining) => `多く使っているもの: ${items.join("、")}${remaining === 0 ? "" : `、ほか ${remaining} 件`}`,
    all: `内訳の全部は、PC の ${STORAGE_HISTORY_PLACES.linux}（macOS は ${STORAGE_HISTORY_PLACES.mac}）にある最新の記録の breakdown の行で見られます`,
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
    title: (name) => `Storage on ${name}`,
    head: {
      attention: "Free space is getting low. Unused data is being cleaned up automatically",
      throttle: "Free space is low, so the concurrency limit was halved in addition to the cleanup",
      stop: "Almost no free space is left, so new and resumed sessions are on hold. Running work continues",
      reserve_missing: "Containers cannot start because enough free space could not be secured",
      silent: "This PC cannot be reached",
      was_full: "While the PC could not be reached, it was stopped by a lack of storage",
      docker_stopped: "Docker is stopped. Sessions cannot run",
    },
    silent: (free) => `${free === null ? "" : `The last known free space was ${free} GB. `}The connection may have dropped, or the PC may have run out of storage`,
    free: (free) => `${free} GB free`,
    forecast: (hours) => `New work is expected to stop within about ${hours} ${hours === 1 ? "hour" : "hours"}`,
    top: (items, remaining) => `Largest: ${items.join(", ")}${remaining === 0 ? "" : `, and ${remaining} more`}`,
    all: `For the full breakdown, see the breakdown line in the newest file in ${STORAGE_HISTORY_PLACES.linux} on the PC (${STORAGE_HISTORY_PLACES.mac} on macOS)`,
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

/** 知らせの題と本文。サービスの通知（Web Push・Slack）と PC の OS の通知で同じ文にする。プロジェクトとブランチの名前は持たない */
export function storageNoticeText(facts: StorageNoticeFacts, language: Language): { title: string; body: string } {
  const words = WORDS[language];
  const free = facts.free_bytes === null ? null : storageGigabytes(facts.free_bytes);
  const items = facts.top.map((item) => `${words.item[storageItemKind(item.name)]} ${storageGigabytes(item.bytes)} GB`);
  const remaining = facts.top_remaining ?? 0;
  const measured = facts.notice !== "docker_stopped" && facts.notice !== "silent";
  const parts = [
    words.head[facts.notice],
    ...(facts.notice === "silent" ? [words.silent(free)] : []),
    ...(measured && free !== null ? [words.free(free)] : []),
    ...(measured && facts.forecast_seconds !== null && facts.forecast_seconds > 0 ? [words.forecast(forecastHours(facts.forecast_seconds))] : []),
    ...(measured && items.length > 0 ? [words.top(items, remaining)] : []),
    words.action[storageActionOf(facts.notice, facts.top)],
    ...(measured && items.length > 0 && remaining > 0 ? [words.all] : []),
  ];
  return { title: words.title(facts.machine_name), body: parts.map((part) => `${part}${words.end}`).join("").trim() };
}
