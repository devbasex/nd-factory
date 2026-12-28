import { type DockerOperation, dockerOperation } from "@nd-factory/contracts/runtime-channel";
import { type DockerOperationDeps, refuse } from "./docker-operations/area.ts";
import * as auth from "./docker-operations/auth.ts";
import * as carries from "./docker-operations/carries.ts";
import * as devContainers from "./docker-operations/dev-containers.ts";
import * as editor from "./docker-operations/editor.ts";
import * as queues from "./docker-operations/queues.ts";
import * as sessionContainers from "./docker-operations/session-containers.ts";
import * as sessions from "./docker-operations/sessions.ts";

// Docker の決めた操作（docs/nd-factory/runtime-split.md の「Docker の決めた操作」）。Docker を操作するのは本体だけで、
// nd ランタイムのコンテナは、ここの一覧の名前と、型の決まった引数だけを頼める。`docker` の引数は本体が組む。
// 中身は、機能のまとまりごとに docker-operations/ のファイルが持つ

type Operations = { readonly [Name in DockerOperation["name"]]: (deps: DockerOperationDeps, params: Extract<DockerOperation, { name: Name }>) => Promise<unknown> };
const OPERATIONS: Operations = { ...auth.OPERATIONS, ...carries.OPERATIONS, ...devContainers.OPERATIONS, ...editor.OPERATIONS, ...queues.OPERATIONS, ...sessionContainers.OPERATIONS, ...sessions.OPERATIONS };

/** 操作の名前（記録用）。名前の形でなければ伏せる */
export function operationName(params: unknown): string {
  const name = typeof params === "object" && params !== null && "name" in params ? params.name : null;
  return typeof name === "string" && /^[a-z_]{1,64}$/.test(name) ? name : "unknown";
}

/** 決めた操作を 1 つ行う。一覧に無い名前と、形の違う引数は断る */
export async function runDockerOperation(deps: DockerOperationDeps, params: unknown): Promise<unknown> {
  const parsed = dockerOperation.safeParse(params);
  if (!parsed.success) return refuse("決めた操作の一覧に無いか、引数の形が違います");
  const run = OPERATIONS[parsed.data.name] as (deps: DockerOperationDeps, params: DockerOperation) => Promise<unknown>;
  return await run(deps, parsed.data);
}
