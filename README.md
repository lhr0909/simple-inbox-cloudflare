# Simple Inbox

Simple Inbox is a clean-room, self-hosted mail workspace deployed as one Cloudflare Worker named
`simple-inbox-cf`. That Worker exports all three Cloudflare entry points the application needs:

- `fetch()` serves the TanStack Start UI, public documentation, and the versioned Hono API;
- `email()` receives messages from Cloudflare Email Routing;
- `scheduled()` is a compatibility no-op; there is no automatic mail expiration.

D1 is the source of truth for queryable state. A private R2 bucket stores canonical RFC 822 `.eml`
objects. The browser never receives a storage binding. Attachments upload in chunks through the authenticated Worker API into the same private R2 bucket.

This repository is independent from every legacy Cloudflare Inbox repository and deployment. Its
automation creates or updates only `simple-inbox-cf`, `simple-inbox-cf-db`,
`simple-inbox-cf-storage`. It contains no legacy resource identifiers and never changes DNS, custom
domains, or Email Routing rules.

## Architecture

```text
browser --fetch()--> simple-inbox-cf --> D1
                         |              R2 (private)
Email Routing --email()--+              Email Sending
Cloudflare Cron --scheduled()-----------+
```

The API and mail implementations remain separate packages, but the root Worker calls them through
in-process adapters rather than Cloudflare Service Bindings. Only the root router is public; the
mail package's internal Hono routes are not mapped to public URLs.

| Workspace            | Responsibility                                                        |
| -------------------- | --------------------------------------------------------------------- |
| `apps/web`           | Root Worker entry, TanStack Start UI, setup wizard, API bridge, docs  |
| `packages/api`       | Hono `/v1` contracts, setup, authentication, authorization, inbox API |
| `packages/mail`      | Inbound capture, MIME projection, forwarding, sending, retention      |
| `packages/contracts` | Zod wire contracts, DTOs, errors, and route metadata                  |
| `packages/db`        | Drizzle schema, checked-in D1 migrations, scoped repositories         |
| `packages/mail-core` | Runtime-neutral parsing, threading, rendering, and limit rules        |

Application-owned end-to-end and integration tests live in `apps/web/tests`; shared synthetic
Worker support lives in `packages/test-harness`, and repository checks live in `packages/tooling`.
Each tested package owns a `vite.config.ts`. The root Vite+ config selects unit-test projects;
integration tests and Playwright remain separate commands.

See [the architecture guide](docs/architecture.md),
[ADR 0001](docs/adr/0001-stack-and-topology.md), and
[the operations runbook](docs/operations.md).

## Pinned toolchain

- Node 24.18.1
- pnpm 11.18.0
- Vite+ 0.2.7

Install with the pinned Vite+ launcher:

```sh
vp install --frozen-lockfile
vp run check:generated
vp run check
vp test
vp run build
```

## Local development

Local development uses Wrangler's local D1/R2 implementations and synthetic `example.test`
identities. It does not configure or send through Cloudflare Email Routing or Email Sending.

```sh
cp .dev.vars.example .dev.vars
# Replace both placeholders with different local-only values of at least 32 random bytes.
vp run typegen
vp run dev
```

`vp run dev` applies the checked-in D1 migrations locally before starting the app. Visit `/setup`
and use synthetic values such as `owner@example.test`, `mail.example.test`, and
`inbox@mail.example.test`.

Primary routes:

- `/setup` — one-time owner, mailbox, and retention initialization;
- `/sign-in` and `/auth/verify` — passwordless sign-in;
- `/inbox` — authenticated inbox;
- `/docs` — public embedded documentation;
- `/api/v1/*` — same-origin versioned API.

## Deploy

The root [wrangler.jsonc](wrangler.jsonc) declares the one Worker, D1 database, private R2 bucket,
Email Sending binding, and rate limiter; automatic retention cron is disabled. Wrangler provisions the declared D1 and R2
resources when the deployment first needs them; no resource IDs are copied into the repository.

Before a real deployment, authenticate Wrangler to the intended Cloudflare account and run the
local verification suite in [the operations runbook](docs/operations.md). Cloudflare requires Email
Routing to be enabled and at least one owner-controlled destination to be verified before it can
attach the `EMAIL` binding; do that on the intended new mail zone without changing a legacy route.
Full compose and reply delivery to arbitrary recipients also requires Workers Paid and an onboarded
Email Sending domain.

Deploy to Cloudflare uses the following remote, state-changing command after it provisions the
declared resources; it builds the app, applies checked-in D1 migrations remotely, and deploys the
generated Worker configuration:

```sh
vp run deploy
```

For a first manual deployment outside Deploy to Cloudflare, use `vp run deploy:first` so Wrangler
can provision and bind the empty D1/R2 resources before migrations run. Subsequent manual upgrades
use `vp run deploy`.

Create two independent Worker secrets of at least 32 random bytes:

- `AUTH_TOKEN_PEPPER` protects magic-link, session, and API-token digests;
- `SETUP_TOKEN` authorizes the first and only installation setup.

After deployment, open the Worker's HTTPS origin at `/setup`. The wizard verifies `SETUP_TOKEN` and
atomically creates the owner, primary mailbox, owner membership, application origin, mail domain,
and retention settings in D1. Until setup completes, inbound email is rejected, retention is idle,
and protected API routes fail closed.

Email Sending domain verification and activation of an Email
Routing rule remain explicit Cloudflare Dashboard owner actions. Deploying code never switches an
existing route or touches a legacy Worker or data store.

### Deploy to Cloudflare

Deploy this public repository using Cloudflare's one-click flow:

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/lhr0909/simple-inbox-cloudflare)

Cloudflare's deploy button requires a public GitHub or GitLab repository. See Cloudflare's
[Deploy to Cloudflare button documentation](https://developers.cloudflare.com/workers/platform/deploy-buttons/).

## Markdown email editor

Compose and reply support Markdown headings, emphasis, lists, quotes, code, links, and images.
Use **Write**, **Preview**, and **Plain text** to review both versions before sending. Upload a file,
then choose **Insert link** or **Insert image** to place it in the body. Download cards remain below
the message. Images use permanent R2-backed links; email clients may ask recipients to load images.

Received HTML previews have minimal typography, padding, and responsive-image defaults. The sender's
own styles take precedence. Preview styling does not rewrite stored mail or forwarded email.

## Sent-mail copies

Mailbox settings includes **Copy sent mail to forwarding address**, enabled by default for existing
and new mailboxes. Compose and reply add that destination privately as Bcc, including the same
attachment links. No extra copy is added if the destination is already in To, Cc, or Bcc. Hidden
mailboxes or mailboxes without a forwarding destination do not receive automatic copies.
The setting affects future sends only; it does not resend past mail or owner reply-alias messages.

## HTML email preferences

Each mailbox's **Settings** has independent **Forward full HTML** and **Display full HTML in inbox**
switches. Full HTML forwarding defaults on; inbox HTML display defaults off. Forwarding preserves original formatting and inline images for future
mail; inbox previews also work for older messages while their raw email is retained. Remote images
may reveal opens. Email scripts and forms remain blocked in the inbox, and **Show plain text** is
available on each preview.

## Agent API access

Create credentials in **General settings → API tokens**. Tokens can read, send, or manage settings
for selected inboxes or explicitly all current and future inboxes. Copy the secret once and pass it
as `Authorization: Bearer <token>` to `/api/v1/*`. Optional expiry and immediate revocation are
available in the token list. No Cloudflare credentials are needed by agents.

Selected-inbox tokens cannot create inboxes or manage the shared blacklist. The `settings` scope
includes both message organization and forwarding changes. See the [API guide](apps/web/content/docs/api.mdx)
for permissions, token-management endpoints, and attachment ownership. There is no dedicated CLI yet.

## Security and retention

Magic links and sessions are opaque random values; D1 stores only keyed digests. Deployed sessions
use a Secure, HttpOnly, SameSite=Lax `__Host-` cookie. Cookie-authenticated mutations require a
same-origin request, and every mailbox/thread/message lookup is scoped to the authenticated owner.

Raw mail is sensitive. Keep the R2 bucket private, invocation logs and automatic traces disabled,
and message content, addresses, tokens, object keys, and attachment bytes out of logs.
Mail and completed attachments are retained indefinitely, including Spam and Trash. No automatic
expiration runs, and historical retention settings no longer trigger deletion. Keep all R2 lifecycle rules disabled, including the default incomplete-upload cleanup.
Remove existing/default bucket rules explicitly; code deployment does not change them.
Duplicate/unprojected raw objects and abandoned uploads also remain stored until explicit cleanup.

## Linked attachments

Compose and reply upload files to `simple-inbox-cf-storage` before sending. Emails contain
HTML attachment cards and plain-text download links rather than file bytes. Anyone with a link
can download immediately without signing in. Links have no expiration, and forwarding an email
shares access. Webmail imposes no file-size or file-count quota; Cloudflare service and email-body
limits still apply. Upload progress, retries, and removal from a draft are supported.

See [attachment setup](docs/operations.md#attachment-uploads) for deployment details. Uploads and
downloads use the Worker’s R2 binding; no R2 S3 credentials or bucket CORS policy are needed.

Report vulnerabilities through [SECURITY.md](SECURITY.md).

## Mail sorting

Mail sorting is off by default. While it is off, the Worker sends no mailbox content to an AI service.

When sorting is on, each new email gets one of four labels: Support, Worth reading, Low priority, or Spam.
Spam goes to the Spam folder and Low priority mail to a folder of its own. Neither is forwarded.
**Move to Inbox** brings an email back. A watch-only mode stores labels and hides nothing.

Your blocking rules, your sender rules, and conversations that you have written in decide first. For
each email that they do not decide, the Worker asks Google's Gemini Decision 2, also in watch-only mode.
It sends:

- the receiving address and the line that you wrote about its product;
- the name and address of the sender, and the reply-to addresses;
- the subject, the names of the attachments, and the first 8,000 characters of the text.

It never sends the contents of attachments or the raw email. The Worker waits at most 3 seconds. If no
answer comes, the email arrives without a label, as it does with sorting off.

Use a key from a paid Gemini project. Under [Google's terms](https://aistudio.google.com/docs/terms),
Google does not use paid requests to improve its products. Google keeps requests for 55 days
[to check for abuse](https://aistudio.google.com/docs/usage-policies).

See [the operations runbook](docs/operations.md#mail-sorting) to turn sorting on or off, and to
[compare two versions](docs/operations.md#compare-two-versions) before one goes live. That command sends stored
mail to Google, also while sorting is off.

## License

[MIT](LICENSE) © 2026 Xanthous Tech LLC.
