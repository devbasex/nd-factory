import { z } from "zod";
import { idOf } from "../ids.ts";
import { okItem } from "../operation.ts";
import { inference, place } from "../rows/common.ts";
import { OWNER_ONLY, OWNER_ONLY_IDEMPOTENT, ownedBy } from "./marks.ts";
import { TEAM_A, teamScopeItem } from "./team-scope.ts";

// F17: 実行の場所と推論の手段・持ち込みのキー（受け持つ子 #6）
const { read, human } = ownedBy("#6");

// チームの既定の実行の場所と推論の手段（data.md のチームの default_place・default_inference）。
// スプリントを始める画面（R4）は読むだけで出し、変えるのは実行の場所の画面（R11）
const executionSettings = z.strictObject({ team_id: idOf("team"), place, inference, version: z.int().min(1) });

export const EXECUTION_OPERATIONS = [
  read("execution_settings.get", ["F17"], {
    item: teamScopeItem,
    result: okItem(executionSettings),
    examples: {
      normal: [{ ok: true, item: { team_id: TEAM_A, place: "hosted", inference: "managed", version: 1 } }],
      edge: [{ ok: true, item: { team_id: TEAM_A, place: "machine", inference: "byok", version: 1 } }],
    },
  }),
  human("execution_settings.update", ["F17"], "execution_settings.get", OWNER_ONLY),
  read("model_keys.list", ["F17"]),
  // 持ち込みのキーは秘密の値（docs/design/api.md の人だけの操作の理由）
  human("model_keys.create", ["F17"], "model_keys.list", { ...OWNER_ONLY_IDEMPOTENT, secretInput: true }),
  human("model_keys.delete", ["F17"], "model_keys.list", OWNER_ONLY),
] as const;
