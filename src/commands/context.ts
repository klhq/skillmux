import { usageError } from "../arg-errors";
import {
  addContext,
  getCurrentContext,
  listContexts,
  removeContext,
  useContext,
  type ResolvedContext,
} from "../context";
import {
  emitSuccess,
  renderTable,
  renderContextBanner,
  unknownSubcommandError,
} from "../output";

export async function handleContextCommand(
  sub: string,
  args: string[],
  ctx: { context: ResolvedContext; isJson: boolean },
) {
  if (sub === "list") {
    const contexts = await listContexts();
    emitSuccess({ isJson: ctx.isJson, context: ctx.context }, contexts, () => {
      renderContextBanner(ctx.context);
      renderTable(
        [
          { key: "name", header: "NAME" },
          { key: "server", header: "SERVER" },
          { key: "token_env", header: "TOKEN_ENV" },
          { key: "allow_insecure", header: "INSECURE" },
          { key: "isDefault", header: "DEFAULT" },
        ],
        contexts.map((c) => ({
          ...c,
          token_env: c.token_env ?? "-",
          allow_insecure: c.allow_insecure ? "yes" : "",
          isDefault: c.isDefault ? "*" : "",
        })),
      );
    });
    return;
  }

  if (sub === "current") {
    const current = await getCurrentContext();
    emitSuccess({ isJson: ctx.isJson, context: ctx.context }, current, () => {
      renderContextBanner(ctx.context);
      console.log(`Current context: ${current.name} (${current.server})`);
    });
    return;
  }

  if (sub === "add") {
    const name = args[0];
    let server: string | undefined;
    let tokenEnv: string | undefined;
    let allowInsecure = false;
    for (let i = 1; i < args.length; i++) {
      if (args[i] === "--server") server = args[++i];
      else if (args[i] === "--token-env") tokenEnv = args[++i];
      else if (args[i] === "--allow-insecure") allowInsecure = true;
    }
    if (!name || !server) {
      throw usageError(
        !name ? "missing <name> argument" : "missing required option --server <url>",
        "usage: skillmux context add <name> --server <url> [--token-env <env_name>] [--allow-insecure]",
      );
    }
    await addContext(name, { server, token_env: tokenEnv, ...(allowInsecure ? { allow_insecure: true } : {}) });
    emitSuccess(
      { isJson: ctx.isJson, context: ctx.context },
      { name, server, token_env: tokenEnv, ...(allowInsecure ? { allow_insecure: true } : {}) },
      () => {
        console.log(`Added context "${name}" -> ${server}`);
      },
    );
    return;
  }

  if (sub === "use") {
    const name = args[0];
    if (!name) throw usageError("missing <name> argument", "usage: skillmux context use <name>");
    await useContext(name);
    emitSuccess(
      { isJson: ctx.isJson, context: ctx.context },
      { default_context: name },
      () => {
        console.log(`Switched default context to "${name}"`);
      },
    );
    return;
  }

  if (sub === "remove") {
    const name = args[0];
    if (!name) throw usageError("missing <name> argument", "usage: skillmux context remove <name>");
    await removeContext(name);
    emitSuccess(
      { isJson: ctx.isJson, context: ctx.context },
      { removed: name },
      () => {
        console.log(`Removed context "${name}"`);
      },
    );
    return;
  }

  throw unknownSubcommandError("context", sub, ["add", "list", "current", "use", "remove"]);
}
