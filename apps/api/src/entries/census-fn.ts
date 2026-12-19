import type { Context } from "aws-lambda";
import { createCensusHandler, type CensusEvent } from "./census.ts";
import { rowVersionDeps } from "./row-version-deps.ts";

// 版の数えの Lambda の起点。運用者が表の用途と新しい census_id で起こす。仕事の中身は census.ts にあり、ここは実際の依存を環境変数から組んで渡すだけである

export async function handler(event: CensusEvent, context: Context): Promise<void> {
  await createCensusHandler(rowVersionDeps(process.env, "census"))(event, context);
}
