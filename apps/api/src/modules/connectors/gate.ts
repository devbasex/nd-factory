import { type Connector, connectorsOn, customConnectorsOn } from "@nd-factory/contracts/connectors";
import { FEATURE_DISABLED } from "@nd-factory/contracts/feature-flags";
import { customConnectorId } from "@nd-factory/contracts/rows/connectors";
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

type Flags = Pick<FeatureFlags, "valuesFor">;
const flagsOf = async (flags: Flags, ctx: HandlerContext): Promise<ReadonlyMap<string, boolean>> => new Map((await flags.valuesFor(personOf(ctx))).map((flag) => [flag.name, flag.on]));

/** 出してよい種類が 1 つも無ければ、表に触れずに断る */
export const whenConnectorsOn =
  (flags: Flags, handle: Handle): Handler =>
  async (item, ctx) => {
    const on = connectorsOn(await flagsOf(flags, ctx));
    return on.length === 0 ? OFF : handle(item, ctx, on);
  };

/** 接続の操作が扱ってよいもの。types は出してよい用意した種類、custom は自分で足したコネクタも扱うか */
export type Offer = { readonly types: readonly Connector[]; readonly custom: boolean };
export const isOffered = ({ types, custom }: Offer, connector: string): boolean => (customConnectorId.safeParse(connector).success ? custom : types.some(({ id }) => id === connector));

export type OfferHandle = (item: unknown, ctx: HandlerContext, on: Offer) => Promise<HandlerOutput>;

/** whenConnectorsOn と同じ。自分で足したコネクタだけが On でも通す */
export const whenOffered =
  (flags: Flags, handle: OfferHandle): Handler =>
  async (item, ctx) => {
    const values = await flagsOf(flags, ctx);
    const on = { types: connectorsOn(values), custom: customConnectorsOn(values) };
    return on.types.length === 0 && !on.custom ? OFF : handle(item, ctx, on);
  };
