// 写しにする種類の表（docs/nd-factory/detail/web-data.md の「端末に保存するもの」）。表に無いレスポンスは端末に置かない。
// 操作のレスポンスの形は #28 が決めるまで未定なので、プロジェクトの ID は中身の `project_id` の項目から集める

type KindDef = {
  operations: readonly string[];
  // 1 件の写しに残す項目の数の上限（web-data.md の「端末に保存するもの」）
  limit?: number;
  // 項目の本文（body）の長さの合計の上限。あるときは時系列の昇順の写しとして、古い方から落とし、新しい方を残す（手元の会話のチャンク）
  maxBytes?: number;
};

const SNAPSHOT_KINDS = {
  organizers: { operations: ["organizers.list", "organizers.get"] },
  "organizer-messages": { operations: ["organizer_messages.list"], limit: 200 },
  "approvals-list": { operations: ["approvals.list"] },
  "waiting-counts": { operations: ["waiting_counts.get"] },
  approval: { operations: ["approvals.get"] },
  notices: { operations: ["notices.list"], limit: 100 },
  // 手元の会話（R17）。チャンクは古い順で、新しい方の 200 チャンクかつ本文の合計 4 MB を残す
  "local-messages": { operations: ["local_messages.list"], limit: 200, maxBytes: 4 * 1024 * 1024 },
  "local-sessions": { operations: ["machines.list", "local_sessions.list"] },
  // 設定の「自分のマシン」（R19）。マシンと、集めている置き場を出すための会話の一覧
  "own-machines": { operations: [] },
  // ndf設定（R23）の、見る場所ごとの最後に読んだ値
  "ndf-settings": { operations: ["ndf_settings.list"] },
  // ndf-home のリポジトリのテーマの一覧（R14）と、開いたテーマ（R24）。ほかの文書は端末に置かない
  themes: { operations: ["themes.list"] },
  theme: { operations: ["themes.get"] },
  // teams.list と projects.list から段 1 が作る
  places: { operations: [] },
  self: { operations: ["users.get"] },
  // アカウントに入れたプラグインと Skill の一覧（R14 の「プラグイン」）
  plugins: { operations: ["plugins.list"] },
  // つないだコネクタの一覧（R14 の「プラグイン」）
  connections: { operations: ["connections.list"] },
  // ここから下はフロントの状態
  "last-project": { operations: [] },
  "last-conversation": { operations: [] },
  // ヘッダーで選んだチームと、会話をチームに結び付けるのに使うチーム・プロジェクト・リポジトリ
  "selected-team": { operations: [] },
  "team-places": { operations: [] },
  // サイドバーに固定したセッションと、外したセッション
  "session-marks": { operations: [] },
  // システムメッセージの履歴（#2225）。期限と件数の上限は ui/system-message-history.ts が持つ
  "system-messages": { operations: [] },
  // 止まった置き場の会話（過去のセッション）の最後に読んだ値。枠の一覧（local-sessions）は動いている置き場の会話だけを持つ（#1267）
  "past-sessions": { operations: [] },
  // 進捗のカードに出す受け入れテストの、最後に受け取った一覧（#2522）。セッションごとに 1 つ
  "acceptance-tests": { operations: [] },
  // 「ステータス」パネルの、最後に受け取った測った値（#3553）。所有PC ごとに 1 つ
  "machine-status": { operations: [] },
  section: { operations: [] },
  // 最後に読んだ、自分に効くフィーチャートグル（#1750）。つながらないときに使う
  "feature-flags": { operations: [] },
  // セットアップを一度終えたこと（自分のセッションを一度でも読めた）。ステップが済んだかには使わない
  "setup-done": { operations: [] },
} satisfies Record<string, KindDef>;

export type SnapshotKind = keyof typeof SNAPSHOT_KINDS;

export function kindDefOf(kind: string): KindDef | null {
  return Object.hasOwn(SNAPSHOT_KINDS, kind) ? SNAPSHOT_KINDS[kind as SnapshotKind] : null;
}

export function snapshotKindOf(operation: string): SnapshotKind | null {
  const found = Object.entries(SNAPSHOT_KINDS).find(([, def]) => (def.operations as readonly string[]).includes(operation));
  return found === undefined ? null : (found[0] as SnapshotKind);
}

export function projectIdsOf(_kind: SnapshotKind, value: unknown): string[] {
  const ids = new Set<string>();
  const visit = (node: unknown) => {
    if (node === null || typeof node !== "object") return;
    for (const [key, child] of Object.entries(node)) {
      if (key === "project_id" && typeof child === "string") ids.add(child);
      else visit(child);
    }
  };
  visit(value);
  return [...ids];
}
