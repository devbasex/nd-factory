// api-fn が処理を持つ操作と、スタックが経路をつなぐ操作の突き合わせ。経路だけが抜けると、どちらの単体テストも通ったまま、画面からの呼び出しが 404 になる（session_clouds.list・session_containers.rename・session_queue_items.dismiss で起きた）
import { describe, expect, it } from "vitest";

import { defaultApiDeps } from "../../apps/api/src/entries/api-fn.ts";
import { TABLE_PURPOSES } from "@nd-factory/core/db";
import { API_FN_OPERATIONS } from "../../infra/lib/api-operations.ts";

// 処理はあるが、まだ経路をつながない操作
const NOT_ROUTED: readonly string[] = ["audit_records.list"];

describe("api-fn の処理と経路", () => {
  it("処理を持つ操作は、つながないと決めたもののほか、どれも経路をつなぐ", () => {
    const env = {
      ...Object.fromEntries(TABLE_PURPOSES.map((purpose) => [`${purpose.toUpperCase()}_TABLE`, `acme-test-${purpose}`])),
      COGNITO_USER_POOL_ID: "us-west-2_EXAMPLE",
      COGNITO_APP_CLIENT_ID: "acme-client",
      COGNITO_AUTHORIZE_URL: "https://login.example.com/oauth2/authorize",
      COGNITO_TOKEN_URL: "https://login.example.com/oauth2/token",
      WEB_ORIGIN: "https://app.example.com",
      IDP_NAMES: JSON.stringify({ google: "Google", github: "github" }),
      ENABLED_IDPS: "google,github",
      AWS_REGION: "us-west-2",
    };
    const handled = Object.keys(defaultApiDeps(env).handlers).filter((name) => !NOT_ROUTED.includes(name));
    expect([...API_FN_OPERATIONS].sort()).toEqual(handled.sort());
  });
});
