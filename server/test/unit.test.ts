import './env.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseAddress, HOST } from '../src/address.js';
import { bounceAddress, checkPassword, checkTotp, decrypt, encrypt, hashPassword, readBounceAddress, readSignedId, signId, totpCode } from '../src/crypto.js';
import { isPermanent } from '../src/backend.js';
import { postageFor } from '../src/domains.js';
import { parsePattern } from '../src/lists.js';
import { answeredIds } from '../src/messages.js';
import { buildRelay, clean, compose, dropForged, parseMail, plainText } from '../src/mime.js';
import { messageIdFromNote, sameNetwork } from '../src/algorand.js';
import { formatAtomic, offers, toScaled } from '../src/pricing.js';
import { settingsSchema } from '../src/settings.js';
import { scoreMail } from '../src/spam.js';
import { ByteBudget } from '../src/memory.js';
import { HourlyLimit } from '../src/policy.js';

test('amounts are exact and round up', () => {
  assert.equal(toScaled('0.05', 6), 50_000n);
  assert.equal(toScaled('0.0000001', 6), 1n);
  assert.throws(() => toScaled('-1', 6));
  assert.equal(formatAtomic(50_000n, 6), '0.05');
  assert.equal(formatAtomic(12_000_000n, 6), '12');
  const s = settingsSchema.parse({});
  assert.deepEqual(offers(s, { usdc: '0.050000', algo: null }).map((o) => [o.symbol, o.amount]), [['USDC', 50_000n]]);
  assert.deepEqual(offers(s, { usdc: null, algo: null }), []);
});
test("a user's own postage replaces the domain's as a whole", () => {
  const d = { postage_usdc: '0.05', postage_algo: '0.3' };
  assert.deepEqual(postageFor(d, null), { usdc: '0.05', algo: '0.3' });
  assert.deepEqual(postageFor(d, { postage_mode: 'custom', postage_usdc: '5', postage_algo: null }), { usdc: '5', algo: null });
});
test('list patterns', () => {
  const p = (t: string) => { const x = parsePattern(t); return x && [x.kind, x.value, x.subdomains, x.like]; };
  assert.deepEqual(p('Bob@Example.com'), ['address', 'bob@example.com', false, null]);
  assert.deepEqual(p('example.com'), ['domain', 'example.com', false, null]);
  assert.deepEqual(p('@example.com'), ['domain', 'example.com', false, null]);
  assert.deepEqual(p('*@example.com'), ['domain', 'example.com', false, null]);
  assert.deepEqual(p('*.example.com'), ['domain', 'example.com', true, null]);
  assert.deepEqual(p('*.xyz'), ['pattern', '*@*.xyz', false, '%@%.xyz']);
  assert.deepEqual(p('billing-*@vendor.com'), ['pattern', 'billing-*@vendor.com', false, 'billing-%@vendor.com']);
  assert.deepEqual(p('a_b?@vendor.com'), ['pattern', 'a_b?@vendor.com', false, 'a\\_b_@vendor.com']);
  for (const bad of ['', '*', '*@*', '**', '*.*', '%', 'com', '.xyz', 'a@b@c*', 'a b*@x.com', "x'*"]) assert.equal(p(bad), bad === "x'*" ? null : null, bad);
});
test('addresses that could smuggle headers or recipients are refused', () => {
  assert.equal(parseAddress(' Alice@Example.COM ')?.address, 'alice@example.com');
  for (const bad of ['a@b', 'a b@example.com', 'a@example.com\r\nBcc: x@y.com', 'a,b@example.com', '<a@example.com>', '@example.com', 'a..b@example.com']) assert.equal(parseAddress(bad), null, bad);
  for (const good of ['contoso-com.mail.protection.outlook.com', '10.0.0.5', '[10.0.0.5]', 'exchange']) assert.ok(HOST.test(good), good);
  for (const bad of ['', 'a b', 'http://x.com', 'x.com:25', '-x.com']) assert.ok(!HOST.test(bad), bad);
});
test('link tokens and bounce addresses cannot be forged', () => {
  const id = crypto.randomUUID();
  assert.equal(readSignedId('pay', signId('pay', id)), id);
  assert.equal(readSignedId('pay', `${signId('pay', id).slice(0, -2)}AA`), null);
  const local = bounceAddress(id).split('@')[0]!;
  assert.ok(local.length <= 64);
  assert.equal(readBounceAddress(local.toUpperCase()), id);
  assert.equal(readBounceAddress(`bounce+${id.replaceAll('-', '')}${'0'.repeat(16)}`), null);
});
test('passwords, stored secrets and one-time codes', async () => {
  const hash = await hashPassword('correct horse battery');
  assert.equal(await checkPassword('correct horse battery', hash), true);
  assert.equal(await checkPassword('wrong', hash), false);
  assert.equal(await checkPassword('', null), false);
  assert.equal(decrypt(encrypt('pässword')), 'pässword');
  assert.throws(() => decrypt(`${encrypt('x').slice(0, -4)}AAAA`));
  // RFC 6238, appendix B, cut to 6 digits.
  const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  assert.equal(totpCode(secret, Math.floor(59 / 30)), '287082');
  assert.equal(totpCode(secret, Math.floor(1111111109 / 30)), '081804');
  assert.equal(checkTotp(secret, '287082', 0, 59_000), 1);
  assert.equal(checkTotp(secret, '287082', 1, 59_000), null, 'a code works once');
});
test('payment notes and network ids', () => {
  const id = crypto.randomUUID();
  assert.equal(messageIdFromNote(`algomail:${id}`), id);
  assert.equal(messageIdFromNote(`algomail:${id} `), null);
  assert.ok(sameNetwork('algorand:wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8=', 'algorand:wGHE2Pwdvd7S12BL5FaOP20EGYesN73k'));
});
test('spam rules', () => {
  const base = { subject: 'Lunch', text: 'Shall we meet?', html: '', fromAddr: 'a@example.com', fromName: 'A', replyTo: '', attachments: [] };
  assert.equal(scoreMail(base, { ok: true, spf: 'pass', dmarc: 'pass' }).score, 0);
  assert.ok(scoreMail({ ...base, attachments: [{ name: 'invoice.pdf.exe', type: 'x', size: 1 }] }).score >= 8);
  assert.ok(scoreMail({ ...base, fromAddr: 'ceo@corp.test' }, { ok: false, spf: 'fail', dmarc: 'fail' }, ['corp.test']).score >= 8);
});
test('only refusals of the message itself are permanent', () => {
  const no = (response: string, command = 'RCPT TO', responseCode = 550) => isPermanent({ response, command, responseCode });
  assert.equal(no('550 5.1.10 RESOLVER.ADR.RecipientNotFound'), true);
  assert.equal(no('550 5.7.64 TenantAttribution; Relay Access Denied'), false);
  assert.equal(no('550 5.7.51 TenantInboundAttribution; There is a partner connector configured'), false);
  assert.equal(no('550 5.7.606 Access denied, banned sending IP'), false);
  assert.equal(no('530 5.7.0 Must issue a STARTTLS command first', 'MAIL FROM', 530), false);
  assert.equal(no('421 try later', 'DATA', 421), false);
  assert.equal(no('554 5.6.0 Invalid content', 'DATA', 554), true);
});
test('hourly limit resets with the window', () => {
  const l = new HourlyLimit();
  assert.deepEqual([1, 2, 3].map(() => l.over('k', 2, 0)), [false, false, true]);
  assert.equal(l.over('k', 2, 3600_000), false);
  assert.equal(l.over('k', 2, 3600_000, 50), false, 'more than the whole limit at once still passes, or it never could');
  assert.equal(l.over('k', 2, 3600_000), true);
});
test('memory for large mail: in order, never above the budget, and nothing is lost when somebody gives up', async () => {
  const b = new ByteBudget(100);
  const first = (await b.take(60, 1000))!;
  const order: string[] = [];
  const big = b.take(80, 30).then((l) => { order.push('big'); return l; });
  const small = b.take(30, 1000).then((l) => { order.push('small'); return l!; });
  assert.equal(b.inUse, 60, 'the small one does not overtake');
  assert.equal(await big, null, 'waited too long');
  const second = await small;
  assert.deepEqual(order, ['big', 'small']); assert.equal(b.inUse, 90);
  first.shrink(10); first.shrink(50); assert.equal(b.inUse, 40, 'a share never grows again');
  first.release(); first.release(); second.release(); assert.equal(b.inUse, 0);
  (await b.take(5000, 1000))!.release();
  assert.equal(b.inUse, 0, 'a message larger than the budget goes alone');
});
test('forged verdicts are removed and the rest of the message stays byte for byte', () => {
  const kept = 'Subject: a\r\n b\r\nAuthentication-Results: other.test; spf=pass\r\nDKIM-Signature: v=1;\r\n\tb=x\r\n\r\nBody \xe9\r\n';
  const raw = Buffer.from(`X-AlgoMail-Status: paid\r\nAuthentication-Results: gw.corp.test;\r\n dmarc=pass\r\n${kept}`, 'latin1');
  assert.equal(dropForged(raw).toString('latin1'), kept);
  const clean = Buffer.from(kept, 'latin1');
  assert.equal(dropForged(clean), clean);
  assert.ok(buildRelay(clean, { authHeaders: 'A: b\r\n', status: 'paid', score: '0' }).toString('latin1').endsWith(`A: b\r\n${kept}`));
});
test('composed mail keeps hostile input inside its header', async () => {
  const raw = await compose({ from: { name: clean('Eve\r\nBcc: all@example.com', 100), address: 'agent@gw.corp.test' }, to: 'bob@example.com', subject: 'Hi\r\nX-Evil: 1', text: 'body' });
  assert.doesNotMatch(raw.toString(), /^(Bcc|X-Evil):/im);
});
test('previews are plain text', async () => {
  const mail = await parseMail(Buffer.from('From: a@b.co\r\nContent-Type: text/html\r\n\r\n<style>p{}</style><p>Hi &lt;b&gt;</p><script>alert(1)</script><p>Bye</p>'));
  assert.equal(plainText(mail, 100), 'Hi <b>\nBye');
  const deep = { text: '', html: '<div>'.repeat(200_000) };
  const t = Date.now(); plainText(deep, 100); assert.ok(Date.now() - t < 1000);
  for (const html of ['<'.repeat(300_000), '<style>'.repeat(50_000), '<style'.repeat(50_000), '\n '.repeat(150_000)]) {
    const from = Date.now(); plainText({ text: '', html }, 100); assert.ok(Date.now() - from < 500, html.slice(0, 8));
  }
});
test('the Message-IDs that a mail answers', async () => {
  const reply = Buffer.from('From: a@b.co\r\nIn-Reply-To: <1@corp.test>\r\nReferences: <0@corp.test>\r\n <1@corp.test>\r\n\r\nx');
  assert.deepEqual(answeredIds({ mail: await parseMail(reply), raw: reply, envFrom: 'a@b.co' }).sort(), ['<0@corp.test>', '<1@corp.test>']);
  const bounce = Buffer.from('From: mailer-daemon@b.co\r\nContent-Type: multipart/report; boundary=x\r\n\r\n--x\r\nContent-Type: message/rfc822-headers\r\n\r\nMessage-ID:\r\n <5@corp.test>\r\n--x--');
  assert.deepEqual(answeredIds({ mail: await parseMail(bounce), raw: bounce, envFrom: '' }), ['<5@corp.test>']);
});
