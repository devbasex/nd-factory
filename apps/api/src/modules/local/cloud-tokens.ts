import { CLOUD_ENV_NAMES, type CloudName } from "@nd-factory/contracts/cloud-federation";
import type { cloudTokensRequest } from "@nd-factory/contracts/machine-endpoint";
import type { MachineRow, SealedSecrets, SessionContainerRow } from "@nd-factory/contracts/rows/local";
import { createClock } from "@nd-factory/core/clock";
import type { Db } from "@nd-factory/core/db";
import { sealCode } from "@nd-factory/core/sealed-code";
import type { z } from "zod";
import { type CloudSigner, createCloudTokens } from "../cloud-oidc/tokens.ts";
import { readSessionSecrets } from "../secrets/delivery.ts";
import { sessionOfRequest, stillSeated } from "./session-givable.ts";

// セッションへ渡すクラウドの 1 時間の証明（docs/nd-factory/detail/secrets.md の「渡し方」）。始める途中の 1 回目も、動いている間の入れ替えも、
// 同じ要求で受ける。求められるたびに今の席・割り当て・設定で照らすので、席を外した人と止めたセッションには次の分が出ない

// auditIds は、操作の記録に残す対象。refusal はログにだけ出す理由
export type IssuedCloudTokens =
  | { readonly ok: true; readonly sealed: SealedSecrets; readonly auditIds: { readonly project_id: string; readonly token_ids: readonly string[] } }
  | { readonly ok: false; readonly refusal: string };

const refused = (refusal: string): IssuedCloudTokens => ({ ok: false, refusal });

const isLive = (session: SessionContainerRow): boolean => session.instruction === "start" || session.state === "running";

/** このセッションが渡すシークレットと、環境変数の名前が重なるクラウド。自分で登録した値を優先し、そのクラウドの証明は出さない */
async function overriddenClouds(db: Db, userId: string, session: SessionContainerRow): Promise<(cloud: CloudName) => boolean> {
  const ids = session.secret_ids ?? [];
  if (ids.length === 0) return () => false;
  const secrets = await readSessionSecrets(db, { userId, projectId: session.project_id, teamId: session.team_id });
  const names = new Set(secrets.flatMap(({ row }) => (ids.includes(row.secret_id) ? [row.name] : [])));
  return (cloud) => CLOUD_ENV_NAMES[cloud].some((name) => names.has(name));
}

/** このマシンで始める途中か動いているセッション 1 つに渡す証明を作り、要求の公開鍵で包む。決めたクラウドの 1 つでも設定が消えていれば、どれも渡さない */
export async function issueCloudTokens(db: Db, machine: MachineRow, request: z.infer<typeof cloudTokensRequest>, nowMs: number, signer: CloudSigner | undefined): Promise<IssuedCloudTokens> {
  if (signer === undefined) return refused("not_configured");
  const session = await sessionOfRequest(db, machine, request);
  if (session === null || !isLive(session)) return refused("not_live");
  const chosen = session.clouds ?? [];
  if (chosen.length === 0) return refused("nothing_chosen");
  const seated = await stillSeated(db, machine, session);
  if (!seated.ok) return refused(seated.refusal);
  const overridden = await overriddenClouds(db, machine.user_id, session);
  const clouds = chosen.filter((cloud) => !overridden(cloud));
  if (clouds.length === 0) return refused("secret_preferred");
  const settings = seated.project.cloud_federation ?? {};
  if (clouds.some((cloud) => settings[cloud] === undefined)) return refused("setting_gone");

  const owner = { teamId: seated.teamId, projectId: session.project_id, userId: machine.user_id, sessionId: session.session_id };
  const { tokens, tokenIds } = await createCloudTokens(signer, createClock(() => nowMs), owner, Object.fromEntries(clouds.map((cloud) => [cloud, settings[cloud]])));
  return {
    ok: true,
    sealed: await sealCode(request.public_key, JSON.stringify(tokens), "cloud-tokens"),
    auditIds: { project_id: session.project_id, token_ids: tokenIds },
  };
}
