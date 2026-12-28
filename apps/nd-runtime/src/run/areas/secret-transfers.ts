import { secretTransferDeliverResponse, type SecretTransferOrder, secretTransfersResponse } from "@nd-factory/contracts/machine-endpoint";
import { loginShellReader, readTransferValues } from "../../secret-read.ts";
import type { RunArea } from "../area.ts";
import type { RunContext } from "../context.ts";
import { isSettled, isUnanswered, type Step } from "../link.ts";

/** 本人が確定した PC の認証情報の転送（secret-transfer.md の「値の届け方」） */
export function createArea({ base: { deps, io, log }, link: { exchange, finish, handleFailure } }: RunContext): RunArea {
  // 転送の確定があると知らされた。受け取った確定は、値を送り終えるまで持つ（値は持たず、送る直前に読む）
  let secretTransfersDue = false;
  let secretDeliveries: SecretTransferOrder[] = [];
  const secretShell = deps.secretShell ?? loginShellReader(io.env["SHELL"], io.home);

  /** 本人が確定した転送を受け取る。受け取るのは候補の読み方だけで、値はまだ読まない（secret-transfer.md の「値の届け方」） */
  const doSecretTransfers = async (): Promise<Step> => {
    secretTransfersDue = false;
    const { data, failed } = await exchange("secret_transfers", "secret_transfers/list", {}, secretTransfersResponse);
    if (failed !== null) {
      secretTransfersDue = isUnanswered(failed);
      return handleFailure(failed);
    }
    const waiting = new Set(secretDeliveries.map((order) => order.transfer_id));
    secretDeliveries = [...secretDeliveries, ...data.transfers.filter((order) => !waiting.has(order.transfer_id))];
    return await finish(null);
  };

  /** 確定 1 つの値を、送る直前に読んで送る。読んだ値は要求の本文にだけ使い、持ち続けない。ログには数だけを残す */
  const doSecretDeliveries = async (): Promise<Step> => {
    const [order] = secretDeliveries;
    if (order === undefined) return await finish(null);
    const values = await readTransferValues(io.home, order.entries, secretShell);
    const { data, failed } = await exchange("secret_deliveries", "secret_transfers/deliver", { transfer_id: order.transfer_id, values }, secretTransferDeliverResponse);
    if (isSettled(failed)) secretDeliveries = secretDeliveries.filter((other) => other !== order);
    log("secret_transferred", { entries: order.entries.length, unread: values.filter((value) => "problem" in value).length, result: data?.result ?? null });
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
