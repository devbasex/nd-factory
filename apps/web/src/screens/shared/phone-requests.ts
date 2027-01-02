import type { ListRow, RouteClient, ScreenIo } from "../../app/operations.ts";
import { callSigned, classifyRead } from "./reply-verdict.ts";

// 確かめの依頼の一覧（docs/nd-factory/mfa-phone.md の「API」）の読み方。依頼を出した PC と、答えるスマートフォンが使う

export type PhoneRow = ListRow<"mfa_phone_requests.list">;

/** 今の依頼の行。読めなければ null */
export async function readPhoneRows(client: RouteClient<"R14">, io: ScreenIo, returnTo: string): Promise<readonly PhoneRow[] | null> {
  const reply = await callSigned(() => client.call("mfa_phone_requests.list", [{}]), io, returnTo);
  const read = reply === null ? null : classifyRead(reply, "list");
  if (read?.kind === "empty") return [];
  if (read?.kind !== "rows") return null;
  return (read.results as readonly { items: readonly PhoneRow[] }[])[0]?.items ?? [];
}
