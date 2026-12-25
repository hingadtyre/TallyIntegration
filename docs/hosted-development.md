# Run a local hosted shop on Windows

Use this workflow to exercise the hosted dashboard from a Windows x64 development PC. The shop uses a dedicated database, the packaged Windows connector, a simulated Tally company and an HTTPS address on this PC. Marketplace stock and price writes are disabled. Use fixture data here. The deployment and migration steps for customer data are in the [hosted pilot guide](hosted-pilot.md).

## Open the shop with one command

Use PowerShell in the repository root on Windows x64. Use the .NET Framework 4 x64 compiler, Node 24 with the [matching connector runtime](../CONTRIBUTING.md#build-the-windows-pilot-package), the pinned dependencies installed with `npm ci`, Git for Windows (for OpenSSL), and Chrome or Edge.

For a one-time check, run the following command.

```powershell
npm run demo:hosted
```

It builds the current dashboard and backend, packages the Windows connector ZIP, prepares local HTTPS and opens the shop in a dedicated browser window. On first use, it prints the generated password for the local `developer` login in your terminal. Later runs reuse your login and test data. You can check the ZIP from **Connections → Download Windows connector**.

For repeated checks while editing, start the shop with this command instead.

```powershell
npm run dev:hosted
```

Save your edits and leave the terminal open. The watcher rebuilds the affected code, restarts the local backend when needed and repackages connector changes for the next download. When the terminal says the changes are ready, press **Ctrl+R** in the browser. If a build fails, correct the reported error and save again. To try a changed connector on a test PC, download and extract the new ZIP.

Both commands use `https://127.0.0.1:18443` on this PC. Press **Ctrl+C** to stop the running command before starting the other. To read simulated stock in the shop, follow [Sign in and refresh stock](#sign-in-and-refresh-stock).

### Check Desktop site on Android

The preview listens only on the laptop. With `npm run dev:hosted` running, connect Android Chrome over USB using [Chrome’s port forwarding instructions](https://developer.chrome.com/docs/devtools/remote-debugging/local-server/). Set the device port to `18443` and the laptop address to `127.0.0.1:18443`. On the phone, open `https://127.0.0.1:18443` exactly. Android may show a warning for the local HTTPS certificate or block it under device policy.

Sign in, open **Settings**, then turn on **⋮ → Desktop site**. Settings should stay open with the desktop sidebar visible. Turn the option off and check that Settings returns to the mobile layout. The automated Chrome check simulates this reload at both widths. The physical phone check remains open.

## Prepare the shop for the individual commands

Run the following in PowerShell from the repository root, using the project's Node 24 runtime and [dependency setup](../CONTRIBUTING.md). The local certificate generator uses OpenSSL from Git for Windows, or the executable named by the `OPENSSL` environment variable.

```powershell
npm run build
npm run package:connector
node scripts/hosted-dev.mjs prepare
```

The first two commands build the dashboard and Windows connector ZIP. The last creates a local encryption key, imports folder and loopback HTTPS certificate in the ignored `.cache/hosted-dev` folder. Repeating preparation preserves the shop key and renews an expiring certificate. Close the development browser and local listeners before renewing.

## Start one backend

**With Docker Desktop running Linux containers**, run these commands in PowerShell. The first builds the same Dockerfile used for customers and starts the named development project in the background. The second provisions the `developer` login. Run it on first setup or to replace the password. The third keeps the HTTPS proxy and simulated Tally listener running on Windows.

```powershell
docker compose -p stockbridge-dev --env-file deployment/hosted/dev.env -f deployment/hosted/compose.yaml -f deployment/hosted/compose.dev.yaml up --build -d
docker compose -p stockbridge-dev --env-file deployment/hosted/dev.env -f deployment/hosted/compose.yaml -f deployment/hosted/compose.dev.yaml exec stockbridge node scripts/hosted-user.mjs developer --owner
node scripts/hosted-dev.mjs serve
```

The second `-f` adds the development build instructions and enforces read-only marketplace access. The local image is tagged `stockbridge:dev`. The project’s named volume survives a container replacement. Use a PowerShell session free of customer deployment environment variables so the example shop port, hostname and paths come from `dev.env`.

**On a Windows PC without Docker**, use the compiled hosted server directly. It uses a separate database under `.cache/hosted-dev/native-workspace`. Provision its login once in a private terminal and keep the server running:

```powershell
node scripts/hosted-dev.mjs native-user
node scripts/hosted-dev.mjs native
```

Both backends use the same local addresses. Run one at a time. The native workflow exercises the application and Windows connector. Linux image construction, container permissions and volume persistence need the Docker workflow.

## Sign in and refresh stock

1. The one-command launchers open the browser for you. When using the individual commands, run `node scripts/hosted-dev.mjs browser` in a second PowerShell terminal. This opens Chrome or Edge at `https://127.0.0.1:18443` using a development-only profile and the public-key fingerprint of this test certificate. The helper trusts this certificate for its own process. Your Windows trust store and regular browser profile stay separate.
2. Sign in as `developer` with the generated password. First sign-in opens **Connections**. In **Settings**, save `http://127.0.0.1:19000` as the Tally connection address.
3. From the repository root, run the following in a separate PowerShell process. Enter the same development login when prompted. The launcher extracts the packaged connector, keeps its Windows-protected registration under the development folder, and restricts reads to the simulated Tally endpoint. It runs in the foreground without installing a scheduled task.

   ```powershell
   powershell.exe -NoProfile -File deployment/connector/Run-DevConnector.ps1
   ```

4. Open **Connections**, select **Pilot fixture**, choose **Use this Tally computer**, then **Check & discover companies**. In **Inventory** choose **Refresh inventory** and find **Test tyre** with physical stock **12 nos**. The fixture also supplies a **Test seller** ledger and an empty voucher collection.
5. Stop the connector with Ctrl+C and refresh after its online indication expires. Verify that the connector is unavailable and the saved stock of 12 remains visible. Restart the same connector command. Check that discovery leaves the last stock read time unchanged, then refresh inventory again. When switching between fresh workspaces or repeating registration after expiry, add `-Register` to the PowerShell launcher and approve the new candidate.
6. With Docker, recreate the development container using the command below. Sign in again if needed and verify that the approved PC and stock survived. For the native workflow, stop and restart `native`.

   ```powershell
   docker compose -p stockbridge-dev --env-file deployment/hosted/dev.env -f deployment/hosted/compose.yaml -f deployment/hosted/compose.dev.yaml up --force-recreate -d
   ```

Stop the foreground processes with Ctrl+C. To stop the development container while keeping its database, use:

```powershell
docker compose -p stockbridge-dev --env-file deployment/hosted/dev.env -f deployment/hosted/compose.yaml -f deployment/hosted/compose.dev.yaml stop
```

## Repeatable verification

After building the dashboard and connector, run `npm run test:connector` in PowerShell for an isolated HTTPS onboarding check against the Windows-hosted backend. Run `npm run test:hosted-browser` with Chrome installed to exercise the real sign-in form, approval, stock discovery, a separate mobile-sized browser session and sign-out. With a local Docker engine, run `npm run test:hosted-compose` for the same check against the Linux image. The latter builds the image, uses a randomly named verification project with its own key, port, volume and generated login, recreates the container, then removes that temporary project and volume. Add `-- --browser` to the Compose test command to include the same Chrome flow. These checks use simulated Tally and a separate connector profile. The [customer readiness record](release-readiness.md) covers the remaining seller acceptance checks.
