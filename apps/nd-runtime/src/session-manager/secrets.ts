import type { SessionInstruction } from "@nd-factory/contracts/machine-endpoint";
import type { DockerOperation } from "@nd-factory/contracts/runtime-channel";
import { sessionSecretsGiven, type SessionValuesPlaced, sessionValuesPlaced } from "@nd-factory/contracts/runtime-channel/session-containers";
import { type Mask, maskOf, screenMaskOf, SECRETS_FILE, type SessionValues, valuesIn } from "../session-secrets.ts";
import { exitCodeOf, SessionFailure, type SessionManager, sessionNames, Superseded } from "../session-containers.ts";
import { type ManagerDeps, type SessionHost } from "./host.ts";
import type { InstructionQueue } from "./queue.ts";

// セッションへ渡すシークレット（docs/nd-factory/detail/secrets.md の「届ける道」）。置き、後から足し、出力から伏せる

/** 渡したシークレットの一覧を読む。渡していなければ何も出さない */
const READ_SECRETS = `test ! -e ${SECRETS_FILE} || cat ${SECRETS_FILE}`;

/** シークレットを置く部品 */
export function createSecretPlacer(deps: ManagerDeps, { run, ask, runStep, isPaused }: SessionHost, { report, follow }: InstructionQueue) {
  const { machineId, signal } = deps;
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

  /** 値を置く決めた操作を頼む。値は操作の中で受け取り、引数にも結果にも載らない。打てなければ null */
  const placeValue = async (operation: DockerOperation): Promise<SessionValuesPlaced | null> => await ask(sessionValuesPlaced, operation).catch(() => null);

  /** 選ばれたシークレットを、コンテナのメモリの上の置き場へ書く。選んでいなければ空の組にする */
  const placeSecrets = async ({ session_id, generation, secrets }: SessionInstruction): Promise<void> => {
    const placed = await placeValue({ name: "session_secrets_place", session_id, generation, selected: secrets === true });
    if (signal?.aborted === true) throw new Superseded();
    if (placed?.problem !== null) throw new SessionFailure("secrets_unavailable", placed?.text ?? "", placed?.exit_code);
  };

  /**
   * 動いているセッションへ後から足した組で、置き場を入れ替える。置けたら知らせ secrets_placed を送る。
   * 要るクラウドの CLI は、操作が値より先に入れる。入れられなかった CLI は知らせに添え、値は渡す。
   * 受け取れないか置けなければ、その版を覚えて記録に残す（値も名前も書かない）
   */
  const giveSecretsTo = async (session: { readonly session_id: string; readonly generation: number }, revision: number): Promise<void> => {
    const given = await ask(sessionSecretsGiven, { name: "session_secrets_give", ...session, revision }).catch(() => null);
    const missing = given?.missing_clis ?? [];
    const failures = given?.cli_failures === undefined ? {} : { cli_failures: given.cli_failures };
    if (missing.length > 0 && signal?.aborted !== true) deps.onProblem("session_cli_not_updated", { session_id: session.session_id, ...exitCodeOf({ code: given?.cli_exit_code }), ...failures });
    if (given === null || given.problem !== null) {
      // 途中で一時停止した。戻した後に、同じ版を渡し直す
      if (await isPaused(session.session_id)) givingSecrets.delete(session.session_id);
      else if (signal?.aborted !== true) deps.onProblem("session_secrets_not_given", { session_id: session.session_id, ...exitCodeOf({ code: given?.exit_code }) });
      return;
    }
    report({ ...session, kind: "secrets_placed", revision: given.revision, ...(missing.length === 0 ? {} : { missing_clis: missing, ...failures }) });
  };

  /** 読み込みのスクリプトがあり、後から渡した値を次のシェルから読めるか */
  const readsLiveSecrets = async (sessionId: string): Promise<boolean> => (await runStep(sessionId, { kind: "live_secrets" }).catch(() => null))?.code === 0;

  // 読むのは値そのものなので、決めた操作にせず、本体が直に読む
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

  const screenMask: SessionManager["screenMask"] = async (sessionId, join) => ((await maskOfSession(sessionId)) === null ? null : screenMaskOf(maskValues.get(sessionId) ?? [], join));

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

  return { placeValue, placeSecrets, readsLiveSecrets, maskOf: maskOfSession, screenMask, giveSecrets, masked, takeSecrets, takeGivenSecrets };
}
export type SecretPlacer = ReturnType<typeof createSecretPlacer>;
