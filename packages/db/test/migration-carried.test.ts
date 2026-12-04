import { expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { drizzle } from "drizzle-orm/pglite";
import { migrateInSteps, migrationsFolder } from "../src/client";
import { assertMigrationsMatch, knownMigrations, MigrationMismatchError } from "../src/migration-guard";

// The fork's own migration (env_files_ask, force_push_ask) first shipped as 0372_sensitive_operations (v0.1.19 build),
// then as 0393_sensitive_operations (v0.1.25 build); v0.1.26 gives 0393 to upstream's own, so ours is 0397. The old
// 0393 row stays recorded in a database the v0.1.25 build migrated. This proves both ways a database reaches this build.
const OLD_TAG = "0393_sensitive_operations";
const OLD_WHEN = 1796394619115;
// The v0.1.25 build's file is byte-identical to today's 0397, so its hash is the committed file's.
const OLD_SQL = readFileSync(join(migrationsFolder, "0397_sensitive_operations.sql"), "utf8");
const OLD_HASH = "ade1e0586293bcc89e67a7ebddd3c4eb3fa4cfa562a88be8328a3027f98a3091";
/** The repair a database migrated by the v0.1.25 build needs once, before the first boot of this one (REPORT.md). */
const REPAIR = `delete from drizzle.__drizzle_migrations where created_at = ${OLD_WHEN} and hash = '${OLD_HASH}'`;
const columns = `select column_name from information_schema.columns
  where table_name = 'organization_settings' and column_name in ('env_files_ask', 'force_push_ask') order by 1`;

/** The v0.1.25 build's migrations: upstream's up to 0392 (frozen, the same files) and then the old fork migration. */
function oldBuildFolder() {
  const dir = mkdtempSync(join(tmpdir(), "mig-0125-"));
  const journal = JSON.parse(readFileSync(join(migrationsFolder, "meta/_journal.json"), "utf8")) as {
    entries: { idx: number; tag: string; when: number }[];
  };
  const entries = journal.entries.slice(
    0,
    journal.entries.findIndex((e) => e.tag === "0393_account_signed_in_at"),
  );
  mkdirSync(join(dir, "meta"));
  for (const e of entries) cpSync(join(migrationsFolder, `${e.tag}.sql`), join(dir, `${e.tag}.sql`));
  writeFileSync(join(dir, `${OLD_TAG}.sql`), OLD_SQL);
  entries.push({ idx: entries.length, tag: OLD_TAG, when: OLD_WHEN, version: "7", breakpoints: true } as never);
  writeFileSync(join(dir, "meta/_journal.json"), JSON.stringify({ ...journal, entries }));
  return dir;
}

test("a fresh database runs every migration, the fork's last, once", async () => {
  const pg = new PGlite({ extensions: { vector } });
  try {
    await migrateInSteps(drizzle(pg), migrationsFolder);
    await assertMigrationsMatch(drizzle(pg) as never, migrationsFolder);
    const known = knownMigrations(migrationsFolder);
    expect(known.at(-1)?.tag).toBe("0397_sensitive_operations");
    expect((await pg.query(columns)).rows).toEqual([
      { column_name: "env_files_ask" },
      { column_name: "force_push_ask" },
    ]);
  } finally {
    await pg.close();
  }
}, 180_000);

test("a database migrated by the v0.1.25 build is refused until repaired, then upgrades, our columns already there", async () => {
  const old = oldBuildFolder();
  const pg = new PGlite({ extensions: { vector } });
  const db = drizzle(pg);
  try {
    await migrateInSteps(db, old);
    expect(knownMigrations(old).at(-1)?.hash).toBe(OLD_HASH);
    expect((await pg.query(columns)).rows).toHaveLength(2);

    // Unrepaired: the boot guard stops it before anything runs, the old row holds a position upstream's 0393 now has.
    const refused = await assertMigrationsMatch(db as never, migrationsFolder).catch((e) => e);
    expect(refused).toBeInstanceOf(MigrationMismatchError);

    await pg.exec(REPAIR);
    expect(
      (await pg.query("select 1 from drizzle.__drizzle_migrations where created_at = $1", [OLD_WHEN])).rows,
    ).toHaveLength(0);
    await assertMigrationsMatch(db as never, migrationsFolder);
    await migrateInSteps(db, migrationsFolder);
    await assertMigrationsMatch(db as never, migrationsFolder);

    const known = knownMigrations(migrationsFolder);
    const applied = (await pg.query<{ n: number }>("select count(*)::int as n from drizzle.__drizzle_migrations"))
      .rows[0];
    expect(applied?.n).toBe(known.length);
    // Upstream's 0393-0396 ran, and their columns are there.
    const tags = [
      "0393_account_signed_in_at",
      "0394_account_signed_out_reason",
      "0395_provisioning_reason_capacity",
      "0396_task_after",
    ];
    expect(tags.every((t) => known.some((k) => k.tag === t))).toBe(true);
    const upstream = await pg.query(`select 1 from information_schema.columns
      where (table_name = 'machine_accounts' and column_name = 'signed_in_at')
         or (table_name = 'issues' and column_name = 'after_issue_id')`);
    expect(upstream.rows).toHaveLength(2);
    expect((await pg.query(columns)).rows).toHaveLength(2);
  } finally {
    await pg.close();
    rmSync(old, { recursive: true, force: true });
  }
}, 240_000);
