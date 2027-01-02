import { awsSsoConfig } from "@nd-factory/contracts/aws-sso";
import type { CloudSetupOrder, CloudSetupReport } from "@nd-factory/contracts/machine-endpoint";
import { CLOUD_SETUP_TARGETS_MAX } from "@nd-factory/contracts/rows/local/cloud-setups";
import { z } from "zod";
import type { SetupContainer } from "./cloud-setup-container.ts";

// クラウドの自動設定の、ログインの 3 つの形（AWS・会社のアクセスポータル・Google Cloud）の違い。打つコマンド・出力の読み方・選べる対象の集め方を持つ

export type StartOrder = Extract<CloudSetupOrder, { kind: "start" }>;
type Choosing = Extract<CloudSetupReport, { kind: "choosing" }>;
type Target = Choosing["targets"][number];
type Choice = Extract<CloudSetupOrder, { kind: "check" }>["target"];
export type Shown = { readonly url: string; readonly user_code: string | null };

/** 一覧を読む・設定を置くのを待つ長さ */
const READ_MS = 5 * 60_000;
/** 集める対象の数。選ぶ所に出す上限より 1 つ多く集め、出しきれないことを見分ける */
const LISTED = CLOUD_SETUP_TARGETS_MAX + 1;

export type SetupLogin = {
  readonly command: readonly string[];
  /** ページに出たコードを、フロントから受けて CLI に渡すか */
  readonly takesCode: boolean;
  /** 出力から、開く URL とコードを読む。まだ出そろっていなければ null */
  shownIn(output: string): Shown | null;
  /** ログインの前に要る設定を置く */
  prepare(box: SetupContainer, signal: AbortSignal): Promise<boolean>;
  /** ログインした人が選べる対象。選ぶものが無いログインは null、読めなければ "unreadable" */
  targets(box: SetupContainer, signal: AbortSignal): Promise<readonly Target[] | null | "unreadable">;
  /** 選んだ対象を、準備のスクリプトが使うようにする。スクリプトに渡す環境変数を返し、できなければ null */
  choose(box: SetupContainer, target: Choice | null, signal: AbortSignal): Promise<Readonly<Record<string, string>> | null>;
  /** ログインした人の名前かメールアドレス。読めなければ null */
  signedInAs(box: SetupContainer, signal: AbortSignal): Promise<string | null>;
};

// 途中までの行を URL と読まないよう、後ろの空白か改行まで待つ
const urlOf = (output: string): Shown | null => {
  const url = /https:\/\/\S+(?=\s)/.exec(output)?.[0];
  return url === undefined ? null : { url, user_code: null };
};
// 会社のアクセスポータルは、コードと、コードの入った URL を続けて出す
const deviceOf = (output: string): Shown | null => {
  const found = /(https:\/\/\S+[?&]user_code=([A-Za-z0-9-]+))\s/.exec(output);
  return found === null ? null : { url: found[1]!, user_code: found[2]! };
};

const placeAwsConfig = async (box: SetupContainer, config: string, signal: AbortSignal): Promise<boolean> =>
  (await box.exec(["bash", "-c", 'umask 077; mkdir -p "$HOME/.aws" && cat > "$HOME/.aws/config"'], { input: config, timeoutMs: READ_MS, signal })).code === 0;

const awsPerson = async (box: SetupContainer, signal: AbortSignal): Promise<string | null> => {
  const { code, stdout } = await box.exec(["aws", "sts", "get-caller-identity", "--query", "Arn", "--output", "text"], { timeoutMs: READ_MS, signal });
  // arn:aws:iam::<番号>:user/<名前> か、arn:aws:sts::<番号>:assumed-role/<ロール>/<名前> か、arn:aws:iam::<番号>:root
  return (code === 0 && stdout.trim().split(/[:/]/).at(-1)) || null;
};

// アカウントとロールの組を 1 行に 1 つ出す。token は引数に書かず、メモリの上のファイルから読ませる
const LIST_PORTAL = `
set -euo pipefail
umask 077
jq -j '.accessToken // empty' "$HOME"/.aws/sso/cache/*.json > "$HOME/token"
aws sso list-accounts --access-token "file://$HOME/token" --output json > "$HOME/accounts"
jq -r '.accountList[].accountId' "$HOME/accounts" > "$HOME/ids"
: > "$HOME/targets"
while read -r id; do
  aws sso list-account-roles --account-id "$id" --access-token "file://$HOME/token" --output json < /dev/null > "$HOME/roles"
  jq -c --arg id "$id" --slurpfile accounts "$HOME/accounts" '.roleList[] | {target_id: $id, role: .roleName, name: (first($accounts[0].accountList[] | select(.accountId == $id) | .accountName) // null)}' "$HOME/roles" >> "$HOME/targets"
  [ "$(wc -l < "$HOME/targets")" -lt ${LISTED} ] || break
done < "$HOME/ids"
jq -s '.' "$HOME/targets"
rm -f "$HOME/token"
`;
const targetList = z.array(z.object({ target_id: z.string(), role: z.string().nullable(), name: z.string().nullable() }));
const projectList = z.array(z.object({ projectId: z.string(), name: z.string().optional() }));

/** コマンドの標準出力の JSON を読む。失敗したか、形が違えば null */
async function readJson<T>(shape: z.ZodType<T>, { code, stdout }: { readonly code: number; readonly stdout: string }): Promise<T | null> {
  if (code !== 0) return null;
  try {
    return shape.safeParse(JSON.parse(stdout)).data ?? null;
  } catch {
    return null;
  }
}
// 名前の長さと空の名前を、知らせの形に合わせる
const targetsOf = (list: readonly Target[] | null): readonly Target[] | "unreadable" => list?.map((target) => ({ ...target, name: target.name?.slice(0, 200) || null })) ?? "unreadable";

const AWS: SetupLogin = {
  command: ["aws", "login", "--remote"],
  takesCode: true,
  shownIn: urlOf,
  prepare: async () => true,
  // アカウントは、AWS のページで選んでいる
  targets: async () => null,
  choose: async () => ({}),
  signedInAs: awsPerson,
};

const portalLogin = (portal: NonNullable<StartOrder["portal"]>): SetupLogin => ({
  command: ["aws", "sso", "login", "--sso-session", "nd-factory", "--use-device-code", "--no-browser"],
  takesCode: false,
  shownIn: deviceOf,
  prepare: async (box, signal) => await placeAwsConfig(box, awsSsoConfig(portal), signal),
  targets: async (box, signal) => targetsOf(await readJson(targetList, await box.exec(["bash", "-s"], { input: LIST_PORTAL, timeoutMs: READ_MS, signal }))),
  choose: async (box, target, signal) => {
    if (target === null || target.role === null) return null;
    const profile = `[default]\nsso_session = nd-factory\nsso_account_id = ${target.target_id}\nsso_role_name = ${target.role}\n`;
    return (await placeAwsConfig(box, `${awsSsoConfig(portal)}${profile}`, signal)) ? {} : null;
  },
  signedInAs: awsPerson,
});

const GOOGLE: SetupLogin = {
  command: ["gcloud", "auth", "login", "--no-launch-browser"],
  takesCode: true,
  shownIn: urlOf,
  prepare: async () => true,
  targets: async (box, signal) => {
    const projects = await readJson(projectList, await box.exec(["gcloud", "projects", "list", `--limit=${LISTED}`, "--format=json"], { timeoutMs: READ_MS, signal }));
    return targetsOf(projects?.map(({ projectId, name }) => ({ target_id: projectId, role: null, name: name ?? null })) ?? null);
  },
  choose: async (_box, target) => (target === null ? null : { CLOUDSDK_CORE_PROJECT: target.target_id }),
  signedInAs: async (box, signal) => {
    const { code, stdout } = await box.exec(["gcloud", "config", "get-value", "account"], { timeoutMs: READ_MS, signal });
    return (code === 0 && stdout.trim()) || null;
  },
};

export const loginOf = ({ cloud, portal }: StartOrder): SetupLogin => (cloud === "gcp" ? GOOGLE : portal === null ? AWS : portalLogin(portal));
