import { generatePath } from "react-router";
import type { ListRow } from "../../app/operations.ts";
import { routePath } from "../../routes/route-table.ts";
import type { ListedSession } from "./session-list.ts";

// 待っている承認の置き場（マシン・コンテナ）と、手元の会話の結びつけ方

type Place = NonNullable<ListRow<"approvals.list">["place"]>;
type Session = Pick<ListRow<"local_sessions.list">, "machine_id" | "container_id">;

/** 同じリポジトリか。マシンが届ける名前には持ち主が付かないことがあるので、どちらかに無ければ、名前だけを比べる */
export function sameRepository(a: string | undefined, b: string | undefined): boolean {
  const [one, other] = [(a ?? "").toLowerCase(), (b ?? "").toLowerCase()];
  if (one === "" || other === "") return false;
  return one.includes("/") && other.includes("/") ? one === other : one.split("/").at(-1) === other.split("/").at(-1);
}

/** その Issue の承認か。repo はその Issue のリポジトリで、分からなければ（null）結ばない。番号だけで決めると、別のリポジトリの同じ番号に当たる（#2095） */
export const isAboutIssue = (row: Pick<ListRow<"approvals.list">, "issues">, repo: string | null, issue: number): boolean =>
  row.issues.some((ref) => ref.endsWith(`#${issue}`) && repo !== null && sameRepository(ref.split("#")[0], repo));

/** その会話で待っている承認か */
export const isAtSession = (place: Place | null, session: Session): boolean =>
  place !== null && place.machine_id === session.machine_id && place.container_id === session.container_id;

/** 承認の置き場に当たる、一覧の会話 */
export const listedAtPlace = (place: Place, rows: readonly ListedSession[]): ListedSession | undefined => rows.find(({ row }) => isAtSession(place, row));

/** 承認の置き場に当たる会話の URL。残っていなければ null */
export function sessionOfPlace(place: Place, rows: readonly ListedSession[]): string | null {
  const found = listedAtPlace(place, rows);
  return found === undefined ? null : generatePath(routePath("R17"), { machineId: found.row.machine_id, containerId: found.row.container_id, sessionId: found.row.session_id });
}
