import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

// A member reconnected under another wallet: the invites the first connection
// sent are still that member's connections, so the follow-ups go out from the
// selected connection. A different member never inherits them.
it("a message follows an invite sent by another connection of the same member", async () => {
  const originalHome = process.env["ONESHOT_GTM_HOME"]!;
  const originalWorkspace = process.env["ONESHOT_GTM_WORKSPACE"];
  try {
    vi.resetModules();
    process.env["ONESHOT_GTM_HOME"] = join(originalHome, "sdk");
    process.env["ONESHOT_GTM_WORKSPACE"] = "sdk";
    mkdirSync(process.env["ONESHOT_GTM_HOME"]!, { recursive: true });
    const core = await import("@oneshot-gtm/core");
    const senders = await import("../src/_linkedin-invites.ts");
    const store = core.getLinkedInInboxStore();
    const save = (key: string, workspace: string, id: string, member: string, removed = false) =>
      store.saveAccount({
        key,
        wallet: key.split(":")[0]!,
        workspace,
        account: {
          id,
          status: "connected",
          member_urn: member,
          allowed_actions: ["invite", "reply", "view_profile"],
        } as never,
        sync: null,
        checkedAt: null,
        error: null,
        ...(removed ? { removedAt: "2026-12-07T00:00:00.000Z" } : {}),
      });
    save("old:acct-old", "gtm", "acct-old", "member-a", true);
    save("new:acct-new", "sdk", "acct-new", "member-a");
    save("other:acct-other", "gtm", "acct-other", "member-b");
    core.saveConfig({ ...core.loadConfig(), linkedin: { accountKey: "new:acct-new" } });

    const ledger = core.getLedger();
    const invitedBy = (accountWorkspace: string, accountId: string, n: number) => {
      const prospectId = ledger.upsertProspect({
        name: `Dana ${n}`,
        email: `dana${n}@example.com`,
        linkedin_url: `https://www.linkedin.com/in/dana-${n}`,
        source: "repo-interest",
      });
      ledger.recordLinkedInInviteEvent({
        prospectId,
        playName: "repo-interest",
        stepIndex: 1,
        status: "sent",
        metadata: { invitationId: `inv-${n}`, accountId, accountWorkspace },
      });
      return prospectId;
    };

    const selected = { workspace: "sdk", accountId: "acct-new" };
    expect(
      senders.linkedInFollowUpSenderFor(invitedBy("gtm", "acct-old", 1), "repo-interest"),
    ).toEqual(expect.objectContaining(selected));
    expect(
      senders.linkedInFollowUpSenderFor(invitedBy("sdk", "acct-new", 2), "repo-interest"),
    ).toEqual(expect.objectContaining(selected));
    expect(
      senders.linkedInFollowUpSenderFor(invitedBy("gtm", "acct-other", 3), "repo-interest"),
    ).toBeNull();
    expect(
      senders.linkedInFollowUpSenderFor(invitedBy("gtm", "acct-unknown", 4), "repo-interest"),
    ).toBeNull();
    // Recovery of a past dispatch stays with the connection that sent it.
    expect(senders.linkedInSenderFor(invitedBy("gtm", "acct-old", 5), "repo-interest")).toBeNull();
    expect(
      core.sameLinkedInMember(
        { workspace: "gtm", accountId: "acct-old" },
        { workspace: "sdk", accountId: "acct-new" },
      ),
    ).toBe(true);
  } finally {
    process.env["ONESHOT_GTM_HOME"] = originalHome;
    if (originalWorkspace === undefined) delete process.env["ONESHOT_GTM_WORKSPACE"];
    else process.env["ONESHOT_GTM_WORKSPACE"] = originalWorkspace;
  }
});
