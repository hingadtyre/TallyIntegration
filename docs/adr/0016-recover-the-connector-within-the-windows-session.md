# Recover the connector within the installing user's Windows session

After a sleep and resume cycle, the connector exited and the hosted workspace kept checking for stock without a way to restart it. Keep recovery on the designated Tally computer under the Windows account that installed the connector. Its saved registration belongs to that account, and running before sign-in would require a different way to protect and access it.

Check that the connector starts and stays responsive when the installing user signs in or the computer wakes with that user signed in, including when the screen is locked. Retry during recovery, then end the checks once the connector is stable. After sign-out or a reboot, recovery waits for that user to sign in.

The incident included a successful launch followed by an exit, so starting the process alone is insufficient. A continuous watchdog would also catch later failures but would run checks throughout the day. We accept manual recovery for a later exit or freeze. Normal connector communication and retries during network outages continue independently.

Check local responsiveness every 30 seconds for two minutes after startup, resume or restart. A shop may open Tally and load its company well after sign-in. Neither a missing company, an unavailable Tally instance nor a network outage consumes a recovery attempt. For a failed or unresponsive connector, allow up to five recovery attempts 30 seconds apart. After the final failure, log the outcome and direct the customer to manual recovery.

### Customer controls

Ship the controls alongside `Install.cmd` in the extracted connector package, without Start menu shortcuts.

- `Status.cmd` reports connector health and recent diagnostic events without changing the installation.
- `Stop.cmd` stops the connector and cancels pending recovery attempts. The next sign-in or wake starts recovery again unless the customer runs `Restart.cmd` sooner.
- `Restart.cmd` restarts the connector, repairs missing or damaged files and task settings from the package, or starts installation if needed. Preserve a valid registration. Only request owner credentials when registration is necessary.
- `Logs.cmd` opens `%LOCALAPPDATA%\Stockbridge Connector\logs` in File Explorer. Keep seven days of daily logs covering startup, shutdown, recovery attempts, failures and connection changes. Exclude credentials, tokens and customer business data.
- `Uninstall.cmd` requires an explicit choice. Recommend keeping the protected registration and logs for reinstall. Complete local removal also deletes those files. The [hosted designation](0015-isolate-hosted-customer-workspaces.md) remains until the owner confirms a replacement. Keep the existing hosted controls.

### Hosted stock checks

Keep the [hosted polling schedule](0014-hosted-own-account-pilot.md) unchanged on reconnection. The shop can see each company's [last successful stock read](0010-reuse-stock-inputs-after-a-failed-refresh.md) while waiting for the next check. Show the computer's last contact separately and explain whether the connector is offline, Tally is unreachable, or the required company is unavailable when the evidence supports that diagnosis.
