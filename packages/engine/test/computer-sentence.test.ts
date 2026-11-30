import { afterEach, expect, test } from "bun:test";
import { setEnvFilesAsk } from "../src";
import { computerSentence } from "../src/sandbox-tools";

afterEach(() => setEnvFilesAsk(false));

const machine = (): Parameters<typeof computerSentence>[0] => ({
  kind: "machine",
  name: "Ana's Mac",
  os: "darwin",
  managed: false,
  online: true,
  machineId: "m1",
  execAllowed: true,
  system: false,
  protocol: 99,
  paused: null,
  folders: [],
  maintenance: null,
});

test("what an agent reads about a connected computer names agentes.chat, never the runner", () => {
  const words = computerSentence(machine());
  expect(words).toContain("as the user agentes.chat runs as there");
  expect(words).not.toMatch(/runner/i);
});

test("what an agent is told about an env file follows ENV_FILES_ASK", () => {
  expect(computerSentence(machine())).toContain("tokens, keys or .env files");
  setEnvFilesAsk(true);
  expect(computerSentence(machine())).toContain("A `.env` file asks a person every time");
  expect(computerSentence(machine())).not.toContain("keys or .env files");
});
