// 捌く者ごとの期限の長さ（ミリ秒）。過ぎたら元の形のまま人へ出す。バトラーは人との話を持たないので、応答の区切りを待たずに短くする。
// 承認と質問（rows/decisions.ts）と失敗（queue-failures.ts）が同じ値を使う。フロントも読むので、行の形と分けて置く
export const TRIAGE_WINDOW_MS = { butler: 10 * 60_000, organizer: 20 * 60_000 } as const;
