// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { MailboxConnections } from "../src/components/MailboxInbox.tsx";
import { api } from "../src/api/client.ts";
import type { MailboxHealthView } from "@oneshot-gtm/shared-types";

const mailbox: MailboxHealthView = {
  identityId: "smartlead:me@example.com",
  address: "me@example.com",
  status: "credentials_missing",
  prefill: {
    imapHost: "imap.example.com",
    imapPort: 143,
    smtpHost: "smtp.example.com",
    smtpPort: 465,
  },
  messages: 0,
  lastSyncAt: null,
  backfillRemaining: false,
  error: null,
};

it("opens the missing mailbox with editable server defaults and accepts one app password", async () => {
  const connect = vi.spyOn(api, "mailboxConnect").mockResolvedValue({ ok: true });
  const host = document.createElement("div");
  const root = createRoot(host);
  const client = new QueryClient();
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <MailboxConnections
            mailboxes={[mailbox]}
            editing={mailbox.identityId}
            setEditing={vi.fn()}
          />
        </QueryClientProvider>,
      ),
    );
    expect(host.querySelector("details")?.open).toBe(true);
    expect(host.textContent).toContain("credentials missing");
    const passwords = host.querySelectorAll<HTMLInputElement>('input[type="password"]');
    expect([...passwords].map((input) => input.value)).toEqual(["", ""]);
    expect(passwords[1]?.required).toBe(false);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        passwords[0],
        "local",
      );
      passwords[0]!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => host.querySelector("form")!.requestSubmit());
    const auth = { user: mailbox.address, pass: "local" };
    expect(connect).toHaveBeenCalledWith({
      identityId: mailbox.identityId,
      address: mailbox.address,
      imap: { host: "imap.example.com", port: 143, secure: false, ...auth },
      smtp: { host: "smtp.example.com", port: 465, secure: true, ...auth },
    });
  } finally {
    await act(async () => root.unmount());
    client.clear();
    connect.mockRestore();
  }
});
