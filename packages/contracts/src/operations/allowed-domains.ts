import { z } from "zod";
import { allowedDomain } from "../allowed-domain.ts";
import { AFTER_ROWS, itemWith, okItem, okList } from "../operation.ts";
import { uuid } from "../rows/common.ts";
import { at } from "./fields.ts";
import { IDEMPOTENT, ownedBy } from "./marks.ts";
import { pageItem } from "./paging.ts";
import { list, one } from "./samples.ts";

// F2: 外部のリンクを確認せずに開く、許可されたドメイン（#770）。利用者ごとに持つ
const { read, write, human } = ownedBy("#770");

const domainRow = z.strictObject({ domain: allowedDomain, created_at: at });
type DomainRow = z.infer<typeof domainRow>;

const row = (domain: string): DomainRow => ({ domain, created_at: "2026-01-01T00:00:00.000Z" });
const DOMAINS = [row("*.example.org"), row("docs.example.com")];
// 足すことで作る行（k 件目の成功の結果と、一覧の k 件目の見本が同じドメインを持つ）
const CREATED = Array.from({ length: AFTER_ROWS }, (_, k) => row(`added-${k + 1}.example.com`));

const CREATE_FIELDS = z.strictObject({ domain: allowedDomain });

export const ALLOWED_DOMAIN_OPERATIONS = [
  read("allowed_domains.list", ["F2"], {
    item: z.strictObject(pageItem),
    result: okList(domainRow),
    rowId: "domain",
    examples: { normal: [list(DOMAINS)], edge: [list([row(`${"a".repeat(63)}.example.com`)])], after: { "allowed_domains.create": CREATED } },
  }),
  // 会話に出たリンクの確認を省くので、人だけが足せる（AI のエージェントが自分の出したリンクの行き先を許可しない）。もうある値を足すと、同じ行を返す
  human("allowed_domains.create", ["F2"], "allowed_domains.list", IDEMPOTENT, {
    fields: CREATE_FIELDS,
    item: itemWith(CREATE_FIELDS, { idempotency_key: uuid }),
    sameTarget: ["domain"],
    reasons: [
      // *.com や *.github.io のように、だれでも名前を取れる範囲の全体を指している
      { code: "domain_too_broad", status: 400, when: "always", ground: "identity" },
      { code: "allowed_domain_limit", status: 409, when: "always", ground: "capacity" },
    ],
    result: okItem(domainRow),
    after: [{ read: "allowed_domains.list", target: "result.item.domain" }],
    examples: { normal: CREATED.map(one), edge: [] },
  }),
  // 消すと、また確かめるようになるだけなので、委任からも呼べる
  write("allowed_domains.delete", ["F2"], "manage", {}, {
    item: z.strictObject({ domain: allowedDomain }),
    sameTarget: ["domain"],
    result: okItem(z.strictObject({ domain: allowedDomain })),
    examples: { normal: [{ ok: true, item: { domain: DOMAINS[0]!.domain } }], edge: [] },
  }),
] as const;
