import { type ConnectorBrowserAnswer, connectorBrowserRequest } from "@nd-factory/contracts/connector-login";
import { createLogger, errorNameOf, type Logger } from "@nd-factory/core/log";
import type { Context } from "aws-lambda";
import { LOGIN_PROCEDURES } from "../modules/connectors/browser/procedures.ts";
import { type ProcedureDeps, runProcedure } from "../modules/connectors/browser/run.ts";

// ブラウザーの関数の起点。Chromium を入れたコンテナイメージ（apps/api/src/modules/connectors/browser/Dockerfile）で動き、コネクタの中継だけが呼ぶ

type HandlerDeps = ProcedureDeps & { readonly logFor?: (requestId: string) => Logger };

export const createConnectorBrowserHandler =
  ({ logFor = (request_id) => createLogger({ request_id, fn: "connector-browser", endpoint: "connector-browser" }), ...deps }: HandlerDeps) =>
  async (event: unknown, { awsRequestId }: Pick<Context, "awsRequestId">): Promise<ConnectorBrowserAnswer> => {
    try {
      return await runProcedure(connectorBrowserRequest.parse(event), deps);
    } catch (error) {
      // 例外の文は、ページの中身と Cookie を含みうる。Lambda は投げた例外の文をログに書くので、名前だけを残して投げ直す
      logFor(awsRequestId).error("コネクタの手順に失敗した", { error: errorNameOf(error) });
      // eslint-disable-next-line preserve-caught-error -- 元の例外を付けると、その文も Lambda のログに出る
      throw new Error("コネクタの手順に失敗した");
    }
  };

export const handler = createConnectorBrowserHandler({ procedures: LOGIN_PROCEDURES });
