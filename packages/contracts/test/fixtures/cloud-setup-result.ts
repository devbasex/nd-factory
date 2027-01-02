import { createHash } from "node:crypto";

// 準備のスクリプトが返す文字を、作り物の中身から作る。スクリプトの本物の文字を読めることは、
// apps/nd-runtime/test/cloud-setup-script.integration.test.ts が確かめる

type Candidate = { value: string; service_account?: string | null; created?: boolean; permissions?: string[]; more_permissions?: number };

export function setupResultText({ candidates, version = 1, ...more }: { cloud: "aws" | "gcp"; issuer: string; subject: string; account: { number: string; id: string | null }; candidates: Candidate[]; version?: number; more_candidates?: number; undecided?: number; hidden?: boolean }): string {
  const full = { more_candidates: 0, undecided: 0, hidden: false, ...more, candidates: candidates.map((candidate) => ({ service_account: null, created: false, permissions: [], more_permissions: 0, ...candidate })) };
  const payload = Buffer.from(JSON.stringify(full)).toString("base64url");
  return `nd-factory-result.v${version}.${payload}.${createHash("sha256").update(payload).digest("hex").slice(0, 8)}.end`;
}
