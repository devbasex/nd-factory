import { z } from "zod";
import { gcpServiceAccount } from "./cloud-federation.ts";

// 準備のスクリプトが調べた様子の形。返す文字（cloud-setup.ts）と、自動設定の行と操作（rows/local/cloud-setups.ts）が同じものを使う

const count = z.int().nonnegative();
const permission = z.string().min(1).max(700);

/** 調べた AWS のアカウントか、Google Cloud のプロジェクト。id は Google Cloud だけが持つ */
const setupAccount = z.object({ number: z.string().regex(/^\d{1,20}$/), id: z.string().regex(/^[a-z0-9.:-]{1,64}$/).nullable() });

/** 使えるロールかプロバイダ */
export const setupCandidate = z.object({
  value: z.string().max(600),
  service_account: gcpServiceAccount.nullable(),
  /** この準備が作ったか。作りかけの続きも含む */
  created: z.boolean(),
  permissions: z.array(permission).max(20),
  more_permissions: count,
});

/** 調べた中身のうち、候補の一覧のほか */
export const setupFindings = {
  account: setupAccount,
  more_candidates: count,
  undecided: count,
  /** 読めなかった範囲があり、ほかにも権限があるかもしれない */
  hidden: z.boolean(),
} as const;

/** 候補の数の上限。超えた分は件数だけを持つ */
export const SETUP_CANDIDATES_MAX = 20;
