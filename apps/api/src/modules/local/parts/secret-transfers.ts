import type { SecretTransferDeliverRequest } from "@nd-factory/contracts/machine-endpoint";
import type { MachineRow } from "@nd-factory/contracts/rows/local";
import type { Clock } from "@nd-factory/core/clock";
import type { Db } from "@nd-factory/core/db";
import type { HeldRegister, TransferRegister } from "../../secrets/index.ts";
import type { LocalDeps } from "../deps.ts";
import { hasSecretTransfers, secretTransferHandlers, secretTransfersDeliver, secretTransfersList, type TransferDelivered } from "../secret-transfers.ts";

type MachineRoutes = {
  // PC の認証情報の転送の確定（secret-transfers.ts）。値の受け取りは、要求の照合と記録が確定した後に呼び、行を自分で書く
  readonly hasSecretTransfers: typeof hasSecretTransfers;
  readonly secretTransfersList: typeof secretTransfersList;
  readonly secretTransfersDeliver: (db: Db, clock: Clock, machine: Pick<MachineRow, "machine_id" | "user_id">, request: SecretTransferDeliverRequest) => Promise<TransferDelivered>;
};

// 値を受ける関数だけが登録の部品を持つ。持たない関数へ値が届いたら投げ、マシンは送り直す
const registerOf =
  (deps: LocalDeps): TransferRegister =>
  async (...args) => {
    if (deps.registerTransferred === undefined) throw new Error("PC から転送の値を登録する部品が無い");
    return deps.registerTransferred(...args);
  };

const heldRegisterOf =
  (deps: LocalDeps): HeldRegister =>
  async (...args) => {
    if (deps.registerHeld === undefined) throw new Error("預けた値を登録する部品が無い");
    return deps.registerHeld(...args);
  };

export const machineRoutes = (deps: LocalDeps): MachineRoutes => ({
  hasSecretTransfers,
  secretTransfersList,
  secretTransfersDeliver: (db, clock, machine, request) => secretTransfersDeliver(db, clock, machine, request, registerOf(deps), heldRegisterOf(deps)),
});

export const handlers = (deps: LocalDeps) => secretTransferHandlers(deps);

export const TARGETLESS_OPERATIONS = ["secret_transfers.list", "secret_transfers.create"] as const;
