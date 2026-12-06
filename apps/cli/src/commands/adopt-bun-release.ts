import { createConnection } from "node:net";
import { join } from "node:path";
import { adoptLedgerBunRelease, BASE_PORT, configDir, portForHome } from "@oneshot-gtm/core";
import { bail, note, ok } from "../output.ts";

export interface AdoptBunReleaseOpts {
  allStopped: boolean;
  /** The workspace's dashboard port; the registered one when omitted. */
  port?: number;
  ledgerPath?: string;
}

function workspacePort(): number {
  try {
    return portForHome(configDir());
  } catch {
    return BASE_PORT;
  }
}

function answers(port: number): Promise<boolean> {
  return new Promise((done) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    const settle = (open: boolean) => {
      socket.destroy();
      done(open);
    };
    socket.setTimeout(1000, () => settle(false));
    socket.once("connect", () => settle(true));
    socket.once("error", () => settle(false));
  });
}

/**
 * The only way the ledger's recorded Bun release is set on an existing ledger
 * or changed. An older build cannot check it, so this waits until nothing has
 * the ledger open.
 */
export async function commandAdoptBunRelease(opts: AdoptBunReleaseOpts): Promise<void> {
  if (!opts.allStopped) {
    bail(
      "Stop every process using this workspace (the dashboard, CLI runs and any older oneshot-gtm build), " +
        "then run again with --all-stopped.",
    );
  }
  const port = opts.port ?? workspacePort();
  if (await answers(port)) {
    bail(`A dashboard is still answering on port ${port} for this workspace; stop it first.`);
  }
  const path = opts.ledgerPath ?? join(configDir(), "ledger.sqlite");
  const result = adoptLedgerBunRelease(path);
  if (!result) {
    note(`ledger: no ledger at ${path} yet; the next run creates one for Bun ${Bun.version}`);
  } else if (result.from === null) {
    ok(
      `ledger upgraded and set up for Bun ${Bun.version}; run every build that uses this workspace on it`,
    );
  } else if (result.from === result.to) {
    ok(`ledger already set up for Bun ${Bun.version}; nothing to change`);
  } else {
    ok(`ledger set up for Bun ${Bun.version}; run every build that uses this workspace on it`);
  }
}
