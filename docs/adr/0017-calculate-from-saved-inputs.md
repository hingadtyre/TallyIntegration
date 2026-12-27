# Prepare Inventory drafts from saved inputs

[ADR 0020](0020-reuse-recent-reservations-for-resume.md) supersedes the requirement for a new check on every Resume sync request. The Calculate and Publish decisions below still apply.

Calculate used to repeat a company order scan and Tally checks even immediately after Refresh inventory. A long marketplace operation could delay a draft and a calculation could discover a sale. Reserve those reads for refresh, scheduled checks and actions that require verification, including Resume sync and Publish.

Calculate prepares drafts locally using the last verified Tally balance, current stock rules and compatible verified reservations for the shared item. A successful zero counts as a seller check. A current balance that already proves zero sellable packs can still produce a zero draft without checking orders. Preserve [the fallback rules for failed reads](0010-reuse-stock-inputs-after-a-failed-refresh.md). Block affected rows when required evidence is absent, invalidated or incompatible.

Keep an item-level version of the order evidence and manual bill assignments alongside the saved reservation. A reopened shipment or released bill invalidates that total until verification finishes, even when the original order date stays the same. Older installations can need one successful reservation check for items with order history.

Show the oldest Tally and order times used and warn when an input is older than its scheduled interval or a source failed. A sale after the saved cutoff can change a draft. Calculate neither discovers that sale nor starts automatic updates. Publish retains its checks and requires a new decision when the reviewed quantity changes.
