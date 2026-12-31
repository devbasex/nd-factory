import type { Locale } from "./locales.ts";

// 日時・数・金額の書式。利用者の言語と時刻帯は呼ぶ側が渡す

export type FormatOpts = { locale: Locale; timeZone: string };

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

// Intl の書式は作るのが重い（1 つで約 0.1〜0.5 ms）。会話のページは描くたびに数百の単位の時刻を書くので、言語・時刻帯・形ごとに 1 つ作って使い回す（#273）。
// 時刻帯が正しくなければ、作るときに投げ、作り置かない
const formatters = new Map<string, Intl.DateTimeFormat | Intl.RelativeTimeFormat | Intl.NumberFormat>();

function cached<F extends Intl.DateTimeFormat | Intl.RelativeTimeFormat | Intl.NumberFormat>(kind: string, locale: Locale, options: object, make: () => F): F {
  const key = `${kind} ${locale} ${JSON.stringify(options)}`;
  const found = formatters.get(key);
  if (found !== undefined) return found as F;
  const made = make();
  formatters.set(key, made);
  return made;
}

const dateTimeFormat = (locale: Locale, options: Intl.DateTimeFormatOptions) => cached("date", locale, options, () => new Intl.DateTimeFormat(locale, options));
const relativeFormat = (locale: Locale) => cached("relative", locale, {}, () => new Intl.RelativeTimeFormat(locale, { numeric: "always" }));
const numberFormat = (locale: Locale, options: Intl.NumberFormatOptions) => cached("number", locale, options, () => new Intl.NumberFormat(locale, options));

export function formatDateTime(iso: string, o: FormatOpts): string {
  return dateTimeFormat(o.locale, {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    timeZoneName: "short",
    timeZone: o.timeZone,
  }).format(new Date(iso));
}

// 日付だけ（手元の会話を読める最後の日）
export function formatDate(iso: string, o: FormatOpts): string {
  return dateTimeFormat(o.locale, { year: "numeric", month: "2-digit", day: "2-digit", timeZone: o.timeZone }).format(new Date(iso));
}


// 24 時間より前でなければ「3 分前」の形、それより前は日付と時刻
export function formatRelative(iso: string, nowMs: number, o: FormatOpts): string {
  const diff = Date.parse(iso) - nowMs;
  const size = Math.abs(diff);
  return size > DAY_MS ? formatDateTime(iso, o) : formatUpToHours(diff, o);
}

function formatUpToHours(diff: number, o: FormatOpts): string {
  const size = Math.abs(diff);
  const format = relativeFormat(o.locale);
  if (size < MINUTE_MS) return format.format(Math.trunc(diff / 1000), "second");
  if (size < HOUR_MS) return format.format(Math.trunc(diff / MINUTE_MS), "minute");
  return format.format(Math.trunc(diff / HOUR_MS), "hour");
}

// 一覧の行の時刻。日付と時刻は長く、欄の幅を固定すると名前が入らなくなるので、24 時間からは「3 日前」の形にする
export function formatAgo(iso: string, nowMs: number, o: FormatOpts): string {
  const diff = Date.parse(iso) - nowMs;
  if (Math.abs(diff) < DAY_MS) return formatUpToHours(diff, o);
  return relativeFormat(o.locale).format(Math.trunc(diff / DAY_MS), "day");
}

/** formatAgo の、単位ごとの一番長い表示。どれが一番広いかは言語と書体で違うので、全部を返す */
export function longestAgo(locale: Locale): string[] {
  const format = relativeFormat(locale);
  return (["second", "minute", "hour", "day"] as const).map((unit) => format.format(-99, unit));
}

// 待っている時間（「待って 12 分」の値）。分・時間・日のうち、切り捨てて 1 以上になる最も大きい単位で出す
export function formatElapsed(iso: string, nowMs: number, o: FormatOpts): string {
  const elapsed = Math.max(0, nowMs - Date.parse(iso));
  const [unit, ms] = elapsed >= DAY_MS ? (["day", DAY_MS] as const) : elapsed >= HOUR_MS ? (["hour", HOUR_MS] as const) : (["minute", MINUTE_MS] as const);
  return numberFormat(o.locale, { style: "unit", unit, unitDisplay: "long" }).format(Math.floor(elapsed / ms));
}

// 動いている間の経過時間（「1 分 20 秒」）。1 時間からは「2 時間 5 分」にする
export function formatDuration(ms: number, o: Pick<FormatOpts, "locale">): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const unit = (value: number, name: "hour" | "minute" | "second") => numberFormat(o.locale, { style: "unit", unit: name, unitDisplay: "short" }).format(value);
  const [hours, minutes] = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60];
  if (hours > 0) return `${unit(hours, "hour")} ${unit(minutes, "minute")}`;
  return minutes > 0 ? `${unit(minutes, "minute")} ${unit(seconds % 60, "second")}` : unit(seconds, "second");
}

/** 数（「1,200」） */
export function formatNumber(n: number, locale: Locale): string {
  return numberFormat(locale, {}).format(n);
}

const AMOUNT_UNITS = { bytes: "byte", MB: "megabyte", GB: "gigabyte", percent: "percent" } as const;

/** 上限と比べる数（「32,769 バイト」「18 GB」「120%」）。丸めると上限と同じに見えるので、渡された単位のまま出す。items は数だけを返す */
export function formatAmount(value: number, unit: "items" | keyof typeof AMOUNT_UNITS, locale: Locale): string {
  if (unit === "items") return formatNumber(value, locale);
  return numberFormat(locale, { style: "unit", unit: AMOUNT_UNITS[unit], unitDisplay: unit === "bytes" ? "long" : "short" }).format(value);
}

const BYTE_UNITS = ["byte", "kilobyte", "megabyte", "gigabyte"] as const;

/** ファイルの大きさ（「180 MB」）。1,024 ごとに単位を上げる */
export function formatBytes(bytes: number, locale: Locale): string {
  const power = bytes < 1 ? 0 : Math.min(BYTE_UNITS.length - 1, Math.floor(Math.log2(bytes) / 10));
  return numberFormat(locale, { style: "unit", unit: BYTE_UNITS[power], unitDisplay: power === 0 ? "long" : "short", maximumFractionDigits: 1 }).format(bytes / 1024 ** power);
}

// 通貨の無い金額は描かない（I15）。呼ぶ側が null をエラーの表示にする
export function formatMoney(amount: number, currency: string | null, locale: Locale): string | null {
  if (currency === null || !/^[A-Z]{3}$/.test(currency)) return null;
  return numberFormat(locale, { style: "currency", currency }).format(amount);
}

/** 時刻を秒まで（「10:09:20」）。10 秒ごとに替わる値の時刻に使う */
export function formatTimeOfDay(iso: string, o: FormatOpts): string {
  return dateTimeFormat(o.locale, { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23", timeZone: o.timeZone }).format(new Date(iso));
}

// 表の欄に収める短い日時。今日なら時刻だけ、ほかの日は月日と時刻にし、年と時刻帯は出さない（#1319）
export function formatShortDateTime(iso: string, nowMs: number, o: FormatOpts): string {
  const sameDay = formatDate(iso, o) === formatDate(new Date(nowMs).toISOString(), o);
  const options: Intl.DateTimeFormatOptions = { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: o.timeZone };
  return dateTimeFormat(o.locale, sameDay ? options : { month: "2-digit", day: "2-digit", ...options }).format(new Date(iso));
}
