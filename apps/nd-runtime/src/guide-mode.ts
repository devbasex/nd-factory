import type { GuideMode } from "@nd-factory/contracts/values";
import { EMPTY, parse, textOf, valueAt, withValue } from "./ndf-setting-changes.ts";
import type { PcSettings } from "./ndf-settings.ts";

// 進め方（ビギナーモードか通常モード）を、セッションのコンテナの NDF と会話へ伝える（docs/nd-factory/beginner-mode.md の「nd ランタイムからの受け渡し」）。
// トグルと合わせた結果は API がハートビートの応答で渡す。ビギナーモードなら、コンテナへ渡すユーザーの設定の写しに段階を重ね、通常モードなら何も重ねない。
// PC のファイルには書かない。hook は、その写しを読んで、会話の途中で変わったことを次の発言で伝える

const STAGE = ["beginner", "stage"];
const FEATURE = ["features", "beginner_mode"];
/** ビギナーモードに当たる NDF の段階 */
const BEGINNER_STAGE = "starter";

export type GuideModeHolder = {
  /** ハートビートの応答の値を受ける。載っていなければ前の値を保つ。渡す中身が変わり得るなら真 */
  accept(mode: GuideMode | undefined): boolean;
  /** セッションのコンテナへ渡す設定 */
  settingsFor(files: PcSettings): PcSettings;
};

export function createGuideModeHolder(): GuideModeHolder {
  // unheard: まだ応答を受けていない。unsupported: 進め方を載せない前の版の API
  let current: GuideMode | "unheard" | "unsupported" = "unheard";
  return {
    accept: (mode) => {
      const next = mode ?? (current === "unheard" ? "unsupported" : current);
      const isChanged = next !== current;
      current = next;
      return isChanged;
    },
    settingsFor: (files) => {
      if (current === "unsupported") return files;
      const { user, ...others } = files;
      // 起き直した直後に、前に渡した段階を消さない。応答を受けてから渡す
      if (current === "unheard") return others;
      // 通常モードでは PC にファイルが無くても空を渡し、起き直す前に渡した段階を消す。コンテナの中のユーザーの設定は、ここから渡したものだけである
      return current === "beginner" ? withBeginner(files) : { ...others, user: user ?? EMPTY };
    },
  };
}

/** ビギナーモードの段階を重ねた設定。本人が書いた段階（キッズモードなど）は残す。JSON として読めないファイルは、NDF が断って知らせるよう、そのまま渡す */
function withBeginner({ user = EMPTY, pc }: PcSettings): PcSettings {
  const data = parse(user);
  const staged = data === null || valueAt(data, STAGE) !== undefined ? data : withValue(data, STAGE, BEGINNER_STAGE);
  const pcData = pc === undefined ? null : parse(pc);
  // NDF は、どれか 1 つのスコープに Off があれば Off にする。使うかは進め方が決めるので、所有PC の Off は渡さない
  const isOffOnPc = valueAt(pcData, FEATURE) === false;
  return {
    user: staged === null ? user : textOf(withValue(staged, FEATURE, true)),
    ...(pc === undefined ? {} : { pc: pcData !== null && isOffOnPc ? textOf(withValue(pcData, FEATURE, undefined)) : pc }),
  };
}

/** コンテナの NDF のユーザーの設定 `text`（無ければ null）で効く進め方。JSON として読めなければ null */
export function guideModeIn(text: string | null): GuideMode | null {
  const data = parse(text ?? EMPTY);
  if (data === null) return null;
  return valueAt(data, FEATURE) === true && valueAt(data, STAGE) !== undefined ? "beginner" : "standard";
}

const CHANGED: Readonly<Record<GuideMode, string>> = {
  beginner: [
    "nd-factory: 利用者が、進め方をビギナーモードに変えた。この発言への返答から、次の形で書く。動いている工程は止めない。",
    "- 専門の語は隠さず、初めに「変更の提案（プルリクエスト）」のように言い換えと並べて書く",
    "- 人に聞くときは、選択肢を 2〜3 個と推す案の理由を出し、「説明してほしい」をいつも添える",
    "- 失敗は、起きたこと・次にすること・詳しい記録の順に書く",
    "- できる操作は変わらない。慣れていないことを指す言い方をしない",
  ].join("\n"),
  standard: "nd-factory: 利用者が、進め方を通常モードに変えた。この発言への返答から、前に渡されたビギナーモードの書き方の指示に従わず、ふだんの形で書く。動いている工程は止めない。",
};

/**
 * 会話へ伝える、進め方が変わった知らせ。前に伝えたもの `told` と同じなら null。
 * 控えの無い会話は、始まり（`start`）なら今の進め方で始まったとみなし（NDF の hook が書き方を渡す）、途中なら通常モードで始まったとみなす
 */
export function guideModeNews(told: string | null, now: GuideMode, start: boolean): string | null {
  const before = told ?? (start ? now : "standard");
  return before === now ? null : CHANGED[now];
}
