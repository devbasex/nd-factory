import type { AreaJobs } from "@nd-factory/contracts/runtime-channel";
import type { SessionJobsDeps, UnknownResults } from "./area.ts";

// 認証と文書の範囲の仕事。まだ無い（docs/nd-factory/runtime-split.md の「4 で作っている形」）

export const createJobs = (_deps: SessionJobsDeps): AreaJobs<"auth"> => ({});

export const UNKNOWN_RESULTS: UnknownResults<"auth"> = {};
