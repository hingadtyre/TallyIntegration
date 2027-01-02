# Stockbridge: customer setup and daily use

**Version 0.4.0 pilot. Guide updated on 2027-01-02.**

## Odoo shops

Open **Marketplaces → Open listings** on either a Flipkart seller or an Odoo shop to browse its saved catalogue, including unmapped listings. Search with words in any order across the title or name, SKU or reference and IDs. Both catalogues show 20 listings per page. Filter by listing or publication status. Owners can use **Refresh listings** to read current shop data. Choose **Open inventory** to manage stock updates for the linked Tally company. On an Odoo product row, choose **Map listing** or **View mapping** to open that product directly in Inventory. In **Inventory**, choose **Unmapped listings** for the selected seller or shop. Pick a listing, choose the Tally stock item and confirm **Set of**. The count covers listings without a mapping. For another pickup on an already mapped Flipkart SKU, start from **Map listing** on the Tally item.

Next to **Inventory**, open **Seller account** and search by marketplace, seller name or shop hostname. Select one account. Stockbridge remembers your choice for this company in this browser. When several accounts are available and none is remembered, choose one to see its listings. Changing accounts keeps your search and clears checked rows. Tally stock remains visible without an account. Viewers can inspect saved listings, order references and sync history. Only owners can connect accounts, refresh stock or make changes.

To add a shop for the current company, use **Seller account → Add account → Odoo**. The new account opens in Inventory. To choose a different company during setup, start in Marketplaces.

1. As owner, choose **Marketplaces → Add account → Odoo**. Select the Tally company, enter the shop hostname and an API key with access to products, publication and website orders. Connect each Odoo hostname once, even when it serves several websites. You can connect multiple hosts to one company. For a saved shop, **Check connection** tests catalogue access with the current key. **Update credentials** replaces the key after verification. For a shop linked to another company, manage it in Marketplaces. New and existing shops import all website categories on the next successful read. Uncategorized products are excluded. Stockbridge only syncs verified single-variant products counted in whole units. Use an account that can see all relevant orders. The check includes all visible websites and historical confirmed orders for these products. Review any earlier sales already deducted in Tally. A missing reserved line holds updates until Odoo confirms cancellation or the sale becomes visible again.
2. Choose **Publish / unpublish only** to leave quantity fields untouched, or **Publish / unpublish and update quantity** to also update the existing integer field `product.template.x_available_qty`. A website view is required to display it. The number cannot enforce checkout limits. Connecting reads products without changing them.
3. Choose the shop in **Inventory → Seller account** and choose **Refresh inventory**. Choose **Map listing** on the Tally row. Under **Map an existing listing**, search **Listing** or check the suggested matches. You can also start from **Unmapped listings**. Verify the product name, reference, variant, unit and **Set of**. Enter the number of Tally units per sale. Multiple listings can share a stock item. Five available units supply five singles or two pairs. By default, shops that update quantity display the number of complete sets. Stockbridge counts orders against shared stock using saved mappings. Map every listing that draws from the same item. Sales on unmapped listings can otherwise lead to overselling. A reference alone can match multiple products. Search for a tyre size with or without spaces, for example 145/80R12 or 145/80 R12. Check whether the tyre is tube type or tubeless before confirming the mapping.
4. **Save mapping** checks the product in Odoo and saves the link without changing the listing. For a listing that should only reserve orders for now, choose **Keep this listing paused** before confirming. Otherwise, with automatic updates on, Stockbridge checks the new mapping at the next scheduled sync. Saving more mappings keeps that check on schedule. A sold-out product can stay published until the check succeeds. Expand the Tally row under **Mapped listings** to review the listing, pause automation or resume sync. A zero verified with fresh Tally stock hides the product. Only a product hidden by this sync can reopen automatically. Review **Needs review** and **Sync history**. Confirm Tally deduction for each confirmed website order line only after checking the corresponding Tally entry and refreshed balance. Both marketplaces reserve against the same Tally balance. In either seller view, select the reserved quantity to see orders by seller and shop. Keep company updates enabled for automatic Flipkart changes. A paused Odoo listing still contributes orders. An unavailable Odoo order check holds shared updates that need that evidence. Resolve outstanding orders before disconnecting.
5. Use **Turn off automatic updates** in the Inventory header for the selected shop or pause a single product before maintenance. Manual changes can require re-verification. If a Tally read fails, Odoo can update a published product’s quantity using the last successful stock reading and current order checks. Automatic hiding, reopening and deduction confirmation wait for fresh Tally stock. A connection failure can leave the last shop count visible. A failed refresh keeps the saved listings and the last successful check time visible. Use **Retry refresh** in Marketplaces to check again. A failed order check holds affected calculations until a successful check. Check counts after pauses or outages. Use **Update credentials** to replace the key. Disconnecting forgets mappings, receipts and the protected key while leaving Odoo unchanged. Review hidden products and any displayed counts before disconnecting to change mode.

### Odoo stock actions

If you chose **Publish / unpublish and update quantity**, you can set two options for each listing in **Map listing**, **Unmapped listings** or **Edit Set of**. Both start off. The minimum of 5 raises one to four complete sets to five. **Advertise 100** displays exactly 100 when at least five real sets remain after keep-back and reservations. For **Set of 4**, 20 available tyres meet that threshold. With 16 tyres, enabling both options displays five. Zero complete sets always gives zero.

These options can show more stock than you can supply. Odoo does not limit checkout based on this field. Review the real count and the proposed quantity before publishing. To change just these options, expand the Tally row and select the listing’s **Set of** button. Saving an edit can update active listings immediately if automatic updates are on.

Select listings or filter by pack size. **Calculate** prepares proposals locally for the selection or filtered mappings. Check **Saved proposals**, then **Review changes** to discard or confirm and **Publish**. Use the listing’s actions menu → **Review proposal** to inspect or discard one draft, including a blocked one. **Calculate** preserves a pending manual zero. You can publish the reviewed listings while automatic updates stay off. When enabled, automatic checks continue separately on eligible mappings. Publishing rechecks calculated stock and the listing version. A changed result needs review.

**Set to zero** requires a selection. Publishing the manual zero unpublishes and pauses those listings even if Tally has stock. Select paused listings and use **Resume sync**, then review and publish the new calculation. An automatic stockout can reopen on its own. Changing **Set of** or removing a mapping requires outstanding website deductions for that listing to be resolved first. **Keep back** applies to the shared Tally item.

### Match website orders to Tally bills

In **Order matching**, choose the Odoo shop under **Seller account**. Open **Set up bill matching** and select the Tally sales ledger and the field where you enter the website order number. Choose manual matching if you use bill numbers without a website reference.

Use **Refresh tracked orders** to read the current catalogue and website orders, including new products. Zero-quantity lines require no bill match. Filter by the dates lines were added (India). Older saved lines may lack dates until refreshed. For **Mapping required**, open the product in Inventory from the order and confirm its Tally mapping. **Setup required** means the ledger and reference field still need to be selected. For a fully mapped order, choose **Find Tally bill**. Select a bill date range and search by website order reference or enter a voucher number. Review the Tally stock items and quantities before confirming. One voucher must cover the order's mapped items and quantities. Stockbridge rereads the order, refreshes Tally stock and checks the bill before releasing the reservation. **Remove bill match** restores the reservation for the current order. Viewers can browse saved orders and matches.

## Workspace setup

If your provider gives you a hosted workspace URL, sign in there from any device. The workspace owner sets up the connector. In **Connections**, download the Windows connector on the designated Tally PC. Extract the ZIP, run **Install.cmd** and confirm the computer and companies in the dashboard. After setup, press any key to close the installer. The connector runs as a scheduled task while that Windows user stays signed in. If a separate worker console appears, leave it open. You can lock the PC. Use **Status.cmd** from the extracted folder to check the connector. Later logins open the same workspace. Use **Replace Tally computer** when moving the books. Database backups and Flipkart credentials for a hosted workspace are managed on the server. The local Windows installation steps below apply to the standalone pilot.

Stockbridge reads a Tally company's stock and shows it in **Inventory**. Map a marketplace listing to a Tally item and confirm how many physical units make one sale. You can then publish a reviewed quantity or enable automatic updates for that company. In the live workspace, both actions can change stock at the selected destinations. Sample mode uses local sample data.

Sign in to the intended Flipkart account and use its own application credentials in Stockbridge. On a fresh workspace, choose **Marketplaces > Add account**. **Verify and save** checks access and attempts a listing import. A successful nonempty import verifies listing ownership. Flipkart can return listings without a separate seller ID.

On a fresh live workspace, **Inventory** shows **View connections** directly below its heading. Use it to discover your Tally company. For marketplace listing management, you can open **Marketplaces** immediately. Company names come from Tally discovery and seller names come from the accounts you add. The packaged **Start Stockbridge.cmd** opens the live workspace. A separately supplied **Sample workspace** uses generic examples and simulates publication.

## Before you start

Arrange a setup time with the person providing Stockbridge. Have these available:

- The Windows computer on which you normally run Tally and create bills. Use that same computer for Tally inventory work; marketplace-only management does not require Tally to be running. The package is for **Windows x64**, not a phone, Mac or Windows ARM installation.
- Your normal Windows login and access to the intended Tally company. Ask your Tally administrator to help if you cannot change its connectivity settings.
- The Stockbridge pilot ZIP supplied by the provider, its version/checksum information, and the provider's support contact. A ZIP is a folder compressed into one download. Do not download a different package because its name looks similar.
- A browser such as the one you normally use for Flipkart. You do not need Git, Node.js, npm, a database installer or programming knowledge for the packaged pilot.
- A place to keep backup copies. Your technician can help choose a folder on a separate drive for protection against failure of the computer's main drive.

Do not send Tally or Flipkart passwords, API keys or application secrets in chat or email. Stockbridge does not ask for your Flipkart seller password. The optional connection below uses separate API credentials created in your own seller account and entered directly into the local Stockbridge form.

## 1. Extract the application

1. Save the supplied file whose name starts with **Stockbridge-Pilot** and ends with **.zip**.
2. Open **File Explorer**, usually the yellow folder icon on the Windows taskbar. Open the folder containing that download.
3. Right-click the ZIP and choose **Extract All**. Select a folder you intend to keep and choose **Extract**. Wait until extraction finishes.
4. Open the extracted Stockbridge folder. You should see **Start Stockbridge.cmd**, **Stop Stockbridge.cmd**, **Stockbridge Status.cmd**, **Open Data Folder.cmd**, and **Read Me.html**, together with application folders.
5. Double-click **Read Me.html** to open this guide in your browser. It works without internet after extraction, although links to external help pages require internet.

**Do not start the application from inside the ZIP.** Do not copy just the Start file to another folder; it needs the other files beside it. You can create a desktop shortcut to the Start file instead. Keep the whole extracted folder until your provider guides you through an update.

This is a portable pilot, not a signed Windows installer. If Windows or your organization's security software blocks it, ask your provider or IT contact to verify the supplied file. Do not disable security software to get past the message. The provider must resolve distribution/signing requirements before a routine customer release.

## 2. Open Tally and enable its local connection

This lets Stockbridge ask Tally for stock. It does not let Stockbridge create or edit bills.

1. Open Tally on this computer.
2. Load the company whose stock you want to review. Check its name carefully; similarly named companies can contain different stock.
3. In current TallyPrime guidance, open **F1 (Help) > Settings > Connectivity > Client/Server Configuration**.
4. Choose **HTTP Server** or **Both** and note the port number. Use **9000** if it is available. A port is simply the connection number that both applications must agree on.
5. Save the setting. If Tally asks you to restart, follow its prompt, reopen Tally and load the company again.
6. Keep Tally open during the next steps.

Your Tally release may have different labels. Another documented route is **Alt+Z (Exchange) > Configure > Client/Server Configuration**. Older XML guidance uses **Advanced Configuration**. If you cannot find these options, tell your technician the Tally release shown in **F1 > About** instead of changing unrelated settings. Where present, **F1 > About > Connectivity** shows the listening port.

Only the **local HTTP connection** is needed. Do not create a public tunnel, change router port-forwarding, enable Tally.NET synchronization, or configure ODBC for this app. Your normal Tally backup remains necessary; Stockbridge's database backup is not a backup of the accounting company.

Official references: [Tally's current connectivity instructions](https://help.tallysolutions.com/building-tunnel-based-connectivity-for-tallyprime-integrations/), [alternative menu and restart instructions](https://help.tallysolutions.com/set-up-for-data-synchronisation/), [older XML settings](https://help.tallysolutions.com/xml-integration/). Those pages also describe other integration arrangements; follow only the local-connection steps above for Stockbridge.

## 3. Start Stockbridge

1. In the extracted application folder, double-click **Start Stockbridge.cmd**.
2. Allow a short time for startup. The application opens your browser at **http://127.0.0.1:4310**.
3. If the browser does not open automatically, enter that complete address in its address bar, not a web search box.
4. Check the workspace name and mode. **Publish** in Inventory, **Enable automatic updates** and **Apply** in a live marketplace editor can change live listings.

The address **127.0.0.1** means this computer. It is not a public website. Open it on the same computer as the application; it will not open the same dashboard on a phone or another PC.

The Start window may close after startup. Stockbridge continues running in the background. Closing the browser does not stop it. Starting it a second time opens the existing instance rather than starting a second owner of the same database.

If Start reports a problem, leave the message visible and use the troubleshooting table below. Do not delete the data folder to try to repair startup.

## 4. Connect to the correct Tally company

1. In Stockbridge, select **Settings** in the left navigation.
2. Find the Tally connection address. If Tally uses port 9000, enter **http://127.0.0.1:9000/**. If your Tally port is different, change only that number to the one you recorded.
3. Select **Save settings**. Confirm the saved message. A failed save leaves the previous settings in place.
4. Select **Connections**, then **Check & discover companies**.
5. Wait for the result. Successful discovery shows **Connected**, the check time and the companies found. A red error or **Offline** means the check did not succeed, even if older stock is still visible.
6. Discovery only lists companies. Open **Inventory**, select the intended Tally company and choose **Refresh inventory** to read its stock.

Keep the Tally port and dashboard port distinct: **9000** is normally Tally; **4310** is Stockbridge's browser dashboard. Putting 4310 in the Tally address is not a connection fix.

More than one company can be loaded in Tally. Stockbridge keeps their records separate; the top selector decides which company you see. It does not combine their quantities. Background checks can read the loaded companies, regardless of which one is currently displayed.

Changing the Tally address makes all previously read Tally observations require a fresh read. Refreshing only one company does not make another company's old-source stock current.

## 5. Check the stock before relying on the display

Complete this with your Tally administrator or Stockbridge provider during first setup:

1. Compare the selected company name with Tally.
2. Compare several familiar items with the corresponding Tally stock summary, using the **same date/reporting period and units**.
3. Include an item with stock, an item with zero, and a newly created item. If the business uses negative balances or different units, include those too.
4. Confirm a Tally item appears even if it has no mapped listing. Imported marketplace listings can exist without a Tally mapping. A listing import does not verify a pack size or create a stock mapping.
5. If another company is loaded, switch companies and confirm its quantities stay separate.
6. After an ordinary sale is billed in Tally, choose **Refresh inventory** in **Inventory** and check the resulting quantity. Do the same after an ordinary stock receipt when practical. Do not create a fictitious live bill just to test the app.
7. Ask the provider to record the verified Tally release, company/item identities, units, reporting period and results. Differences must be investigated before the display is accepted.

**This version reads company-wide closing balances.** A godown is a Tally stock location. Confirm the mapping only when this entire item's balance can fulfil orders at the selected pickup location. A business that needs separate godown balances for different warehouses must first agree how to allocate that stock.

A dash **-** means the quantity is unknown or unavailable, not zero. If a read fails, the last saved quantity can remain visible. Check the connection message and observation time before interpreting it as current stock. The app must not invent zero to hide a failed read.

The current live Tally import leaves brand blank on new items. Inventory shows **All brands** when the company has a saved brand. You can also search for a brand such as `CEAT` when it appears in the item name, listing title or SKU.

## Optional: verify seller-owned Flipkart API access

Use an approved **Self Access** application registered by your business for its own seller account. Confirm with your provider that this access arrangement applies to your installation. See [Flipkart's access rules](https://seller.flipkart.com/api-docs/FMSAPI.html#application-registration).

1. Sign into the intended seller in Flipkart and open **Profile > Developer Access > Self Access**. Check for an existing application before creating another.
2. If you need to register, supply the application details for your business and the public website requested in Seller Hub. Check the status there. If it shows **Pending**, wait for Flipkart approval.
3. Obtain usable **Application ID** and **Application Secret** from Flipkart when access is approved. These are separate from the seller password. Enter them directly into Stockbridge; do not send them to support.

## Manage marketplace accounts and listings

You can use this view without connecting or selecting a Tally company.

1. Open **Marketplaces > Add account**, choose **Flipkart**, and enter an account name, Application ID and Application Secret. Flipkart is the currently supported choice.
2. Choose **Verify and save** to check access, protect the credentials and import this account's listings. **Save without verification** stores the credentials locally. Choose **Check connection** later to verify access and attempt the import. Each account has independent credentials.
3. Choose **Open listings** and check the listings and last successful refresh. If the import failed, the account row explains why. Choose **Refresh listings** in the listings view to retry. When Flipkart omits the seller ID, a successful nonempty import shows **Listing ownership verified · Flipkart did not supply a seller ID**.
4. Review the listings, including those without Tally mappings. Search by title, SKU or product reference, or filter by status across the complete last successful import. If a search, filter or page fails to load, choose **Retry listings** to load that view. During a refresh, the current listings stay visible until the updated page is ready. If a listing refresh fails, earlier observations stay available. Check their age and choose **Retry refresh** to request a fresh import.
5. Use **Add account** for a different seller. When updating a linked seller, **Verify and save** keeps the existing access if the catalogue is unavailable, empty or belongs to another seller. **Save without verification** immediately replaces the stored credentials. Replacing one account's credentials with another seller's credentials does not transfer the account's seller binding. An empty account cannot yet establish a new seller identity.
6. On an account row, use **Check connection**, **Update credentials** or **Disconnect locally** as needed. Local disconnect removes this account's saved access. After a restart or credential change, wait for a successful catalog refresh or choose **Refresh listings** before making a stock change.

Credentials are protected for the current Windows user outside the database and its backups. A new computer or Windows login needs connection setup again. Tokens are held only while Stockbridge runs. Sample accounts use no credentials and make no marketplace requests. If a previously saved listing disappears from a successful refresh, its stock becomes unavailable and editing is blocked; its identity and unfinished update history remain for review.

### How imported listings relate to Inventory

Choose **No marketplace** under **Seller account** in **Inventory** to see Tally stock without seller listings. Your browser remembers this choice for the company. Existing mappings, reservations and automatic updates stay in effect. Select a seller to manage updates for all Flipkart sellers in the company, or a shop to manage updates for that Odoo shop. Odoo checks run on the Tally stock interval.

An approved Flipkart order on hold reserves its full mapped quantity while the remaining stock continues syncing. A conflicting item, quantity or prior bill can still require review. For shared stock, a temporary conflict between reservation checks can leave the displayed Odoo quantity unchanged until the next scheduled check. A verified zero takes effect immediately.

With a marketplace selected, the four totals at the top of **Inventory** also select what appears below. Choose **Low physical stock** to check items at or below their threshold, or **Saved proposals** to find drafts that still need review. Choose **Tally stock items** to see all items, including listings whose calculated stock already matches the last Flipkart check.

**Review changes** counts only drafts ready for review in your selection or filtered view. Blocked drafts remain in **Saved proposals**. Open a listing to inspect or discard its draft. **Calculate** skips Odoo listings that are already in sync. A pending **Set to zero** or **Resume** action still needs your decision.

Mapped listings start expanded beneath their Tally stock items on your first visit. Choose **Collapse all** to hide matching listings across all filtered pages or **Expand all** to show them again. Your browser remembers the last of these two choices for all items when you reload or switch companies or sellers. The arrow beside one item changes only the current view. Stockbridge keeps your listing selections and unsaved edits when you collapse rows.

Stock items start in A–Z order. Choose **Tally stock** or **Available** to see the highest quantities first across all filtered pages. Choose the same heading again to reverse the order, or **Stock item** to sort by name. On a phone, use the sort menu. Missing quantities always come last. **Available** uses the saved quantity shown, including **After keep-back** when orders have yet to be checked. Unsaved previews do not change the order.

Choose **Columns** at the right of the filter toolbar or tap the columns icon beside the sort menu on a phone. You can show or hide **Tally stock**, **Keep back**, **Available**, **Reservations & calculation** and **Actions**. Clear **Actions** to hide **Map listing**. You can still open each listing’s menu to review a proposal, view history or remove a mapping. To bring back **Map listing**, select **Actions** again.

Save or cancel any Keep back edits before hiding that field. Hiding the sorted column returns to A–Z. This browser remembers the sort order and visible columns. Choose **Reset** in the picker to show every column and return to A–Z.

Search accepts words in any order across a Tally item and an individual mapped listing. For example, `145/70R12 X3` finds SKU `145/70R12_X3_2_2`. **All pack sizes** appears when a mapped listing for the selected company and seller has a saved **Set of**. If the selected size disappears after a refresh or mapping change, Inventory clears that filter. Selected listings stay selected even when hidden by another view. After **Clear selection**, **Calculate** and **Review changes** use the current filtered listings. **Set to zero** requires a new selection.

Under each Tally item, listings appear in ascending **Set of** order. The number shown is the package count you accepted or the Tally units per sale you entered. Listings with the same number are ordered by seller SKU, then pickup location. **Unknown** sizes appear last.

The **Seller account** dropdown shows the marketplace logo beside the selected seller’s exact saved name and beside each account in the menu. Each mapped listing also shows its marketplace logo, seller name and pickup location. The Tally item above it shows **Available for marketplaces** after a verified stock check. Hover over, focus or tap **reserved** to see the marketplace, seller, order ID and Tally units from the same calculation. The total includes outstanding units across all shipments of the order. An earlier calculation may have only a seller total. **Reserved unavailable** opens the blocking orders when there is no verified balance. Choosing another seller changes the listings in view. The item’s total and breakdown cover all participating sellers in that Tally company.

The time beside the reservation shows which orders the check covered. If a stock or reservation read fails, **Available using saved inputs** shows the result of combining successful reads with earlier values. Open **reserved** in either marketplace to see the Tally observation time, seller checks and saved order references. **Last verified** means the current balance could not be confirmed. A seller that has never had a successful reservation check for this item must complete its first check. A successful check with zero reservations counts. Returning to Inventory or restarting keeps the saved figures visible while the next check runs. **After keep-back** is the Tally balance less the standing keep-back alone.

Calculate, reviewed Publish and automatic sync use these inputs with the advertising settings you chose. For example, if Tally goes from 16 to 14 tyres after an offline sale and a Flipkart order for four is still open, 10 tyres are available. When the matching bill brings Tally down to 10, Stockbridge clears the four reserved and still has 10 available. If only one seller’s check fails, its last known reservations carry forward and new orders from other sellers count immediately. If Flipkart reports an order with an unclear sale or cancellation status but the exact stock item, pack and quantity are known, those units stay reserved while the order awaits review.

### Review a blocked reservation

A **Partial check** can mean Flipkart orders were checked while Tally was offline. Compare the Flipkart order time with the last Tally read. The summary counts items using saved inputs separately from mapped items with issues and unmapped items with unknown stock. A blank Tally balance stays unknown. Look under **Orders blocking the latest check** in the reserved details and search the order ID in **Order matching**. Check **Waiting** or **All** when there is no action available. A reservation marked **(last verified)** predates the blocked check and may exclude the new order.

If Stockbridge is still running when Tally goes offline, **Refresh inventory** can send eligible increases and reductions with automatic updates on. **Calculate** only prepares drafts. Suppose Tally last reported 12 tyres, no units are kept back and a new Flipkart sale reserves 4. That leaves 8 tyres, or 4 pairs before advertising rules. When the next stock check reports 8 and Stockbridge verifies the corresponding bill, 8 are still available. Check any counter sales made after the last Tally read separately.

If a newer Tally reading contradicts a saved balance, Stockbridge waits for a fresh stock check for that item. A cancelled return can also need confirmation that Tally deducted the original sale. Check the reason on the saved proposal. Other eligible listings can continue syncing.

If the only missing balances belong to unmapped Tally items, **Refresh inventory** reports that the marketplace order check succeeded and gives the number of unknown balances. The company check stays partial. Check those balances in Tally before mapping the items.

Flipkart can briefly show the old quantity after accepting an update. The final refresh count includes confirmations received for that same request while other listings were being checked. For a later confirmation, check **Activity** before taking further action.

If a buyer cancels a return, the original sale still counts. If Flipkart changes the original back to Delivered, Stockbridge rechecks the earlier deduction. An unbilled sale keeps its units reserved. Each replacement stays reserved until its own cancellation before pickup, bill deduction or sellable return is verified. The remaining stock can sync. Check that the original posted Tally bill still deducts the right item and units. A replacement can use the same order ID and needs its own stock. Do not use the original bill for the replacement. Stockbridge checks the exact Flipkart shipment and return records on refresh. If Flipkart cannot confirm a cancellation after the replacement was last seen before pickup, Stockbridge retries automatically. A missing shipment alone never releases the stock. A courier return in transit adds no sellable units. Confirm **Received back and sellable** only after checking all the goods. Keep the tracking date unchanged when investigating an individual order.

With starting stock confirmed, **Marketplace orders** checks reservations on the interval in **Settings**. Choose **Refresh inventory** to check sooner. **Calculate** prepares drafts from the latest verified saved stock and reservations. It makes no requests to Tally or Flipkart and starts no automatic updates. Check the oldest input times in the results. A warning identifies older data or a source that was unavailable. New sales can be missing until the next check. After an upgrade, items with earlier orders may need one refresh before Calculate can use their reservations. If a required seller check is missing or the stock setup changed, resolve the reason shown and refresh before calculating again. For example, four tyres in Tally, none kept back and two reserved leave two available. A listing sold as a Set of 4 can supply zero complete sets. **Publish** verifies the reviewed calculated stock again before sending it. If the quantity changes during review, check the revised quantity for that listing.

To set stock aside, enter a quantity in **Keep back from marketplaces** on the Tally item's own row. Use its Tally unit, even when a marketplace listing sells a pair or a larger set. As you edit, Stockbridge checks unbilled orders. Choose **Save** to apply the setting across the item's mapped listings. Company sync uses it on the next eligible update. With sync off you can calculate and review proposals. Enter **0** to release the stock.

For example, eight tyres with two kept back and one already reserved leave five tyres, enough for two pairs. If you enabled the Flipkart tyre minimum, the pair listing can advertise five while at least one complete pair remains. If you manually enter more packs than remain after reservations and keep-back, even with zero kept back, Marketplaces and Inventory review both ask you to confirm that quantity for the pickup location. Calculate and automatic updates use the tyre advertising options you enabled for that listing and pickup location.

1. In **Inventory**, select your Tally company and seller account. Choose **Map listing** on the Tally item. In **Listing**, type part of the seller SKU or product title, or paste the FSN (Flipkart product ID) or Flipkart listing ID. Exact identifiers appear first. A similar name or model can suggest a listing. Check the product, variant and warehouse. Click the matching listing or use the arrow keys and press **Enter**. Press **Escape** to dismiss the list and keep your current choice. If the listing has no reported location for the SKU, select the seller’s pickup location or choose **Choose later** and save the mapping. **Edit Set of** lets you complete a pending pickup choice. The choices come from enabled locations in the selected seller’s imported catalogue. If none appear, check the registered pickup location in Seller Hub and refresh the account in Marketplaces. Use **Calculate** and **Review changes** to publish to the confirmed location. Stockbridge checks the quantity reported for the listing after the update.
2. Under **Set of**, choose **Use package count** only when the number of shipping packages equals the number of physical Tally units sold together. For a two-tyre sale shipped in one parcel, choose **Enter a number** and enter **2**. These choices work for every category. The SKU and title do not determine the number.
3. Confirm that this item's entire company balance supplies this location. For an eligible tyre listing, **Apply the Flipkart tyre minimum of 5** raises one to four available sets to five. The independent **Advertise 100 on Flipkart when at least 5 complete sets are available** option sets the calculated quantity to exactly 100 from five available sets onward, even above 100. It starts unchecked. Both options give zero for zero complete sets. Any remaining sales allowance can reduce the final quantity. Each mapped listing draws on the same physical balance, so check low stock carefully when several listings use one item.
4. Choose **Save mapping**. The listing row now shows its **Set of** value and source. Choose the pencil in that cell to edit it, then **Save Set of**. The same workspace restores your mapping and choice when Stockbridge restarts.

To view the product on Flipkart, select the square-and-arrow icon beside its SKU in **Inventory**. The page opens in a new tab. The icon appears when Flipkart supplies a product link for that listing. After upgrading, choose **Refresh listings** in **Marketplaces** to pick up links immediately, or wait for the scheduled refresh.

For a **Set of 2**, count the tyres available after reservations and keep-back. With both options selected, nine available tyres give four complete pairs and advertise five. Ten available tyres give five pairs and advertise 100. If availability returns to nine tyres, the next calculation returns to five. With only **Advertise 100** selected, nine available tyres advertise four.

When Stockbridge detects a change to a stock item's base unit, Inventory shows the previous positive **Keep back from marketplaces** amount and the unit information it has. Enter and save the amount you intend to keep in the new unit. After an upgrade or restore, an older positive amount can appear with its original unit unknown. On that item’s row, enter the quantity you want to keep back in the unit beside the field and choose **Save**, even if the number is the same. You can enter **0** to release it. Stockbridge remembers the confirmation across restarts. Items with zero kept back carry on as usual.

### Publish stock from Inventory

Each page shows up to 50 Tally items with their matching listings. Search, **Select all filtered listings** and bulk actions cover every matching page. An explicit selection takes priority even if you change the filters. **Show unsaved edits** takes you back to a page with an unfinished quantity edit.

1. Select listings and choose **Calculate**, or leave them unselected to calculate across all filtered pages. Calculate skips paused listings and keeps their saved proposals. For each eligible listing, it uses Tally stock less covered unbilled orders and keep-back, then applies the listing’s **Set of** and stock rules.
2. Check the calculation result. Five active listings already showing and calculating to zero can give **5 match the last Flipkart check · 0 to publish**. A paused listing with a proposed resume still needs review even when both figures match. A dash means the marketplace quantity is unknown. Blocked listings are grouped by reason. Expand a reason’s affected listings to see their SKUs and pickup locations or use **Fix Set of** where available. **Review ready drafts** opens the eligible rows even when the details are collapsed.
3. In **Review changes**, start with the eligible count. If none qualify, read the reason under **After publishing** for each blocked proposal and return to Inventory to resolve it. Check the seller account, SKU, pickup location, observed quantity, proposal and what happens to sync after publishing. **Discard proposal** clears only that row’s saved proposal. Its stock and sync setting stay in place. Closing the review keeps the remaining drafts. Choose **Publish** to check and apply the eligible rows. **Publishing 2 of 5** means Stockbridge is working on the second of five eligible listings. Wait for the results to see which updates succeeded.

   For calculated stock that needs reservations, Publish checks orders and Tally again. Listings can share a check for up to two minutes from the start of the order scan. A newer verified check takes over as soon as it is available. If a quantity changes, review that listing again. Other eligible listings can continue.

4. Read each result. For example, if you reviewed 8 and another unbilled order brings the calculation down to 7, review and approve 7 before sending it. If Flipkart already shows 7, it needs no stock update. Other eligible rows can still publish. **Confirmed** means Stockbridge found the submitted quantity at the pickup location after Flipkart accepted the update. **Unchanged** means the quantities already matched. For an uncertain result, open the listing in **Marketplaces** to see what Flipkart has confirmed.

For a Tally stock change or a reviewed calculation on an unpaused listing, Flipkart sometimes returns the correct active listing and enabled pickup location with the quantity blank. Stockbridge checks once more before sending a positive quantity. If only the quantity is still missing, Stockbridge can send the number of packs verified from Tally, orders and your stock settings. It can send a calculated zero on the first verified check. If Flipkart cannot verify the listing or location itself, Stockbridge sends nothing. Automatic sync keeps the change queued for a later check.

To propose zero stock, check the mapped listing at each pickup location you want to change, then choose **Set to zero**. The button is disabled until you select a listing. To select every listing matching the filters, use the **Select all filtered listings** checkbox at the top of the table. If the toolbar shows selections hidden by filters, use **Clear selection** first to start with just the current results. Stockbridge prepares zero drafts for eligible selected pickups and lists any selected pickups that need attention.

For another manual quantity, type it in **Proposed stock** and choose **Save draft**. Automatic refresh keeps manual drafts for review, even when they match the calculation. Publishing a manual quantity pauses that pickup, including when Flipkart already shows that quantity. Before publishing, **Discard** in review clears the draft. On an unpaused listing, **Calculate** can also replace the draft using saved inputs. Company automatic updates are a separate setting.

For example, with 12 tyres in Tally, two reserved, two kept back, **Set of 2**, and the tyre minimum off, Calculate proposes **4**. Select that pickup and choose **Set to zero** to propose **0**. Calculate again before publishing and the proposal returns to **4**. If you publish **0** first, the location pauses. Calculate now skips it. **Resume sync** proposes **4** and shows **Resume Tally sync** in review. Publish the verified row to resume, or discard it to keep the pause.

Manual quantities must fit the 5,000-unit Flipkart location limit. For a quantity that uses stock you kept back, review asks you to confirm the override for that location. The usual Inventory limit before keep-back still applies. Save or discard unsaved field edits before a bulk action. **Show unsaved edits** finds a hidden edit. **Discard edit** beside the field returns to its saved value.

### Use automatic stock updates

Select a Flipkart account and open the automatic updates preview in **Inventory**. It covers every Flipkart seller mapped to the selected Tally company, including accounts hidden by your filter. Compare the observed and expected quantity for each seller, SKU and location. Paused listings stay paused. Waiting listings can start automatically once their checks pass. Newly verified mappings also follow the company setting.

For Odoo, **Automatic stock updates** applies to **This Odoo shop**. Turning updates on syncs eligible listings immediately. Scheduled checks then run at the Tally stock interval. Use **Refresh inventory** to get current data or **Calculate** to prepare proposals for review.

**Uses saved inputs** means the next sync can use an earlier reading. Check the oldest input date and compare the target with current shop stock. Enabling sync or keeping back fewer units can raise advertised stock immediately, even with Tally offline. A one-listing trial requires fresh checks. A verified sale on its own only reduces stock when the listing’s rules produce a lower target.

To check one result first, choose **Try one listing**, review the location and calculated quantity, then approve that listing’s update. In live mode this can change stock at that pickup location. When the two quantities already match, Stockbridge reports that result without sending stock. The trial preserves your drafts, stock policy and company setting. Open a fresh preview to enable automatic updates for the company.

A Tally stock change recalculates eligible listings across the company’s participating seller accounts. With starting stock confirmed, Stockbridge also checks for new marketplace sales on the **Marketplace orders** schedule. If two tyres supply both singles and pairs, selling one single can set the pair listing to zero as soon as Stockbridge verifies the sale and the pair listing’s current stock. An update triggered solely by a sale waits for a number from Flipkart. If a sale lowers available stock from 8 to 7 and Flipkart already shows 7 or fewer, Stockbridge leaves that quantity in place. Repeated checks and billing the same sale count it once. Choose **Refresh inventory** to check now.

Stockbridge fills in the first **Proposed** quantity when it verifies a mapped order and checks it against Tally. Its unbilled units reduce stock available to all listings for the item. Background changes to stock, keep-back, listing settings or reservations refresh calculated proposals, including when company sync is off or the listing is paused. They preserve saved manual proposals. Saving a zero while an order awaits verification keeps that check pending.

For example, suppose Tally shows 8 tyres, **Keep back** is 0 and a customer orders one **Set of 4**. Before you enter the bill, 4 tyres are reserved and 4 are available, enough for one more set. With the tyre minimum off, the proposed stock is **1**. If Flipkart shows 5 and company sync is on, an eligible, unpaused listing can drop to 1. With the tyre minimum on, the proposed stock is **5** and a listing already showing 5 needs no update. When you bill the sale, Tally falls to 4 and the four reserved tyres are released. One complete set is still available.

Before Stockbridge can publish a calculated quantity above zero to a listing, [set the starting stock for automatic updates](#set-the-starting-stock-for-automatic-updates). If the verified number of listing units differs from the number reviewed, an eligible automatic update can still send the latest stock. With company sync off or the listing paused, the new proposal is available for manual review.

Inventory and the marketplace stock editor show whether the company is syncing and whether a listing is paused or waiting. On a Flipkart seller account, **Flipkart status** describes the offer on Flipkart. If Tally is unreachable, each company can continue eligible stock updates using its last successful balance for the item. An item that still needs its first Tally balance waits. Open **reserved** to see when Stockbridge last checked the inputs it used.

To stop automatic updates for a company, choose **Turn off automatic updates**. To pause one destination, choose **Pause automation** on its row. A lock and **Tally sync paused** identify that location. To resume, choose **Resume sync** beside the lock or select one or more paused listings and choose **Resume sync** in the Inventory toolbar. The toolbar action uses only the selected paused listings.

**Resume sync** waits for a company stock check already in progress. It can prepare the proposal from today’s verified reservations if they still apply to every selected item and the order cutoff is within your **Marketplace orders** interval. Stockbridge uses Indian calendar days. During a Tally outage, the check can use the last verified Tally balance. If the saved figures are too old or the inputs have changed, Stockbridge runs the usual checks. If the calculation fails, fix the issue shown and choose **Resume sync** again.

**Review changes → Publish** checks the stock again. A sale since the proposal was prepared can change the quantity and require another review. Each pickup stays paused until its resume proposal is successfully published.

The **Auto** badge means the normal stock calculation applies. A finite sales allowance appears on listings that have one. **Queued for a stock check** means Stockbridge will compare the calculated stock with the marketplace observation on the next eligible sync. The comparison can result in a stock update or confirm that the listing already has the right quantity. With company updates off, you can still see the proposal. Automatic publication waits until the company’s updates are enabled. When you upgrade, listings previously marked **Kept out of stock** appear as **Tally sync paused**. Their current listing quantity stays in place during the upgrade.

If a Flipkart catalogue refresh times out, keep your existing **Set of**. For example, a confirmed set of four still reserves four tyres per sale. Stockbridge shows the failed refresh and retries automatically. For a verified seller, order checks and eligible stock updates can continue, including with saved stock while Tally is offline. Each update still needs a verified listing and pickup. Wait for a successful catalogue refresh before using a reported package count for a new mapping or stock source. After a restart or a change of credentials, Stockbridge must verify the seller again.

If Flipkart reports a different shipping package count, Inventory shows both values and pauses publication for that mapping. Open **Set of** and accept the new count, or keep the previous number as a custom value. If Flipkart returns the listing without a usable count, refresh the account or explicitly enter a number. A custom Set of keeps its value when the shipping count changes.

### Start using company stock at a billing-only pickup

1. In **Inventory**, choose **Set up stock sync** on the billing-only pickup. You can also open **Edit Set of** and select **Use company stock to supply this pickup location**.
2. Check that the displayed Tally item supplied earlier sales for this seller, listing and pickup. Confirm the **Set of** used for those sales. If the saved number was wrong, enter the actual Tally units used per sale.
3. Choose whether to join company stock sync or **Keep this listing paused**, then choose **Save and recheck stock**. The first option follows the company's automatic updates setting. If an older tab asks you to reopen the form, refresh Inventory and choose **Set up stock sync** again. You can leave the pickup mapped only for billing if you are unsure about its stock source.

With current starting stock, Stockbridge keeps the tracking date and checks eligible saved Standard and Self-ship orders against Tally. Unbilled units reduce the stock available to every listing supplied by the item, even when the new pickup stays paused. Stockbridge retries pending checks automatically. If the confirmed units disagree with a recorded bill, check the affected item in **Order matching**. Unrelated stock can continue syncing. If starting stock has never been set, set it in **Order matching**. An earlier warning about a different setup change still needs review.

### Apply a stock or price change

An **Inactive** listing can be blocked or waiting for reactivation. In Seller Hub, open **My Listings** to see why and take action.

If the latest catalogue check failed, refresh listings before editing. For a billing-only pickup, choose **Set up stock sync** and confirm the stock source in Inventory. A price discrepancy holds further stock and price updates on that listing. Compare the requested and observed values, choose **Check result**, and contact seller support if Seller Hub continues to show a different price. Stock recovery applies only to stock requests.

1. Open the pencil beside **Stock**, **MRP** or **Selling price** on the intended listing. For stock, check the exact location shown; changing one location does not copy the quantity to other warehouses.
2. Enter a whole stock quantity or whole-rupee price. Stock accepts 0 to 5,000 in this view. Prices must be positive, and selling price cannot exceed MRP. Title and SKU are display-only.
3. A manual stock edit to a Tally-mapped listing pauses sync for that seller’s listing at the selected warehouse. If you set listing stock to 2, a customer buying one can still reduce it to 1. If your shop sells out in Tally, Stockbridge skips the automatic update to zero while the location is locked. Use **Resume sync** beside the lock to prepare a calculated proposal. Review and publish the proposal to resume that location.
4. Live **Limited sales** blocks positive stock until order reconciliation is available. To remove the constraint deliberately, select **Change stock policy**, read the effect and choose **Confirm automatic policy**. Any existing pause stays in place until you publish a verified resume. Keeping the policy permits only edits that satisfy it.
5. Choose **Apply and pause sync** for mapped stock or **Apply** for an already paused location, unmapped stock or a price. If Stockbridge blocks the edit before submission, check its message and review the current value. Once Stockbridge submits a mapped stock edit, the location stays paused even if the marketplace rejects the quantity or the result is uncertain.
6. Wait for **Updated**. If the readback differs or stock is missing, Stockbridge checks again and holds further edits to the listing. Use **Check result** for an earlier check. Once Stockbridge has proof that the earlier request finished or was never sent, choose **Review current stock** and verify the seller and pickup.

   - For a direct edit recorded on an unmapped pickup that is still unmapped, **Accept current stock of N** records the freshly observed quantity and closes the attempt. For example, if you entered 5 and Flipkart now shows 4, accepting 4 sends no stock update.
   - For a mapped pickup, compare **Current Flipkart stock** with the quantity calculated from Tally and covered orders. If the pickup was mapped only for billing, confirm its stock source in Inventory before this review. **Approve and keep** closes the review when they match. **Approve and send** requests the reviewed quantity. Older attempts whose original mapping status is unknown also need a verified stock mapping and order coverage.

   A change in quantity, destination or mapping, or an expired review, requires a fresh review. The original attempt stays in history.

7. If the submission reply was lost, Flipkart may still apply the request. Stockbridge can check the quantity automatically, but only evidence that the request finished can resolve its submission status. Contact support if this message persists.
8. Use **Open in Flipkart** for settlement. Stockbridge does not calculate or edit settlement, and does not present effective selling price as settlement.

Before first live publication, arrange a controlled, seller-authorized stock update with the provider and confirm its readback. After a restart, Stockbridge verifies the seller account and resumes checking outstanding stock submissions. A request that Stockbridge knows was never sent is available for seller review.

### Match marketplace orders to Tally sales bills

A verified match means Stockbridge found the corresponding stock deduction in the selected Tally ledger. **No matched bill** means it could not verify a bill for that item. Use the order item ID to compare the sale with Seller Hub.

1. Open **Order matching**, select your **Tally company** and choose the **Seller account**. You can search by seller name. The marketplace logo appears beside each seller and beside the selected account. Load the company in Tally and verify the account and its listings before the first live check.
2. In **Sales bill ledger**, search for the Tally ledger where you record this seller’s sales. This can be the party ledger on the bill or the sales ledger on its stock lines. Choose the ledger, the bill field where you enter the order reference, and the type of reference you enter. Choose **I match bills manually** if you keep the reference elsewhere or omit it.
3. Choose **Today in India**, **Last 7 days** or **Last 30 days**, then **Preview matches**. This setup preview checks Standard and Self-ship orders. Compare a known sale with its bill, stock item and units, then choose **Confirm billing setup**. You can save an empty preview. Repeat setup for each participating seller. Choose **View stock in Inventory** to check how many units are available across sellers.
4. Under **Order tracking**, choose **Set billing start date**, select an Indian calendar day within the last 30 days and choose **Save billing start date**. The date applies across the company’s participating sellers. If you already confirmed starting stock, Stockbridge uses that date. The first check reads the seller’s Standard, Self-ship, Express, Smart and Fulfilment by Flipkart order items from the saved date. Returning to **Tracked orders** opens the saved results. **Last complete check** tells you when the comparison with Tally last succeeded.
5. Start in **All**. Choose **To accept**, **Upcoming**, **On hold**, **To pack**, **To dispatch**, **In transit** or **Completed**. Each order item counts once. When shipments differ, the earliest unfinished stage takes priority. Expand the row for each shipment. **Upcoming** means Flipkart has approved the shipment but processing starts later. Check again at the time shown in India. A hold takes priority. Both stages still reserve stock for mapped seller orders. If the returns and replacements check fails, compare against Seller Hub and refresh. An unseen replacement can leave available stock too high. **Other** covers unknown stages. Under **Billing status**, choose **Needs action** for mapping or bill review, **Waiting** for items that need another check, or **Billed**. **All** and **Billed** include open shipments and the last 30 days of other items by order date in India. Starting a number search in **Needs action** switches to **All**. Search across tracked dates by order number, order item ID, shipment ID, Flipkart invoice number or Tally bill number. Choose **Custom range** to narrow the view. Browse 50 order items at a time, newest first.
6. If an item needs a mapping, choose **Map listing** on its row. Select the **Tally stock item** and confirm the **Set of** that applied to orders for this seller, listing and pickup. If the item was previously mapped without a pickup, choose **Confirm order pickup**. Stockbridge rechecks the bills after saving. For billing-only tracking, Express, Smart and Fulfilment by Flipkart, the mapping identifies what to look for on the bill. Stock updates for this mapping stay paused. If the listing or pickup cannot be identified, follow the row’s instructions to check Flipkart or refresh the listings in **Marketplaces**. If only the courier-return flag is missing from an otherwise bill-eligible order, you can map its known listing and pickup for billing. The mapping stays paused. Other pickups with a confirmed stock source can still calculate their quantities for the same item.
7. For a mapped sale with a known Tally bill, use **Find Tally bill** and verify the item and units. If several orders could claim the same deduction, review the competing sales and vouchers in Tally. **Release manual match** undoes a seller-confirmed link.
8. Expand **Fulfilment details** to see counts by type. **0** means the selected seller's search returned no items of that type for the period. **Unknown** means Stockbridge could not complete that seller's shipment check. A subtotal covers only verified types. Earlier items can appear as **Saved order item**. Expand **Verification details** for the marketplace timestamp and missing courier information. Unchanged full matches can stay under **Billed** as **Previously matched** when Tally or the entire seller account is unavailable. Check the bill number and last verification time. This is a record of the earlier check. New orders, partial checks and changes to a shipment, invoice or bill can put an item in **Waiting**. If a previous bill is missing from the saved history, let Stockbridge check again when both sources are available.
9. When a warning appears, check which search failed. A failed supplementary Flipkart lookup can leave items out even when the counts show numbers. If only Tally is unavailable, the order counts can be complete while some bills still need checking. If Flipkart denies access to invoice details, an order can still match by its order ID or order item ID. A match that needs the missing invoice number stays under review. If another seller account is unavailable, its name appears beside the count and a bill that both sellers could claim stays under review. Use the retry beside the warning to check the affected accounts and fulfilment type again. **Refresh tracked orders** starts a new check.

Above the **Tracked orders** section, **Saved billing setup** shows the selected seller’s sales bill ledger. Expand the row to see how bills are matched. Choose **Change setup** to edit the ledger or reference rule. While editing, choose **Cancel** to discard your edits and return to tracked orders. After **Preview matches**, choose **Back to tracked orders** to leave the preview without saving the changes.

If a Flipkart invoice number is missing from older search results after an upgrade, choose **Refresh tracked orders**. Stockbridge can find that invoice once Flipkart supplies the number during a check.

Use **Custom range** to browse an older period. To change which orders the whole company tracks, choose **Change tracking date** beside **Orders placed since**. When starting stock needs review, this action appears in the notice below the date. Tracking includes orders placed from midnight in India on that day, even if pickup happens later. Saving applies the tracking date to all participating sellers in the selected Tally company. If stock tracking is active, review the earlier reservations before confirming.

If a Seller Hub order is missing, enter its full Flipkart order ID in the search field and choose **Check exact order on Flipkart**. Compare the returned items, quantities, status and pickup location. At a verified location, **Check shipments awaiting handover** reads the seller’s shipment count for that location. A shipment can contain multiple items. Both lookups are read-only. Use **Refresh tracked orders** to check orders against Tally.

### Find a bill for one marketplace order

A bill can move from **Billed** to **Needs review** when a new check finds conflicting invoice details, or when Stockbridge can no longer verify which sale a manually linked voucher covers. For a manually linked sale, search **All** for the previously linked number. Retry the affected check. Once the evidence agrees, the verified bill can appear under **Billed** again. For a seller using invoice-number matching and stock reservations, a missing or conflicting invoice number also holds stock increases that depend on that bill.

If two observations of a sale disagree about its identity, quantity or shipments, open the affected order under **Needs action**. When **Review order conflict** is available, compare its listings, pickups, shipment quantities and affected Tally items with Seller Hub and your Tally records. Choose **Confirm order review** only when the review includes every stock source used for that sale. Stockbridge keeps the tracking date. Listings supplied by the affected stock can wait while unrelated stock continues syncing. If the destinations have no stock mapping, keep the order for later mapping. If an earlier stock deduction or confirmed return is incompatible with the current shipments, its evidence stays on the order and the affected stock remains under review.

If you posted a Tally bill for a mapped order, you can link it as soon as Flipkart approves the order, including while the goods await packing or pickup. Choose **Find Tally bill** and enter the number exactly as printed. Stockbridge searches the selected company and sales ledger. If two vouchers have the same number, check their dates and voucher identities.

Compare the marketplace order with the bill’s stock item, unit, outward quantity and reference. For example, a listing sold as a pair should show two tyres on the bill when Tally counts individual tyres. If the reference is blank or mistyped and you recognize the bill, acknowledge any reference difference shown and choose **Confirm bill link**. The link records the deduction for that order item. The next verified stock calculation releases any reservation for those units.

If only courier-return status is missing, Stockbridge can still match a bill automatically. For example, if you chose **Invoice number** and **Narration**, Stockbridge looks for the exact invoice number that Flipkart verified for the order item in the Tally narration. The same rule supports **Order item ID** in your chosen bill field. Exactly one bill must match the stock item and outward quantity, with no competing order claiming that deduction. If you chose **Order ID**, use **Confirm bill link** for a first link in this situation. The last verified marketplace status appears beside the bill. If you billed the order before pickup, Stockbridge rechecks the original bill as the shipment progresses.

If Flipkart splits one order item into several shipments, expand the shipment count on its row. Compare each shipment’s quantity, status, Flipkart invoice and Tally bill. For a single voucher covering the whole item, choose **Entire order item · all shipments** in **Find Tally bill**. For separate vouchers, select the shipment whose units the voucher deducted. If the vouchers share the same order reference, use the shipment’s invoice or your dispatch records to identify the correct one before confirming. A unique verified shipment invoice can match automatically when you use invoice-number matching. Each shipment matches as its invoice becomes available and the corresponding Tally voucher shows the exact outward units. If an already billed shipment later returns, Stockbridge rechecks its original voucher. A first bill discovered after the return needs your confirmation.

For example, if Flipkart split a quantity-two order into two one-unit shipments and you billed only the first, the row shows **1 of 2 billed**. Use **All** to see the item while the second shipment needs a bill. If Flipkart verifies cancellation of the second shipment before dispatch, the item stays in **All** with its partial bill. Once both shipments have verified bills, the item appears under **Billed**. With stock tracking enabled, a verified bill releases the reservation for the units it covers. To undo a shipment’s manual link, expand that shipment and choose **Release manual match**.

If you find the original sales bill after Flipkart reports a cancellation or return, locate the order in **All** and choose **Find Tally bill**. Check and confirm the original deduction even if its reference matches exactly. The bill and marketplace outcome stay visible together. Record any stock reversal in Tally so Stockbridge can read the updated balance.

If the bill is missing, check the number, company and ledger. If its stock details disagree or another order claims its units, resolve the discrepancy in Tally or review the existing order link, then search again. You can also correct the original reference in Tally and refresh Order matching. Use **Release manual match** to undo a link. If the voucher is later amended or cancelled, Stockbridge rechecks the evidence before using the match for stock.

Use [Returns](#follow-up-on-flipkart-returns) to track parcels and settlements for this seller. Keep using **Order matching** to check sales bills and release eligible reservations.

From Inventory, **View order details** opens the seller and order in **Order matching**. Use **Needs action** to find orders you can map, match or resolve. **Waiting for Flipkart** means there is no action to take in Stockbridge. The scheduled check follows the order. Only confirm receipt when the goods have arrived and are sellable.

A replacement has its own order item ID. An order placed before tracking started can still appear when a shipment is on hold, awaiting dispatch or in transit. For example, if the sale was on 4 December and tracking began on 5 December, a new replacement awaiting dispatch on 25 December can reserve its own tyres. Check Tally for bills before 5 December. The comparison still starts on 5 December. When two items share an order ID, a bill for the original sale could match the wrong shipment. For an earlier order, use **Find Tally bill** to confirm the bill for this item if your rule uses only the order ID.

**Current availability unverified** means a reservation check failed. The earlier balance is for reference. With a verified starting balance, Stockbridge can keep syncing during a Tally outage and reserve new orders against saved stock. Without a usable starting balance, the affected listing waits for a successful check.

### Set the starting stock for automatic updates

Stockbridge can reserve a covered sale as soon as Flipkart verifies it, including while it awaits dispatch. An **Upcoming** label in Seller Hub alone is insufficient. For held orders and replacements with a verified mapping and quantity, Stockbridge reserves the outstanding units and continues syncing the rest. A disputed mapping, pack size or bill can still prevent an update.

1. In **Order matching**, confirm the billing setup for each participating seller account. You can map a few listings in **Inventory** now and map others from their orders later.
2. Choose **Set starting stock** and select **Track orders from (India)**. Choose an Indian calendar date within the last 30 days. Tracking starts at midnight on that day and continues even with company sync off. Every earlier sale from a participating seller account must already be recorded in Tally. If your oldest unbilled sale is from Monday, choose Monday or earlier.
3. Check that your mapped listings' **Set of** matches the Tally units used per sale, that each seller sharing the stock has billing configured, and that only standard and self-ship orders use this balance. Choose **Confirm starting stock** when these statements apply. This opts the company into reserving verified unbilled sales from the stock you hold. If Smart, Express or Fulfilment by Flipkart orders share the balance, you can use **Set billing start date** on its own. Check the programme in Seller Hub and how you record any transfers to a Flipkart warehouse in Tally before confirming starting stock. A Flipkart delivery partner collecting a parcel at your shop is consistent with keeping the stock yourself.
4. When an unmapped order arrives, open **Order matching** for its seller and choose **Map listing**. Open **Tally stock item**, type part of its name or Tally ID, and choose the matching item. The choices show the unit and Tally ID to distinguish similar names. Confirm the **Set of** that applied to the waiting orders. One mapping covers that seller’s listing at that pickup location, including future orders. With company sync on, choose **Keep this listing paused** if you only want to count its orders. After saving, check the result for the waiting orders. A matching bill in the selected ledger settles its order. An unbilled sale reserves the units, including when a bill was mistakenly posted to another ledger.

While an order waits for its first mapping, existing mapped listings keep syncing. For example, an unmapped pair may draw from the same tyres as a mapped single. The singles calculation can then show two extra tyres until you record the bill or identify the pair’s source. Review waiting orders promptly.

For a first sale on an **already mapped pickup**, leave the setup as it is. Stockbridge checks the sale automatically and keeps the tracking date. A refresh can also supply the Flipkart seller ID for an already verified account without asking you to confirm again.

If Flipkart stops reporting a mapped pickup, check the named SKU and pickup in **Marketplaces** and refresh its listings. If a pack based on Flipkart's package count changes, check **Set of** in **Inventory**. Until Stockbridge can verify the affected sale, other listings that draw on the same Tally item can wait. Listings for unrelated items can keep syncing. For a company setup warning, open **Order matching → Review changed setup**. **Changes since confirmation** shows the recorded differences, such as the old and new Set of or sales ledger. After an upgrade, Stockbridge keeps the original date and orders when it can verify the previously confirmed setup. If Stockbridge cannot identify the exact change from the older records, review the current setup against the retained sales.

For a single-tyre listing with both tyre advertising options switched off, 4 in Tally and one unbilled order leave 3 available. Receiving two more tyres brings Tally to 6 and available stock to 5. When you bill that same sale, Tally falls to 5 and Stockbridge releases the one reserved tyre. Available stock stays at 5. Pack sizes and the selected tyre advertising options apply after the deduction.

When Flipkart verifies a cancellation before pickup, Stockbridge releases the unbilled item's reservation once. After pickup, keep the full unbilled reservation until all units for the order item are physically back and sellable. Choose **Received back and sellable** on the eligible row, check the order item and quantity, then confirm. If any units are missing or damaged, leave the reservation open. Stockbridge rechecks Tally before releasing units. For example, with 10 tyres in Tally and 2 reserved, receiving both sellable tyres restores availability to 10. For a split return, confirm that every shipment is back and sellable. Stockbridge shows the outstanding unbilled units it can release. If shipment A had a Tally bill and shipment B was unbilled, receipt releases B. Record any reversal for A in Tally.

For an order already deducted from stock by a verified bill, record any stock reversal in Tally. Stockbridge reads the resulting balance. A voucher that only changes ledger value has no effect on stock.

**Change tracking date** opens the starting-stock review with the company’s saved Indian calendar date. **Cancel** discards edits. Before moving the date forward, check that every earlier sale has been recorded in Tally. Earlier sales leave the regular billing period. The active shipment check can still reserve units for older orders. Tick the confirmation and select **Confirm starting stock** to apply the date. Stockbridge refreshes tracked orders from the saved date.

Adding a first stock mapping for a tracked seller keeps the company’s original start date and saved orders. This also applies when you confirm the first stock source and historical units per sale for a billing-only pickup. If the company flags a change to an established stock or billing setup, choose **Review changed setup** in Order matching. Check each seller’s sales ledger and reference rule, then expand **Current stock mappings** to check the pickups, Tally stock items and units per sale. If the displayed setup also applies to the sales already tracked, tick the confirmation and choose **Keep date and recheck stock**. Stockbridge keeps the original date and all orders, rechecks Flipkart and Tally, and applies the existing company sync setting and listing pauses. If earlier orders used a different source or pack size, reconcile those sales before confirming. A gap of more than 30 days since the last complete order check requires reconciliation of the earlier period and a recent start date.

A restart preserves tracking. After an offline database restore, select a tracking date and refresh orders and bills. If you use reservations, reconcile earlier sales and confirm starting stock again.

For a large order history, a full check may repeatedly take longer than the two-minute freshness limit. Reconcile the older sales against Tally, then choose **Change tracking date** and confirm a more recent start date. Keep any unbilled sale within the tracked period.

## 6. Understand refresh and background checks

In **Inventory**, choose **Refresh inventory** to read the selected company's Tally stock. You can continue working as soon as the Tally result appears. Stockbridge refreshes Flipkart listings and package counts in the background for participating sellers and the selected seller when eligible. With starting stock confirmed, it checks orders from the tracking date and updates reservations for verified unbilled sales. Company sync can publish eligible pending stock changes. Paused listings stay paused. Return to the same company and seller in this tab to see progress and the final result. Check each source's timestamp before relying on the figures.

At the top of **Inventory**, **Tally stock** shows the last successful stock read for the selected company. The marketplace logo and seller name identify the account whose **Listings last refreshed** time you see. Choose another seller to see its time. If no seller is selected, the **Marketplace listings** row says **No seller selected**. **Stock reservations** stays the same when you switch sellers or select **No marketplace**. It shows the Flipkart order cutoff for the company and a separate order cutoff for each linked Odoo shop. A missing or failed order check on one shop can leave a **Partial check** even when other sellers have current orders. For example, if that check finished at 1:23 pm and covered orders through 1:20 pm, the line shows 1:20 pm. Resume sync or Publish can verify one item more recently. Its row shows its own cutoff.

Scheduled and manual checks update these times. A failed check leaves the previous success visible and marks the affected line. Switching tabs or restarting keeps the saved times. **No successful check yet** means Stockbridge has no recorded success for that source and scope. After upgrading, the company-wide reservation time first appears when the next full check succeeds.

| Setting                | New workspace default   | What Stockbridge checks                                                                                                        |
| ---------------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| **Tally stock**        | 1 minute (60 seconds)   | Stock and new items in the companies open in Tally.                                                                            |
| **Marketplace orders** | 5 minutes (300 seconds) | Tracked orders and Tally bills for sellers with billing set up, plus reservations for companies with confirmed starting stock. |
| **Listings**           | 1 hour (3,600 seconds)  | Listing details, observed stock and package counts for seller accounts already imported.                                       |

To change a schedule, enter its interval in seconds in **Settings**, check the duration shown beside the field and choose **Save settings**. The Tally interval starts when the scheduled stock read finishes, even if it failed. Flipkart work can continue during that interval. Reconnecting the connector leaves the schedule unchanged. For an earlier stock check, choose **Refresh inventory**. Failed marketplace checks can delay their own retries. Upgrades retain saved intervals.

In **Connections**, open **Connection details** to see when Stockbridge last checked Tally. Each company shows its last successful stock read separately. If the hosted connector is offline, follow the recovery steps on the designated Tally computer. **Marketplaces > Check connection** shows the seller’s last access check. **Open listings > Refresh listings** shows the same seller catalogue time as Inventory.

**Order matching** keeps checking for orders while Stockbridge publishes stock updates. Both use the **Marketplace orders** interval. Each starts its next wait when its own check finishes. You may see a new order before the listing quantity changes.

While Tally is offline, Stockbridge uses eligible saved balances and keeps checking Flipkart and Odoo orders. If a quantity was already confirmed and the order check is still current, a failed Tally poll can skip repeating that work. Stockbridge checks again on the next order check or when Tally returns. Use **Refresh inventory** for an earlier check.

In **Order matching**, **Refresh tracked orders** shows the last full Flipkart search for the selected seller separately from the last complete comparison with Tally bills. Stockbridge checks earlier matches automatically when Tally reconnects. You can also refresh tracked orders once the company is open in Tally. You only need to review a match if a later check finds a problem. **Refresh preview** shows when Stockbridge checked the selected preview setup and period. Beside **Refresh tracked listings**, the company-wide order cutoff tells you how far the company order check reached. Refreshing one seller’s list can leave that cutoff at its earlier time.

Tally must be open with the relevant company loaded for fresh stock. Turning off the PC, sleeping it, signing out, closing Tally or stopping Stockbridge interrupts some or all of these checks. A restart of Windows does not automatically start this pilot; follow the daily startup steps below.

## Follow up on Flipkart returns

Open **Returns** in the sidebar and select the Flipkart seller. Everyone can browse saved returns across the seller's pickup locations. Only the owner can refresh or make changes. You can use this page without opening Tally or setting up bill matching. If Stockbridge asks you to verify the seller, choose **Marketplaces → Open listings → Refresh listings** for that account.

1. The first time the owner opens a seller, Stockbridge checks customer and courier returns started in the last 365 days including today in India. Later visits show saved records. For an earlier period, choose **Custom dates → Apply dates** to filter saved history, then **Refresh returns** to check Flipkart. Each refresh covers up to 365 days. You can filter a longer period of saved history.
2. Filter by return type or Flipkart shipment status. The status menu lists the statuses in saved history. After upgrading, choose **Refresh returns** to load product links and original package counts where available. Use the copy buttons for return, order and tracking IDs. The arrow beside a verified SKU opens its Flipkart product in a new tab. An amber **Last update** on an active return means the saved Flipkart update is at least seven days old. Check the refresh date and expand the row for available reasons and dates. Choose **Open over 60 days** to see unresolved returns from day 61 across all saved dates, oldest first. Even returns Flipkart marks completed can appear here. Check claim deadlines and eligibility with Flipkart. Expand the **Return ID** before editing. One order can have several returns, including a replacement.
3. Compare **Original shipment** with your dispatch records. When available, **Use original count** fills in **Expected packages**. Correct it or enter the number of returning parcels yourself (1–100). The original shipment can differ from the return. For repeated requests on the same item or a partial return, enter the count manually. A quantity of one can mean a set of four tyres in four parcels. If two arrive today, enter four, tick only those two, check their receipt dates and choose **Save changes**. You can record a tracking or label reference for each package.
4. Save the remaining receipts as parcels arrive. The last one closes the follow-up. To correct a receipt, untick it and save. Before reducing the count, clear and save any receipts and references on the packages you plan to remove.

If Flipkart reports a cancellation, check that you expect no more parcels and choose **Resolve cancellation**. Use **Reopen follow-up** to undo that decision and keep the receipts. A later refresh also undoes the decision if Flipkart changes the return status.

If Flipkart shows a courier return as delivered but Seller Hub says it was cancelled before pickup, check your dispatch records first. Only if the courier never collected it and no parcel is due, choose **Cancelled before pickup**, explain how you checked and select **Close without receipt**. This option requires an open, current return with no recorded receipts. **Reopen follow-up** undoes that decision. Claims and package references stay saved. A missing parcel after dispatch still needs follow-up.

### Track a Seller Protection Fund claim

File the claim on Flipkart and check its progress there. Stockbridge saves the details you enter. You can record a claim before counting packages or after receiving all of them, for example if one tyre arrived damaged.

**Shop follow-up** and **SPF claim** show separate results. If all four packages arrive and one tyre is damaged, tick all four and save. The return leaves **Open over 60 days** and appears in **Closed**. An approved claim for the damage stays in **Pending claims** until you receive payment and record settlement.

1. Expand the return and set **SPF claim status** to **Raised**, **Under review**, **Approved** or **Rejected**. Add the **Claim ID**, **Submission date** and **Next follow-up** if known. Choose **Save changes**. The SPF badge on the row shows the saved status.
2. Choose **Pending claims** to see claims awaiting settlement. The earliest follow-up dates appear first and undated claims appear last. **Follow-up due** shows claims due today or earlier in India. These reminders use the date you set. **Open** and **Closed** keep your search, type, status and custom dates. Selecting any other count clears these filters.
3. Once you receive the money, choose **Settled**, check the required **Settlement date**, enter the **SPF payment** if known and choose **Confirm SPF settlement**. Approval alone leaves payment pending. Settlement keeps the saved receipts.
4. To reopen a claim, select another claim status and choose **Reopen claim**. The previous settlement date and payment stay visible. Choosing **No claim → Remove claim** and confirming removes the claim and its payment details.

Use Indian dates from return creation through today for receipts, submissions and settlements. A follow-up can be in the future. The follow-up and settlement dates must be on or after submission when you supply that date. Package references and claim IDs allow up to 100 characters each.

If you accept a rejection, tick **Stop following up on this rejection** and save. This removes the claim from both claim filters and keeps its details in **All returns**. Untick and save to resume. Any missing packages stay open.

### Record prices and payments

**Item selling price** is the seller's price for this order item before promotional discounts. If Flipkart supplies it, the page labels it **Flipkart**. Otherwise you can enter it yourself. If a later refresh finds a different Flipkart price, both values remain visible. Enter **Order payout** for the amount Flipkart paid you for the original sale after adjustments. Record compensation separately under **SPF payment**. Stockbridge does not fetch or verify either payment.

All three amounts are optional. Enter rupees with up to ten digits before the decimal point and two after it, such as **8450.75**. Leave an unknown amount blank. Enter **0** for a confirmed zero.

### Find a return or retry a check

Search by order, return ID, SKU, tracking ID, package reference or claim ID. If a record changed while you were editing, choose **Reload saved returns** and check the latest details before saving again. Reload reads saved records only. Choose **Refresh returns** to check Flipkart.

If a refresh fails, retry with a shorter date range before relying on saved statuses. **Missing from latest check** means Flipkart omitted a saved return in the checked period. Check it against Seller Hub. Returns outside the chosen dates remain saved.

**Stock and bills stay separate.** Recording a package here confirms it arrived, even if it was damaged. For an unbilled sale, use **Received back and sellable** in **Order matching** only when all the goods are back and fit for sale. Record any reversal of a billed sale in Tally.

## Use Documents

Open **Documents**. Everyone with access to this shop, including every Viewer, can read and download every file. Upload only material you intend to share with the whole shop. The library stays the same when you switch Tally companies and works when Tally is offline.

1. Everyone, including Viewers, can choose **New folder** or open an existing folder. Add files here or at the top level. Choose **Upload files** to select one or more files, or drag files into Documents. Keep the page open until the upload finishes. Uploading the same name twice keeps both files, for example **Invoice.pdf** and **Invoice (2).pdf**.
2. Use **Large icons** or **Details**. **Created by** shows who uploaded the file or created the folder, even after the owner renames or moves it. Older items show **Not recorded**. New items added without a hosted login show **Local workspace**. Search by file or folder name across the whole shop. Choose the path beneath a result to visit its folder.
3. Select a file name to preview it or use **Download** for the original. For example, a Word preview shows text and an Excel preview lets you switch sheets. Open the downloaded file in its own application for original formatting, formulas or content beyond the preview.
4. Only the owner can rename, move or delete files and folders. On a narrow screen, tap **More** (three dots) beside an item to see its full name and choose **Rename**, **Move** or **Delete**. Download stays beside the file. A file keeps its extension. To remove a file or an empty folder, check its name and location and choose **Delete permanently**. There is no undo. Move or remove the contents before deleting a folder.

**Organize the view.** In **Details**, choose a heading to sort by name, creator, date added, type or size. Choose it again to reverse the order. Use the sort menu on phones and in **Large icons**. Folders stay above files. **Columns** lets you hide fields in both layouts. Hiding the sorted field returns to newest first, or name A–Z if the date is hidden. This browser remembers your choices. **Reset** shows all fields and restores newest first.

**File types.** Preview PDF, JPG, JPEG, PNG, GIF, WebP, TXT, CSV, TSV, DOCX and XLSX. You can also store and download DOC, XLS, PPT, PPTX, RTF, ODT, ODS and ODP files. Large, protected or unsupported content may show a partial preview or a download option. Stockbridge reads previews in your browser. An issued quotation stays in Quotations unless you separately add a copy here.

**Storage.** All folders share 500 MB. One upload can use all remaining space. Uploads in progress reserve space until completion, cancellation or expiry. Restart an interrupted upload from the original file. Deleting a file frees its allowance. Workspace backups include the library and may still contain previously deleted files. Keep backups private and allow enough disk space for each copy. Restoring an older backup returns the library to its contents at that time.

## Prepare a quotation

The owner saves the company's business details first. Viewers can create, edit, preview and issue their own quotations. Everyone can open any quotation and duplicate an issued one. Only the owner can change business details, delete drafts or finish someone else's draft.

**Created by** shows who started the quotation, even if the owner later edits or issues it. Duplicating an issued quotation puts your login on the new draft. Older entries show **Not recorded**, and new local entries show **Local workspace**. The login stays off the customer PDF.

**Find a quotation.** Choose the quotation number, party, creator, date or status heading to sort history. Choose it again to reverse the order. On phones, use the sort menu. Use **Columns** to hide fields. The quotation number and available actions stay visible. Hiding the sorted field returns to the highest number first. This browser remembers your choices separately from Documents. **Reset** shows all fields and restores the original order.

Save edits to your business details before leaving the screen. If the Indian calendar day changes after preview, return to the editor, check the validity date and preview again before issuing. Previously issued PDFs keep their original date and contents.

1. Open **Quotations** and select the Tally company. Confirm the printed business name on the first visit. Add a PNG or JPEG logo, address, contact details, GSTIN and default terms if needed. **Edit business details** updates the profile for future PDFs.
2. Choose **New quotation**. Selecting an item or entering a manual description saves a numbered draft. Closing an untouched form uses no number. Search and select any of the company's saved items, even while Tally is offline. Choose **Next: enter prices**, or **Add a manual row** to start without a saved item.
3. Enter each description, quantity, unit and tax-inclusive price. Use **Add row** for extra products or services. If you do not yet know a price, select **Price to be confirmed** on that row. This clears the price. Clear the checkbox to enter a new price. Enter **0** for a free item. An unmarked blank price prevents preview. Add party details, terms or a validity date as needed. Draft edits save automatically. **Save and close** returns to the list.
4. Choose **Preview PDF**. Use **Back to edit** for corrections. **Issue quotation** keeps the exact preview as the company's numbered copy. Choose **Save PDF**, **Print**, or **Share** when the browser supports sharing files. You can also save the PDF and attach it yourself.
5. Open an issued quotation to retrieve it again. **Duplicate as draft** starts a separately numbered quotation for revised prices. These actions use local workspace data and create no Tally transactions, reservations or marketplace updates.

**How totals work.** Four tyres at ₹5,000 each and a pending shipping charge show **Shipping** as **To be confirmed** and **Subtotal excluding shipping** as ₹20,000. With several pending prices or a long or repeated description, **Subtotal of priced items** covers only known amounts. You can issue a quotation with all prices pending. It has no total. When all prices are known, the grand total includes every line. **Show as alternatives** keeps the options separate and omits totals. Use **Terms** for a shipping note that applies to all options.

**Delete a draft (owner only).** In quotation history, choose **Delete draft** beside the draft. Check the quotation number and customer before choosing **Delete permanently**. This removes the draft and its preview from the workspace. There is no undo. The number stays reserved for that company. Issued quotations remain visible and cannot be deleted.

## 7. Set up and verify backups

Stockbridge already uses **SQLite**, a database stored in a file on your computer. You do not install a separate database server or create database tables yourself. It saves the application's observations, settings, drafts, mappings and history across restarts. It does not replace Tally or back up the customer's Tally company.

1. Ask your provider to help choose a backup destination, preferably on a separate customer-controlled drive.
2. In File Explorer, open that folder. Click its address bar and copy the complete folder path, including the drive letter or the full network server and share name.
3. In Stockbridge, open **Settings > Backup folder**. Paste the complete path, for example **D:\Stockbridge Backups** if that drive and folder belong to your computer. Do not blindly copy an example drive letter that does not exist.
4. Select **Save settings**. Stockbridge checks that it can write there. If it fails, the previous folder remains saved; correct the folder or its access permissions and try again.
5. Select **Back up now**. Wait for **Verified backup saved** and note the displayed location.
6. Open that location in File Explorer. Keep both the **.sqlite** backup file and the matching **.json** information file together. New backups include a checksum that support verifies before restoring.
7. Create a backup after setup, before each application update, and regularly during the pilot. Automatic backup scheduling/retention is not implemented yet.

Use **Back up now**, not a manual copy of the database while the app is running. Some committed changes can be in a companion working file; the app's verified backup includes them correctly.

Changing the backup folder affects future backups immediately. It does not move older backups. Completed backup copies can be stored elsewhere; keep the **active database** on the local computer, outside OneDrive/Dropbox and network shares. Backups contain business information, so share them only with authorized support.

Flipkart application credentials are not included in these database backups. Restoring the stock database in the same workspace keeps its existing protected credential file. Access tokens are held only while Stockbridge is running. After restarting, check the intended account and wait for a successful listing refresh, or choose **Refresh listings** yourself. A moved/new workspace, another computer or another Windows login needs credential setup again. Do not send protected credential files as a support attachment or try to copy them to another Windows login. After recovery, seller bindings remain but listing freshness is cleared; refresh each account before Apply or Check result. Unfinished attempts remain uncertain and are not resent automatically.

If you need to recover a backup, stop normal work and contact the provider. The pilot has no customer-facing import/restore button. Support can inspect a verified pilot backup and, with your approval, restore it while the app is stopped. This keeps a safety copy and your current connection settings, then requires fresh stock reads. The backup restores each item’s saved **Keep back from marketplaces** amount. Check these amounts against what you need to set aside today before resuming sync. Do not overwrite the active database yourself or assume that an old backup can safely resume marketplace policies. Your provider can guide you through recovery. A Stockbridge recovery restores the local inventory workspace. Your Tally accounting records and the quantities on Flipkart remain separate.

**Returns** recovers the records in the chosen backup. Older backups from before this feature have no return records. Refresh each seller's returns after recovery and recheck any receipts, cancellations and settlements recorded since that backup. Flipkart cannot restore the shop's manual entries.

For Odoo, recovery keeps each connected shop’s latest mappings and order history. It recovers missing shops from the backup without API keys. A conflicting company or stock mode for the same hostname or an incompatible mapping stops the restore. Reconnect recovered shops with their own keys. Shop and listing updates start paused and saved Odoo proposals are cleared. Verify access, refresh stock and orders, and check the retained deductions and hidden listings before resuming.

Restore also keeps seller identities and unresolved marketplace updates recorded after the chosen backup. It refuses a backup that conflicts with a known seller, weakens a current sales allowance, or loses a paused destination. Support must reconcile that conflict before replacement; the existing workspace stays intact.

## 8. Daily start, status and stop

Leave the Start window open while Stockbridge checks saved access. Reading protected credentials on Windows can take over a minute on the first launch.

**At the beginning of the day:**

1. Sign into the same Windows account used during setup.
2. Open Tally and load the required company.
3. Double-click **Start Stockbridge.cmd** in the same extracted application folder.
4. Check the selected company, connection result and stock observation time.
5. Open **Inventory** and confirm the expected mappings, **Set of** values and company automation setting. Check that the Tally and marketplace observations are fresh. For an uncertain publication, open the listing in **Marketplaces** and check the result.

**To check whether it is running:** double-click **Stockbridge Status.cmd**. It displays whether this installation is responding, the dashboard address and the data folder. The window waits for a key so you can read it. Do not share the contents of the internal runtime-control file found in that folder.

**To stop it:** double-click **Stop Stockbridge.cmd**. Wait for the confirmation that it stopped and saved data was retained. The application finishes an active source operation before closing its database. Closing only the browser is not the stop action. If shutdown is still finishing, wait and check Status before changing application files.

**After restarting Windows:** open Tally and use Start again. Automatic Windows startup, a Windows service and automatic crash restart are not included in this portable pilot.

## 9. Where your data lives

Use **Open Data Folder.cmd** to open the active pilot data folder in File Explorer. For the packaged pilot it is under your Windows profile:

`%LOCALAPPDATA%\Stockbridge\Pilot\data`

`%LOCALAPPDATA%` is Windows' name for a local folder belonging to your signed-in user. You can paste the full line above into File Explorer's address bar. Different Windows logins have different folders. Switching Windows users can therefore show an empty, separate workspace.

| File or folder                                           | What it contains                                                                                     |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `live.sqlite`                                            | Stockbridge's saved customer workspace; do not edit it directly                                      |
| `live.sqlite-wal` and `live.sqlite-shm`, when present    | SQLite's working files; do not delete while running                                                  |
| `backups`                                                | Default backup folder, unless changed in Settings                                                    |
| `migration-backups`                                      | Safety copies made for supported database-version upgrades                                           |
| `restore-backups`                                        | Safety copies kept before a technician-assisted pilot restore                                        |
| `live.diagnostics.ndjson`                                | Technical activity/error details for support                                                         |
| `startup.log`                                            | Startup messages if the dashboard could not open                                                     |
| `live.runtime.json`, while running                       | Private control information used by Start/Stop/Status; do not share it                               |
| `marketplace-credentials/<account-id>/`, when configured | Separate Windows-protected credentials for each added account; excluded from backups                 |
| `flipkart-self-access.credentials`, when configured      | Legacy primary account credentials; retained in place, excluded from backups and support attachments |

Application files and customer data are separate. Extracting a new application version does not itself move or erase this data. Starting from another extracted copy under the same Windows login uses this same pilot workspace; only one instance can own it at a time. Do not run two different versions against it.

A developer running a source checkout normally uses that checkout's **.data** folder instead. That is a different workspace. Installing this pilot does not automatically copy an earlier developer/pilot database into the new location; have the provider plan any transfer.

A fresh installation starts with an empty live inventory workspace. Your company records, credentials and mappings are stored under your Windows login. Keep your verified backups when moving to a new computer.

## 10. Updates, recovery and removing the pilot

1. On the same PC, sign in with the Windows account you normally use for Stockbridge. Extract the provider's new ZIP into a new application folder. If support configured a custom data folder, use the same setting for the upgrade.
2. Double-click **Upgrade Stockbridge.cmd** in the **new** folder. It stops the running copy, verifies a safety copy of the existing database in `migration-backups`, upgrades the database if needed, and opens the new dashboard. Keep the window open until the dashboard is ready. Existing seller credentials stay in the same Windows data folder.
3. Check your company, seller account and a familiar stock mapping. For daily use, open **Stockbridge** on your desktop. A successful upgrade creates this shortcut or updates the one Stockbridge created previously. If a personal shortcut already uses that name, or Windows restricts desktop changes, use **Start Stockbridge.cmd** in the new folder.

Your saved company sync settings, individual listing pauses and remaining sales allowances carry forward. Automatic updates for eligible listings resume after the usual checks. A paused listing stays paused.

If the workspace upgrade completes and the dashboard fails to start, run **Upgrade Stockbridge.cmd** again from the new folder. If the problem continues, give support the displayed safety-copy and startup-log locations. Keep the original safety copy. Support handles backup restoration separately when needed.

If Upgrade cannot find your workspace, use **Stockbridge Status.cmd** in the old folder to check its data path. Contact support if the upgrade reports an error. Keep the old application folder and the safety copy. Opening an upgraded database with the old application is unsupported.

There is no automatic updater or uninstall wizard. To remove application files, stop the app first and remove only its extracted application folder. The separate data folder remains. Deleting the data folder or backups is a separate decision and can permanently remove saved work; do it only after arranging a verified retained backup with the data owner.

An application backup is not a rollback of Tally bills or marketplace orders. Production restore must reconcile those sources before publication resumes. That full recovery workflow is still a release blocker.

For a supported database version, a newly created upgrade safety copy has a matching **.json** file alongside it. Keep the pair together for support to inspect and restore.

## 11. If something goes wrong

| What you see                                    | What to do                                                                                                                                                                                                                                             |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Double-clicking Start does not work             | Extract the entire ZIP first. Check that `runtime` and `dist` are beside the launch files. If Windows blocks the file, contact the provider/IT team.                                                                                                   |
| Browser says the page cannot be reached         | Run Status. If stopped, use Start. Use `http://127.0.0.1:4310` on this computer, not a phone or another PC.                                                                                                                                            |
| Startup says the address/port is in use         | Another app or Stockbridge instance may already use 4310. Contact support; do not close an unknown process or change database files.                                                                                                                   |
| Startup failed or Status cannot confirm the app | Use Open Data Folder and retain `startup.log` for support. Do not share `live.runtime.json`.                                                                                                                                                           |
| Tally is Offline or discovery fails             | Open Tally on this computer, load the company, confirm the HTTP port matches Settings, follow any Tally restart prompt, then retry Check & discover companies.                                                                                         |
| Correct company is missing                      | Load it in Tally, then discover again. Do not select another company merely because its name is similar.                                                                                                                                               |
| Stock differs from Tally                        | Compare company, date/reporting period, units and company-wide totals. Record the example and ask support to investigate; do not replace unknown values with zero.                                                                                     |
| Old stock remains after a failure               | This is the last saved observation, not a successful new read. Follow the connection error and refresh successfully.                                                                                                                                   |
| New Tally item is missing                       | Confirm it belongs to the selected company, save it in Tally and choose **Refresh inventory** in **Inventory**.                                                                                                                                        |
| No listings or a stock update is blocked        | Open the intended account and choose **Refresh listings**. Check Tally freshness and the listing's **Set of** cell. Open **Review changes** for the reason on each blocked row.                                                                        |
| API credentials are rejected or need attention  | Check the application belongs to the intended seller, its access is active, and the ID/secret were copied correctly. Use Check connection or Update credentials on the intended account row, then Refresh listings. Do not send the secret to support. |
| Self Access registration asks for a website     | Enter the public website for your own business or application. Ask your provider if you need help identifying the correct address.                                                                                                                     |
| Backup cannot be saved                          | Check that the saved folder/drive exists, is writable and has free space. Keep the live database and any previous verified backups.                                                                                                                    |
| A new Windows login shows no data               | Stop and check the original Windows account and data folder with support before creating a second workspace.                                                                                                                                           |

Open **Activity > Business activity** to see events for the selected company and workspace, grouped by local date. Each page shows up to 50 events. A teal check marks information, an amber triangle marks a warning and a red cross marks an error. Use **All levels** to filter or search across all pages by SKU, location ID or message. Expand an event to see the original operation and any details shortened in the list.

Open **Activity > Diagnostics** for the latest 200 entries (up to 64 KB). **Export diagnostics** saves the full current log. Export promptly when reporting a problem because the log clears daily or at 1 MB. Record the time of the problem, the action, the app/package version from Status/manifest, the selected company and any request reference shown in the error. Redact business details that support does not need. Never send passwords, application secrets, runtime-control files or complete order/customer payloads casually.

## What is still required for Flipkart synchronization

Live stock publication requires the seller's permission to test a real SKU and location. With the provider, first confirm the company balance and units against Tally, the account's listings and locations against Flipkart, and the **Set of** choice against the actual contents of one sale. Compare a small reviewed publication with seller-visible stock before enabling ongoing company updates.

The pilot uses company-wide balances. Per-godown stock allocation, live order tracking for finite sales allowances and production recovery still need further work. An existing sales allowance needs an explicit policy change before a conflicting direct edit can be applied.

Each seller using Self Access registers its own application and supplies its credentials locally. Ask your provider to confirm the access arrangement for your account before starting the pilot. See [Flipkart's registration instructions](https://seller.flipkart.com/api-docs/FMSAPI.html#application-registration).
