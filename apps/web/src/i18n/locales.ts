// フロントの言語の一覧と決め方。言語を足すときは翻訳のファイル（messages/<言語>/）と、ここの 1 行を足す

const LOCALES = ["ja", "en"] as const;

export type Locale = (typeof LOCALES)[number];

function match(tag: string): Locale | undefined {
  const language = tag.toLowerCase().split("-")[0];
  return LOCALES.find((l) => l === language);
}

// アカウントの設定 → ブラウザーの言語の最初に当たるもの → 日本語
export function pickLocale(setting: string | null, preferred: readonly string[]): Locale {
  for (const tag of setting === null ? preferred : [setting, ...preferred]) {
    const found = match(tag);
    if (found !== undefined) return found;
  }
  return "ja";
}

// アカウントの設定の言語を、端末に残すキー（条件 81）。サインアウトの後やサインインの戻りで読み直した R1 も、選んだ言語で出す。
// 残すのは ja か en の 2 択だけで、秘密を含まない。サインアウトでも消さない

/** @internal */
export const LOCALE_KEY = "nd-locale";

type LocaleStorage = Pick<Storage, "getItem" | "setItem">;

// 端末に残した言語。無い・読めない・知らない値なら null（ブラウザーの言語へ進む）
export function savedLocale(storage: LocaleStorage): Locale | null {
  try {
    const value = storage.getItem(LOCALE_KEY);
    return LOCALES.find((l) => l === value) ?? null;
  } catch {
    return null;
  }
}

// アカウントの設定の言語を端末に残す。書けない端末（プライベートの窓など）では残さずに続ける
export function saveLocale(storage: LocaleStorage, locale: Locale): void {
  try {
    storage.setItem(LOCALE_KEY, locale);
  } catch {
    // 残せなくても表示は続ける
  }
}
