# Set up and manage a hosted Stockbridge customer

For [Odoo](customer-setup.md#odoo-shops), the owner connects the shop from Marketplaces after Tally setup. No extra deployment variable or connector is required. Each shop has a separate encrypted `live.odoo.key.*` file beside the database, protected by the existing workspace key. The first start or offline restore moves the original `live.odoo.key` to its shop-specific path. Verify each shop separately after upgrading. Protect the data volume. Before migration or restore, pause sync and verify the restored mappings, confirmed deductions and publication receipts against Odoo before resuming. Never run two active publishers against the same shop.

HingadTyre is a Stockbridge pilot customer. Its dashboard runs on Northflank, and its Tally books stay on the shop’s Windows PC. Shop staff use the same HTTPS address on a phone or computer. The provider manages the hosted service, its backups and its software version. Other customers follow the same setup with their own service, workspace, address, key and login.

## Set up the customer’s hosted workspace

The provider does this once when onboarding a shop. HingadTyre already has its Northflank service and workspace. To update that installation, go straight to the [release update procedure](#deploy-a-release-to-hingadtyre-on-northflank).

1. **Create the shop’s service.** Deploy the tested Stockbridge image under a customer-specific name, such as `hingadtyre`. Expose the application’s HTTP port `4310` through the shop’s HTTPS address and set `STOCKBRIDGE_HOSTED_ORIGIN` to that exact HTTPS origin.
2. **Connect the shop’s storage and key.** Mount a dedicated persistent volume at `/workspace`. For HingadTyre the volume is `hingadtyre-workspace`. Give the service its own 32-byte workspace key at `/run/secrets/workspace_key` and keep a recovery copy separately. The volume holds the shop’s records, login and encrypted marketplace credentials across service updates.
3. **Hand over the first login.** In the new service’s private interactive shell, run `node scripts/hosted-user.mjs hingadtyre --owner`, substituting the new shop’s username for `hingadtyre`. This creates the workspace login and prints a generated password. Give the shop its HTTPS address, username and password privately. Running this command again resets the password and signs out existing owner sessions. Routine updates use the existing login.

If the shop already runs Stockbridge on its Tally PC, follow the [migration procedure](#move-the-existing-seller) before turning on hosted publishing.

### Add a staff login

In the shop’s private interactive service shell, run `node scripts/hosted-user.mjs priya --viewer`, substituting the employee’s username. The script prints a generated password to hand over privately. With just the username, the script asks you to type **viewer** for staff access or **owner** for full access. Choose **viewer** for each staff member. The shop has a single owner. Selecting **owner** replaces that login.

Viewers can browse saved information on every dashboard page and [prepare and issue their own quotations](customer-setup.md#prepare-a-quotation). Only the owner can change business details, delete drafts, edit other users’ drafts, refresh stock, publish changes or set up the connector.

Use a distinct username for each person. A username appears in Documents and quotation history and controls which drafts the Viewer can edit. To reset a Viewer’s password, repeat the viewer command with the same username. This signs out that Viewer’s sessions and preserves access to their drafts. The owner, other Viewers and the designated computer keep their access.

All signed-in users in a shop can create folders, upload files and browse and download every file in **Documents**. **Created by** shows the original login. Only the owner can rename, move and delete saved items. Explain this visibility before provisioning staff accounts. Each shop can hold 500 MB of originals across all folders. Check persistent disk headroom for the database, temporary writes and each backup or recovery copy before enabling uploads. Test the hosted path with a large sample file. The dashboard sends uploads in 512 KiB binary chunks and streams downloads, including byte ranges.

## Shop setup

The same Owner or Viewer can sign in on multiple devices. Signing out ends the session in that browser. All devices use the shop’s designated Tally computer.

1. On the designated Windows x64 PC, open Tally and load the shop’s companies. Sign in to the shop’s HTTPS address with the owner login to register the connector.
2. In **Connections**, choose **Download Windows connector**. If Windows has blocked the ZIP, verify its SHA-256 against the provider’s checksum, then unblock it in the file’s Properties. Extract the ZIP and run **Install.cmd** under the Windows account that uses Tally. Enter the workspace HTTPS address. Press Enter for Tally port 9000, or enter the same custom Tally address you use in Settings. Type your Stockbridge username and password in the installer window. The password is masked as you type.
3. Return to **Connections**, select the loaded companies and choose **Use this Tally computer**, then **Check & discover companies**. This checks company access only. Open **Inventory**, select your company, choose **Refresh inventory** and check a known stock item against Tally.
4. To connect HingadTyre’s own Flipkart account, open **Marketplaces → Add account**, enter that seller’s application credentials and choose **Verify and save**. [Flipkart account setup](customer-setup.md)

## Manage the customer’s workspace

**Daily shop use.** Staff can open Inventory from a phone or computer and check when Stockbridge last read Tally stock and checked marketplace orders. The connector starts when its Windows user signs in and reconnects after network interruptions. Windows protects the connector credential for that user. While the PC is off, the dashboard retains the last stock reading and the hosted service can continue its configured Flipkart order checks. Viewers can prepare and issue their own quotations. Only the owner can map listings and pause locations.

**When the Tally PC is off.** The hosted service can still reserve new orders and send eligible stock changes for companies with automatic updates on. **Refresh inventory** runs these checks on demand. **Calculate** prepares drafts. Compare the saved Tally time with any shop sales recorded elsewhere since then. In Order matching, unchanged matches stay under **Billed**. New orders awaiting bills appear in **Waiting**. On reconnection, let the scheduled checks finish or refresh Inventory and tracked orders. Confirm that the balance and bill times advance and the same sale is counted once.

**Change the shop’s Tally PC.** Install the connector on the replacement with the same books loaded, then choose **Replace Tally computer** in Connections. Confirm only the PC you recognize, within 15 minutes. If the registration expires, the new connector stops waiting and the designated PC keeps its access. Run `Install.cmd -Reconnect` on the intended PC to register again. After confirmation the old connector loses access and stops polling when the workspace rejects its credential. Stockbridge keeps the last known balances and marks them stale. Refresh stock from the new PC before using those balances to update a marketplace. Updating the connector on the existing PC uses **Install.cmd** and retains its credential. Connections identifies the designated PC and flags an incompatible connector.

**Maintain the hosted service.** The provider backs up the customer’s workspace and key, updates the existing service and checks that the shop can still sign in and see its records. Follow the [shop backup instructions](#operate-one-shop) and the [Northflank update procedure for HingadTyre](#deploy-a-release-to-hingadtyre-on-northflank). To rehearse changes on your PC, use the [local hosted shop](hosted-development.md) with simulated Tally and marketplace writes disabled.

### Recover or remove the Windows connector

Extract the latest verified ZIP into a separate folder and keep it for troubleshooting. Updating the hosted service alone leaves the installed connector unchanged.

1. Run **Install.cmd** once as the Windows user who installed the connector. A saved registration normally needs no sign-in. If the old version shows a separate terminal, let the installer stop and replace the old tasks.
2. After successful setup, press any key to close the installer. The installer and manual controls wait for a keypress so you can read the result. If a separate worker console appears, leave it open while the connector runs.
3. Run **Status.cmd** to check the worker and recovery task results and confirm the connector responds. You can close this window too.

Windows checks the connector at sign-in and on supported wake events while the installing user is signed in. The recovery task checks local responsiveness every 30 seconds for two minutes, then exits. If the connector stops or freezes during this period, it tries up to five restarts. The connector can keep running while the internet is down or the company is closed. Open the previously selected company in Tally and wait for the next scheduled stock check. First-time registration still requires the intended companies to be open.

If Windows Application Control blocks the connector, ask your IT administrator to review the policy and approve the package. The worker uses the bundled Node runtime and recovery uses Windows PowerShell.

Run these commands from the extracted folder under the same Windows account.

| Command           | When to use it                                                                                                                                                                                        |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Status.cmd**    | Check the registration, worker and recovery tasks, local response and recent log entries. The recovery task normally shows Ready after the two-minute check.                                          |
| **Restart.cmd**   | Start a stopped connector or repair the installation from the extracted package. It also handles first installation. If files are missing from the package, extract a fresh ZIP.                      |
| **Stop.cmd**      | Stop the connector and cancel any pending recovery. It can start again at sign-in, wake or manual restart.                                                                                            |
| **Logs.cmd**      | Open `%LOCALAPPDATA%\Stockbridge Connector\logs`. Open the dated file for the incident. The connector keeps seven calendar days during operation. Never share `connection.json`.                      |
| **Uninstall.cmd** | Enter **1** to keep the protected registration and logs for reinstall, **2** to remove those as well, or press Enter to cancel. Both removal options stop the tasks and remove the installed program. |

Uninstall leaves the extracted folder and hosted workspace intact. Local deletion does not revoke the old registration on the server. After complete removal, reinstall with the existing companies open, sign in as the workspace owner and confirm **Replace Tally computer** even on the same PC. Verify a fresh stock read for each company. For a temporary outage, use **Restart.cmd**.

### Check the connector after a Windows restart

1. On the designated Tally computer, sign in with the Windows account that installed the connector. Open Tally and load the shop’s company. Windows starts the connector in the background at sign-in. Check that no connector terminal stays open. Run **Status.cmd**, check for a responsive connector and close the status window. Locking the PC keeps the session active. Signing out stops it until the installing user signs in again.
2. From **Start**, open **Task Scheduler** and select **Task Scheduler Library**. Find the task whose name starts with `Stockbridge Connector S-1-`. The long suffix identifies the Windows user. Press **F5** to refresh. **Running** means the connector task is active. **Ready** means the task is registered and currently idle. Check that **Last Run Time** is after the restart.
3. In Stockbridge, open **Connections → Designated Tally computer**. Look for **Connector online** and a recent **Last contact**. After the next scheduled stock check, open **Inventory** and check **Tally stock** for the selected company. A timestamp after the restart confirms a fresh stock read.

## Deploy a release to HingadTyre on Northflank

Use the existing `hingadtyre` service. The release build prints the image name and tag, followed by the full archive path in `releases/`. For example, `stockbridge:2026-12-15T09-30-00-125Z-0.2.0-519a3a8` has **Image name** `stockbridge` and **Image tag** `2026-12-15T09-30-00-125Z-0.2.0-519a3a8`. Northflank can read these values from inside the archive. Renaming an older `.oci.tar` leaves the original tag inside it. For build commands and previously verified archives, see [Provider deployment](#provider-deployment) and the [release record](release-readiness.md#stockbridge-030-pilot).

1. **Before uploading**, open `hingadtyre` in Northflank, note its project and running image tag, and check its deployment setting. If it follows **Latest** with continuous deployment enabled, a new image can go live as soon as it is ready. Confirm you have a verified backup of the `hingadtyre-workspace` volume mounted at `/workspace` and a separate recovery copy of its matching workspace key. [Shop backup instructions](#operate-one-shop)
2. In that same project, go to **Config & data → Images → Import image → Upload Archive** and choose the `.oci.tar` printed by the build. Check that the detected image name and tag match the build output, or enter them if the fields are empty. Click **Upload image**, keep the page open until the transfer finishes, and wait for the image to show **Ready**. [Northflank image imports](https://northflank.com/docs/v1/application/build/import-container-images#upload-an-archive)
3. **For a manual rollout**, open **hingadtyre → Overview → Edit image source**. Select **Northflank**, choose `stockbridge` and the exact release tag, then click **Update & rollout restart**. If automatic deployment already selected that tag, go straight to the service checks. [Northflank service updates](https://northflank.com/docs/v1/application/build/import-container-images#deploy-and-update-an-image)
4. Wait for the **service** to show **Ready** with the intended tag. Open its existing HTTPS address, sign in, and check a known company in Inventory. For 0.3.0, check the [upgrade and access rules](release-readiness.md#stockbridge-030-pilot) and compare the active items in **Order matching** with Seller Hub. From **Connections**, download the Windows connector and confirm File Explorer shows `Install.cmd` at the root of the ZIP.

## Provider deployment

Pilot with HingadTyre’s own Flipkart account. Independent-seller onboarding requires the partner authorization route. For a self-managed Linux host, give each customer one Compose project, an HTTPS hostname, a dedicated loopback port, a persistent volume, a separate secret, and a pinned image. The existing local Windows pilot continues to run without hosted configuration.

1. From the repository on Windows x64 with the pinned Node 24 runtime under `.tools`, run `npm ci`, `npm run verify`, `npm run package:connector`, and `npm run test:connector`. Supply the generated `releases/Stockbridge-Connector.zip` to the Linux image build and make its SHA-256 available to the pilot seller.
2. Build one image per release from the repository root and give each release its own tag. Each shop selects that image through `STOCKBRIDGE_IMAGE`, so a rollout uses the same build you tested. Example for Bash on the Linux host:

   ```sh
   docker build -f deployment/hosted/Dockerfile -t stockbridge:0.3.0 .
   ```

   For a provider that imports an image archive, run `npm run package:hosted` from the same checkout with the verified connector ZIP in `releases/`. Select a Docker Buildx builder with [OCI export support](https://docs.docker.com/build/exporters/oci-docker/), such as one using the `docker-container` driver. The command builds the hosted Dockerfile for Linux AMD64. The tag starts with the UTC build time to the millisecond, followed by the version and Git revision. The filename contains that same tag, for example `Stockbridge-Hosted-2026-12-15T09-30-00-125Z-0.2.0-519a3a8-linux-amd64.oci.tar`. A working tree with uncommitted changes adds `-dirty` after the Git revision.

   On a Windows x64 development PC with Python 3.11+, the pinned Node 24 runtime and the original pilot image, this command works offline after dependency installation:

   ```powershell
   npm run package:hosted -- --reuse-runtime releases/Stockbridge-Hosted-0.2.0-65acb24-linux-amd64.oci.tar
   ```

   It verifies the original image by SHA-256, rebuilds the application and Windows connector, and packages them with the original Linux runtime and production dependencies. It writes the same timestamped archive format and preserves the original image. Only the two root application version labels in package-lock.json can differ when both match package.json. Changes to the hosted Dockerfile, build configuration or locked dependencies require a fresh runtime from the Buildx workflow.

3. Create a private per-shop configuration directory and a read-only backup import directory. Generate a separate 32-byte binary key for each shop with `openssl rand -out workspace.key 32`. Give the container's node user (UID 1000 in this image) read access to the key; restrict access to the provider and service user. Preserve the key separately from database backups.
4. Set the following values in a private environment file for this shop. The example hostname must be replaced with the customer's real DNS name.

   ```dotenv
   STOCKBRIDGE_IMAGE=stockbridge:0.3.0
   SHOP_DOMAIN=hingadtyre.example.com
   SHOP_PORT=8431
   WORKSPACE_KEY_FILE=/srv/stockbridge/hingadtyre/workspace.key
   MIGRATION_DIR=/srv/stockbridge/hingadtyre/imports
   ```

5. Configure a host HTTPS reverse proxy for the exact hostname, forwarding to `127.0.0.1:8431` with the original Host header. Allow connector result uploads up to 20 MiB and enough time for inventory refreshes. Keep each app port bound to loopback. Enable external monitoring for HTTPS availability, persistent disk space and backup age. A host Caddyfile entry for the example shop looks like this:

   ```caddyfile
   hingadtyre.example.com {
       reverse_proxy 127.0.0.1:8431
   }
   ```

6. Run each Docker Compose command in full from the repository root on the Linux host. Specify the shop’s project name with `-p`, its matching settings file with `--env-file`, and the shared Compose file with `-f`. Compose uses the project name to select the shop’s resources. You must select the settings file separately. For Shop B, for example, use `-p shopb` together with `--env-file /srv/stockbridge/shopb/shop.env`. Start HingadTyre and provision its login in a private Bash terminal:

   ```sh
   docker compose -p hingadtyre --env-file /srv/stockbridge/hingadtyre/shop.env -f deployment/hosted/compose.yaml up -d
   docker compose -p hingadtyre --env-file /srv/stockbridge/hingadtyre/shop.env -f deployment/hosted/compose.yaml exec stockbridge node scripts/hosted-user.mjs hingadtyre --owner
   ```

   Deliver the generated password privately. Running the provisioning command again replaces the login and invalidates browser sessions. Use a different project name, hostname, port, key and import directory for each additional shop.

## Move the existing seller

Use a **separate copy of the local backup** for rehearsal. Rehearse in a separate project with `STOCKBRIDGE_READ_ONLY=1` in its shop environment. This prevents outbound price and stock writes, including dashboard commands. Use a fresh project for the final migration. Keep the verified backup and the working local build.

1. Stop the local app and prevent its launcher from starting it again. From the built 0.3.0 checkout on Windows, run `node scripts/cutover-backup.mjs "C:\\path\\to\\live-workspace" "C:\\backups\\final.sqlite"` with the actual paths. This acquires the same local workspace lock as the application and captures a verified backup including the original sync settings. Keep both the SQLite file and its matching manifest.
2. Place both files in the shop import directory. Grant the container user (UID 1000) read access to both the backup and its manifest, and permission to traverse the import directory. Keep the directory mounted read-only. Start and stop the **fresh** hosted app once to initialize its destination database. Keep the service stopped while importing:

   ```sh
   docker compose -p hingadtyre --env-file /srv/stockbridge/hingadtyre/shop.env -f deployment/hosted/compose.yaml stop stockbridge
   docker compose -p hingadtyre --env-file /srv/stockbridge/hingadtyre/shop.env -f deployment/hosted/compose.yaml run --rm --no-deps stockbridge \
     node scripts/restore-pilot.mjs inspect --backup /imports/final.sqlite --mode live
   docker compose -p hingadtyre --env-file /srv/stockbridge/hingadtyre/shop.env -f deployment/hosted/compose.yaml run --rm --no-deps stockbridge \
     node scripts/restore-pilot.mjs restore --backup /imports/final.sqlite --mode live --data-dir /workspace \
     --expected-sha256 DIGEST_FROM_INSPECT --confirm-replace --hosted-cutover
   docker compose -p hingadtyre --env-file /srv/stockbridge/hingadtyre/shop.env -f deployment/hosted/compose.yaml up -d
   ```

   Use the actual backup name and matching manifest. The hosted migration accepts the current pilot schema and keeps the verified stock, order, billing and quotation history. The workspace starts with stock publishing paused. Flipkart credentials must be reconnected on the hosted instance.

3. Connect the Tally PC, reconnect the sellers in Marketplaces, and choose **Refresh and review migration** in Connections. Check the destination quantities and reasons. With the local publisher stopped, confirm once to resume the previously active locations that passed. Intentional pauses and unresolved locations stay paused.
4. Verify a known reservation and matched bill with the seller. Test that a phone refresh uses only the designated machine, a PC shutdown leaves Flipkart order checks running, and reconnection accounts for a billed sale once. Before falling back to the local app after hosted activity, stop hosted publishing and reconcile intervening orders, mappings and updates.

## Operate one shop

Take verified workspace backups and copy them off the host. For full hosted recovery also protect the access database, the separately encrypted marketplace credential files, and the per-shop key. Capture the volume consistently with the app stopped; restore to an isolated project with publishing disabled first. Keep a single running publisher for the workspace. A machine or disk failure on the shared server can affect every shop.

For a Docker Compose upgrade, back up the target shop, make the tested release image available on the host, and set `STOCKBRIDGE_IMAGE` in that shop’s settings file to the new tag. For a self-managed HingadTyre installation, apply the update from the repository root in Bash:

```sh
docker compose -p hingadtyre --env-file /srv/stockbridge/hingadtyre/shop.env -f deployment/hosted/compose.yaml up -d
```

Check sign-in, the connector, inventory and the order-check time. Other projects keep their currently selected version. When the connector protocol changes, have the customer install the bundled update on the designated PC.
