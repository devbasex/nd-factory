import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { TABLES } from "@nd-factory/contracts/tables";
import { z } from "zod";
import { STATE_FORMS } from "./state-forms.ts";

// 保存する形の要約値の一覧（packages/contracts/generated/data-forms.json）を作る（docs/nd-factory/release-channels.md の「替えられるかの決め方」）。
// Pull Request の検査（tools/checks/src/data-form-check.ts）が、基点の一覧と比べて、データの形の番号の上げ忘れを見つける。
// zod の refine・transform・catch の中身は JSON Schema に出ないので、この一覧には表れない

const OUTPUT = fileURLToPath(new URL("../../../packages/contracts/generated/data-forms.json", import.meta.url));

/** 書く形と、読める形の要約値。形ごとに、番号のどれを上げるかを決める */
export type StoredForm = { written: string; readable: string[] };

const digestOf = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);

/** 項目を並べる順だけの違いを、形の違いとみなさない */
function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, item]) => [key, key === "required" && Array.isArray(item) ? item.toSorted() : sorted(item)]),
  );
}

/** 保存してある形（読み手が受ける側）の要約値。`key` は、行を引く並びの鍵の形 */
export const formDigest = (schema: z.ZodType, key: string | null = null): string => digestOf([key, sorted(z.toJSONSchema(schema, { io: "input", unrepresentable: "any" }))]);

type Rows = readonly { suffix: string; rows: readonly { name: string; skPattern: RegExp | null; codec: { latest: Version; previous: Version | null; writeVersion: number } }[] }[];
type Version = { version: number; schema: z.ZodType };

export function storedForms(tables: Rows = Object.values(TABLES), files: Readonly<Record<string, z.ZodType>> = STATE_FORMS): Record<string, StoredForm> {
  const forms: Record<string, StoredForm> = {};
  for (const { suffix, rows } of tables) {
    for (const { name, skPattern, codec } of rows) {
      const versions = [codec.latest, ...(codec.previous === null ? [] : [codec.previous])];
      const digests = new Map(versions.map(({ version, schema }) => [version, formDigest(schema, skPattern?.source ?? null)]));
      forms[`${suffix}/${name}`] = { written: digests.get(codec.writeVersion)!, readable: [...digests.values()] };
    }
  }
  for (const [file, schema] of Object.entries(files)) {
    const digest = formDigest(schema);
    forms[`nd-runtime/${file}`] = { written: digest, readable: [digest] };
  }
  return forms;
}

/** 1 つの形を 1 行にする。初めの digest は、形を変えた 2 つの Pull Request を必ず衝突させ、同じ番号へ別々に上げたまま混ざるのを防ぐ。衝突は npm run generate で解け、番号も決め直される（tools/checks/src/data-form-number.ts） */
export function formsText(forms: Readonly<Record<string, StoredForm>>): string {
  const lines = Object.keys(forms).sort().map((name) => `    ${JSON.stringify(name)}: ${JSON.stringify(forms[name])}`);
  return `{\n  "digest": "${digestOf(lines)}",\n  "forms": {\n${lines.join(",\n")}\n  }\n}\n`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const text = formsText(storedForms());
  if (process.argv[2] !== "check") await writeFile(OUTPUT, text);
  else if ((await readFile(OUTPUT, "utf8").catch(() => "")) !== text) {
    process.stderr.write(`生成物が古い: ${OUTPUT}（npm run generate で直す。packages/contracts/data/data-form.json の番号も上がる）\n`);
    process.exitCode = 1;
  }
}
