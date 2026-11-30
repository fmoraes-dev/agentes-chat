import {
  and,
  type Database,
  desc,
  type Executor,
  eq,
  gt,
  gte,
  inArray,
  ne,
  type SQL,
  schema,
  sql,
} from "@agenteschat/db";
import { RULE_REMOVED_AUDIT } from "../approval-rules";
import { recordAudit } from "../audit";
import { connectorScope } from "../connectors/catalog";
import {
  type ConnectorConnection,
  type ConnectorDeps,
  connectionHeaders,
  connectionSecret,
} from "../connectors/connections";
import { type AppPermissions, appTokenForRepo, type GitHubAppConfig, type GitHubHttp } from "./github-app";

import { type GitHostId, gitToolName, parseRepoRef, repoRefName, tokenOfSecret } from "./hosts";

export { branchFacts, branchPath, githubHeaders } from "./hosts/github";
export { type BranchBlock, type BranchFact, type BranchFacts, branchBlock, guardedWhenMissing } from "./hosts/types";

const { agents, approvalRules, approvals, auditLog } = schema;

/**
 * Branches that aren't the agent's own (ADR 0024, addendum of 2026-10-31): a person approves deleting them
 * (`delete_branches`, on GitHub's API) or pushing to one (`request_branch_push`, then a plain push through the
 * proxy), and GitHub is asked first that none is the default branch or protected. Shared by the git tools and the
 * proxy.
 */
export const DELETE_BRANCHES_TOOL = "delete_branches";
export const BRANCH_PUSH_TOOL = "request_branch_push";
/** How long a person's approval of `request_branch_push` lets the agent push there, from the decision. */
export const PUSH_GRANT_MS = 24 * 3600_000;

type Repo = { owner: string; repo: string };

/** The token a connection holds for its git host (ADR 0227), fresh. Null when it has none; throws what refreshing threw. */
export async function hostConnectionToken(connectors: ConnectorDeps, connection: ConnectorConnection) {
  return tokenOfSecret(await connectionSecret(connectors, connection));
}

/** What `git check-ref-format` refuses in a branch name, plus a full ref, `HEAD` or `@` (the tools take names). */
const NOT_A_BRANCH = /[^\x21-\x7e -￿]|[~^:?*[\\]|\.\.|@\{|\/\/|^[/.-]|\/\.|[/.]$|\.lock(\/|$)|^refs\/|^(HEAD|@)$/;
export const validBranch = (name: string) => name.length > 0 && name.length <= 200 && !NOT_A_BRANCH.test(name);

/**
 * What a push grant is kept and compared by: `owner/repo:branch`, the repository in lower case as its host reads it
 * (a repository's stored name on another host, `gitlab:group/project:branch`).
 */
export const pushGrantKey = (repo: Repo | string, branch: string) =>
  `${(typeof repo === "string" ? repo : `${repo.owner}/${repo.repo}`).toLowerCase()}:${branch}`;

/** The grant key a `request_branch_push` call names (its input, or an approval's params); null when it names none. */
export function pushGrantKeyOf(input: Record<string, unknown>): string | null {
  const repo = typeof input.repo === "string" ? parseRepoRef(input.repo) : null;
  const branch = typeof input.branch === "string" ? input.branch : "";
  return repo && validBranch(branch) ? pushGrantKey(repoRefName(repo), branch) : null;
}

/**
 * The server's GitHub token for one repository: the GitHub App's installation token when the app is installed there
 * for this organization, else the connection's own. Null when neither works.
 */
export async function githubToken(
  deps: { connectors: ConnectorDeps; app?: GitHubAppConfig | null },
  http: GitHubHttp,
  tenant: { db: Database; orgId: string },
  connection: ConnectorConnection,
  repo: Repo,
  permissions: AppPermissions | AppPermissions[],
): Promise<string | null> {
  const app = deps.app
    ? await appTokenForRepo(deps.app, http, tenant, repo.owner, repo.repo, permissions).catch(() => null)
    : null;
  if (app) return app;
  return connectionToken(deps.connectors, connection).catch(() => null);
}

/**
 * The GitHub connection's own token (a key pasted in Conectores, or OAuth's, refreshed when it is about to expire).
 * Null when it has none. Throws what refreshing it threw: the provider refusing (`ValidationError`), or no answer.
 */
export async function connectionToken(connectors: ConnectorDeps, connection: ConnectorConnection) {
  return (await connectionHeaders(connectors, connection)).authorization?.replace(/^Bearer\s+/i, "") || null;
}

export type PushGrant = { approvalId: string } | { ruleId: string };

/**
 * What lets an agent push to branches that aren't its own through the proxy, by grant key: a rule someone approved
 * for good (read only while the agent doesn't always ask), or a person's approval of `request_branch_push` decided in the last 24 h (its params read through the
 * same key) and after that key's rule was last removed. The proxy has no run, so any of the agent's runs may use it.
 * A key nothing grants is left out. Three queries at most, whatever the number of keys.
 */
export async function pushGrants(
  db: Executor,
  at: { orgId: string; agentId: string; connectionId: string; host?: GitHostId },
  keys: readonly string[],
  now: Date,
): Promise<Map<string, PushGrant>> {
  const grants = new Map<string, PushGrant>();
  if (keys.length === 0) return grants;
  const tool = gitToolName(at.host ?? "github", "request_branch_push");
  const rules = await db
    .select({ id: approvalRules.id, action: approvalRules.action })
    .from(approvalRules)
    .innerJoin(agents, and(eq(agents.id, approvalRules.agentId), ne(agents.approvalsLevel, "always")))
    .where(
      and(
        eq(approvalRules.orgId, at.orgId),
        eq(approvalRules.agentId, at.agentId),
        eq(approvalRules.connectionId, at.connectionId),
        eq(approvalRules.tool, tool),
        inArray(approvalRules.action, [...keys]),
      ),
    );
  for (const rule of rules) grants.set(rule.action, { ruleId: rule.id });
  const wanted = new Set(keys.filter((k) => !grants.has(k)));
  if (wanted.size === 0) return grants;
  const recent = await db
    .select({ id: approvals.id, params: approvals.params, decidedAt: approvals.decidedAt })
    .from(approvals)
    .where(
      and(
        eq(approvals.orgId, at.orgId),
        eq(approvals.agentId, at.agentId),
        eq(approvals.connectionId, at.connectionId),
        eq(approvals.tool, tool),
        eq(approvals.scope, connectorScope(at.host ?? "github", "git.write")),
        eq(approvals.status, "approved"),
        gt(approvals.decidedAt, new Date(now.getTime() - PUSH_GRANT_MS)),
      ),
    )
    .orderBy(desc(approvals.decidedAt));
  const hits = recent.flatMap((a) => {
    const key = pushGrantKeyOf(a.params);
    return key && wanted.has(key) && a.decidedAt ? [{ id: a.id, key, decidedAt: a.decidedAt }] : [];
  });
  const oldest = hits.at(-1);
  if (!oldest) return grants;
  // Removing an "Aprovar sempre" rule ends what was approved for that branch before, the approval it came from too.
  const removals = await db
    .select({ details: auditLog.details, createdAt: auditLog.createdAt })
    .from(auditLog)
    .where(
      and(
        eq(auditLog.orgId, at.orgId),
        eq(auditLog.action, RULE_REMOVED_AUDIT),
        eq(auditLog.targetId, at.agentId),
        gte(auditLog.createdAt, oldest.decidedAt),
      ),
    );
  const removedAt = new Map<string, Date>();
  for (const { details: d, createdAt } of removals) {
    if (d.tool !== tool || d.connectionId !== at.connectionId || typeof d.action !== "string") continue;
    const last = removedAt.get(d.action);
    if (!last || createdAt > last) removedAt.set(d.action, createdAt);
  }
  for (const hit of hits) {
    const removed = removedAt.get(hit.key);
    if (!grants.has(hit.key) && (!removed || hit.decidedAt > removed)) grants.set(hit.key, { approvalId: hit.id });
  }
  return grants;
}

/** How long a person's approval of `request_force_push` lets the agent force-push that branch, from the decision. */
export const FORCE_PUSH_MS = 15 * 60_000;
/** The audit entry that spends one approval of `request_force_push` (`claimForcePush`). */
const FORCE_PUSH_SPENT = "git.force_push";

/**
 * What lets an agent force-push its own branch through the proxy, by grant key (ADR 0024 addendum): a person's
 * approval of `request_force_push` decided in the last 15 minutes and not yet spent (`claimForcePush`). Only
 * approvals count, never a saved rule: the card offers none. Maps the key to the approval; a key nothing grants is
 * left out.
 */
export async function forcePushGrants(
  db: Executor,
  at: { orgId: string; agentId: string; connectionId: string; host?: GitHostId },
  keys: readonly string[],
  now: Date,
): Promise<Map<string, string>> {
  const grants = new Map<string, string>();
  if (keys.length === 0) return grants;
  const wanted = new Set(keys);
  const recent = await db
    .select({ id: approvals.id, params: approvals.params, decidedAt: approvals.decidedAt })
    .from(approvals)
    .where(
      and(
        eq(approvals.orgId, at.orgId),
        eq(approvals.agentId, at.agentId),
        eq(approvals.connectionId, at.connectionId),
        eq(approvals.tool, gitToolName(at.host ?? "github", "request_force_push")),
        eq(approvals.scope, connectorScope(at.host ?? "github", "git.write")),
        eq(approvals.status, "approved"),
        gt(approvals.decidedAt, new Date(now.getTime() - FORCE_PUSH_MS)),
      ),
    )
    .orderBy(desc(approvals.decidedAt));
  for (const a of recent) {
    const key = pushGrantKeyOf(a.params);
    if (!key || !wanted.has(key) || grants.has(key)) continue;
    const spent = await db
      .select({ id: auditLog.id })
      .from(auditLog)
      .where(
        and(
          eq(auditLog.orgId, at.orgId),
          eq(auditLog.action, FORCE_PUSH_SPENT),
          sql`${auditLog.details} @> ${JSON.stringify({ approvalId: a.id })}::jsonb`,
        ),
      )
      .limit(1);
    if (spent.length === 0) grants.set(key, a.id);
  }
  return grants;
}

/**
 * Spends an approval of `request_force_push` for one push: false when it is spent already. Under a lock on the
 * approval, so two pushes at once never share it; the entry is written or the push is refused.
 * shortcut: the lock is Postgres's; the test database is one connection, so tests can't race two claims.
 */
export async function claimForcePush(
  db: Database,
  at: { orgId: string; agentId: string; repo: string },
  approvalId: string,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`force-push:${approvalId}`}))`);
    const [spent] = await tx
      .select({ id: auditLog.id })
      .from(auditLog)
      .where(
        and(
          eq(auditLog.orgId, at.orgId),
          eq(auditLog.action, FORCE_PUSH_SPENT),
          sql`${auditLog.details} @> ${JSON.stringify({ approvalId })}::jsonb`,
        ),
      )
      .limit(1);
    if (spent) return false;
    await recordAudit(tx, {
      orgId: at.orgId,
      actor: { type: "agent", id: at.agentId },
      action: FORCE_PUSH_SPENT,
      target: { type: "git_repo", id: at.repo },
      details: { approvalId },
    });
    return true;
  });
}

/**
 * The audit entry that ends a branch's trail (`delete_branches`): one `begin` entry before the host is asked to
 * delete, one `settled` entry after its answer, whichever it was.
 */
export const BRANCH_DELETE_AUDIT = "git.branch_delete";

/**
 * How many `begin` (or `settled`) entries our deletions of the branch wrote in the repository, as a scalar subquery so
 * a reader can compare them to other rows in the same statement.
 */
const deletionRows = (at: { orgId: string; connectionId: string; repo: string }, ref: string, settled: boolean) => {
  const mine = JSON.stringify({ connectionId: at.connectionId, deleted: [ref] });
  return sql`(select count(*)::int from audit_log d where d.org_id = ${at.orgId} and d.action = ${BRANCH_DELETE_AUDIT}
    and d.target_id = ${at.repo} and d.details @> ${mine}::jsonb
    and ${settled ? sql`d.details @> '{"settled":true}'::jsonb` : sql`not d.details @> '{"settled":true}'::jsonb`})`;
};

/**
 * The generation a creation of the branch is stamped with before its push goes up: how many deletions of it have
 * begun, or `OPEN_DELETION` while one has begun and not settled (it may still take what the push makes). Only a
 * stamp equal to the generation read later, with every deletion settled, makes a creation the agent's.
 */
export const OPEN_DELETION = -1;
export async function deletionGeneration(
  db: Executor,
  at: { orgId: string; connectionId: string; repo: string },
  ref: string,
): Promise<number> {
  const [row] = await db
    .select({ begun: deletionRows(at, ref, false), settled: deletionRows(at, ref, true) })
    .from(schema.organizations)
    .where(eq(schema.organizations.id, at.orgId));
  return row && row.begun === row.settled ? Number(row.begun) : OPEN_DELETION;
}

/**
 * What the proxy saw of a branch under the server's patterns (`FORCE_PUSH_BRANCHES`, ADR 0024 addendum), from its
 * `git.push` entries on one connection and repository: who created it (the latest push that lists the ref in
 * `created`: a creation the host confirmed), the tip the proxy last saw land there and the author of the latest push
 * that named it. A branch is the agent's only while that latest push is the agent's too: a later push by another agent
 * (granted by a person) makes it theirs to ask about. Names prove nothing: a branch made by a person, outside the
 * proxy, has no creator at all.
 */
export async function branchTrail(
  db: Executor,
  at: { orgId: string; connectionId: string; repo: string },
  ref: string,
): Promise<{ creatorId: string | null; lastId: string | null; tip: string | null }> {
  const latest = async (contains: Record<string, unknown>, also?: SQL) => {
    const [row] = await db
      .select({ actorId: auditLog.actorId, details: auditLog.details, at: auditLog.createdAt })
      .from(auditLog)
      .where(
        and(
          eq(auditLog.orgId, at.orgId),
          eq(auditLog.action, "git.push"),
          eq(auditLog.targetId, at.repo),
          sql`${auditLog.details} @> ${JSON.stringify({ connectionId: at.connectionId, ...contains })}::jsonb`,
          also,
        ),
      )
      .orderBy(desc(auditLog.createdAt), desc(auditLog.id))
      .limit(1);
    return row;
  };
  // A deletion through our tools ends what it created: a branch of that name that comes back later was not made by
  // it. Only a creation stamped with the current generation counts (`gens`: the deletions begun when its push began),
  // so one that lands late, after a deletion, never outranks it; and none counts while a deletion has begun and not
  // settled (its settling entry failed, or it is still running): the host may have taken the branch since. Counts and
  // creation are read in one statement, so no deletion can slip between them.
  const alive = await latest(
    { created: [ref] },
    sql`coalesce((${auditLog.details} #>> array['gens', ${ref}::text])::int, 0) = ${deletionRows(at, ref, false)}
      and ${deletionRows(at, ref, false)} = ${deletionRows(at, ref, true)}`,
  );
  const last = await latest({ landed: [ref] });
  // Any later push the proxy let through there counts, landed or not (a push read with no pattern on, an answer too
  // long to read): an outcome it doesn't know is not "nothing changed".
  const lastAny = await latest({ refs: [{ ref }] });
  const refs = Array.isArray(last?.details.refs) ? (last.details.refs as { ref?: unknown; to?: unknown }[]) : [];
  const tip = refs.find((r) => r.ref === ref)?.to;
  return {
    creatorId: alive?.actorId ?? null,
    lastId: lastAny?.actorId ?? null,
    tip: typeof tip === "string" ? tip : null,
  };
}

/** Whether the proxy saw `agentId` create the branch and no one else push there since: the agent's to ask about. */
export const trailIsAgents = (trail: Awaited<ReturnType<typeof branchTrail>>, agentId: string) =>
  trail.creatorId === agentId && trail.lastId === agentId && trail.tip !== null;
