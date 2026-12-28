// `{漢字|かんじ}` の形で読みを書いた文を読み、読みの誤りと抜けを見つける
// （docs/nd-factory/kids-mode.md の「フロントの文」「AI の文」）

/** 文の一続き。`reading` は書かれた読みで、読みの形の外なら null */
export type ReadingPart = { readonly text: string; readonly reading: string | null };

export type ReadingProblem =
  // 読みに、ひらがなとカタカナのほかの字があるか、読みが空
  | { readonly kind: "not_kana"; readonly text: string; readonly reading: string }
  // 表に無い字が、読みなしで残っている
  | { readonly kind: "missing_reading"; readonly kanji: string };

const WITH_READING = /\{([^{}|]+)\|([^{}|]*)\}/gu;
const KANA_ONLY = /^[ぁ-ゖァ-ヺー]+$/u;
// 々 は前の字の繰り返し、〇 は記号で、どちらも習う字の表に載らないので数えない
const KANJI = /(?![々〇])\p{Script=Han}/gu;

/** 文を、読みの付いた語とそのほかに分ける。形が崩れた所は、読みの無い文として残す */
export function readingParts(text: string): readonly ReadingPart[] {
  const parts: ReadingPart[] = [];
  let end = 0;
  for (const match of text.matchAll(WITH_READING)) {
    const [whole, word = "", reading = ""] = match;
    if (match.index > end) parts.push({ text: text.slice(end, match.index), reading: null });
    parts.push({ text: word, reading });
    end = match.index + whole.length;
  }
  if (end < text.length) parts.push({ text: text.slice(end), reading: null });
  return parts;
}

/** 文の読みの誤りと抜け。`known` は、読みなしで出してよい字 */
export function readingProblems(text: string, known: ReadonlySet<string>): readonly ReadingProblem[] {
  return readingParts(text).flatMap((part): ReadingProblem[] => {
    if (part.reading !== null) return KANA_ONLY.test(part.reading) ? [] : [{ kind: "not_kana", text: part.text, reading: part.reading }];
    return (part.text.match(KANJI) ?? []).filter((kanji) => !known.has(kanji)).map((kanji) => ({ kind: "missing_reading", kanji }));
  });
}
