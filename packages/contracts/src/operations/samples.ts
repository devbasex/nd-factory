// 画面の操作の見本が共有する作り物の値。操作のファイルをまたいで同じ対象を指すように、ここだけに置く

export const uuid = (n: number): string => `01935b4e-7c2a-7d10-8f3e-${n.toString(16).padStart(12, "0")}`;

// projects.list の見本のプロジェクト
export const PROJECT_A = `prj_${uuid(0xa011)}`;
export const PROJECT_B = `prj_${uuid(0xa012)}`;

export const ORG_ACTIVE = `org_${uuid(0xc001)}`;
export const SPRINT_A = `spr_${uuid(0xd001)}`;
// 手元の会話の見本のマシン
export const MACHINE = `mch_${uuid(0xe201)}`;
export const APPROVAL_A = `apr_${uuid(0xd002)}`;

export const list = <T>(items: T[]) => ({ ok: true, items, next_cursor: null });

// 1 件の成功の見本の形
export const one = <T>(item: T) => ({ ok: true, item });

// プロジェクト別の一覧の見本（byProject）。projects.list の見本のプロジェクトごとに、行の project_id がそのプロジェクトの一覧
export const byProject = <T extends { project_id: string }>(rows: readonly T[]) =>
  Object.fromEntries([PROJECT_A, PROJECT_B].map((p) => [p, [list(rows.filter((r) => r.project_id === p))]]));
