import { afterEach, expect, test } from "bun:test";
import { eq, schema } from "@agenteschat/db";
import {
  ConflictError,
  envFilesAsk,
  ForbiddenError,
  forcePushAsk,
  getOrgSettings,
  sensitiveOperations,
  setEnvFilesAsk,
  setForcePushAsk,
  setSensitiveOperations,
  ValidationError,
} from "../src";
import { addMember, type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => {
  setEnvFilesAsk(false);
  setForcePushAsk(false);
  await f?.close();
});

const audits = async () =>
  (
    await f.db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "organization.sensitive_operations"))
  ).map((a) => a.details);

test("a workspace with no choice follows the server; its own choice wins over an env file's setting both ways", async () => {
  f = await setup();
  const [org, owner] = [f.org.id, f.owner.id];
  // Nothing saved: what the server says, and the settings page says the same.
  for (const server of [false, true]) {
    setEnvFilesAsk(server);
    expect(await envFilesAsk(f.db, org)).toBe(server);
    expect((await getOrgSettings(f.db, owner, org)).sensitiveOperations.envFiles).toEqual({
      on: server,
      instance: server,
      own: null,
    });
  }
  setEnvFilesAsk(false);
  expect((await setSensitiveOperations(f.db, owner, org, { envFilesAsk: true })).envFiles).toEqual({
    on: true,
    instance: false,
    own: true,
  });
  expect(await envFilesAsk(f.db, org)).toBe(true);
  setEnvFilesAsk(true);
  await setSensitiveOperations(f.db, owner, org, { envFilesAsk: false });
  expect(await envFilesAsk(f.db, org)).toBe(false);
  // Back to following the server.
  await setSensitiveOperations(f.db, owner, org, { envFilesAsk: null });
  expect(await envFilesAsk(f.db, org)).toBe(true);
  setEnvFilesAsk(false);
  expect(await envFilesAsk(f.db, org)).toBe(false);
});

test("the server's force push setting is a ceiling: a workspace may turn it off, never on past a server that refuses", async () => {
  f = await setup();
  const [org, owner] = [f.org.id, f.owner.id];
  // The server refuses: off, locked, and the workspace can't turn it on.
  expect(await forcePushAsk(f.db, org)).toBe(false);
  expect((await sensitiveOperations(f.db, org)).forcePush).toEqual({ on: false, instance: false, own: null });
  await expect(setSensitiveOperations(f.db, owner, org, { forcePushAsk: true })).rejects.toMatchObject({
    code: "approval.force_push_locked",
  });
  await expect(setSensitiveOperations(f.db, owner, org, { forcePushAsk: true })).rejects.toBeInstanceOf(ConflictError);
  expect(await audits()).toEqual([]);
  // The server allows it: on for everyone until a workspace turns it off.
  setForcePushAsk(true);
  expect(await forcePushAsk(f.db, org)).toBe(true);
  expect((await setSensitiveOperations(f.db, owner, org, { forcePushAsk: false })).forcePush).toEqual({
    on: false,
    instance: true,
    own: false,
  });
  expect(await forcePushAsk(f.db, org)).toBe(false);
  expect((await setSensitiveOperations(f.db, owner, org, { forcePushAsk: true })).forcePush.on).toBe(true);
  // A choice saved while the server allowed it never outlives the server's refusal.
  setForcePushAsk(false);
  expect(await forcePushAsk(f.db, org)).toBe(false);
  expect((await sensitiveOperations(f.db, org)).forcePush).toEqual({ on: false, instance: false, own: true });
  // A null may always be saved: it only follows the server.
  await setSensitiveOperations(f.db, owner, org, { forcePushAsk: null });
  expect((await sensitiveOperations(f.db, org)).forcePush.own).toBeNull();
});

test("only an owner or an administrator sets them; a change is audited with what changed, a repeat is not", async () => {
  f = await setup();
  const [org, owner] = [f.org.id, f.owner.id];
  setForcePushAsk(true);
  const bia = await addMember(f.db, org, "member", "bia");
  await expect(setSensitiveOperations(f.db, bia.id, org, { envFilesAsk: true })).rejects.toBeInstanceOf(ForbiddenError);
  const admin = await addMember(f.db, org, "admin", "ada");
  await setSensitiveOperations(f.db, admin.id, org, { envFilesAsk: true });
  await expect(setSensitiveOperations(f.db, owner, org, {})).rejects.toBeInstanceOf(ValidationError);
  // The same choice again changes nothing and writes nothing; one field named leaves the other alone.
  await setSensitiveOperations(f.db, owner, org, { envFilesAsk: true });
  await setSensitiveOperations(f.db, owner, org, { forcePushAsk: false });
  const now = await sensitiveOperations(f.db, org);
  expect([now.envFiles.own, now.forcePush.own]).toEqual([true, false]);
  const written = await audits();
  expect(written).toHaveLength(2);
  expect(written).toContainEqual({ envFilesAsk: true });
  expect(written).toContainEqual({ forcePushAsk: false });
});
