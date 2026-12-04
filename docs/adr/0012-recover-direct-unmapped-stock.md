# Accept verified marketplace stock after a direct unmapped edit

On 4 December 2026 the seller extended [stock recovery](0005-recover-uncertain-stock-updates.md) to direct edits on an unmapped pickup. A later sale can account for a difference between the requested and observed stock. Once the earlier request is proven complete or never sent, the seller may accept the freshly verified quantity for that same destination. Acceptance records the outcome and sends no stock update.

Stockbridge records whether the original edit was direct and unmapped. It checks the seller, listing, pickup, current quantity and mapping again at approval. A destination that now has a stock mapping uses calculated recovery. Earlier records without positive evidence of a direct unmapped edit retain the calculated recovery requirement. An unknown submission outcome remains open.
