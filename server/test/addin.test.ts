import './env.js';
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import type { FastifyInstance } from 'fastify';
import { exportJWK, generateKeyPair, SignJWT, type JWTPayload } from 'jose';
import { company, entraKeys, listen, mailServer, startWorld, stopWorld } from './world.js';
import { config } from '../src/config.js';
import { inviteAdmin, putAdmin } from '../src/accounts.js';
import { migrate, one, pool } from '../src/db.js';
import { buildApp } from '../src/http/app.js';
import { insertMessage, storeContent } from '../src/messages.js';
import { findRecipient } from '../src/domains.js';
import { putEntry } from '../src/lists.js';

const ORIGIN = 'https://outlook.corp.test', entra = config.entra!;
const OID = { bob: 'b0b00000-0000-4000-8000-000000000001', carol: 'ca401000-0000-4000-8000-000000000002', new: '0e000000-0000-4000-8000-000000000003' };
const right = await generateKeyPair('RS256'), wrong = await generateKeyPair('RS256');
const backend = mailServer();
let app: FastifyInstance, corp = '', admin = '', bobId = '', carolId = '';

const claims = (over: JWTPayload = {}): JWTPayload => ({
  iss: `https://login.microsoftonline.com/${entra.tenantId}/v2.0`, aud: entra.clientId, azp: entra.clientId, tid: entra.tenantId, oid: OID.bob,
  scp: 'access_as_user', preferred_username: 'bob@corp.test', nbf: Math.floor(Date.now() / 1000) - 10, exp: Math.floor(Date.now() / 1000) + 3600, ...over,
});
const sign = (over: JWTPayload = {}, key = right.privateKey, kid = 'k1') => new SignJWT(claims(over)).setProtectedHeader({ alg: 'RS256', kid }).sign(key);
const raw = async (method: string, url: string, headers: Record<string, string>, body?: object) => {
  const r = await app.inject({ method: method as 'GET', url, headers, ...(body ? { payload: body } : {}), remoteAddress: '10.1.1.1' });
  return { status: r.statusCode, headers: r.headers, body: r.payload ? r.json() as any : null };
};
const call = async (method: string, url: string, body?: object, token?: string) =>
  raw(method, `/api/me${url}`, { origin: ORIGIN, authorization: `Bearer ${token ?? await sign()}` }, body);
const carol = () => sign({ oid: OID.carol, preferred_username: 'carol@corp.test' });

async function hold(to: string, over: { from?: string; ok?: boolean; challenge?: string; subject?: string } = {}): Promise<string> {
  const rcpt = (await findRecipient(pool, to))!;
  return insertMessage(pool, rcpt, {
    source: 'smtp', status: 'held', reason: 'Unknown sender', contentId: await storeContent(pool, Buffer.from('Subject: x\r\n\r\nHi')), days: 14, envFrom: over.from ?? 'mira@shop.test',
    mail: { fromAddr: over.from ?? 'mira@shop.test', fromName: 'Mira', subject: over.subject ?? 'Hello', messageId: '' }, size: 10, clientIp: '192.0.2.1', spam: { score: 0, reasons: [] },
    auth: { ok: over.ok ?? true, headers: '' } as any, postage: { usdc: '0.05', algo: null }, challenge: over.challenge ?? 'sent',
  });
}

before(async () => {
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
  await migrate();
  entra.keysUrl = `http://127.0.0.1:${await startWorld()}/keys`;
  entraKeys.set = { keys: [{ ...await exportJWK(right.publicKey), kid: 'k1', use: 'sig' }] };
  await listen(backend.server);
  corp = (await one(pool, `INSERT INTO domains (name, mode, backend_hosts, backend_port, backend_tls, pay_to_algorand, postage_usdc) VALUES ('corp.test','enforce','{127.0.0.1}',$1,'require',$2,0.05) RETURNING id`, [backend.port(), company]))!.id;
  app = await buildApp();
  const setup = await app.inject({ method: 'POST', url: `/api/auth/setup/${(await inviteAdmin(pool, await putAdmin(pool, 'root@corp.test'))).split('/').pop()}`, payload: { password: 'a long test password' } });
  admin = setup.headers['set-cookie']!.toString().split(';')[0]!;
});
beforeEach(async () => {
  entra.autoLink = false; backend.rule.rcpt = undefined!;
  await pool.query('DELETE FROM mailboxes; DELETE FROM messages; DELETE FROM recipient_checks');
  await pool.query('UPDATE domains SET active = true, users_can_release = true, users_can_set_postage = true');
  const add = async (local: string, oid: string) => (await one(pool, 'INSERT INTO mailboxes (domain_id, local_part, entra_oid) VALUES ($1,$2,$3) RETURNING id', [corp, local, oid]))!.id;
  bobId = await add('bob', OID.bob); carolId = await add('carol', OID.carol);
});
after(async () => {
  await app.close(); stopWorld();
  await new Promise<void>((ok) => { backend.server.close(() => ok()); });
  await pool.end();
});

test('a good token opens the linked mailbox', async () => {
  const { status, body } = await call('GET', '/settings');
  assert.equal(status, 200);
  assert.deepEqual(body, { address: 'bob@corp.test', postage: { mode: 'inherit', usdc: null, algo: null }, domainPostage: { usdc: '0.050000', algo: null }, canEditPostage: true });
});

test('every token that is not exactly right is refused', async () => {
  const now = Math.floor(Date.now() / 1000), other = '33333333-3333-4333-8333-333333333333';
  const unsigned = `${Buffer.from('{"alg":"none"}').toString('base64url')}.${Buffer.from(JSON.stringify(claims())).toString('base64url')}.x`;
  // The classic mix-up: the public key used as an HMAC secret.
  const hmac = await new SignJWT(claims()).setProtectedHeader({ alg: 'HS256', kid: 'k1' }).sign(Buffer.from(JSON.stringify(await exportJWK(right.publicKey))));
  const good = await sign(), [h, , s] = good.split('.');
  const bad: Record<string, string> = {
    'another key': await sign({}, wrong.privateKey), 'an unknown key': await sign({}, wrong.privateKey, 'k2'), unsigned, hmac,
    'changed content': `${h}.${Buffer.from(JSON.stringify(claims({ oid: OID.carol }))).toString('base64url')}.${s}`,
    expired: await sign({ exp: now - 120 }), 'not yet valid': await sign({ nbf: now + 300 }), 'without expiry': await sign({ exp: undefined }),
    'another tenant': await sign({ iss: `https://login.microsoftonline.com/${other}/v2.0`, tid: other }), 'tid differs': await sign({ tid: other }),
    'version 1 issuer': await sign({ iss: `https://sts.windows.net/${entra.tenantId}/` }),
    'Microsoft Graph': await sign({ aud: '00000003-0000-0000-c000-000000000000' }), 'another app': await sign({ azp: other }),
    'an ID token': await sign({ scp: undefined }), 'a program': await sign({ scp: undefined, roles: ['access_as_user'] }), 'similar scope': await sign({ scp: 'User.Read access_as_user2' }),
    'a guest': await sign({ idp: `https://sts.windows.net/${other}/` }), 'no user': await sign({ oid: undefined }), garbage: 'eyJ.eyJ.x',
  };
  for (const [name, token] of Object.entries(bad)) assert.equal((await call('GET', '/held', undefined, token)).status, 401, name);
  assert.equal((await raw('GET', '/api/me/held', {})).status, 401, 'none');
  assert.equal((await call('GET', '/held', undefined, await sign({ idp: `https://sts.windows.net/${entra.tenantId}/` }))).status, 200, 'a member with idp');
});

test('an Entra token opens nothing else, and a portal session does not open the add-in routes', async () => {
  const authorization = `Bearer ${await sign()}`;
  for (const url of ['/api/me', '/api/me/messages', '/api/admin/overview', '/api/admin/mailboxes']) assert.equal((await raw('GET', url, { authorization })).status, 401, url);
  assert.equal((await raw('GET', '/api/me/held', { cookie: admin })).status, 401);
  assert.equal((await raw('GET', '/api/me/lists', {})).status, 401);
});

test('Microsoft unreachable is not the user’s fault', async () => {
  const saved = entraKeys.set; entraKeys.set = null;
  const fresh = await buildApp();   // has no keys in memory yet
  const r = await fresh.inject({ url: '/api/me/held', headers: { authorization: `Bearer ${await sign()}` } });
  assert.equal(r.statusCode, 503);
  entraKeys.set = saved; await fresh.close();
});

test('CORS: only the add-in’s origins, only its routes, and on errors too', async () => {
  const preflight = (origin: string, url = '/api/me/whitelist') => raw('OPTIONS', url, { origin, 'access-control-request-method': 'POST', 'access-control-request-headers': 'authorization,content-type' });
  const good = await preflight(ORIGIN);
  assert.equal(good.status, 204);
  assert.equal(good.headers['access-control-allow-origin'], ORIGIN); assert.equal(good.headers.vary, 'Origin');
  assert.match(String(good.headers['access-control-allow-methods']), /DELETE/); assert.match(String(good.headers['access-control-allow-headers']), /Authorization/);
  assert.equal(good.headers['access-control-allow-credentials'], undefined);
  assert.equal((await preflight('https://localhost:3000')).status, 204);
  for (const origin of ['https://evil.test', 'null', 'https://outlook.corp.test.evil.test', 'http://outlook.corp.test']) {
    const r = await preflight(origin); assert.equal(r.status, 403, origin); assert.equal(r.headers['access-control-allow-origin'], undefined, origin);
    assert.equal((await raw('GET', '/api/me/held', { origin, authorization: `Bearer ${await sign()}` })).status, 403, origin);
  }
  const refused = await raw('GET', '/api/me/lists', { origin: ORIGIN, authorization: `Bearer ${await sign({}, wrong.privateKey)}` });
  assert.equal(refused.status, 401); assert.equal(refused.headers['access-control-allow-origin'], ORIGIN);
  // The portal's own routes stay closed to the add-in's origin.
  assert.equal((await raw('PUT', '/api/me/postage', { origin: ORIGIN }, { postageMode: 'off' })).status, 403);
  assert.equal((await raw('GET', '/api/admin/overview', { origin: ORIGIN, cookie: admin })).headers['access-control-allow-origin'], undefined);
});

test('lists: add, move, remove, and what the portal stored stays intact', async () => {
  const mine = { domainId: corp, mailboxId: bobId, by: 'test' };
  await putEntry(pool, { ...mine, action: 'allow', pattern: '*.partner.test', note: 'Supplier' });
  await putEntry(pool, { ...mine, action: 'block', pattern: 'news*@bulk.test' });
  await putEntry(pool, { ...mine, mailboxId: null, action: 'allow', pattern: 'company-wide.test' });
  let lists = (await call('GET', '/lists')).body;
  assert.deepEqual(lists.whitelist.map(({ addedAt, ...e }: any) => e), [{ value: 'partner.test', type: 'domain', includesSubdomains: true, note: 'Supplier' }]);
  assert.deepEqual(lists.blacklist.map((e: any) => [e.value, e.type]), [['news*@bulk.test', 'pattern']]);

  assert.equal((await call('POST', '/whitelist', { value: 'partner.test' })).body.entry.note, 'Supplier', 'adding it again changes nothing');
  assert.equal((await call('POST', '/whitelist', { value: ' Mira@Shop.test ' })).body.entry.value, 'mira@shop.test');
  assert.equal((await call('POST', '/blacklist', { value: 'mira@shop.test' })).status, 200);
  lists = (await call('GET', '/lists')).body;
  assert.equal(lists.whitelist.length, 1); assert.equal(lists.blacklist[0].value, 'mira@shop.test');
  for (const value of ['nonsense', '', '*@*', 'a b@c.test']) assert.equal((await call('POST', '/whitelist', { value })).status, 400, value);

  assert.equal((await call('DELETE', '/whitelist?value=mira%40shop.test')).status, 204);
  assert.equal((await call('GET', '/lists')).body.blacklist.length, 2, 'it is on the other list');
  for (const value of ['mira@shop.test', 'news*@bulk.test']) assert.equal((await call('DELETE', `/blacklist?value=${encodeURIComponent(value)}`)).status, 204);
  assert.equal((await call('GET', '/lists')).body.blacklist.length, 0);
  assert.equal((await one(pool, `SELECT count(*)::int AS n FROM audit_log WHERE actor = 'bob@corp.test' AND action = 'list.removed'`))!.n, 2);
});

test('held mail: only one’s own, page by page, with the payment status', async () => {
  const unpaid = await hold('bob@corp.test'), forged = await hold('bob@corp.test', { ok: false, challenge: 'sender not verified' });
  const partly = await hold('bob@corp.test'), paying = await hold('bob@corp.test'); await hold('carol@corp.test', { subject: 'Secret' });
  const pay = (id: string, status: string) => pool.query(`INSERT INTO payments (message_id, method, status, network, asset_id, symbol, decimals, amount, pay_to) VALUES ($1,'onchain',$2,'n','0','ALGO',6,1,'x')`, [id, status]);
  await pay(partly, 'confirmed'); await pay(paying, 'settling'); await pay(unpaid, 'failed');
  const { items, nextCursor } = (await call('GET', '/held')).body;
  assert.equal(nextCursor, null);
  assert.deepEqual(Object.fromEntries(items.map((m: any) => [m.id, [m.paymentStatus, m.senderVerified, m.canRelease]])),
    { [unpaid]: ['unpaid', true, true], [forged]: ['not_requested', false, true], [partly]: ['partial', true, true], [paying]: ['confirming', true, true] });

  // All at the same moment, so the order has to come from more than the time.
  for (let i = 0; i < 101; i++) await hold('bob@corp.test');
  await pool.query('UPDATE messages SET received_at = now()');
  const seen = new Set<string>(); let cursor: string | null = null, pages = 0;
  do {
    const page: any = (await call('GET', `/held${cursor ? `?cursor=${cursor}` : ''}`)).body;
    page.items.forEach((m: any) => seen.add(m.id)); cursor = page.nextCursor; pages++;
    if (cursor) await pool.query(`UPDATE messages SET status = 'released' WHERE id = $1`, [cursor]);
  } while (cursor && pages < 10);
  assert.equal(seen.size, 105); assert.equal(pages, 3);
});

test('release: once, only one’s own, and only if the administrator allows it', async () => {
  const a = await hold('bob@corp.test'), foreign = await hold('carol@corp.test');
  assert.equal((await call('POST', `/held/${foreign}/release`, {})).status, 404);
  assert.equal((await call('POST', `/held/${crypto.randomUUID()}/release`, {})).status, 404);
  const both = await Promise.all([call('POST', `/held/${a}/release`, {}), call('POST', `/held/${a}/release`, {})]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
  assert.equal((await one(pool, `SELECT count(*)::int AS n FROM outbox WHERE message_id = $1 AND kind = 'relay'`, [a]))!.n, 1);
  const b = await hold('bob@corp.test'); await pool.query('UPDATE domains SET users_can_release = false');
  assert.equal((await call('GET', '/held')).body.items[0].canRelease, false);
  assert.equal((await call('POST', `/held/${b}/release`, {})).status, 403);
});

test('whitelisting releases verified held mail, and not forged mail', async () => {
  await hold('bob@corp.test'); const forged = await hold('bob@corp.test', { ok: false }); await hold('carol@corp.test');
  assert.equal((await call('POST', '/whitelist', { value: 'shop.test' })).body.released, 1);
  assert.deepEqual((await call('GET', '/held')).body.items.map((m: any) => m.id), [forged]);
  assert.equal((await call('GET', '/held', undefined, await carol())).body.items.length, 1);
});

test('postage: changed if allowed', async () => {
  const put = (postage: object) => call('PUT', '/settings', { postage });
  assert.equal((await put({ mode: 'custom', usdc: '0.25', algo: null })).body.postage.usdc, '0.250000');
  for (const bad of [{ mode: 'custom', usdc: null, algo: null }, { mode: 'custom', usdc: '-1', algo: null }, { mode: 'free' }]) assert.equal((await put(bad)).status, 400);
  assert.equal((await put({ mode: 'inherit', usdc: null, algo: null })).body.postage.usdc, null);
  await pool.query('UPDATE domains SET users_can_set_postage = false');
  assert.equal((await put({ mode: 'off' })).status, 403);
  assert.equal((await call('GET', '/settings')).body.canEditPostage, false);
});

test('without a link there is no access, whatever the token’s name says', async () => {
  const stranger = await sign({ oid: OID.new, preferred_username: 'bob@corp.test' });
  const r = await call('GET', '/held', undefined, stranger);
  assert.equal(r.status, 404); assert.match(r.body.message, /not linked/);
  await pool.query('UPDATE mailboxes SET active = false WHERE id = $1', [bobId]);
  assert.equal((await call('GET', '/held')).status, 403);
});

test('ENTRA_AUTO_LINK links a name once, and never takes a mailbox from somebody', async () => {
  entra.autoLink = true;
  const dave = () => sign({ oid: OID.new, preferred_username: 'Dave@corp.test' });
  // The pane sends three requests at once.
  const first = await Promise.all(['/held', '/lists', '/settings'].map(async (u) => call('GET', u, undefined, await dave())));
  assert.deepEqual(first.map((r) => r.status), [200, 200, 200]); assert.equal(first[2]!.body.address, 'dave@corp.test');
  assert.equal((await one(pool, `SELECT count(*)::int AS n FROM audit_log WHERE action = 'mailbox.entra_linked'`))!.n, 1);
  // Renamed: still the same person. A successor with the old name gets nothing.
  assert.equal((await call('GET', '/settings', undefined, await sign({ oid: OID.new, preferred_username: 'david@corp.test' }))).body.address, 'dave@corp.test');
  const successor = (preferred_username: string) => sign({ oid: '5ccce550-0000-4000-8000-000000000009', preferred_username });
  for (const name of ['dave@corp.test', 'bob+x@corp.test', 'someone@elsewhere.test', '']) assert.equal((await call('GET', '/held', undefined, await successor(name))).status, 404, name);
  backend.rule.rcpt = () => '550 5.1.1 No such user';
  assert.equal((await call('GET', '/held', undefined, await successor('ghost@corp.test'))).status, 404);
});

test('administrators link people in bulk; moves and swaps work', async () => {
  const post = (links: object[]) => raw('POST', '/api/admin/mailboxes/entra', { cookie: admin }, { links });
  const early = await hold('erin@corp.test');
  const r = await post([{ address: 'bob@corp.test', oid: OID.carol }, { address: 'Carol@corp.test', oid: OID.bob.toUpperCase() }, { address: 'erin@corp.test', oid: OID.new }, { address: 'x@elsewhere.test', oid: crypto.randomUUID() }]);
  assert.deepEqual(r.body, { linked: 3, refused: ['x@elsewhere.test'] });
  assert.equal((await call('GET', '/settings')).body.address, 'carol@corp.test');
  assert.equal((await call('GET', '/settings', undefined, await carol())).body.address, 'bob@corp.test');
  assert.deepEqual((await call('GET', '/held', undefined, await sign({ oid: OID.new }))).body.items.map((m: any) => m.id), [early]);
  assert.equal((await post([{ address: 'bob@corp.test', oid: OID.bob }, { address: 'carol@corp.test', oid: OID.bob }])).status, 400);
  const patch = (id: string, entraOid: string | null) => raw('PATCH', `/api/admin/mailboxes/${id}`, { cookie: admin }, { entraOid });
  assert.equal((await patch(carolId, null)).body.entra_oid, null);
  assert.equal((await call('GET', '/held')).status, 404);
  assert.equal((await patch(carolId, OID.carol)).status, 409, 'linked to bob');
  assert.equal((await raw('PATCH', `/api/admin/mailboxes/${bobId}`, { cookie: admin }, { digest: false })).body.entra_oid, OID.carol, 'other changes keep the link');
  assert.equal((await raw('POST', '/api/admin/mailboxes/entra', { authorization: `Bearer ${await sign()}` }, { links: [] })).status, 401);
});

test('each user has a request limit of their own', async () => {
  const token = await sign(), results = await Promise.all(Array.from({ length: 130 }, () => call('GET', '/settings', undefined, token)));
  assert.ok(results.some((r) => r.status === 429 && r.headers['access-control-allow-origin'] === ORIGIN));
  assert.equal((await call('GET', '/settings', undefined, await carol())).status, 200);
});
