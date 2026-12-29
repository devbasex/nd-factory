import { Ajv2020 } from "ajv/dist/2020.js";
import { pinnedRepository, readHelp } from "@nd-factory/contracts/help-docs";
import { HELP_PATH } from "@nd-factory/contracts/help";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { listedPlace, ROOT } from "./support/docs-text.ts";
import { helpFindings } from "./support/help-check.ts";
import { helpWorktree } from "./support/help-worktree.ts";

// ヘルプの目次を、固定したコミットの ai-plugins を取って照らす（docs/nd-factory/help.md の「CI の検査」）。誤りの種類ごとのテストは help-catalog.test.ts にある

const NDF = "devbasex/ai-plugins";
const help = readHelp(ROOT);
const pinned = pinnedRepository(ROOT, help.page.source);

it("今の目次に、nd-factory と ai-plugins のどちらの分も誤りが無い", () => {
  const files = pinned.files();
  expect(helpFindings(help, helpWorktree(), { ...listedPlace(files, pinned.read), files })).toEqual([]);
});

it("help.json が、固定した NDF の目次の形に通る", () => {
  const schema = JSON.parse(pinned.read("plugins/ndf/contracts/schemas/doc-catalog.schema.json")) as object;
  const validate = new Ajv2020({ strict: false }).compile(schema);
  validate(JSON.parse(readFileSync(join(ROOT, HELP_PATH), "utf8")));
  expect(validate.errors).toBeNull();
});

it("載せると決めた今の文書がすべて目次にあり、本文に入っている", () => {
  const left = ["browser-extension-store.md", "ci-checks.md", "editor-measurement.md", "retire-accounts-table.md", "retire-unused-tables.md"];
  const operations = readdirSync(join(ROOT, "docs/operations")).filter((name) => name.endsWith(".md") && !left.includes(name));
  const wanted = [
    ...operations.map((name) => ({ repository: undefined, path: `docs/operations/${name}` })),
    ...["docs/plugin-development-guide.md", "docs/versioning-and-distribution.md"].map((path) => ({ repository: NDF, path })),
  ];
  expect(operations).not.toEqual([]);
  for (const { repository, path } of wanted) {
    expect(help.catalog.documents, path).toContainEqual(expect.objectContaining({ path, ...(repository === undefined ? {} : { repository }) }));
    const id = help.page.documents.find((row) => row.path === path && row.repository === repository)?.id ?? "";
    expect(help.bodies[id], path).toBe(repository === undefined ? readFileSync(join(ROOT, path), "utf8") : pinned.read(path));
    expect(help.bodies[id], path).toMatch(/^# /m);
  }
});
