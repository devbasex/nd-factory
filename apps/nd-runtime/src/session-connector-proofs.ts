import { type ConnectorProof, connectorProofPlain } from "@nd-factory/contracts/machine-endpoint";
import { createProofKeeper, type ProofKeeperDeps } from "./session-proofs.ts";

// 動いているセッションに渡す、コネクタの証明の受け取りと差し替え（docs/nd-factory/connectors.md の「コネクタの証明」）。
// 会話は起動のときにだけ MCP サーバーの登録を読むので、最初の 1 つは Claude Code を起こす前に受け取る

export const createConnectorProofKeeper = (deps: ProofKeeperDeps<ConnectorProof>, restored: readonly string[] = []) => createProofKeeper({ purpose: "connector-proof", plain: connectorProofPlain }, deps, restored);
