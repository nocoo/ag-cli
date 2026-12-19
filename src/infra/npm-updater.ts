import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { AgCliError } from "../types/protocol";

const execFileAsync = promisify(execFile);

export interface UpdateOptions {
  packageName: string;
  currentVersion: string;
  check?: boolean;
  force?: boolean;
  targetVersion?: string;
  registry?: string;
  env: Record<string, string | undefined>;
}

export interface UpdateResult {
  package: string;
  currentVersion: string;
  latestVersion: string;
  updateAvailable: boolean;
  updated: boolean;
  registry: string | null;
}

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

function parseSemver(raw: string): ParsedSemver | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/.exec(raw.trim());
  if (!match) {
    return null;
  }
  return {
    major: Number.parseInt(match[1] ?? "0", 10),
    minor: Number.parseInt(match[2] ?? "0", 10),
    patch: Number.parseInt(match[3] ?? "0", 10),
    prerelease: match[4] ? match[4].split(".") : [],
  };
}

function comparePrerelease(a: string[], b: string[]): number {
  if (a.length === 0 && b.length === 0) return 0;
  if (a.length === 0) return 1;
  if (b.length === 0) return -1;
  const max = Math.max(a.length, b.length);
  for (let i = 0; i < max; i++) {
    const left = a[i];
    const right = b[i];
    if (left === undefined) return -1;
    if (right === undefined) return 1;
    if (left === right) continue;
    const leftNum = /^\d+$/.test(left);
    const rightNum = /^\d+$/.test(right);
    if (leftNum && rightNum) {
      return Number.parseInt(left, 10) - Number.parseInt(right, 10);
    }
    if (leftNum) return -1;
    if (rightNum) return 1;
    return left < right ? -1 : 1;
  }
  return 0;
}

export function compareSemver(a: string, b: string): number {
  const left = parseSemver(a);
  const right = parseSemver(b);
  if (left === null || right === null) {
    return 0;
  }
  if (left.major !== right.major) return left.major - right.major;
  if (left.minor !== right.minor) return left.minor - right.minor;
  if (left.patch !== right.patch) return left.patch - right.patch;
  return comparePrerelease(left.prerelease, right.prerelease);
}

function cleanRegistry(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

function buildChildEnv(baseEnv: Record<string, string | undefined>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  const apply = (source: Record<string, string | undefined>): void => {
    for (const [key, value] of Object.entries(source)) {
      if (typeof value === "string") {
        env[key] = value;
      }
    }
  };
  apply(process.env);
  apply(baseEnv);
  return env;
}

async function runNpm(
  npmBin: string,
  args: string[],
  env: Record<string, string | undefined>,
  timeoutMs: number,
  actionLabel: string,
): Promise<string> {
  try {
    const result = await execFileAsync(npmBin, args, {
      env: buildChildEnv(env),
      timeout: timeoutMs,
      maxBuffer: 1024 * 1024,
    });
    return String(result.stdout ?? "").trim();
  } catch (error) {
    const err = error as NodeJS.ErrnoException & { stderr?: string | Buffer };
    const stderr =
      typeof err.stderr === "string"
        ? err.stderr.trim()
        : Buffer.isBuffer(err.stderr)
          ? err.stderr.toString("utf8").trim()
          : "";
    const detail = stderr || err.message || String(error);
    throw new AgCliError("runtime_error", `npm ${actionLabel} failed: ${detail}`, {
      hint: "Pass --registry <mirror-url> (for example https://mirrors.cloud.tencent.com/npm/) or set NPM_CONFIG_REGISTRY.",
      cause: error,
    });
  }
}

export async function updateFromNpm(options: UpdateOptions): Promise<UpdateResult> {
  const npmBin = options.env.AG_CLI_NPM_BIN || "npm";
  const registry =
    cleanRegistry(options.registry) ??
    cleanRegistry(options.env.NPM_CONFIG_REGISTRY) ??
    cleanRegistry(options.env.npm_config_registry);

  const spec = `${options.packageName}@${options.targetVersion ?? "latest"}`;
  const viewArgs = [
    "view",
    spec,
    "version",
    ...(registry === undefined ? [] : ["--registry", registry]),
    "--prefer-online",
    "--fetch-retries=0",
    "--fetch-timeout=15000",
  ];
  const latestVersion = await runNpm(npmBin, viewArgs, options.env, 20000, `view ${spec}`);
  if (latestVersion.length === 0) {
    throw new AgCliError("runtime_error", `npm view ${spec} returned no version`, {
      hint: "Pass --registry <mirror-url> or specify --version <x.y.z>.",
    });
  }

  const updateAvailable =
    options.targetVersion !== undefined
      ? latestVersion !== options.currentVersion
      : compareSemver(latestVersion, options.currentVersion) > 0;

  if (options.check || (!updateAvailable && !options.force)) {
    return {
      package: options.packageName,
      currentVersion: options.currentVersion,
      latestVersion,
      updateAvailable,
      updated: false,
      registry: registry ?? null,
    };
  }

  const installSpec = `${options.packageName}@${latestVersion}`;
  const installArgs = [
    "install",
    "-g",
    installSpec,
    ...(registry === undefined ? [] : ["--registry", registry]),
    "--prefer-online",
    "--no-fund",
    "--no-audit",
  ];
  await runNpm(npmBin, installArgs, options.env, 60000, `install -g ${installSpec}`);

  return {
    package: options.packageName,
    currentVersion: options.currentVersion,
    latestVersion,
    updateAvailable,
    updated: true,
    registry: registry ?? null,
  };
}
