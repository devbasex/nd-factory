import type { z } from "zod";
import { idOf } from "../../ids.ts";
import { rowCodec } from "../../row-codec.ts";
import { utcDateTime } from "../../values.ts";
import { expireAt, overwriteRow, type RowKey } from "../common.ts";

// 最初の 1 件の案内を開いている会話と、最後に読んだ時刻の行（MACHINE#<マシン> / GUIDE_VIEW#<セッション>。#4014）。
// 開いている間だけ、nd ランタイムに既定のブランチの承認の範囲を読むよう頼む
export const firstGuideViewRow = overwriteRow(1, { machine_id: idOf("mch"), session_id: idOf("ses"), viewed_at: utcDateTime, expire_at: expireAt });
export type FirstGuideViewRow = z.infer<typeof firstGuideViewRow>;
export const FIRST_GUIDE_VIEW_PREFIX = "GUIDE_VIEW#";
export const firstGuideViewKey = (row: Pick<FirstGuideViewRow, "machine_id" | "session_id">): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: `${FIRST_GUIDE_VIEW_PREFIX}${row.session_id}` });
export const firstGuideViewCodec = rowCodec({ latest: { version: 1, schema: firstGuideViewRow }, writeVersion: 1, keyOf: firstGuideViewKey });
