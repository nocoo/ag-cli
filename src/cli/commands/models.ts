import { AgentApiClient } from "../../infra/agentapi-client";
import { resolvePaths } from "../../infra/paths";
import { AgCliError } from "../../types/protocol";
import { emitJson, emitText, renderTable, resolveMode, type StreamLike } from "../format";
import { parseCommandFlags } from "../index";

export async function runModelsCommand(
  args: string[],
  context: { env: Record<string, string | undefined>; stdout: StreamLike },
): Promise<number> {
  const flags = parseCommandFlags(args, { booleans: ["json"], values: [] });
  if (flags.positionals.length !== 0) {
    throw new AgCliError("invalid_usage", "models takes no positional arguments");
  }

  const paths = resolvePaths(context.env);
  const client = await AgentApiClient.connect({
    antigravityDir: paths.antigravityDir,
    agentapiBin: paths.agentapiBin,
    baseEnv: context.env,
  });
  const models = await client.listModels();

  const mode = resolveMode({
    json: flags.flags.has("json"),
    tty: context.stdout.isTTY === true,
    pipedIsJson: true,
  });
  if (mode === "json") {
    emitJson(context.stdout, models);
    return 0;
  }

  if (models.length === 0) {
    emitText(context.stdout, "No models available.");
    return 0;
  }

  emitText(
    context.stdout,
    renderTable(
      ["ID", "LABEL", "QUOTA", "RESET"],
      models.map((model) => [
        model.id,
        model.label,
        model.remainingFraction === null ? "-" : `${Math.round(model.remainingFraction * 100)}%`,
        model.resetTime ?? "-",
      ]),
    ),
  );
  return 0;
}
