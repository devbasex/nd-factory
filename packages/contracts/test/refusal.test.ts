import { describe, expect, it } from "vitest";
import { FEATURE_DISABLED } from "../src/feature-flags.ts";
import type { OperationDef } from "../src/operation.ts";
import { ACCEPTANCE_TEST_OPERATIONS } from "../src/operations/acceptance-tests.ts";
import { ACCOUNT_GROUP_OPERATIONS } from "../src/operations/account-groups.ts";
import { ALLOWED_DOMAIN_OPERATIONS } from "../src/operations/allowed-domains.ts";
import { BROWSER_CONNECTION_OPERATIONS } from "../src/operations/browser-connections.ts";
import { CONNECTION_OPERATIONS } from "../src/operations/connections.ts";
import { CONNECTOR_APP_OPERATIONS } from "../src/operations/connector-apps.ts";
import { CONNECTOR_CONFIRMATION_OPERATIONS } from "../src/operations/connector-confirmations.ts";
import { DECISION_OPERATIONS } from "../src/operations/decisions.ts";
import { DOCUMENT_OPERATIONS } from "../src/operations/documents.ts";
import { TEAM_SOLO } from "../src/operations/fields.ts";
import { GITHUB_REQUEST_OPERATIONS } from "../src/operations/github-requests.ts";
import { LOCAL_BROWSER_OPERATIONS } from "../src/operations/local-browsers.ts";
import { LOCAL_ENV_OPERATIONS } from "../src/operations/local-envs.ts";
import { ITEM_REASONS, REQUEST_REASONS, type ReasonDef } from "../src/reasons.ts";
import { refusal } from "../src/refusal.ts";

const MEMORY = { result: "refused", reason: "memory_limit", next: "reduce", detail: { now: 18, limit: 16, unit: "GB" } };

describe("断った・待たせた・減らした結果の形", () => {
  it.each([
    ["上限の数を持つ断り", MEMORY],
    ["待たせている結果", { result: "held", reason: "machine_offline", next: "wait" }],
    ["残りの数を持つ、減らした結果", { result: "reduced", reason: "too_many_items", next: "none", detail: { remaining: 3 } }],
  ])("受ける: %s", (_label, value) => {
    expect(refusal.parse(value)).toEqual(value);
  });

  it.each([
    ["もう終わっている（closed）", { ...MEMORY, result: "closed" }],
    ["次にすることが無い", { result: "refused", reason: "memory_limit" }],
    ["コードでなく文の理由", { ...MEMORY, reason: "メモリが足りない" }],
    ["detail の決めていない項目", { ...MEMORY, detail: { ...MEMORY.detail, project: "acme" } }],
    ["detail の自由な文", { ...MEMORY, detail: { ...MEMORY.detail, unit: "acme のメモリ" } }],
    ["応答に載せない ground", { ...MEMORY, ground: "capacity" }],
  ])("受けない: %s", (_label, value) => {
    expect(refusal.safeParse(value).success).toBe(false);
  });
});

describe("理由が、断ってよい理由のどれに当たるか", () => {
  // ground を書き終えた操作。残りの操作へ書き終えたら（#3585）、型で必須にして、この一覧を外す
  const operations: readonly OperationDef[] = [
    ...ACCEPTANCE_TEST_OPERATIONS,
    ...ACCOUNT_GROUP_OPERATIONS,
    ...ALLOWED_DOMAIN_OPERATIONS,
    ...BROWSER_CONNECTION_OPERATIONS,
    ...CONNECTION_OPERATIONS,
    ...CONNECTOR_APP_OPERATIONS,
    ...CONNECTOR_CONFIRMATION_OPERATIONS,
    ...DECISION_OPERATIONS,
    ...DOCUMENT_OPERATIONS,
    ...GITHUB_REQUEST_OPERATIONS,
    ...LOCAL_BROWSER_OPERATIONS,
    ...LOCAL_ENV_OPERATIONS,
  ];
  const reasons: readonly ReasonDef[] = [...REQUEST_REASONS, ...ITEM_REASONS, FEATURE_DISABLED, TEAM_SOLO, ...operations.flatMap((op) => op.reasons)];

  it("共通の理由と、書き終えた操作の理由に、ground の無い行が無い", () => {
    expect(reasons.filter((r) => r.ground === undefined).map((r) => r.code)).toEqual([]);
  });

  it("同じコードの ground は、どの操作でも同じ", () => {
    const grounds = new Map(reasons.map((r) => [r.code, r.ground]));
    expect(reasons.filter((r) => grounds.get(r.code) !== r.ground).map((r) => r.code)).toEqual([]);
  });
});
