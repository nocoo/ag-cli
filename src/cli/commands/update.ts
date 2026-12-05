import { updateFromNpm } from "../../infra/npm-updater";
import { AgCliError } from "../../types/protocol";
import { emitJson, emitText, resolveMode, type StreamLike } from "../format";
import { parseCommandFlags } from "../index";
import { PACKAGE_NAME, PACKAGE_VERSION } from "../version";

const VERSION_SPEC_RE = /^[A-Za-z0-9._-]+$/;

export async function runUpdateCommand(
  args: string[],
  context: { env: Record<string, string | undefined>; stdout: StreamLike },
): Promise<number> {
  const flags = parseCommandFlags(args, {
    booleans: ["check", "force", "json"],
    values: ["registry", "version"],
  });
  if (flags.positionals.length !== 0) {
    throw new AgCliError("invalid_usage", "update takes no positional arguments");
  }

  const registryRaw = flags.values.get("registry");
  let registry: string | undefined;
  if (registryRaw !== undefined) {
    const trimmed = registryRaw.trim();
    if (
      trimmed.length === 0 ||
      (!trimmed.startsWith("http://") && !trimmed.startsWith("https://"))
    ) {
      throw new AgCliError(
        "invalid_usage",
        `--registry expects an http:// or https:// URL, got ${registryRaw}`,
      );
    }
    registry = trimmed;
  }

  const versionRaw = flags.values.get("version");
  let targetVersion: string | undefined;
  if (versionRaw !== undefined) {
    const trimmed = versionRaw.trim();
    if (trimmed.length === 0 || !VERSION_SPEC_RE.test(trimmed)) {
      throw new AgCliError("invalid_usage", `invalid --version ${versionRaw}`);
    }
    targetVersion = trimmed;
  }

  const result = await updateFromNpm({
    packageName: PACKAGE_NAME,
    currentVersion: PACKAGE_VERSION,
    check: flags.flags.has("check"),
    force: flags.flags.has("force"),
    targetVersion,
    registry,
    env: context.env,
  });

  const mode = resolveMode({
    json: flags.flags.has("json"),
    tty: context.stdout.isTTY === true,
    pipedIsJson: true,
  });
  if (mode === "json") {
    emitJson(context.stdout, result);
    return 0;
  }

  if (result.updated) {
    emitText(
      context.stdout,
      `Updated ${result.package}: ${result.currentVersion} -> ${result.latestVersion}`,
    );
  } else if (result.updateAvailable) {
    emitText(
      context.stdout,
      `Update available for ${result.package}: ${result.currentVersion} -> ${result.latestVersion} (run \`ag-cli update\`)`,
    );
  } else {
    emitText(
      context.stdout,
      `${result.package} ${result.currentVersion} is already up to date (latest: ${result.latestVersion})`,
    );
  }
  return 0;
}
