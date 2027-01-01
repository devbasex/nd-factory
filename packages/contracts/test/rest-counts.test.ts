import { describe, expect, it } from "vitest";
import type { z } from "zod";
import { ndfSettingReportRequest, secretScanResultsRequest, secretTransferPlanRequest } from "../src/operations/machine-endpoint.ts";
import { type NdfSettingReading, ndfValuesRow, secretScanRow } from "../src/rows/local.ts";
import { candidateOf } from "../src/secret-sources.ts";
import { ROW_CASES } from "./fixtures/rows.ts";

// 上限で切った一覧の、残りの数の欄（docs/nd-factory/refusal-rules.md の「断る・待たせる・減らすときに出すもの」、#3689）。
// 数を送らない前の版のデータも、数を持つデータも、変えずに読める

const SCAN = "scn_01890a5d-ac96-774b-bcce-000000000001";
const SESSION = "ses_01890a5d-ac96-774b-bcce-000000000001";
const candidates = [candidateOf({ name: "ACME_TOKEN", kind: "env", location: "~/.zshrc", bytes: null, reason: "secret_suffix" })];
const value = { key: "sample.limit", scope: "pc", value: "3", path: null, merged: [], unused: [] };
const definition = { key: "sample.limit", description: "", description_en: null, unit: null, class: "normal", scopes: ["pc"], pending: false };
const reading: NdfSettingReading = { place: "pc", ndf_version: "12.3.19", definitions_digest: "d".repeat(64), problem: null, values: [value], unknown: [], read_at: "2026-12-10T00:00:00.000Z" };

const CASES: readonly [string, z.ZodType, (count?: number) => object][] = [
  [
    "ndf設定の読み取り",
    ndfSettingReportRequest,
    (count) =>
      count === undefined
        ? { reading, definitions: [definition] }
        : { reading: { ...reading, values: [{ ...value, rest: { merged: count, unused: count } }], rest: { definitions: count, values: count, unknown: count } }, definitions: [{ ...definition, scopes_rest: count }] },
  ],
  ["ndf設定の行", ndfValuesRow, (count) => ({ ...ROW_CASES["ndf_values"]?.sample, ...(count === undefined ? {} : { rest: { values: count } }) })],
  ["探した候補の返し", secretScanResultsRequest, (count) => ({ scans: [{ scan_id: SCAN, candidates, ...(count === undefined ? {} : { candidates_rest: count }) }] })],
  ["会話から探した候補", secretTransferPlanRequest, (count) => ({ session_id: SESSION, candidates, entries: [], ...(count === undefined ? {} : { candidates_rest: count }) })],
  ["探した結果の行", secretScanRow, (count) => ({ ...ROW_CASES["secret_scan"]?.sample, ...(count === undefined ? {} : { candidates_rest: count }) })],
];

describe.each(CASES)("%s", (_name, schema, of) => {
  it("残りの数の無い前の版のデータを、変えずに読む", () => {
    expect(schema.parse(of())).toEqual(of());
  });

  it("残りの数を読む。切っていないことを 0 では送らない", () => {
    expect(schema.parse(of(3))).toEqual(of(3));
    expect(schema.safeParse(of(0)).success).toBe(false);
  });
});
