import { type Executor, eq, schema } from "@agenteschat/db";

/**
 * Whether an agent may force-push its own branch through the git proxy (ADR 0024 addendum). Off (default): the
 * proxy takes fast-forwards only, as upstream does. On (`FORCE_PUSH_ASK`): a person approves each force push
 * with `request_force_push`. The server alone holds it: the runner hands own-branch pushes to the proxy either way.
 *
 * `FORCE_PUSH_ASK` only unlocks the feature on this instance; the workspace's own switch
 * (`organization_settings.force_push_ask`, null = never touched = off) is the gate. Turned off, it also stops an
 * approved grant not yet spent: the proxy reads this at the push.
 */
let unlocked = false;

export function setForcePushAsk(on: boolean) {
  unlocked = on;
}

/**
 * The folders besides `agentes/<handle>/` whose branches an agent may force-push when it created them
 * (`FORCE_PUSH_BRANCHES`, ADR 0024 addendum): each `<folder>/*` or a bare `*`, as the config checked it. Empty: only its own
 * `agentes/` branches, as upstream has it.
 */
let globs: readonly string[] = [];

export function setForcePushBranches(list: readonly string[]) {
  globs = [...list];
}

/**
 * `folder/*` takes every branch under that folder (nested ones too), never the folder's name alone; a bare `*` takes
 * any branch but the `agentes/` namespace, which stays each agent's own prefix.
 */
export const matchesBranchGlob = (glob: string, branch: string) =>
  glob === "*"
    ? branch.length > 0 && !branch.startsWith("agentes/")
    : glob.endsWith("/*") && branch.length > glob.length - 1 && branch.startsWith(glob.slice(0, -1));

/**
 * Whether a pattern makes `branch` one of an agent's to force-push in a repository whose default branch is
 * `defaultBranch`: a pattern that would also match that default branch is no pattern there, whatever the config says,
 * except a bare `*`, which matches every name and so only gives up the default branch itself.
 */
export const patternFits = (patterns: readonly string[], branch: string, defaultBranch: string) =>
  patterns.some(
    (g) =>
      matchesBranchGlob(g, branch) && (g === "*" ? branch !== defaultBranch : !matchesBranchGlob(g, defaultBranch)),
  );

/** Whether the server unlocks the switch (`setForcePushAsk`): where it doesn't, no workspace asks for force pushes. */
export const forcePushAskInstance = () => unlocked;

/** Whether a force push may be asked for in this workspace: the server unlocks it and the workspace turned it on. */
export async function forcePushAsk(db: Executor, orgId: string): Promise<boolean> {
  if (!unlocked) return false;
  const [row] = await db
    .select({ on: schema.organizationSettings.forcePushAsk })
    .from(schema.organizationSettings)
    .where(eq(schema.organizationSettings.orgId, orgId));
  return row?.on ?? false;
}

/**
 * The patterns that widen an agent's branches in this workspace: the server's list while the workspace's switch is
 * on (and the server unlocks it), else none.
 */
export async function forcePushPatterns(db: Executor, orgId: string): Promise<readonly string[]> {
  return globs.length > 0 && (await forcePushAsk(db, orgId)) ? globs : [];
}
