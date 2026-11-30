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
