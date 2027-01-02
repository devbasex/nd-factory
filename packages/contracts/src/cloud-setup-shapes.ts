import { z } from "zod";
import { awsRoleArn, cloudName, gcpProvider, gcpServiceAccount } from "./cloud-federation.ts";

// 準備のスクリプトが調べた様子と結果の形。返す文字（cloud-setup.ts）と、自動設定の行と操作（rows/local/cloud-setups.ts）が同じものを使う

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

/** 準備のスクリプトの結果。管理者が返す文字の中身と、自動設定で PC が知らせる結果 */
export const setupResult = z
  .object({
    cloud: cloudName,
    issuer: z.string(),
    subject: z.string(),
    ...setupFindings,
    candidates: z.array(setupCandidate).min(1).max(SETUP_CANDIDATES_MAX),
  })
  // 確かめに出す番号と、保存する値の番号が食い違う文字を通さない
  .refine(({ cloud, account, candidates }) =>
    candidates.every(({ value, service_account }) =>
      cloud === "aws"
        ? service_account === null && awsRoleArn.safeParse(value).success && value.startsWith(`arn:aws:iam::${account.number}:`)
        : gcpProvider.safeParse(value).success && value.startsWith(`//iam.googleapis.com/projects/${account.number}/`),
    ),
  );
