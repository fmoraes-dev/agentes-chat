import { type Executor, eq, schema } from "@agenteschat/db";

/**
 * What a call that names a project's env file (`.env`, `.env.local`…) gets (ADR 0173, addendum). Off (default): the
 * file is refused outright, as a key or a token is. On: a person is asked each time. The server alone holds it: the
 * runner routes every such call to the server's prompt tool and never decides it.
 *
 * `ENV_FILES_ASK` only unlocks the feature on this instance; the workspace's own switch
 * (`organization_settings.env_files_ask`, null = never touched = off) is the gate.
 */
let unlocked = false;

export function setEnvFilesAsk(on: boolean) {
  unlocked = on;
}

/** Whether the server unlocks the switch (`setEnvFilesAsk`): where it doesn't, no workspace asks for env files. */
export const envFilesAskInstance = () => unlocked;

/** Whether an env file asks a person in this workspace: the server unlocks it and the workspace turned it on. */
export async function envFilesAsk(db: Executor, orgId: string): Promise<boolean> {
  if (!unlocked) return false;
  const [row] = await db
    .select({ on: schema.organizationSettings.envFilesAsk })
    .from(schema.organizationSettings)
    .where(eq(schema.organizationSettings.orgId, orgId));
  return row?.on ?? false;
}
