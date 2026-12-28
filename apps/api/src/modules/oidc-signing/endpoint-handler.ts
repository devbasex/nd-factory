import type { Clock } from "@nd-factory/core/clock";
import type { HttpResponse } from "@nd-factory/core/dispatch";
import type { LogContext, Logger } from "@nd-factory/core/log";
import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2, Context } from "aws-lambda";

// 操作の表（/v1/<操作>）の外に置く OIDC の公開の端点（GitHub の仲介と、クラウドの 1 時間の証明の発行者）の振り分けの入口。
// 経路を「HTTP メソッド パス」の完全な一致で引き、設定が無ければ 503・経路が無ければ 404 にし、要求ごとに端点の名前・結果の種類・状態・時間だけを 1 行で書く。
// 要求の値（問い合わせ・本文・頭書き・パス）と例外の文はログに出さず、500 を返さない

export type EndpointRoute = { readonly endpoint: string };

export type EndpointHandlerOptions<R extends EndpointRoute, C> = {
  // 関数の名前（ログの文脈の fn）
  readonly fn: string;
  // 要求ごとのログの文
  readonly message: string;
  // 鍵は「HTTP メソッド パス」
  readonly routes: ReadonlyMap<string, R>;
  // 環境変数が足りないか形が違えば null（要求のたびに 503）
  readonly config: C | null;
  readonly clock: Clock;
  // 要求ごとのログの書き手を、文脈（要求の ID と端点の名前）から作る
  readonly log: (context: LogContext) => Logger;
  // 経路の端点を動かす。投げたら 503 にする
  readonly run: (route: R, event: APIGatewayProxyEventV2, config: C, log: Logger) => HttpResponse | Promise<HttpResponse>;
  // 経路が無いときの応答（404）
  readonly notFound: () => HttpResponse;
  // 一時的に答えられないときの応答（503）
  readonly unavailable: () => HttpResponse;
};

// ログに出す結果の種類。失敗は本文の error の符号で、戻り先へ誤りを返す 302 は Location の error の符号。
// ログのための読み取りで応答を変えないよう、読めない応答では投げずに "error" にする
function outcomeOf(response: HttpResponse): string {
  try {
    if (response.statusCode < 400) {
      const location = response.headers["location"];
      return (location === undefined ? null : new URL(location).searchParams.get("error")) ?? "ok";
    }
    const { error } = JSON.parse(response.body) as { error?: unknown };
    return typeof error === "string" ? error : "error";
  } catch {
    return "error";
  }
}

async function answer<R extends EndpointRoute, C>(o: EndpointHandlerOptions<R, C>, route: R | undefined, event: APIGatewayProxyEventV2, log: Logger): Promise<HttpResponse> {
  if (o.config === null) return o.unavailable();
  if (route === undefined) return o.notFound();
  try {
    return await o.run(route, event, o.config, log);
  } catch {
    // 端点が扱わなかった失敗（KMS に届かないか権限が無いなど）。例外の文は要求の値を含み得るので出さず、要求ごとの行の状態 503 で残す
    return o.unavailable();
  }
}

export function createEndpointHandler<R extends EndpointRoute, C>(o: EndpointHandlerOptions<R, C>): (event: APIGatewayProxyEventV2, context: Context) => Promise<APIGatewayProxyResultV2> {
  return async (event) => {
    try {
      const startedAt = o.clock.epochMs();
      const route = o.routes.get(`${event.requestContext.http.method} ${event.rawPath}`);
      const log = o.log({ request_id: event.requestContext.requestId, fn: o.fn, endpoint: route?.endpoint ?? "unknown" });
      const response = await answer(o, route, event, log);
      const status = response.statusCode;
      log[status >= 500 ? "error" : "info"](o.message, {
        outcome: outcomeOf(response),
        status,
        duration_ms: o.clock.epochMs() - startedAt,
      });
      return response;
    } catch {
      // 要求を読めない（形の違うイベント）か、振り分けの外で投げた。ログの書き手を作れないこともあるため、値を出さずに 503 にする
      return o.unavailable();
    }
  };
}
