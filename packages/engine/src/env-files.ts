/**
 * What a call that names a project's env file (`.env`, `.env.local`…) gets (ADR 0173, addendum). Off (default): the
 * file is refused outright, as a key or a token is. On (`ENV_FILES_ASK`): a person is asked each time. The server
 * alone holds it: the runner routes every such call to the server's prompt tool and never decides it.
 */
let asks = false;

export function setEnvFilesAsk(on: boolean) {
  asks = on;
}

/** Whether an env file asks a person (`setEnvFilesAsk`). */
export const envFilesAsk = () => asks;
