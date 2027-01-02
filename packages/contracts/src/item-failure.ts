import { z } from "zod";
import { capacity } from "./capacity.ts";
import { OperationDefinitionError } from "./operation-error.ts";
import type { ReasonDef } from "./reasons.ts";

// 失敗の要素の結果の形。操作の定義（operation.ts）が、成功の側と合わせて結果の和にする

// 理由 1 つの失敗の要素の結果。status と reason を z.literal で縛る
type FailureBranch<D extends ReasonDef> = z.ZodObject<
  {
    ok: z.ZodLiteral<false>;
    status: z.ZodLiteral<D["status"]>;
    reason: z.ZodLiteral<D["code"]>;
    fields: z.ZodOptional<z.ZodArray<z.ZodString>>;
  },
  z.core.$strict
>;

export type ItemFailureSchema<RS extends readonly [ReasonDef, ...ReasonDef[]]> = z.ZodDiscriminatedUnion<
  { -readonly [K in keyof RS]: FailureBranch<RS[K]> },
  "reason"
>;

// 理由ごとのオブジェクトを、reason を判別の鍵にした和にする
export function itemFailure<const RS extends readonly [ReasonDef, ...ReasonDef[]]>(reasons: RS): ItemFailureSchema<RS> {
  const branches = reasons.map((r) =>
    z.strictObject({
      ok: z.literal(false),
      status: z.literal(r.status),
      reason: z.literal(r.code),
      fields: z.array(z.string()).optional(),
      // 本人が押すページの URL。ミッションの証明を断ったときだけ付く
      ...(r.code === "human_only" ? { url: z.url().optional() } : {}),
      // コードをまた受ける時刻。パスキーか控えのコードで通るまで受けないときは null
      ...(r.code === "code_locked" ? { locked_until: z.iso.datetime().nullable().optional() } : {}),
      // また受ける時刻。短い間の回数で断ったときだけ付く
      ...(r.code === "too_many_requests" ? { retry_at: z.iso.datetime().optional() } : {}),
      // 本人が許可しなかった権限の、相手での名前
      ...(r.code === "connection_scope_missing" ? { missing_scopes: z.array(z.string()).optional() } : {}),
      // 本人が許可したアカウント（相手が返さなければ null）と、チームで使える会社のドメイン
      ...(r.code === "connection_company_mismatch" ? { account: z.string().nullable().optional(), company_domains: z.array(z.string()).optional() } : {}),
      // 今の値・上限・減らし方。待っても通らない上限の理由だけが持てる
      ...(r.ground === "capacity" ? { capacity: capacity.optional() } : {}),
    }),
  );
  const [first, ...rest] = branches;
  if (first === undefined) throw new OperationDefinitionError("失敗の要素の理由が空");
  return z.discriminatedUnion("reason", [first, ...rest]) as unknown as ItemFailureSchema<RS>;
}
