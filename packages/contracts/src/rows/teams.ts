import { z } from "zod";
import { repairIdentity, rowCodec } from "../row-codec.ts";
import { idOf } from "../ids.ts";
import { currencyCode, money, utcDateTime } from "../values.ts";
import { overwriteRow, type RowKey, uuid, versionlessRow } from "./common.ts";
import { emailLabel } from "./users.ts";

// db-teams の行（チーム・席・招待・月の使った量）。
// 利用者の ID を user_id の列に持つのは、席の行と子どもの利用者の行だけにする（どちらも利用者の属するチームで、user-seats の索引に載る）

export const seatRole = z.enum(["owner", "member"]);
// 招待のメールアドレスの入力の形。正規形に加えて、メールアドレスの形（空白を含まず @ の両側と . がある）を照らす
export const invitedEmail = emailLabel.regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/);

// 料金プランの行の名前（data/plans.json の name と同じ形）
export const planName = z.string().regex(/^[a-z][a-z0-9_]*$/);

// チーム（TEAM#<チーム> / TEAM）。上書き
export const teamRow = overwriteRow(1, {
  team_id: idOf("team"),
  name: z.string().min(1).max(100),
  plan: planName,
  currency: currencyCode,
  monthly_cap: money.optional(),
  // 廃した実行の場所の列（#1204）。今の処理は読まず、新しい行には "machine" を書く。この列を必ず読む前の版へ戻せるように残し、前の版が書いた値もそのまま読む
  default_place: z.string().min(1),
  // 廃した推論の列（#1226）。今の処理は読まず、新しい行には "managed" を書く。default_place と同じく、この列を必ず読む前の版へ戻せるように残し、前の版が書いた値もそのまま読む
  default_inference: z.string().min(1),
  // 1 人だけのチームの印（I37）。作るときにだけ付き、外す操作は無い
  solo: z.literal(true).optional(),
  // チャイルドモードを許すチームの印（docs/nd-factory/kids-mode.md）。Off にすると列ごと消える
  child_mode: z.literal(true).optional(),
  created_at: utcDateTime,
});
export type TeamRow = z.infer<typeof teamRow>;
export const teamKey = (row: TeamRow): RowKey => ({ pk: `TEAM#${row.team_id}`, sk: "TEAM" });

// 席（TEAM#<チーム> / SEAT#<利用者>）。上書き
export const seatRow = overwriteRow(1, {
  team_id: idOf("team"),
  user_id: idOf("usr"),
  role: seatRole,
  added_at: utcDateTime,
});
export type SeatRow = z.infer<typeof seatRow>;
export const seatKey = (row: SeatRow): RowKey => ({ pk: `TEAM#${row.team_id}`, sk: `SEAT#${row.user_id}` });

// 子どもの利用者（TEAM#<チーム> / CHILD#<利用者>）。上書き。子どもは席を持たないので、席を直に読む所は子どもを通さない。
// 見える範囲は認可の判定だけが決める（docs/nd-factory/kids-mode.md の「子どもの利用者の見える範囲」）
export const childRow = overwriteRow(1, {
  team_id: idOf("team"),
  user_id: idOf("usr"),
  added_at: utcDateTime,
});
export type ChildRow = z.infer<typeof childRow>;
export const childKey = (row: Pick<ChildRow, "team_id" | "user_id">): RowKey => ({ pk: `TEAM#${row.team_id}`, sk: `CHILD#${row.user_id}` });

// 招待（TEAM#<チーム> / INVITE#<招待>）。上書き。状態は accepted_at・withdrawn_at・expires_at から導く
export const invitationRow = overwriteRow(1, {
  invitation_id: idOf("inv"),
  team_id: idOf("team"),
  // 招く相手のメールアドレス（正規形。受ける人の検証済みのログインのメールと照合する）
  email: emailLabel,
  role: seatRole,
  created_by: idOf("usr"),
  created_at: utcDateTime,
  expires_at: utcDateTime,
  accepted_by: idOf("usr").optional(),
  accepted_at: utcDateTime.optional(),
  withdrawn_at: utcDateTime.optional(),
});
export type InvitationRow = z.infer<typeof invitationRow>;
export const invitationKey = (row: InvitationRow): RowKey => ({ pk: `TEAM#${row.team_id}`, sk: `INVITE#${row.invitation_id}` });

// 見守る人の約束への同意（TEAM#<チーム> / CONSENT#<同意の時刻>#<ID>）。追記だけ。チャイルドモードを Off にしても消さない
export const guardianConsentRow = versionlessRow(1, {
  consent_id: uuid,
  team_id: idOf("team"),
  agreed_by: idOf("usr"),
  agreed_at: utcDateTime,
  // 同意した約束の文の版（values.ts の GUARDIAN_PROMISE_VERSION のその時の値）
  promise_version: z.int().min(1),
});
export type GuardianConsentRow = z.infer<typeof guardianConsentRow>;
export const guardianConsentKey = (row: GuardianConsentRow): RowKey => ({ pk: `TEAM#${row.team_id}`, sk: `CONSENT#${row.agreed_at}#${row.consent_id}` });

// 月の使った量（TEAM#<チーム> / USAGE#<UTC の年月>）。上書き（usageAddItem が加算）。
// 使った額は金額の地図でなく used_amount_minor と used_currency の 2 列で持ち、どちらも必ず持たせて I15 を守る
export const usageMonthRow = overwriteRow(1, {
  team_id: idOf("team"),
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
  used_amount_minor: z.int().min(0),
  used_currency: currencyCode,
});
export type UsageMonthRow = z.infer<typeof usageMonthRow>;
export const usageMonthKey = (row: UsageMonthRow): RowKey => ({ pk: `TEAM#${row.team_id}`, sk: `USAGE#${row.month}` });

// 行の版の読み手と書き手。今の行はどれも版 1 で、前の版を持たない。
// U3b より前の書き手が保存した行（incarnation と、U3b で足した version の無い行）を、旧形式の補い（repairIdentity）で読む
export const teamCodec = rowCodec({ latest: { version: 1, schema: teamRow }, writeVersion: 1, repair: repairIdentity({ version: false }), keyOf: teamKey });
export const seatCodec = rowCodec({ latest: { version: 1, schema: seatRow }, writeVersion: 1, repair: repairIdentity({ version: false }), keyOf: seatKey });
export const invitationCodec = rowCodec({ latest: { version: 1, schema: invitationRow }, writeVersion: 1, repair: repairIdentity({ version: false }), keyOf: invitationKey });
export const usageMonthCodec = rowCodec({ latest: { version: 1, schema: usageMonthRow }, writeVersion: 1, repair: repairIdentity({ version: false }), keyOf: usageMonthKey });
export const guardianConsentCodec = rowCodec({ latest: { version: 1, schema: guardianConsentRow }, writeVersion: 1, keyOf: guardianConsentKey });
export const childCodec = rowCodec({ latest: { version: 1, schema: childRow }, writeVersion: 1, keyOf: childKey });
