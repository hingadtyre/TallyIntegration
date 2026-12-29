# Share verified company stock during publication

[Publish still checks for sales since Review](0020-reuse-recent-reservations-for-resume.md). When calculated stock requires reservations, each new Publish starts a fresh company check. Once underway, it can use a newer complete check from a scheduled scan or another publication for that company. A Tally balance alone cannot account for unbilled orders.

Previously, competing operations could spend the entire 20-second reuse period waiting for one another and then repeat the same work. Use the existing two-minute limit from the start of the order scan, including time spent reading bills. A sale may go unnoticed for longer between scans. A newer verified result takes precedence, and a new check is required when the old one expires or the underlying evidence changes. Keep the original business date, [outage rules](0010-reuse-stock-inputs-after-a-failed-refresh.md) and checks at dispatch.

Recheck each destination. Leave changed calculated quantities for review, continue with other eligible listings and keep automatic reductions active. The short check for matching grouped Flipkart listing details serves a separate purpose and stays unchanged.
