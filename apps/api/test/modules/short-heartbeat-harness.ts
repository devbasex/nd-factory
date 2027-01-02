import { FEATURE_FLAGS } from "@nd-factory/contracts/feature-flags";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { type NdfSettingDefinition, readMarkCodec } from "@nd-factory/contracts/rows/local";
import { globalFlagCodec } from "@nd-factory/contracts/rows/saas";
import type { HttpEvent } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import { expect } from "vitest";
import { grantedDb } from "../../../../packages/core/test/fakes/granted-db.ts";
import { createApprovalMachineRoutes } from "../../src/modules/decisions/index.ts";
import { createLocalMachineRoutes, type LocalDeps } from "../../src/modules/local/index.ts";
import { ndfSettingReportsCreate } from "../../src/modules/local/ndf-settings.ts";
import { createMachineHandler } from "../../src/modules/machines/index.ts";
import type { MachineEndpointDeps } from "../../src/modules/machines/machine-auth.ts";
import type { GithubApp } from "../../src/modules/projects/github-app.ts";
import { featureFlagsOf } from "../../src/modules/saas/flags.ts";
import { bodyOf, heartbeatBody, machineKeyOf, newEnv, NOW, register, send, type SendOptions, serverNonceOf } from "./machine-harness.ts";
import { type Meter, meterOf } from "./read-units-harness.ts";
import { INC, MCH, OWNER, type world } from "./world.ts";

// フロントの操作（world）と、照合から通す PC の要求を、同じ偽の表の上で動かす。見ている間の PC なので、2 秒ごとに送る

export const BEAT_MS = 2_000;
const FEATURES = "secret_check,machine_detach,machine_stop,mission,mission_token";
const iso = (ms: number) => new Date(ms).toISOString();
const base = { schema_version: 1, version: 1, incarnation: INC } as const;

const DEFINITION: NdfSettingDefinition = { key: "run.repairs", description: "", description_en: null, unit: null, class: "normal", scopes: ["user", "pc"], pending: false, settable: true, rule: { type: "integer" } };
export const defineSettings = (w: ReturnType<typeof world>) =>
  ndfSettingReportsCreate(w.db, { machine_id: MCH, places: [] }, { reading: { place: "pc", ndf_version: "12.7.0", definitions_digest: "a".repeat(64), problem: null, values: [], unknown: [], read_at: iso(w.now.ms) }, definitions: [DEFINITION] }, w.now.ms);

/** on は、トグル change_marks の全体の値。省けば、だれも切り替えていないときの既定値になる。features は、いつもの機能に足して知らせるもの */
export async function pcOf(w: ReturnType<typeof world>, { on, report = {}, signResponse, github = null, features = [], logSink, local = {} }: { readonly on?: boolean; readonly report?: Record<string, unknown>; readonly signResponse?: NonNullable<MachineEndpointDeps["signResponse"]>; readonly github?: GithubApp | null; readonly features?: readonly string[]; readonly logSink?: (line: string) => void; readonly local?: Partial<LocalDeps> }) {
  const e = await newEnv(logSink === undefined ? {} : { logSink });
  w.now.ms = NOW;
  w.table.seed("local", e.table.row("local", machineKeyOf()) as never);
  // 見ているページが、ずっと最終閲覧時刻を書いている
  w.table.seed("local", writeRow(readMarkCodec, { ...base, user_id: OWNER, read_at: iso(NOW + 3_600_000), expire_at: NOW / 1_000 + 86_400 } as never));
  const flag = (name: string, isOn: boolean) => w.table.seed("saas", writeRow(globalFlagCodec, { ...base, name, on: isOn, updated_at: iso(NOW) } as never));
  if (on !== undefined) flag("change_marks", on);
  const db = grantedDb(w.db);
  const featureFlags = featureFlagsOf(db, w.clock, w.log);
  const localDeps = { ...e.localDeps, flags: featureFlags, ...local };
  const handler = createMachineHandler({ ...e.deps, db, clock: w.clock, featureFlags, ...(signResponse === undefined ? {} : { signResponse }) }, createLocalMachineRoutes(localDeps), createApprovalMachineRoutes({ github, flags: featureFlags }));
  let requestNonce = "";
  const pc = { ...e, handler: async (event: HttpEvent) => ((requestNonce = event.headers?.["nd-request-nonce"] ?? ""), await handler(event)) };
  // 登録の要求は使える機能を載せないので、その間は食い違いを照らさない。照らす周期は、登録の後の初めの 1 回から始まる
  flag("front_check", false);
  let { token, nonce } = await register(pc, report);
  const FRONT_FLAG = globalFlagCodec.keyOf({ name: "front_check" } as never);
  await w.db.transactWrite([{ table: "saas", op: "delete", key: FRONT_FLAG, condition: { kind: "exists", path: "pk" }, onConflict: "fail" }]);
  const meter = meterOf(db);
  const request = async (path: string, body: object, options: SendOptions = {}) => {
    e.clock.ms = w.now.ms;
    const response = await send(pc, { path: `/v1/machine/${path}`, body, token, nonce, features: [FEATURES, ...features].join(","), ...options });
    nonce = serverNonceOf(response) || nonce;
    const replied = bodyOf(response);
    if (typeof replied["token"] === "string") token = replied["token"];
    return { status: response.statusCode, body: replied, response, requestNonce };
  };
  let last: Meter = { units: 0, kinds: {} };
  /** ms だけ進めてから送る 1 回。読んだ量は read() が返す */
  const beat = async (over: Record<string, unknown> = {}, ms = BEAT_MS, options: SendOptions = {}) => {
    w.now.ms += ms;
    Object.assign(meter, { units: 0 });
    for (const kind of Object.keys(meter.kinds)) delete meter.kinds[kind];
    const reply = await request("heartbeats/create", heartbeatBody({ ...report, ...over }), options);
    last = structuredClone(meter);
    return reply;
  };
  /** 短い道で終わったか。短い道だけが、セッションのコンテナの行も PC の行も読まない */
  const isShort = (): boolean => last.kinds["local CONTAINER"] === undefined && last.kinds["local MACHINE"] === undefined;
  /** 短い道に入るまで送る。On のときだけ入る */
  const quiet = async (over: Record<string, unknown> = {}) => {
    for (let n = 0; n < 4; n += 1) expect((await beat(over)).status).toBe(200);
    expect(isShort()).toBe(on ?? FEATURE_FLAGS.change_marks.defaultValue);
  };
  const machine = () => w.table.row("local", { pk: `USER#${OWNER}`, sk: `MACHINE_PULSE#${MCH}` })!;
  const mark = () => w.table.row("local", { pk: `MACHINE#${MCH}`, sk: "MARK" })!;
  const container = (session_id: string, machine_id: Id<"mch"> = MCH) => w.table.row("local", { pk: `MACHINE#${machine_id}`, sk: `CONTAINER#${session_id}` })!;
  return { beat, request, quiet, isShort, flag, read: () => last, pulse: machine, mark, container, used: () => ({ token, nonce }), connections: e.connections };
}
