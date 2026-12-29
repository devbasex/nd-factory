import { writeRow } from "@nd-factory/contracts/row-codec";
import { childCodec, childConsentCodec, guardianConsentCodec } from "@nd-factory/contracts/rows/teams";
import type { Id } from "@nd-factory/core/ids";
import type { FakeTable } from "../../../../packages/core/test/fakes/table.ts";

const AT = "2026-12-01T00:00:00.000Z";
const INC = "3f6c1a2b-4d5e-4f70-8a9b-0c1d2e3f4a5b";
const CHILD: Id<"usr"> = "usr_01890a5d-ac96-774b-bcce-0000000000c1";

/** 前の版が書いた、チャイルドモードの印・子ども・2 つの同意の行を、今あるチームに置く */
export function seedKidsRows(table: FakeTable, team_id: Id<"team">, owner: Id<"usr">): void {
  const base = { schema_version: 1, incarnation: INC, team_id } as const;
  table.seed("teams", { ...table.row("teams", { pk: `TEAM#${team_id}`, sk: "TEAM" })!, child_mode: true });
  table.seed("teams", writeRow(childCodec, { ...base, version: 1, user_id: CHILD, nickname: "そら", birth_year: 2015, birth_month: 6, stage: "g5", stage_fixed: false, added_at: AT }));
  table.seed("teams", writeRow(guardianConsentCodec, { ...base, consent_id: INC, agreed_by: owner, agreed_at: AT, promise_version: 1 }));
  table.seed("teams", writeRow(childConsentCodec, { ...base, consent_id: INC, child_user_id: CHILD, agreed_by: owner, agreed_at: AT, is_guardian: true, consent_version: 1 }));
}
