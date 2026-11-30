import { type Executor, eq, schema } from "@agenteschat/db";

/**
 * What a call that names a project's env file (`.env`, `.env.local`…) gets (ADR 0173, addendum). Off (default): the
 * file is refused outright, as a key or a token is. On (`ENV_FILES_ASK`): a person is asked each time. The server
 * alone holds it: the runner routes every such call to the server's prompt tool and never decides it.
 *
 * The server's setting is what a workspace follows until an administrator chooses (`organization_settings.
 * env_files_ask`, null = follow): a choice wins over it, both ways.
 */
let asks = false;

export function setEnvFilesAsk(on: boolean) {
  asks = on;
}

/** The server's own setting (`setEnvFilesAsk`), what a workspace with no choice of its own follows. */
export const envFilesAskInstance = () => asks;

/** Whether an env file asks a person in this workspace: its own choice, else the server's. */
export async function envFilesAsk(db: Executor, orgId: string): Promise<boolean> {
  const [row] = await db
    .select({ on: schema.organizationSettings.envFilesAsk })
    .from(schema.organizationSettings)
    .where(eq(schema.organizationSettings.orgId, orgId));
  return row?.on ?? asks;
}
