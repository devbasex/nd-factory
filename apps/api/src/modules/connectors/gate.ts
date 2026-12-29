import { type Connector, connectorsOn } from "@nd-factory/contracts/connectors";
import { FEATURE_DISABLED } from "@nd-factory/contracts/feature-flags";
import type { Handler, HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import { personOf } from "../projects/rows.ts";
import type { FeatureFlags } from "../saas/index.ts";
import { failed } from "../teams/rules.ts";

// コネクタの操作に共通の、トグルの確かめと断り

export const refused = (status: number, reason: string): HandlerOutput => ({ result: failed(status, reason), writes: [] });
export const NOT_FOUND = refused(404, "not_found");
export const OFF = refused(FEATURE_DISABLED.status, FEATURE_DISABLED.code);

/** on は、出してよい種類（全体と種類のトグルが両方 On）。どちらかが Off の種類の行は、読ませず、変えさせない */
export type Handle = (item: unknown, ctx: HandlerContext, on: readonly Connector[]) => Promise<HandlerOutput>;

/** 出してよい種類が 1 つも無ければ、表に触れずに断る */
export const whenConnectorsOn =
  (flags: Pick<FeatureFlags, "valuesFor">, handle: Handle): Handler =>
  async (item, ctx) => {
    const on = connectorsOn(new Map((await flags.valuesFor(personOf(ctx))).map((flag) => [flag.name, flag.on])));
    return on.length === 0 ? OFF : handle(item, ctx, on);
  };
