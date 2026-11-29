import { createClock } from "@nd-factory/core/clock";
import { createDummyTransport, createOperationClient, type DummyDoc, type DummyPick, type DummyScenario } from "@nd-factory/contracts/client";
import waitingCounts from "@nd-factory/contracts/generated/dummy/waiting_counts.get.json";
import type { AppDeps, FrameData } from "../app/App.tsx";
import type { AuthClient } from "../app/boot.ts";
import type { ApiSender } from "../offline/api-transport.ts";
import { type Connectivity, createConnectivity } from "../offline/connectivity.ts";
import type { PlaceholderData } from "../screens/placeholder.tsx";
import { DUMMY_ACTIONS, openDummyDevice } from "./device.ts";

// ダミーの mode だけが読むモジュール。クエリパラメータ scenario と connection を読むのはここだけで、値は作り物だけを使う

/** 本番の成果物に混じっていないことを、ビルドの検査がこの文字列で確かめる @internal */
export const DUMMY_MARK = "nd-factory:dummy-client";

const SLOW_MS = 2000;

const ROWS: PlaceholderData = {
  kind: "rows",
  rows: [
    { id: "spr_00000000-0000-7000-8000-000000000001", title: "acme: sample row 1" },
    { id: "spr_00000000-0000-7000-8000-000000000002", title: "acme: sample row 2" },
  ],
};

const SCENARIOS: Record<string, () => Promise<PlaceholderData>> = {
  normal: async () => ROWS,
  empty: async () => ({ kind: "empty" }),
  error: async () => ({ kind: "error", reason: "unavailable" }),
  notFound: async () => ({ kind: "notFound" }),
  slow: () => new Promise((resolve) => setTimeout(() => resolve(ROWS), SLOW_MS)),
};

// 形の決まった操作の、生成したサンプル。ここに無い操作は送り手が 503 を返す
const DOCS = { "waiting_counts.get": waitingCounts as DummyDoc };

const DUMMY_SCENARIOS: readonly string[] = ["normal", "empty", "error", "slow", "notFound"] satisfies DummyScenario[];

const SESSION = { userId: "example-user-sub", fingerprint: "dummy-fingerprint" };

// 生成したサンプルを返す送信の口。つながっていなければ送らない
function dummySender(connectivity: Connectivity, scenario: DummyScenario): ApiSender {
  // 役割・個別の失敗・書いた後の記録は、URL の値と記録を読む組み立てが入るまで既定の値で選ぶ
  const pick: DummyPick = { scenario, role: "owner", failure: null, offline: false, after: () => [], attempt: () => 1, replay: () => null };
  const client = createOperationClient(createDummyTransport(DOCS, () => pick));
  const clock = createClock();
  return async (call) => {
    if (!connectivity.online()) return { kind: "network", owner: SESSION };
    const result = await client.call(call.name as never, call.items as never);
    return {
      kind: "response",
      status: result.ok ? 200 : result.status,
      result,
      retryAfter: null,
      date: new Date(clock.epochMs()).toUTCString(),
      owner: SESSION,
    };
  };
}

export type DummyApp = {
  placeholder: () => Promise<PlaceholderData>;
  connectivity: Connectivity;
  seedPending: boolean;
  offlineData: NonNullable<AppDeps["offlineData"]>;
  frame: FrameData;
  frameSend: ApiSender;
  fetch: typeof fetch;
  createAuth: () => AuthClient;
};

const CONFIG = {
  api_url: "https://api.example.com",
  authority: "https://acme-test.auth.example.com",
  client_id: "example-app-client",
  login_ready: true,
};

const USER = { id: "example-user-sub", created_at: "2026-01-02T03:04:05.000Z" };

export function createDummyApp(url: URL): DummyApp {
  document.documentElement.dataset["nd"] = DUMMY_MARK;
  const scenario = url.searchParams.get("scenario") ?? "normal";
  const connection = url.searchParams.get("connection");
  const seedPending = connection === "pending";
  const user = { access_token: "dummy", expired: false };
  // connection=offline のほかは、ブラウザーのつながりに従う
  const connectivity: Connectivity =
    connection === "offline" ? { online: () => false, subscribe: () => () => {} } : createConnectivity(window);
  return {
    placeholder: (Object.hasOwn(SCENARIOS, scenario) ? SCENARIOS[scenario] : SCENARIOS["normal"])!,
    connectivity,
    seedPending,
    offlineData: { open: () => openDummyDevice(connectivity, seedPending), actions: DUMMY_ACTIONS },
    frame: {
      places: [{ to: "/t/team_00000000-0000-7000-8000-000000000001", name: "acme" }],
      sprintsPath: "/p/prj_00000000-0000-7000-8000-000000000001",
      pending: 0,
      held: 0,
    },
    frameSend: dummySender(connectivity, DUMMY_SCENARIOS.includes(scenario) ? (scenario as DummyScenario) : "normal"),
    // 設定の値と利用者の読み出しだけに答え、外へは何も送らない
    fetch: async (input) =>
      Response.json(String(input) === "/config.json" ? CONFIG : [{ status: "ok", item: USER }]),
    createAuth: () =>
      ({
        getUser: async () => user,
        signinRedirect: async () => {},
        signinRedirectCallback: async () => user,
        removeUser: async () => {},
      }) as unknown as AuthClient,
  };
}
