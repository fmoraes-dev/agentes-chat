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

// The server's setting only unlocks the switch; the workspace's switch is the gate, off until it is turned on.
for (const [name, unlock, ask, code, column] of [
  ["env files", setEnvFilesAsk, envFilesAsk, "approval.env_files_locked", "envFiles"],
  ["force push", setForcePushAsk, forcePushAsk, "approval.force_push_locked", "forcePush"],
] as const) {
  const input = (on: boolean) => (column === "envFiles" ? { envFilesAsk: on } : { forcePushAsk: on });
  test(`${name}: the server unlocks the switch, the workspace's switch decides, on and off at any time`, async () => {
    f = await setup();
    const [org, owner] = [f.org.id, f.owner.id];
    const view = async () => (await sensitiveOperations(f.db, org))[column];
    // Locked (default): off, whatever is asked, and turning it on is refused with nothing saved.
    expect(await ask(f.db, org)).toBe(false);
    expect(await view()).toEqual({ on: false, instance: false, own: null });
    await expect(setSensitiveOperations(f.db, owner, org, input(true))).rejects.toMatchObject({ code });
    await expect(setSensitiveOperations(f.db, owner, org, input(true))).rejects.toBeInstanceOf(ConflictError);
    expect(await audits()).toEqual([]);
    // Unlocked: still off until an administrator turns it on (never touched = off).
    unlock(true);
    expect(await ask(f.db, org)).toBe(false);
    expect(await view()).toEqual({ on: false, instance: true, own: null });
    expect((await getOrgSettings(f.db, owner, org)).sensitiveOperations[column].on).toBe(false);
    // On, off, on, off: each the next call's answer at once.
    for (const on of [true, false, true, false]) {
      expect((await setSensitiveOperations(f.db, owner, org, input(on)))[column]).toEqual({
        on,
        instance: true,
        own: on,
      });
      expect(await ask(f.db, org)).toBe(on);
    }
    // Stored on, then the server stops unlocking: off and locked, the stored choice kept, back with the unlock.
    await setSensitiveOperations(f.db, owner, org, input(true));
    unlock(false);
    expect(await ask(f.db, org)).toBe(false);
    expect(await view()).toEqual({ on: false, instance: false, own: true });
    // Turning off stays allowed while locked.
    await setSensitiveOperations(f.db, owner, org, input(false));
    expect((await view()).own).toBe(false);
    unlock(true);
    expect(await view()).toEqual({ on: false, instance: true, own: false });
  });

  test(`${name}: a choice stored while unlocked applies again when the server unlocks it`, async () => {
    f = await setup();
    unlock(true);
    await setSensitiveOperations(f.db, f.owner.id, f.org.id, input(true));
    unlock(false);
    expect(await ask(f.db, f.org.id)).toBe(false);
    unlock(true);
    expect(await ask(f.db, f.org.id)).toBe(true);
  });
}

test("only an owner or an administrator sets them; a change is audited with what changed, a repeat is not", async () => {
  f = await setup();
  const [org, owner] = [f.org.id, f.owner.id];
  setForcePushAsk(true);
  setEnvFilesAsk(true);
  const bia = await addMember(f.db, org, "member", "bia");
  await expect(setSensitiveOperations(f.db, bia.id, org, { envFilesAsk: true })).rejects.toBeInstanceOf(ForbiddenError);
  await expect(setSensitiveOperations(f.db, bia.id, org, { envFilesAsk: false })).rejects.toBeInstanceOf(
    ForbiddenError,
  );
  const admin = await addMember(f.db, org, "admin", "ada");
  await setSensitiveOperations(f.db, admin.id, org, { envFilesAsk: true });
  await expect(setSensitiveOperations(f.db, owner, org, {})).rejects.toBeInstanceOf(ValidationError);
  // The same choice again changes nothing and writes nothing; one field named leaves the other alone.
  await setSensitiveOperations(f.db, owner, org, { envFilesAsk: true });
  await setSensitiveOperations(f.db, owner, org, { forcePushAsk: true });
  await setSensitiveOperations(f.db, owner, org, { forcePushAsk: false });
  const now = await sensitiveOperations(f.db, org);
  expect([now.envFiles.own, now.forcePush.own]).toEqual([true, false]);
  const written = await audits();
  expect(written).toHaveLength(3);
  expect(written).toContainEqual({ envFilesAsk: true });
  expect(written).toContainEqual({ forcePushAsk: true });
  expect(written).toContainEqual({ forcePushAsk: false });
});
