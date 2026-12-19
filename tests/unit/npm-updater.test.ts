import { afterEach, describe, expect, it } from "bun:test";

import { compareSemver, updateFromNpm } from "../../src/infra/npm-updater";
import { createSandbox, readMockNpmCalls, type Sandbox, writeMockNpm } from "../helpers/sandbox";

const active: Sandbox[] = [];

function sandbox(): Sandbox {
  const created = createSandbox("ag-cli-unit-updater");
  active.push(created);
  return created;
}

afterEach(() => {
  for (const instance of active.splice(0)) {
    instance.cleanup();
  }
});

describe("compareSemver", () => {
  it("compares major, minor, patch, and prerelease versions", () => {
    expect(compareSemver("0.4.0", "0.3.0")).toBeGreaterThan(0);
    expect(compareSemver("1.0.0", "0.9.9")).toBeGreaterThan(0);
    expect(compareSemver("0.3.1", "0.3.0")).toBeGreaterThan(0);
    expect(compareSemver("0.3.0", "0.3.0")).toBe(0);
    expect(compareSemver("0.3.0", "0.4.0")).toBeLessThan(0);
    expect(compareSemver("0.4.0-alpha.1", "0.4.0")).toBeLessThan(0);
    expect(compareSemver("0.4.0", "0.4.0-beta.2")).toBeGreaterThan(0);
    expect(compareSemver("0.4.0-beta.2", "0.4.0-beta.1")).toBeGreaterThan(0);
  });

  it("handles non-semver strings deterministically", () => {
    expect(compareSemver("invalid", "0.3.0")).toBe(0);
    expect(compareSemver("0.3.0", "invalid")).toBe(0);
  });
});

describe("updateFromNpm", () => {
  it("reports up-to-date without running npm install", async () => {
    const instance = sandbox();
    const npmBin = writeMockNpm(instance, { latestVersion: "0.3.0" });

    const result = await updateFromNpm({
      packageName: "@nocoo/ag",
      currentVersion: "0.3.0",
      env: { ...instance.env, AG_CLI_NPM_BIN: npmBin },
    });

    expect(result).toEqual({
      package: "@nocoo/ag",
      currentVersion: "0.3.0",
      latestVersion: "0.3.0",
      updateAvailable: false,
      updated: false,
      registry: null,
    });
    expect(readMockNpmCalls(instance).map((c) => c.argv[0])).toEqual(["view"]);
  });

  it("checks available update without installing when check is true", async () => {
    const instance = sandbox();
    const npmBin = writeMockNpm(instance, { latestVersion: "0.4.0" });

    const result = await updateFromNpm({
      packageName: "@nocoo/ag",
      currentVersion: "0.3.0",
      check: true,
      registry: "https://mirrors.cloud.tencent.com/npm/",
      env: { ...instance.env, AG_CLI_NPM_BIN: npmBin },
    });

    expect(result).toEqual({
      package: "@nocoo/ag",
      currentVersion: "0.3.0",
      latestVersion: "0.4.0",
      updateAvailable: true,
      updated: false,
      registry: "https://mirrors.cloud.tencent.com/npm/",
    });
    const calls = readMockNpmCalls(instance);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.argv).toEqual([
      "view",
      "@nocoo/ag@latest",
      "version",
      "--registry",
      "https://mirrors.cloud.tencent.com/npm/",
      "--prefer-online",
      "--fetch-retries=0",
      "--fetch-timeout=15000",
    ]);
  });

  it("installs newer versions and honors --force and explicit --version", async () => {
    const instance = sandbox();
    const npmBin = writeMockNpm(instance, {
      latestVersion: "0.4.0",
      viewVersions: { "0.3.0": "0.3.0", "0.2.0": "0.2.0" },
    });

    const upgraded = await updateFromNpm({
      packageName: "@nocoo/ag",
      currentVersion: "0.3.0",
      env: {
        ...instance.env,
        AG_CLI_NPM_BIN: npmBin,
        NPM_CONFIG_REGISTRY: "https://mirrors.cloud.tencent.com/npm/",
      },
    });
    expect(upgraded).toMatchObject({
      latestVersion: "0.4.0",
      updateAvailable: true,
      updated: true,
      registry: "https://mirrors.cloud.tencent.com/npm/",
    });

    const forced = await updateFromNpm({
      packageName: "@nocoo/ag",
      currentVersion: "0.3.0",
      targetVersion: "0.3.0",
      force: true,
      env: { ...instance.env, AG_CLI_NPM_BIN: npmBin },
    });
    expect(forced).toMatchObject({
      latestVersion: "0.3.0",
      updateAvailable: false,
      updated: true,
      registry: null,
    });

    const calls = readMockNpmCalls(instance);
    expect(calls[1]?.argv).toEqual([
      "install",
      "-g",
      "@nocoo/ag@0.4.0",
      "--registry",
      "https://mirrors.cloud.tencent.com/npm/",
      "--prefer-online",
      "--no-fund",
      "--no-audit",
    ]);
    expect(calls[3]?.argv).toEqual([
      "install",
      "-g",
      "@nocoo/ag@0.3.0",
      "--prefer-online",
      "--no-fund",
      "--no-audit",
    ]);
  });

  it("throws actionable runtime_error when npm view, output, binary, or install fails", async () => {
    const missing = sandbox();
    await expect(
      updateFromNpm({
        packageName: "@nocoo/ag",
        currentVersion: "0.3.0",
        env: { ...missing.env, AG_CLI_NPM_BIN: "/nonexistent/mock-npm-bin" },
      }),
    ).rejects.toMatchObject({ kind: "runtime_error" });

    const viewErr = sandbox();
    const viewErrBin = writeMockNpm(viewErr, { viewFail: { code: 1, stderr: "ENOTCONN" } });
    await expect(
      updateFromNpm({
        packageName: "@nocoo/ag",
        currentVersion: "0.3.0",
        env: { ...viewErr.env, AG_CLI_NPM_BIN: viewErrBin },
      }),
    ).rejects.toMatchObject({
      kind: "runtime_error",
      hint: expect.stringContaining("--registry"),
    });

    const emptyOut = sandbox();
    const emptyBin = writeMockNpm(emptyOut, { latestVersion: "" });
    await expect(
      updateFromNpm({
        packageName: "@nocoo/ag",
        currentVersion: "0.3.0",
        env: { ...emptyOut.env, AG_CLI_NPM_BIN: emptyBin },
      }),
    ).rejects.toMatchObject({ kind: "runtime_error" });

    const installErr = sandbox();
    const installErrBin = writeMockNpm(installErr, {
      latestVersion: "0.4.0",
      installFail: { code: 1, stderr: "EACCES" },
    });
    await expect(
      updateFromNpm({
        packageName: "@nocoo/ag",
        currentVersion: "0.3.0",
        env: { ...installErr.env, AG_CLI_NPM_BIN: installErrBin },
      }),
    ).rejects.toMatchObject({ kind: "runtime_error" });
  });
});
