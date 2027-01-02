# Stockbridge · Tally inventory integration

A local Windows dashboard for reviewing Tally stock and managing marketplace listings. Flipkart supports seller listings and stock publication. Use **Inventory → Seller account** to search and switch between Flipkart sellers and Odoo Online shops. Owners can add accounts here or under **Marketplaces**. Each Odoo shop supplies one Tally company and imports all website categories. Stock updates require verified single-variant products in whole units. With automatic updates on, new Odoo mappings join the next scheduled sync unless saved paused. Owners can publish reviewed proposals while automatic updates stay off. See [Odoo setup](docs/customer-setup.md#odoo-shops) for the two stock modes, order checks and checkout limits. Orders on either marketplace reserve units on both for the same mapped Tally item. This integration requires working JSON-2 access. The approved product design is in [architecture.md](docs/design/architecture.md) and [marketplace listing management](docs/design/marketplace-listings.md).

**Order matching** also supports website orders for a selected Odoo shop. Set its Tally sales ledger and reference field, review the voucher, and confirm the match after Stockbridge refreshes Tally stock. See [Match website orders to Tally bills](docs/customer-setup.md#match-website-orders-to-tally-bills).

This is the development project, not the customer's Tally machine. Use sample data here. Follow the [plain-language customer setup guide](docs/customer-setup.md); a shorter guide is also built into **Connections**. A new live **Marketplaces** page starts with **Add account**, without sample sellers.

A fresh live workspace has no company or seller account in its selectors. Tally company names come from discovery; seller names appear after adding an account. Unused placeholder seller records from older versions are hidden without deleting saved names or history. Existing accounts with listings remain visible. Demo mode uses generic, clearly marked sample data.

**Use this build for a supervised seller pilot.** Stockbridge verified and reversed a direct stock update on one live Flipkart location. Enabling routine automatic sync still requires checking the seller's own Tally balances, ledger entries and unbilled orders. The [release-readiness audit](docs/release-readiness.md) records the remaining product and distribution requirements.

## Hosted pilot

The hosted Windows connector runs as a scheduled task while the installing user is signed in. A worker console may appear on some PCs. Leave it open if it does. The [Windows connector controls](docs/hosted-pilot.md#recover-or-remove-the-windows-connector) support local diagnostics, stop, repair and uninstall. Install the updated ZIP on the designated PC to enable short recovery checks at sign-in and wake.

HingadTyre is a hosted Stockbridge customer. The hosted dashboard supports an owner login and individual Viewer logins. Viewers can upload documents, create folders and issue their own quotations. They have read-only access elsewhere. It runs on Northflank, and the shop designates a Windows PC to supply Tally stock. The [hosted customer guide](docs/hosted-pilot.md) walks through setting up a shop, managing its workspace, and deploying updates to HingadTyre.

On a Windows development PC, `npm run demo:hosted` builds and opens a local test shop. Use `npm run dev:hosted` to see updates as you edit. See the [local hosted shop](docs/hosted-development.md) for setup or go straight to the [HingadTyre release update steps](docs/hosted-pilot.md#deploy-a-release-to-hingadtyre-on-northflank).

## Current milestone

In Documents and quotation history, owners and Viewers can [choose columns and sort](docs/design/architecture.md#document-and-quotation-views) by any visible data field, including **Created by**. The browser remembers each page’s settings.

**Documents** gives each shop one searchable library across its companies. Everyone can upload files and create folders. **Created by** shows who added each item. Only the owner can rename, move or delete items. Everyone in the workspace can browse, preview and download originals, even when Tally is offline. The shop has 500 MB in total. [Use Documents](docs/customer-setup.md#use-documents)

**Quotations** creates PDF quotations from each company's saved Tally items and manual lines. Enter tax-inclusive prices or mark individual prices for later confirmation. A subtotal covers the priced items when other prices are pending. History shows who created each quotation. Everyone can reopen or duplicate an issued PDF. Only the owner can delete a draft. [Prepare a quotation](docs/customer-setup.md#prepare-a-quotation)

Inventory retains each item's last verified available stock, unbilled reservations by seller and order cutoff across navigation and restart. Below **Refresh inventory**, separate lines show when Stockbridge last read the company’s Tally stock, refreshed the selected seller’s listings and verified company-wide reservations. On the first visit after restart, the saved figures stay visible while Stockbridge checks again. Scheduled order checks, Refresh inventory and stock verification during Resume sync and Publish update the affected items. [Using Inventory](docs/customer-setup.md)

If a Tally stock or seller order check fails, Calculate, reviewed Publish and automatic sync can use the last successful input for that item. An offline sale that brings Tally to 14 tyres still leaves 10 available when four are reserved for Flipkart. Orders from responding sellers continue to count. Open **reserved** to see the marketplace, seller, order IDs and Tally units from that calculation. A separate list explains orders blocking the latest check. Older balances can lack order details. A partial company check shows the number of affected mapped items separately from unmapped items with unknown balances. [Reservation and publication rules](docs/adr/0010-reuse-stock-inputs-after-a-failed-refresh.md)

If Tally changes a stock item's base unit, confirm its positive keep-back amount in the new unit before publishing from that item. Inventory shows the saved amount and its original unit when known. After upgrading or restoring an older workspace, confirm each positive keep-back amount whose original unit was never recorded. Zero kept back needs no confirmation.

**Keep back from marketplaces** on each Tally stock item sets aside stock for other uses. Enter the quantity once in the item's Tally unit. All mapped marketplace listings draw on the same balance after this deduction and unbilled orders. Flipkart and Odoo shops that update quantity can advertise a minimum of five or exactly 100 from five complete sets. Each Odoo listing starts with both options off. Flipkart applies any remaining sales allowance last. Saving queues eligible listings for their next sync. The field defaults to zero.

For a disputed Flipkart return or a missing held order, Stockbridge checks the exact shipment and both customer and courier return records. A cancelled return leaves the sale in place. The original Tally stock deduction must still verify. A replacement reserves its own units, even under the same order ID. [What the seller should check](docs/customer-setup.md#review-a-blocked-reservation)

**Upcoming** shows approved shipments with a future processing time at the last check. **On hold** takes priority. Both still need stock. If the extra check for returns and replacements fails, Order matching warns about missing orders. Stock sync continues with known commitments under the usual saved-input rules. Resume checks again after a partial scan.

**Returns** keeps a [separate record for each Flipkart return](docs/customer-setup.md#follow-up-on-flipkart-returns). Filter by return type or shipment status, copy tracking IDs and open the product beside a verified SKU. Owners can check the last 365 days or an earlier period, confirm the original package count or enter a different count, record each receipt and track SPF claims filed on Flipkart. A verified cancellation before pickup can close a courier follow-up without a receipt. **Pending claims** and **Follow-up due** use the owner's saved updates. Open follow-ups older than 60 days stand out even if Flipkart reports completion. Each return can show the item selling price, order payout and SPF payment separately. Viewers can browse saved records. These records leave bills, reservations and stock unchanged.

**Order matching** lets each seller select a Tally company, seller account and sales ledger. Choose where the order ID, order-item ID or invoice number is recorded, or review bills manually. Select today, the last 7 days or the last 30 days, preview the results, then save the setup. An exact reference, matching stock item and quantity can identify a unique bill. A seller can confirm or release a manual match. Flipkart supplies the orders and Tally supplies posted sales evidence. A ledger entry alone cannot establish that a Flipkart order exists. The setup preview shows bill matches and their units. Open Inventory for the company’s available stock.

Use **Find Tally bill** to link a posted bill from approval onward, including when the reference is blank or mistyped. If only courier-return status is missing, Stockbridge can automatically match a single qualifying voucher by the exact order-item ID or verified Flipkart invoice number in the configured Tally field. The seller can also confirm the original bill after Flipkart records a cancellation or return. Stockbridge checks the mapped item, actual outward units and competing orders before accepting a link. The marketplace outcome stays visible beside the bill. [Find a bill for one marketplace order](docs/customer-setup.md#find-a-bill-for-one-marketplace-order)

After confirming the ledger, use **Set billing start date** to start checking bills. A company with confirmed starting stock already has a date. **Tracked orders** opens automatically and checks the selected seller’s Standard, Self-ship, Express, Smart and Fulfilment by Flipkart orders placed from midnight in India on that date. **Change tracking date** beside the list opens the company-wide date editor or starting-stock review. The shorter Standard and Self-ship preview is available when setting up or changing the ledger.

Order matching opens the selected seller’s saved results. The default **All** view includes active shipments and the last 30 Indian calendar days of completed items. Stage counts cover matching order items on every page. Use **Billing status** separately to see **Needs action**, **Waiting** or **Billed**. Needs action, Waiting and number searches include all tracked dates by default. Outstanding shipments can predate the company’s billing start date. Check Tally for earlier deductions. Choose a custom date range to narrow any view. Each page contains up to 50 order items, newest first. Order matching checks configured sellers’ orders and bills on the **Marketplace orders** interval, even when stock sync is off or a stock update is still running. Choose **Refresh tracked orders** for an earlier check.

During a Tally outage, **Refresh inventory** still checks Flipkart listings and orders. Company sync can send eligible increases and reductions using saved balances and updated reservations. A newer Tally reading that contradicts the saved balance blocks its use for that item until a fresh stock check. Check the quantities and dates before enabling updates. The one-listing trial requires fresh checks.

**Order matching** shows the seller's last full Flipkart search separately from the last complete bill comparison. When only Tally is unavailable, unchanged full matches stay in **Billed** with the original bill details and last verification time when known. Stockbridge checks them again automatically on reconnection. Inventory distinguishes usable saved balances from blocked items. **Business activity** shows 50 events per page and searches all retained pages.

If a saved sale conflicts with the current Flipkart shipments, **Review order conflict** lets the seller check its quantities, pickups and affected Tally items. An unresolved conflict holds the stock it could affect once its destinations are known. For a company-wide change to the stock or billing setup, **Review changed setup** lets the seller confirm that the current mappings and billing rules apply to retained sales. **Keep date and recheck stock** preserves the tracking date and orders while checking fresh Flipkart orders and Tally bills and balances. [Customer setup](docs/customer-setup.md#set-the-starting-stock-for-automatic-updates)

A first order for a mapped pickup uses its saved stock setup. A temporary Flipkart catalogue outage preserves confirmed pack sizes and previous bill matches. Verified sellers can keep syncing eligible listings. A changed package count or missing pickup still requires review. If a catalogue refresh learns the seller ID for the same verified account, eligible listings keep syncing. Order matching shows the recorded differences when an established company stock or billing rule changes.

Each row shows the latest known marketplace status and its Tally bill result. A verified match shows its bill number, date and match method. Expand a split order to see each shipment, quantity and bill. A partial check labels saved items and shows **Unknown** for unavailable fulfilment counts. Search by order, order item, shipment or bill number. For a missing order, the seller can look up its exact Flipkart ID and check the handover shipment count at a returned location.

For an eligible unmapped order, choose **Map listing** on its row and confirm the Tally stock item and **Set of** for that seller, listing and pickup location. Stockbridge rechecks the bill. When only billing is set up or the order falls outside confirmed stock coverage, the mapping is for bill matching and stock updates stay paused. An otherwise bill-eligible order missing only its courier-return flag can also be mapped for billing. To start using company stock at that pickup, choose **Set up stock sync** in **Inventory**, confirm the stock source and units used for earlier sales, and choose whether the pickup joins company sync. With a current stock setup, Stockbridge rechecks eligible orders from the original date. [Customer setup](docs/customer-setup.md#start-using-company-stock-at-a-billing-only-pickup)

With **Set starting stock**, the seller confirms which orders draw on the company's stock. A verified mapped Standard or Self-ship sale can then reserve units before billing. A verified cancellation before pickup releases the unbilled reservation. For returns after pickup, confirm **Received back and sellable** once all units of the order item are back. Stockbridge rechecks Tally and releases the remaining unbilled units. If one shipment was billed and another was unbilled, the billed shipment follows its stock reversal in Tally. Customer acceptance of these return flows and warehouse stock allocation still needs verification. [Customer setup](docs/customer-setup.md) · [Flipkart coverage](docs/integration/flipkart-validation.md) · [Tally coverage](docs/integration/tally-validation.md)

For tracked stock, manual overrides in Inventory and Marketplaces ask for confirmation above available packs or when availability is unknown. With eight tyres and six reserved, that leaves one pair even with zero kept back.

Publishing a quantity entered by the seller, including **Set to zero**, pauses Tally sync for that listing and pickup location. Flipkart can still deduct sales. A zero calculated for an active listing keeps it eligible to update after restocking. Earlier **Kept out of stock** listings remain paused after upgrade. **Set to zero** requires at least one selected mapped listing. It prepares eligible drafts and identifies blocked locations within that selection. Both Marketplaces and Inventory can confirm an already-matching manual quantity and pause its mapped pickup without sending stock.

Inventory shows whether each listing can sync. Before enabling automatic updates, review every mapped seller account and location for that company. You can try one calculated quantity on a single location and check the result while company sync stays off. A failed company stock read leaves fresh results from other companies available.

**Calculate** prepares drafts from the latest verified saved inputs. It shows the source times and warns about older or unavailable inputs. Use **Refresh inventory** to check sooner than the next scheduled check. Calculate replaces saved proposals for unpaused listings in the selection. With no selection, it uses the unpaused listings matching the filters across all pages. It calculates from Tally stock, covered unbilled orders, keep-back and the listing’s pack and stock rules. Paused listings keep their drafts. If an active listing already matches the last Flipkart check and needs no further checks, there is nothing to publish.

**Resume sync** prepares the calculated stock and a **Resume Tally sync** proposal together. Use it beside a paused pickup location, or select paused listings and use the Inventory toolbar. Stockbridge can [reuse a recent reservation check](docs/adr/0020-reuse-recent-reservations-for-resume.md) to prepare the proposal. **Publish** checks again and shows which eligible listing it is processing. Each location stays paused until you review and successfully publish its proposal, even when the calculated and observed quantities match.

The first local foundation is implemented. It includes company-separated stock views, parent/child listing rows, search/brand/pack filters, selected or filtered bulk proposals, saved manual drafts, stale-review protection, Pause state, activity/diagnostic views, editable polling settings and verified manual SQLite backups.

Stockbridge checks a tracked sale against Tally and creates the listing’s first calculated proposal when it verifies the stock, whether the order arrived before or after mapping. Its unbilled units reduce the balance shared by the item’s other listings. A seller-fulfilled order can qualify before dispatch, including an ordinary order marked **Ready to dispatch**. Later changes in reserved units refresh calculated proposals. **Review changes** captures the quantities and sync actions. **Discard** clears one row’s saved proposal. **Publish** rechecks each remaining destination and resumes a paused listing only after verifying its calculated stock. If the calculation changes, review the new quantity before sending it. Other eligible listings can still proceed.

For Tally sync and reviewed calculated stock on an unpaused listing, Flipkart can verify the active listing and enabled pickup location while omitting its quantity. Stockbridge checks once more before sending a positive calculation. If only the quantity is still missing, it can send the verified number of packs. It can send a calculated zero after the first verified check. When the listing itself cannot be verified, automatic sync waits and checks again.

In **Inventory**, choose a summary card to show all Tally stock items, mapped listings, low physical stock or saved proposals that still need review. Calculated matches remain visible under **Tally stock items**. The cards show totals for the current company or seller. Search accepts words from the item name, listing title or SKU in any order. Brand and pack filters appear when saved values are available. Use **Collapse all** or **Expand all** to hide or show mapped listings for the items in your filtered view. On narrow screens, inventory, marketplace listings and order-matching results show labelled fields beneath each entry.

Inventory starts in **Stock item** order from A to Z. Choose **Tally stock** or **Available** to see the largest quantities first. Choose the same heading again to reverse the order. Use **Columns** at the right of the filter toolbar to hide stock item fields. On phones, the columns icon sits beside the sort menu. Clearing **Actions** hides **Map listing** and leaves each listing’s menu available. The browser remembers sorting, visible columns and your last **Collapse all** or **Expand all** choice across companies and sellers. **Reset** restores all columns and A–Z order while keeping your expansion preference.

The arrow beside a mapped listing’s SKU opens its public Flipkart product page in a new tab. Existing installations pick up these links on their next successful listing refresh.

The sidebar starts collapsed at every screen size. Use the arrow below the Stockbridge logo to expand or collapse it. The collapsed view shows navigation icons, with labels on wider screens. On narrow screens, navigation expands over the page and closes after selecting a screen. Toggling the sidebar preserves the current screen and its unsaved inputs.

When a phone browser reloads Stockbridge to switch between mobile and desktop site, the same screen, Tally company and seller reopen in that tab. Save edits before switching browser modes.

**Marketplaces supports direct stock, MRP and selling-price edits with each editor's Apply action. In live mode, applying a change can update the seller’s Flipkart listing.** Accounts have independent credentials, seller binding, listing observations and outcomes. Refresh imports all five documented listing states and location stock; search and filters cover the complete last successful import. Tally setup is not required for this view. Settlement opens Seller Hub because a supported listing-settlement API has not been established.

Applying a stock edit in Marketplaces pauses Tally sync for that mapped listing at that warehouse. Flipkart can still deduct customer orders. Choose **Resume sync** beside the lock to prepare a proposal for that location, then review and publish it. Subsequent automatic updates follow the company setting.

With automatic updates and order coverage enabled, a newly verified Flipkart sale can lower every eligible listing sharing that Tally item, including listings in another connected seller account. An update triggered solely by the sale waits for Flipkart’s current quantity and keeps the lower of that quantity and calculated stock. If two tyres supply both single and pair listings, selling one single leaves zero complete pairs. Stockbridge checks on the **Marketplace orders** schedule and can reduce the pair listing to zero before the Tally bill arrives. A Tally purchase can still increase available stock.

After importing listings, choose **Map listing** on a Tally item in Inventory. Search by seller SKU, available product title, FSN (Flipkart product ID) or Flipkart listing ID. An exact identifier appears first. The picker also shows imported listings for which Flipkart supplied no stock location. Select the SKU and confirm the pickup location that will fulfil it, or save the mapping and choose the location later in **Edit Set of**. Stockbridge uses the selected location for stock updates and verifies the result with Flipkart. Check any suggestion against the product and location before selecting it.

Confirm that this location draws on the selected company’s whole item balance. Choose the observed package count or enter the number of Tally units sold together. The choice survives restart. A changed package count flags package-based mappings for review and leaves seller-entered numbers in effect. For an eligible tyre listing and pickup location, the seller can independently select a minimum of five for positive stock and a fixed advertised quantity of 100 from five complete sets. The 100 option starts off on new and existing mappings.

On 20 November the application imported 217 listings twice through Flipkart’s standard search and listing details. All returned shipping package counts, and 137 exposed a stock location. The sample SKU `145/70R12_X3_2_2` returned two packages and no stock location. A listing needs a known destination before Stockbridge can publish its stock. [Live API and catalogue checks](docs/integration/flipkart-validation.md#active-tyre-pack-sizes-on-2026-11-20)

The Tally adapter performs read-only XML exports. It requires stable company/item identifiers and validates the returned company context. Real installation compatibility, current-period balances and stock locations still need validation with Tally running. Unsupported quantities stay unknown; a failed read retains prior observations. See [the integration checklist](docs/integration/tally-validation.md).

In **Marketplaces > Add account**, choose Flipkart and enter a name and the seller-owned Self Access Application ID and Secret. **Save without verification** protects them locally without contacting Flipkart; **Verify and save** checks token access first. Each added account has its own Windows-protected credential folder outside SQLite/backups. Previously saved primary credentials are adopted without moving the file. Token requests go directly to Flipkart; this route needs no hosted Stockbridge authentication service. See [the self-access decision](docs/adr/0004-seller-owned-flipkart-self-access.md) and [setup steps](docs/customer-setup.md#optional-verify-seller-owned-flipkart-api-access).

**Verify and save** checks a linked seller's catalogue before replacing saved credentials. A failed check leaves the existing access intact. **Save without verification** replaces the credentials immediately.

**API credentials verified** confirms token access. Before editing, a complete import binds the account using a provider seller ID where supplied, or authenticated listing identities when standard search omits that ID. A fresh import checks continuity after restart or credential changes. An empty new account cannot establish ownership. HingadTyre confirmed use of Self Access for its own seller account. Independent-seller distribution eligibility remains open.

## Packaged Windows pilot

The pilot package bundles Node.js 24, the built application, runtime dependencies and an offline HTML guide. Customers extract the ZIP and use **Start Stockbridge.cmd**, **Stop Stockbridge.cmd**, **Stockbridge Status.cmd** and **Open Data Folder.cmd**. They do not install development tools or build the application. The packaged live workspace lives under `%LOCALAPPDATA%\Stockbridge\Pilot\data`, independently of the extracted application files.

This is a portable pilot with read-only Tally access and explicit marketplace edits. It starts manually after Windows login; a signed installer, automatic startup/crash restart, controlled upgrades and full production recovery remain release work. Customer distribution requires a verified package built from the intended source; see the dated artifact evidence in [release readiness](docs/release-readiness.md), [packaging instructions for the provider](CONTRIBUTING.md#build-the-windows-pilot-package) and the [customer guide](docs/customer-setup.md).

For an existing Windows pilot, extract the new ZIP into a separate folder and run **Upgrade Stockbridge.cmd** under the original Windows login. It stops the previous instance, makes a verified database safety copy, migrates the existing workspace and opens the updated dashboard. The managed **Stockbridge** desktop shortcut opens that workspace for daily use. See the [customer upgrade steps](docs/customer-setup.md#10-updates-recovery-and-removing-the-pilot).

For the provider, `npm run package:pilot` verifies/builds a new ZIP and `npm run test:pilot -- '<absolute ZIP path>'` checks that extracted artifact with an isolated local Tally simulation. These are development/release commands; customers use the supplied launch files.

## Run on this computer

Use Node.js 24 and the npm scripts in [package.json](package.json). Dependencies are pinned in `package-lock.json`; on a fresh checkout, install them with `npm ci` before building.

PowerShell, from this repository:

```powershell
npm run build
npm run demo
```

Open `http://127.0.0.1:4311` for the sample workspace. Demo mode stores its data in `.data/demo.sqlite` and simulates Tally and marketplace updates.

To stop the demo, open a new terminal in this project folder and run:

```powershell
npm run demo:stop
```

Wait for the stop confirmation. Your sample data is ready for the next `npm run demo`.

For the real workspace on the customer's Tally computer:

```powershell
npm start
```

Open `http://127.0.0.1:4310`, enable Tally’s local HTTP server and load the intended company. Choose **Check & discover companies** in **Connections** to find open companies. In **Inventory**, select the company and choose **Refresh inventory** to read its stock. Flipkart checks continue in the background. Scheduled Tally checks keep their configured interval even after a failed read or while Flipkart is busy. The connector reads company-wide stock. Confirm that balance supplies the Flipkart location when creating a mapping. **Marketplaces** also works independently of Tally.

The run commands use the existing build; they do not rebuild changed source. See [the development workflow](CONTRIBUTING.md#build-and-reload-behavior) for rebuilding and frontend development with automatic reload. The optional Windows launcher, [scripts/app.ps1](scripts/app.ps1), calls the same npm scripts while selecting a project-local Node runtime when available. Prefer npm directly when Node.js 24 is already selected.

## Verify

```powershell
npm run verify
```

This checks formatting, lint, TypeScript, tests and the production build. The same checks are configured in GitHub Actions. Use `npm run format` to apply formatting before verification. See [CONTRIBUTING](CONTRIBUTING.md) for the developer walkthrough, module map and sample development workflow.

Tests mirror their source modules under `tests/`. Use `npm test` for all tests, or pass a source test file/folder such as `npm test -- tests/client`. See [test organization and scope](CONTRIBUTING.md#test-organization-and-scope) for the mapping convention and what these tests establish.

Tests exercise real loopback HTTP transport with Tally-shaped fixtures, stock-policy examples, company boundaries, persisted drafts, stale reviews, settings, backups and reviewed manual and automatic publication, including stale or unconfirmed attempts. They also cover failed dashboard actions, serialized polling, diagnostic error details and database upgrades. Fixture success is not proof of live Tally/Flipkart compatibility. Transport tests use Node's local HTTP server and no seller credentials. Separately authorized live API and Postman checks are recorded in [Flipkart validation](docs/integration/flipkart-validation.md).

## Structure

- `src/domain`: pure pack arithmetic, shared advertising rules and separately tested allowance-consumption helper.
- `src/adapters`: read-only Tally XML transport, Flipkart self-access tokens and bounded listing search/detail/stock/price transport.
- `src/server`: local HTTP API, inventory commands and separate account/catalog/publication modules, plus stock refresh, polling, settings, backups, protected credentials and diagnostics.
- `src/server/storage`: SQLite schema, record conversion, validation and migrations.
- `src/client`: React dashboard with separate screens and focused inventory components. The credential form sends entered values to the local backend; it never reads saved secrets or accesses the database directly.
- `src/desktop`: packaged Windows start/status/stop orchestration; verifies the responding instance before sending a private stop token.
- `src/shared`: API contracts.

Schema 9 converts former zero holds to paused listings. Schema 10 retains the reason a resumed listing’s proposed quantity could not be calculated. The database keeps each company's stock-check status and the time of its last successful read. It also retains pending order-triggered stock checks and evidence of whether a stock request finished or was never sent. Upgrades preserve existing order history, billing rules, manual matches and inventory settings. After an offline restore, reconcile earlier sales and confirm a starting date again before increasing calculated stock.

After Flipkart accepts a stock update, Stockbridge checks the quantity at the same seller pickup. **Check result** repeats that read. Once the earlier request is proven complete or never sent, the seller can approve calculated recovery for a mapped pickup or accept the current Flipkart quantity for a direct edit recorded as unmapped. Accepting the observed quantity sends no stock. A lost submission reply without proof of completion keeps the listing blocked. [Customer setup](docs/customer-setup.md)

## Data and operational limits

The runtime enforces one owner per workspace before opening SQLite, using an operating-system-held named pipe on Windows (an abstract socket on Linux for development/tests). Ownership releases on process exit. Application assets resolve from the application location, independently of the current working directory. `STOCKBRIDGE_DATA_DIR` selects an absolute local data folder; source checkouts default to their own `.data` directory. Network/device paths are rejected.

The backend continues while the browser is closed. The packaged Start command runs it without a persistent terminal; use Stop to shut it down cleanly. Source-checkout `npm start` remains a foreground process stopped with Ctrl+C. Shutdown drains an active Tally operation before closing SQLite. Windows automatic startup/service packaging is still pending.

New workspaces check **Tally stock** every minute, **Marketplace orders** every five minutes and **Listings** every hour. Settings shows each interval as an editable number of seconds alongside its equivalent in hours, minutes and seconds. Upgrades keep the workspace’s saved values. **Refresh inventory** checks the selected company’s Tally stock and participating sellers’ available catalogues, including an eligible seller selected in Inventory. Once starting stock is confirmed, it also checks orders and reservations. Company sync can publish eligible pending changes during the refresh. **Marketplaces > Refresh listings** updates one seller’s catalogue on demand.

Self Access supports separate credential sets per added account. Demo mode uses clearly marked sample edits and never contacts Flipkart. Account credential checks and local disconnect affect only that account; disconnect does not delete its Flipkart application or change stock. Tokens remain memory-only and are renewed from returned expiry information. Credentials stay out of Git, logs, packages and SQLite backups; a new computer/Windows login needs its own setup.

**Back up now** creates a consistent SQLite copy, runs an integrity check and writes a manifest. Changing the folder checks write access and affects future copies. A [technician-assisted offline pilot restore](CONTRIBUTING.md#restore-a-pilot-backup-support-only) validates a preview/hash, takes a safety copy, preserves local settings and restores under exclusive workspace ownership. It retains any existing protected credentials in the same workspace; the backup does not supply them. Tokens are memory-only; check the intended account connection and refresh its listings after restarting. A moved/new workspace or another Windows user needs credential setup again. Restored observations require fresh reads and Inventory listings are paused. Marketplace seller bindings remain, account/listing freshness is cleared, and unfinished attempts become uncertain without automatic replay. Refresh each account before Apply or Check result. It is not the production order/policy reconciliation workflow and has no customer import UI. Automatic daily/weekly retention and production restore recovery remain unfinished; do not overwrite a running database manually.

Activity history is retained for 90 days. **Business activity** groups events by local date, filters by level and searches both the summary and the original entry. Expand a row to inspect the source details. Diagnostics include request references and sanitized internal error causes/call sites, and clear automatically on the first write each server day or when the next entry would exceed 1 MB. The live view shows up to 200 complete entries within the last 64 KB and suspends polling in background tabs. Export downloads the full current file. Configurable time-based retention and background-run correlation are pending. Logs omit source XML, credentials and customer order payloads. `.data`, `.tools`, `.cache`, `releases`, dependencies and build outputs are ignored by Git. The private runtime-control file is separate from SQLite backups and must not be shared in support bundles.

Customer acceptance still requires comparing real Tally balances and matched bills, then verifying a Tally-calculated update on an approved seller listing. A direct marketplace stock update and restoration were verified on 20 November 2026. Selected godown balances, positive order-tracked allowances, verified zero-before-unlink, scheduled backups and full production recovery remain open. See the [release gates](docs/release-readiness.md).
