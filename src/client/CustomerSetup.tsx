export function CustomerSetup({ onOpenSettings }: { onOpenSettings: () => void }) {
  return (
    <section className="panel setup-panel">
      <h2>Set up this pilot</h2>
      <p>
        Use Stockbridge on the same Windows computer as Tally. This version reads your stock and
        saves verified backups. In Marketplaces, add your seller accounts and refresh their
        listings. Apply in a listing editor changes that value on the selected listing.
      </p>
      <ol>
        <li>
          <strong>Open your company in Tally.</strong>
          <span>
            In TallyPrime, look under F1 (Help) → Settings → Connectivity → Client/Server
            Configuration. Enable HTTP Server or Both, usually on port 9000. Some versions use
            Advanced Configuration instead. Follow your version's labels and any restart prompt,
            then reopen your company. This connection stays on your computer; no internet tunnel is
            needed.
          </span>
        </li>
        <li>
          <strong>Check the connection address.</strong>
          <span>
            Open Settings. Under Connection address, enter http://127.0.0.1:9000/ and replace 9000
            if you chose a different port in Tally. Choose Save settings, return to Connections,
            then choose Check & discover companies. If the check fails, follow the message and try
            again. Previously read stock stays visible.
          </span>
        </li>
        <li>
          <strong>Compare your stock with Tally.</strong>
          <span>
            Discovery only checks which companies are open. In Inventory, select the intended Tally
            company and choose Refresh inventory. Compare several items and quantities with Tally
            for the same company and date. The figures are company totals, not separate godown
            balances. A dash means unknown, not zero. After an ordinary stock change, choose Refresh
            inventory and check the observation time.
          </span>
        </li>
        <li>
          <strong>Make a backup.</strong>
          <span>
            In Settings, keep the suggested Backup folder or enter a full writable folder path. Save
            settings before using Back up now, then look for the verified-backup confirmation. This
            backs up Stockbridge records, not your Tally accounting data or API credentials.
            Automatic backups are not available. Contact support for a supervised offline pilot
            restore.
          </span>
          <button className="text-button" onClick={onOpenSettings}>
            Open backup settings
          </button>
        </li>
      </ol>
      <details className="guide-topic">
        <summary>Start and stop the Windows pilot</summary>
        <p>
          Extract the entire supplied ZIP and double-click <strong>Start Stockbridge.cmd</strong>.
          It opens the dashboard and keeps stock checks running in the background when you close
          your browser. Start it again after signing in to Windows; automatic startup is not
          installed. Keep the computer awake and Tally open with your company loaded.
        </p>
        <p>
          Use <strong>Stop Stockbridge.cmd</strong> to stop the app and{' '}
          <strong>Stockbridge Status.cmd</strong> to check whether it is running. Use{' '}
          <strong>Open Data Folder.cmd</strong> to find its saved files and{' '}
          <strong>Read Me.html</strong> for the full setup and troubleshooting guide.
        </p>
      </details>
      <details className="guide-topic">
        <summary>Connect an Odoo shop</summary>
        <p>
          As owner, choose Marketplaces → Add account → Odoo. Select the Tally company and enter the
          shop address and API key. Connect each hostname once. Use Check connection to test saved
          catalogue access or Update credentials to replace the key. All website categories are
          included. Only single-variant products in whole units can sync. Publish / unpublish only
          leaves quantities untouched. Quantity updates require the integer field x_available_qty
          and do not limit checkout.
        </p>
        <p>
          For shops that update quantity, choose the advertising options when mapping a listing or
          in Edit Set of. Both start off. The minimum of 5 raises one to four complete sets to five.
          Advertise 100 applies only when at least five real sets remain after keep-back and
          reservations. These options can display more than you can supply. Zero complete sets
          always gives zero.
        </p>
        <p>
          In Inventory, choose the shop under Seller account and refresh. Use Map listing or
          Unmapped listings. Search tyre sizes with or without spaces and check whether the tyre is
          tube type or tubeless. Choose Keep this listing paused to reserve orders without automatic
          updates. Confirm the item and Set of, then select Save mapping. Expand the Tally row to
          manage the mapping. Map every listing that uses the same stock. Stockbridge counts
          reservations from saved mappings. With automatic updates on, Stockbridge checks active
          mappings at the next scheduled sync. Saving a mapping leaves the listing unchanged. Zero
          complete sets verified with fresh Tally stock hide the product. Stockbridge restores only
          products it hid. Orders on either marketplace reserve units on both. Confirm website
          deductions after checking Tally. Keep company updates enabled for automatic Flipkart
          updates. Turn off automatic updates in the Inventory header to pause the selected Odoo
          shop. Order checks keep running. If a reserved order goes missing, check API access and
          refresh before resuming.
        </p>
        <p>
          If a Tally read fails, Odoo can update published quantities from saved stock and current
          order checks. Automatic hiding, reopening and deduction confirmation wait for fresh Tally
          stock. Select the reserved quantity in either seller view to see the orders behind it.
        </p>
        <p>
          In Order matching, choose the Odoo shop and set its Tally sales ledger and reference
          field. Choose Refresh tracked orders to check the catalogue and orders. If the order shows
          Mapping required, open its product in Inventory to map it. Use Find Tally bill on a mapped
          order to review the voucher. Confirm the match to refresh Tally stock and release the
          verified reservation.
        </p>
        <p>
          Set of counts Tally units per sale. Singles and sets share the same stock. Calculate
          prepares saved proposals. Use Review changes to publish ready drafts, even with automatic
          updates off. Choose Review proposal on a row to inspect or discard one draft. Publishing
          Set to zero hides the selected listings until you review and publish Resume sync. After a
          backup restore, verify the shop, mappings, deductions and fresh stock before resuming.
        </p>
      </details>
      <details className="guide-topic">
        <summary>Set up seller-owned Flipkart access</summary>
        <p>
          In your seller dashboard, open Manage Profile → Developer Access → Create New Access.
          Register an application for your own seller use, then enter its Application ID and
          Application Secret under Marketplaces → Add account → Flipkart. Give each account a name.
          If Flipkart approval is pending, save credentials for later without verifying. After
          approval, use Check connection in its account row. Verify and save and Check connection
          both attempt a listing import after access is verified. When updating a linked seller,
          Verify and save checks seller ownership before replacing the saved credentials. Open
          listings shows the imported catalogue. No hosted Stockbridge authentication service is
          used. Sample mode does not accept credentials or contact Flipkart.
        </p>
        <p>
          Flipkart restricts Self Access to the seller's own use. Confirm this arrangement is
          appropriate for your installation. A verified API credential is not proof of the seller's
          identity or approval for a third-party product. Refresh listings checks which listings the
          authenticated account owns.
        </p>
      </details>
      <details className="guide-topic">
        <summary>Map listings and manage stock updates</summary>
        <p>
          Refresh inventory shows the Tally result first. You can continue working while Stockbridge
          refreshes Flipkart listings in the background for the company’s participating sellers. It
          also includes the seller selected in Inventory when its listings are available to refresh.
          Once you confirm starting stock, it checks orders and the units reserved for unbilled
          sales. With company sync on, eligible listings can update across the company’s seller
          accounts. You can browse the saved inventory during the refresh. The result tells you
          which checks succeeded and which need attention. At the top of Inventory, Tally stock
          shows the last stock read for this company. Look for the marketplace logo and seller name
          to see when that seller’s listings were last refreshed. Stock reservations shows the
          company’s Flipkart order cutoff and a separate time for each linked Odoo shop. The same
          checks appear under every seller and No marketplace. A partial check can verify some items
          while others still need attention. The summary lists problems with mapped items separately
          from unmapped items with unknown stock. Check each item’s own time before using its
          balance.
        </p>
        <p>
          Inventory shows the marketplace logo and seller name beside each listing’s pickup
          location. On the Tally item, hover over, focus or tap the reserved quantity to see each
          seller’s share and the Tally units still reserved for each Order ID. Press Down Arrow to
          scroll the details with the keyboard and Escape to close them. Older checks may have only
          seller totals. Orders blocking a new check appear separately from the last verified
          balance. If there is no earlier balance, open Reserved unavailable to see the blocking
          orders. Changing the seller shows its listings and keeps the company-wide reservation
          total for that item.
        </p>
        <p>
          If a check fails, Calculate, Publish and automatic sync can use the last successful Tally
          stock or seller reservation input. Open the reserved quantity to see which inputs were
          used and when they were checked. New orders from responding sellers still count. Listings
          that depend on a seller’s first reservation check wait until it succeeds. Use Refresh
          inventory to check again.
        </p>
        <p>
          New workspaces check Tally stock every minute, Marketplace orders every five minutes and
          Listings every hour. To change a schedule, enter the interval in seconds in Settings and
          choose Save settings. The Tally interval stays the same after a failed check and runs
          independently of Flipkart. Odoo uses the Tally interval. Order matching keeps checking for
          new orders while stock updates are running. Upgrading keeps your saved intervals.
        </p>
        <p>
          In Inventory, select the company and seller account, then choose Map listing on the Tally
          item. Open Listing and search by seller SKU, product title when available, FSN (Flipkart
          product ID) or Flipkart listing ID. If Flipkart supplied no stock location, choose this
          seller’s pickup location or save the mapping and choose it later in Edit Set of. Check the
          product and warehouse before selecting a suggested listing. For Set of, choose the
          shipping package count when it matches the Tally units used per sale, or enter your own
          number. Confirm that the company-wide balance supplies the selected location. For tyre
          listings, you can enable the minimum of 5 or choose to advertise 100 when at least 5
          complete sets are available. You can use either option on its own or both together.
        </p>
        <p>
          To use company stock at a billing-only pickup, choose Set up stock sync on its Inventory
          row. Confirm the Tally item and units per sale used for earlier orders at that pickup.
          Choose whether to join company stock sync or keep the listing paused, then choose Save and
          recheck stock. With current starting stock, Stockbridge rechecks eligible saved Standard
          and Self-ship orders from the original date and retries pending checks automatically.
          Unbilled units count against the shared item even if the pickup stays paused. If a bill
          disagrees, review the affected item. Other items can continue syncing.
        </p>
        <p>
          The arrow beside a mapped SKU in Inventory opens its public Flipkart product page in a new
          tab. After upgrading, choose Refresh listings in Marketplaces to pick up product links.
        </p>
        <p>
          To set stock aside, edit Keep back from marketplaces beside the item's Tally stock. Enter
          the quantity in its Tally unit and choose Save. Stockbridge deducts it once across the
          item's listings, then applies each listing's Set of and tyre advertising rules. Enter zero
          to release the stock. If Inventory asks you to confirm a saved amount, enter the quantity
          you want to keep back in the unit beside the field and choose Save. Eligible listings
          update on the next sync. For tracked stock, confirm a manual override if you enter more
          packs than remain after orders, even with nothing kept back.
        </p>
        <p>
          Before enabling company sync, review the seller accounts, locations and expected
          quantities in Inventory. Check the oldest input date on listings using saved inputs.
          Enabling updates or keeping back fewer units can increase stock while Tally is offline.
          Try one listing needs fresh checks and lets you approve a single update and verify it
          while company sync stays off. Paused listings stay paused. Waiting listings can start when
          their checks pass. If a Tally company cannot be read, check its last successful read.
          Other verified companies can continue.
        </p>
        <p>
          While Tally is offline, Refresh inventory can still check marketplace orders, reserve new
          sales and send eligible stock changes when automatic updates are on. Check the last Tally
          read time and allow for any later shop sales. If a newer balance disagrees, the affected
          item waits for a fresh stock check. Unchanged matches stay in Billed. Stockbridge
          automatically checks these bills again when Tally reconnects.
        </p>
        <p>
          In Inventory, choose No marketplace under Seller account to see Tally stock without seller
          listings. This keeps existing mappings, reservations and automatic updates in effect. A
          held Flipkart order with a known quantity and mapping reserves those units while the
          remaining stock can sync. Each replacement reserves its own outstanding quantity. View
          order details opens the affected order. Waiting for Flipkart means Stockbridge checks
          again automatically. If the original returns to Delivered, Stockbridge checks its Tally
          deduction again. An unbilled sale still reserves stock. A reservation marked (last
          verified) predates the blocked check. A replacement marked Cancelled stays reserved until
          cancellation before pickup is verified.
        </p>
        <p>
          Choose Unmapped listings for the selected Flipkart seller or Odoo shop. Pick a listing,
          choose the Tally stock item and confirm Set of. To map another pickup for a Flipkart SKU
          that already has a mapping, choose Map listing on the Tally item.
        </p>
        <p>
          Choose Saved proposals at the top of Inventory to see blocked drafts and drafts awaiting
          review. Review changes counts only ready drafts. Calculate skips Odoo listings that are
          already in sync. Choose Tally stock items to see all items. You can search with words from
          the item name, listing title or SKU in any order. The brand filter appears when the
          company has saved brands. The pack size filter appears when a mapped listing for this
          seller has a Set of. Use Collapse all to hide the mapped listings in your filtered view,
          or Expand all to show them again. Your browser remembers that choice across companies and
          sellers. The arrow beside one item changes only the current view. Inventory groups up to
          50 stock items on a page. Select all filtered listings includes every matching page. Show
          unsaved edits returns you to a pending edit.
        </p>
        <p>
          Inventory starts in Stock item order from A to Z. Choose Tally stock or Available for the
          highest quantities first. Choose the same heading again to reverse the order. On phones,
          use the sort menu. Missing quantities stay last. Available uses the saved balance shown,
          including After keep-back when orders have yet to be checked.
        </p>
        <p>
          Choose Columns at the right of the filter toolbar to show or hide stock item fields. On
          phones, tap the columns icon beside the sort menu. Clear Actions to hide Map listing, or
          select it again to bring the button back. Each listing’s menu stays available. Hiding the
          sorted column returns to A–Z. This browser remembers the order and columns. Reset in the
          picker restores all columns and A–Z order.
        </p>
        <p>
          Calculate prepares drafts for unpaused listings using verified saved Tally stock and
          reservations, keep-back and Set of. It sends no updates. Check the input times and
          warnings. Choose Refresh inventory for current data or wait for the scheduled checks. It
          uses your selection, or all filtered pages when nothing is selected. Paused listings keep
          their drafts. To prepare a resume, choose Resume sync on one row or select paused listings
          and use Resume sync in the toolbar. The proposal includes the calculated stock and the
          request to resume. Stockbridge waits for a stock check already in progress. It can reuse
          verified reservations from today in India if they still apply to every selected item and
          fall within the Marketplace orders interval. Otherwise it runs the usual checks.
        </p>
        <p>
          To propose zero stock, check the mapped listings at the pickup locations you want to
          change. Set to zero is disabled until you select a listing. Use the Select all filtered
          listings checkbox at the top of the table to select every match. Set to zero prepares
          drafts for eligible selected pickups and identifies any selected pickups that need
          attention.
        </p>
        <p>
          In Review changes, check the quantity and the sync action for each pickup location.
          Publish checks again. Listings can share a verified stock check for up to two minutes from
          the start of the order scan. A newer verified check takes over when available. Publishing
          2 of 5 means Stockbridge is working on the second eligible listing. Check the results for
          each pickup. Publishing a manual quantity pauses sync there. A pickup stays paused until
          you successfully publish its resume proposal, even if its stock already matches. A
          matching active listing needs no update. Discard clears that row’s saved proposal. Closing
          review keeps the other drafts. If the calculation changes before or during Publish, review
          the new quantity before sending it. Other eligible listings can still publish. Calculate
          groups blocked listings by reason. Expand the affected listings to see their SKUs and
          pickup locations. For a changed package count, choose Fix Set of beside the listing.
        </p>
        <p>
          For a Tally stock change or a reviewed calculation on an unpaused listing, Flipkart can
          confirm the active listing and enabled pickup location while leaving stock blank.
          Stockbridge checks once more before sending a positive quantity. If only the quantity is
          still missing, it can send the verified number of packs. It can send a calculated zero on
          the first verified check. If the listing or pickup cannot be verified, automatic sync
          waits and tries again.
        </p>
      </details>
      <details className="guide-topic">
        <summary>Match marketplace orders to Tally bills</summary>
        <p>
          In Order matching, select your Tally company and seller account. Choose the sales bill
          ledger and where you record the order reference, or choose to match bills manually.
          Preview up to 30 days of Standard and Self-ship orders, then confirm the setup for that
          seller. Set billing start date starts bill matching for the company. A company with
          confirmed starting stock already has a date. Choose Change tracking date beside the date
          or in the notice below it. Saving changes the period for all participating sellers in the
          company. With starting stock confirmed, review any earlier reservations before saving.
        </p>
        <p>
          A first sale on a mapped pickup uses its saved setup. If a Flipkart listing refresh times
          out, Stockbridge keeps the confirmed Set of. Eligible updates can continue for a verified
          seller while Stockbridge retries. If Inventory flags a missing pickup or changed package
          count, check that listing and its Set of. Other stock items can keep syncing. If an
          established stock source or billing rule changes, choose Review changed setup to see the
          recorded changes. Check the sellers, sales ledgers, pickup locations, Tally stock items
          and units per sale. If they apply to the retained orders, choose Keep date and recheck
          stock to preserve the tracking period. Stockbridge rechecks orders, bills and balances
          before eligible listings sync.
        </p>
        <p>
          Tracked orders opens the saved results for the selected seller. The Marketplace orders
          timer checks orders and bills while Stockbridge is running, even with stock sync off. All
          stages and billing statuses are selected at first. Each order item counts once, under the
          earliest unfinished stage for split shipments. Upcoming means processing starts later. A
          hold takes priority. Both still reserve seller stock. If the extra order check fails,
          compare orders against Seller Hub and refresh. All and Billed include active shipments and
          the last 30 days of other items. Older active shipments can still reserve stock. Check
          Tally for bills before the tracking date. A shared order ID can refer to the original
          sale. Use Find Tally bill to confirm the bill for an earlier shipment. Needs action,
          Waiting and number searches cover all tracked dates. Choose Custom range to browse by
          order date in India, or use the page buttons to browse 50 items at a time. Search by
          order, order item, shipment, Flipkart invoice or Tally bill number. Each row separates the
          last known marketplace status from the bill result. In a partial check, Unknown marks a
          missing fulfilment count. Saved order item means the item was seen earlier. If the extra
          Flipkart check fails, a count can miss orders even when it shows a number. If only Tally
          fails, some bills still need checking.
        </p>
        <p>
          Open Returns in the sidebar and choose a Flipkart seller. The first owner check covers 365
          days. For older returns, apply Custom dates and choose Refresh returns. Open over 60 days
          shows unresolved returns across saved history from day 61 in India. Check whether you need
          to raise a claim on Flipkart.
        </p>
        <p>
          Filter by type or Flipkart shipment status. Use the arrow beside the SKU to open the
          product. Expand each return, check the original shipment count and choose Use original
          count when it matches, or enter the expected number of parcels. Tick each package as it
          arrives. Save changes after each delivery. Even completed or cancelled returns stay open
          until you confirm all packages, mark an SPF settlement or resolve a cancellation. You can
          correct a receipt or reopen a decision. If a courier return says Delivered but you
          verified it never left the shop, choose Cancelled before pickup, enter the reason and
          select Close without receipt. These records leave Flipkart, stock and bills unchanged.
        </p>
        <p>
          File Seller Protection Fund claims on Flipkart. In Returns, expand the return, choose the
          SPF claim status and save. Add a claim ID, submission date and next follow-up if known.
          Open and Closed track package receipts. Pending claims includes unpaid claims even after
          all packages arrive. Follow-up due shows reminders due today or earlier in India. If you
          accept a rejection, tick Stop following up on this rejection and save. Untick to resume.
        </p>
        <p>
          Item selling price comes from the matching order item when available. You can enter a
          missing price. Record Order payout for the original sale. Once you receive compensation,
          select Settled, check the settlement date, add the SPF payment if known and choose Confirm
          SPF settlement. Enter rupees with up to two decimal places. To keep the payment details
          while reopening, choose another claim status and select Reopen claim. Stockbridge does not
          check claim progress or payments for you.
        </p>
        <p>
          Above the Tracked orders section, Saved billing setup shows the selected seller’s sales
          bill ledger. Expand the row to see how bills are matched. Choose Change setup to edit the
          ledger or reference rule.
        </p>
        <p>
          If an order appears in Seller Hub but is missing here, search for its full order ID and
          choose Check exact order on Flipkart. Read the item, shipment and pickup details. You can
          check how many shipments await handover at that location. Use Refresh tracked orders to
          check bills and reservations.
        </p>
        <p>
          If a saved order conflicts with Flipkart’s current shipments, choose Review order
          conflict. Compare the shipment quantities, pickups and affected Tally items with your
          records before choosing Confirm order review. An incompatible earlier deduction or return
          remains under review for the affected stock. An unmapped sale stays available to map
          later.
        </p>
        <p>
          Choose Map listing beside an unmapped sale to confirm the Tally item and its Set of at the
          order’s pickup location. A billing-only mapping keeps stock updates paused. If you know
          the Tally bill number, use Find Tally bill from approval onward. Check the mapped item and
          outward quantity before confirming, including when the reference is blank or mistyped. If
          only courier-return status is missing, Stockbridge can match one qualifying bill by the
          exact order-item ID or verified Flipkart invoice number in your chosen bill field. If you
          use Order ID, confirm the first link yourself. If you find the original bill after a
          cancellation or return, open the item under All and confirm the original deduction. Record
          any stock reversal in Tally. Release manual match undoes your link.
        </p>
        <p>
          When one order item has several shipments, expand the shipment count to see the units and
          bill for each one. In Find Tally bill, choose the entire item for one bill covering all
          units, or select the shipment covered by a separate bill. With invoice-number matching,
          Stockbridge can link each shipment automatically when its verified Flipkart invoice and
          the outward quantity agree with one Tally voucher. Use All to find the item until all
          units are billed or verified as cancelled before dispatch.
        </p>
        <p>
          Choose Set starting stock if verified Standard or Self-ship sales should reserve units
          before billing. Confirm the earlier sales, sellers, mapped pack sizes and stock balance.
          If other order types draw on that balance, continue using bill matching while you verify
          their stock source. With company sync on, eligible listings sharing the item can publish a
          lower available quantity when a covered order arrives. A sale alone triggers a check of
          current Flipkart stock. If that quantity is missing, Stockbridge waits. If it is already
          at or below the new calculation, Stockbridge leaves it in place. An unmapped sale can
          temporarily leave too many units available on another listing.
        </p>
        <p>
          A verified cancellation before pickup releases an unbilled reservation. After pickup,
          choose Received back and sellable only when every unit shown for the returned order item
          is physically back and sellable. Stockbridge rechecks Tally before releasing the
          reservation. If a verified bill already deducted the units, record any stock reversal in
          Tally. Stockbridge reads the resulting stock balance.
        </p>
      </details>
      <details className="guide-topic">
        <summary>Edit marketplace stock and prices</summary>
        <p>
          If a search, filter or page fails to load, choose Retry listings. If a listing import
          fails, choose Retry refresh to fetch the catalogue again.
        </p>
        <p>
          In Marketplaces, use the pencil beside stock, MRP or selling price. Applying a manual
          stock edit to a Tally-mapped listing pauses sync at that warehouse. The marketplace can
          still deduct sales. Choose Resume sync beside the lock to calculate a proposal for that
          location. Review the proposed quantity and choose Publish to resume Tally sync. The
          location stays paused if verification fails or you discard the proposal. Existing sales
          allowances require an explicit policy change before a conflicting edit. Settlement editing
          opens Flipkart Seller Hub.
        </p>
        <p>
          If Flipkart accepted a stock update but the pickup quantity is missing or differs,
          Stockbridge automatically checks the listing again. Choose Check result to check sooner.
          When Review current stock is available, compare the latest Flipkart quantity with the
          fresh calculation. If they match, choose Approve and keep. To send the newly reviewed
          quantity, choose Approve and send. If Flipkart may still apply an earlier request, contact
          support for its outcome.
        </p>
      </details>
      <details>
        <summary>Share files in Documents</summary>
        <p>
          Everyone in this shop, including Viewers, can search, preview and download every file. The
          same library is available across companies, even when Tally is offline. Choose Large icons
          or Details, search by name and select a file to preview it. Download the original for full
          formatting or when a preview is unavailable.
        </p>
        <p>
          Choose Columns to hide fields in both layouts. Select a heading twice to reverse the
          order. In Large icons or on a phone, use the sort menu. Reset shows every field and
          restores newest first, with folders above files.
        </p>
        <p>
          Everyone can create folders and upload files. Created by shows who added each file or
          folder. Only the owner can rename, move or delete saved items. On narrow screens, use More
          (three dots) beside an item to rename, move or delete it. Duplicate uploads keep both
          copies. All folders share 500 MB. One file can use the remaining space. Keep workspace
          backups private because they include your documents.
        </p>
      </details>
      <details>
        <summary>Prepare a quotation PDF</summary>
        <p>
          The owner saves the company's business details in Quotations. Viewers can prepare and
          issue their own quotations. Created by shows the original login in history, even after
          owner edits. Only the owner can delete drafts or change business details.
        </p>
        <p>
          Sort history by a heading or use the sort menu on a phone. Choose Columns to hide fields.
          This browser remembers your choices separately for Quotations and Documents. Reset shows
          every field and puts the highest quotation number first.
        </p>
        <p>
          New quotation opens without a number. Choosing a saved Tally item or entering a manual
          description saves a numbered draft. Enter prices including tax. Select Price to be
          confirmed to clear an unknown price, or enter 0 for a free item. A blank price without
          this selection prevents preview.
        </p>
        <p>
          Pending prices leave a subtotal for the priced items. If all prices are pending, you can
          issue the PDF without a total. Show as alternatives omits totals. Preview and issue the
          PDF to save, print or share it.
        </p>
        <p>
          Delete draft permanently removes a draft and its preview after confirmation. Its number
          stays reserved. Issued quotations remain available. Use Duplicate as draft to revise one.
        </p>
      </details>
      <p>
        <a
          href="https://help.tallysolutions.com/building-tunnel-based-connectivity-for-tallyprime-integrations/"
          target="_blank"
          rel="noreferrer"
        >
          Tally's connection settings ↗
        </a>{' '}
        ·{' '}
        <a href="https://help.tallysolutions.com/xml-integration/" target="_blank" rel="noreferrer">
          Tally's alternative configuration guide ↗
        </a>{' '}
        Use only the local HTTP settings in these guides; Stockbridge does not need their tunnel or
        remote-access instructions.
      </p>
    </section>
  );
}
