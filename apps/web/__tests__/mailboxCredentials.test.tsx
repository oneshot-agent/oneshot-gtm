import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { MailboxHealthView } from "@oneshot-gtm/shared-types";

vi.mock("@tanstack/react-router", () => ({
  Link: ({
    to,
    search,
    children,
    ...rest
  }: {
    to: string;
    search?: Record<string, string>;
    children: ReactNode;
  }) => {
    const qs = search ? `?${new URLSearchParams(search).toString()}` : "";
    return (
      <a href={`${to}${qs}`} {...rest}>
        {children}
      </a>
    );
  },
}));

const { MailboxConnections, MailboxConnectionForm, initialMailboxConnectionForm } =
  await import("../src/components/MailboxInbox.tsx");
const { MailboxCredentialsPill } = await import("../src/components/shell/StatusBar.tsx");

const missingMailbox: MailboxHealthView = {
  identityId: "smartlead:alex@acme.example",
  address: "alex@acme.example",
  lastSyncAt: null,
  status: "credentials_missing",
  error:
    "Direct mailbox credentials are unavailable. Connect IMAP and SMTP in the inbox's mailbox settings.",
  backfillRemaining: true,
  messages: 0,
  defaults: {
    imap: { host: "imap.gmail.com", port: 993, secure: true, user: "alex@acme.example" },
    smtp: { host: "smtp.gmail.com", port: 587, secure: false, user: "alex@acme.example" },
  },
};

function wrap(ui: ReactNode) {
  return <QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>;
}

describe("mailbox credentials_missing UI and connect form prefill", () => {
  it("prefills ports and usernames while leaving IMAP/SMTP hosts and app password blank for explicit entry", () => {
    expect(initialMailboxConnectionForm(missingMailbox)).toEqual({
      identityId: "smartlead:alex@acme.example",
      address: "alex@acme.example",
      imap: {
        host: "",
        port: 993,
        secure: true,
        user: "alex@acme.example",
        pass: "",
      },
      smtp: {
        host: "",
        port: 587,
        secure: false,
        user: "alex@acme.example",
        pass: "",
      },
    });
    const html = renderToStaticMarkup(
      wrap(<MailboxConnectionForm mailbox={missingMailbox} onDone={() => {}} />),
    );
    expect(html).not.toContain('value="imap.gmail.com"');
    expect(html).not.toContain('value="smtp.gmail.com"');
    expect(html).toContain('value="993"');
    expect(html).toContain('value="587"');
    expect(html).toContain('type="password"');
  });

  it("never prefills remote hosts even when defaults carry a recognized provider or mailbox-domain host", () => {
    const suggested: MailboxHealthView = {
      ...missingMailbox,
      defaults: {
        imap: { host: "imap.yandex.com", port: 993, secure: true, user: "alex@acme.example" },
        smtp: { host: "mail.acme.example", port: 587, secure: false, user: "alex@acme.example" },
      },
    };
    const form = initialMailboxConnectionForm(suggested);
    expect(form.imap.host).toBe("");
    expect(form.smtp.host).toBe("");
  });

  it("shows credentials_missing in MailboxConnections and opens the connect form when linked", () => {
    const html = renderToStaticMarkup(
      wrap(<MailboxConnections mailboxes={[missingMailbox]} initialConnect="missing" />),
    );
    expect(html).toContain("credentials missing");
    expect(html).toContain("Connect mailbox");
    expect(html).not.toContain('value="smtp.gmail.com"');
    expect(html).not.toContain('value="imap.gmail.com"');
    expect(html).toContain('value="993"');
    expect(html).toContain('value="587"');
  });

  it("renders the status bar pill linking directly to the mailbox connect form", () => {
    const html = renderToStaticMarkup(
      <MailboxCredentialsPill
        check={{
          name: "mailbox credentials",
          group: "senders",
          severity: "fail",
          message: "2 SMTP mailboxes missing direct credentials (a@x.com, b@x.com)",
        }}
      />,
    );
    expect(html).toContain('href="/inbox?connectMailbox=missing"');
    expect(html).toContain("mailboxes");
    expect(html).toContain("2 missing creds");
  });
});
