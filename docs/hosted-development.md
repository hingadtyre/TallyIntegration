# Run a local hosted shop on Windows

Use this workflow to exercise the hosted dashboard from a Windows x64 development PC. The shop uses a dedicated database, the packaged Windows connector, a simulated Tally company and an HTTPS address on this PC. Marketplace stock and price writes are disabled. Use fixture data here. The deployment and migration steps for customer data are in the [hosted pilot guide](hosted-pilot.md).

## Prepare the test shop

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
docker compose -p stockbridge-dev --env-file deployment/hosted/dev.env -f deployment/hosted/compose.yaml -f deployment/hosted/compose.dev.yaml exec stockbridge node scripts/hosted-user.mjs developer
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

1. In a second PowerShell terminal, run `node scripts/hosted-dev.mjs browser`. This opens Chrome or Edge at `https://127.0.0.1:18443` using a development-only profile and the public-key fingerprint of this test certificate. The helper trusts this certificate for its own process. Your Windows trust store and regular browser profile stay separate.
2. Sign in as `developer` with the generated password. First sign-in opens **Connections**. In **Settings**, save `http://127.0.0.1:19000` as the Tally connection address.
3. From the repository root, run the following in a separate PowerShell process. Enter the same development login when prompted. The launcher extracts the packaged connector, keeps its Windows-protected registration under the development folder, and restricts reads to the simulated Tally endpoint. It runs in the foreground without installing a scheduled task.

   ```powershell
   powershell.exe -NoProfile -File deployment/connector/Run-DevConnector.ps1
   ```

4. Open **Connections**, select **Pilot fixture**, choose **Use this Tally computer**, then **Check & discover companies**. In **Inventory** find **Test tyre** with physical stock **12 nos**. The fixture also supplies a **Test seller** ledger and an empty voucher collection.
5. Stop the connector with Ctrl+C and refresh after its online indication expires. Verify the offline reading and retained stock of 12. Restart the same connector command and refresh again. When switching between fresh workspaces or repeating registration after expiry, add `-Register` to the PowerShell launcher and approve the new candidate.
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
