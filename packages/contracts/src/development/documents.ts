import type { ConversationLanguage } from "../values.ts";

// 渡す文書（開発への移行で新しいリポジトリに入れる文書）の形（issues/3476/design.md の「渡す文書」）。
// 文書は本人の対話の言語で書くので、見出しと先頭の文を言語ごとに持つ。言語を足すと、ここに無いことを型の検査が落とす

type InLanguages = Readonly<Record<ConversationLanguage, string>>;

/** 文書の先頭に書く文。「案」であることと、承認をプロジェクトの側で受けることを示す */
export const DRAFT_STATUS: InLanguages = {
  ja: "状態: 案。承認は、このプロジェクトで受ける",
  en: "Status: Draft. Approval will be given in this project",
  "zh-Hans": "状态：草案。将在本项目中接受批准",
  "zh-Hant": "狀態：草案。將在本專案中接受核准",
  ko: "상태: 초안. 승인은 이 프로젝트에서 받는다",
  es: "Estado: Borrador. La aprobación se dará en este proyecto",
  fr: "État : Brouillon. L’approbation sera donnée dans ce projet",
  de: "Status: Entwurf. Die Freigabe erfolgt in diesem Projekt",
};

/** 中身の無い見出しの下に書く文 */
export const NOTHING: InLanguages = { ja: "無し", en: "None", "zh-Hans": "无", "zh-Hant": "無", ko: "없음", es: "Ninguno", fr: "Aucun", de: "Keine" };

/** 要求の文書が必ず持つ見出し */
export const REQUIREMENTS_HEADINGS = {
  what: { ja: "作るもの", en: "What to build", "zh-Hans": "要做的东西", "zh-Hant": "要做的東西", ko: "만들 것", es: "Qué se construye", fr: "Ce qu’il faut construire", de: "Was gebaut wird" },
  usage: { ja: "使い方", en: "How it is used", "zh-Hans": "使用方式", "zh-Hant": "使用方式", ko: "사용 방법", es: "Cómo se usa", fr: "Utilisation", de: "Verwendung" },
  first: { ja: "最初に作る範囲", en: "First scope", "zh-Hans": "首先要做的范围", "zh-Hant": "首先要做的範圍", ko: "처음 만들 범위", es: "Primer alcance", fr: "Premier périmètre", de: "Erster Umfang" },
  later: { ja: "後で足すもの", en: "To add later", "zh-Hans": "以后添加的内容", "zh-Hant": "以後新增的內容", ko: "나중에 추가할 것", es: "Para más adelante", fr: "À ajouter plus tard", de: "Später hinzuzufügen" },
  out_of_scope: { ja: "範囲の外", en: "Out of scope", "zh-Hans": "范围之外", "zh-Hant": "範圍之外", ko: "범위 밖", es: "Fuera del alcance", fr: "Hors périmètre", de: "Nicht im Umfang" },
  needs: { ja: "開発に要るもの", en: "Needed for development", "zh-Hans": "开发所需", "zh-Hant": "開發所需", ko: "개발에 필요한 것", es: "Necesario para el desarrollo", fr: "Nécessaire au développement", de: "Für die Entwicklung nötig" },
} as const satisfies Record<string, InLanguages>;

/** 決定の文書が必ず持つ見出し */
export const DECISIONS_HEADINGS = {
  person: { ja: "人が決めたこと", en: "Decided by people", "zh-Hans": "由人决定的事项", "zh-Hant": "由人決定的事項", ko: "사람이 정한 것", es: "Decidido por personas", fr: "Décidé par des personnes", de: "Von Menschen entschieden" },
  ai: { ja: "AI の案", en: "Proposed by AI", "zh-Hans": "AI 的提案", "zh-Hant": "AI 的提案", ko: "AI의 제안", es: "Propuesto por la IA", fr: "Proposé par l’IA", de: "Von der KI vorgeschlagen" },
  open: { ja: "未決の問い", en: "Open questions", "zh-Hans": "未决的问题", "zh-Hant": "未決的問題", ko: "미정인 질문", es: "Preguntas abiertas", fr: "Questions ouvertes", de: "Offene Fragen" },
} as const satisfies Record<string, InLanguages>;

export type DocumentHeading = keyof typeof REQUIREMENTS_HEADINGS | keyof typeof DECISIONS_HEADINGS;

type DocumentForm = { readonly path: string; readonly required: boolean; readonly headings: Readonly<Partial<Record<DocumentHeading, InLanguages>>> };

/**
 * 要求・決定・設計の文書。path は、文書を入れるフォルダ（docs/ か、同じ名前のファイルがもうあるときの docs/<短い名前>/）からの相対。
 * 見た目の見本は mock/ の下に置き、無くてよい
 */
export const DEVELOPMENT_DOCUMENTS: readonly DocumentForm[] = [
  { path: "requirements.md", required: true, headings: REQUIREMENTS_HEADINGS },
  { path: "decisions.md", required: true, headings: DECISIONS_HEADINGS },
  { path: "design.md", required: false, headings: {} },
];
