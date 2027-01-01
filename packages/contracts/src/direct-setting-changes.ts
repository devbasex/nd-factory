import type { ChangedSetting } from "./rows/local/setting-changes.ts";
import type { RequestedSettingChange } from "./rows/local/setting-proposals.ts";

// 確認なしで変えられる設定の一覧（issues/3877/design.md の「確認なしで変えられる設定の一覧」）。開発のセッションのオーガナイザーが、本人の確定を待たずに変えられるのは、
// ここにあるものだけで、無いものは案になる。足すときは、同じ章の 4 つの条件を満たすことを書いて、設計の承認を受ける

export type DirectKind = ChangedSetting["kind"];
type ChangeOf<Kind extends DirectKind> = Extract<RequestedSettingChange, { kind: Kind }>;
type BeforeOf<Kind extends DirectKind> = Extract<ChangedSetting, { kind: Kind }>["before"];

/** inner が outer と同じか、その中にあるか。「.」はリポジトリの根 */
const isWithin = (inner: string, outer: string): boolean => outer === "." || inner === outer || inner.startsWith(`${outer}/`);

/** 種類ごとの、確認なしで変えてよい条件 */
const DIRECT_SETTING_CHANGES: { readonly [Kind in DirectKind]: (change: ChangeOf<Kind>, before: BeforeOf<Kind>) => boolean } = {
  project_rename: () => true,
  // 読めるものを広げない。ブランチが今と同じで、新しい置き場のどれもが、今の置き場のどれかの中にある
  repository_documents: ({ doc_branch, doc_paths }, before) => doc_branch === before.doc_branch && doc_paths.every((path) => before.doc_paths.some((place) => isWithin(path, place))),
};

export const isDirectKind = <Change extends { readonly kind: string }>(change: Change): change is Extract<Change, { kind: DirectKind }> => Object.hasOwn(DIRECT_SETTING_CHANGES, change.kind);

/** 今の値が before のとき、確認なしで変えてよいか */
export function isDirectChange(change: ChangeOf<DirectKind>, before: BeforeOf<DirectKind>): boolean {
  // 表は種類ごとに型を照らしてある。引いた条件と変更の種類が同じことは、型では表せない
  const allows = DIRECT_SETTING_CHANGES[change.kind] as (change: ChangeOf<DirectKind>, before: BeforeOf<DirectKind>) => boolean;
  return allows(change, before);
}
