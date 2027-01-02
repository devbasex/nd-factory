import { type HeldTransferOrder, secretTransferDeliverResponse, type SecretTransferOrder, secretTransfersResponse } from "@nd-factory/contracts/machine-endpoint";
import { dropHeldValue, type HeldPlace, readHeldValue } from "../../held-secrets.ts";
import { loginShellReader, readTransferValues } from "../../secret-read.ts";
import type { RunArea } from "../area.ts";
import type { RunContext } from "../context.ts";
import { isSettled, isUnanswered, type Step } from "../link.ts";

/** 本人が確定した PC の認証情報の転送（secret-transfer.md の「値の届け方」）と、預けた値の登録（mission-setting-plans.md の「預けた値を使う登録の案」） */
export function createArea({ base: { deps, io, log }, link: { exchange, finish, handleFailure }, sessions }: RunContext): RunArea {
  // 転送の確定があると知らされた。受け取った確定は、値を送り終えるまで持つ（値は持たず、送る直前に読む）
  let secretTransfersDue = false;
  let secretDeliveries: (SecretTransferOrder | HeldTransferOrder)[] = [];
  const secretShell = deps.secretShell ?? loginShellReader(io.env["SHELL"], io.home);

  /** 預けた値のあるコンテナ。一時停止の間と、Docker に聞けない間は、値が残っているかもしれない */
  const heldPlaceOf = async ({ session_id }: HeldTransferOrder): Promise<HeldPlace> => {
    const { sessions: found } = await sessions.manager.state();
    if (found === undefined) return "unknown";
    const state = found.find((session) => session.session_id === session_id)?.state;
    if (state === "running") return { run: sessions.manager.runnerOf(session_id, "sh") };
    return state === "paused" ? "unknown" : "gone";
  };

  /** 本人が確定した転送を受け取る。受け取るのは候補の読み方だけで、値はまだ読まない（secret-transfer.md の「値の届け方」） */
  const doSecretTransfers = async (): Promise<Step> => {
    secretTransfersDue = false;
    // 断られても、ここでは何もしない: 受け取りの要求で失うものは無く、繰り返さないことは下で secretTransfersDue に残す
    const { data, failed } = await exchange("secret_transfers", "secret_transfers/list", {}, secretTransfersResponse, [], () => undefined);
    if (failed !== null) {
      secretTransfersDue = isUnanswered(failed);
      return handleFailure(failed);
    }
    const waiting = new Set(secretDeliveries.map((order) => order.transfer_id));
    secretDeliveries = [...secretDeliveries, ...[...data.transfers, ...(data.held_transfers ?? [])].filter((order) => !waiting.has(order.transfer_id))];
    return await finish(null);
  };

  /** 確定 1 つの値を、送る直前に読んで送る。読んだ値は要求の本文にだけ使い、持ち続けない。預けた値は、登録できたら消す。ログには数だけを残す */
  const doSecretDeliveries = async (): Promise<Step> => {
    const [order] = secretDeliveries;
    if (order === undefined) return await finish(null);
    const values = "held" in order ? [await readHeldValue(await heldPlaceOf(order), order)] : await readTransferValues(io.home, order.entries, secretShell);
    // 断られても、ここでは何もしない: 受けられたときと同じく、下で確定を片付けて送り直さない
    const { data, failed } = await exchange("secret_deliveries", "secret_transfers/deliver", { transfer_id: order.transfer_id, values }, secretTransferDeliverResponse, [], () => undefined);
    if (isSettled(failed)) secretDeliveries = secretDeliveries.filter((other) => other !== order);
    if ("held" in order && data?.entries[0]?.reason === null && !(await dropHeldValue(await heldPlaceOf(order), order))) log("held_value_not_removed");
    log("secret_transferred", { entries: values.length, unread: values.filter((value) => "problem" in value).length, result: data?.result ?? null });
    return await finish(failed);
  };
  return {
    steps: { secret_transfers: doSecretTransfers, secret_deliveries: doSecretDeliveries },
    due: () => ({ secretTransfersDue, secretDeliveriesDue: secretDeliveries.length > 0 }),
    heard: (response) => {
      if (response.has_secret_transfers === true) secretTransfersDue = true;
    },
  };
}
