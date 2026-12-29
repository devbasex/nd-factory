import { type CloudTokens, type SessionInstruction, type SessionSecrets, sessionSecrets } from "@nd-factory/contracts/machine-endpoint";
import type { SealedSecrets } from "@nd-factory/contracts/rows/local";
import { createOpeningKey } from "@nd-factory/core/sealed-code";
import type { CommandResult } from "./command.ts";

// セッションのコンテナに渡すシークレットの受け取りと、出力の伏せ字（docs/nd-factory/detail/secrets.md の「コンテナへの展開」「残る危険」）。
// 値はメモリにだけ持ち、状態ディレクトリ・ログ・コマンドの引数に出さない

const SECRETS_DIR = "/run/nd-secrets";
/**
 * コンテナの中の、メモリの上の置き場。`docker create` の引数の守りは、この形の `--tmpfs` だけを通す。
 * 大きさは上限で、メモリは置いた分だけ使う。アカウントの全部を渡すミッションのセッションでも、入れ替えの前後の 2 つの版と env.sh が収まるようにする
 */
export const SECRETS_TMPFS = `${SECRETS_DIR}:size=64m,mode=0700,uid=1000,gid=1000,noexec,nosuid,nodev`;
/** 受け取った一覧を、session.sh が置くファイル */
export const SECRETS_FILE = `${SECRETS_DIR}/secrets.json`;
/** シェルが始まるたびに置き場を読む、読み込みのスクリプト（session.sh の `secrets-entry` が置く）。あれば、後から渡した値を次のシェルから読める */
export const SECRETS_LOADER = "/opt/nd-session/secrets-env.sh";
export const hasSecretsTmpfs = (hostConfig: { readonly Tmpfs?: Readonly<Record<string, string>> | null } | undefined): boolean => hostConfig?.Tmpfs?.[SECRETS_DIR] !== undefined;

/** 受け取りを試す回数 */
const RECEIVE_TRIES = 3;

type Session = Pick<SessionInstruction, "session_id" | "generation">;
/** 受け取った組と、その版（セッションの行の secrets_revision。後から足していなければ 0、版を返さない前の API なら null） */
export type ReceivedSecrets = { readonly secrets: SessionSecrets; readonly revision: number | null };
/** シークレットと証明の値を受け取る口。値は本体の中だけで持つ */
export type SessionValues = {
  /** 選ばれたシークレットを受け取り、伏せる値をその組にする。`selected` が偽なら、受け取らずに空の組にする。受け取れなければ null */
  takeSecrets(session: Session, selected: boolean): Promise<SessionSecrets | null>;
  /** 後から足した組を受け取り、伏せる値に足す。受け取れなければ null */
  takeGivenSecrets(session: Session): Promise<ReceivedSecrets | null>;
  /** 置き場のシークレットを入れ替えた */
  secretsPlaced(sessionId: string): void;
  /** クラウドの証明を受け取って置く。受け取れなければ偽 */
  takeCloudTokens(session: Session): Promise<boolean>;
  /** 入れ替えの途中の、受け取ってまだ書いていないクラウドの証明。無ければ null */
  receivedCloudTokens(sessionId: string): CloudTokens | null;
  /** ミッションの証明で呼ぶ API の origin。渡さない設定なら null */
  missionApi(): string | null;
};
// after は次の要求で求める続き、received は分けて届く組のうち、もう受け取った分
type Waiting = { readonly session: Session; tries: number; after?: string; received?: ReceivedSecrets; readonly resolve: (received: ReceivedSecrets) => void; readonly reject: (error: Error) => void };

/** 受け取りの待ちの列。サーバーへの要求は 1 つの列に並べて送るので、送る側（run.ts）が順に引き取る */
export function createSecretReceiver(onDue: () => void) {
  const waiting: Waiting[] = [];
  const retry = (item: Waiting): void => {
    item.tries += 1;
    if (item.tries < RECEIVE_TRIES) waiting.push(item);
    else item.reject(new Error("シークレットを受け取れない"));
  };
  return {
    due: (): boolean => waiting.length > 0,
    /** 始める途中のセッションか、後から足した組を待つ動いているセッションに渡す値を受け取る。受け取れなければ投げる */
    receive: (session: Session): Promise<ReceivedSecrets> =>
      new Promise((resolve, reject) => {
        waiting.push({ session, tries: 0, resolve, reject });
        onDue();
      }),
    /** 待ちの 1 つを、受け取り 1 回だけのキーペアで送る。続きがあれば待ちに戻し、全部そろってから返す（一部だけの組を置かない）。`send` は、渡さないと返ったら sealed が null、送れなかったら null */
    exchange: async (send: (request: Session & { public_key: string; after?: string }) => Promise<{ sealed: SealedSecrets | null; revision?: number | undefined; next_after?: string | undefined } | null>): Promise<void> => {
      const item = waiting.shift();
      if (item === undefined) return;
      const key = await createOpeningKey("session-secrets");
      const answer = await send({ ...item.session, public_key: key.publicKey, ...(item.after === undefined ? {} : { after: item.after }) });
      // 渡さないと決めたサーバーの答えは、送り直しても変わらない
      if (answer !== null && answer.sealed === null) return item.reject(new Error("シークレットを渡されない"));
      try {
        if (answer?.sealed == null) return retry(item);
        const secrets = sessionSecrets.parse(JSON.parse(await key.open(answer.sealed)));
        // 版は初めの回のものにする。受け取る間に組が変わっていれば、置けた知らせが受けられず、次のハートビートで届け直される
        const received: ReceivedSecrets = { secrets: [...(item.received?.secrets ?? []), ...secrets], revision: item.received === undefined ? (answer.revision ?? null) : item.received.revision };
        if (answer.next_after === undefined) return item.resolve(received);
        waiting.push({ ...item, tries: 0, after: answer.next_after, received });
      } catch {
        retry(item);
      }
    },
  };
}

const REDACTED = "[redacted]";
/** 短い値は、ほかの文字とぶつかるので伏せない */
const MASK_MIN_LENGTH = 8;

export type Mask = (text: string) => string;

/** 渡した値そのものと、複数行の値の各行を伏せる。出力は末尾だけを読むので、先頭で切れた値の残りも伏せる */
export function maskOf(values: readonly string[]): Mask {
  const parts = [...new Set(values.flatMap((value) => [value, ...value.split(/\r?\n/)]))].filter((part) => part.length >= MASK_MIN_LENGTH).sort((a, b) => b.length - a.length);
  // 先頭が、値の途中から後ろと同じ長さ
  const headOf = (text: string): number => {
    const start = text.slice(0, MASK_MIN_LENGTH);
    if (start.length < MASK_MIN_LENGTH) return 0;
    for (const part of parts) for (let from = part.indexOf(start, 1); from !== -1; from = part.indexOf(start, from + 1)) if (text.startsWith(part.slice(from))) return part.length - from;
    return 0;
  };
  return (text) => {
    const masked = parts.reduce((all, part) => all.replaceAll(part, REDACTED), text);
    const head = headOf(masked);
    return head === 0 ? masked : `${REDACTED}${masked.slice(head)}`;
  };
}

/** 端末の文から渡した値を伏せる。伏せきれなければ null */
export type ScreenMask = (text: string) => string | null;

const countOf = (text: string, part: string): number => text.split(part).length - 1;

/** 端末の幅や枠の線で切れた値は、行ごとに照らすと見つからない。見た目を除いてつないだ文（`join`）に、そのままの文より多く見つかれば、伏せきれない */
export function screenMaskOf(values: readonly string[], join: (text: string) => string): ScreenMask {
  const mask = maskOf(values);
  const parts = [...new Set(values.flatMap((value) => [value, ...value.split(/\r?\n/)]))].map((raw) => ({ raw, joined: join(raw) })).filter(({ joined }) => joined.length >= MASK_MIN_LENGTH);
  return (text) => {
    const joined = join(text);
    const isSplit = parts.some((part) => countOf(joined, part.joined) > countOf(text, part.raw));
    // 前の行で始まり、表示の先頭で切れた値の残りが、折り返して続いている
    const isCut = mask(joined).startsWith(REDACTED) && !mask(text).startsWith(REDACTED);
    return isSplit || isCut ? null : mask(text);
  };
}

/** JSON の文字列の値ごとに伏せる。JSON でなければ null */
function maskedJson(text: string, mask: Mask): string | null {
  try {
    return JSON.stringify(JSON.parse(text, (_key, value: unknown) => (typeof value === "string" ? mask(value) : value)));
  } catch {
    return null;
  }
}

/** コマンドの出力から、渡した値を伏せる。JSON なら文字列の値ごとに伏せ、引用符や改行を含む値も見落とさない。JSON の行が混ざる出力は、行ごとに伏せる */
export function maskedResult(result: CommandResult, mask: Mask): CommandResult {
  const lines = result.stdout.split("\n").map((text) => ({ text, json: /^\s*[{[]/.test(text) ? maskedJson(text, mask) : null }));
  const byLine = lines.some(({ json }) => json !== null) ? lines.map(({ text, json }) => json ?? mask(text)).join("\n") : null;
  return { ...result, stdout: maskedJson(result.stdout, mask) ?? byLine ?? mask(result.stdout), stderr: mask(result.stderr) };
}

/** コンテナの中の置き場から、渡した値を読み直した出力。置き場もファイルも無ければ空 */
export const valuesIn = (stdout: string): string[] => (stdout.trim() === "" ? [] : sessionSecrets.parse(JSON.parse(stdout)).map(({ value }) => value));
