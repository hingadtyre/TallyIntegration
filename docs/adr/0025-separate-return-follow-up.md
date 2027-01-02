# Keep return follow-up separate from stock and billing

One return for a set of four tyres can arrive in four packages on different days. Flipkart can report completion before the shop checks every package. The shop can also receive an SPF settlement without receiving the goods. None of these observations establishes how many units are sellable or whether Tally recorded a deduction.

Keep [return follow-up](../design/architecture.md#flipkart-return-follow-up) under the seller account and return ID. Repeated requests and replacements can share an order or order item. Each needs its own package receipts and resolution. Refreshing Flipkart evidence must preserve this work even when an earlier return drops out of the results.

Let the owner record physical receipt or resolve the case without writing to Flipkart or Tally. Keep the existing [bill and reservation checks](../design/architecture.md#matching-flipkart-orders-to-tally-sales-bills) responsible for stock. A damaged package can be received while its contents remain unsellable.

Keep package receipts and SPF claims in separate queues. A shop can receive four tyres, find one damaged and still be waiting for compensation. Counting that claim as a missing delivery would obscure the parcels that need tracing. Keep it in **Pending claims** after the last receipt. Only a confirmed SPF payment can close an outstanding package follow-up through the claim. Reopening a claim preserves all receipts and any cancellation decision.
