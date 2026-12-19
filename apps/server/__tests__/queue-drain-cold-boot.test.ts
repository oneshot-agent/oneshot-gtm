import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Database } from "bun:sqlite";
import { configDir, getLedger, loadConfig, saveConfig } from "@oneshot-gtm/core";

// A CLI drain and the dashboard on one ledger. The drain is the production
// `drainQueue` in its own process, through its play to the Smartlead send; the
// dashboard is the production boot sweep and Send route in this one. Only
// `fetch` is replaced, in both: Smartlead's answer to the drain is held, and
// every request either process submits to it is written to one file.

const { drainQueueRoute, sendDraftRoute } = await import("../src/api/queue.ts");

const PLAY = "stack-consolidation";
const TO = "ada@example.com";
const SMARTLEAD_SEND = "/send-email/initiate";
/** What the model returns for the drain's draft: clean under every lint. */
const DRAFTED = {
  subject: "quick question",
  body: "Hi Ada,\n\nSaw the Acme repo wiring up playwright. We build tools for planning work and I think it could save your team an hour a week.\n\nWorth a look?\n\nJane",
};

// `drainQueue` as `find drain` runs it. Its Smartlead request is recorded, then
// left without an answer until the `release` file appears.
const drain = `import { drainQueue } from "@oneshot-gtm/find";
  const fs = require("node:fs");
  const [play, submissions, release, drafted] = process.argv.slice(1);
  globalThis.fetch = async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes(${JSON.stringify(SMARTLEAD_SEND)})) {
      fs.appendFileSync(submissions, "drain " + JSON.parse(String(init.body)).to + "\\n");
      const deadline = Date.now() + 25_000;
      while (!fs.existsSync(release) && Date.now() < deadline) await Bun.sleep(10);
      return Response.json({ data: { message_id: "drain-message" } });
    }
    if (url.endsWith("/chat/completions"))
      return Response.json({
        choices: [{ message: { role: "assistant", content: drafted }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      });
    return Response.json({ error: "offline" }, { status: 503 });
  };
  console.log(JSON.stringify(await drainQueue({ playName: play, dryRun: false })));
  process.exit(0);`;

const ledger = getLedger();
let submissions: string;
let release: string;
let serial = 0;
let child: ReturnType<typeof Bun.spawn> | null = null;

const submitted = (): string[] =>
  existsSync(submissions) ? readFileSync(submissions, "utf8").split("\n").filter(Boolean) : [];

function until(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 30_000;
  return new Promise((resolve, reject) => {
    const poll = () => {
      if (check()) return resolve();
      if (Date.now() > deadline) return reject(new Error(`timed out waiting for ${what}`));
      setTimeout(poll, 10);
    };
    poll();
  });
}

beforeEach(() => {
  serial++;
  submissions = join(configDir(), `smartlead-submissions-${serial}`);
  release = join(configDir(), `smartlead-release-${serial}`);
  vi.stubEnv("SMARTLEAD_API_KEY", "sl-test-key");
  vi.stubEnv("LLM_PROXY_API_KEY", "llm-test-key");
  // No OneShot wallet: enrichment fails closed without a request, as offline.
  for (const key of ["AGENT_PRIVATE_KEY", "CDP_API_KEY_ID", "CDP_API_KEY_SECRET"])
    vi.stubEnv(key, "");
  saveConfig({
    ...loadConfig(),
    founderName: "Jane Doe",
    productOneLiner: "Tools for planning work.",
    llmProvider: "proxy",
    llmBaseUrl: "http://127.0.0.1:9",
    llmModel: "test-model",
    emailIdentities: [
      {
        id: "smartlead:jane@acme.com",
        provider: "smartlead",
        label: "Jane",
        address: "jane@acme.com",
        maxPerDay: 50,
        warmup: null,
      },
    ],
  });
  // The dashboard's transport: Smartlead answers a Send click's request at once.
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!url.includes(SMARTLEAD_SEND))
        return Response.json({ error: "offline" }, { status: 503 });
      appendFileSync(submissions, `dashboard ${JSON.parse(String(init?.body)).to}\n`);
      return Response.json({ data: { message_id: "dashboard-message" } });
    }),
  );
});
afterEach(async () => {
  writeFileSync(release, "");
  child?.kill("SIGKILL");
  await child?.exited;
  child = null;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it("a dashboard booted while a drain's Smartlead send is out leaves its marker, and a Send click submits nothing beside it", async () => {
  const id = ledger.enqueueTarget({
    playName: PLAY,
    channel: "email",
    dedupeKey: `cold-boot-${serial}`,
    source: "manual",
    payload: {
      name: "Ada Lovelace",
      email: TO,
      company: "Acme",
      title: "CTO",
      vendorStack: "playwright",
      yourEdge: "one tool",
    },
  })!;
  // A reviewed, clean draft: all a Send click needs to send an approved row.
  ledger.setQueueDraft({
    id,
    draft: { ...DRAFTED, flags: [], sent: false, receiptIds: [], dryRun: true },
  });
  ledger.setQueueStatus({ id, status: "approved", member: "owner@example.com" });

  child = Bun.spawn(
    [process.execPath, "-e", drain, PLAY, submissions, release, JSON.stringify(DRAFTED)],
    { env: process.env, stdout: "pipe", stderr: "inherit" },
  );
  const printed = new Response(child.stdout as ReadableStream).text();
  await until(() => submitted().length > 0, "the drain's Smartlead request");

  // The drain's own claim, as its process recorded it.
  const marker = ledger.getQueueRow(id)!.send_started_at;
  expect(marker).not.toBeNull();
  const raw = new Database(join(configDir(), "ledger.sqlite"), { readonly: true });
  try {
    expect(
      raw.query("SELECT marker, pid FROM queue_send_owners WHERE queue_id = ?").get(id),
    ).toEqual({ marker, pid: child.pid });
  } finally {
    raw.close();
  }

  // The dashboard's cold boot, with the arguments bin.ts gives the sweep, then a Send click.
  const swept = ledger
    .sweepStaleQueueSends({ now: new Date(), maxAgeMs: 0 })
    .filter((s) => s.id === id)
    .map((s) => s.startedAt);
  const afterBoot = ledger.getQueueRow(id)!.send_started_at;
  const click = await sendDraftRoute(
    new Request(`http://127.0.0.1:3030/api/queue/${id}/send-draft`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ confirmStale: true }),
    }),
    { id: String(id) },
  );
  const clicked = {
    status: click.status,
    error: ((await click.json()) as { error?: string }).error,
  };
  const whileHeld = submitted();

  // Smartlead answers the drain.
  writeFileSync(release, "");
  const outcome = JSON.parse(await printed) as { sent: number; errors: unknown[] };
  expect(await child.exited).toBe(0);

  expect({ swept, afterBoot, clicked, whileHeld, submitted: submitted() }).toEqual({
    swept: [],
    afterBoot: marker,
    clicked: {
      status: 409,
      error: "already sending — wait for the in-flight send to complete",
    },
    whileHeld: [`drain ${TO}`],
    submitted: [`drain ${TO}`],
  });
  expect(outcome).toMatchObject({ drained: 1, sent: 1, errors: [] });
  const sent = ledger.getQueueRow(id)!;
  expect(sent).toMatchObject({ status: "sent", send_started_at: null });
  expect(JSON.parse(sent.last_draft_json!)).toMatchObject({ sent: true, subject: DRAFTED.subject });
  expect(ledger.sweepStaleQueueSends({ now: new Date(), maxAgeMs: 0 })).toEqual([]);
}, 60_000);

it("reports approved rows skipped for missing SMTP credentials as deferred, not drained", async () => {
  const config = loadConfig();
  const identity = { ...config.emailIdentities![0]!, sendVia: "smtp" as const };
  saveConfig({ ...config, emailIdentities: [identity] });
  ledger.mailboxes.setState(`health:${identity.id}`, {
    address: identity.address,
    status: "credentials_missing",
  });
  const email = "held@example.com";
  const id = ledger.enqueueTarget({
    playName: PLAY,
    dedupeKey: email,
    source: "manual",
    payload: { email },
  })!;
  ledger.setQueueStatus({ id, status: "approved" });
  const response = await drainQueueRoute(
    new Request("http://localhost/api/queue/drain", {
      method: "POST",
      body: JSON.stringify({ playName: PLAY }),
    }),
  );
  expect(await response.json()).toMatchObject({ drained: 0, sent: 0, deferred: 1, errors: [] });
  expect(ledger.getQueueRow(id)?.status).toBe("approved");
});
