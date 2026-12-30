import { FEATURE_DISABLED } from "@nd-factory/contracts/feature-flags";
import type { HandlerOutput } from "@nd-factory/core/dispatch";
import { failed } from "../teams/rules.ts";

/** 処理をまだ作っていない操作の答え。トグルを On にされても、通さずに断る（#3499） */
export const UNBUILT: HandlerOutput = { result: failed(FEATURE_DISABLED.status, FEATURE_DISABLED.code), writes: [] };
