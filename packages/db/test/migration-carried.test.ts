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
// then as 0393_sensitive_operations (v0.1.25 build), then as 0397_sensitive_operations (v0.1.26 build), then as
// 0407_sensitive_operations (v0.1.29 build), then as 0469_sensitive_operations (v0.1.31 build); v0.1.33 gives 0469
// to upstream's own, so ours moves to the tail, 0479.
// The old 0469 row stays recorded in a database the v0.1.31 build migrated. This proves both ways a database reaches
// this build.
const OLD_TAG = "0469_sensitive_operations";
const OLD_WHEN = 1797465831341;
// The v0.1.31 build's file is byte-identical to today's 0479, so its hash is the committed file's.
const OLD_SQL = readFileSync(join(migrationsFolder, "0479_sensitive_operations.sql"), "utf8");
const OLD_HASH = "ade1e0586293bcc89e67a7ebddd3c4eb3fa4cfa562a88be8328a3027f98a3091";
/** The repair a database migrated by the v0.1.31 build needs once, before the first boot of this one (REPORT.md). */
const REPAIR = `delete from drizzle.__drizzle_migrations where created_at = ${OLD_WHEN} and hash = '${OLD_HASH}'`;
const columns = `select column_name from information_schema.columns
  where table_name = 'organization_settings' and column_name in ('env_files_ask', 'force_push_ask') order by 1`;

/** The v0.1.31 build's migrations: upstream's up to 0468 (frozen, the same files) and then the old fork migration. */
function oldBuildFolder() {
  const dir = mkdtempSync(join(tmpdir(), "mig-0131-"));
  const journal = JSON.parse(readFileSync(join(migrationsFolder, "meta/_journal.json"), "utf8")) as {
    entries: { idx: number; tag: string; when: number }[];
  };
  const entries = journal.entries.slice(
    0,
    journal.entries.findIndex((e) => e.tag === "0469_agent_share_office"),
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
    expect(known.at(-1)?.tag).toBe("0479_sensitive_operations");
    expect((await pg.query(columns)).rows).toEqual([
      { column_name: "env_files_ask" },
      { column_name: "force_push_ask" },
    ]);
  } finally {
    await pg.close();
  }
}, 180_000);

test("a database migrated by the v0.1.31 build is refused until repaired, then upgrades, our columns already there", async () => {
  const old = oldBuildFolder();
  const pg = new PGlite({ extensions: { vector } });
  const db = drizzle(pg);
  try {
    await migrateInSteps(db, old);
    expect(knownMigrations(old).at(-1)?.hash).toBe(OLD_HASH);
    expect((await pg.query(columns)).rows).toHaveLength(2);

    // Unrepaired: the boot guard stops it before anything runs, the old row holds a position upstream's 0469 now has.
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
    // Upstream's 0469-0478 ran, and what they add is there.
    const tags = ["0469_agent_share_office", "0478_captcha_recovery"];
    expect(tags.every((t) => known.some((k) => k.tag === t))).toBe(true);
    const upstream = await pg.query(`select 1 from information_schema.columns
      where (table_name = 'agents' and column_name = 'share_office')
         or (table_name = 'captcha_attempts' and column_name = 'challenge_fingerprint')`);
    expect(upstream.rows).toHaveLength(2);
    expect((await pg.query(columns)).rows).toHaveLength(2);
  } finally {
    await pg.close();
    rmSync(old, { recursive: true, force: true });
  }
}, 240_000);
