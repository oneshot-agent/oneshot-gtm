import {
  linkedInError,
  linkedInSdk,
  withSendFence,
  type LinkedInOperation,
  type SendClaimTicket,
} from "./index.ts";

// Separate process: config and credentials bind once to the account's originating workspace.
try {
  const { sendClaim, ...operation } = (await Bun.stdin.json()) as LinkedInOperation & {
    sendClaim?: SendClaimTicket;
  };
  // A fenced send asks its claim here, in the process that submits it.
  const run = () => linkedInSdk(operation as LinkedInOperation);
  const result = sendClaim ? await withSendFence(sendClaim, run) : await run();
  process.stdout.write(JSON.stringify({ result }));
} catch (e) {
  const error = linkedInError(e);
  process.stdout.write(JSON.stringify({ ...error, error: error.message }));
  process.exitCode = 1;
}
