import { type DynamoDBDocumentClient, GetCommand } from "@aws-sdk/lib-dynamodb";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { projectCodec } from "@nd-factory/contracts/rows/projects";
import { seatCodec } from "@nd-factory/contracts/rows/teams";
import { loginLinkCodec } from "@nd-factory/contracts/rows/users";
import { TABLE_PURPOSES } from "@nd-factory/core/db";
import type { HandlerContext } from "@nd-factory/core/dispatch";
import { describe, expect, it } from "vitest";
import { type ApiClients, defaultApiDeps } from "../src/entries/api-fn.ts";
import { human, INC, OWNER, PRJ, TEAM, uuid } from "./modules/world.ts";

// 現状固定。環境変数のそろい方で、起点が操作へ渡す部品（つなぐログインの交換・GitHub App・クラウドの連携）が変わることを、操作の答えで見る（#3392）

const AT = "2026-12-01T00:00:00.000Z";
const LINK = uuid(0x71);
const BASE = { schema_version: 1, version: 1, incarnation: INC } as const;
const ME = human(OWNER) as Extract<ReturnType<typeof human>, { kind: "human" }>;
const TABLES = Object.fromEntries(TABLE_PURPOSES.map((purpose) => [`${purpose.toUpperCase()}_TABLE`, `acme-test-${purpose}`]));
const COGNITO = {
  AWS_REGION: "us-west-2",
  COGNITO_USER_POOL_ID: "us-west-2_EXAMPLE",
  COGNITO_APP_CLIENT_ID: "acme-client",
  COGNITO_AUTHORIZE_URL: "https://login.example.com/oauth2/authorize",
  COGNITO_TOKEN_URL: "https://login.example.com/oauth2/token",
  WEB_ORIGIN: "https://app.example.com",
  IDP_NAMES: JSON.stringify({ google: "Google", github: "github" }),
  ENABLED_IDPS: "google,github",
};
const GITHUB = { GITHUB_APP_ID: "1001", GITHUB_APP_CLIENT_ID: "acme-app-client", GITHUB_APP_SLUG: "acme-app", GITHUB_APP_CLIENT_SECRET_ID: "acme/app/client", GITHUB_APP_PRIVATE_KEY_ID: "acme/app/key" };

const ROWS = [
  writeRow(seatCodec, { ...BASE, team_id: TEAM, user_id: OWNER, role: "owner", added_at: AT }),
  writeRow(projectCodec, { ...BASE, project_id: PRJ, name: "acme-web", current_team_id: TEAM, running_sprints: 0, gh_token_generation: 0, created_at: AT }),
  writeRow(loginLinkCodec, { ...BASE, link_id: LINK, state: "open", created_at: AT, user_id: OWNER, session_sub: ME.cognitoSub, session_id: ME.sessionId, session_bound_auth_time: ME.boundAuthTime, idp: "github", code_verifier: "example-verifier", expires_at: "2099-01-01T00:00:00.000Z", expire_at: 4_070_908_800 }),
] as readonly Record<string, unknown>[];
const client = {
  send: async (command: unknown) => (command instanceof GetCommand ? { Item: ROWS.find((row) => row["pk"] === command.input.Key?.["pk"] && row["sk"] === command.input.Key?.["sk"]) } : { Items: [] }),
} as unknown as DynamoDBDocumentClient;

const call = async (env: Record<string, string>, name: string, item: object, clients?: ApiClients) => {
  const { handlers, db, clock } = defaultApiDeps({ ...TABLES, ...env }, client, clients);
  return (await handlers[name]!(item, { principal: ME, db, clock } as unknown as HandlerContext)).result;
};

describe("環境変数から渡す部品", () => {
  const EXCHANGE = ["logins.create", { state: LINK, code: "example-code", idempotency_key: uuid(0x72) }] as const;

  it("Cognito の設定があれば、つなぐログインの認可コードを、渡された fetch でトークンの端点へ送る", async () => {
    const sent: string[] = [];
    const fetch = (async (request: unknown) => {
      sent.push((request as Request).url);
      return new Response("{}", { status: 400 });
    }) as unknown as NonNullable<ApiClients["fetch"]>;
    expect(await call(COGNITO, ...EXCHANGE, { fetch })).toMatchObject({ ok: false, reason: "link_invalid" });
    expect(sent).toEqual([COGNITO.COGNITO_TOKEN_URL]);
  });

  it("Cognito の設定が無ければ、つなぐログインの交換は投げる", async () => {
    await expect(call({ AWS_REGION: "us-west-2" }, ...EXCHANGE)).rejects.toThrow("Cognito の設定が無い");
  });

  it("GitHub App の設定がそろえばその App の導入のページを返し、欠ければ設定が無いと断る", async () => {
    const start = ["github_installations.start", { team_id: TEAM }] as const;
    expect(await call({ ...COGNITO, ...GITHUB }, ...start)).toMatchObject({ ok: true, item: { install_url: expect.stringContaining("https://github.com/apps/acme-app/installations/new?") } });
    expect(await call({ ...COGNITO, ...GITHUB, GITHUB_APP_SLUG: "" }, ...start)).toMatchObject({ ok: false, reason: "github_app_unconfigured" });
  });

  it("クラウドの連携の発行者があれば連携の設定を受け、無ければ設定が無いと断る", async () => {
    const update = ["cloud_federations.update", { project_id: PRJ, cloud: "aws", version: 9 }] as const;
    expect(await call({ ...COGNITO, CLOUD_OIDC_ISSUER: "https://oidc.example.com" }, ...update)).toMatchObject({ ok: false, reason: "version_mismatch" });
    expect(await call(COGNITO, ...update)).toMatchObject({ ok: false, reason: "cloud_federation_unconfigured" });
  });

  it("任意の置き場と鍵を渡しても、持つ操作は変わらない", () => {
    const names = (env: Record<string, string>) => Object.keys(defaultApiDeps({ ...TABLES, ...COGNITO, ...env }, client).handlers).toSorted();
    const signing = { CLOUD_OIDC_ISSUER: "https://oidc.example.com", CLOUD_SIGNING_KEYS: JSON.stringify([{ slot: "a", key_arn: "arn:aws:kms:<region>:<account>:key/<a>" }]), CLOUD_ACTIVE_SIGNING_KEY: "a" };
    expect(names({ ...GITHUB, ...signing, INPUT_IMAGES_BUCKET: "amzn-s3-demo-bucket", MACHINE_SOCKET_ENDPOINT: "https://socket.example.com/acme-test-ws" })).toEqual(names({}));
  });
});
