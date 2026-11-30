import { loadConfig } from "../config/index.js";
import { startProjectServer } from "./dev-server.js";

export async function devCommand({ args }) {
  const cwd = process.cwd();
  const config = await loadConfig(cwd);
  const port = args.port ? Number(args.port) : config.dev.port;
  const host = args.host ?? config.dev.host;

  const portal = args["no-portal"] !== true;
  const params = new URLSearchParams();
  if (args.deck) params.set("deck", args.deck);
  if (args.deck && args.grid) params.set("grid", "1");
  const deckPath = args.deck ? `/?${params}` : null;
  const open = args.open ? (deckPath ?? !portal) : false;
  const { baseUrl } = await startProjectServer({ cwd, config, port, host, open, portal });

  console.log(`[lattice] dev server: ${baseUrl}`);
  if (deckPath) {
    console.log(`[lattice] deck "${args.deck}": ${new URL(deckPath, baseUrl).href}`);
    if (args.grid) console.log(`[lattice] grid overlay enabled via grid=1`);
  } else {
    console.log(`[lattice] open a deck with ?deck=<deck-id>; add &grid=1 to inspect its grid overlay`);
  }
}
