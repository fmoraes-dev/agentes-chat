import { expect, test } from "bun:test";
import { claudePermissionSettings } from "../../runner/mcp";

// Env files left the deny rules for `ask` rules (they reach the server, which refuses or asks by the workspace's
// switch). A mode with Claude Code's own file tools that carried neither would read `.env` unasked.
test("the modes that edit files name the env files in its deny or ask rules", () => {
  for (const mode of ["work", "files"] as const) {
    const { permissions } = claudePermissionSettings(mode) as { permissions: { deny?: string[]; ask?: string[] } };
    const rules = [...(permissions.deny ?? []), ...(permissions.ask ?? [])];
    expect({ mode, covered: rules.includes("Read(**/.env)") }).toEqual({ mode, covered: true });
  }
});
