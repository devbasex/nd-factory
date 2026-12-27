import type { LocalDeps } from "../deps.ts";
import { githubRequestHandlers, githubRequestsUpdate, hasGithubRequests } from "../github-requests.ts";

type MachineRoutes = {
  // GitHub の仲立ちの依頼と答え（github-requests.ts）。要求の照合と記録が確定した後に呼び、行と会話への文を自分で書く
  readonly hasGithubRequests: typeof hasGithubRequests;
  readonly githubRequestsUpdate: typeof githubRequestsUpdate;
};

export const machineRoutes = (_deps: LocalDeps): MachineRoutes => ({
  hasGithubRequests,
  githubRequestsUpdate,
});

export const handlers = (deps: LocalDeps) => githubRequestHandlers(deps);

export const TARGETLESS_OPERATIONS = ["github_requests.list", "github_requests.answer", "github_requests.dismiss"] as const;
