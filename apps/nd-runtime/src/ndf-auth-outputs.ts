import { authUrl, authUserCode, NDF_AUTHS_MAX, type NdfAuthStatus, ndfAuthStatus, type NdfRelayAccount, type NdfRelayAccountState } from "@nd-factory/contracts/rows/local";

// NDF の認証の CLI の出力の読み取り（docs/nd-factory/detail/machine-auth.md）。中身はセッションと同じ認証ボリュームから来るので、形の正本に合うものだけを使う

// eslint-disable-next-line no-control-regex -- 端末の色の制御文字を落とす
const plain = (text: string): string => text.replaceAll(/\u001b\[[0-9;?]*[A-Za-z]/g, "");
const URL_PATTERN = /https:\/\/[^\s"'<>]+/;
const CODE_PATTERN = /\b([A-Z0-9]{4,}-[A-Z0-9]{4,})\b/;

/** 出力から認可の URL を拾う。形の正本に合わなければ null */
export function urlIn(text: string): string | null {
  const found = URL_PATTERN.exec(plain(text))?.[0] ?? null;
  return found !== null && authUrl.safeParse(found).success ? found : null;
}

/** 出力からデバイスのコードを拾う */
export function codeIn(text: string): string | null {
  const found = CODE_PATTERN.exec(plain(text))?.[1] ?? null;
  return found !== null && authUserCode.safeParse(found).success ? found : null;
}

/** NDF の結果 JSON のうち、ログインで読む所。status は ok か stopped、kind は stopped の cause.kind */
export type NdfResult = { status: "ok" | "stopped"; kind: string | null; summary: string; urls: string[] };

/** ndf relay account add の標準出力（結果 JSON の 1 行）を読む。形が違えば null */
export function ndfResultOf(stdout: string): NdfResult | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.trim());
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const { status, summary, items, cause } = parsed as { status?: unknown; summary?: unknown; items?: unknown; cause?: unknown };
  if ((status !== "ok" && status !== "stopped") || typeof summary !== "string" || !Array.isArray(items)) return null;
  const kind = typeof cause === "object" && cause !== null && typeof (cause as { kind?: unknown }).kind === "string" ? (cause as { kind: string }).kind : null;
  if (status === "stopped" && kind === null) return null;
  const urls = items.flatMap((item: unknown) => {
    const url = typeof item === "object" && item !== null ? (item as { url?: unknown }).url : undefined;
    return authUrl.safeParse(url).success ? [url as string] : [];
  });
  return { status, kind, summary, urls };
}

type StatusOutput = {
  github?: string;
  github_workflow_missing?: unknown;
  codex?: string;
  kiro?: string;
  accounts?: Partial<Record<"name" | "kind" | "email" | "org_name" | "state" | "percent" | "five_hour" | "seven_day" | "five_hour_resets_at" | "seven_day_resets_at" | "pinned" | "fetched_at" | "error", unknown>>[];
};

// ndf relay account list の state の文言と、送る符号。「使用率を取れなかった（<符号>）」だけは後ろに理由が付くので、頭で見分ける
const RELAY_STATES: Readonly<Record<string, NdfRelayAccountState>> = { 使える: "usable", 上限: "limited", 残量不明: "unknown", 再登録が要る: "relogin", broken: "broken" };
const UNREADABLE_PREFIX = "使用率を取れなかった";
const relayStateOf = (value: unknown): NdfRelayAccountState => {
  if (typeof value !== "string") return "unknown";
  return RELAY_STATES[value] ?? (value.startsWith(UNREADABLE_PREFIX) ? "unreadable" : "unknown");
};
const textOf = (value: unknown, max: number): string | null => (typeof value === "string" && value !== "" ? value.slice(0, max) : null);

const stateOf = (value: unknown): NdfAuthStatus["state"] => (value === "ready" || value === "relogin" ? value : "unset");
const percentOf = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? Math.min(100, Math.max(0, Math.round(value))) : null);
const isoOf = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
};

/** session.sh の status の出力を、サーバーへ送る状態にする。Claude アカウントは ndf relay account list の行の項目を、並びを保って残す（#1238） */
export function statusesOf(stdout: string): NdfAuthStatus[] {
  let parsed: StatusOutput;
  try {
    parsed = JSON.parse(stdout) as StatusOutput;
  } catch {
    return [];
  }
  const device = (["github", "codex", "kiro"] as const).map((kind): NdfAuthStatus => ({ kind, name: null, state: stateOf(parsed[kind]), usage_percent: null, resets_at: null, ...(kind === "github" && parsed.github_workflow_missing === true ? { workflow_missing: true } : {}) }));
  const accounts = (parsed.accounts ?? []).map((a): unknown => {
    const five = percentOf(a.five_hour);
    const seven = percentOf(a.seven_day);
    // 使用率は高い方の窓と、その戻る時刻
    const useFive = five !== null && (seven === null || five >= seven);
    const state = relayStateOf(a.state);
    const account: NdfRelayAccount = {
      kind: a.kind === "api_key" ? "api_key" : "oauth",
      email: textOf(a.email, 320),
      org_name: textOf(a.org_name, 200),
      state,
      percent: percentOf(a.percent),
      five_hour: five,
      seven_day: seven,
      five_hour_resets_at: isoOf(a.five_hour_resets_at),
      seven_day_resets_at: isoOf(a.seven_day_resets_at),
      pinned: a.pinned === true,
      fetched_at: isoOf(a.fetched_at),
      error: textOf(a.error, 200),
    };
    return { kind: "claude", name: a.name, state: state === "relogin" || state === "broken" ? "relogin" : "ready", usage_percent: useFive ? five : seven, resets_at: isoOf(useFive ? a.five_hour_resets_at : a.seven_day_resets_at), account };
  });
  return [...device, ...accounts.flatMap((a) => (ndfAuthStatus.safeParse(a).success ? [a as NdfAuthStatus] : []))].slice(0, NDF_AUTHS_MAX);
}
