import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { createApp } from '../apps/server/src/app.js';
import { WorkspaceService } from '../packages/core/src/service.js';
import { operator } from '../packages/core/src/types.js';
import { WorkspaceClient } from '../packages/sdk/src/index.js';

const adminToken = 'test-operator-for-agent-rotation';
const details = { name: 'Writer', domain: 'Drafts', provider: 'External' };
const auth = (token: string) => ({ authorization: 'Bearer ' + token });

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'afm-rotate-'));
  const path = join(dir, 'workspace.db');
  const service = new WorkspaceService(path);
  t.after(() => {
    service.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const wid = service.createWorkspace(operator, 'Lab').id;
  const { agent, token } = service.createAgent(operator, wid, details);
  const url = '/v1/workspaces/' + wid + '/agents/' + agent.id + '/rotate-token';
  return { service, wid, agent, token, url, path };
}

test('rotation retires the token and stale principals while preserving agent work and grants', (t) => {
  const { service: s, wid, agent, token } = fixture(t);
  const original = s.authenticateAgent(token)!;
  s.createGrant(operator, wid, {
    agentId: agent.id,
    scope: '/drafts',
    actions: ['read', 'write'],
    effect: 'allow',
  });
  const task = s.createTask(operator, wid, {
    assigneeId: agent.id,
    title: 'Draft',
    instructions: 'Write a summary.',
  });
  const input = {
    title: 'Summary',
    operations: [{ path: '/drafts/a.md', baseRevision: null, content: 'Summary' }],
  };
  const change = s.propose(original, wid, input, 'draft-1');
  s.approve(operator, wid, change.id);
  const next = s.rotateAgentToken(operator, wid, agent.id, 1);
  assert.deepEqual(next.agent, { ...agent, tokenVersion: 2 });
  assert.equal(s.authenticateAgent(token), null);
  assert.throws(() => s.listTasks(original, wid), { code: 'UNAUTHENTICATED' });
  assert.throws(() => s.propose(original, wid, input, 'draft-1'), { code: 'UNAUTHENTICATED' });
  const writer = s.authenticateAgent(next.token)!;
  assert.deepEqual(s.listTasks(writer, wid), [task]);
  assert.deepEqual(s.propose(writer, wid, input, 'draft-1'), change);
  s.apply(operator, wid, change.id);
  assert.equal(s.readDocument(writer, wid, '/drafts/a.md').content, 'Summary');
  assert.throws(() => s.readDocument(writer, wid, '/private'), { code: 'FORBIDDEN' });
});

test('the operator API rejects invalid input, agents, cross-workspace and revoked targets', async (t) => {
  const { service, wid, agent, token, url } = fixture(t);
  const app = await createApp({ service, adminToken });
  t.after(() => app.close());
  const payload = { expectedTokenVersion: 1 };
  const options = { method: 'POST' as const, url, headers: auth(adminToken), payload };
  for (const bad of [
    {},
    { ...payload, token: 'chosen' },
    ...[0, -1, 1.5, '1', null, 2 ** 53].map((expectedTokenVersion) => ({ expectedTokenVersion })),
  ]) {
    assert.equal((await app.inject({ ...options, payload: bad })).statusCode, 400);
  }
  assert.equal(
    (
      await app.inject({
        ...options,
        headers: { ...options.headers, 'idempotency-key': 'do-not-store' },
      })
    ).statusCode,
    400,
  );
  assert.equal((await app.inject({ ...options, headers: auth(token) })).statusCode, 403);
  const other = service.createWorkspace(operator, 'Other');
  assert.equal((await app.inject({ ...options, url: url.replace(wid, other.id) })).statusCode, 403);
  assert.ok(service.authenticateAgent(token));
  service.revokeAgent(operator, wid, agent.id);
  assert.equal((await app.inject(options)).statusCode, 403);
  assert.equal(service.authenticateAgent(token), null);
  assert.equal(
    service.overview(operator, wid).activity.some((e) => e.action === 'agent.token_rotated'),
    false,
  );
});

test('competing rotations yield one secret, a safe conflict and one redacted activity event', async (t) => {
  const { service, wid, agent, token, url } = fixture(t);
  const app = await createApp({ service, adminToken });
  t.after(() => app.close());
  const rotate = () =>
    app.inject({
      method: 'POST',
      url,
      headers: auth(adminToken),
      payload: { expectedTokenVersion: 1 },
    });
  const results = await Promise.all([rotate(), rotate()]);
  const [success, conflict] = results.sort((a, b) => a.statusCode - b.statusCode);
  assert.equal(success!.statusCode, 200);
  assert.equal(success!.headers['cache-control'], 'no-store');
  assert.equal(conflict!.statusCode, 409);
  assert.equal(conflict!.json().error.code, 'TOKEN_VERSION_CONFLICT');
  const replacement = success!.json();
  assert.deepEqual(replacement.agent, { ...agent, tokenVersion: 2 });
  assert.match(replacement.token, /^afm_[a-f0-9]{64}$/);
  assert.equal((await app.inject({ url: '/v1/me', headers: auth(token) })).statusCode, 401);
  const me = await app.inject({ url: '/v1/me', headers: auth(replacement.token) });
  assert.deepEqual(me.json(), { kind: 'agent', id: agent.id, workspaceId: wid, tokenVersion: 2 });
  const overview = service.overview(operator, wid);
  const events = overview.activity.filter((e) => e.action === 'agent.token_rotated');
  assert.equal(events.length, 1);
  assert.equal(events[0]!.actorId, operator.id);
  assert.equal(events[0]!.resourceId, agent.id);
  assert.deepEqual(events[0]!.metadata, { tokenVersion: 2 });
  const publicData = JSON.stringify([
    overview,
    service.page(operator, wid, 'agents'),
    conflict!.json(),
    me.json(),
  ]);
  for (const secret of [token, replacement.token, 'tokenHash'])
    assert.equal(publicData.includes(secret), false);
  assert.equal(success!.body.includes('tokenHash'), false);
});

test('SDK uses the observed version and a lost response can be recovered by a fresh rotation', async (t) => {
  const { service, wid, agent } = fixture(t);
  const app = await createApp({ service, adminToken });
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => app.close());
  const sdk = new WorkspaceClient({ baseUrl, token: adminToken });
  const first = (await sdk.page(wid, 'agents')).items[0]!;
  assert.equal(first.tokenVersion, 1);
  const lost = await sdk.rotateAgentToken(wid, agent.id, first.tokenVersion);
  await assert.rejects(sdk.rotateAgentToken(wid, agent.id, first.tokenVersion), {
    code: 'TOKEN_VERSION_CONFLICT',
    status: 409,
  });
  const current = (await sdk.overview(wid)).agents[0]!;
  const recovered = await sdk.rotateAgentToken(wid, agent.id, current.tokenVersion);
  assert.equal(recovered.agent.tokenVersion, 3);
  assert.equal(service.authenticateAgent(lost.token), null);
  assert.ok(service.authenticateAgent(recovered.token));
});

test('schema 2 credentials survive upgrade and an audit failure rolls back the replacement', (t) => {
  const { service, wid, agent, token, path } = fixture(t);
  service.close();
  const db = new Database(path);
  // Reconstruct a populated schema 2 database using the original column layout.
  db.exec('ALTER TABLE agents DROP COLUMN tokenVersion; PRAGMA user_version = 2;');
  const upgraded = new WorkspaceService(path);
  try {
    assert.equal(db.pragma('user_version', { simple: true }), 3);
    assert.ok(upgraded.authenticateAgent(token));
    db.exec(
      "CREATE TRIGGER fail_rotation BEFORE INSERT ON activity WHEN NEW.action='agent.token_rotated' BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END",
    );
    assert.throws(() => upgraded.rotateAgentToken(operator, wid, agent.id, 1), /audit unavailable/);
    assert.ok(upgraded.authenticateAgent(token));
    assert.equal(upgraded.overview(operator, wid).agents[0]!.tokenVersion, 1);
    db.exec('DROP TRIGGER fail_rotation');
    const next = upgraded.rotateAgentToken(operator, wid, agent.id, 1);
    const row = db.prepare('SELECT tokenHash FROM agents WHERE id=?').get(agent.id);
    assert.match(row.tokenHash, /^[a-f0-9]{64}$/);
    upgraded.close();
    const reopened = new WorkspaceService(path);
    try {
      assert.equal(reopened.authenticateAgent(token), null);
      assert.ok(reopened.authenticateAgent(next.token));
      assert.equal(reopened.overview(operator, wid).agents[0]!.tokenVersion, 2);
    } finally {
      reopened.close();
    }
  } finally {
    db.close();
    upgraded.close();
  }
});
