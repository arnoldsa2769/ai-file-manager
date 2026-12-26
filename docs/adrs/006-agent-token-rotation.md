# ADR 006: Versioned agent token rotation

- Status: Accepted
- Date: 2026-12-27

## Context

Operators sometimes need to replace a credential without transferring the agent's tasks or rebuilding its grants. Replacing a token unconditionally would allow a second browser window or a delayed retry to discard a replacement that an operator just distributed.

## Decision

Each agent has one current token digest and an integer version. Only the operator may replace it. The operator identifies an active agent in the workspace and submits the version they reviewed. An immediate SQLite transaction checks that version, changes the digest, increments the version, and records the new version in activity. A conflict leaves the credential untouched. A failed activity write rolls back the replacement.

Authentication binds the request to the current version. Workspace operations check that version again so an old principal cannot authorize new work after rotation. When an operator applies an approved proposal, the service checks the author's active identity and current grants independently of the token originally used to propose it.

## Consequences

There is no overlap period. Operators must update each connected tool. The service returns the secret once and never stores it in a retry receipt. A lost response requires [checking the current version](../operations.md#rotate-an-agent-token) before another deliberate rotation. Revocation remains the way to disable an identity and block its outstanding proposals.

Schema 3 initializes existing agents at version 1 while preserving their digests and revocation state. Restoring a backup can restore older credentials, so operators must review access before reconnecting clients.
