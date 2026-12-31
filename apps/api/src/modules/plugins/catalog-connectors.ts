import { connectorsOn } from "@nd-factory/contracts/connectors";
import type { EvaluatedFlag } from "@nd-factory/contracts/feature-flags";
import type { CatalogEntry } from "./catalog.ts";

// 検索の元のうち、nd-factory が用意したコネクタの宣言。宣言はコードと一緒に配られるので、写しを持たない

/** 本人に出せるコネクタ */
export const connectorEntries = (flags: readonly EvaluatedFlag[]): readonly CatalogEntry[] =>
  connectorsOn(new Map(flags.map((flag) => [flag.name, flag.on]))).map(({ id, name, use }) => ({ source: "connectors", name: id, title: name, description: use, kind: "connector", place: null, url: null }));
