# Hosted Stockbridge pilot

## Shop setup

Sign in at your shop’s HTTPS address using the username and password supplied by your provider. Phones and other computers use the same address. On the designated Windows x64 PC, open Tally and load the intended companies. From **Connections**, download the Windows connector. Extract the ZIP, run **Install.cmd** under the Windows account that uses Tally, and enter the workspace address and credentials. If Windows marks the downloaded ZIP as blocked, verify the provider’s SHA-256 first, then use the file’s Properties to unblock it before extraction. In Connections, select the loaded companies and confirm **Use this Tally computer**. Choose **Check & discover companies**. For a custom Tally port, use the same address in Settings and in the installer.

The connector runs under that Windows account at sign-in and reconnects after network interruptions. Its credential is protected by Windows for that user. The hosted server keeps checking Flipkart after the shop PC shuts down. In Inventory, use the source times to see when Tally and marketplace orders were last checked. A signed-in phone can refresh, map listings, prepare quotations, pause locations and manage marketplace stock under the usual verification rules.

To change PCs, install the connector on the replacement with the same books loaded, then choose **Replace Tally computer** in Connections. Open the confirmation only for the PC you recognize. The old connector loses access and stops polling when the workspace rejects its credential. Stockbridge keeps the last known balances and marks them stale. Refresh stock from the new PC before using those balances to update a marketplace. To register again after an expired registration, run `Install.cmd -Reconnect`. Updating the connector on the existing PC uses **Install.cmd** and retains its credential. Connections identifies the designated PC and flags an incompatible connector.

For development on your PC, use the [local hosted shop](hosted-development.md) with simulated Tally and marketplace writes disabled.

## Provider deployment

Pilot with HingadTyre’s own Flipkart account. Independent-seller onboarding requires the partner authorization route. Each customer has one Compose project on the Linux host, an HTTPS hostname, a dedicated loopback port, a persistent volume, a separate secret, and a pinned image. The existing local Windows pilot continues to run without hosted configuration.

1. From the repository on Windows x64 with the pinned Node 24 runtime under `.tools`, run `npm ci`, `npm run verify`, `npm run package:connector`, and `npm run test:connector`. Supply the generated `releases/Stockbridge-Connector.zip` to the Linux image build and make its SHA-256 available to the pilot seller.
2. Build one image per release from the repository root and give each release its own tag. Each shop selects that image through `STOCKBRIDGE_IMAGE`, so a rollout uses the same build you tested. Example for Bash on the Linux host:

   ```sh
   docker build -f deployment/hosted/Dockerfile -t stockbridge:0.2.0 .
   ```

   For a provider that imports an image archive, run `npm run package:hosted` from the same checkout with the verified connector ZIP in `releases/`. Select a Docker Buildx builder with [OCI export support](https://docs.docker.com/build/exporters/oci-docker/), such as one using the `docker-container` driver. The command builds the hosted Dockerfile for Linux AMD64 and prints the image tag and archive path. Each filename ends with the UTC build timestamp, including milliseconds, for example `Stockbridge-Hosted-0.2.0-65acb24-linux-amd64-2026-12-14T09-30-00-125Z.oci.tar`. A working tree with uncommitted changes adds `-dirty` after the Git revision. Import the completed archive from `releases/` using the provider’s image import.

   On a Windows x64 development PC with Python 3.11+, the pinned Node 24 runtime and the original pilot image, this command works offline after dependency installation:

   ```powershell
   npm run package:hosted -- --reuse-runtime releases/Stockbridge-Hosted-0.2.0-65acb24-linux-amd64.oci.tar
   ```

   It verifies the original image by SHA-256, rebuilds the application and Windows connector, and packages them with the original Linux runtime and production dependencies. It writes the same timestamped archive format and preserves the original image. Changes to the hosted Dockerfile, build configuration or dependency lock require a fresh runtime from the Buildx workflow.

3. Create a private per-shop configuration directory and a read-only backup import directory. Generate a separate 32-byte binary key for each shop with `openssl rand -out workspace.key 32`. Give the container's node user (UID 1000 in this image) read access to the key; restrict access to the provider and service user. Preserve the key separately from database backups.
4. Set the following values in a private environment file for this shop. The example hostname must be replaced with the customer's real DNS name.

   ```dotenv
   STOCKBRIDGE_IMAGE=stockbridge:0.2.0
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
   docker compose -p hingadtyre --env-file /srv/stockbridge/hingadtyre/shop.env -f deployment/hosted/compose.yaml exec stockbridge node scripts/hosted-user.mjs hingadtyre
   ```

   Deliver the generated password privately. Running the provisioning command again replaces the login and invalidates browser sessions. Use a different project name, hostname, port, key and import directory for each additional shop.

## Move the existing seller

Use a **separate copy of the local backup** for rehearsal. Rehearse in a separate project with `STOCKBRIDGE_READ_ONLY=1` in its shop environment. This prevents outbound price and stock writes, including dashboard commands. Use a fresh project for the final migration. Keep the verified backup and the working local build.

1. Stop the local app and prevent its launcher from starting it again. From the built 0.2.0 checkout on Windows, run `node scripts/cutover-backup.mjs "C:\\path\\to\\live-workspace" "C:\\backups\\final.sqlite"` with the actual paths. This acquires the same local workspace lock as the application and captures a verified backup including the original sync settings. Keep both the SQLite file and its matching manifest.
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

For a hosted upgrade, back up the target shop, make the tested release image available on the host, and set `STOCKBRIDGE_IMAGE` in that shop’s settings file to the new tag. For HingadTyre, apply the update from the repository root in Bash:

```sh
docker compose -p hingadtyre --env-file /srv/stockbridge/hingadtyre/shop.env -f deployment/hosted/compose.yaml up -d
```

Check sign-in, the connector, inventory and the order-check time. Other projects keep their currently selected version. When the connector protocol changes, have the customer install the bundled update on the designated PC.
