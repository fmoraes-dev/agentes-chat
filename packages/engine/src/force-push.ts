/**
 * Whether an agent may force-push its own branch through the git proxy (ADR 0024 addendum). Off (default): the
 * proxy takes fast-forwards only, as upstream does. On (`FORCE_PUSH_ASK`): a person approves each force push
 * with `request_force_push`. The server alone holds it: the runner hands own-branch pushes to the proxy either way.
 */
let asks = false;

export function setForcePushAsk(on: boolean) {
  asks = on;
}

/** Whether a force push may be asked for (`setForcePushAsk`). */
export const forcePushAsk = () => asks;
