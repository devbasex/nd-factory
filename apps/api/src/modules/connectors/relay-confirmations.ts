import type { ConnectorConfirmationRow } from "@nd-factory/contracts/rows/connectors";
import { expireAtSeconds } from "@nd-factory/contracts/rows/common";
import { type Id, newId, parseId } from "@nd-factory/core/ids";
import { errorNameOf } from "@nd-factory/core/log";
import type { ToolArguments } from "./cipher.ts";
import type { Admission, ConnectorGrant, ConnectorRelayDeps } from "./ports.ts";
import { AGAIN_TEXT, type Answer, failure, NO_TOOL_TEXT, readOnlyText, textOf } from "./relay-answers.ts";
import { accessOf, usableConnection } from "./relay-offers.ts";
import type { RelaySending, Send } from "./relay-sending.ts";
import { ReauthRequiredError } from "./tokens.ts";
import { UpstreamProtocolError } from "./upstream.ts";

// 書き込みの確認（docs/nd-factory/connectors.md の「書き込みの確認」）。値を保存して本人の確認を待ち、AI が確認の ID を渡したときに 1 回だけ送る

// 確認に答えて、送れる長さ
const CONFIRMATION_LIFETIME_MS = 10 * 60_000;
// 確認が持てる値の大きさ。包んだ暗号文が、行の列の上限（40 KB）に収まるようにする
const ARGUMENTS_MAX_BYTES = 36_000;

const UNCERTAIN_TEXT = "The write may have reached the service, and it is not sent again. Check the service before calling the tool again.";

/** 確認が、今は送れない理由。送れれば null */
function unsendable({ state, expires_at }: ConnectorConfirmationRow, nowMs: number): Answer | null {
  if (state === "sent") return failure("refused", `This confirmation was already used, and a write is sent only once. ${AGAIN_TEXT}`);
  if (state === "declined") return failure("refused", "The user declined this write, so nothing was sent. Do not ask for the same write again unless the user wants it.");
  if (Date.parse(expires_at) <= nowMs) return failure("refused", `This confirmation expired at ${expires_at}. ${AGAIN_TEXT}`);
  return state === "waiting" ? { outcome: "waiting", result: { content: [textOf(`Still waiting for the user's confirmation until ${expires_at}. Nothing has been sent. Ask the user to answer it before calling again.`)] } } : null;
}

export function createConfirmedWrites({ store, clock, log, cipher, settingsUrl }: ConnectorRelayDeps, { withTool, send }: RelaySending) {
  /** 書く道具の値を保存して、本人の確認を待たせる。相手へは送らない */
  const askUser =
    ({ userId, sessionId }: Admission, connector: ConnectorGrant["connector"], tool: string, args: ToolArguments): Send =>
    async ({ holder_id, connection_id }) => {
      if (Buffer.byteLength(JSON.stringify(args)) > ARGUMENTS_MAX_BYTES) return failure("refused", `The arguments are too large to confirm (over ${ARGUMENTS_MAX_BYTES} bytes), so nothing was sent. Split the write into smaller calls.`);
      const confirmation_id = newId("cnf", clock);
      const expiresAtMs = clock.epochMs() + CONFIRMATION_LIFETIME_MS;
      const expires_at = new Date(expiresAtMs).toISOString();
      const arguments_ciphertext = await cipher.sealArguments(args, { holder_id, connector: connector.id, target_id: confirmation_id });
      await store.addConfirmation({ version: 1, confirmation_id, holder_id: userId as Id<"usr">, connector: connector.id, connection_id, session_id: sessionId as Id<"ses">, tool, arguments_ciphertext, state: "waiting", created_at: clock.iso(), expires_at, expire_at: expireAtSeconds(expiresAtMs) });
      const text = `Nothing has been sent to ${connector.name.en} yet. This write waits for the user's confirmation in nd-factory until ${expires_at}. Ask the user to answer it, then call connectors_call with only this confirmation_id to send it and get the result: ${confirmation_id}`;
      return { outcome: "waiting", result: { content: [textOf(text)] } };
    };

  /** 本人が「行う」と答えた確認を、保存した値のまま送る。送る前に印を書けた 1 回だけが送る */
  const sendConfirmed =
    (connector: ConnectorGrant["connector"], row: ConnectorConfirmationRow): Send =>
    async (connection) => {
      // 道具の一覧を読み直す間に、接続を移したか無効にしたかもしれない。変わっていれば送らず、確認も使わない
      const latest = await store.connection(connection);
      if (latest?.version !== connection.version || latest.incarnation !== connection.incarnation) return failure("refused", "The connection changed just before sending, so nothing was sent. Call connectors_call again with the same confirmation_id.");
      const args = await cipher.openArguments(row.arguments_ciphertext, { ...row, target_id: row.confirmation_id });
      if ((await store.replaceConfirmation(row, { ...row, state: "sent" })) === null) return failure("refused", `This confirmation has just been used. ${AGAIN_TEXT}`);
      try {
        return await send(connector, row.tool, args)(connection);
      } catch (error) {
        if (error instanceof ReauthRequiredError || error instanceof UpstreamProtocolError) throw error;
        log.error("確認した書き込みの結果が分からない", { connector: connector.id, error: errorNameOf(error) });
        return failure("failed", UNCERTAIN_TEXT);
      }
    };

  async function answerConfirmed(grant: ConnectorGrant | undefined, row: ConnectorConfirmationRow): Promise<Answer> {
    const refusal = unsendable(row, clock.epochMs());
    if (refusal !== null) return refusal;
    if (grant === undefined || accessOf(grant, row.tool) === undefined) return failure("refused", NO_TOOL_TEXT);
    const usable = usableConnection(grant, settingsUrl);
    if ("outcome" in usable) return usable;
    // 確認を待つ間に、接続を別のアカウントグループへ移したか、つなぐ先を替えた
    if (usable.connection_id !== row.connection_id) return failure("refused", `The ${grant.connector.name.en} connection this session uses has changed since the user confirmed. ${AGAIN_TEXT}`);
    if (grant.access !== "write") return failure("refused", readOnlyText(settingsUrl));
    return withTool(grant.connector, usable, row.tool, sendConfirmed(grant.connector, row));
  }

  /** AI が渡した確認の ID から、このセッションの確認を引く。ほかのセッションの確認は、無いものと同じに扱う */
  async function findConfirmation({ userId, sessionId }: Admission, confirmationId: string): Promise<ConnectorConfirmationRow | null> {
    const id = parseId("cnf", confirmationId);
    const found = id === null ? null : await store.confirmation({ holder_id: userId as Id<"usr">, confirmation_id: id });
    return found?.session_id === sessionId ? found : null;
  }

  return { askUser, answerConfirmed, findConfirmation };
}
