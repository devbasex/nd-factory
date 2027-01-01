import { firstGuideCodec, firstGuideKey, type FirstGuideRow } from "@nd-factory/contracts/rows/first-guides";
import type { Db } from "@nd-factory/core/db";
import { load } from "../projects/rows.ts";

/** 利用者の、最初の 1 件の案内の行。無ければ null */
export const loadGuide = (db: Db, userId: string) => load<FirstGuideRow>(db, firstGuideCodec, firstGuideKey({ user_id: userId }), "users");
