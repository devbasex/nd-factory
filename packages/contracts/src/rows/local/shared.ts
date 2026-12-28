import { z } from "zod";

// 領域のファイルどうしだけが使う部品。rows/local.ts からは出さない

// 保存した行のコンテナの ID。PC のシェルの会話の行（host）が期限で消えるまでは読めるようにする。形に合わない行にすると、行の移行が止まる。
// 最小の版を 0.3.0 に上げた反映から 30 日たったら containerId に戻し、apps/api の isPcConversation と一緒に HOST_CONTAINER_ID の除外を消す
export const storedContainerId = z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,63}$/);

// 行を作った時点の、持ち主の呼び名（上限は利用者の行の display_name と同じ）。マシンの API の関数は利用者のテーブルを読めないので、
// 人の操作を受ける api-fn が残す（#944）。後から変えても書き換えない。呼び名の無い人の行と、前に書いた行には無い
export const ownerName = z.string().min(1).max(32).optional();
