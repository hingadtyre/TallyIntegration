# Marketplace Inventory Synchronization

The language used to describe Tally stock and the marketplace listings supplied by that stock.

## Language

**Stockbridge customer**:
A business using Stockbridge to synchronize its Tally inventory with its marketplace seller accounts, such as HingadTyre.
_Avoid_: Marketplace buyer

**Stockbridge provider**:
The operator offering and maintaining Stockbridge for customers.

**Stockbridge workspace**:
A customer's saved Stockbridge data, including Tally company connections, seller accounts, stock mappings and stock publication settings. A software upgrade continues using the same workspace.

**Document library**:
The collection of uploaded files and folders shared across one **Stockbridge workspace**. It belongs to the shop as a whole, so changing the selected **Tally company** leaves the collection unchanged.

**Uploaded document**:
An original file a shop adds to its **document library**. An uploaded copy of an **issued quotation** is independent of the record in Quotations.

**Document creator**:
The person who uploaded a file or created a folder in the **document library**. Renaming or moving it leaves its creator unchanged.

**Viewer**:
A staff member who can upload files, create folders and prepare and issue their own **quotations**. They have read-only access elsewhere in their **Stockbridge workspace**.

**Designated Tally computer**:
The computer a **Stockbridge customer** selects to supply Tally records to their hosted **Stockbridge workspace**. The customer can open the workspace on other devices while this computer remains the source for its connected companies.

**Tally connector**:
The read-only link between the **designated Tally computer** and its hosted **Stockbridge workspace**. It supplies Tally records even when the dashboard is closed.

**Last contact**:
The most recent time the **Stockbridge workspace** heard from the connector on the **designated Tally computer**. The connector can make contact even when Tally is unavailable.

**Company discovery**:
A check of which **Tally companies** are open and available to the **Stockbridge workspace**. A company can be found before its stock balances have been read.

**Inventory refresh**:
A seller’s request for current Tally balances, marketplace listings and applicable order reservations. **Company sync** determines whether eligible stock updates can be published.

**Calculate**:
A seller’s request to prepare stock proposals for unpaused listings from saved, verified Tally balances and order reservations. **Inventory refresh** and scheduled checks collect new data. Calculate leaves marketplace stock and automatic updates alone.

**Last stock read**:
The most recent time the **Stockbridge workspace** successfully read stock balances for a particular **Tally company**. A failed attempt leaves this time unchanged.

**Saved Tally balance**:
The most recent verified quantity and unit for a **stock item**, with the time Tally reported them. This balance remains usable during an outage until a newer reading contradicts it or the stock source changes.

**Customer authorization**:
A customer's permission for a registered application to access a particular marketplace seller account. This permission is separate from approval to publish a stock change.

**Seller-owned application**:
A marketplace API application registered by a seller for that seller's own account and use, distinct from a provider application authorized by multiple customers.

**Tally company**:
A distinct set of business records maintained in Tally, containing its own stock items and stock balances.

**Stock item**:
A product recorded within a particular Tally company. Identical names in different companies do not establish that they represent the same physical stock.
_Avoid_: Tally listing

**Quotation**:
A seller's numbered offer of goods or services for a **Tally company**. It can be addressed to a named party or issued as a general quotation.

**Quotation creator**:
The person who started a **quotation**. When someone duplicates an **issued quotation**, they become the creator of the new draft. Editing or issuing a draft leaves its creator unchanged.

**Quotation draft**:
An editable **quotation** that the seller has yet to issue. Selecting the first item or entering a manual item description creates the draft. Duplicating a quotation also creates a draft. Its company-specific number belongs to that draft even if the seller deletes it.

**Issued quotation**:
The exact numbered **quotation** the seller approved, including its prices, terms and any pending prices. A revised offer is a separate **quotation**.

**Quotation line**:
One good or service offered on a **quotation**, with its own description, quantity, unit and either a tax-inclusive unit price or a **pending price**. Its wording can come from a **stock item** or from the seller.

**Pending price**:
A price the seller explicitly leaves for later confirmation on a **quotation line**. A blank price is unfinished input and a price of zero means there is no charge.

**Marketplace**:
A selling platform, such as Flipkart, on which a seller offers products.
_Avoid_: Using a platform name as a synonym for marketplace.

**Seller account**:
A seller's presence on a particular **marketplace**, such as a Flipkart seller or an Odoo shop. A **Stockbridge customer** can have several seller accounts on the same marketplace.

**Odoo shop**:
An Odoo Online **seller account** identified by its hostname within a **Stockbridge workspace**. Websites on that host share one shop, and several shops can draw stock from the same **Tally company**.

**Marketplace listing**:
A seller's offer for a product on a marketplace, identified in the context of its seller account. Several listings may draw from the same Tally stock item.

**Seller SKU**:
A seller-assigned code identifying an offered product within its seller account. The same text in different accounts need not identify the same offer.

**FSN (Flipkart Serial Number)**

Flipkart’s product ID. Multiple sellers can offer the product identified by one FSN.

**Flipkart listing ID**

Flipkart’s identifier for a seller’s offer. Stockbridge also uses the seller location to identify which warehouse stock a mapping supplies.

**Stock mapping**:
The association identifying which Tally stock item supplies a marketplace listing.
_Avoid_: Creating a Tally product, creating a marketplace listing

**Shared stock**:
The balance of a single **stock item** in one **Tally company** that supplies multiple listings through their **stock mappings**. Sales on those listings draw from the same balance, even across seller accounts and marketplaces.

**Odoo mapping**:
An owner-verified **stock mapping** between a **stock item** and a single-variant listing in one **Odoo shop**. Its **pack size** specifies the whole Tally units consumed per sale.

**Website reservation**:
The Tally units committed to a confirmed website order line in one **Odoo shop** until the owner verifies its deduction in Tally or Odoo confirms cancellation. A revised line requires a new review.

**Sync hide**:
A listing that Stockbridge has confirmed it unpublished because no complete sets were available or the owner published a manual zero. Only an unchanged sync hide is eligible for automatic reopening when stock returns and sync is active.

**Billing-only mapping**:
The seller’s association of a marketplace listing and pickup location with the Tally stock item and pack size to look for on a sales bill. It becomes a stock mapping when the seller confirms the stock source and units per sale that applied to earlier orders at that pickup.

**Pack size**:
The number of base units of the mapped Tally stock item consumed by one sold listing unit. For a pair of tyres stocked individually, the pack size is two. The seller calls this **Set of** in Inventory.

**Catalogue set quantity**:
The number of items a buyer receives when purchasing one unit of a particular marketplace product variant. Flipkart labels this `Set of` for vehicle tyres and `Number of Two Wheeler Tyre` for two-wheeler tyres. A pair of tyres has a catalogue set quantity of two. Its pack size is two if Tally counts individual tyres and one if Tally counts pairs.

**Shipping package count**:
The number of shipping parcels configured for one listing unit. A parcel may contain several items, and a single item may ship in multiple parcels.

**Physical package**:
An individually handled parcel in a delivery or return. One sold listing unit can occupy several physical packages, which may arrive separately.
_Avoid_: Listing quantity, product pack

**Original package count**:
The number of parcels listed for the order item on its original shipment. A return can involve a different number of parcels.

**Expected packages**:
The number of physical parcels the shop confirms it expects for one return, including any already received.

**Cancellation before pickup**:
The shop verified that the order was cancelled before the courier collected it. No return parcel is due.

**Courier return**:
Goods sent back to the seller because delivery to the marketplace buyer was unsuccessful, also called return to origin (RTO).

**Customer return**:
Goods sent back after the marketplace buyer received them and requested a return.

**Open return**:
A customer or courier return that Flipkart still reports as open. It may concern a sale from before the **order tracking start date**. It gives no assurance that the goods are back in the shop or fit for sale.

**Return follow-up**:
The shop's record for one Flipkart return ID under one seller account. It stays open until the owner records every expected package as received, resolves a cancellation or records an **SPF settlement**. A completed Flipkart return can still have an open follow-up.

**SPF claim**:
The seller's request for compensation from Flipkart's Seller Protection Fund for a particular return. The original return and a replacement return can have different claims even on the same order.

**Pending claim**:
An **SPF claim** the seller is still pursuing, even when the **Return follow-up** is closed. It stays pending until payment is confirmed or the seller stops pursuing a rejection.

**SPF settlement**:
Payment the seller confirms receiving for an **SPF claim**. Approval alone does not establish payment or receipt of any packages.

**Order item selling price**:
The price the seller listed for the exact item in the order, before any promotional discount.

**Order payout**:
The amount Flipkart paid the seller for the sale after adjustments. An **SPF settlement** is a separate payment.

**Cancelled return**:
A withdrawn return request. The original sale remains in place and the seller expects no goods back from that request.

**Replacement order item**:
A separate commitment to supply goods in exchange for an original order item. It can reserve stock independently of the original sale without using another unit of the **sales allowance**.

**Outstanding shipment**:
A shipment awaiting seller acceptance, packing, dispatch or delivery. Its original order can predate the **order tracking start date**, including when a buyer is waiting for a replacement.

**Fulfilment stage**:
Where a Flipkart order item is in its journey from a hold or seller acceptance through packing, dispatch and delivery. A cancellation or return can end that journey.

**Upcoming**:
An approved shipment that Flipkart has scheduled for a later processing time. A hold takes priority. The seller still needs stock for the shipment.

**Billing status**:
The state of an order item's comparison with Tally sales bills. An item can already be billed while awaiting dispatch, or still need a bill check after delivery.

**Physical receipt**:
The seller's confirmation that an individual returned package has arrived and has been checked. The seller assesses whether the goods inside are fit to sell again.
_Avoid_: Delivered when only a tracking status is known

**Keep back from marketplaces**:
A standing quantity of a Tally stock item that its seller sets aside for other uses. It belongs to the Tally unit in which the seller confirmed it. When the base unit changes or the original unit of a positive amount is unknown, the seller confirms how much to keep in the current unit. Stockbridge deducts the confirmed amount once from the balance shared by the item's marketplace listings in that company.

**Fulfillable pack quantity**:
The number of complete packs that can be supplied from the available Tally units before applying a marketplace advertising policy. Available units are the verified Tally balance less the quantity kept back and outstanding Flipkart sales and confirmed Odoo website orders awaiting their Tally deductions, with a lower bound of zero.

**Advertised stock floor**:
An optional minimum of five advertised packs for a Flipkart pickup or a quantity-enabled Odoo listing with at least one complete pack available. Zero complete packs always gives zero. The floor leaves the **fulfillable pack quantity** unchanged.

**Advertise 100**:
A seller's choice to advertise exactly 100 packs when the **fulfillable pack quantity** is at least five. Each Flipkart listing and pickup location or quantity-enabled Odoo listing has its own setting. Below five packs, only the **advertised stock floor** can apply. Flipkart applies any **sales allowance** last.

**Low physical stock**:
A stock balance at or below a configured threshold in base units. It is determined from physical stock, not the advertised marketplace quantity.

**Company sync**:
The seller’s permission for Stockbridge to publish automatic stock updates for eligible listings supplied by one Tally company, across its seller accounts. It covers each listing as soon as its stock and destination can be verified.

**Listing trial**:
A seller-approved publication of the calculated stock for one mapped listing at one seller location while company sync is off.

**Automation pause**:
A stop of automatic stock publication for one seller's listing at one location. Publishing a manual quantity, including zero, pauses that destination. Flipkart can still record sales. Publishing a verified **Resume Tally sync** proposal ends the pause under the company setting.
_Avoid_: Disabled listing, deleted mapping

**Manual override**:
A seller-chosen adjustment to a listing's normal calculated stock behavior, such as a finite sales allowance.

**Sales allowance**:
A finite number of additional listing units the seller permits to be sold before that listing is advertised as out of stock. A listing unit is one complete pack, not necessarily one physical tyre.
_Avoid_: Stock cap, maximum displayed quantity, automation lock

**Remaining allowance**:
The unconsumed portion of a sales allowance. Physical stock availability and remaining allowance are separate constraints; purchases, cancellations and returns do not restore an exhausted allowance without the seller's explicit action.

**Observed marketplace stock**:
The stock quantity last read from a marketplace for a listing at a particular seller location, together with the time it was read.
_Avoid_: Live stock when the value has not just been verified

**Proposed stock**:
A quantity prepared for review before publication to a marketplace. A manual proposal includes a pause. A proposal prepared through **Resume sync** includes both the calculated quantity and the seller’s request to resume that destination. Discard in review clears only that destination’s saved proposal. Observed stock is the quantity last seen at the marketplace location.

**Stock publication**:
An attempt to send a proposed stock quantity to a marketplace. A sent request and a confirmed marketplace update are distinct outcomes.

**Order-to-bill match**:
Evidence that a Flipkart order item was billed through the selected Tally company and sales ledger for its mapped item and units. An approved order can already have a Tally bill while it awaits packing or pickup. A ledger entry identifies a possible sales channel. A matching reference or explicit seller confirmation links a qualifying bill to the whole order item or to one verified shipment of that item.

**Previous bill match**:
An **order-to-bill match** verified on an earlier check and awaiting another check of the Flipkart order or Tally bill. The bill number, date and matching method identify what was verified then.

**Order cutoff**:
The latest time through which a marketplace order check covered the participating **seller accounts** for a **Tally company**. Each **Odoo shop** has its own cutoff. A later Tally bill check can change a reservation without changing the order cutoff.

**Unbilled stock reservation**:
The units of a **Tally stock item** committed to a verified order while its stock deduction is outstanding. Each replacement has its own outstanding quantity, even when it shares the original order ID. Releasing the reservation removes that commitment from shared availability and leaves the recorded Tally balance untouched.

**Order conflict**:
Conflicting observations about the same seller’s order item, such as different listing identities, shipment quantities or dispatch histories. Its stock impact depends on which Tally stock items can supply the listings and pickups involved.

**Stock recovery review**:
A seller’s review of a stock update whose requested quantity could not be confirmed. After the earlier request is known to have finished or never been sent, the seller can approve a fresh calculation for a mapped destination or accept the observed stock for an eligible direct, unmapped edit.

**Direct stock update**:
A seller instruction in Marketplaces to set the stock quantity for a specified listing and seller location. For a Tally-mapped location this includes an automation pause under its existing stock policy.

**Unmapped stock item**:
A Tally stock item with no associated listing in the marketplace account currently being viewed.

**Unmapped marketplace listing**:
A seller’s marketplace listing whose stock source at a particular pickup location has yet to be linked to a Tally stock item. Several orders for that listing and location can wait for one stock mapping.

**Order tracking start date**:
The first Indian calendar day included when a **Tally company** checks orders by the date they were placed with its participating Flipkart sellers. A seller can save this date for bill matching alone or also confirm starting stock to establish that earlier relevant sales were recorded in Tally and identify which orders can reserve units. An **outstanding shipment** can still commit stock when the original sale predates this day.
