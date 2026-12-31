import { type MachineStatus, STATUS_ROLES } from "@nd-factory/contracts/machine-status";

// 測った値から、カードに出す合計を作る（docs/nd-factory/detail/machine-status.md の「カードの中身」）。
// nd ランタイムはセッションごとに返すので、足すのは受け手である。測れなかった値は null のままにし、0 にしない

type Sessions = NonNullable<MachineStatus["sessions"]>;
type SessionStatus = Sessions[number];
type StatusRole = (typeof STATUS_ROLES)[number];
type RoleRow = { readonly role: StatusRole; readonly ai: number; readonly processes: number };

/** 役ごとの AI とプロセスの合計。missing は、数えられないセッションがあるか。1 つも数えられなければ null */
export function roleTotals({ sessions, sessions_remaining }: Pick<MachineStatus, "sessions" | "sessions_remaining">): { readonly rows: readonly RoleRow[]; readonly missing: boolean } | null {
  if (sessions === null) return null;
  const running = sessions.filter((session) => session.running);
  const counted = running.flatMap(({ roles }) => (roles == null ? [] : [roles]));
  if (running.length > 0 && counted.length === 0) return null;
  const sum = (role: StatusRole, of: "ai" | "processes") => counted.reduce((total, roles) => total + roles[role][of], 0);
  const rows = STATUS_ROLES.map((role) => ({ role, ai: sum(role, "ai"), processes: sum(role, "processes") }));
  // どの役にも当たらない AI が無ければ、「そのほか」は出さない
  return { rows: rows.filter(({ role, ai }) => role !== "other" || ai > 0), missing: counted.length < running.length || sessions_remaining !== undefined };
}

/** セッションのコンテナの数 */
export const sessionCounts = (sessions: Sessions): { readonly running: number; readonly stopped: number } => {
  const running = sessions.filter((session) => session.running).length;
  return { running, stopped: sessions.length - running };
};

/** それ以外のコンテナの数。helpers は、そのうち nd-factory の補助（Docker のサイドカーなど、セッションに付くものを含む） */
export function otherCounts({ sessions, other_containers }: Pick<MachineStatus, "sessions" | "other_containers">): { readonly all: number; readonly helpers: number } | null {
  if (sessions === null || other_containers === null) return null;
  const helpers = sessions.reduce((total, { attached_containers }) => total + attached_containers, other_containers.nd_factory);
  return { all: helpers + other_containers.others, helpers };
}

/** 大きさ。null は測れなかった、undefined はまだ測っていない */
type Size = number | null | undefined;
type SizeRow = { readonly part: "work" | "worktree" | "ndf" | "sqlite" | "docker" | "layer"; readonly bytes: Size };

/** コンテナ全体の大きさ */
export const totalSize = ({ container_sizes: sizes }: SessionStatus): Size => (sizes ? sizes.work_bytes + sizes.docker_bytes + sizes.layer_bytes : sizes);

/** 大きさの内訳。作業場所の中は、コンテナが止まっていると測れないので、前に測った値があるときだけ出す */
export function sizeRows({ running, container_sizes: whole, workspace_sizes: inner }: SessionStatus): readonly SizeRow[] {
  const inside: SizeRow[] = [
    { part: "worktree", bytes: inner && inner.worktree_bytes },
    { part: "ndf", bytes: inner && inner.ndf_bytes },
    { part: "sqlite", bytes: inner && inner.sqlite_bytes },
  ];
  return [{ part: "work", bytes: whole && whole.work_bytes }, ...(running || inner ? inside : []), { part: "docker", bytes: whole && whole.docker_bytes }, { part: "layer", bytes: whole && whole.layer_bytes }];
}
