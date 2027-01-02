import { matchPath } from "react-router";
import type { Translator } from "../i18n/translate.ts";
import { type ApiFailure, frontFailures, type ShownError } from "../offline/front-failures.ts";
import { ROUTES } from "../routes/route-table.ts";
import type { SystemMessage } from "../ui/system-messages.ts";
import { serviceVersion } from "./service-version.ts";

// 「問題を伝える」に添えるフロントの状態を組む（docs/nd-factory/problem-report.md の「添えるもの」）。
// 実際の URL・ID・名前を埋めた文は入れない

const MAX_ERRORS = 5;

/** ページの URL から読む、ルートと ID。ID は集める所だけで使い、状態には入れない */
export function pageOf(pathname: string) {
  const route = ROUTES.find(({ path }) => matchPath(path, pathname) !== null);
  return { route, params: (route === undefined ? undefined : matchPath(route.path, pathname)?.params) ?? {} };
}

/** 会話の文に JSON で載せるので、項目の名前は設計書の「AI に渡す文」に合わせる */
export type FrontState = {
  at: string;
  page: { route: string; name: string } | null;
  errors: readonly { code: string; text?: string }[];
  api_failures: readonly { operation: string; status: number; reason: string; count: number; first: string; last: string; body?: ApiFailure["body"] }[];
  /** 通知を押した後の段階。focus は、前に出そうとした窓の結果ごとの数 */
  notice_presses: readonly { at: string; windows: number | null; focus: Readonly<Record<string, number>>; opened: string | null }[];
  versions: { web: string | null; runtime: string | null };
};

type Source = {
  pathname: string;
  // PC の一覧。ページのセッションが動いている PC の nd ランタイムのバージョンを引く
  machines: readonly { machine_id: string; runtime_version: string | null }[];
  // 今届いているシステムメッセージの全部（SystemMessages の known）
  messages: readonly SystemMessage[];
  t: Translator;
  now: number;
};

// 秒までの UTC
const utc = (ms: number) => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");

// 直っていない、対処の要るシステムメッセージ。期限のある問い（first）はエラーでない。
// 種類の「:」より後ろはバージョンや ID なので落とす。題と文は名前を埋めてあるので、記録のキーを使う
const messageErrors = (messages: readonly SystemMessage[]): ShownError[] =>
  messages
    .filter(({ style, first }) => style === "action" && first !== true)
    .map(({ kind, record }) => ({ code: kind.split(":")[0]!, key: (record.lines[0] ?? record.title)?.key ?? null }));

const countsOf = (results: readonly string[]) => Object.fromEntries([...new Set(results)].map((result) => [result, results.filter((one) => one === result).length]));

/** 呼んだ時点のフロントの状態 */
export function frontStateOf({ pathname, machines, messages, t, now }: Source): FrontState {
  const { failures, shown, presses } = frontFailures();
  const { route, params } = pageOf(pathname);
  const web = serviceVersion();
  // 値を渡さずに引くので、文の {{name}} は埋まらない
  const errors = [...shown, ...messageErrors(messages)].map(({ code, key }) => (key === null ? { code } : { code, text: t(key) }));
  const isFirst = (error: (typeof errors)[number], index: number) => errors.findIndex((one) => one.code === error.code && one.text === error.text) === index;
  return {
    at: utc(now),
    page: route === undefined ? null : { route: route.path, name: t(route.titleKey) },
    errors: errors.filter(isFirst).slice(0, MAX_ERRORS),
    api_failures: failures.map((failure) => ({ ...failure, first: utc(failure.first), last: utc(failure.last) })),
    notice_presses: presses.map(({ at, windows, focus, opened }) => ({ at: utc(at), windows, focus: countsOf(focus), opened })),
    versions: {
      web: web === null ? null : `${web.version}+${web.commit}`,
      runtime: machines.find(({ machine_id }) => machine_id === params["machineId"])?.runtime_version ?? null,
    },
  };
}
