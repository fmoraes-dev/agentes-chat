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

test("a server that unlocks neither: both off, a member sets nothing, nothing can be turned on, off is always allowed", async () => {
  const { owner, bia, put, read } = await world();
  // Everyone reads what the server says; nothing is chosen yet.
  const none = {
    envFiles: { on: false, instance: false, own: null },
    forcePush: { on: false, instance: false, own: null },
  };
  expect(await read(owner)).toEqual(none);
  expect(await read(bia)).toEqual(none);

  expect((await put(bia, { envFilesAsk: true })).status).toBe(403);
  expect((await put(bia, { envFilesAsk: false })).status).toBe(403);
  const stranger = browser(t);
  await signUp(stranger, "stranger@example.com");
  await seedOrg(stranger);
  expect((await put(stranger, { envFilesAsk: true })).status).toBe(403);

  expect((await put(owner, {})).status).toBe(400);
  expect((await put(owner, { envFilesAsk: "yes" })).status).toBe(400);
  // The switch is a boolean: there is no following the server any more.
  expect((await put(owner, { envFilesAsk: null })).status).toBe(400);

  // Locked: turning one on is a 409 with its own code, and nothing was saved by trying.
  const envLocked = await put(owner, { envFilesAsk: true });
  expect(envLocked.status).toBe(409);
  expect(JSON.stringify(await envLocked.json())).toContain("approval.env_files_locked");
  const forceLocked = await put(owner, { forcePushAsk: true });
  expect(forceLocked.status).toBe(409);
  expect(JSON.stringify(await forceLocked.json())).toContain("approval.force_push_locked");
  expect(await read(owner)).toEqual(none);
  // Turning off is always allowed; where nothing was ever chosen it is already off and nothing is stored.
  expect((await put(owner, { envFilesAsk: false, forcePushAsk: false })).status).toBe(200);
  expect(await read(owner)).toEqual(none);
});

test("a server that unlocks both: off until an administrator turns one on, on and off at any time", async () => {
  // The boot switches belong to `startServer`, which this harness doesn't run: set them as it would.
  setForcePushAsk(true);
  setEnvFilesAsk(true);
  const { owner, bia, put, read } = await world();
  // Unlocked is not on: a workspace that never touched a switch is off, as upstream had it.
  const off = { on: false, instance: true, own: null };
  expect(await read(bia)).toEqual({ envFiles: off, forcePush: off });
  expect((await put(bia, { forcePushAsk: true })).status).toBe(403);

  const on = await put(owner, { forcePushAsk: true, envFilesAsk: true });
  expect(on.status).toBe(200);
  expect(await on.json()).toEqual({
    envFiles: { on: true, instance: true, own: true },
    forcePush: { on: true, instance: true, own: true },
  });
  expect((await read(bia)).forcePush.on).toBe(true);
  // And back, then on again: as often as the administrator likes.
  expect(((await (await put(owner, { forcePushAsk: false })).json()) as View).forcePush).toEqual({
    on: false,
    instance: true,
    own: false,
  });
  expect((await read(bia)).envFiles.on).toBe(true);
  expect((await put(owner, { forcePushAsk: true })).status).toBe(200);
  expect((await read(bia)).forcePush).toEqual({ on: true, instance: true, own: true });
});

test("a switch turned off while the server doesn't unlock it is stored, and stays off when it unlocks", async () => {
  setEnvFilesAsk(true);
  const { owner, put, read } = await world();
  expect((await put(owner, { envFilesAsk: true })).status).toBe(200);
  setEnvFilesAsk(false);
  // Turning it off meanwhile is allowed and is stored.
  expect((await put(owner, { envFilesAsk: false })).status).toBe(200);
  expect((await read(owner)).envFiles.own).toBe(false);
  setEnvFilesAsk(true);
  expect((await read(owner)).envFiles).toEqual({ on: false, instance: true, own: false });
});

test("a stored choice comes back with the server's unlock", async () => {
  setEnvFilesAsk(true);
  const { owner, put, read } = await world();
  expect((await put(owner, { envFilesAsk: true })).status).toBe(200);
  setEnvFilesAsk(false);
  expect((await read(owner)).envFiles).toEqual({ on: false, instance: false, own: true });
  setEnvFilesAsk(true);
  expect((await read(owner)).envFiles).toEqual({ on: true, instance: true, own: true });
});
