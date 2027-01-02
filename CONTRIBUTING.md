# Working on Stockbridge

Odoo uses the Inventory table and selectors, the account picker, the existing server polling loop implementation, workspace credential protectors, stock policy and saved marketplace reservations. `src/client/screens/OdooScreen.tsx` supplies account and inline Inventory controls. `src/server/odoo-service.ts` serializes owner commands and scheduled checks. Both channels use `website-reservations.ts` for outstanding website commitments in Tally units. Keep the saved Flipkart seller check separate to avoid counting the same order twice. See `odoo-policy.ts` for decisions, `odoo-key.ts` for key storage and `src/adapters/odoo.ts` for JSON-2. Offline restore uses `src/server/storage/odoo-channel.ts` to merge local and backup shops by hostname with all Odoo writes paused. Single-shop data remains readable. Multiple shops share a serialized polling loop and retain independent order ledgers and encrypted credentials. The optional single-row SQLite table `odoo_channel` is created on first save. No Odoo key belongs in SQLite, fixtures or builds. Run `npm test -- tests/odoo.test.ts` for isolated policy, service and adapter checks.

This is a conventional React and TypeScript application with a local Node.js backend and SQLite. A developer should be able to understand a change from the source, tests and these documents without this project's chat history.

The current build reads Tally stock, persists mapped pack sizes, publishes reviewed Inventory quantities and updates eligible Flipkart destinations after Tally changes. Marketplaces also supports direct Flipkart stock and price edits. See [README](README.md) for coverage and [customer setup](docs/customer-setup.md) for operating steps. Development tests use local fixtures.

Before implementation, follow the [documentation workflow](docs/agents/documentation.md) to select the relevant requirements, decisions and integration evidence. Use the same workflow to update affected docs alongside the change and record the documentation impact at handoff.

New to development or React? Start with [Development basics](docs/development-basics.md), then follow [a dashboard request through the API and SQLite](docs/request-walkthrough.md). These learning notes explain the current source; this guide remains authoritative for development commands and [README](README.md) for delivered capabilities.

## Start with the sample workspace

Use Node.js 24 and the npm scripts in [package.json](package.json) as the normal development commands. Install the pinned dependencies with `npm ci`. Then, from the project root in PowerShell or a compatible shell:

```sh
npm run build
npm run demo
```

Open `http://127.0.0.1:4311`. Sample data lives in `.data/demo.sqlite`, separate from the customer's live database. Keep one server running per workspace. To stop the demo from another terminal in this checkout, run `npm run demo:stop`. It uses the demo's saved instance record and waits for shutdown. If you started the demo with a custom `STOCKBRIDGE_DATA_DIR`, use the same absolute folder when stopping it.

**Sample Tyres · Integration** has two Flipkart sellers, **Sample Retail** and **Sample Outlet**, with bill matching and starting stock configured. Their shared touring tyre has 24 units in Tally and two kept back. Retail has sample sales in all five fulfilment types, including an unmapped order and a bill with a mistyped reference. The demo adds this company once to fresh and existing sample workspaces. Its orders are dated when the sample company is added. **Tracked orders** uses the saved start date, while the setup preview uses the date range you choose. Later restarts preserve your edits.

The optional Windows launcher, [scripts/app.ps1](scripts/app.ps1), selects the project-local Node runtime when available and delegates to the same npm scripts. Use it when intentionally selecting that runtime; prefer npm directly when the terminal already uses Node.js 24. The launcher neither installs dependencies nor rebuilds before starting.

## Build and reload behavior

For the hosted sign-in page and Windows connector download, run `npm run demo:hosted` to build and open the [local hosted shop](docs/hosted-development.md). Run `npm run dev:hosted` when you want that shop to update as you save source files. Both commands use the same saved development workspace and login.

`npm run build` compiles TypeScript and replaces the generated dashboard in `dist/web`, clearing assets from previous builds. `npm start` and `npm run demo` execute the compiled server in `dist/src` and serve the built dashboard in `dist/web`. Neither run command rebuilds or watches source files, so starting without rebuilding uses the previous build.

For backend changes, stop the demo with `npm run demo:stop` or press Ctrl+C in its original terminal. Run `npm run build`, then restart it with `npm run demo`. Use `npm start` only for the intended real workspace. Keep one backend per database running. The database survives a normal stop/restart.

For frontend editing, keep the built Demo backend running in one terminal, and run `npm run dev` in a second terminal. Open the address printed by Vite. Frontend changes reload there automatically; opening port 4311 instead shows the built dashboard, not the development page. Vite forwards `/api` requests to the Demo backend on port 4311, as configured in [vite.config.ts](vite.config.ts).

`npm run dev` watches only the frontend. Backend changes, including shared code used by the backend, still need a build and backend restart. When checking the built dashboard after frontend-only changes, rebuild and refresh the browser. Stop the demo with `npm run demo:stop` and the Vite frontend with Ctrl+C in its own terminal.

## Where to make a change

| Change                                          | Start here                                                                |
| ----------------------------------------------- | ------------------------------------------------------------------------- |
| Navigation and shared page frame                | `src/client/App.tsx`                                                      |
| Inventory table, filters, drafts or review      | `src/client/screens/` and `src/client/selectors.ts`                       |
| Activity, connections or settings presentation  | The corresponding screen under `src/client/screens/`                      |
| Reused buttons, dialogs and formatting          | `src/client/components.tsx` and the focused client helpers                |
| Request routes and public error responses       | `src/server/http.ts`                                                      |
| Inventory commands and proposal validation      | `src/server/service.ts` and its inventory helpers                         |
| Physical stock and Flipkart tyre arithmetic     | `src/domain/stock-policy.ts`                                              |
| Allowance consumption arithmetic                | `src/domain/allowance.ts`                                                 |
| Reading Tally XML                               | `src/adapters/tally.ts`                                                   |
| Flipkart token transport and expiry             | `src/adapters/flipkart.ts`                                                |
| Flipkart returns, package receipts and claims   | `src/adapters/flipkart-billing.ts`, `src/server/seller-returns.ts`        |
| Local protected credentials and connection      | `src/server/flipkart-credentials.ts`, `src/server/flipkart-connection.ts` |
| Importing stock observations                    | `src/server/stock-refresh.ts`                                             |
| Poll timing, overlap and backoff                | `src/server/polling.ts`                                                   |
| Diagnostic files and internal error details     | `src/server/diagnostics.ts`                                               |
| Settings and verified backups                   | `src/server/settings.ts`, `src/server/backups.ts`                         |
| Database transactions and records               | `src/server/store.ts`, `src/server/storage/`                              |
| Runtime paths, workspace ownership and shutdown | `src/server/runtime.ts`, `src/server/main.ts`                             |
| Windows launch controls and package generation  | `src/desktop/launcher.ts`, `scripts/package-pilot.mjs`                    |
| Shared request/result records                   | `src/shared/contracts.ts`                                                 |

Marketplace account/listing screens are in `src/client/screens/MarketplacesScreen.tsx`, `MarketplaceAccountForm.tsx` and `MarketplaceListingEditor.tsx`. The backend is `src/server/marketplace-service.ts`, `marketplace-catalog.ts`, `marketplace-publication.ts` and `marketplace-http.ts`. Transport is in `src/adapters/flipkart-listings.ts`, shared contracts in `src/shared/marketplace-contracts.ts`, and persistence in `src/server/storage/marketplace-records.ts`.

## Trace one stock change

1. The Tally adapter reads a company-scoped stock item and validates its external identifiers. The stock-refresh module saves an observation through the store. No Tally records are written.
2. The dashboard reads an application snapshot through `/api/state`. The snapshot is a view assembled from stored records; it is not the database schema.
3. **Calculate** uses the selected listings or, with no selection, all filtered listings across pages. It sends the company and captured listing IDs to `/api/calculate`. The server skips paused destinations before checking stock for the calculation.
4. `completePacks` converts available base units into complete packs. `advertisedPacks` applies the listing's optional minimum of five and **Advertise 100** to that original count. Flipkart applies any remaining sales allowance last. Odoo's `shopQuantity` keeps visibility and order accounting tied to real sets.
5. Calculate replaces each eligible listing’s saved proposal with a fresh calculation. **Resume sync** prepares a proposal for a paused destination. [Recent reservation checks](src/server/saved-calculation.ts) can supply the draft under [ADR 0020](docs/adr/0020-reuse-recent-reservations-for-resume.md). Typing a quantity or using **Set to zero** stages a manual quantity and a pause. Drafts survive restart. The review identifies which sync action Publish will apply.
6. **Review** returns the captured listing destinations and the intended sync changes. **Discard** removes that row's saved proposal. **Publish** starts a separate verification batch. Live publication of a positive calculated quantity rechecks the company’s covered orders, sales bills, Tally stock and destination. A reviewed figure that differs from the available-stock calculation requires a new decision. Automatic updates use the available-stock calculation directly.

`GET /api/publish/progress?reviewId=…` returns the current eligible row and total while that review is publishing. The original `POST /api/publish` returns the results. Polling progress starts no additional stock checks.

Read-only publication checks load current stock without activity history. [Store](src/server/store.ts) saves status changes for a single marketplace request and its business activity in one SQLite transaction. Accepting a proposal, saving a listing observation or restoring pending work after rejection still uses the full Inventory and marketplace transaction.

Example: four physical tyres can supply two pairs. The agreed advertising rule proposes five for that pair listing. A manual draft of one stages one pair for publication. After successful Publish the destination is paused, so the next Tally refresh leaves the seller's quantity in place.

## Hosted pilot development

The Windows connector package uses the matching Node 24 runtime. The worker task runs Node directly, and the recovery task runs Windows PowerShell with a hidden window. This avoids the unsigned custom launcher that Windows Application Control blocked on a local installation. A worker console may appear. The tasks no longer use the launcher's Windows job object for process-tree cleanup.

The extracted connector rehearsal checks the direct worker and recovery task definitions and simulates task registration, startup retries, stopping, repair and removal in a temporary profile. It also stops and restarts the worker and closes and reopens a simulated Tally company while the worker stays running. Real sign-in and sleep/resume still require [Windows acceptance checks](docs/hosted-pilot.md#check-the-connector-after-a-windows-restart).

For a persistent local test shop with HTTPS, simulated Tally and the packaged connector, follow [hosted development on Windows](docs/hosted-development.md). It covers both Linux containers and the Windows-native fallback.

The [hosted pilot guide](docs/hosted-pilot.md) covers each shop’s Compose deployment, login, credential key and migration. Run `npm run verify`, then `npm run package:connector` and `npm run test:connector` on Windows x64. The connector check uses the extracted ZIP, a temporary HTTPS workspace and a local Tally fixture. It leaves the user’s installed connector and scheduled tasks alone.

## Preserve the business rules

Read [GLOSSARY](GLOSSARY.md) for names and [the approved architecture](docs/design/architecture.md) for decisions. In particular:

- Companies never share stock by matching names.
- Unknown stock stays unknown; read failure must not become zero.
- Pack arithmetic and marketplace advertising policy remain separate.
- Selected listings take precedence over filters. A disappeared selection must not expand an action to every remaining listing.
- Pause and stock policy are separate. Publishing a manual quantity pauses that destination and preserves any existing allowance. Calculate skips paused destinations and preserves their proposals. Only **Resume sync** can stage a resume, including when the fresh quantity is zero.
- Only an approved order for the exact listing can consume its allowance. Purchases and cancellations do not refill it automatically.
- No source refresh, retry or draft edit silently enables marketplace publishing.

## Code should explain itself

- Use a plain hyphen (`-`) for separators and empty-value placeholders in UI text, previews and documentation. Avoid em dashes; use a colon, comma or full stop when clearer.
- Use business names from the glossary. Prefer an explicit function name over a boolean argument whose meaning the caller must guess.
- Keep each screen's state near that screen. Keep transport, scheduling and filesystem work out of the stock-rule functions.
- Use ordinary functions and explicit types. Add another module when it owns a coherent responsibility, rather than moving every helper into a separate file.
- Comments explain a business constraint or a non-obvious recovery decision. Avoid comments that repeat the next statement.
- Make asynchronous success and failure visible to callers. A dialog closes only after its requested action succeeds.
- Keep public errors simple; preserve sanitized internal causes and request identifiers in Diagnostics. Never log credentials or full customer payloads.
- Keep customer-specific rules named and scoped. HingadTyre's tyre-pack assumptions must not become an implicit rule for every future marketplace.

## Run the checks

```sh
npm run format
npm run verify
```

`format` applies the checked-in Prettier rules. `verify` checks formatting, runs ESLint, compiles and runs tests, then builds the dashboard. The same checks are configured for GitHub Actions. They do not contact Tally or Flipkart: external responses are exercised through local fixtures or injected test readers.

Tool versions are pinned together: TypeScript 6.0 is supported by the selected TypeScript ESLint release. The `minimatch` override selects the patched matcher used by lint tooling for [GHSA-g3hv-75wg-m249](https://github.com/advisories/GHSA-g3hv-75wg-m249). Recheck and remove that override when the upstream tools depend on the patched release themselves; run the full checks after dependency changes.

Add a regression for behaviour that could break: wrong company scope, discarded draft, duplicate allowance consumption, failed migration, overlapping polls or lost error information. Test outcomes through the module's normal interface. Formatting-only changes do not need their own tests.

## Test organization and scope

Keep the current tools: Node's `node:test` runner and `node:assert/strict` for all tests, with React Testing Library and jsdom for frontend interactions. Test files mirror their primary source module under `tests/`:

| Source module                           | Test file                                      |
| --------------------------------------- | ---------------------------------------------- |
| `src/domain/stock-policy.ts`            | `tests/domain/stock-policy.test.ts`            |
| `src/domain/allowance.ts`               | `tests/domain/allowance.test.ts`               |
| `src/adapters/tally.ts`                 | `tests/adapters/tally.test.ts`                 |
| `src/server/service.ts`                 | `tests/server/service.test.ts`                 |
| `src/server/storage/migrations.ts`      | `tests/server/storage/migrations.test.ts`      |
| `src/client/App.tsx`                    | `tests/client/App.test.tsx`                    |
| `src/client/screens/QuantityEditor.tsx` | `tests/client/screens/QuantityEditor.test.tsx` |

Keep cross-module scenarios with the entry point being exercised: HTTP routes with `http`, database transactions with `store`, and full dashboard interactions with `App`. Reusable test setup belongs in `tests/support/`. A source file does not need a separate test just to exist; test meaningful public behavior and avoid duplicating cases already covered through a caller. Use descriptive scenario names, with normal operation, important validation and recovery cases where relevant. The test files are the scenario list; do not maintain a second case-by-case catalog in documentation.

From the project root in PowerShell or a compatible shell:

```sh
npm test
npm test -- tests/client
npm test -- tests/domain/stock-policy.test.ts
```

These are alternative commands: run everything, the frontend folder, or one mapped source test. `npm test` compiles the TypeScript first; the small [test launcher](scripts/run-tests.mjs) then maps current test source paths to compiled JavaScript and invokes Node's test runner. It ignores stale compiled copies of moved/deleted tests and fails if a requested path matches no test sources. Keep the npm script as the entry point so tests never accidentally run against an old build. On Windows, when the selected tests include the credential store, the launcher runs that file first so its PowerShell helpers start without competing with browser simulations. The remaining files run with up to four workers. Both groups must pass.

Frontend tests simulate browser interactions in jsdom. Backend tests use isolated temporary databases and local HTTP fixtures/injected transports; they do not read customer data or contact real Tally/Flipkart services. Marketplace fixtures exercise account isolation, complete imports, direct field/location edits, per-SKU results, readback and uncertain recovery. These establish local behavior, not real account approval or API compatibility. Customer-machine synchronization, order reconciliation, installer and full production recovery remain unfinished.

## Seller-owned Flipkart authentication

This implementation uses the seller-owned Self Access route in [ADR 0004](docs/adr/0004-seller-owned-flipkart-self-access.md). HingadTyre confirmed internal own-account use; independent-seller distribution eligibility remains separate. Its application displayed Pending on 2026-11-08, a historical observation rather than a current approval check. Direct marketplace Apply is implemented; the remaining live verification gates are in [Flipkart validation](docs/integration/flipkart-validation.md).

Each added account owns a connection and a credential store under `marketplace-credentials/<account-id>/`. Existing saved primary credentials are adopted in place. The Windows credential store uses current-user DPAPI protection with the secret passed to its OS helper through standard input, never command-line arguments or environment variables. It keeps protected data outside SQLite and ordinary backups. Do not add a plaintext or browser-storage fallback for unsupported platforms. Demo accounts never contact Flipkart; tests inject protection/transport and never use live seller secrets.

The helper has up to 60 seconds to start PowerShell, load the Windows cryptography assembly and read its request. A readiness byte on standard output then starts a separate 10-second deadline for the protection operation and process exit. The credential store accepts the result only after a successful exit with valid Base64 output. The Windows launcher allows up to 90 seconds for a running child to open its dashboard, including the saved primary credential check. Workspace and offline restore paths on Windows must include the drive letter. Backup settings also accept a fully qualified network share.

`GET /api/flipkart/connection` returns public status only. `POST /api/flipkart/save` protects and replaces credentials without any Flipkart request, clears the previous token/check state, and leaves access unverified. `POST /api/flipkart/connect` verifies credentials before saving/replacement; `POST /api/flipkart/check` checks saved access after approval; `POST /api/flipkart/disconnect` removes it locally. Existing local request validation applies to mutations. Status exposes only state, a masked application hint, check/expiry times and a safe message. Neither the access token nor the saved secret may be returned through HTTP, included in a snapshot, logged, or placed in an ordinary backup. Local saved/verified states do not establish Flipkart's application approval state. Token issuance must not update the inventory account's verified identity or start publication.

The transport uses Flipkart's fixed production HTTPS token endpoint with `client_credentials`, rejects redirects and validates bounded responses. It uses returned expiry values and obtains replacement tokens when needed; there is no hosted callback or provider secret in this route. Credential operations are serialized so failed replacement preserves the prior saved credentials and a disconnect cannot be undone by an older in-flight operation. Shutdown must drain those operations before releasing workspace ownership. Keep public failures useful without reflecting submitted values or upstream payloads.

The account-scoped `/api/marketplaces/*` routes drive account tiles and listing editors. Legacy `/api/flipkart/*` routes remain for the primary connection. Account operations serialize credential changes, imports and writes. A complete refresh binds the seller across every result and rejects a changed seller or duplicate seller tile. Direct marketplace edits and stock recovery require a successful import in the current process and pause after a failed refresh. A temporary listing read failure preserves the existing seller verification for order checks and eligible inventory sync, including after a successful check of unchanged credentials. Failed authentication, credential changes and restart require a new verified import. Empty accounts cannot establish a new seller identity.

The listing adapter supports status-based product search and falls back on HTTP 404 to standard cursor-based search. Details are read in batches of ten. The standard path binds account continuity to exact authenticated listing identities. Direct Apply and Inventory publish serialize updates per account, check fresh observations, record attempts and read back stock. An uncertain attempt survives restart and blocks replay. The marketplace stock recovery review and approval routes require fresh evidence for the same destination and retain the original attempt in history. `/api/publish` requires a fresh, single-use Inventory review.

A validated direct stock edit records the attempt and pauses its mapped seller listing and location together. When the pickup already shows the requested quantity, Apply records confirmation without sending a stock update. A proven-complete or unsent direct edit recorded on a still-unmapped pickup can be closed by accepting its freshly verified stock. See the [direct recovery decision](docs/adr/0012-recover-direct-unmapped-stock.md). Existing sales allowances still apply. Positive live stock under Limited sales is blocked until order reconciliation exists or the seller explicitly confirms Auto policy. That policy change retains Pause and sends no stock itself. Price edits leave stock automation unchanged. Verify these paths alongside account isolation, secret exclusion, expiry, failed replacement, disconnect races and restore freshness. Live approval and token/listing/write acceptance still require separate evidence.

## Build the Windows pilot package

Build on Windows x64 with Node.js 24 and the pinned dependencies installed with `npm ci`. First check the version used by the terminal with `node --version`. The bundled runtime must be the same exact version: for example, if the terminal reports `v24.22.2`, download the [official Node.js v24.22.2 Windows x64 ZIP](https://nodejs.org/dist/v24.22.2/node-v24.22.2-win-x64.zip) and verify it against the [official v24.22.2 checksum list](https://nodejs.org/dist/v24.22.2/SHASUMS256.txt) (`ca1bff5d8ead13c9f2ea404a176db46bd430704d5b5113734049fa365e7799e2`). Extract it to `.tools/node-v24.22.2-win-x64`. For a different terminal version, use that exact version's archive at `https://nodejs.org/dist/<version>/node-<version>-win-x64.zip` and its `SHASUMS256.txt` in the same directory; do not use the moving latest-release download page. Alternatively, set `STOCKBRIDGE_NODE_DIR` to the extracted directory for the current PowerShell session. It must contain the matching `node.exe` and `LICENSE`; the builder verifies runtime version, platform and architecture. Do not substitute an unverified executable.

From the repository root in PowerShell:

```powershell
npm run package:pilot
```

This runs the full verification and build before producing a new timestamped folder and ZIP under ignored `releases/`. It bundles the runtime, compiled application and exactly the installed production dependencies recorded in the lockfile. Source tests, npm, development tools, credentials, `.data` and repository metadata are excluded. A manifest records the commit, uncommitted-change indicator, dependency/runtime versions and file hashes; a separate `.sha256` file covers the ZIP. Existing releases are retained. Package a reviewed clean commit for a traceable distribution; a dirty package is explicitly labelled.

`Read Me.html` is generated from [customer-setup.md](docs/customer-setup.md) as a standalone offline guide. Its section links work after extraction, and its external references open the public help pages. Internal documentation and seller research stay in the repository. Edit the customer guide, then rebuild the package. The build uses `marked`, escapes raw HTML and prohibits scripts in the generated page.

Run the extracted-package verification in PowerShell, replacing the example with the absolute ZIP path printed by the builder:

Packages with **Upgrade Stockbridge.cmd** also exercise same-PC upgrade of a running workspace and a stopped, populated older database. The check verifies the pre-upgrade safety copy, retained stock, settings and protected seller access, and refusal to create a workspace during upgrade. For packages that manage the desktop shortcut, it uses an isolated desktop to check the saved launch destination and protection of customer shortcuts. It also occupies the test dashboard port to exercise the post-migration error and retry, and checks a company with sync enabled and a paused listing with a remaining sales allowance.

```powershell
npm run test:pilot -- 'C:\path\to\Stockbridge-Pilot-<build>.zip'
```

This checks the ZIP checksum and all manifest files, extracts into a new ignored `releases/verify-pilot-*` folder, and uses only the bundled runtime from an unrelated working folder without Node/npm on its search path. An isolated database is configured to use a local Tally simulation before startup. The check covers empty live state, dashboard assets, repeated Start, settings, stock import, verified backup, refusal to restore while running, Stop, offline restore, restart/persistence and final shutdown. It also adds two accounts with dummy credentials using Save without verification, verifies separate protected files and disconnect isolation, and checks their persistence after restore/restart. It saves a `verification.json` receipt and retains the test files for inspection. The verifier gives the bundled server and launcher the same available loopback port through STOCKBRIDGE_DASHBOARD_PORT. Customer launches default to port 4310. Older packages that only support port 4310 require it to be available. All integration calls in this check use local fixtures. The `--` passes the ZIP argument to the verification script.

The launcher accepts `--no-browser` for automated verification. Its data-path override applies to that process/session only; normal customers use `%LOCALAPPDATA%\Stockbridge\Pilot\data` and double-click launch files. If two Start commands overlap, the second server exits with code 75 when the first already owns the workspace. Its launcher waits up to 90 seconds for that workspace’s verified dashboard. Upgrade always requires the process it started. A successful automated package check still needs the real Windows/browser/customer acceptance checks recorded in the release audit.

The installed runtime publishes loopback-only `/api/health`. The per-instance stop token lives only in the private runtime file and is never returned by health, written to logs or included in SQLite backups. Start/Stop verify the saved instance identity; they do not kill arbitrary process IDs. The runtime holds OS ownership before opening the database and releases it even after a crash. Windows and Linux ownership are supported; the portable package itself targets Windows x64.

A portable pilot is not the complete customer release. Record artifact checks and remaining gates in [release readiness](docs/release-readiness.md), and use its implementation/provider/customer evidence distinctions. No invitation or activation-code flow belongs in this release.

## Restore a pilot backup (support only)

The offline tool recovers the current pilot database; it does not implement production order/policy reconciliation. Obtain the data owner's approval for replacement, stop Stockbridge, and retain the existing files. It requires an existing destination workspace so that this machine's saved connection and backup-folder settings can be preserved. A fresh machine should first create its empty live workspace, configure its local settings, then stop before a supervised restore. The restore accepts verified backups from schema 2 through the [current schema version](src/server/storage/schema.ts) when the mode matches and the self-contained database has its adjacent manifest. Schema-2 backups contain no marketplace catalogue or attempts. Current verified seller bindings and unresolved work are retained when recovering the same workspace; a new workspace needs account setup/import.

Run from the extracted package folder in PowerShell. These are example paths; replace the backup filename with the owner's selected verified backup:

```powershell
$backupFile = 'D:\Stockbridge Backups\customer-approved-backup.sqlite'
$dataFolder = Join-Path $env:LOCALAPPDATA 'Stockbridge\Pilot\data'
.\runtime\node.exe .\scripts\restore-pilot.mjs inspect --backup $backupFile --mode live
```

`inspect` validates without replacing data and prints the backup date, schema, identities/counts and SHA-256 digest. Confirm those details with the owner. Copy the printed digest into the example below only when the intended replacement is approved:

```powershell
$previewDigest = '<SHA-256 printed by inspect>'
.\runtime\node.exe .\scripts\restore-pilot.mjs restore --backup $backupFile --mode live --data-dir $dataFolder --expected-sha256 $previewDigest --confirm-replace
```

The digest binds the action to that inspected file; `--confirm-replace` explicitly authorizes replacement instead of a merge. The command refuses a running workspace and mismatched/invalid backups, creates a verified pre-restore safety copy under the destination's `restore-backups` folder, prepares and validates replacement data, and uses a same-volume replacement while all database handles are closed. It preserves the selected backup and the safety copy. Do not delete database working files to bypass a refusal.

After success, start Stockbridge, discover/read Tally again, verify the restored company/items/mappings and make a fresh backup. Restored observations/drafts are stale, company automation is disabled, listings are paused, and inventory seller-account records are marked disconnected. The offline SQLite restore retains the destination workspace's existing Windows DPAPI credential files; it does not restore credentials from the backup. Access tokens exist only in memory, so use **Check saved access** after restarting. A moved/new workspace or another Windows user needs credential setup again. Marketplace seller bindings and unresolved attempts newer than the backup are retained. Listing identities and versions prevent old browser editors becoming valid again; account/listing freshness is cleared and incomplete attempts become uncertain without replay. Conflicting seller bindings or weaker current stock restrictions refuse replacement and require reconciliation. Refresh each account before Apply or Check result; a different seller is still rejected. This is not production order/policy reconciliation, and positive Limited sales updates remain blocked in live mode.

From a source checkout, `npm run restore:pilot -- inspect ...` and `npm run restore:pilot -- restore ...` provide the same commands after TypeScript compilation. Packaged support uses the bundled runtime above and needs no npm installation.

## Evolve the database safely

Schema 23 saves the last successful reservation input for each company, stock item and seller, plus the calculated quantity awaiting an automatic follow-up check. Migration uses each existing verified item's seller totals and original cutoff, including a verified zero. The first successful full check after upgrade supplies order-level detail. A change of tracking scope invalidates the saved inputs. An offline restore starts with fresh stock and reservation checks.

Schema 24 adds a paged view of each seller’s tracked orders and their Tally bill matches. Each saved check includes its setup signature, check cutoff, fulfilment results and most recent complete check time. Existing order observations survive the upgrade. The first tracked check populates the new view. Offline restore clears it alongside tracking history.

Schema 25 limits each company’s stock setup signature to its own stock mappings when a seller uses multiple Tally companies. The upgrade checks each saved signature against the previous calculation. A matching confirmation keeps its original tracking date, orders, last check and saved reservation inputs. Matching saved billing checks and pages also remain available. A previously unconfirmed setup still requires seller review.

Schema 26 saves the confirmed setup fields for comparison and tracks current pickup and package verification separately. During a verified catalogue import, an account that first reports its Flipkart seller ID can retain an otherwise unchanged stock setup when the catalogue proves continuity. Genuine ownership, mapping, conversion and billing changes still require review. The upgrade carries forward an exact legacy setup match. It can also recover a prior confirmation when the old fingerprint proves that only one seller’s ID or pickup verification changed and the same listing and product identities are recoverable. That recovery keeps the date and orders and requires fresh reservation checks. If the old fingerprint cannot be reproduced, the seller reviews the setup.

Schema 27 stores company quotation profiles, numbered drafts, previews and issued PDFs. Schema 28 adds a record of [deleted draft numbers](docs/adr/0018-preserve-deleted-quotation-numbers.md). Deleting a draft reserves its company, request ID and number in the same database operation. The number stays unavailable even after the last draft is deleted. Existing lines without a pending flag still require a numeric price for preview. Offline restore recovers quotations and number reservations as of the selected backup. Earlier backups cannot account for deletions made after the backup.

Schema 29 adds the shop's document library. [Documents](src/server/documents.ts) reserves bytes against a workspace limit of 500,000,000 and commits ordered chunks of up to 512 KiB. Unfinished uploads are invisible, expire after 30 minutes of inactivity and are discarded at startup. [Document HTTP routes](src/server/document-http.ts) stream original bytes as attachments. Only the chunk endpoint accepts binary POST requests, with the same dashboard and upload ownership checks as the other upload requests. The library query returns metadata only. [Previews](src/client/screens/DocumentPreview.tsx) run in the browser with bounded reads of text, images, PDFs and selected Office XML parts.

Manual backups use a [worker](src/server/storage/backup-worker.ts) with a separate read connection to copy, check and hash the database while stock checks continue. Ensure packaged builds include the worker. Restore validates folder relationships, names, quota and chunk lengths. Only completed files are restored. Backups from earlier schemas restore an empty library.

Schema 30 records the original username and role for [quotation creators](docs/adr/0021-quotation-creators.md). Backups preserve both fields. Upgrades and restores from earlier versions leave them empty, so only the owner can change those drafts.

Schema 31 records the creator of each file and folder. The server takes the username and role from the signed-in session when a transfer starts and checks both on every chunk, finish and cancellation. Backups from schemas 29 and 30 restore files and folders with an unknown creator.

Schema 32 adds a [returns register](src/server/storage/return-register.ts) for each Flipkart seller account, independent of Tally companies and billing rules. Offline restore recovers the selected backup’s observations, check dates, package receipts, prices, order payouts and SPF claims. It checks seller identity and advances each restored return’s version so an earlier browser edit cannot overwrite the recovered record. Backups before schema 32 restore an empty register.

The [return types](src/shared/returns.ts) separate Flipkart observations from owner edits. Store optional amounts in integer paise. A save replaces the complete follow-up for one return, so include unchanged package, claim and payment details. The [follow-up validator](src/server/seller-returns.ts) reads an older settlement date and reference as a settled claim with an optional ID. It leaves unknown amounts absent.

Keep schema definitions, record conversion and version upgrades in `src/server/storage/`. Add a numbered migration for a schema change; never reinterpret old rows just by changing a TypeScript interface. Validate legacy data before conversion, preserve a verified pre-upgrade backup, and apply the migration transactionally. Test both successful upgrades and failures that leave the old data intact.

Schema 4 added seller-confirmed pack sources and counts, company stock scope, the per-destination tyre rule and pending Tally changes. Schema 5 added billing rules and manual matches. Schema 6 records the company’s confirmed order-tracking start date, configuration signature, last successful check and observed order items by seller account. Schema 7 persists pending shared-stock checks and the finality of individual stock requests. Schema 8 retains each company’s latest stock-check issue separately from the time of its last success. Schema 9 converts existing zero holds to paused Auto listings and clears their pending automatic updates. Schema 10 records the reason when Resume cannot verify a new proposal. Schema 11 stores the marketplace identity of SKU mappings created before a location observation. Schema 12 stores Keep back from marketplaces in Tally base units for each stock item. Schema 13 records a pending first calculation for a listing mapped from tracked orders so a retry can finish after restart. Schema 14 stores the company’s billing start date and tracked Flipkart order observations by company, seller, fulfilment type and order item. A company with starting stock uses its existing confirmed date. Schema 15 retains the previous Tally unit when a positive keep-back quantity needs confirmation. Schema 16 requires one confirmation for positive keep-back amounts inherited from schemas 12 through 15. Schema 15 could retain a known previous unit, but did not distinguish a confirmed amount from an older amount with no recorded unit. Schema 17 saves whether publishing an explicitly calculated proposal will resume its destination. Upgrade preserves existing drafts without granting them permission to resume. Schema 18 adds the time of the last complete tracked order and bill check for each company and seller. Earlier versions have no verification time to backfill. Schema 19 saves the last verified reservation balance and latest check issue per stock item for display after restart. Older workspaces start without a saved balance until verification succeeds. Offline restore clears reservation history. Schema 20 records the last successful whole-company reservation cutoff, the latest company check outcome, per-seller catalogue and connection check outcomes, and completed order previews by company, seller, period and setup. Existing reservation attempts without evidence that every item passed receive a successful cutoff after the next complete check. Schema 21 stores the optional fixed quantity of 100 per mapped destination. Upgraded mappings start with this option off. Schema 22 adds shipment-specific voucher assignments and keeps older links assigned to the whole order item. Upgrades validate and back up earlier supported schemas before migration. Items from schemas before 12 start at zero kept back. Existing schema 6 order coverage survives migration. Older uncertain writes carry no proof of completion. Restore retains billing choices for configured company/account pairs present in the recovered workspace and recovers other billing choices from the backup. Offline restore clears pending instructions to resume, both tracking dates and order histories. Choose a date and fetch current order and bill evidence again. Company stock reservations require a fresh reconciliation and confirmation. Positive allowance activation remains separate work.
