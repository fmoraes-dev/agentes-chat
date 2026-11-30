import { type Database, type Executor, eq, schema } from "@agenteschat/db";
import { recordAudit } from "./audit";
import { envFilesAskInstance } from "./env-files";
import { ConflictError, ValidationError } from "./errors";
import { forcePushAskInstance } from "./force-push";
import { requirePermission } from "./organizations";

const { organizationSettings } = schema;

/**
 * The two sensitive operations a workspace's administrators decide in Settings › Aprovações (ADR 0173 addendum, ADR
 * 0024 addendum). Each says whether the server unlocks the switch (`instance`: `ENV_FILES_ASK`, `FORCE_PUSH_ASK`),
 * what is stored in the workspace (`own`, null = never touched = off) and what the workspace gets (`on`: both).
 */
export interface SensitiveOperations {
  /** An env file asks a person every time (on) or is refused like a key (off). */
  envFiles: { on: boolean; instance: boolean; own: boolean | null };
  /** An agent may ask to force-push its own branch, a person approving each push. */
  forcePush: { on: boolean; instance: boolean; own: boolean | null };
}

/** The workspace's two switches as the settings show them. */
export async function sensitiveOperations(db: Executor, orgId: string): Promise<SensitiveOperations> {
  const [row] = await db
    .select({ env: organizationSettings.envFilesAsk, force: organizationSettings.forcePushAsk })
    .from(organizationSettings)
    .where(eq(organizationSettings.orgId, orgId));
  const [env, force] = [row?.env ?? null, row?.force ?? null];
  const [envInstance, forceInstance] = [envFilesAskInstance(), forcePushAskInstance()];
  return {
    envFiles: { on: envInstance && (env ?? false), instance: envInstance, own: env },
    forcePush: { on: forceInstance && (force ?? false), instance: forceInstance, own: force },
  };
}

/**
 * Sets the workspace's switches, and only the ones it names (`undefined` is left as it is). Owners and administrators
 * only (`administrator`), as the approvals level. Turning one on while the server doesn't unlock it is a 409
 * (`approval.env_files_locked`, `approval.force_push_locked`); turning one off is always allowed, and an off
 * force push also stops an approved grant not yet spent. Audited as `organization.sensitive_operations`, with the
 * switches that changed.
 */
export async function setSensitiveOperations(
  db: Database,
  actorId: string,
  orgId: string,
  input: { envFilesAsk?: boolean; forcePushAsk?: boolean },
): Promise<SensitiveOperations> {
  await requirePermission(db, actorId, orgId, "administrator");
  if (input.envFilesAsk === undefined && input.forcePushAsk === undefined) {
    throw new ValidationError("Name envFilesAsk or forcePushAsk");
  }
  if (input.envFilesAsk === true && !envFilesAskInstance()) {
    throw new ConflictError("This server doesn't allow asking for env files", "approval.env_files_locked");
  }
  if (input.forcePushAsk === true && !forcePushAskInstance()) {
    throw new ConflictError("This server doesn't allow force pushes", "approval.force_push_locked");
  }
  const before = await sensitiveOperations(db, orgId);
  const changes = {
    ...(input.envFilesAsk !== undefined && input.envFilesAsk !== (before.envFiles.own ?? false)
      ? { envFilesAsk: input.envFilesAsk }
      : {}),
    ...(input.forcePushAsk !== undefined && input.forcePushAsk !== (before.forcePush.own ?? false)
      ? { forcePushAsk: input.forcePushAsk }
      : {}),
  };
  if (Object.keys(changes).length === 0) return before;
  await db.transaction(async (tx) => {
    await tx
      .insert(organizationSettings)
      .values({ orgId, ...changes })
      .onConflictDoUpdate({ target: organizationSettings.orgId, set: { ...changes, updatedAt: new Date() } });
    await recordAudit(tx, {
      orgId,
      actor: { type: "person", id: actorId },
      action: "organization.sensitive_operations",
      target: { type: "organization", id: orgId },
      details: changes,
    });
  });
  return sensitiveOperations(db, orgId);
}
