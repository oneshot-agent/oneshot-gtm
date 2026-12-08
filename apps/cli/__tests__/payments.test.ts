import { afterEach, expect, it, vi } from "vitest";
import { getSharedDb, listPaymentHolds, protectPayments } from "@oneshot-gtm/core";
import { commandPaymentsResolve } from "../src/commands/identities.ts";

vi.mock("../src/output.ts", () => ({ ok: vi.fn() }));

afterEach(() => {
  for (const hold of listPaymentHolds()) getSharedDb().releasePayment(hold.key, hold.claim_token);
});

it("resolves only the claim token supplied by the operator", async () => {
  const agent = protectPayments(
    { personFollowers: vi.fn().mockRejectedValue(new Error("unknown outcome")) },
    "test-wallet",
  );
  await expect(agent.personFollowers()).rejects.toMatchObject({ name: "PaymentHeldError" });
  const hold = listPaymentHolds()[0]!;
  await expect(
    commandPaymentsResolve(hold.key, {
      claimToken: "earlier-claim",
      note: "Confirmed refusal",
    }),
  ).rejects.toThrow("Payment hold changed");
  expect(listPaymentHolds()).toEqual([hold]);
  await commandPaymentsResolve(hold.key, {
    claimToken: hold.claim_token,
    note: "Confirmed refusal",
  });
  expect(listPaymentHolds()).toEqual([]);
});
