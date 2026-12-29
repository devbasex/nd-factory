import { z } from "zod";
import { idOf } from "../../ids.ts";
import { browserEndReason, browserPurpose } from "../../rows/local/browser-connections.ts";
import { localBrowserOrigins } from "../../rows/users.ts";
import { utcDateTime } from "../../values.ts";
import { ownedBy, PERIODIC } from "../marks.ts";
import { containerIdent, EDITOR_TICKET_PATTERN, requestIntervalSeconds } from "./shared.ts";

const { self } = ownedBy("#2261");

export const BROWSER_CONNECTIONS_OPERATIONS = [
  // セッションの AI が、手元の Chrome への接続を頼む。どのセッションのどの接続を、どのオリジンで頼んだかを残し、目的の文は残さない
  self("machine", "machine.browser_connections.create", "write", { auditKeys: ["machine_id", "session_id", "connection_id"] }),
  // セッションの、直前の接続が切れた理由と時刻を読む。どのセッションの分を読んだかだけを残す
  self("machine", "machine.browser_connections.get", "write", { ...PERIODIC, auditKeys: ["machine_id", "session_id"] }),
] as const;

// ---- 手元の Chrome への接続（docs/nd-factory/local-browser.md の「nd ランタイムとの間の形」） ----

// セッションの AI が頼む接続（machine.browser_connections.create）。目的とオリジン（無ければ空）だけを送り、カードに出す。押すのは本人で、頼んだだけではつながらない。
// つないだ後にオリジンを足すときも、同じ操作で足す分だけを頼む
export const browserConnectionsCreateRequest = z.strictObject({ ...containerIdent, purpose: browserPurpose, origins: localBrowserOrigins });
export type BrowserConnectionsCreateRequest = z.infer<typeof browserConnectionsCreateRequest>;
export const browserConnectionsCreateResponse = z.strictObject({ connection_id: idOf("bcn"), request_interval_seconds: requestIntervalSeconds });
// セッションの、直前の接続が切れた理由と時刻（machine.browser_connections.get）。切れた接続が無ければ null。waiting は、本人の許可を待っている頼みがあること。
// 目的・オリジン・接続の ID は返さない。開発者モードでなくなって切れたこと（developer）は、本人が切った page として返す（前の版の nd ランタイムも読める）
export const browserConnectionsGetRequest = z.strictObject({ session_id: idOf("ses") });
export const browserConnectionStatus = z.strictObject({ ended: z.strictObject({ reason: browserEndReason.exclude(["developer"]), ended_at: utcDateTime }).nullable(), waiting: z.boolean() });
export type BrowserConnectionStatus = z.infer<typeof browserConnectionStatus>;
export const browserConnectionsGetResponse = z.strictObject({ ...browserConnectionStatus.shape, request_interval_seconds: requestIntervalSeconds });
// 本人がつないだ接続 1 つへ、nd ランタイムがつなぐための値。relay_url と ticket の扱いはエディターと同じ（渡すのは 1 回だけ）
export const browserConnectionInstruction = z.strictObject({ session_id: idOf("ses"), connection_id: idOf("bcn"), relay_url: z.url({ protocol: /^wss$/ }), ticket: z.string().regex(EDITOR_TICKET_PATTERN) });
export type BrowserConnectionInstruction = z.infer<typeof browserConnectionInstruction>;
// 1 回の応答で渡す接続の数の上限
export const BROWSER_CONNECTIONS_MAX = 16;
