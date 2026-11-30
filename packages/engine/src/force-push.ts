import { type Executor, eq, schema } from "@agenteschat/db";

/**
 * Whether an agent may force-push its own branch through the git proxy (ADR 0024 addendum). Off (default): the
 * proxy takes fast-forwards only, as upstream does. On (`FORCE_PUSH_ASK`): a person approves each force push
 * with `request_force_push`. The server alone holds it: the runner hands own-branch pushes to the proxy either way.
 *
 * The server's setting is a ceiling: where it refuses, no workspace can turn force pushes on. Where it allows them a
 * workspace may turn them off (`organization_settings.force_push_ask`, null = follow, which is on).
 */
let asks = false;

export function setForcePushAsk(on: boolean) {
  asks = on;
}

/**
 * The folders besides `agentes/<handle>/` whose branches an agent may force-push when it created them
 * (`FORCE_PUSH_BRANCHES`, ADR 0024 addendum): each `<folder>/*`, as the config checked it. Empty: only its own
 * `agentes/` branches, as upstream has it.
 */
let globs: readonly string[] = [];

export function setForcePushBranches(list: readonly string[]) {
  globs = [...list];
}

/** `folder/*` takes every branch under that folder (nested ones too), never the folder's name alone. */
export const matchesBranchGlob = (glob: string, branch: string) =>
  glob.endsWith("/*") && branch.length > glob.length - 1 && branch.startsWith(glob.slice(0, -1));

/**
 * Whether a pattern makes `branch` one of an agent's to force-push in a repository whose default branch is
 * `defaultBranch`: a pattern that would also match that default branch is no pattern there, whatever the config says.
 */
export const patternFits = (patterns: readonly string[], branch: string, defaultBranch: string) =>
  patterns.some((g) => matchesBranchGlob(g, branch) && !matchesBranchGlob(g, defaultBranch));

/** Whether the server allows force pushes to be asked for (`setForcePushAsk`): the ceiling of every workspace. */
export const forcePushAskInstance = () => asks;

/** Whether a force push may be asked for in this workspace: the server allows it and the workspace hasn't turned it off. */
export async function forcePushAsk(db: Executor, orgId: string): Promise<boolean> {
  if (!asks) return false;
  const [row] = await db
    .select({ on: schema.organizationSettings.forcePushAsk })
    .from(schema.organizationSettings)
    .where(eq(schema.organizationSettings.orgId, orgId));
  return row?.on ?? true;
}

/**
 * The patterns that widen an agent's branches in this workspace: the server's list while force pushes may be asked
 * for here (the workspace's switch stays the on/off), else none.
 */
export async function forcePushPatterns(db: Executor, orgId: string): Promise<readonly string[]> {
  return globs.length > 0 && (await forcePushAsk(db, orgId)) ? globs : [];
}
