import { AUTH_HOLD_ROLE, authMounts, CLOUD_SETUP_ROLE, LABEL, refuseUnsafeArgs, SCRIPT, SessionFailure, type SessionManager, sessionNames, volume } from "../session-containers.ts";
import { SECRETS_TMPFS } from "../session-secrets.ts";
import { type ManagerDeps, script, type SessionHost } from "./host.ts";
import type { SessionImages } from "./images.ts";

// 一時のコンテナを動かす `docker` の引数。NDF の認証・設定に使う。打つのは呼び手

/** 一時のコンテナの引数 */
export function createOneOffArgs(deps: ManagerDeps, { run, must, launch, version, labels, inspect, oneOff }: SessionHost, { ensureImage, presentImage }: SessionImages) {
  const { machineId } = deps;

  const mustBeReady = async (): Promise<void> => {
    if ((await version()) !== "ready") throw new SessionFailure("docker_unavailable", "");
  };

  const prepareLogin: SessionManager["prepareLogin"] = async (onImage) => {
    await mustBeReady();
    await ensureImage(onImage);
  };

  /** 認証の一時のコンテナの前に、イメージと認証ボリュームと中の置き場を用意する。`build` が偽で、イメージがまだ無ければ null */
  const prepareAuth = async (build: boolean): Promise<{ tag: string; auth: string } | null> => {
    await mustBeReady();
    if (!build && (await presentImage()) === null) return null;
    const tag = await ensureImage();
    const auth = sessionNames("", machineId).auth;
    if ((await inspect("volume", auth, "shared")) === null) await must("container_failed", ["volume", "create", ...labels("shared", "auth"), auth]);
    await script(await launch(oneOff(tag, ["--user", "0", "--network", "none", ...volume(auth, "/auth")], ["auth-init"])), "container_failed");
    return { tag, auth };
  };

  const authArgs: SessionManager["authArgs"] = async (command, build, name) => {
    const prepared = await prepareAuth(build);
    if (prepared === null) return null;
    const args = oneOff(prepared.tag, [...(name === undefined ? [] : ["--name", name, ...labels("shared", AUTH_HOLD_ROLE)]), "--interactive", "--cap-drop", "ALL", ...authMounts(prepared.auth)], command);
    refuseUnsafeArgs(args);
    return args;
  };

  const settingsArgs: SessionManager["settingsArgs"] = async () => {
    const tag = await presentImage().catch(() => null);
    if (tag === null) return null;
    return (command) => {
      const args = oneOff(tag, ["--interactive", "--cap-drop", "ALL", "--network", "none"], ["settings", command]);
      refuseUnsafeArgs(args);
      return args;
    };
  };

  const settingsPullArgs: SessionManager["settingsPullArgs"] = async () => {
    const prepared = await prepareAuth(false);
    if (prepared === null) return null;
    return (command) => {
      const args = oneOff(prepared.tag, ["--interactive", "--cap-drop", "ALL", ...authMounts(prepared.auth, ["gh"])], command);
      refuseUnsafeArgs(args);
      return args;
    };
  };

  const authHoldArgs: SessionManager["authHoldArgs"] = async (name, seconds) => {
    const prepared = await prepareAuth(true);
    if (prepared === null) throw new SessionFailure("container_failed", "");
    const args = oneOff(prepared.tag, ["--detach", "--name", name, ...labels("shared", AUTH_HOLD_ROLE), "--cap-drop", "ALL", ...authMounts(prepared.auth)], ["hold", String(seconds)]);
    refuseUnsafeArgs(args);
    return args;
  };

  const authExecArgs: SessionManager["authExecArgs"] = (name, command) => ["exec", "--interactive", name, ...SCRIPT, ...command];

  /** このマシンの、役目のラベルが `role` のコンテナの名前 */
  const namesOf = async (role: string): Promise<string[] | null> => {
    const result = await run(["ps", "--all", "--filter", `label=${LABEL}.machine=${machineId}`, "--filter", `label=${LABEL}.role=${role}`, "--format", "{{.Names}}"]).catch(() => null);
    if (result === null || result.code !== 0) return null;
    return result.stdout.split("\n").flatMap((line) => (line.trim() === "" ? [] : [line.trim()]));
  };

  const authHolds: SessionManager["authHolds"] = async () => await namesOf(AUTH_HOLD_ROLE);

  const cloudSetupArgs: SessionManager["cloudSetupArgs"] = async (name, seconds) => {
    const args = oneOff(await ensureImage(), ["--detach", "--name", name, ...labels("shared", CLOUD_SETUP_ROLE), "--tmpfs", SECRETS_TMPFS], ["hold", String(seconds)]);
    refuseUnsafeArgs(args);
    return args;
  };

  const cloudSetups: SessionManager["cloudSetups"] = async () => await namesOf(CLOUD_SETUP_ROLE);

  return { prepareLogin, authArgs, settingsArgs, settingsPullArgs, authHoldArgs, authExecArgs, authHolds, cloudSetupArgs, cloudSetups };
}
