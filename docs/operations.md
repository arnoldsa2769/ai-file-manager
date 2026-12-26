# Local Operations

## Configuration

`npm run setup` creates `.env` with mode `0600` and `data/` with mode `0700`. It generates a random operator token and preserves an existing private configuration. It refuses an existing configuration with broad permissions or a symlink rather than overwriting credentials.

| Variable        | Default / purpose                                            |
| --------------- | ------------------------------------------------------------ |
| AFM_ADMIN_TOKEN | Required server operator secret, at least 24 characters      |
| AFM_DATA_DIR    | `./data`, a dedicated private directory                      |
| AFM_PORT        | `7310`, loopback HTTP API and production console             |
| AFM_DEV_ORIGIN  | `http://127.0.0.1:5173`, explicit development browser origin |
| AFM_WEB_PORT    | Optional development UI port, default `5173`                 |
| AFM_URL         | SDK/CLI/MCP server URL, default `http://127.0.0.1:7310`      |
| AFM_TOKEN       | Scoped client credential; independent of the operator token  |
| AFM_WORKSPACE   | Workspace ID for the MCP bridge                              |

Both development processes load the same root `.env`. Existing process environment values take precedence. If changing the UI port, update `AFM_DEV_ORIGIN` to match. Always use the explicit loopback URLs in the startup output.

## Development and compiled execution

`npm run dev` runs API and Vite together and stops its peer when one process exits. `npm run build && npm start` serves the built console and API together at `http://127.0.0.1:7310` by default. Production assets have a restrictive content security policy and do not need a separate frontend server.

The code is a development alpha even when running a compiled build. No public hosting or container deployment is supported in this release. The server intentionally binds to loopback and does not offer a public-interface configuration.

## Rotate an agent token

Use rotation for a trusted agent that needs a replacement credential. If you suspect compromise, **revoke the identity** and investigate its activity and outstanding proposals. Rotation preserves proposal authority.

1. Pause the agent. In **Agents**, select **Rotate token**, check the name, ID, and version, then confirm. The old token stops working immediately.
2. Save the replacement in the agent's secret store before closing the dialog. You can only see it once. Update `AFM_TOKEN` for CLI and MCP clients, restart the bridge, and recreate SDK clients with the new token.
3. Call `GET /v1/me` with the replacement. Verify the agent ID, workspace ID, and `tokenVersion` before resuming work.

If the request times out or another window rotated the token, choose **Refresh agents**. Compare the current version with the one you confirmed and check **Activity** for `agent.token_rotated`. The service cannot recover a lost token. If a replacement is still needed, start a new rotation using the current version.

Rotation does not update local configuration files. For the synthetic demo, update the corresponding token in the private `data/demo-agents.json` file before running `npm run example` again.

## Backup

With the service running or stopped:

```bash
npm run backup -- ./backups/workspace-2026-10-23.db
```

The command uses SQLite's online backup API, creates a private backup directory if needed, and writes a mode `0600` destination. It refuses to overwrite an existing backup. An existing destination directory must already have mode `0700`. Backups include private content and token digests; encrypt and protect them before transfer.

Do not copy only the main database file while WAL writes may be active. Keep the generated operator token backed up separately in secure secret storage.

## Restore

1. Stop the service and preserve the current data directory before making changes.
2. Restore the backup as `workspace.db` into a new dedicated private directory. Do not reuse unrelated WAL/SHM files.
3. Point `AFM_DATA_DIR` to that new directory and keep the intended operator configuration.
4. Start the service, check `/health`, authenticate, and inspect document history and grants.
5. Check agent credentials before reconnecting clients. Restoring a backup restores the token versions, digests, and revocations at backup time. An old token may work again. Reapply any later revocations and rotate affected active agents' tokens.

Automated tests reopen a backup and verify committed content/history. They do not replace a recovery drill for your own deployment.

## Schema and upgrades

New databases use schema 3. On startup, schema 1 first upgrades to schema 2 with the idempotency table and collection indexes. The upgrade from 2 to 3 sets `tokenVersion` to 1 for existing agents without changing token digests or revocation status. Each step runs in a transaction. The service rejects unknown newer versions.

Before updating an existing installation:

1. Make a consistent backup with the existing application and retain its configuration and source revision.
2. Stop the service and install/build the new revision using the lockfile.
3. Start the new service against the same private data directory. Migration runs during database opening; a failed migration must be resolved before serving requests.
4. Check `/health`, authenticate, inspect summary counts and selected history, and confirm representative agent scopes.

Older binaries reject schema 3. To roll back, stop the service, preserve the upgraded database, and [restore the pre-upgrade backup](#restore) with the previous revision. The restored copy loses all later writes, including token changes and revocations.

## Logs and retention

HTTP request logging is disabled to avoid credential/body disclosure. The activity table records successful mutations. The console browses activity in bounded pages; the legacy overview still returns its latest 200 entries. Storage retention is currently unbounded. Establish workspace-size limits operationally until quotas and retention are implemented.

## Platform assumptions

Node.js >=22.13 on macOS or Linux is the initial target. POSIX private file modes are required by local setup and database initialization. Windows ACL equivalence, Docker networking, hosted concurrency, and network filesystems have not been validated.

## Retry receipt storage

Successful keyed proposal/apply responses are private data stored in the same database and included in backups. Only key digests are stored, but response snapshots can contain document text. Keys remain reserved across restart; there is no automatic expiry or pruning command. Do not delete receipt rows ad hoc: a late retry could execute again. Size limits, retention, and coordinated export require an operator policy beyond this alpha.

## Review-note read budgets

The nested review page API defaults to 25 notes and caps requests at 100. It loads at most limit + 1 review rows per request and uses the existing `reviews_change` index; no new migration or dependency is required. The console uses that route and exposes continuation and retry controls. Note submission and refresh start a new traversal so new notes appear first. This bounds a request, not total retention or overall workspace size. Workspace discovery and legacy full list routes, including the oldest-first review array, remain unbounded. Review bodies remain limited to 4000 characters each.
