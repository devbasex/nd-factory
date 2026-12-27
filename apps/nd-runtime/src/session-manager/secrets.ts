import { clisOfSecretNames, type SessionInstruction } from "@nd-factory/contracts/machine-endpoint";
import { type Mask, maskOf, SECRETS_FILE, SECRETS_LOADER, type SessionValues, valuesIn } from "../session-secrets.ts";
import { SCRIPT, SessionFailure, type SessionManager, sessionNames, SHORT_MS, Superseded, textOf } from "../session-containers.ts";
import { type ManagerDeps, type SessionHost } from "./host.ts";
import type { InstructionQueue } from "./queue.ts";
import type { ContainerTools } from "./container-tools.ts";

// セッションへ渡すシークレット（docs/nd-factory/detail/secrets.md の「届ける道」）。置き、後から足し、出力から伏せる

/** 渡したシークレットの一覧を読む。渡していなければ何も出さない */
const READ_SECRETS = `test ! -e ${SECRETS_FILE} || cat ${SECRETS_FILE}`;

/** シークレットを置く部品 */
export function createSecretPlacer(deps: ManagerDeps, { run }: SessionHost, { report, follow }: InstructionQueue, { ensureCloudClis }: ContainerTools) {
  const { docker, machineId, signal } = deps;
  /** セッションに渡したシークレットを伏せる関数。nd ランタイムを起こし直した後は、コンテナの中の置き場から読み直す */
  const masks = new Map<string, Mask>();
  /** 伏せる値。後から渡した組を置くときは前の値も残す（既に始まったシェルが前の値を出しうる）。始め直すと今の組だけにする */
  const maskValues = new Map<string, readonly string[]>();
  const setMask = (sessionId: string, values: readonly string[]): void => {
    maskValues.set(sessionId, values);
    masks.set(sessionId, maskOf(values));
  };
  /** 後から渡す組で、最後に置き始めた版（セッションごと）。置けても置けなくても、版が上がるまで打ち直さない（置けた知らせは届くまで送り直す） */
  const givingSecrets = new Map<string, number>();

  const takeSecrets: SessionValues["takeSecrets"] = async ({ session_id, generation }, selected) => {
    const secrets = selected ? await deps.receiveSecrets({ session_id, generation }).catch(() => null) : [];
    if (secrets !== null && signal?.aborted !== true) setMask(session_id, secrets.map(({ value }) => value));
    return secrets;
  };
  const takeGivenSecrets: SessionValues["takeGivenSecrets"] = async (session) => {
    const received = (await deps.receiveGivenSecrets?.(session).catch(() => null)) ?? null;
    // 置いた後に出る出力は、置いた時点から伏せる。前に渡した値も残す
    if (received !== null) setMask(session.session_id, [...(maskValues.get(session.session_id) ?? []), ...received.secrets.map(({ value }) => value)]);
    return received;
  };

  /** 選ばれたシークレットを受け取り、標準入力でコンテナのメモリの上の置き場へ書く。値を引数に載せない */
  const placeSecrets = async (i: SessionInstruction, container: string): Promise<void> => {
    const secrets = await takeSecrets(i, i.secrets === true);
    if (signal?.aborted === true) throw new Superseded();
    if (secrets === null) throw new SessionFailure("secrets_unavailable", "");
    const placed = await docker(["exec", "--interactive", container, ...SCRIPT, "secrets"], { input: JSON.stringify(secrets), timeoutMs: SHORT_MS, ...(signal === undefined ? {} : { signal }) }).catch(() => null);
    if (placed?.code !== 0) throw new SessionFailure("secrets_unavailable", placed === null ? "" : textOf(placed));
    deps.onSecretsPlaced?.(i.session_id);
  };

  /**
   * 動いているセッションへ後から足した組を受け取り、伏せる値に足し、要るクラウドの CLI を入れてから、標準入力で置き場を入れ替える。置けたら知らせ secrets_placed を送る。
   * CLI を入れ終えてから置くので、知らせを読んだ AI が、まだ入っていない CLI を打たない。入れられなかった CLI は知らせに添え、値は渡す。
   * 受け取れないか置けなければ、その版を覚えて記録に残す（値も名前も書かない）
   */
  const giveSecretsTo = async (session: { readonly session_id: string; readonly generation: number }, revision: number): Promise<void> => {
    const failed = (): void => {
      if (signal?.aborted !== true) deps.onProblem("session_secrets_not_given");
    };
    const received = await takeGivenSecrets(session);
    const placedRevision = received?.revision ?? revision;
    if (received === null || placedRevision < 1) return failed();
    const container = sessionNames(session.session_id, machineId).container;
    const missing = await ensureCloudClis(container, clisOfSecretNames(received.secrets.map(({ name }) => name)));
    if (missing.length > 0 && signal?.aborted !== true) deps.onProblem("session_cli_not_updated");
    const placed = await docker(["exec", "--interactive", container, ...SCRIPT, "secrets"], { input: JSON.stringify(received.secrets), timeoutMs: SHORT_MS, ...(signal === undefined ? {} : { signal }) }).catch(() => null);
    if (placed?.code !== 0) return failed();
    deps.onSecretsPlaced?.(session.session_id);
    report({ ...session, kind: "secrets_placed", revision: placedRevision, ...(missing.length === 0 ? {} : { missing_clis: missing }) });
  };

  /** 読み込みのスクリプトがあり、後から渡した値を次のシェルから読めるか */
  const readsLiveSecrets = async (container: string): Promise<boolean> => (await run(["exec", container, "test", "-r", SECRETS_LOADER]).catch(() => null))?.code === 0;

  const maskOfSession = async (sessionId: string): Promise<Mask | null> => {
    const known = masks.get(sessionId);
    if (known !== undefined) return known;
    const result = await run(["exec", sessionNames(sessionId, machineId).container, "sh", "-c", READ_SECRETS]).catch(() => null);
    if (result?.code !== 0) return null;
    try {
      setMask(sessionId, valuesIn(result.stdout));
    } catch {
      return null;
    }
    return masks.get(sessionId) ?? null;
  };

  const giveSecrets: SessionManager["giveSecrets"] = (wanted, sessions) => {
    if (deps.receiveGivenSecrets === undefined) return;
    for (const { session_id, generation, revision } of wanted) {
      if (!sessions.some((s) => s.session_id === session_id && s.state === "running")) continue;
      if ((givingSecrets.get(session_id) ?? 0) >= revision) continue;
      givingSecrets.set(session_id, revision);
      // 始める途中の手順と重ならないよう、セッションの指示の後に順に打つ
      follow(session_id, async () => await giveSecretsTo({ session_id, generation }, revision));
    }
  };

  /** 渡した値を伏せる。渡した値が分からなければ、そのまま返す */
  const masked = (sessionId: string, text: string): string => masks.get(sessionId)?.(text) ?? text;

  return { placeSecrets, readsLiveSecrets, maskOf: maskOfSession, giveSecrets, masked, takeSecrets, takeGivenSecrets };
}
export type SecretPlacer = ReturnType<typeof createSecretPlacer>;
