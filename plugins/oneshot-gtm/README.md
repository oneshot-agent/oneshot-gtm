# OneShot GTM for Claude

Preview. Requires the hosted OneShot Claude connector to be deployed. Directory publication is pending.

In Claude Code run `/plugin marketplace add oneshot-agent/oneshot-gtm`, then `/plugin install oneshot-gtm@oneshot-agent`. Connect OneShot via OAuth and choose the workspace that pays. No local GTM ledger, Bun installation or separate model key is required. This plugin does not sync the local dashboard.

- `/oneshot-gtm:find-customers` Find five independent cafes in Vienna for a booking service.
- `/oneshot-gtm:qualify-prospects` Check which businesses advertise private events.
- `/oneshot-gtm:research-account` Look up the selected firm's events manager.
- `/oneshot-gtm:draft-outreach` Write a short first email. Leave it unsent.
- `/oneshot-gtm:send-approved` Request approval for one message and check its decision before sending.

[Paid lookups and sends](https://docs.oneshotagent.com/pricing) use workspace credits. An owner must configure a verified sending domain and an approver. An approval in OneShot is required for every send. If the connector is unavailable, check deployment and reconnect with the right workspace. [Help](https://docs.oneshotagent.com/sdk/remote-mcp) · [Privacy](https://oneshotagent.com/privacy)
