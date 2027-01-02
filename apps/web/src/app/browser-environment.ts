import type { ItemOf } from "@nd-factory/contracts/operation";
import type { ListRow, OpNamed } from "./operations.ts";

// 今のブラウザーの OS と端末の見分けと、受け入れテストの要る環境に合うかの判定（docs/nd-factory/human-checks.md の「実機に合うかの見分け」）。
// フロントの OS の見分けは、どれもここを使う

type Test = ListRow<"acceptance_tests.list">["tests"][number];
type RequiredEnvironment = Test["environment"];
export type BrowserEnvironment = Pick<NonNullable<Test["started"]>["actual"], "device" | "os">;
type Os = NonNullable<BrowserEnvironment["os"]>;

/** 見分けに使うブラウザーの情報。userAgentData は Chrome と Edge などだけが持ち、TypeScript の DOM の型にまだ無い */
export type BrowserInfo = Pick<Navigator, "userAgent" | "maxTouchPoints"> & { readonly userAgentData?: { readonly platform: string; readonly mobile: boolean } };

// userAgentData の platform の値（https://wicg.github.io/ua-client-hints/ の sec-ch-ua-platform）。無い値（Unknown など）は userAgent で見分ける
const PLATFORM_OS = new Map<string, Os>([
  ["macOS", "macos"],
  ["Windows", "windows"],
  ["Linux", "linux"],
  ["Chrome OS", "chromeos"],
  ["Chromium OS", "chromeos"],
  ["iOS", "ios"],
  ["Android", "android"],
]);

// 上から順に当てる。iPhone と iPad は「like Mac OS X」を、Android は「Linux」を含むので、先に見る
const USER_AGENT_OS: readonly (readonly [RegExp, Os])[] = [
  [/Windows/, "windows"],
  [/iPhone|iPad|iPod/, "ios"],
  [/Mac/, "macos"],
  [/Android/, "android"],
  [/CrOS/, "chromeos"],
  [/Linux/, "linux"],
];

function osOf({ userAgent, userAgentData, maxTouchPoints }: BrowserInfo): Os | null {
  const os = PLATFORM_OS.get(userAgentData?.platform ?? "") ?? USER_AGENT_OS.find(([pattern]) => pattern.test(userAgent))?.[1] ?? null;
  // iPad は Mac と名乗る。タッチの点が 2 つ以上ある Mac は無い
  return os === "macos" && maxTouchPoints > 1 ? "ios" : os;
}

/** ブラウザーの OS と端末。見分けられなければ、os は null、device は unknown */
export function browserEnvironment(info: BrowserInfo = navigator): BrowserEnvironment {
  const os = osOf(info);
  if (os === null) return { os, device: "unknown" };
  if (os === "ios") return { os, device: /iPhone|iPod/.test(info.userAgent) ? "phone" : "tablet" };
  if (os === "android") return { os, device: (info.userAgentData?.mobile ?? /Mobile/.test(info.userAgent)) ? "phone" : "tablet" };
  return { os, device: "pc" };
}

// 上から順に当てる。Chromium を元にしたブラウザーの userAgent は「Chrome」と「Safari」を、Chrome は「Safari」を含むので、先に見る
type BrowserName = NonNullable<ItemOf<OpNamed<"mfa_phone_requests.create">>["browser"]>;
const USER_AGENT_BROWSERS: readonly (readonly [RegExp, BrowserName])[] = [
  [/Edg(e|A|iOS)?\//, "Edge"],
  [/OPR\/|OPiOS\//, "Opera"],
  [/SamsungBrowser\//, "Samsung Internet"],
  [/Firefox\/|FxiOS\//, "Firefox"],
  [/Chrome\/|CriOS\//, "Chrome"],
  [/Safari\//, "Safari"],
];

/** ブラウザーの名前。見分けられなければ null */
export const browserName = ({ userAgent }: Pick<BrowserInfo, "userAgent"> = navigator): BrowserName | null => USER_AGENT_BROWSERS.find(([pattern]) => pattern.test(userAgent))?.[1] ?? null;

/** Apple の OS（macOS・iOS・iPadOS）のブラウザーか */
export const isAppleBrowser = (): boolean => ["macos", "ios"].includes(browserEnvironment().os ?? "");

/**
 * 要る環境に今のブラウザーが合うか。unknown は見分けられないときと、行える場所が書かれていないときで、合わないときと同じ問いを出す。
 * 権限の要る設定と場面が来たときは、ブラウザーの情報では決まらず、見分けないので null
 */
export function environmentFit({ place, os }: RequiredEnvironment, actual: BrowserEnvironment): "fits" | "differs" | "unknown" | null {
  if (place === "permission" || place === "occasion") return null;
  if (place === "unspecified" || actual.os === null || (place === "os_device" && os === null)) return "unknown";
  const deviceFits = place === "os_device" || actual.device === (place === "phone" ? "phone" : "pc");
  return deviceFits && (os === null || os === actual.os) ? "fits" : "differs";
}
