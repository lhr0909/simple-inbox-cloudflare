# Operations runbook

This runbook operates the clean-slate `simple-inbox-cf` deployment. It does not discover, import,
modify, or delete any legacy Worker, D1 database, R2 bucket, DNS record, custom-domain route, or
Email Routing rule.

`vp run deploy` and `vp run deploy:first` are remote, state-changing commands. The obsolete
provision/bootstrap/dry-run wrappers no longer exist, so inspect the account and configuration and
complete local verification before running either command.

## Deployed resources

The root `wrangler.jsonc` is the single source deployment config:

| Resource                  | Fixed declaration                     |
| ------------------------- | ------------------------------------- |
| Worker                    | `simple-inbox-cf`                     |
| D1 binding/database       | `DB` / `simple-inbox-cf-db`           |
| Private R2 binding/bucket | `STORAGE` / `simple-inbox-cf-storage` |
| Email Sending binding     | `EMAIL`                               |
| Rate-limit binding        | `AUTH_RATE_LIMIT`                     |
| Retention schedule        | Disabled; no automatic expiration     |

Wrangler provisions the declared D1 database and R2 bucket when the deployment first requires them.
Do not add account-specific IDs, legacy identifiers, real addresses, routes, or secrets to the
repository. Do not enable an `r2.dev` hostname or R2 custom domain.

The checked-in rate-limit namespace is specific to this project. Cloudflare shares counters between
Workers that reuse a namespace in the same account, so choose a different positive integer before
deploying an additional Simple Inbox instance to that account.

## Prerequisites

- A Cloudflare account with Workers, D1, R2, and Email Routing available.
- Email Routing enabled on the intended new mail zone and at least one owner-controlled destination
  verified before deployment. Cloudflare requires both before attaching the `EMAIL` binding. Do not
  enable or reconfigure Email Routing on a legacy production mail zone to satisfy this prerequisite.
- Workers Paid and an onboarded Email Sending domain before testing full compose/reply delivery to
  arbitrary recipients. Verified-destination-only testing can remain narrower.
- Wrangler authenticated to the exact account the owner intends to use.
- The pinned Node, pnpm, and Vite+ versions from `package.json`.
- A clean checkout with the generated routes, OpenAPI document, binding types, and migrations in
  sync.
- Two independent secrets of at least 32 random bytes held in a secret manager.
- An owner-controlled mail domain or subdomain and owner-controlled test destinations.
- Keep R2 object expiration disabled for indefinite mail and attachment storage.
- A record of any existing/legacy Worker, domain route, and Email Routing target kept outside this
  repository. These records are for human safety and rollback only; repository commands never read
  them.

Use a narrowly scoped Cloudflare API token or an interactive Wrangler login. Confirm the selected
account before deployment:

```sh
vp exec wrangler whoami
```

The upload step runs Wrangler non-interactively to prevent resource-ID writeback. If `whoami` lists
more than one account, set `CLOUDFLARE_ACCOUNT_ID` to the intended account for the current shell or
CI project only; never add it to this repository.

## Local verification

Deterministic verification uses local D1/R2 and simulated Email Sending. It does not send mail or
change a Cloudflare account.

```sh
vp install --frozen-lockfile
vp run check:generated
vp run check
vp run test:boundaries
vp test
vp run build
vp run test:integration
vp exec playwright install chromium
vp run test:e2e
```

The integration suite exercises the production single-Worker topology, including the in-process
web -> API -> mail flow, isolated D1/R2, and first-run setup. The browser suite requires the build
and an installed Chromium binary.

For local interactive use:

```sh
cp .dev.vars.example .dev.vars
# Replace both placeholders with independent local-only values of at least 32 random bytes.
vp run typegen
vp run dev
```

`vp run dev` applies checked-in migrations to local D1 and starts the app. Use only synthetic values,
for example:

- owner: `owner@example.test`
- mail domain: `mail.example.test`
- inbox: `inbox@mail.example.test`

Local emulation does not prove Cloudflare Email Routing, Email Sending, public HTTPS cookies, or a
real R2 lifecycle policy.

## Deployment options

### Deploy to Cloudflare button

Operators can deploy this public repository with:

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/lhr0909/simple-inbox-cloudflare)

Cloudflare reads the root Wrangler configuration, provisions supported resources, reads the custom
root deploy task, and prompts for the secrets described by `package.json`. Deploy buttons require a
public GitHub or GitLab repository. Review Cloudflare's current
[Deploy to Cloudflare button documentation](https://developers.cloudflare.com/workers/platform/deploy-buttons/)
before publishing the button.

### Manual Wrangler deployment

Deploy to Cloudflare provisions the bindings before it invokes the custom `deploy` script. For the
first manual deployment from a shell, the resources do not exist yet, so use the explicit first-run
sequence after local verification and account confirmation:

```sh
vp run deploy:first
```

That command builds and deploys the fail-closed Worker once so Wrangler can provision D1/R2, then
applies the checked-in migrations. The app becomes ready for `/setup` when migration completes; no
second upload is needed. Add the required secrets immediately afterward.

For subsequent deployments, use:

```sh
vp run deploy
```

This command immediately performs the following sequence:

1. `vp run @cloudflare-inbox/web#build`
2. `wrangler d1 migrations apply DB --remote --config wrangler.jsonc`
3. `CI=1 wrangler deploy --config apps/web/dist/server/wrangler.json`

The build uses the Cloudflare Vite plugin and emits the flattened deployment config consumed by the
last command. `CI=1` keeps Wrangler's interactive auto-provisioning from writing a new D1 resource
ID back into tracked `wrangler.jsonc`; the ID remains in Cloudflare. Do not bypass the build by
deploying an old generated file. The migration step uses only checked-in SQL; generate and review
new migrations during development, never during a remote deployment.

On the first deployment, Wrangler creates/binds `simple-inbox-cf-db` and `simple-inbox-cf-storage` from
their declarations. Later deployments reuse them and apply migrations before uploading new code.
Neither command configures a sending domain, R2 lifecycle, custom domain, DNS, or Email Routing.

## Forwarded-reply threading upgrade

Future inbound forwards reference a previously delivered owner copy in the same mailbox and thread.
This connects replies from external email clients despite the different Message-IDs assigned during
forwarding and reply relay. Existing stored forward IDs work immediately; no migration, new binding,
secret, or configuration change is needed. Deploy with the normal upgrade command. Previously
delivered Gmail conversations are not rewritten or resent, and client-side regrouping is not guaranteed.

## Markdown editor upgrade

This upgrade adds shared browser/Worker Markdown rendering and an optional inline mode on existing
public attachment URLs. It needs no D1 migration, R2 policy change, new binding, secret, or resource.
Deploy the Worker and its matching assets together. Raster images remain private until their send
is published. Ordinary attachment links continue to force a download, and retention is unchanged.

## Sent-copy upgrade

Migration `0008_copy_sent_mail.sql` adds a default-on `forward_sent` mailbox preference. Existing
mailboxes retain their forwarding destinations; owners can opt out in mailbox settings. No new
Cloudflare bindings, resources, secrets, or routing changes are required. The standard deployment
applies the additive migration before uploading the Worker. Only future compose/reply sends gain
an automatic Bcc; migration does not send mail or replay old messages.

## Required secrets

The application requires two different secret values:

| Secret              | Purpose                                            | Rotation effect                                         |
| ------------------- | -------------------------------------------------- | ------------------------------------------------------- |
| `AUTH_TOKEN_PEPPER` | Keys magic-link, session, and bearer-token digests | Invalidates outstanding links, sessions, and API tokens |
| `SETUP_TOKEN`       | Authorizes the first-run `/setup` mutation         | Does not change completed installation data             |

Each value must contain at least 32 random bytes and should be generated and stored independently.
Never reuse a legacy value or one secret as the other. Never commit, print, log, paste into an issue,
or store either value in live-smoke evidence.

The Deploy to Cloudflare flow prompts for both secrets. For a manual first deployment, deploy the
fail-closed Worker, then add the secrets immediately through the Worker's Cloudflare Dashboard
settings or with Wrangler's interactive secret prompt:

```sh
vp exec wrangler secret put AUTH_TOKEN_PEPPER --config wrangler.jsonc
vp exec wrangler secret put SETUP_TOKEN --config wrangler.jsonc
```

Do not pass secret plaintext on a command line. Verify names, not values:

```sh
vp exec wrangler secret list --config wrangler.jsonc
```

Until `SETUP_TOKEN` exists and setup succeeds, protected API calls fail closed, inbound mail is
rejected, and retention is idle. Until `AUTH_TOKEN_PEPPER` is valid, authentication cannot operate.

### Optional magic-link sender

Magic links default to `no-reply@<configured-mail-domain>`. To send authentication mail from a
separate onboarded domain, set the exact normalized address as `MAGIC_LINK_FROM_EMAIL`. Store this
value as a Worker secret so a later Wrangler deployment does not remove a dashboard-only variable:

```sh
vp exec wrangler secret put MAGIC_LINK_FROM_EMAIL --config wrangler.jsonc
```

The address's domain must be onboarded in Cloudflare Email Sending. This override affects only
magic links; forwarding, compose, and replies continue to use their assigned mailbox address.

## Choose the public origin

The setup transaction derives and stores `APP_ORIGIN` from the verified HTTPS request. Decide which
origin the installation will use before completing `/setup`:

- keep the generated `https://simple-inbox-cf.<account-subdomain>.workers.dev` origin; or
- manually attach the intended custom domain in the Cloudflare Dashboard first, then open `/setup`
  on that domain.

Do not complete setup on one origin and silently move the application to another. Magic links,
Secure cookies, and same-origin mutation checks use the stored origin. Changing it later requires an
explicit, reviewed data/configuration migration; there is no route or origin cutover script.

## First-run setup

Open the chosen HTTPS origin at `/setup`. The wizard asks for:

1. the exact `SETUP_TOKEN` held by the owner;
2. a normalized owner email, such as `owner@example.test` in a non-live test;
3. a lowercase mail domain, such as `mail.example.test`;
4. a primary mailbox on that domain, such as `inbox@mail.example.test`;
5. review the indefinite-storage policy. No retention window is required.

The request must be same-origin and HTTPS (local loopback HTTP is the only exception), is protected
by the Cloudflare rate limiter, and compares the setup token by digest. The token is never written to
D1, returned, or logged.

One atomic D1 batch creates:

- the owner user;
- the primary mailbox, forwarding initially to the owner;
- the sole owner membership for that mailbox;
- the singleton installation record containing origin, mail domain, and retention settings.

The setup mail domain anchors the primary mailbox and malformed-message fallback identity. It is
not an application-level allowlist. After setup, any valid envelope recipient that Cloudflare Email
Routing delivers to the Worker is captured as a quiet owner mailbox in D1, with forwarding disabled
and mail accessible through **Other inbound** until the owner promotes it.

An exact replay is idempotent. Different values, an existing different owner, or partial pre-existing
user/mailbox state fails closed. If installation state is reported as inconsistent, stop and restore
D1 from a known-good backup rather than manually adding records.

After success, `/setup` redirects an unauthenticated visitor to `/sign-in`; normal UI and API flows
become available. Ordinary application operation no longer reads the plaintext setup token.

## Mailbox HTML settings

Open **Mailbox settings** beside the mailbox selector:

- **Forward full HTML** preserves original formatting and inline images in future forwarded mail.
  Existing forwarded copies are unaffected. The receiving email client controls remote-image loading.
- **Display full HTML in inbox** shows formatted previews for retained messages, including older mail.
  Remote images may reveal opens. Email scripts and forms remain blocked; **Show plain text** is
  available on each message. If original mail has expired or HTML exceeds the preview limit, text
  remains available while its application record is retained.

**Show HTML** beside **Raw email** previews just that message for the current conversation view,
without changing the mailbox preference. **Show plain text** switches back; reopening the
conversation uses the mailbox default. One-off previews use the same sanitizer and sandbox and can
load remote images.

Full HTML forwarding defaults on; inbox HTML display defaults off. Both are independent of the
forwarding destination. The mailbox PATCH API
accepts boolean `forwardHtml` and `renderHtml` values. Mailbox owner authorization is required.

Migration `0002_html_preferences.sql` introduced the preferences. Migration
`0003_default_html_forwarding.sql` enables full HTML forwarding for every existing mailbox, including
previously disabled ones, and changes the database default for new inboxes. It replaces only the
forwarding flag column without rebuilding the mailbox table or modifying related mail, forwarding
destinations, or HTML display preferences. Owners can disable forwarding HTML again after upgrading.
Apply pending migrations before uploading the Worker using the normal upgrade command. Code rollback
does not restore the previous forwarding preferences; neither migration sends or rewrites messages.

## Cloudflare Dashboard owner steps

These actions are intentionally absent from repository automation.

### Email Sending

Email Routing and one verified destination were pre-deployment requirements for the Worker binding.
After the Worker and wizard are ready:

1. On Workers Paid, onboard the chosen sending domain in Cloudflare Email Sending for delivery to
   arbitrary recipients.
2. Publish and verify the required SPF/DKIM records.
3. Verify only owner-controlled destinations while testing.
4. Confirm the Worker's `EMAIL` binding can send magic links, forwarding, and owner-composed mail.
5. Keep arbitrary-recipient sending disabled until provider and abuse controls are reviewed.

Repeat sender-domain onboarding for every routed domain whose mailboxes will be used as forwarding
or outbound `From` addresses. The Worker records mail from any routed domain, but Cloudflare Email
Sending can reject forwarding or replies from a domain that has not been onboarded for sending.

Use a separate test domain/subdomain and synthetic content for acceptance. A successful Worker
deployment alone does not prove Email Sending authorization.

### Private R2 lifecycle

Keep `simple-inbox-cf-storage` private and its lifecycle rule list empty. Remove object-expiration,
storage-class-transition, and incomplete-multipart-abort rules, including R2's default seven-day
multipart rule. New buckets also need this explicit owner action; provisioning alone does not remove
R2 defaults. The application performs no automatic deletion of mail, duplicate/unprojected raw
objects, completed uploads, or unfinished multipart sessions. Old retention settings and queued
deletion tombstones are ignored. Spam and Trash remain reversible until permanent deletion is
explicitly implemented and invoked.

A code deployment cannot override an existing bucket lifecycle rule. Do not roll back to code with
automatic deletion enabled. Deleted bytes cannot be recovered by a Worker rollback.

### Attachment uploads

Deployment declares the private bucket `simple-inbox-cf-storage` and its `STORAGE` binding.
The browser uploads chunks to the authenticated, same-origin Worker API. The Worker streams each
part into R2 multipart storage, verifies completion, and streams downloads from the same binding.
Production and local development use the same code path. No R2 S3 access keys, additional Worker
secrets, bucket CORS policy, public R2 hostname, or custom domain are required.

Deployment requires Worker deployment permission and D1 write access for pending migrations.
First installations also require R2 provisioning access. The running Worker accesses objects through
its binding. Existing auth/setup secrets remain; there is no attachment-specific secret to add.
This upgrade requires no DNS, custom-domain, or Email Routing changes. Live email acceptance tests
remain an explicit owner-authorized action.

### Storage layout and upgrades

The one `STORAGE` binding uses `simple-inbox-cf-storage`:

- `raw/inbound/YYYY/MM/DD/<hash>.eml`: original inbound MIME, including embedded attachments.
- `raw/outbound/YYYY/MM/DD/<id>.eml`: canonical outbound archives.
- `attachments/<upload-id>`: standalone files uploaded by webmail; filenames and associations live in D1.

Object keys stay stable when mail moves to Spam/Trash. Future permanent deletion must follow D1
references and retain objects still referenced by other mail. Inbound attachments are extracted from
the retained raw MIME when requested; they are not duplicated as separate objects.

Changing an existing installation's physical bucket name requires an owner-approved copy and
binding switch; editing Wrangler alone does not move data. Preserve object keys, HTTP metadata,
custom metadata (including raw SHA-256), and all existing D1 references. Account for concurrent
incoming mail during the copy, validate content and metadata, and keep the old bucket until its
removal is explicitly authorized. Migration-specific scripts and deployment details remain outside
this repository. Future installations use the final single-bucket configuration directly.

Every uploaded webmail attachment is sent as an HTML/plain-text link. Anyone possessing the link
can download without sign-in; forwarding the email grants the same access. Public links do not
expire. Moving mail to Spam/Trash does not revoke or delete files. Draft removal only detaches a
file; completed unused uploads remain stored. No automatic orphan-object deletion runs. Remove R2
incomplete-multipart abort rules too; unfinished uploads remain until explicitly cleaned up.

Webmail has no application-defined size/count limits; R2 service limits and the email link-body
budget remain. Raw MIME attachment API requests retain their existing safety bounds for backwards
compatibility. They are separate from webmail's streamed uploads. Each upload chunk is subject to Cloudflare's
per-request body-size limit; the default chunk is 16 MiB and grows for very large files to respect
R2's 10,000-part limit.

### Email Routing activation

1. Confirm setup, sign-in, health, and outbound test delivery on the new Worker.
2. Add an owner-approved catch-all whose destination is the `simple-inbox-cf` Worker's `email()`
   handler. The catch-all is also the route for opaque `<token>@domain` reply aliases; Cloudflare
   subaddressing is not required.
3. Select the daily-use aliases inside the app. Newly discovered catch-all recipients appear under
   **Other inbound** without forwarding; only whitelisted inboxes with a destination can forward
   messages that do not match a spam blacklist.
4. Do not leave legacy and replacement catch-alls active for the same domain. Record the prior
   target so the owner can restore it manually if rollback is required.
5. Send a uniquely titled synthetic inbound message and verify the D1 mailbox/thread/message
   projection, private R2 raw bytes, forwarding, owner reply relay, and authorized attachment
   download.

Replacing a legacy catch-all does not import that system's private reply-alias records. Before
cutover, the owner must explicitly accept that replying from a personal inbox to an older forwarded
legacy thread will no longer relay through the retired Worker. Complete or move any active legacy
threads first. Aliases previously issued by this replacement application remain compatible in both
the direct `<token>@domain` and former `reply+<token>@domain` forms.

Routing activation is a separate owner-approved change. Avoid dual delivery to legacy and new
stores: two handlers can capture duplicate messages even if each is internally idempotent.

## Acceptance checks

Passive checks, which should not write mailbox data:

- `/` redirects to setup, sign-in, or inbox as appropriate;
- `/docs` and `/api/search` return public documentation/search content;
- `/api/v1/health` reports the API service healthy;
- `/api/v1/capabilities` and `/api/v1/openapi.json` load;
- `/api/v1/setup` reports `complete` after first run;
- public `/internal/*` probes return 404;
- responses include opaque request IDs and private responses use `no-store`.

Owner-only live checks use synthetic content and an allowlisted destination:

1. request and consume one HTTPS magic link; confirm it cannot be reused;
2. receive one synthetic inbound message and verify D1/R2 capture;
3. verify forwarding, a reply, and the reply back into the same thread;
4. send and receive a small non-sensitive attachment and verify authorized download;
5. repeat an outbound request with the same idempotency key and confirm no duplicate send;
6. inspect content-safe request IDs without copying addresses, tokens, bodies, or object keys;
7. confirm no legacy Worker, store, route, or delivery changed.

There is no repository live-smoke script. The owner performs these checks deliberately in the
browser and Cloudflare Dashboard.

## Retention, export, and recovery

Mail, raw source, and completed attachments are stored indefinitely. Scheduled deletion is disabled,
including queued work from previous versions. Spam and Trash are reversible message states and do
not start expiration timers. Automatic Spam/Trash purging and a permanent-delete UI are not enabled.

The old setup API accepts retention fields only for client/schema compatibility; those values have
no deletion effect. The setup wizard no longer asks for them. Existing data already deleted by old
retention jobs or lifecycle rules cannot be restored by this change.

Owners control storage and backups. Before explicitly deleting data or applying destructive
migrations, export required raw mail/attachments and test D1 restoration in an isolated environment.
There is no bulk export command. Worker rollback does not restore deleted D1/R2 data.

## Observability and privacy

Keep content-safe structured application logs enabled. Keep provider invocation logs and automatic
traces disabled: generated Fetch metadata can contain full URLs with magic-link tokens or search
terms, and Email invocation metadata contains recipients.

Investigate using request IDs, timestamps, safe states, and error codes. Do not copy message bodies,
addresses, raw MIME, attachment bytes, auth headers, cookie values, setup tokens, or R2 keys into
logs, tickets, or change records.

### Rows read

D1 bills each row that a statement reads, including rows it reads and then discards. Compare D1
Insights for the same length of time before and after a deployment that changes a query or an index:

```sh
wrangler d1 insights simple-inbox-cf-db --sort-by reads --time-period 1d --limit 20
```

This command only reads query statistics, but it needs an authenticated Wrangler. The dashboard shows
the same figures under **D1 → simple-inbox-cf-db → Metrics**.

1. Save the output before the deployment, then again one full day after it.
2. For each statement, divide the total rows read by the number of runs.
3. Compare that figure with the budgets in `packages/db/test/rows-read.test.ts` and
   `packages/mail/test/rows-read.test.ts`.

These statements still read more as mail accumulates. The figures come from local D1.

Automatic calls:

- **First page of a mailbox poll.** An ordinary page of 50 reads about 1,530 rows. Each conversation
  that has only Spam or Trash and is newer than the last one shown adds about 5 rows. Each message in a
  conversation on the page adds about 7. With 1,180 newer spam conversations, a page read 7,430 rows,
  and one 240-message conversation raised that to 9,105.
- **Second page of a mailbox poll.** A client that follows the cursor on every poll pays for a second
  page, about 1,530 rows.
- **Mailbox list with folder counts.** It reads about two rows for each message in the caller's
  mailboxes: 7,820 rows for 3,900 messages, and 60,018 for 30,000.
- **First answer to a conversation that you started.** It reads the search table once, one row for each
  message in all mailboxes: 4,606 rows in a store of about 4,600 messages, and 120,015 for 120,000.
- **Forwarding.** It reads about two rows for each message in the current conversation: 30 rows for 15
  messages, and 480 for 240.
- **Spam check.** It reads all of the owner's blacklist rules for each email.
- **Check queue.** It reads about 6 rows for each hidden email of the weeks since the start date, and about
  4 for each email that it returns.

Calls that a person starts:

- Other inbound, the unread filter, Archive, Starred, Spam, and Trash read conversations until they
  fill a page.
- Search reads the matches of all mailboxes, also when you search a small or empty mailbox.

Everything else that runs for each email or each API request should stay flat. If it grows, check that
all migrations are applied.

## Upgrades and rollback

For an upgrade, review dependency/configuration/migration changes, back up D1 when warranted, run
the complete local verification suite, and then run `vp run deploy` (not `deploy:first`). The deploy
task applies pending D1 migrations before uploading the new Worker. It does not rerun first-use
setup or replace secrets.

Preserve the Worker version identifier and migration/change record. Cloudflare Worker rollback can
restore an earlier code version, but it cannot undo D1 migrations or restore data removed from D1 or
R2. Do not delete the D1 database or R2 bucket during rollback.

If an owner-approved Email Routing or custom-domain change must be rolled back, manually restore the
recorded prior target/route and verify it separately. Messages received while `simple-inbox-cf` was
the active mail target remain in its D1/R2 and are not merged into a legacy store automatically.

## Alias and spam management

The mailbox dropdown offers **Other inbound** and **+ New inbox…**. Create an alias with a full email
address and set a forwarding destination, or leave it empty to disable forwarding. In Other inbound, opening a
conversation offers **Create inbox for this mailbox**, opening the creation form with its address filled in.
**Mailbox settings** can turn **Show as an inbox** off to hide an existing alias and stop its forwarding.
No action creates Cloudflare routing rules; the existing catch-all must already route that domain.

**General settings** contains appearance preferences and the installation owner's shared **Spam blacklist**. Add a receiving mailbox address, sender
address, or sender domain. Domain rules include subdomains. Matching future mail is stored in Spam,
never forwarded. Rules match addresses, not display names, and do not authenticate a sender.
The conversation **Spam** action asks whether to block the sender address or the entire sender domain
before moving the conversation to Spam. For multiple incoming senders, choose which sender to block.
**Block mailbox** in **Mailbox settings** adds that receiving address to the blacklist in one click.
It hides the mailbox from the dropdown and groups its mail under Other inbound. Existing messages, including the open conversation, remain unchanged; future mail goes to Spam without forwarding.
For an address in Other inbound, open its conversation and choose **Mailbox settings**. Removing the rule restores its prior dropdown visibility.
Cancel in the sender confirmation leaves the conversation and blacklist unchanged. **Not spam** restores messages but leaves
blacklist rules intact; remove a rule separately in **General settings** to allow future mail.

Migrations 0004–0006 preserve existing inbox visibility/forwarding, backfill message inbox membership
from direction and archive state, and create the blacklist table. Newly discovered aliases start
quiet. Existing read state and mail remain intact. Review existing aliases in Settings to hide those
that should become Other inbound. Spam and Trash have no automatic expiration; a Worker
rollback cannot recover deleted mail. The migrations are additive and keep legacy workflow columns
for compatibility, but the UI and public API no longer expose workflow statuses.

## Agent API tokens upgrade

Migration `0009_scoped_api_tokens.sql` adds token-to-mailbox grants, an explicit all-mailboxes flag,
and token ownership for attachment uploads. Existing manually provisioned tokens retain their prior
all-mailbox access, still limited by the owning user's memberships. No new secret, Cloudflare binding,
DNS change, or resource is required. Deploy with the normal upgrade command, in the order below.

### What the deployment does

`vp run deploy` runs these steps and stops at the first one that fails:

1. It builds the new Worker.
2. It applies the pending D1 migrations: 0009, then 0010.
3. It uploads the new Worker.

The old Worker keeps serving until the upload finishes. It works on the new schema: it ignores the new
table and columns, and existing tokens can still read, upload, and send. Migration 0010 only adds
indexes. See [Row-read indexes upgrade](#row-read-indexes-upgrade) for the rows that it reads and
writes.

### Before you deploy

1. Record the ID of the live Worker version:

   ```sh
   vp exec wrangler deployments status --config wrangler.jsonc
   ```

2. Record a D1 Time Travel bookmark of the database before the migration:

   ```sh
   vp exec wrangler d1 time-travel info DB --config wrangler.jsonc
   ```

3. Check that the list of pending migrations contains 0009 and 0010:

   ```sh
   vp exec wrangler d1 migrations list DB --remote --config wrangler.jsonc
   ```

4. Pause agents that upload attachments with an API token. See
   [Uploads in progress](#uploads-in-progress).
5. Run `vp run deploy`.

In a terminal, Wrangler asks before it applies the migrations. To stop the deployment there, press
Ctrl+C. Do not answer "no". Wrangler then skips the migrations without an error, and the deployment
uploads the new Worker onto the old schema. On that schema, API tokens and uploads fail with `500`.

### Staged release

You can also upload the new version with 0% of the traffic and switch the traffic later. Run the
`migrations list` command before the switch. No migration may be pending. If 0010 failed, 0009 is
already applied. Keep the agents paused until after the switch, then check that the new version has
100% of the traffic.

### After you deploy

1. Run the `deployments status` command again. The new version must have 100% of the traffic.
2. Run the `migrations list` command again. It must print `No migrations to apply!`.
3. Compare the two counts. They must be equal until you create a selected-inbox token:

   ```sh
   vp exec wrangler d1 execute DB --remote --config wrangler.jsonc --command "SELECT count(*) AS tokens, count(*) FILTER (WHERE all_mailboxes = 1) AS all_inbox_tokens FROM api_tokens"
   ```

4. Call `GET /api/v1/mailboxes` with an existing token that has the `read` scope. It must return `200`
   and the same inboxes as before.
5. Resume the paused agents.

### Uploads in progress

An upload belongs to a token only if the new Worker created it. Files that a token uploaded through the
old Worker have no token, also when they were uploaded after the migration.

- The token cannot continue, complete, or attach such a file. The API returns `404` with the code
  `attachment_not_found`. The client must upload the file again, starting with `POST /api/v1/uploads`.
- The owner's web session can still continue, complete, and attach the file.
- Files that are already attached to sent mail keep their download links.

### Roll back the Worker

A Worker rollback does not undo 0009 or 0010, and it does not need to. Migration 0009 only adds a
table and two columns, and 0010 only adds four indexes. The old Worker runs with the indexes, so leave
them in place. But the old Worker also ignores the inbox selection of a token. **On the old Worker, an
active selected-inbox token reaches every inbox of its owner.**

1. Revoke all selected-inbox tokens in **General settings → API tokens**. If you cannot use that
   screen, run:

   ```sh
   vp exec wrangler d1 execute DB --remote --config wrangler.jsonc --command "UPDATE api_tokens SET revoked_at = max(created_at, unixepoch() * 1000) WHERE all_mailboxes = 0 AND revoked_at IS NULL"
   ```

2. Check that the count is 0:

   ```sh
   vp exec wrangler d1 execute DB --remote --config wrangler.jsonc --command "SELECT count(*) AS active FROM api_tokens WHERE all_mailboxes = 0 AND revoked_at IS NULL"
   ```

3. Roll back to the version that you recorded:

   ```sh
   vp exec wrangler rollback <old-version-id> --config wrangler.jsonc
   ```

4. Run the `deployments status` command and check that the old version has 100% of the traffic.

To return to the new Worker, run `vp run deploy`. It does not apply 0009 or 0010 a second time. Revoked
tokens stay revoked, so create new ones.

A rollback also brings back the secret values of the old version. Wrangler asks you to confirm if a
secret has changed since then. If `AUTH_TOKEN_PEPPER` has changed, sessions and API tokens from before
the change can work again.

Cloudflare can roll back only to the 100 most recent versions, and it can delete versions that are older
than 30 days.

### If the migration step fails

The deployment stops before the upload, and the old Worker keeps serving. Wrangler rolls back the
migration that failed and keeps the earlier ones.

1. Run the `migrations list` command:
   - If the list contains 0009 and 0010, no part of either is applied.
   - If the list contains only 0010, 0009 is applied and none of the four indexes exist. The old Worker
     works in this state. The new Worker also gives correct results in this state, but it reads more
     rows.
2. Correct a login, permission, or connection error, then run `vp run deploy` again.
3. If the SQL itself fails, stop there. Do not edit a migration and do not run its statements by
   hand. Keep the old Worker and report the error.

If only the upload fails, both migrations are applied and the old Worker still serves. Run
`vp run deploy` again.

### Restore the database with Time Travel

Do not use Time Travel for a faulty Worker or a token problem. Use it only when stored data is damaged.

A restore replaces the whole database with its state at the bookmark. D1 loses all later mail, send
records, sign-ins, settings, and tokens. The raw mail stays in R2, but no command loads it back into D1.
A restore also undoes each later revocation, so you change `AUTH_TOKEN_PEPPER` first. This change ends
every session, sign-in link, and API token, in the current database and in each state that you restore.

A bookmark works for 30 days on Workers Paid and for 7 days on Workers Free.

1. Check that the new Worker is the newest upload and has 100% of the traffic. If not, run `vp run deploy`
   first. `versions list` shows when each version was created:

   ```sh
   vp exec wrangler versions list --config wrangler.jsonc
   vp exec wrangler deployments status --config wrangler.jsonc
   ```

2. Enter a new random value of at least 32 bytes for the secret:

   ```sh
   vp exec wrangler secret put AUTH_TOKEN_PEPPER --config wrangler.jsonc
   ```

   This command deploys a new version. **From here on, do not roll the Worker back to an earlier version,
   even if you undo the restore.** A rollback brings back the old secret, and with it the revoked sessions
   and tokens.

3. Check that the new version has 100% of the traffic. Call `GET /api/v1/mailboxes` with a token that
   worked before. It must return `401`. Reload the web app. It must ask you to sign in. If one of these
   checks fails, stop.
4. Restore the database:

   ```sh
   vp exec wrangler d1 time-travel restore DB --bookmark=<bookmark> --config wrangler.jsonc
   ```

   Save the previous bookmark that Wrangler prints. To undo the restore, restore to that bookmark.

5. Apply the migrations again immediately:

   ```sh
   vp exec wrangler d1 migrations apply DB --remote --config wrangler.jsonc
   ```

   If the bookmark is from before 0009, API tokens, uploads, and all attachment downloads return `500`
   until this step is done. Public attachment links are included. Reading and receiving mail still work.

6. Sign in again and create new tokens.

### Create and use tokens

In **General settings → API tokens**, create a named token, select its scopes and inboxes, and copy
the secret once. Defaults are read-only, selected inboxes, and 30-day expiry; owners can select no
expiry. The token cannot be recovered later. Revoke a lost token and create a replacement. If creation
is interrupted, reload the token list and revoke any token whose secret you did not receive. Revoking
blocks subsequent authentication; it does not cancel a request already running.

Only the signed-in installation owner can list, create, or revoke tokens. Bearer tokens cannot manage
other tokens. Selected inboxes are a fixed set; new inboxes are included only by the explicit **All
current and future inboxes** option. Tokens remain subject to current mailbox memberships. A token
with no remaining grants has no inbox access. Expiry and revocation affect credentials only; they do
not remove mail, attachments, or public attachment links.

Selected-inbox tokens cannot create inboxes or access shared blacklist rules, even with `settings`.
The existing `settings` scope still combines mail organization with mailbox settings, including
forwarding changes, for permitted inboxes. It is not a mail-organization-only permission.

Uploads created using an API token can be continued and attached only by that same token or the
owner's web session. Tokens cannot take over existing session uploads or another token's uploads.
Completed uploads and mail remain retained indefinitely. Public attachment links remain bearer
capabilities independent of API-token grants and revocation.

## Row-read indexes upgrade

Migration `0010_row_read_indexes.sql` adds four indexes and changes no data. Every Worker returns the
same results with or without them, and the old Worker needs no change.

Building the indexes reads and writes these rows once:

| Rows    | Expected                                                                                      |
| ------- | --------------------------------------------------------------------------------------------- |
| Read    | 4 for each conversation, 2 for each message, and 1 more for each new index entry of a message |
| Written | 2 for each conversation, and 1 for each new index entry of a message                          |

A message has one new index entry if it is outbound, and one if it has a provider Message-ID. So the
migration reads at most 4 rows for each message and each conversation, and writes at most 2. On local
D1, 4,000 conversations with 12,000 messages took 56,570 rows read and 24,004 written.

You can drop the indexes without losing mail: `threads_mailbox_order_idx`,
`threads_subject_mailbox_order_idx`, `messages_provider_message_idx`, and `messages_outbound_raw_idx`.
Do this only if they cause a problem, because every mailbox poll and inbound email then reads more rows
again. Wrangler still records 0010 as applied, so you must create them again by hand.

## Mail sorting

Mail sorting is off by default. While it is off, the Worker sends nothing to Google. [SECURITY.md](../SECURITY.md#mail-sorting-and-google)
lists what the Worker sends when it is on.

Migration `0011_mail_sorting.sql` adds three empty tables, one index, and the empty column
`messages.low_priority_at`. It rebuilds no table and changes no stored row. The normal upgrade command
applies it. Sorting stays off after the upgrade.

`vp run sorting` manages the versions and the mode. It uses the local database. Add `--remote` to use the
deployed one. Each command that writes reads the result back. You can safely repeat `use` and `mode`.

### Turn sorting on

1. Add the secret. Use a key from a paid Gemini project. This command deploys a new Worker version:

   ```sh
   vp exec wrangler secret put GEMINI_API_KEY --config wrangler.jsonc
   ```

2. Write the default document to a file outside the repository:

   ```sh
   pnpm --silent sorting default > ../sorting.json
   ```

3. Edit the file:
   - `products`: one line about the product of each mailbox, such as
     `{ "match": "support@example.test", "line": "Notewell, an iPhone app that turns audio recordings into text." }`.
     `match` is an address or a whole domain. An address wins over a domain.
   - `senderRules`: fixed labels, such as
     `{ "kind": "domain", "value": "news.example.test", "label": "low_priority" }`. `kind` is `sender` or
     `domain`. A domain includes its subdomains.
4. Save the file as a version. The command refuses a product address that is not a mailbox, and it prints
   the number of the version:

   ```sh
   vp run sorting save ../sorting.json --note "First version" --remote
   ```

5. Make that version the live one, then watch only. Labels are stored, and all mail arrives as before:

   ```sh
   vp run sorting use 1 --remote
   vp run sorting mode watch --remote
   ```

6. Read the labels through [the API](../apps/web/content/docs/api.mdx#mail-sorting). When they are right, turn hiding on:

   ```sh
   vp run sorting mode on --remote
   ```

### Turn sorting off

```sh
vp run sorting mode off --remote
```

The next email is not sorted. Mail that is already hidden stays in Low priority or Spam, and labels stay. To
remove the key too, run `vp exec wrangler secret delete GEMINI_API_KEY --config wrangler.jsonc`.

### Go back a version

A saved version never changes. List the versions, then switch to an older one:

```sh
vp run sorting status --remote
vp run sorting use 1 --remote
```

New mail uses that version at once. Labels on stored mail do not change.

### Compare two versions

Before a changed version goes live, compare it with the live one. The command shows what the change does to
mail that the owner or an agent already judged, and to the last 30 days of mail. It changes nothing in Simple
Inbox.

**This command sends stored mail to Google, also while sorting is off.** Each email goes out twice, once for
each version. [SECURITY.md](../SECURITY.md#mail-sorting-and-google) lists what a request contains.

#### Set up

Let a secret manager set these variables, so that no value is in your shell history:

| Variable                    | Value                                                           |
| --------------------------- | --------------------------------------------------------------- |
| `SIMPLE_INBOX_API_BASE_URL` | The address of Simple Inbox with `/api` at the end              |
| `SIMPLE_INBOX_TOKEN_READ`   | An API token for all inboxes with the `read` scope and no other |
| `GEMINI_API_KEY`            | A key from a paid Gemini project. Only `compare` needs it       |

Keep the files of this guide in a private place. The commands refuse to write into a copy of this repository,
because the list and a real version must not become public. They also never replace a file.

#### Run it

1. Make the first list. Do this once:

   ```sh
   pnpm --silent sorting:evals list ../private/list.jsonl
   ```

   The list holds mail that the owner marked as spam, mail that a sender or domain rule caught, mail that the
   owner moved by hand, and mail that the owner answered. It keeps at most two junk emails per sender.

2. Write the live version to a file, then change that file:

   ```sh
   pnpm --silent sorting:evals live ../private/new.json
   ```

3. Compare the two:

   ```sh
   pnpm --silent sorting:evals compare --list ../private/list.jsonl --new ../private/new.json
   ```

If Simple Inbox has no live version, start from `pnpm --silent sorting default`. Then pass the document that
counts as live with `--live <file>`.

`--days` sets another number of days. `--until` sets the end of the period. The report prints the end that it
used. To repeat a run on the same mail, pass that time as `--until`.

#### Add an entry

An agent that judges an email adds one line to the list. The line holds no sender, no subject, and no text:

```text
{"messageId":"01996f7a-7bcd-7abc-8def-3123456789ab","threadId":"01996f7a-7bcd-7abc-8def-2123456789ab","label":"support","reason":"asks for a refund","decidedBy":"agent"}
```

- `messageId` and `threadId` come from [the check queue](../apps/web/content/docs/api.mdx#check-queue) or from a
  conversation.
- `label` is `support`, `worth_reading`, `low_priority`, or `spam`. `real` means Support or Worth reading. An
  answer by the owner proves only that.
- `reason` is one line of at most 200 characters without an `@`. Do not quote the email.
- `decidedBy` is `owner` only if the owner decided. The report counts the two apart.

#### Read the report

- **Judged mail.** For each version: how much real mail and how much junk is hidden, to check, or shown. Real
  mail that is hidden is the worst mistake.
- **All mail of the period.** For each version: hidden and shown mail, the check queue, the calls, and the cost.
  Mail that a blocking rule caught is counted as blocked, and Gemini is not asked about it.
  An email that the Worker could not parse counts as shown, because no version ever judges it. `list` leaves such
  mail out and prints how many.
- **Changes.** Each email whose label or place changes, with its IDs and the percentage for Spam and Low
  priority together. Real mail that only the new version hides comes first.
- **Held back.** A third of the list. An entry is in it when the last 12 characters of its message ID, read as a
  hexadecimal number, divide by 3. The report gives only totals for it. Do not look up or open a held-back email
  to improve a definition. Otherwise the totals no longer show how a version does on mail that nobody tuned it
  for.

The last line is the verdict:

| Verdict        | Exit code | What to do                                                                                                                                                |
| -------------- | --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `REJECT`       | 2         | The new version hides more real mail than the live one. Change it, or drop it.                                                                            |
| `NO VERDICT`   | 1         | An email got no answer, or a list entry cannot be read. Correct the entry, or run the command again. Every other error also ends with code 1.             |
| `NOT REJECTED` | 0         | Show the owner every listed email. Save the version and switch to it only after the owner agrees. The counts alone can miss a version that is too strict. |

Two limits:

- A spam mark on an email that sorting never labelled counts as the owner's, also if an API token made it. Simple
  Inbox does not store who made it.
- An email that Gemini labels near a cut-off can change between two runs of the same version. To see how often,
  pass the live version as `--live` and as `--new`.

### Failed calls

A failed call never holds back an email. Structured logs contain `mail.sorting.failed` with a code, and
`message_labels.failure` stores the same code for each email that needed a call:

| Code                                                | Meaning                                                     |
| --------------------------------------------------- | ----------------------------------------------------------- |
| `timeout`                                           | No complete answer within 3 seconds                         |
| `http_429`, `http_500`, and other `http_` codes     | Google answered with that status                            |
| `network_error`, `invalid_answer`, `internal_error` | The call, the answer, or the check of a conversation failed |
| `no_key`                                            | `GEMINI_API_KEY` is missing                                 |
| `version_invalid`                                   | The Worker cannot read the live version                     |
| `settings_unreadable`                               | The Worker cannot read the settings. Only in the logs       |

### Check the model

This command sends 36 made-up trick emails and 9 made-up customer emails to Google. It fails unless all 36
are Spam and all 9 are Support. It reads `GEMINI_API_KEY` from the environment. Let your secret manager set
it, so that the key is not in your shell history:

```sh
vp run sorting:check-model
```

### Roll back the Worker

A Worker rollback does not undo 0011, and it does not need to. The older Worker does not sort mail and does
not know the Low priority folder:

- Mail that is hidden as Low priority is in All Mail and in Archive, and not in the Inbox.
- Mail that sorting put in Spam stays in Spam.
- Moves that you make there store no owner label.

Turn sorting off before you roll back only if it must stay off after you return to the new Worker.
