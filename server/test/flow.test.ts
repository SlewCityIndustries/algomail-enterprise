import './env.js';
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import type { SMTPServer } from 'smtp-server';
import algosdk from 'algosdk';
import { createTransport } from 'nodemailer';
import { authenticate, dkimSign } from 'mailauth';
import { decodePaymentRequiredHeader, encodePaymentSignatureHeader } from '@x402/core/http';
import { chain, company, fac, hooks, listen, mailServer, NET, ours, payer, putOnChain, resolver, startWorld, stopWorld, theirs, USDC } from './world.js';
import { config } from '../src/config.js';
import { inviteAdmin, putAdmin } from '../src/accounts.js';
import { bounceAddress, signId, totpCode } from '../src/crypto.js';
import { connect } from 'node:net';
import { count, flushCounts, migrate, one, pool, rows, tx } from '../src/db.js';
import { mailMemory } from '../src/memory.js';
import { buildApp } from '../src/http/app.js';
import { alert, alone, sendDigests } from '../src/jobs.js';
import { putEntry, type NewEntry } from '../src/lists.js';
import { cleanup, releaseMessage } from '../src/messages.js';
import { countSenders } from '../src/senders.js';
import { renderMetrics } from '../src/metrics.js';
import { runOutbox } from '../src/outbox.js';
import { reconcileX402, watchPayments } from '../src/payments.js';
import { checkRecipient } from '../src/policy.js';
import { getSettings, learnToken, saveSettings, settingsSchema } from '../src/settings.js';
import { SERVICE_FEE } from '../src/service-fee.js';
import { createFilterServer } from '../src/smtp-in.js';

let filter: SMTPServer, app: FastifyInstance, corp = '', other = '', admin = '';
const backend = mailServer(), outside = mailServer();
const dkim = { key: ours.pem };

const last = () => one(pool, 'SELECT * FROM messages ORDER BY received_at DESC, id LIMIT 1');
const get = async (id: string) => (await one(pool, 'SELECT * FROM messages WHERE id = $1', [id]))!;
const entry = (e: Partial<NewEntry> & { pattern: string; action: 'allow' | 'block' }) => putEntry(pool, { domainId: null, mailboxId: null, by: 'test', ...e });
const box = async (local: string) => (await one(pool, `INSERT INTO mailboxes (domain_id, local_part) VALUES ($1,$2) ON CONFLICT (domain_id, local_part) DO UPDATE SET active = true RETURNING id`, [corp, local]))!.id as string;
const set = (fields: Record<string, unknown>) => Promise.all(Object.entries(fields).map(([k, v]) => pool.query(`UPDATE domains SET ${k} = $1 WHERE id = $2`, [v, corp])));
const due = () => pool.query(`UPDATE outbox SET next_attempt_at = now() WHERE status = 'queued'`);
const drain = async () => { while (await runOutbox(dkim)); };

interface MailOptions { from?: string; env?: string; to?: string | string[]; subject?: string; headers?: string; body?: string; sign?: string | false; id?: string }
async function compose(o: MailOptions) {
  const from = o.from ?? 'alice@stranger.test';
  let raw = Buffer.from(`${o.headers ?? ''}From: Alice <${from}>\r\nTo: bob@corp.test\r\nSubject: ${o.subject ?? 'Hello'}\r\nMessage-ID: <${o.id ?? crypto.randomUUID()}@x>\r\nDate: Thu, 17 Dec 2026 10:00:00 +0000\r\n${/content-type/i.test(o.headers ?? '') ? '' : 'Content-Type: text/plain\r\n'}\r\n${o.body ?? 'Secret body text'}\r\n`, 'latin1');
  if (o.sign !== false) {
    const { signatures } = await dkimSign(raw, { signatureData: [{ signingDomain: o.sign ?? from.split('@')[1]!, selector: 's1', privateKey: theirs.pem }] });
    raw = Buffer.concat([Buffer.from(signatures), raw]);
  }
  return raw;
}
/** Sends through the filter, as Postfix would. Resolves to the stored message, or to the refusal. */
async function deliver(raw: Buffer, env: string, to: string | string[]): Promise<string> {
  const client = createTransport({ host: '127.0.0.1', port: (filter.server.address() as AddressInfo).port, secure: false, ignoreTLS: true, name: 'mx.stranger.test' });
  return client.sendMail({ envelope: { from: env, to }, raw }).then((r) => r.response, (e) => String(e.response ?? e.message));
}
async function mail(o: MailOptions = {}) {
  const answer = await deliver(await compose(o), o.env ?? o.from ?? 'alice@stranger.test', o.to ?? 'bob@corp.test');
  return { answer, m: (await last())! };
}
const call = async (method: string, url: string, body?: unknown, cookie?: string, headers: Record<string, string> = {}) => {
  const r = await app.inject({ method: method as 'GET', url, ...(body ? { payload: body as object } : {}), headers: { ...(cookie ? { cookie } : {}), ...headers }, remoteAddress: `10.0.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}` });
  return { status: r.statusCode, body: (r.headers['content-type'] ?? '').toString().includes('json') ? r.json() as any : r.body as any, headers: r.headers, cookie: r.headers['set-cookie']?.toString().split(';')[0] };
};
const payBoth = (id: string, postage = 50_000) => { putOnChain({ note: `algomail:${id}`, amount: postage }); putOnChain({ note: `algomail-fee:${id}`, amount: 100_000, asset: '0', receiver: SERVICE_FEE.address }); };

before(async () => {
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
  await Promise.all([migrate(), migrate()]);   // two processes starting at once
  const base = `http://127.0.0.1:${await startWorld()}`;
  await listen(backend.server); await listen(outside.server);
  Object.assign(config.postfix, { host: '127.0.0.1', port: outside.port() });
  await saveSettings(pool, settingsSchema.parse({ algorandNetwork: 'testnet', algodUrl: base, indexerUrl: base, facilitatorUrl: base, smtpPerIpPerHour: 100000, smtpPerSenderPerHour: 100000, challengePerSenderPerDay: 100 }));
  const add = async (name: string) => (await one(pool,
    `INSERT INTO domains (name, mode, backend_hosts, backend_port, backend_tls, pay_to_algorand, postage_usdc, postage_algo) VALUES ($1,'enforce','{127.0.0.1}',$2,'require',$3,0.05,0.3) RETURNING id`,
    [name, backend.port(), company]))!.id;
  corp = await add('corp.test'); other = await add('sister.test');
  filter = createFilterServer(dkim, resolver);
  await listen(filter);
  app = await buildApp();
  admin = (await call('POST', `/api/auth/setup/${(await inviteAdmin(pool, await putAdmin(pool, 'root@corp.test'))).split('/').pop()}`, { password: 'a long test password' })).cookie!;
});
beforeEach(async () => {
  backend.got.length = outside.got.length = 0; backend.rule.rcpt = backend.rule.data = undefined!;
  await pool.query('DELETE FROM list_entries; DELETE FROM correspondents; DELETE FROM sent_refs; DELETE FROM outbox; DELETE FROM recipient_checks');
  await pool.query(`UPDATE domains SET mode = 'enforce', recipient_check = 'probe', learn_scope = 'domain', allow_after_payment = false`);
  await pool.query(`UPDATE mailboxes SET active = true, postage_mode = 'inherit', postage_usdc = NULL, postage_algo = NULL`);
});
after(async () => {
  await app.close(); stopWorld();
  for (const s of [filter, backend.server, outside.server]) await new Promise<void>((ok) => { s.close(() => ok()); });
  await pool.end();
});

// ---- The main path --------------------------------------------------------------------------------------------
test('an unknown sender is challenged, pays, and the original reaches the backend once', async () => {
  const { answer, m } = await mail({ subject: 'Offer' });
  assert.match(answer, /^250 .*Held/);
  assert.equal(m.status, 'held'); assert.equal(m.challenge, 'sent');
  await drain();
  assert.equal(backend.got.length, 0);
  const [c] = outside.got;
  assert.equal(outside.got.length, 1);
  assert.equal(c!.to, 'alice@stranger.test');
  assert.match(c!.raw, /^Auto-Submitted: auto-replied/im); assert.match(c!.raw, /^X-AlgoMail-Challenge: 1/im); assert.match(c!.raw, /^DKIM-Signature:/im);
  assert.match(c!.raw.replace(/=\r\n/g, ''), /https:\/\/mail\.corp\.test\/pay\/[\w-]{46}/);

  const page = (await call('GET', `/api/public/pay/${signId('pay', m.id)}`)).body;
  assert.deepEqual(page.options.map((o: any) => [o.symbol, o.display, o.payTo]), [['USDC', '0.05', company], ['ALGO', '0.3', company]]);
  putOnChain({ note: `algomail:${m.id}`, amount: 50_000 });
  await watchPayments();
  assert.equal((await get(m.id)).status, 'held', 'the service fee is still missing');
  putOnChain({ note: `algomail-fee:${m.id}`, amount: 100_000, asset: '0', receiver: SERVICE_FEE.address });
  await Promise.all([watchPayments(), watchPayments(), releaseMessage(pool, m.id, 'manual').then(() => {})]);
  await watchPayments();
  await Promise.all([runOutbox(dkim), runOutbox(dkim), runOutbox(dkim)]);
  await due(); await drain();
  assert.equal(backend.got.length, 1);
  const got = backend.got[0]!;
  assert.equal(got.from, 'alice@stranger.test'); assert.equal(got.to, 'bob@corp.test'); assert.equal(got.tls, true);
  assert.match(got.raw, /Secret body text/);
  const job = await one(pool, `SELECT status, response FROM outbox WHERE message_id = $1 AND kind = 'relay'`, [m.id]);
  assert.equal(job!.status, 'sent'); assert.match(job!.response, /Queued/);
});
test('the relayed message carries a valid ARC seal and the sender’s DKIM signature still verifies', async () => {
  await entry({ action: 'allow', pattern: 'alice@stranger.test' });
  await mail({ headers: 'X-AlgoMail-Status: paid\r\n' });
  await drain();
  const raw = backend.got[0]!.raw;
  assert.match(raw, /^X-AlgoMail-Gateway: gw\.corp\.test\r\nX-AlgoMail-Status: allowlist\r\nX-AlgoMail-Spam-Score: 0/);
  assert.equal(raw.match(/X-AlgoMail-Status/g)!.length, 1, 'a forged status is removed');
  const { zone } = await import('./world.js');
  zone['TXT gw1._domainkey.gw.corp.test'] = [ours.dns];
  const r = await authenticate(Buffer.from(raw, 'latin1'), { ip: '203.0.113.5', helo: 'gw.corp.test', sender: 'alice@stranger.test', mta: 'backend', resolver, disableBimi: true } as any);
  assert.equal(r.arc && r.arc.status.result, 'pass');
  assert.equal(r.dkim.results[0]!.status.result, 'pass');
});
test('payment with the wallet: both transfers are built, checked, broadcast and booked', async () => {
  const { m } = await mail();
  const token = signId('pay', m.id);
  const { body: page } = await call('GET', `/api/public/pay/${token}`);
  const option = page.options[0].id;
  const built = (await call('POST', `/api/public/pay/${token}/build`, { optionId: option, sender: payer.addr.toString() })).body;
  const txns = built.txns.map((t: string) => algosdk.decodeUnsignedTransaction(Buffer.from(t, 'base64')));
  assert.equal(txns.length, 2);
  assert.equal(txns.reduce((n: bigint, t: algosdk.Transaction) => n + t.fee, 0n), 3000n);
  const signed = txns.map((t: algosdk.Transaction) => Buffer.from(t.signTxn(payer.sk)).toString('base64'));
  assert.equal((await call('POST', `/api/public/pay/${token}/submit`, { optionId: option, signed: [signed[0]] })).status, 400, 'the fee cannot be left out');
  assert.equal((await call('POST', `/api/public/pay/${token}/submit`, { optionId: option, signed: [signed[1], signed[0]] })).status, 400);
  txns.forEach((t: algosdk.Transaction, i: number) => chain.confirmed.set(t.txID(), Buffer.from(signed[i], 'base64')));
  assert.equal((await call('POST', `/api/public/pay/${token}/submit`, { optionId: option, signed })).body.outcome, 'released');
  assert.equal((await get(m.id)).release_reason, 'paid');
  assert.equal((await call('POST', `/api/public/pay/${token}/submit`, { optionId: option, signed })).status, 409);
});
test('partial payments add up; wrong assets and wrong receivers do not count', async () => {
  const { m } = await mail();
  await call('GET', `/api/public/pay/${signId('pay', m.id)}`);
  putOnChain({ note: `algomail-fee:${m.id}`, amount: 100_000, asset: '0', receiver: SERVICE_FEE.address });
  putOnChain({ note: `algomail:${m.id}`, amount: 9_000_000, asset: '999' });
  putOnChain({ note: `algomail:${m.id}`, amount: 9_000_000, receiver: payer.addr.toString() });
  putOnChain({ note: `algomail:${m.id}`, amount: 20_000 });
  await watchPayments();
  assert.equal((await get(m.id)).status, 'held');
  putOnChain({ note: `algomail:${m.id}`, amount: 30_000 });
  await watchPayments();
  assert.equal((await get(m.id)).status, 'released');
});
test('a payment that arrives after expiry still delivers', async () => {
  const { m } = await mail();
  await call('GET', `/api/public/pay/${signId('pay', m.id)}`);
  await pool.query(`UPDATE messages SET expires_at = now() - interval '1 hour' WHERE id = $1`, [m.id]);
  await cleanup(pool, await getSettings(pool));
  assert.equal((await get(m.id)).status, 'expired');
  payBoth(m.id); await watchPayments();
  assert.equal((await get(m.id)).status, 'released');
});

// ---- Lists and precedence ----------------------------------------------------------------------------------------
const verdict = async (from = 'alice@stranger.test', o: MailOptions = {}) => { const { m } = await mail({ from, ...o }); return m.status === 'released' ? m.release_reason : m.status; };
test('precedence: locked, then user, then domain, then organization', async () => {
  const bob = { domainId: corp, mailboxId: await box('bob') };
  await entry({ action: 'allow', pattern: 'stranger.test' });
  assert.equal(await verdict(), 'allowlist');
  await entry({ action: 'block', pattern: 'stranger.test', domainId: corp });
  assert.equal(await verdict(), 'blocked', 'domain beats organization');
  assert.equal(await verdict(undefined, { to: 'x@sister.test' }), 'allowlist', 'the other domain is not affected');
  await entry({ action: 'allow', pattern: 'alice@stranger.test', ...bob });
  assert.equal(await verdict(), 'allowlist', 'user beats domain');
  assert.equal(await verdict(undefined, { to: 'carol@corp.test' }), 'blocked', 'only for that user');
  await entry({ action: 'block', pattern: 'stranger.test', locked: true });
  assert.equal(await verdict(), 'blocked', 'locked beats user');
});
test('precedence inside one level: exact address, pattern, longest domain; block wins a tie', async () => {
  await entry({ action: 'block', pattern: '*.test' });
  assert.equal(await verdict(), 'blocked');
  await entry({ action: 'allow', pattern: 'alice@stranger.test' });
  assert.equal(await verdict(), 'allowlist');
  await pool.query('DELETE FROM list_entries');
  await entry({ action: 'allow', pattern: '*.stranger.test' });
  await entry({ action: 'block', pattern: '*.eu.stranger.test' });
  assert.equal(await verdict(), 'allowlist', 'the entry covers the domain itself');
  assert.equal(await verdict('a@mail.eu.stranger.test', { sign: 'stranger.test' }), 'blocked');
  assert.equal(await verdict('a@evilstranger.test', { sign: false }), 'held', 'a similar ending is not a subdomain');
  await pool.query('DELETE FROM list_entries');
  await entry({ action: 'allow', pattern: 'al*@stranger.test' }); await entry({ action: 'block', pattern: '*ce@stranger.test' });
  assert.equal(await verdict(), 'blocked');
});
test('an allowed sender must be proven; a blocked one need not be, and is told so', async () => {
  await entry({ action: 'allow', pattern: 'stranger.test' });
  const { m } = await mail({ sign: false });
  assert.equal(m.status, 'held'); assert.match(m.reason, /could not be verified/); assert.equal(m.challenge, 'sender not verified');
  await entry({ action: 'allow', pattern: 'stranger.test', allowUnauthenticated: true });
  assert.equal(await verdict(undefined, { sign: false }), 'allowlist');
  await entry({ action: 'block', pattern: 'bulk.test' });
  const refused = await mail({ sign: false, env: 'x@bulk.test' });
  assert.match(refused.answer, /^550 5\.7\.1/); assert.equal(refused.m.status, 'blocked', 'the envelope sender counts for blocking');
});
test('plus addresses follow the rules of the mailbox and are relayed as written', async () => {
  await entry({ action: 'allow', pattern: 'stranger.test', domainId: corp, mailboxId: await box('bob') });
  assert.equal(await verdict(undefined, { to: 'bob+news@corp.test' }), 'allowlist');
  await drain();
  assert.equal(backend.got[0]!.to, 'bob+news@corp.test');
});
test('allowing a sender in the admin API releases what is already held', async () => {
  const { m } = await mail();
  assert.deepEqual((await call('POST', '/api/admin/lists', { action: 'allow', pattern: '*@stranger.test' }, admin)).body.released >= 1, true);
  assert.equal((await get(m.id)).release_reason, 'allowlist');
  const t = await call('POST', '/api/admin/lists/test', { sender: 'z@stranger.test', recipient: 'bob@corp.test' }, admin);
  assert.equal(t.body.action, 'allow'); assert.equal(t.body.entry.level, 'organization');
  const own = await call('POST', '/api/admin/lists', { action: 'block', pattern: 'x.test', mailbox: 'Fresh@corp.test' }, admin);
  assert.ok(own.body.entry.mailbox_id); assert.equal(own.body.entry.domain_id, corp);
  assert.equal((await call('POST', '/api/admin/lists', { action: 'block', pattern: 'x.test', mailbox: 'a@nowhere.test' }, admin)).status, 404);
  const imported = await call('POST', '/api/admin/lists/import', { action: 'block', text: '# spam\nbad.test, sells pills\n*\n*@*.click\n' }, admin);
  assert.equal(imported.body.added, 2); assert.deepEqual(imported.body.refused, ['*']);
});

// ---- Free answers -------------------------------------------------------------------------------------------------
const learn = async (raw: string, from = 'bob@corp.test') => deliver(Buffer.from(raw), from, `learn+${await learnToken(pool)}@gw.corp.test`);
test('a copy of outgoing mail makes the recipients correspondents', async () => {
  const copy = 'From: Bob <bob@corp.test>\r\nTo: Alice <alice@stranger.test>, carol@corp.test\r\nCc: dan@friend.test\r\nMessage-ID: <out1@corp.test>\r\nSubject: x\r\n\r\nhi\r\n';
  assert.match(await learn(copy), /^250/);
  assert.deepEqual((await rows(pool, 'SELECT address FROM correspondents ORDER BY address')).map((r) => r.address), ['alice@stranger.test', 'dan@friend.test']);
  assert.equal(await verdict(undefined, { to: 'carol@corp.test' }), 'correspondent');
  assert.equal(await verdict(undefined, { sign: false }), 'held', 'forging a correspondent does not help');
  await entry({ action: 'block', pattern: 'alice@stranger.test' });
  assert.equal(await verdict(), 'blocked', 'block entries are stronger');
});
test('learning per user, from a journal report, and never from an automatic answer', async () => {
  await set({ learn_scope: 'user' });
  await learn('From: Microsoft Outlook <x@corp.test>\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nSender: bob@corp.test\r\nSubject: x\r\nMessage-Id: <j1@corp.test>\r\nTo: alice@stranger.test\r\nBcc: hidden@friend.test\r\n\r\n--b\r\nContent-Type: message/rfc822\r\n\r\nFrom: bob@corp.test\r\nTo: alice@stranger.test\r\nMessage-ID: <j1@corp.test>\r\nSubject: x\r\n\r\nhi\r\n--b--\r\n');
  assert.deepEqual((await rows(pool, 'SELECT address FROM correspondents ORDER BY address')).map((r) => r.address), ['alice@stranger.test', 'hidden@friend.test']);
  assert.equal(await verdict(), 'correspondent');
  assert.equal(await verdict(undefined, { to: 'carol@corp.test' }), 'held');
  await learn('From: bob@corp.test\r\nTo: spammer@bulk.test\r\nAuto-Submitted: auto-replied\r\nSubject: Out of office\r\n\r\nhi\r\n');
  await learn('From: eve@evil.test\r\nTo: friend@evil.test\r\nSubject: x\r\n\r\nhi\r\n', 'eve@evil.test');
  assert.equal((await rows(pool, `SELECT 1 FROM correspondents WHERE address LIKE '%bulk.test' OR address LIKE '%evil.test'`)).length, 0);
});
test('answers to our mail are free from any verified address, bounces included; another gateway’s challenge too', async () => {
  await learn('From: bob@corp.test\r\nTo: info@other.test\r\nMessage-ID: <q9@corp.test>\r\nSubject: x\r\n\r\nhi\r\n');
  assert.equal(await verdict('alice@stranger.test', { headers: 'In-Reply-To: <q9@corp.test>\r\n' }), 'reply');
  assert.equal(await verdict('alice@stranger.test', { sign: false, headers: 'In-Reply-To: <q9@corp.test>\r\n' }), 'held');
  const challenge = 'Auto-Submitted: auto-replied\r\nX-AlgoMail-Challenge: 1\r\nPrecedence: bulk\r\n';
  assert.equal(await verdict('postage@gw.other.test', { headers: `${challenge}In-Reply-To: <q9@corp.test>\r\n` }), 'reply');
  const { m: stray } = await mail({ from: 'postage@gw.other.test', headers: challenge });
  assert.equal(stray.status, 'held'); assert.equal(stray.postage_usdc, null, 'a payment request is never asked to pay');
  assert.deepEqual((await call('GET', `/api/public/pay/${signId('pay', stray.id)}`)).body.options, []);
  await deliver(Buffer.from('From: MAILER-DAEMON@other.test\r\nSubject: Undelivered\r\nContent-Type: multipart/report; boundary=b\r\n\r\n--b\r\nContent-Type: message/delivery-status\r\n\r\nAction: failed\r\n\r\n--b\r\nContent-Type: message/rfc822-headers\r\n\r\nMessage-ID: <q9@corp.test>\r\n\r\n--b--\r\n'), '', 'bob@corp.test');
  assert.equal((await last())!.release_reason, 'reply');
});
test('verified mail from the own domain passes, forged mail from it is refused', async () => {
  assert.equal(await verdict('news@corp.test'), 'own-domain');
  const { answer, m } = await mail({ from: 'ceo@corp.test', sign: false, subject: 'Urgent', env: 'x@evil.test', body: 'verify your wallet http://1.2.3.4/x' });
  assert.match(answer, /^550/); assert.equal(m.status, 'blocked');
});

// ---- Checks, modes, limits --------------------------------------------------------------------------------------------
test('DMARC reject, spam and executables are refused during SMTP and leave a record', async () => {
  const forged = await mail({ from: 'dan@friend.test', sign: false });
  assert.match(forged.answer, /^550/); assert.match(forged.m.reason, /DMARC/);
  const exe = await mail({ headers: 'Content-Type: multipart/mixed; boundary=b\r\n', body: '--b\r\nContent-Type: application/x; name=a.exe\r\nContent-Disposition: attachment; filename=a.exe\r\n\r\nMZ\r\n--b--' });
  assert.match(exe.answer, /^550/);
  await drain();
  assert.equal(outside.got.length, 0, 'refused mail is never answered');
});
test('one refused recipient does not cost the others their mail', async () => {
  await entry({ action: 'block', pattern: 'stranger.test', domainId: corp, mailboxId: await box('carol') });
  await entry({ action: 'allow', pattern: 'stranger.test' });
  const { answer } = await mail({ to: ['bob@corp.test', 'carol@corp.test', 'x@sister.test'] });
  assert.match(answer, /^250/);
  await drain();
  assert.deepEqual(backend.got.map((g) => g.to).sort(), ['bob@corp.test', 'x@sister.test']);
  assert.equal((await rows(pool, 'SELECT DISTINCT content_id FROM messages ORDER BY 1')).length >= 1, true);
});
test('a retry of the same message is not stored twice', async () => {
  const raw = await compose({ id: 'same' });
  await Promise.all([1, 2, 3].map((i) => deliver(Buffer.concat([Buffer.from(`Received: from x; ${i}\r\n`), raw]), 'alice@stranger.test', 'bob@corp.test')));
  assert.equal((await rows(pool, `SELECT 1 FROM messages WHERE header_msgid = '<same@x>'`)).length, 1);
});
test('monitor mode delivers everything and notes what would have happened', async () => {
  await set({ mode: 'monitor' });
  const { answer, m } = await mail({ from: 'dan@friend.test', sign: false });
  assert.match(answer, /^250/); assert.equal(m.release_reason, 'monitor'); assert.match(m.reason, /Would have been blocked/);
  await mail(); await drain();
  assert.equal(backend.got.length, 2); assert.equal(outside.got.length, 0);
});
test('monitor mode adds no refusals of its own: no limits, no strict checks, no waiting for DNS', async () => {
  const s = await getSettings(pool);
  await saveSettings(pool, { ...s, smtpPerIpPerHour: 1, smtpPerSenderPerHour: 1 });
  const ask = (recipient: string) => checkRecipient({ recipient, client_address: '192.0.2.77', sender: 'news@busy.test' });
  await set({ mode: 'monitor' });
  for (let i = 0; i < 5; i++) assert.equal(await ask('bob@corp.test'), 'OK');
  backend.rule.rcpt = (a) => (a.startsWith('nobody') ? '550 5.1.1 unknown' : null);
  assert.match(await ask('nobody2@corp.test'), /^550 5\.1\.1/, 'only what the backend itself refuses');
  await set({ mode: 'enforce' });
  assert.equal(await ask('bob@corp.test'), 'strict_checks', 'mail while monitoring did not use up the limit');
  assert.match(await ask('nobody2@corp.test'), /^550/);
  assert.match(await ask('bob@corp.test'), /^450/, 'a server that guesses addresses is slowed down');
  await saveSettings(pool, s);

  const { zone } = await import('./world.js');
  const broken = createFilterServer(dkim, async (name, type) => { if (name.endsWith('flaky.test')) throw Object.assign(new Error('timeout'), { code: 'ETIMEOUT' }); return (zone[`${type} ${name}`] ?? []).map((t) => [t]); });
  await listen(broken);
  const send = async () => createTransport({ host: '127.0.0.1', port: (broken.server.address() as AddressInfo).port, secure: false, ignoreTLS: true })
    .sendMail({ envelope: { from: 'a@flaky.test', to: 'bob@corp.test' }, raw: await compose({ from: 'a@flaky.test' }) }).then((r) => r.response, (e) => String(e.response));
  assert.match(await send(), /^451 4\.7\.24/);
  await set({ mode: 'monitor' });
  assert.match(await send(), /^250/);
  assert.equal((await last())!.from_addr, 'a@flaky.test', 'and the sender is collected');
  await new Promise<void>((ok) => { broken.close(() => ok()); });
});
test('hourly limits are for strangers: known senders on the same server are never delayed', async () => {
  const s = await getSettings(pool);
  const stored = async () => (await one(pool, 'SELECT (SELECT count(*) FROM messages)::int AS messages, (SELECT count(*) FROM contents)::int AS contents'))!;
  await saveSettings(pool, { ...s, smtpPerIpPerHour: 100000, smtpPerSenderPerHour: 2 });
  const from = (name: string) => ({ from: `${name}@stranger.test`, env: 'shared@stranger.test' });
  try {
    for (let i = 0; i < 2; i++) assert.match((await mail(from('new'))).answer, /^250 .*Held/);
    const before = await stored();
    assert.match((await mail(from('new'))).answer, /^450 4\.7\.1/);
    assert.deepEqual(await stored(), before, 'nothing of the delayed mail is kept');

    await entry({ action: 'allow', pattern: 'partner@stranger.test' });
    for (let i = 0; i < 5; i++) assert.match((await mail(from('partner'))).answer, /^250 .*Accepted/);
    assert.match((await mail({ ...from('partner'), sign: false })).answer, /^450/, 'a forged sender is a stranger');
    await entry({ action: 'allow', pattern: 'new@stranger.test', mailboxId: await box('carol'), domainId: corp });
    assert.match((await mail({ ...from('new'), to: ['bob@corp.test', 'carol@corp.test'] })).answer, /^250/, 'one recipient who knows the sender is enough');
  } finally { await saveSettings(pool, s); }
});
test('statistics count only what was committed, and do not make messages wait for each other', async () => {
  const n = async () => { await flushCounts(); return Number((await one(pool, `SELECT sum(n) AS n FROM counters WHERE key = 'test'`))!.n ?? 0); };
  await assert.rejects(tx(async (c) => { count(c, 'test'); throw new Error('no'); }));
  assert.equal(await n(), 0);
  let finish!: () => void;
  const open = tx(async (c) => { count(c, 'test'); await new Promise<void>((ok) => { finish = ok; }); });
  await tx(async (c) => { await c.query(`SET LOCAL lock_timeout = '500ms'`); count(c, 'test'); count(c, 'test'); });
  assert.equal(await n(), 2);
  finish(); await open;
  assert.equal(await n(), 3);
});
test('large mail takes turns, and a lost connection gives its memory back', async () => {
  await entry({ action: 'allow', pattern: 'alice@stranger.test' });
  const body = `${'x'.repeat(76)}\r\n`.repeat(40_000);   // 3 MB
  const sent = await Promise.all(Array.from({ length: 8 }, async (_, i) => (await deliver(await compose({ body, id: `large${i}` }), 'alice@stranger.test', 'bob@corp.test'))));
  assert.ok(sent.every((a) => a.startsWith('250')), sent.join());
  assert.equal(mailMemory.inUse, 0);
  await drain();
  assert.equal(backend.got.filter((g) => g.raw.length > 3_000_000).length, 8);
  assert.equal(mailMemory.inUse, 0);

  const port = (filter.server.address() as AddressInfo).port;
  await Promise.all(Array.from({ length: 6 }, () => new Promise<void>((ok) => {   // more than fit at once, so some are cut off while they wait
    const socket = connect(port, '127.0.0.1');
    socket.on('error', () => {}); socket.on('close', () => ok());
    let step = 0;
    socket.on('data', () => {
      const line = ['EHLO x', 'MAIL FROM:<a@stranger.test>', 'RCPT TO:<bob@corp.test>', 'DATA'][step++];
      if (line) return void socket.write(`${line}\r\n`);
      socket.write(`Subject: cut\r\n\r\n${body}`);
      setTimeout(() => socket.destroy(), 300);
    });
  })));
  for (let i = 0; i < 100 && mailMemory.inUse; i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(mailMemory.inUse, 0);
  assert.match(await deliver(await compose({ body }), 'alice@stranger.test', 'bob@corp.test'), /^250/);
});
test('sender domains: who wrote in monitor mode, and allowing them before enforcing', async () => {
  await pool.query('DELETE FROM messages');
  await set({ mode: 'monitor' });
  const list = async (query = '') => (await call('GET', `/api/admin/domains/${corp}/senders${query}`, undefined, admin)).body;
  await pool.query('DELETE FROM sender_count_runs; DELETE FROM sender_counts');
  assert.equal((await list()).counted_at, null, 'nothing counted yet');
  const names = async (query = '') => (await list(query)).items.map((i: any) => i.domain);
  await mail(); await mail({ from: 'zoe@stranger.test', to: 'carol@corp.test' }); await mail({ sign: false });
  await mail({ from: 'dan@friend.test', sign: false });                                  // fails its own p=reject
  await mail({ from: 'eve@gmail.com', sign: false }); await mail({ from: 'x@mail.eu.stranger.test', sign: 'stranger.test' });
  await pool.query(`INSERT INTO correspondents (domain_id, address, source) VALUES ($1, 'pal@forwarder.test', 'sent')`, [corp]);
  await mail({ from: 'pal@forwarder.test' });
  await mail({ from: 'me@corp.test', sign: false }); await mail({ env: '', headers: 'X: y\r\n', from: 'only@sister.test', sign: false });
  await mail({ from: 'else@where.test', to: 'x@sister.test', sign: false });              // another protected domain's mail

  await countSenders();
  const all = await list();
  assert.ok(all.counted_at);
  assert.equal(all.name, 'corp.test'); assert.equal(all.mode, 'monitor');
  assert.deepEqual(all.items.map((i: any) => i.domain), ['stranger.test', 'friend.test', 'gmail.com', 'mail.eu.stranger.test', 'forwarder.test'], 'most stopped mail first, own domains left out');
  const { last_at, ...top } = all.items[0];
  assert.ok(last_at);
  assert.deepEqual(top, { sender: 'stranger.test', domain: 'stranger.test', messages: 3, senders: 2, recipients: 2, verified: 2, stopped: 3, refused: 0, examples: ['alice@stranger.test', 'zoe@stranger.test'], rule: null, public: false });
  assert.equal(all.items[1].refused, 1); assert.equal(all.items[1].verified, 0); assert.equal(all.items[2].public, true);
  assert.equal(all.items[4].stopped, 0, 'a correspondent writes for free anyway');
  assert.deepEqual(await names('?show=stopped&q=stranger'), ['stranger.test', 'mail.eu.stranger.test']);

  const at = async (domain: string) => (await list(`?show=all&of=${domain}`)).items.map((i: any) => [i.sender, i.messages, i.verified, i.rule?.value ?? null]);
  assert.deepEqual(await at('stranger.test'), [['alice@stranger.test', 2, 1, null], ['zoe@stranger.test', 1, 1, null]], 'single addresses, without those at subdomains');
  assert.equal((await list('?of=gmail.com')).items[0].public, false, 'one address there is nothing to warn about');

  // Rules for one address or one mailbox do not decide for the domain; a pattern for all addresses does.
  await entry({ action: 'allow', pattern: 'alice@stranger.test' }); await entry({ action: 'allow', pattern: 'al*@stranger.test' });
  await entry({ action: 'allow', pattern: 'stranger.test', domainId: corp, mailboxId: await box('bob') }); await entry({ action: 'allow', pattern: 'gmail.com', domainId: other });
  assert.equal((await names()).length, 5);
  assert.deepEqual((await at('stranger.test')).map((i: any) => i[3]), ['alice@stranger.test', null], 'the address beats the pattern, and zoe has no rule');
  await entry({ action: 'block', pattern: 'fri*.test' });
  assert.deepEqual((await list('?show=all&q=friend')).items[0].rule, null, 'this pattern has no @, so it covers addresses at any domain');
  await entry({ action: 'block', pattern: '*@fri*.test' });
  assert.deepEqual((await list('?show=all&q=friend')).items[0].rule, { action: 'block', value: '*@fri*.test', level: 'organization' });

  // The page saves its choice like this.
  const r = await call('POST', '/api/admin/lists/import', { domainId: corp, action: 'allow', text: '*.stranger.test, Chosen from received mail' }, admin);
  assert.equal(r.body.added, 1);
  assert.deepEqual(await names(), ['gmail.com', 'forwarder.test'], 'subdomains are covered too');
  await entry({ action: 'block', pattern: 'eu.stranger.test', domainId: corp, subdomains: true });
  assert.deepEqual((await list('?show=all&q=stranger')).items.map((i: any) => [i.domain, i.rule.action]), [['stranger.test', 'allow'], ['mail.eu.stranger.test', 'block']], 'the closest domain wins');
  // Counted again only when it is due, and then without what has become too old or has gone.
  await mail({ from: 'late@gmail.com', sign: false }); await countSenders();
  assert.equal((await list('?show=all&q=gmail')).items[0].messages, 1, 'not due yet');
  await pool.query(`UPDATE messages SET received_at = now() - interval '91 days' WHERE from_addr = 'eve@gmail.com'; DELETE FROM messages WHERE from_addr = 'pal@forwarder.test'`);
  await pool.query(`UPDATE sender_count_runs SET next_at = now() - interval '1 second'`); await countSenders();
  assert.deepEqual((await list('?show=all&q=gmail')).items[0].examples, ['late@gmail.com']);
  assert.deepEqual(await names('?show=all&q=forwarder'), []);
  await set({ mode: 'enforce' });
  assert.equal(await verdict('new@stranger.test'), 'allowlist'); assert.equal(await verdict('z@mail.eu.stranger.test', { sign: 'stranger.test' }), 'blocked');
  assert.equal((await call('GET', `/api/admin/domains/${corp}/senders`)).status, 401);
});
test('no challenge for lists, robots, bounces or unverified senders', async () => {
  for (const [why, o] of [
    ['mailing list', { headers: 'List-Id: <l.stranger.test>\r\n' }], ['automated message', { headers: 'Auto-Submitted: auto-generated\r\n' }],
    ['automated sender', { from: 'no-reply@stranger.test' }], ['sender not verified', { sign: false as const }], ['no sender to answer', { env: '' }],
  ] as [string, MailOptions][]) {
    const { m } = await mail(o);
    assert.equal(m.challenge, why); assert.equal(m.status, 'held');
  }
  await drain();
  assert.equal(outside.got.length, 0);
});
test('postage per user: off lets strangers in, custom replaces the price', async () => {
  const id = await box('sales');
  await call('PATCH', `/api/admin/mailboxes/${id}`, { postage: { postageMode: 'off' } }, admin);
  assert.equal(await verdict(undefined, { to: 'sales@corp.test' }), 'unprotected');
  await call('PATCH', `/api/admin/mailboxes/${id}`, { postage: { postageMode: 'custom', postageUsdc: '5' } }, admin);
  const { m } = await mail({ to: 'sales@corp.test' });
  const page = (await call('GET', `/api/public/pay/${signId('pay', m.id)}`)).body;
  assert.deepEqual(page.options.map((o: any) => [o.symbol, o.display]), [['USDC', '5']]);
});
test('the payment request names a contact, and mail to the contact is never held', async () => {
  const patch = (contactAddress: string, id = corp) => call('PATCH', `/api/admin/domains/${id}`, { contactAddress }, admin);
  const request = async () => { outside.got.length = 0; await mail({ to: 'bob@corp.test' }); await drain(); return outside.got[0]!.raw.replace(/=\r\n/g, ''); };
  assert.doesNotMatch(await request(), /whitelist/, 'no contact, no sentence');
  assert.equal(await verdict(undefined, { to: 'security@corp.test' }), 'held');

  assert.equal((await patch('security@elsewhere.test')).status, 400);
  assert.equal((await patch('not an address')).status, 400);
  backend.rule.rcpt = (a) => (a.startsWith('security') ? '550 5.1.1 No such user' : null);
  assert.equal((await patch('security@corp.test')).status, 400, 'a dead address must not be handed out');
  assert.equal((await one(pool, 'SELECT contact_address FROM domains WHERE id = $1', [corp]))!.contact_address, '');
  backend.rule.rcpt = undefined!;
  assert.equal((await patch(' Security@corp.test ')).body.contact_address, 'security@corp.test');

  const raw = await request();
  assert.equal(raw.match(/If you believe you received this request in error, please contact /g)!.length, 2, 'in text and HTML');
  assert.match(raw, /please contact security@corp\.test and request to be added to the whitelist\./);

  await pool.query(`UPDATE mailboxes SET postage_mode = 'custom', postage_usdc = 5 WHERE local_part = 'security'`);
  outside.got.length = backend.got.length = 0;
  const { answer, m } = await mail({ to: 'security@corp.test', subject: 'Please add me' });
  assert.match(answer, /^250 .*Accepted/); assert.equal(m.release_reason, 'unprotected');
  await drain();
  assert.equal(backend.got[0]!.to, 'security@corp.test'); assert.equal(outside.got.length, 0, 'and nobody is asked to pay');
  assert.equal(await verdict(undefined, { to: 'security+ask@corp.test' }), 'unprotected');
  assert.equal(await verdict(undefined, { to: 'security@sister.test' }), 'held', 'only that very address');

  assert.equal(await verdict(undefined, { to: 'security@corp.test', headers: 'Content-Type: multipart/mixed; boundary=b\r\n', body: '--b\r\nContent-Type: application/octet-stream; name=a.exe\r\nContent-Disposition: attachment; filename=a.exe\r\n\r\nMZ\r\n--b--' }), 'blocked', 'spam is still refused');
  await entry({ action: 'block', pattern: 'stranger.test' });
  assert.equal(await verdict(undefined, { to: 'security@corp.test' }), 'blocked', 'so are blocked senders');
  await pool.query('DELETE FROM list_entries');

  assert.equal((await patch('security@corp.test', other)).status, 200, 'domains can share one');
  await set({ contact_address: '' });
  assert.equal(await verdict(undefined, { to: 'security@corp.test' }), 'unprotected');
  await patch('security@sister.test'); await patch('', other);
  await pool.query('UPDATE domains SET active = false WHERE id = $1', [other]);
  assert.doesNotMatch(await request(), /whitelist/, 'the contact’s domain is off');
  await pool.query('UPDATE domains SET active = true WHERE id = $1', [other]);
  await patch('');
});
test('postmaster is always open, for the domains and the gateway itself', async () => {
  assert.equal(await verdict(undefined, { to: 'postmaster@corp.test' }), 'role-address');
  assert.match(await checkRecipient({ recipient: 'postmaster@gw.corp.test' }), /^550/);
  await call('PUT', '/api/admin/settings', { postmasterAddress: 'bob@corp.test' }, admin);
  assert.equal(await checkRecipient({ recipient: 'postmaster@gw.corp.test' }), 'strict_checks');
  const { m } = await mail({ to: 'abuse@gw.corp.test' });
  assert.equal(m.release_reason, 'role-address'); assert.equal(m.rcpt_addr, 'bob@corp.test');
});
test('mail that the backend sends back is stopped', async () => {
  await entry({ action: 'allow', pattern: 'stranger.test' });
  const { answer, m } = await mail({ headers: 'X-AlgoMail-Gateway: gw.corp.test\r\n' });
  assert.match(answer, /^550/); assert.match(m.reason, /loop/);
});
test('ARC of a forwarder counts only when every seal is from a trusted one', async () => {
  const { zone } = await import('./world.js');
  zone['TXT origin.test'] = ['v=spf1 ip4:192.0.2.1 -all']; zone['TXT _dmarc.origin.test'] = ['v=DMARC1; p=none'];
  const original = await compose({ from: 'ann@origin.test', sign: false });
  const sealed = await authenticate(original, { ip: '192.0.2.1', helo: 'x', sender: 'ann@origin.test', mta: 'forwarder.test', resolver, disableBimi: true, seal: { signingDomain: 'forwarder.test', selector: 's1', privateKey: theirs.pem } } as any);
  // The forwarder's address fails SPF of origin.test, and there is no DKIM: only the seal tells that it was fine.
  const forwarded = Buffer.concat([Buffer.from(sealed.headers), original]);
  const send = async () => { await deliver(forwarded, 'list@forwarder.test', 'bob@corp.test'); return (await last())!; };
  const before = await send();
  assert.equal(before.auth.arc, 'pass'); assert.equal(before.auth_ok, false);
  await pool.query('DELETE FROM messages');
  await call('PUT', '/api/admin/settings', { trustedArcSealers: ['forwarder.test'] }, admin);
  const m = await send();
  assert.equal(m.auth.arc, 'pass');
  assert.equal(m.auth.by, 'arc'); assert.equal(m.auth_ok, true);
});

// ---- Recipients and backends --------------------------------------------------------------------------------------------
test('unknown recipients are refused at RCPT; an unreachable backend only delays', async () => {
  backend.rule.rcpt = (a) => (a.startsWith('nobody') ? '550 5.1.10 Recipient not found' : null);
  assert.equal(await checkRecipient({ recipient: 'bob@corp.test' }), 'strict_checks');
  assert.match(await checkRecipient({ recipient: 'nobody@corp.test' }), /^550 5\.1\.1/);
  assert.match(await checkRecipient({ recipient: 'x@elsewhere.test' }), /^554 5\.7\.1 Relay access denied/);
  assert.match(await checkRecipient({ recipient: 'postage@gw.corp.test' }), /^550/);
  assert.match(await checkRecipient({ recipient: `learn+${'0'.repeat(24)}@gw.corp.test` }), /^550/);
  backend.rule.rcpt = () => '550 5.7.64 TenantAttribution; Relay Access Denied';
  assert.match(await checkRecipient({ recipient: 'new@corp.test' }), /^451/, 'a broken connector must not look like a missing user');
  await pool.query(`UPDATE recipient_checks SET checked_at = now() - interval '2 days'`);
  await set({ backend_port: 1 });
  assert.equal(await checkRecipient({ recipient: 'bob@corp.test' }), 'strict_checks', 'known before');
  assert.match(await checkRecipient({ recipient: 'other@corp.test' }), /^451/);
  await set({ backend_port: backend.port(), recipient_check: 'list' });
  assert.match(await checkRecipient({ recipient: 'other@corp.test' }), /^550/);
  await call('POST', '/api/admin/mailboxes', { addresses: ['Other@corp.test', 'x@nowhere.test'] }, admin);
  assert.equal(await checkRecipient({ recipient: 'other+tag@corp.test' }), 'strict_checks');
});
test('a backend that is down or misconfigured keeps the mail queued, and it arrives later', async () => {
  await entry({ action: 'allow', pattern: 'stranger.test' });
  backend.rule.rcpt = () => '550 5.7.51 TenantInboundAttribution; There is a partner connector configured';
  const { m } = await mail();
  for (let i = 0; i < 4; i++) { await due(); await drain(); }
  let job = (await one(pool, `SELECT * FROM outbox WHERE message_id = $1`, [m.id]))!;
  assert.equal(job.status, 'queued'); assert.equal(job.attempts, 4); assert.ok(job.next_attempt_at > new Date());
  const overview = (await call('GET', '/api/admin/overview', undefined, admin)).body;
  assert.ok(overview.problems.some((p: any) => /corp\.test cannot be handed to the backend.*Tenant/.test(p.text)));
  backend.rule.rcpt = undefined!;
  await call('POST', `/api/admin/messages/${m.id}/retry`, {}, admin); await drain();
  job = (await one(pool, `SELECT * FROM outbox WHERE message_id = $1`, [m.id]))!;
  assert.equal(job.status, 'sent'); assert.equal(backend.got.length, 1);
});
test('a message that the backend refuses for good is kept, and the verified sender is told once', async () => {
  await entry({ action: 'allow', pattern: 'stranger.test' });
  backend.rule.data = () => '554 5.6.0 Invalid message content';
  const { m } = await mail(); await drain();
  assert.equal((await one(pool, `SELECT status FROM outbox WHERE message_id = $1 AND kind = 'relay'`, [m.id]))!.status, 'failed');
  assert.equal(outside.got.length, 1); assert.match(outside.got[0]!.raw, /Subject: Not delivered/);
  await pool.query(`UPDATE messages SET released_at = now() - interval '30 days' WHERE id = $1`, [m.id]);
  await cleanup(pool, await getSettings(pool));
  assert.ok((await get(m.id)).content_id, 'undelivered content is not thrown away');
  backend.rule.data = undefined!;
  await call('POST', `/api/admin/messages/${m.id}/retry`, {}, admin); await drain();
  assert.equal(backend.got.length, 1);
});
test('cleanup: in steps, each kind of mail at its time', async () => {
  const s = await getSettings(pool);
  const N = 1200;   // more than the first step
  await pool.query('DELETE FROM contents c WHERE NOT EXISTS (SELECT 1 FROM messages WHERE content_id = c.id)');
  const add = async (subject: string, columns: string, values: string, sent = '') => {
    await pool.query(`WITH c AS (INSERT INTO contents (raw, created_at) SELECT 'x', now() - interval '2 hours' FROM generate_series(1, ${N}) RETURNING id),
      m AS (INSERT INTO messages (domain_id, content_id, source, rcpt_addr, rcpt_base, size, subject, ${columns}) SELECT '${corp}', id, 'smtp', 'bob@corp.test', 'bob@corp.test', 1, '${subject}', ${values} FROM c RETURNING id)
      INSERT INTO outbox (message_id, kind, rcpt, status) SELECT id, 'relay', 'bob@corp.test', '${sent}' FROM m WHERE '${sent}' <> ''`);
  };
  await add('waiting', 'status, expires_at', `'held', now() + interval '1 day'`);
  await add('due', 'status, expires_at', `'held', now() - interval '1 hour'`);
  await add('ended', 'status, expires_at', `'expired', now() - interval '8 days'`);
  await add('deleted', 'status, expires_at', `'deleted', now() + interval '1 day'`);
  await add('fresh', 'status, released_at', `'released', now()`, 'sent');
  await add('relayed', 'status, released_at', `'released', now() - interval '${s.releasedDays + 1} days'`, 'sent');
  await add('stuck', 'status, released_at', `'released', now() - interval '${s.releasedDays + 1} days'`, 'queued');
  await add('ancient', 'status, released_at, received_at', `'released', now() - interval '4000 days', now() - interval '4000 days'`, 'sent');
  await pool.query(`INSERT INTO contents (raw, created_at) SELECT 'x', now() - interval '3 hours' FROM generate_series(1, ${N}); INSERT INTO contents (raw) VALUES ('just arriving');
    INSERT INTO contents (raw, created_at) SELECT convert_to(repeat('x', 30000000), 'UTF8'), now() - interval '4 hours' FROM generate_series(1, 6)`);   // more than one step by size
  // Somebody pays for one of them at this moment: it is left alone.
  const payer = await pool.connect();
  const paid = (await one(pool, `SELECT id FROM messages WHERE subject = 'ended' LIMIT 1`))!.id;
  const slow: string[] = [];
  const q = { query: async (sql: string, params: unknown[]) => {   // the database gives up on large steps
    if (Number(params?.at(-1)) > 1000) { slow.push(sql); throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }); }
    return pool.query(sql, params);
  } } as unknown as typeof pool;
  try {
    await payer.query('BEGIN');
    await releaseMessage(payer, paid, 'paid');
    await cleanup(q, s);
    await payer.query('COMMIT');
  } finally { payer.release(); }
  assert.ok(slow.length);
  const left = Object.fromEntries((await pool.query(`SELECT subject, string_agg(DISTINCT status, ',') AS status, count(*)::int AS n, count(content_id)::int AS contents FROM messages WHERE subject = ANY($1) GROUP BY 1`,
    [['waiting', 'due', 'ended', 'deleted', 'fresh', 'relayed', 'stuck', 'ancient']])).rows.map((r) => [r.subject, [r.status, r.n, r.contents]]));
  assert.deepEqual(left, { waiting: ['held', N, N], due: ['expired', N, N], ended: ['expired,released', N, 1], deleted: ['deleted', N, 0], fresh: ['released', N, N], relayed: ['released', N, 0], stuck: ['released', N, N] });
  assert.equal((await one(pool, `SELECT count(*)::int AS n FROM contents c WHERE NOT EXISTS (SELECT 1 FROM messages WHERE content_id = c.id)`))!.n, 1, 'only the content that is just arriving');
  await pool.query(`DELETE FROM messages WHERE subject = ANY($1)`, [['waiting', 'due', 'ended', 'deleted', 'fresh', 'relayed', 'stuck']]);
  await pool.query('DELETE FROM contents c WHERE NOT EXISTS (SELECT 1 FROM messages WHERE content_id = c.id)');
});
test('a second smart host takes over when the first is unreachable', async () => {
  await entry({ action: 'allow', pattern: 'stranger.test' });
  await set({ backend_hosts: ['127.0.0.2', '127.0.0.1'] });
  await mail(); await drain();
  assert.equal(backend.got.length, 1);
  await set({ backend_hosts: ['127.0.0.1'] });
});
test('certificate checks are enforced in "verify" mode', async () => {
  await entry({ action: 'allow', pattern: 'stranger.test' });
  await set({ backend_tls: 'verify' });
  await mail(); await drain();
  assert.equal(backend.got.length, 0);
  const t = await call('POST', `/api/admin/domains/${corp}/test`, {}, admin);
  assert.equal(t.body.ok, false); assert.match(t.body.text, /certificate/i);
  await set({ backend_tls: 'require' });
  const u = await call('POST', `/api/admin/domains/${corp}/test`, { recipient: 'bob@corp.test' }, admin);
  assert.equal(u.body.ok, true); assert.match(u.body.tls, /TLS/);
});
test('a bounced challenge is noted', async () => {
  const { m } = await mail(); await drain();
  const job = (await one(pool, `SELECT id FROM outbox WHERE message_id = $1`, [m.id]))!;
  const to = bounceAddress(job.id);
  assert.equal(outside.got[0]!.from, to); assert.equal(await checkRecipient({ recipient: to }), 'OK');
  await deliver(Buffer.from('From: MAILER-DAEMON@x.test\r\n\r\nAction: failed\r\nDiagnostic-Code: smtp; 550 no such user\r\n'), '', to);
  assert.equal((await one(pool, `SELECT status FROM outbox WHERE id = $1`, [job.id]))!.status, 'bounced');
});

// ---- x402 ----------------------------------------------------------------------------------------------------------------
function signedPayment(required: any, over: { amount?: bigint } = {}) {
  const accepted = required.accepts[0];
  const txn = algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({
    sender: payer.addr, receiver: accepted.payTo, amount: over.amount ?? BigInt(accepted.amount), assetIndex: BigInt(accepted.asset), note: crypto.getRandomValues(new Uint8Array(8)),
    suggestedParams: { fee: 0, minFee: 1000, flatFee: true, firstValid: chain.round, lastValid: chain.round + 1000, genesisHash: Buffer.from('SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI=', 'base64'), genesisID: 'testnet-v1.0' },
  });
  return { txid: txn.txID(), header: encodePaymentSignatureHeader({ x402Version: 2, accepted, payload: { paymentGroup: [Buffer.from(txn.signTxn(payer.sk)).toString('base64')], paymentIndex: 0 } }) };
}
const agentMail = { to: 'bob@corp.test', reply_to: 'bot@agent.test', subject: 'Hi', text: 'From an agent' };
test('an agent sends and pays in one request, and cannot use one payment twice', async () => {
  const asked = await call('POST', '/api/x402/send', agentMail);
  assert.equal(asked.status, 402);
  const required = decodePaymentRequiredHeader(asked.headers['payment-required'] as string);
  assert.deepEqual([required.accepts[0]!.network, required.accepts[0]!.asset, required.accepts[0]!.amount, required.accepts[0]!.payTo], [NET, USDC, '50000', company]);
  const cheap = signedPayment(required, { amount: 1n });
  assert.equal((await call('POST', '/api/x402/send', agentMail, undefined, { 'payment-signature': cheap.header })).status, 402);
  const p = signedPayment(required);
  assert.equal((await call('POST', '/api/x402/send', agentMail, undefined, { 'payment-signature': p.header })).body.status, 'accepted');
  assert.equal((await call('POST', '/api/x402/send', agentMail, undefined, { 'payment-signature': p.header })).status, 200, 'a retry gets the same answer');
  assert.equal((await call('POST', '/api/x402/send', { ...agentMail, text: 'other' }, undefined, { 'payment-signature': p.header })).status, 409);
  await drain();
  assert.equal(backend.got.length, 1); assert.match(backend.got[0]!.raw, /Reply-To: bot@agent\.test/);
  await entry({ action: 'block', pattern: 'agent.test' });
  assert.equal((await call('POST', '/api/x402/send', agentMail)).status, 422);
});
test('an agent pays for a held email; a lost settlement answer is resolved on chain', async () => {
  const { m } = await mail();
  const url = `/api/x402/pay/${signId('pay', m.id)}`;
  const required = decodePaymentRequiredHeader((await call('POST', url)).headers['payment-required'] as string);
  fac.settle = () => ({ status: 200, body: { success: false, errorReason: 'invalid_signature', transaction: '', network: NET } });
  assert.equal((await call('POST', url, undefined, undefined, { 'payment-signature': signedPayment(required).header })).status, 402);
  assert.equal((await get(m.id)).status, 'held', 'a failed payment leaves the message waiting');
  fac.settle = () => 'hang';
  const p = signedPayment(required);
  assert.equal((await call('POST', url, undefined, undefined, { 'payment-signature': p.header })).status, 202);
  assert.equal((await get(m.id)).status, 'settling');
  assert.equal((await call('POST', url)).body.status, 'settling');
  putOnChain({ id: p.txid, note: '', amount: 50_000 });
  await pool.query(`UPDATE payments SET created_at = now() - interval '1 minute' WHERE txid = $1`, [p.txid]);
  await reconcileX402(); fac.settle = null;
  assert.equal((await get(m.id)).release_reason, 'paid');
});

// ---- Access --------------------------------------------------------------------------------------------------------------
async function signInUser(address: string): Promise<string> {
  await call('POST', '/api/auth/user/link', { email: address });
  let job; for (let i = 0; i < 100 && !(job = await one(pool, `SELECT data FROM outbox WHERE kind = 'login' AND rcpt = $1`, [address])); i++) await new Promise((r) => setTimeout(r, 20));
  const token = job!.data.link.split('/').pop();
  await drain();
  assert.match(backend.got.at(-1)!.raw, /Subject: Sign in/, 'the link goes to the backend, not to the internet');
  assert.equal((await one(pool, `SELECT data FROM outbox WHERE kind = 'login' AND rcpt = $1`, [address]))!.data.link, undefined);
  const r = await call('POST', `/api/auth/user/signin/${token}`, {});
  assert.equal((await call('POST', `/api/auth/user/signin/${token}`, {})).status, 404);
  return r.cookie!;
}
test('users sign in by mail and manage only their own things', async () => {
  const { m } = await mail({ headers: 'Content-Type: text/html\r\n', body: '<script>alert(1)</script><b>Hello Bob</b>' });
  const { m: forCarol } = await mail({ to: 'carol@corp.test' });
  const bob = await signInUser('bob@corp.test');
  const list = (await call('GET', '/api/me/messages', undefined, bob)).body.items;
  assert.ok(list.some((x: any) => x.id === m.id)); assert.ok(!list.some((x: any) => x.id === forCarol.id));
  assert.equal((await call('GET', `/api/me/messages/${m.id}`, undefined, bob)).body.preview.text, 'Hello Bob');
  assert.equal((await call('GET', `/api/me/messages/${forCarol.id}`, undefined, bob)).status, 404);
  assert.equal((await call('POST', `/api/me/messages/${forCarol.id}/release`, {}, bob)).status, 404);
  assert.equal((await call('GET', '/api/admin/overview', undefined, bob)).status, 401);
  assert.ok((await call('POST', `/api/me/messages/${m.id}/release`, { allow: true }, bob)).body.released >= 1);
  const { body } = await call('GET', '/api/me/lists', undefined, bob);
  assert.deepEqual(body.items.map((e: any) => [e.value, e.action, e.locked]), [['alice@stranger.test', 'allow', false]]);
  await call('POST', '/api/me/lists', { action: 'allow', pattern: 'friend.test', locked: true, allowUnauthenticated: true }, bob);
  assert.equal((await rows(pool, 'SELECT 1 FROM list_entries WHERE locked OR allow_unauthenticated')).length, 0, 'users cannot set these');
  await set({ users_can_set_postage: false });
  assert.equal((await call('PUT', '/api/me/postage', { postageMode: 'off' }, bob)).status, 403);
  await set({ users_can_set_postage: true });
  assert.equal((await call('POST', '/api/auth/user/link', { email: 'nobody@elsewhere.test' })).status, 200, 'does not tell who exists');
});
test('administrators: second factor, roles, tokens, cross-site requests', async () => {
  const login = (code = '') => call('POST', '/api/auth/admin/login', { email: 'root@corp.test', password: 'a long test password', code });
  const start = (await call('POST', '/api/auth/admin/totp/start', { current: 'a long test password' }, admin)).body;
  const step = Math.floor(Date.now() / 30_000);
  assert.equal((await call('POST', '/api/auth/admin/totp/confirm', { ticket: start.ticket, code: totpCode(start.secret, step) }, admin)).status, 200);
  assert.deepEqual((await login()).body, { needsCode: true }); assert.equal((await login()).cookie, undefined);
  assert.equal((await login(totpCode(start.secret, step))).status, 401, 'used code');
  const ok = await login(totpCode(start.secret, step + 1));
  assert.equal(ok.status, 200); assert.equal((await call('GET', '/api/auth/me', undefined, ok.cookie)).body.admin.totp, true);
  const viewer = (await call('POST', '/api/admin/tokens', { name: 'grafana', role: 'viewer' }, admin)).body.token;
  const full = (await call('POST', '/api/admin/tokens', { name: 'sync' }, admin)).body.token;
  const as = (t: string) => ({ authorization: `Bearer ${t}` });
  assert.equal((await call('GET', '/api/admin/messages', undefined, undefined, as(viewer))).status, 200);
  assert.equal((await call('GET', '/api/admin/settings', undefined, undefined, as(viewer))).body.learnAddress, null);
  assert.equal((await call('POST', '/api/admin/lists', { action: 'block', pattern: 'x.test' }, undefined, as(viewer))).status, 403);
  assert.equal((await call('POST', '/api/admin/correspondents', { domainId: corp, addresses: ['a@b.test'] }, undefined, as(full))).body.added, 1);
  assert.equal((await call('POST', '/api/admin/tokens', { name: 'evil' }, undefined, as(full))).status, 403);
  assert.equal((await call('GET', '/api/admin/messages', undefined, undefined, as('am_aaaaaaaaaaaaaaaaaaaaaaaaaaaa'))).status, 401);
  assert.equal((await call('POST', '/api/admin/lists', { action: 'block', pattern: 'x.test' }, admin, { origin: 'https://evil.test', host: 'mail.corp.test' })).status, 403);
});
test('domains through the API: the password is stored encrypted and never shown', async () => {
  const r = await call('POST', '/api/admin/domains', { name: 'New.test', backendHosts: ['new-test.mail.protection.outlook.com'], backendUser: 'u', backendPassword: 'geheim' }, admin);
  assert.equal(r.status, 200); assert.equal(r.body.mode, 'monitor'); assert.equal(r.body.backend_password, undefined); assert.equal(r.body.has_backend_password, true);
  assert.doesNotMatch((await one(pool, `SELECT backend_password FROM domains WHERE name = 'new.test'`))!.backend_password, /geheim/);
  const d = (await call('GET', `/api/admin/domains/${r.body.id}`, undefined, admin)).body;
  assert.equal(d.setup.kind, 'microsoft365'); assert.match(d.setup.scripts.prepare, /Set-AlgoMailConnector\.ps1 -Stage Prepare .*-LearnAddress 'learn\+[0-9a-f]{24}@gw\.corp\.test'/);
  assert.equal((await call('PATCH', `/api/admin/domains/${r.body.id}`, { payToAlgorand: 'nope' }, admin)).status, 400);
  assert.equal((await call('PATCH', `/api/admin/domains/${r.body.id}`, { postageUsdc: '0.10', postageAlgo: '' }, admin)).body.postage_usdc, '0.100000');
  assert.equal((await call('DELETE', `/api/admin/domains/${r.body.id}`, { confirm: 'x' }, admin)).status, 400);
  assert.equal((await call('DELETE', `/api/admin/domains/${r.body.id}`, { confirm: 'new.test' }, admin)).status, 200);
});
test('every administrator list and export answers', async () => {
  for (const path of ['overview', 'domains', 'mailboxes', 'lists', 'correspondents', 'messages?status=undelivered', 'messages?q=100%25', 'payments', 'settings', 'admins', 'tokens', 'audit', 'x402-check', `domains/${corp}/payment-check`, `domains/${corp}/senders?show=all`]) {
    assert.equal((await call('GET', `/api/admin/${path}`, undefined, admin)).status, 200, path);
  }
  const file = await call('GET', '/api/admin/payments.csv', undefined, admin);
  assert.match(file.body, /^created_at,/); assert.ok(file.body.split('\r\n').length > 3);
});

// ---- Operation -----------------------------------------------------------------------------------------------------------------
test('digest, alerts, metrics and the one-worker lock', async () => {
  await pool.query('DELETE FROM messages; UPDATE mailboxes SET digest_at = NULL');
  await mail({ sign: false, subject: '<b>Waiting</b>' });
  await sendDigests(); assert.equal((await rows(pool, `SELECT 1 FROM outbox WHERE kind = 'digest'`)).length, 0, 'not within the first hour');
  await pool.query(`UPDATE messages SET received_at = now() - interval '2 hours'`);
  await sendDigests(); await sendDigests(); await drain();
  const digests = backend.got.filter((g) => /held email for you/.test(g.raw));
  assert.equal(digests.length, 1); assert.equal(digests[0]!.to, 'bob@corp.test'); assert.match(digests[0]!.raw, /&lt;b&gt;Waiting/);

  const s = await getSettings(pool);
  await saveSettings(pool, { ...s, postmasterAddress: '', alertWebhookUrl: s.indexerUrl + '/hook' });
  await alert(); await alert();
  assert.equal(hooks.length, 1); assert.match(hooks[0].text, /\[firing\].*postmaster/);
  await saveSettings(pool, { ...s, postmasterAddress: 'bob@corp.test', alertWebhookUrl: s.indexerUrl + '/hook' });
  await alert(); assert.ok(hooks[1].events.some((e: any) => e.status === 'resolved' && e.key === 'postmaster'));
  assert.match(await renderMetrics(), /algomail_messages\{status="held"\} 1\n/);

  let ran = 0;
  await Promise.all([1, 2, 3].map(() => alone('x', async () => { ran++; await new Promise((r) => setTimeout(r, 100)); })));
  assert.equal(ran, 1);
});
test('if storing fails, the sender is asked to try again and nothing is left behind', async () => {
  await pool.query('ALTER TABLE messages RENAME TO messages_gone');
  const n = (await one(pool, 'SELECT count(*)::int AS n FROM contents'))!.n;
  const raw = await compose({});
  const answer = await deliver(raw, 'alice@stranger.test', 'bob@corp.test');
  await pool.query('ALTER TABLE messages_gone RENAME TO messages');
  assert.match(answer, /^451/);
  assert.equal((await one(pool, 'SELECT count(*)::int AS n FROM contents'))!.n, n);
  assert.match(await deliver(raw, 'alice@stranger.test', 'bob@corp.test'), /^250/);
});
test('the audit log cannot be changed', async () => {
  await assert.rejects(pool.query('DELETE FROM audit_log'), /append-only/);
});
