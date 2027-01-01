import { afterEach, expect, it } from "bun:test";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { runCli } from "../../src/cli/index";
import { StateStore } from "../../src/infra/state-store";
import { createSandbox, initSummariesDb } from "../helpers/sandbox";

const box = createSandbox("official-sidecar-send");
afterEach(() => box.cleanup());
const id = "3e3e3e3e-3e3e-43e3-83e3-3e3e3e3e3e3e";

it("sends through the official binary with the App environment and no hub", async () => {
  initSummariesDb(box).close();
  const store = StateStore.open(join(box.agCliHome, "state.db"), { create: true });
  store.registerConversation(id, { name: "target" });
  store.close();
  const log = join(box.root, "invocation.json");
  writeFileSync(
    box.agentapiBin,
    `#!/usr/bin/env node
const { ANTIGRAVITY_SOURCE_METADATA, ANTIGRAVITY_LS_ADDRESS } = process.env;
require('fs').writeFileSync(${JSON.stringify(log)}, JSON.stringify({
  args: process.argv.slice(2),
  env: { ANTIGRAVITY_SOURCE_METADATA, ANTIGRAVITY_LS_ADDRESS }
}));
console.log(JSON.stringify({response:{sendMessage:{recipientId:${JSON.stringify(id)},stepIndex:4}}}));
`,
  );
  chmodSync(box.agentapiBin, 0o755);
  const output = () => ({
    chunks: [] as string[],
    write(s: string) {
      this.chunks.push(s);
      return true;
    },
  });
  const env = {
    PATH: process.env.PATH,
    ...box.env,
    ANTIGRAVITY_EXECUTABLE_DATA_DIR: "/app-sidecar",
    ANTIGRAVITY_SOURCE_METADATA: "official-metadata",
    ANTIGRAVITY_LS_ADDRESS: "app-address",
  };
  const ctx = { env, stdout: output(), stderr: output() };
  expect(await runCli(["send", "--as-user", "--model", " model ", "target", "hello"], ctx)).toBe(0);
  const call = JSON.parse(readFileSync(log, "utf8"));
  expect(call.args).toEqual([
    "send-message",
    "--as-user",
    "--model",
    "model",
    "--",
    id,
    expect.stringContaining("hello"),
  ]);
  expect(call.env.ANTIGRAVITY_SOURCE_METADATA).toBe("official-metadata");
  expect(call.env.ANTIGRAVITY_LS_ADDRESS).toBe("app-address");
  expect(ctx.stdout.chunks.join("")).not.toContain("official-metadata");
  expect(ctx.stderr.chunks.join("")).not.toContain("official-metadata");
  expect(
    await runCli(["send", "--as-user", "--model", " ", "target", "hello"], {
      env,
      stdout: output(),
      stderr: output(),
    }),
  ).toBe(2);
  expect(
    await runCli(["send", "--as-user", "unknown", "hello"], {
      env,
      stdout: output(),
      stderr: output(),
    }),
  ).toBe(1);
  expect(
    await runCli(["send", "target", "hello"], { env, stdout: output(), stderr: output() }),
  ).toBe(4);
  writeFileSync(
    box.agentapiBin,
    `#!/usr/bin/env node\nrequire('fs').appendFileSync(${JSON.stringify(log)}, ${JSON.stringify("attempt\n")}); console.error("fake-secret-stderr"); console.log("fake-secret-stdout"); process.exit(1);\n`,
  );
  writeFileSync(log, "");
  const denied = { env, stdout: output(), stderr: output() };
  expect(await runCli(["send", "--as-user", "target", "denied"], denied)).toBe(1);
  expect(denied.stderr.chunks.join("") + denied.stdout.chunks.join("")).not.toContain(
    "fake-secret",
  );
  expect(readFileSync(log, "utf8")).toBe("attempt\n");
  writeFileSync(
    box.agentapiBin,
    '#!/usr/bin/env node\nconsole.log(JSON.stringify({response:{sendMessage:{recipientId:"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"}}}));\n',
  );
  expect(
    await runCli(["send", "--as-user", "target", "wrong receipt"], {
      env,
      stdout: output(),
      stderr: output(),
    }),
  ).toBe(1);
  writeFileSync(box.agentapiBin, '#!/usr/bin/env node\nconsole.log("fake-secret-nonjson");\n');
  const invalid = { env, stdout: output(), stderr: output() };
  expect(await runCli(["send", "--as-user", "target", "bad receipt"], invalid)).toBe(1);
  expect(invalid.stderr.chunks.join("") + invalid.stdout.chunks.join("")).not.toContain(
    "fake-secret",
  );
  const terminalEnv = { ...env, ANTIGRAVITY_EXECUTABLE_DATA_DIR: "" };
  expect(
    await runCli(["send", "--as-user", "target", "hello"], {
      env: terminalEnv,
      stdout: output(),
      stderr: output(),
    }),
  ).toBe(4);
});
