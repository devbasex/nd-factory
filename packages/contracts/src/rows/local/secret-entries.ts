import { z } from "zod";
import { idOf } from "../../ids.ts";
import { SECRET_PROJECTS_MAX, SECRET_VALUE_MAX_BYTES, secretDelivery, secretDescription, secretKind, secretName, secretToolId } from "../secrets.ts";

// シークレットの登録の案（種類 secret_entry）の形。案の行（setting-proposals.ts）と、確定した登録の行（secret-transfers.ts）が使う

// シークレットの入力のカード（docs/nd-factory/mission-scenarios.md の「シークレットの入力のカード」）。AI は値の無い案だけを書く。
// 値の欄を形に持たないので、値を足した案は受けない。値は本人がカードに入れ、フロントから secrets.create か secrets.update へ直に送る。
// secret_kind は値の渡し方（secrets.create の kind。変更の種類の kind と名前を分ける）
const entryProjects = z.array(idOf("prj")).max(SECRET_PROJECTS_MAX);
export const secretEntryPlace = z.discriminatedUnion("holder", [
  z.strictObject({ holder: z.literal("user"), project_ids: entryProjects }),
  z.strictObject({ holder: z.literal("project"), project_id: idOf("prj") }),
  z.strictObject({ holder: z.literal("team"), team_id: idOf("team"), project_ids: entryProjects }),
]);
export const secretEntryChange = z.strictObject({
  kind: z.literal("secret_entry"),
  place: secretEntryPlace,
  name: secretName,
  secret_kind: secretKind,
  delivery: secretDelivery,
  tool: secretToolId.optional(),
  description: secretDescription.optional(),
});

// 預けた値（issues/3877/design.md の「値を出さずに登録の案へ渡す」）を使う登録。預けた値の ID と大きさ（バイト）だけを持ち、値は持たない。確定すると、案を書いたセッションの PC が値を受け取りの関数へ送る
export const heldEntryChange = secretEntryChange.extend({ held: idOf("hld"), held_bytes: z.int().min(1).max(SECRET_VALUE_MAX_BYTES) });
