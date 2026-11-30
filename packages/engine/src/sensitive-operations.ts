import { type Database, type Executor, eq, schema } from "@agenteschat/db";
import { recordAudit } from "./audit";
import { envFilesAskInstance } from "./env-files";
import { ConflictError, ValidationError } from "./errors";
import { forcePushAskInstance } from "./force-push";
import { requirePermission } from "./organizations";

const { organizationSettings } = schema;

/**
 * The two sensitive operations a workspace's administrators decide in Settings › Aprovações (ADR 0173 addendum, ADR
 * 0024 addendum). Each says what the workspace gets (`on`), what the server allows or defaults to (`instance`) and the
 * workspace's own choice (`own`, null = it follows the server).
 */
export interface SensitiveOperations {
  /** An env file asks a person every time (on) or is refused like a key (off). A workspace's choice wins over the server's. */
  envFiles: { on: boolean; instance: boolean; own: boolean | null };
  /** An agent may ask to force-push its own branch. The server is the ceiling: with `instance` false it is off for everyone. */
  forcePush: { on: boolean; instance: boolean; own: boolean | null };
}

/** The workspace's two choices as the settings show them. */
export async function sensitiveOperations(db: Executor, orgId: string): Promise<SensitiveOperations> {
  const [row] = await db
    .select({ env: organizationSettings.envFilesAsk, force: organizationSettings.forcePushAsk })
    .from(organizationSettings)
    .where(eq(organizationSettings.orgId, orgId));
  const [env, force] = [row?.env ?? null, row?.force ?? null];
  const [envInstance, forceInstance] = [envFilesAskInstance(), forcePushAskInstance()];
  return {
    envFiles: { on: env ?? envInstance, instance: envInstance, own: env },
    forcePush: { on: forceInstance && (force ?? true), instance: forceInstance, own: force },
  };
}

/**
 * Sets what the workspace chooses, and only what it names (`undefined` is left as it is; null goes back to following
 * the server). Owners and administrators only (`administrator`), as the approvals level. A server that refuses force
 * pushes refuses turning them on here too (409 `approval.force_push_locked`). Audited as
 * `organization.sensitive_operations`, with the choices that changed.
 */
export async function setSensitiveOperations(
  db: Database,
  actorId: string,
  orgId: string,
  input: { envFilesAsk?: boolean | null; forcePushAsk?: boolean | null },
): Promise<SensitiveOperations> {
  await requirePermission(db, actorId, orgId, "administrator");
  if (input.envFilesAsk === undefined && input.forcePushAsk === undefined) {
    throw new ValidationError("Name envFilesAsk or forcePushAsk");
  }
  if (input.forcePushAsk === true && !forcePushAskInstance()) {
    throw new ConflictError("This server doesn't allow force pushes", "approval.force_push_locked");
  }
  const before = await sensitiveOperations(db, orgId);
  const changes = {
    ...(input.envFilesAsk !== undefined && input.envFilesAsk !== before.envFiles.own
      ? { envFilesAsk: input.envFilesAsk }
      : {}),
    ...(input.forcePushAsk !== undefined && input.forcePushAsk !== before.forcePush.own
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
