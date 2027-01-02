import { CONNECTORS } from "@nd-factory/contracts/connectors";
import { connectorConnectionCodec, connectorConnectionKey, type ConnectorConnectionRow, connectorConnectionWriterOf } from "@nd-factory/contracts/rows/connectors";
import { replaceRead, writeAtomically } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { Id } from "@nd-factory/core/ids";
import type { Logger } from "@nd-factory/core/log";
import { loadAll, type Loaded } from "../projects/rows.ts";
import { createSeatsOf } from "../teams/seats-of.ts";
import { companyDomainsOf } from "./companies.ts";

// 接続とチームの組（docs/nd-factory/connector-connections.md の「接続とチーム」）。会社の照合と、チームを持たない前からの接続を、本人の操作なしでチームに入れる処理。
// フィーチャートグルは見ない。Off にしても守りを消さない

const TABLE = "connectors";

type Read = Loaded<ConnectorConnectionRow>;
type TeamId = Id<"team">;

export const connectionsOf = (db: Db, userId: string): Promise<Read[]> => loadAll(db, connectorConnectionCodec, connectorConnectionKey({ holder_id: userId, connection_id: "" }).pk, "CONNECTION#", TABLE);

/** 接続をチームに入れた行。アカウントグループの列は残さない（「どのグループでも使う」も、ここで終わる） */
export function inTeam({ account_group: _left, ...row }: ConnectorConnectionRow, team_id: TeamId): ConnectorConnectionRow {
  return { ...row, team_id };
}

/**
 * 接続のアカウントの会社が、チームの会社のドメインに合うか。会社を見分けない種類は、いつも合う。undecided はオーナーがまだドメインを決めていない、
 * unreadable は決めた値を読めない。会社を確認できない接続は、合わないものとする
 */
export async function companyFit(db: Db, log: Pick<Logger, "warn">, { connector, company_domain }: Pick<ConnectorConnectionRow, "connector" | "company_domain">, teamId: TeamId): Promise<{ readonly kind: "fits" | "undecided" | "unreadable" } | { readonly kind: "mismatch"; readonly domains: readonly string[] }> {
  const declared = CONNECTORS.find(({ id }) => id === connector);
  if (declared?.type !== "oauth" || declared.company_claim === undefined) return { kind: "fits" };
  const domains = await companyDomainsOf({ db }, log, teamId);
  if (domains === null) return { kind: "unreadable" };
  if (domains.length === 0) return { kind: "undecided" };
  return domains.some((domain) => domain === company_domain) ? { kind: "fits" } : { kind: "mismatch", domains };
}

/** 前からの接続が入るチームの候補。チームのアプリでつないだものはそのチーム、ほかは、本人のチームが 1 つのときのそのチーム */
function candidateOf({ app }: ConnectorConnectionRow, teams: readonly TeamId[]): TeamId | undefined {
  if (app.kind === "team") return teams.find((team) => team === app.team_id);
  return teams.length === 1 ? teams[0] : undefined;
}

/**
 * チームを持たない前からの接続のうち、入れる先が決まるものをチームに入れる。同じチームと種類に 2 つ以上当たるものと、「どのグループでも使う」だったもの、
 * 会社が合わないか確認できないものは入れず、本人が選ぶまで使えないままにする。並んだ変更に負けたら何もしない（次に読むときに入れ直す）
 */
export async function settleConnections(db: Db, log: Pick<Logger, "warn">, userId: Id<"usr">): Promise<void> {
  const connections = await connectionsOf(db, userId);
  const undecided = connections.filter(({ row }) => row.team_id === undefined);
  if (undecided.length === 0) return;
  const teams = (await createSeatsOf(db)(userId)).map(({ teamId }) => teamId);
  const found = await Promise.all(
    undecided.map(async (read) => {
      const team = candidateOf(read.row, teams);
      if (team === undefined) return [];
      const { kind } = await companyFit(db, log, read.row, team);
      return kind === "fits" || kind === "undecided" ? [{ read, team }] : [];
    }),
  );
  const candidates = found.flat();
  const placed = [...connections.map(({ row }) => ({ connector: row.connector, team: row.team_id })), ...candidates.map(({ read, team }) => ({ connector: read.row.connector, team }))];
  const isAlone = ({ read, team }: (typeof candidates)[number]): boolean => placed.filter((one) => one.team === team && one.connector === read.row.connector).length === 1;
  const moves = candidates.filter((one) => one.read.row.account_group !== "any" && isAlone(one));
  await Promise.all(
    moves.map(({ read, team }) => {
      const next = inTeam(read.row, team);
      return writeAtomically(db, [replaceRead({ table: TABLE, codec: connectorConnectionWriterOf(next), read, next, onConflict: "fail" })]);
    }),
  );
}
