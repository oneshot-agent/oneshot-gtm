// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { Route } from "../src/routes/inbox.tsx";
import { api } from "../src/api/client.ts";
import type { MailboxHealthView } from "@oneshot-gtm/shared-types";

const navigate = vi.fn();
vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  useNavigate: () => navigate,
  Link: () => null,
}));
vi.mock("../src/components/ReplyPreferences.tsx", () => ({ ReplyPreferences: () => null }));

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
  const InboxPage = Route.options.component!;
  const search = vi.spyOn(Route, "useSearch").mockReturnValue({ connect: "mailbox" });
  navigate.mockImplementation(() => search.mockReturnValue({}));
  const empty = { workspace: "test", accounts: [], threads: [], mailboxes: [], hasMore: false };
  client.setQueryData(["replies"], empty);
  vi.spyOn(api, "replies").mockResolvedValue({ ...empty, mailboxes: [mailbox] });
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <InboxPage />
        </QueryClientProvider>,
      ),
    );
    await vi.waitFor(() => expect(host.querySelector("form")).not.toBeNull());
    expect(host.querySelectorAll("details[open]").length).toBeGreaterThanOrEqual(2);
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
    const form = host.querySelector("form")!;
    const confirm = form.querySelector<HTMLInputElement>('input[type="checkbox"][required]')!;
    expect(form.textContent).toContain("IMAP imap.example.com:143");
    expect(form.textContent).toContain("SMTP smtp.example.com:465");
    expect(form.textContent).toContain("Use my IMAP password for both logins");
    await act(async () => form.requestSubmit());
    expect(connect).not.toHaveBeenCalled();
    await act(async () => confirm.click());
    const smtpHost = form.querySelectorAll<HTMLInputElement>('input[type="text"]')[2]!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        smtpHost,
        "out.example.com",
      );
      smtpHost.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(confirm.checked).toBe(false);
    expect(form.textContent).toContain("SMTP out.example.com:465");
    await act(async () => form.requestSubmit());
    expect(connect).not.toHaveBeenCalled();
    await act(async () => confirm.click());
    await act(async () => form.requestSubmit());
    const auth = { user: mailbox.address, pass: "local" };
    expect(connect).toHaveBeenCalledWith({
      identityId: mailbox.identityId,
      address: mailbox.address,
      imap: { host: "imap.example.com", port: 143, secure: false, ...auth },
      smtp: { host: "out.example.com", port: 465, secure: true, ...auth },
    });
  } finally {
    await act(async () => root.unmount());
    client.clear();
    vi.restoreAllMocks();
  }
});
