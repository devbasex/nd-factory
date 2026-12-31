import { setTimeout as sleep } from "node:timers/promises";
import { type ConnectorBrowserAnswer, cookiesOf, type ServiceCookie } from "@nd-factory/contracts/connector-login";
import { connectorToolOf, type LoginConnector } from "@nd-factory/contracts/connectors";
import type { ConnectorConnectionRow, ConnectorTurnRow } from "@nd-factory/contracts/rows/connectors";
import { errorNameOf } from "@nd-factory/core/log";
import type { ToolArguments } from "./cipher.ts";
import type { ConnectorBrowser, ConnectorRelayDeps } from "./ports.ts";
import { type Answer, EXTERNAL_NOTE, failure, redactedJson, textOf, UNCERTAIN_TEXT } from "./relay-answers.ts";
import { checkArguments } from "./rest.ts";
import { createTokenSource, ReauthRequiredError } from "./tokens.ts";

// ログインの型の道具の呼び出し（docs/nd-factory/connectors.md の「ログインの型」）。本人のログイン（サービスの Cookie）を復号してブラウザーの関数へ渡し、
// 替わった Cookie を保存し直してから答える。1 人の 1 つのサービスは、1 回ずつ順に使う

// 順番の印が効く長さ。ブラウザーの関数を待つ期限（connector-browser の 60 秒）より長くし、動いている手順に重ねない
const TURN_MS = 90_000;
// 順番を待つ長さ。落ちた呼び出しの印が切れるまで待て、続けて手順を行っても関数の上限の 5 分に収まる
const WAIT_LIMIT_MS = 120_000;
const WAIT_MS = 500;
// これより短い値（"1" や "ja" など）は鍵にならず、伏せると結果の数や語まで壊すので伏せない
const SECRET_MIN_LENGTH = 8;

const secretsOf = (cookies: readonly ServiceCookie[]): string[] => cookies.map(({ value }) => value).filter((value) => value.length >= SECRET_MIN_LENGTH);

export function createLoginCalls(deps: ConnectorRelayDeps) {
  const { store, cipher, clock, log, wait = sleep } = deps;
  const { requireReauth } = createTokenSource(deps);

  /** 順番を取る。待っても取れなければ null */
  async function takeTurn(ref: Pick<ConnectorTurnRow, "holder_id" | "connector">): Promise<ConnectorTurnRow | null> {
    const until = clock.epochMs() + WAIT_LIMIT_MS;
    for (;;) {
      const turn = await store.takeTurn(ref, clock.epochMs(), TURN_MS);
      if (turn !== null || clock.epochMs() >= until) return turn;
      await wait(WAIT_MS);
    }
  }

  function answerOf(connector: LoginConnector, toolName: string, answer: Exclude<ConnectorBrowserAnswer, { outcome: "signed_out" }>, sent: readonly ServiceCookie[]): Answer {
    if (answer.outcome === "done") return { outcome: "done", result: { isError: false, content: [textOf(EXTERNAL_NOTE), textOf(redactedJson(answer.result, secretsOf([...sent, ...answer.cookies])))] } };
    log.error("コネクタのサービスのページの形が変わり、読めない", { connector: connector.id, tool: toolName });
    const text = `nd-factory cannot read the page of ${connector.name.en}, probably because its layout changed. This does not mean that there is no data. Tell the user.`;
    return failure("failed", text, ...(connectorToolOf(connector, toolName)?.access === "write" ? [UNCERTAIN_TEXT] : []));
  }

  /** 道具を 1 回呼ぶ。ログインが切れていれば、接続を「再認証が要る」にして投げる */
  return async function callTool(browser: ConnectorBrowser, connector: LoginConnector, connection: ConnectorConnectionRow, toolName: string, args: ToolArguments): Promise<Answer> {
    const name = connector.name.en;
    checkArguments(connector.tools.find((tool) => tool.name === toolName)?.input_schema ?? {}, args);
    const turn = await takeTurn({ holder_id: connection.holder_id, connector: connector.id });
    if (turn === null) return failure("failed", `${name} is busy with another call, so nothing was sent now. Call the tool again later.`);
    // 手順の終わりが分からない間は順番を返さず、印が切れるのを待たせる
    let isRunning = false;
    try {
      // 待つ間に、切断・つなぎ直し・範囲の変更か、先の呼び出しでのログイン切れがあったかもしれない
      const latest = await store.connection(connection);
      if (latest === null || latest.state === "reauth_required") throw new ReauthRequiredError("ログインし直しが要る");
      if (latest.version !== connection.version || latest.incarnation !== connection.incarnation) return failure("refused", `The connection to ${name} changed just before sending, so nothing was sent. Call the tool again.`);
      const login = await store.login(connection);
      if (login === null) throw await requireReauth(connection);
      const ref = { holder_id: login.holder_id, connector: connector.id, target_id: login.connection_id };
      const cookies = await cipher.openCookies(login.ciphertext, ref);

      isRunning = true;
      const answer = await browser({ connector: connector.id, tool: toolName, arguments: args, cookies });
      isRunning = false;
      if (answer.outcome === "signed_out") throw await requireReauth(connection);
      // 手順の間に本人がつなぎ直したか切断していれば、行が変わっていて書かれない
      await store.replaceLogin(login, { ...login, ciphertext: await cipher.sealCookies(cookiesOf(connector.origin, answer.cookies), ref), updated_at: clock.iso() });
      return answerOf(connector, toolName, answer, cookies);
    } finally {
      // 返せなくても印は切れる。手順の結果を、返せなかった失敗で隠さない
      if (!isRunning) await store.releaseTurn(turn).catch((error: unknown) => log.warn("コネクタのログインを使う順番を返せない", { connector: connector.id, error: errorNameOf(error) }));
    }
  };
}
