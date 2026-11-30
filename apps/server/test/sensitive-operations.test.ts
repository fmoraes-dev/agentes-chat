import { afterEach, expect, test } from "bun:test";
import { setEnvFilesAsk, setForcePushAsk } from "@agenteschat/engine";
import { browser, createTestServer, joinByInvitation, seedOrg, signUp, type TestServer } from "./harness";

/** The workspace's choices about env files and force pushes over the API (ADR 0173 and ADR 0024 addenda). */

let t: TestServer;
afterEach(async () => {
  setEnvFilesAsk(false);
  setForcePushAsk(false);
  await t.close();
});

type Choice = { on: boolean; instance: boolean; own: boolean | null };
type View = { envFiles: Choice; forcePush: Choice };

const world = async (env: Record<string, string> = {}) => {
  t = await createTestServer({ env: { ALLOW_SIGNUP: "true", ...env } });
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId } = await seedOrg(owner);
  const bia = await joinByInvitation(t, owner, orgId, "bia@example.com");
  const org = `/api/app/organizations/${orgId}`;
  const put = (who: typeof owner, json: unknown) => who(`${org}/sensitive-operations`, { method: "PUT", json });
  const read = async (who: typeof owner) =>
    ((await (await who(`${org}/settings`)).json()) as { sensitiveOperations: View }).sensitiveOperations;
  return { owner, bia, org, put, read };
};

test("a server that refuses force pushes: the workspace sets .env and cannot turn force push on; a member sets nothing", async () => {
  const { owner, bia, put, read } = await world();
  // Everyone reads what the server says; nothing is chosen yet.
  const none = {
    envFiles: { on: false, instance: false, own: null },
    forcePush: { on: false, instance: false, own: null },
  };
  expect(await read(owner)).toEqual(none);
  expect(await read(bia)).toEqual(none);

  expect((await put(bia, { envFilesAsk: true })).status).toBe(403);
  expect(await read(owner)).toEqual(none);
  const stranger = browser(t);
  await signUp(stranger, "stranger@example.com");
  await seedOrg(stranger);
  expect((await put(stranger, { envFilesAsk: true })).status).toBe(403);

  expect((await put(owner, {})).status).toBe(400);
  expect((await put(owner, { envFilesAsk: "yes" })).status).toBe(400);
  const set = await put(owner, { envFilesAsk: true });
  expect(set.status).toBe(200);
  expect(((await set.json()) as View).envFiles).toEqual({ on: true, instance: false, own: true });
  expect((await read(bia)).envFiles.on).toBe(true);

  // Locked: the server's refusal is a ceiling the workspace can't raise, and nothing was saved by trying.
  const locked = await put(owner, { forcePushAsk: true });
  expect(locked.status).toBe(409);
  expect(JSON.stringify(await locked.json())).toContain("approval.force_push_locked");
  expect((await read(owner)).forcePush).toEqual({ on: false, instance: false, own: null });
  // Following the server is always allowed.
  expect((await put(owner, { envFilesAsk: null, forcePushAsk: null })).status).toBe(200);
  expect(await read(owner)).toEqual(none);
});

test("a server that allows force pushes: on for every workspace until its administrators turn it off, and back", async () => {
  // The boot switches belong to `startServer`, which this harness doesn't run: set them as it would.
  setForcePushAsk(true);
  setEnvFilesAsk(true);
  const { owner, bia, put, read } = await world();
  const on = { on: true, instance: true, own: null };
  expect(await read(bia)).toEqual({ envFiles: on, forcePush: on });
  expect((await put(bia, { forcePushAsk: false })).status).toBe(403);
  const off = await put(owner, { forcePushAsk: false, envFilesAsk: false });
  expect(off.status).toBe(200);
  expect(await off.json()).toEqual({
    envFiles: { on: false, instance: true, own: false },
    forcePush: { on: false, instance: true, own: false },
  });
  expect((await put(owner, { forcePushAsk: true })).status).toBe(200);
  expect((await read(bia)).forcePush).toEqual({ on: true, instance: true, own: true });
});
