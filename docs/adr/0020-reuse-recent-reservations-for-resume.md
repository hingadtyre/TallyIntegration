# Reuse recent reservations when preparing a resume

Choosing **Resume sync** soon after a stock check could repeat the same company order and bill reads before the seller even saw a proposal. This decision changes only the Resume sync part of [ADR 0017](0017-calculate-from-saved-inputs.md).

Wait for a company stock check in progress, then read the saved inputs again. Reuse the result only when every selected stock item, including one with zero available units, has compatible verified reservations. The order cutoff must match the latest company cutoff, fall on the current Indian calendar day and be within the configured **Marketplace orders** interval. Verify seller access, setup, stock, keep-back, order evidence and bill assignments. A successful order check can include a [saved Tally balance during an outage](0010-reuse-stock-inputs-after-a-failed-refresh.md). Keep the original source times.

If any selected item lacks a usable result or a proposal still needs checking, run the usual checks for the selection. Preparing a proposal leaves the pickup paused. **Publish** starts its own verification. A sale after the saved cutoff can change the proposed quantity and require another review. Only [successful publication of the reviewed resume](0011-explicit-resume-for-paused-listings.md) ends the pause.
