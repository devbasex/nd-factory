import { z } from "zod";

// 国や地域で読み違えない値の形（docs/nd-factory/detail/contracts.md の「値の形」、I15）。
// どれも JSON Schema へそのまま写る正規表現・長さ・列挙・整数だけで書き、refine と transform を使わない（決定 4・5）

// 要求の本文の要素の数の上限（操作の規約の値。operation.ts が同じ値を出す）
export const MAX_ITEMS = 100;

// RFC 3339 の UTC の日時。月ごとの日の数とうるう年を正規表現で書き、実在しない日付を通さない。
// 2 月 29 日は 4 で割れる年（100 で割れて 400 で割れない年を除く）だけ。うるう秒の 60 は通さない
export const UTC_DATE_TIME =
  /^(?:\d{4}-(?:(?:0[1-9]|1[0-2])-(?:0[1-9]|1\d|2[0-8])|(?:0[13-9]|1[0-2])-(?:29|30)|(?:0[13578]|1[02])-31)|(?:\d{2}(?:0[48]|[2468][048]|[13579][26])|(?:[02468][048]|[13579][26])00)-02-29)T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?Z$/;

export const utcDateTime = z.string().regex(UTC_DATE_TIME);

// IANA の時刻帯の名前の形。略称（JST）と差（+09:00）を通さない。名前の実在はハンドラーが Intl で照らす（決定 5）
export const timeZone = z.string().regex(/^(UTC|[A-Z][A-Za-z_]+(\/[A-Za-z0-9_+-]+)+)$/);

// 時刻帯つきの暦の月
export const calendarMonth = z.strictObject({
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
  time_zone: timeZone,
});

// ISO 4217 の英字 3 字
export const currencyCode = z.string().regex(/^[A-Z]{3}$/);

// 通貨つきの最小単位（ISO 4217 の minor unit）の整数
export const money = z.strictObject({
  amount_minor: z.int().min(0),
  currency: currencyCode,
});

// AWS のアカウント ID（12 桁の数字）。生成の見本は作り物の 123456789012 へ置き換える（scripts/artifacts.ts）
export const AWS_ACCOUNT_ID = /^\d{12}$/;
export const awsAccountId = z.string().regex(AWS_ACCOUNT_ID);

// BCP 47 の言語・文字・地域の部分だけ
export const languageTag = z.string().regex(/^[a-z]{2,3}(-[A-Z][a-z]{3})?(-([A-Z]{2}|\d{3}))?$/);

// 対話の言語（セッションの AI が応答する言語）として選べる BCP 47 の言語の名前。表示の名前は Intl.DisplayNames で引き、言語を足すときはここだけを足す。
// フロントの表示の言語（ja・en）はどれもこの中にあり、対話の言語を選んでいない利用者はフロントの表示の言語に従う（docs/nd-factory/detail/users-and-teams.md の「対話の言語」）
export const CONVERSATION_LANGUAGES = ["ja", "en", "zh-Hans", "zh-Hant", "ko", "es", "fr", "de"] as const;
export const conversationLanguage = z.enum(CONVERSATION_LANGUAGES);
export type ConversationLanguage = z.infer<typeof conversationLanguage>;

// 設置した環境の種類（設定のファイルの environment_kind）
export const environmentKind = z.enum(["development", "production"], "development か production にする");
export type EnvironmentKind = z.infer<typeof environmentKind>;

// フロントの配色テーマ。standard は今の配色で OS の明暗に従い、ほかは VS Code に初めから入っているテーマに揃えた配色（docs/nd-factory/detail/color-themes.md）。
// テーマを足すときはここと、フロントの apps/web/src/ui/themes/ の色の組を足す
export const COLOR_THEMES = ["standard", "light-modern", "quiet-light", "solarized-light", "dark-modern", "monokai", "solarized-dark"] as const;
export const colorTheme = z.enum(COLOR_THEMES);
export type ColorTheme = z.infer<typeof colorTheme>;

// 進め方（案内の厚さ）。beginner はビギナーモード、standard は通常モード（docs/nd-factory/beginner-mode.md の「選び方と切り替え」）。フロントは、この順に並べる
export const GUIDE_MODES = ["beginner", "standard"] as const;
export const guideMode = z.enum(GUIDE_MODES);
export type GuideMode = z.infer<typeof guideMode>;

// キッズモードの段。g2〜g6 は小学 2〜6 年、junior_first は中学生・初めて、junior_familiar は中学生・慣れた（docs/nd-factory/kids-mode.md の「段階」）
export const kidsStage = z.enum(["g2", "g3", "g4", "g5", "g6", "junior_first", "junior_familiar"]);
export type KidsStage = z.infer<typeof kidsStage>;

// 学ぶ支援の観点と、観点ごとの段（docs/nd-factory/beginner-mode.md の「学ぶ支援」）。
// 観点は順に、機能の抜け漏れ・例外の扱い・非機能の要件・資源の管理・セキュリティ
export const UNDERSTANDING_VIEWPOINTS = ["completeness", "exceptions", "non_functional", "resources", "security"] as const;
export const understandingViewpoint = z.enum(UNDERSTANDING_VIEWPOINTS);
export type UnderstandingViewpoint = z.infer<typeof understandingViewpoint>;
// 段は低い順に、まだ話していない（初めの値）・一緒に考えた・自分で説明できた
export const UNDERSTANDING_STAGES = ["not_discussed", "discussed", "explained"] as const;
export const understandingStage = z.enum(UNDERSTANDING_STAGES);
export type UnderstandingStage = z.infer<typeof understandingStage>;

const GITHUB_REPO = "[A-Za-z0-9-]{1,39}\\/[A-Za-z0-9._-]{1,100}";

// GitHub のリポジトリ owner/name と、課題と PR の owner/name#N
export const githubRepo = z.string().regex(new RegExp(`^${GITHUB_REPO}$`));
export const githubIssueRef = z.string().regex(new RegExp(`^${GITHUB_REPO}#[1-9]\\d*$`));

// Redmine の URL。後ろに `/issues/<番号>` を足してリンクにするので、資格情報・問い合わせ・断片を持つものは受けない
export const redmineUrl = z.url({ protocol: /^https?$/ }).max(256).regex(/^[^\s?#@\\]+$/);
// リポジトリのチケットの管理先。GitHub でないときだけ付き、無ければ GitHub とみなす（前の nd ランタイムも送らない）。url は設定に無いか形が外れていれば null で、
// フロントは番号をリンクにしない（#2357）
export const issueTracker = z.strictObject({ kind: z.literal("redmine"), url: redmineUrl.nullable() });
export type IssueTracker = z.infer<typeof issueTracker>;

// Git のブランチの名前。Git が許さない文字（空白・~ ^ : ? * [ \）を含まない
export const gitBranch = z.string().max(255).regex(/^[^\s~^:?*[\\]+$/);

// コミットの SHA。短い値は受けない。GitHub は、フォークにしか無いコミットも、短い SHA だけで元のリポジトリの名前で返す
export const commitSha = z.string().regex(/^[0-9a-f]{40}$/);

// 文書の版の書き方（docs/nd-factory/detail/documents.md の「どの版を読むか」）。ブランチ・タグ・Pull Request の番号・コミットの SHA
export const documentRef = z
  .string()
  .max(262)
  .regex(/^(?:(?:branch|tag):[^\s~^:?*[\\]+|pr:[1-9]\d{0,8}|commit:[0-9a-f]{40})$/);

// リポジトリの根からのパス。先頭と末尾の /、空の段、「.」と「..」の段を含まない。1 段は 255 文字まで、32 段まで
const PATH_SEGMENT = String.raw`\.{0,2}[^\/\\.\x00-\x1f][^\/\\\x00-\x1f]{0,252}`;
const REPO_PATH = String.raw`${PATH_SEGMENT}(?:\/${PATH_SEGMENT}){0,31}`;
export const repoPath = z.string().regex(new RegExp(`^${REPO_PATH}$`));
// リポジトリの中のディレクトリ。「.」は根
export const repoDirectory = z.string().regex(new RegExp(String.raw`^(?:\.|${REPO_PATH})$`));

// 要求の本文の配列。1 件のときも要素 1 個の配列にする（I12）
export function itemsArray<T extends z.ZodType>(item: T, max: number = MAX_ITEMS): z.ZodArray<T> {
  return z.array(item).min(1).max(max);
}

// GitHub のアカウントの名前。会社が管理するアカウントの名前は _ を含む
export const githubLogin = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/);
/** Issue を担当者で絞るとき、担当者のいないものを指す語。GitHub の名前には使えない文字を含む */
export const NO_ASSIGNEE = "(none)";
/** Issue を担当者で絞る値。GitHub のアカウントの名前か、NO_ASSIGNEE */
export const issueAssignee = z.string().regex(/^(?:[A-Za-z0-9_-]{1,100}|\(none\))$/);

// 今の「見守る人の約束」の文の版（docs/nd-factory/kids-mode.md の「チャイルドモードを許すチーム」）。約束の文を変えたら 1 上げる
export const GUARDIAN_PROMISE_VERSION = 1;

// 今の「子どもを足すときの同意」の文の版（docs/nd-factory/kids-mode.md の「子どもを足す」）。文を変えたら 1 上げる
export const CHILD_CONSENT_VERSION = 1;
