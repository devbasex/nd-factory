import { z } from "zod";
import { idOf } from "../../ids.ts";
import { rowCodec } from "../../row-codec.ts";
import { utcDateTime } from "../../values.ts";
import { overwriteRow, type RowKey, sha256Hex } from "../common.ts";
import { containerId } from "./conversation-ids.ts";

// 開発コンテナの一覧の行

// 利用者の開発コンテナ（docs/nd-factory/detail/dev-containers.md）。nd ランタイムが、自分のものと確かめ、中に Claude Code があるものだけを送る。
// フォルダのパスと環境変数は持たない
export const DEV_CONTAINERS_MAX = 64;
export const DEV_CONTAINER_NAME_MAX = 128;
// not_installed まだ会話を集めていない・shown 会話を集めている・install_failed 会話を集めるための設置に失敗し、試し直している・node_missing Node.js 24 以降が無い・read_only 中に書き込めない・stopped 止まっている
export const devContainerState = z.enum(["not_installed", "shown", "install_failed", "node_missing", "read_only", "stopped"]);
const devContainerName = z.string().min(1).max(DEV_CONTAINER_NAME_MAX);
export const devContainer = z.strictObject({
  // Docker のコンテナの ID
  docker_container_id: sha256Hex,
  name: devContainerName,
  // 何から作ったか。compose はプロジェクトの名前、devcontainer はフォルダの名前（パスでない）。どちらでもなければ null
  source: z.strictObject({ kind: z.enum(["compose", "devcontainer"]), name: devContainerName }).nullable(),
  state: devContainerState,
  // 中の会話のコンテナの ID。フロントから表示を始め、nd ランタイムが設置しているものだけが持つ（前の手順で設置したものには無い）
  container_id: containerId.optional(),
});
export type DevContainer = z.infer<typeof devContainer>;

// 持ち主がフロントで選んだ、開発コンテナの会話の表示（#793）。マシンの行に、選んだ順に持つ。作り直した後のコンテナへの引き継ぎは nd ランタイムが行う
export const devContainerRequest = z.strictObject({ docker_container_id: sha256Hex, show: z.boolean(), requested_at: utcDateTime });
export type DevContainerRequest = z.infer<typeof devContainerRequest>;

// マシンが最後に知らせた開発コンテナの一覧（MACHINE#<マシン> / DEV_CONTAINERS）。上書き
export const devContainersRow = overwriteRow(1, {
  machine_id: idOf("mch"),
  items: z.array(devContainer).max(DEV_CONTAINERS_MAX),
  // 上限で切って items に入れなかった残りの数（#3931）。切っていない報告と、前の版の nd ランタイムの報告には無い
  remaining: z.int().min(0).optional(),
  reported_at: utcDateTime,
});
export type DevContainersRow = z.infer<typeof devContainersRow>;
export const devContainersKey = (row: Pick<DevContainersRow, "machine_id">): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: "DEV_CONTAINERS" });
export const devContainersCodec = rowCodec({ latest: { version: 1, schema: devContainersRow }, writeVersion: 1, keyOf: devContainersKey });
