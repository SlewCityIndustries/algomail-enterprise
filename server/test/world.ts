import { keys } from './env.js';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { SMTPServer } from 'smtp-server';
import algosdk from 'algosdk';
import { NETWORKS } from '../src/settings.js';

/** A small fake world: DNS, two backends, our Postfix, an Algorand node with indexer, and an x402 facilitator. */
export const NET = NETWORKS.testnet.caip2;
export const USDC = NETWORKS.testnet.usdc;
export const company = algosdk.generateAccount().addr.toString();
export const payer = algosdk.generateAccount();
export const ours = keys();
export const theirs = keys();

export const zone: Record<string, string[]> = {
  'TXT friend.test': ['v=spf1 ip4:192.0.2.10 -all'],
  'TXT s1._domainkey.friend.test': [theirs.dns],
  'TXT _dmarc.friend.test': ['v=DMARC1; p=reject'],
  'TXT s1._domainkey.stranger.test': [theirs.dns],
  'TXT s1._domainkey.corp.test': [theirs.dns],
  'TXT s1._domainkey.gw.other.test': [theirs.dns],
  'TXT weak.test': ['v=spf1 ip4:127.0.0.1 -all'],
  'TXT s1._domainkey.forwarder.test': [theirs.dns],
};
export const resolver = async (name: string, type: string) => {
  const found = zone[`${type} ${name}`];
  if (!found) throw Object.assign(new Error('not found'), { code: 'ENOTFOUND' });
  return found.map((t) => [t]);
};

export interface Got { from: string; to: string; raw: string; tls: boolean }
export function mailServer(): { server: SMTPServer; got: Got[]; port: () => number; rule: { rcpt?: (a: string) => string | null; data?: (raw: string) => string | null } } {
  const got: Got[] = [];
  const rule: { rcpt?: (a: string) => string | null; data?: (raw: string) => string | null } = {};
  const refuse = (text: string | null | undefined) => (text ? Object.assign(new Error(text.slice(4)), { responseCode: Number(text.slice(0, 3)) }) : null);
  const server = new SMTPServer({
    authOptional: true, logger: false, disableReverseLookup: true,
    onRcptTo(a, _s, done) { done(refuse(rule.rcpt?.(a.address))); },
    onData(stream, session, done) {
      const chunks: Buffer[] = [];
      stream.on('data', (c: Buffer) => chunks.push(c));
      stream.on('end', () => {
        const raw = Buffer.concat(chunks).toString('latin1');
        const no = refuse(rule.data?.(raw));
        if (!no) got.push({ from: session.envelope.mailFrom ? session.envelope.mailFrom.address : '', to: session.envelope.rcptTo[0]!.address, raw, tls: !!session.secure });
        done(no, '2.6.0 Queued');
      });
    },
  });
  server.on('error', () => {});
  return { server, got, rule, port: () => (server.server.address() as AddressInfo).port };
}
export const listen = (s: SMTPServer, port = 0): Promise<void> => new Promise((ok) => { s.listen(port, '127.0.0.1', ok); });

export const chain = {
  round: 5000, txs: new Map<string, any>(), accounts: new Map<string, { amount: number; assets: string[] }>(),
  /** Signed transactions the fake node reports as confirmed, by txid. */
  confirmed: new Map<string, Uint8Array>(), sent: [] as Buffer[],
};
export const fac = { verify: { isValid: true } as any, settle: null as null | ((txid: string) => { status: number; body: any } | 'hang'), settles: 0 };
/** Signing keys of the fake Entra ID. null: Microsoft does not answer. */
export const entraKeys = { set: { keys: [] as object[] } as object | null };
export const hooks: any[] = [];
let world: Server;
export function startWorld(): Promise<number> {
  world = createServer((req, res) => {
    let body = '';
    req.setEncoding('latin1');
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const url = new URL(req.url!, 'http://x');
      const send = (status: number, data: object) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)); };
      if (url.pathname === '/hook') { hooks.push(JSON.parse(body)); return send(200, {}); }
      if (url.pathname === '/keys') return entraKeys.set ? send(200, entraKeys.set) : send(500, {});
      if (url.pathname === '/supported') return send(200, { kinds: [{ x402Version: 2, scheme: 'exact', network: NET, extra: { feePayer: company } }], extensions: [], signers: {} });
      if (url.pathname === '/verify') return send(200, fac.verify);
      if (url.pathname === '/settle') {
        fac.settles++;
        const p = JSON.parse(body).paymentPayload.payload;
        const signed = algosdk.decodeSignedTransaction(Buffer.from(p.paymentGroup[p.paymentIndex], 'base64'));
        const r = fac.settle?.(signed.txn.txID()) ?? { status: 200, body: { success: true, transaction: signed.txn.txID(), network: NET, payer: payer.addr.toString() } };
        return r === 'hang' ? res.destroy() : send(r.status, r.body);
      }
      if (url.pathname === '/health') return send(200, { round: chain.round });
      const status = () => ({ 'catchup-time': 0, 'last-round': chain.round, 'last-version': 'future', 'next-version': 'future', 'next-version-round': chain.round + 1,
        'next-version-supported': true, 'stopped-at-unsupported-round': false, 'time-since-last-round': 0 });
      if (url.pathname === '/v2/transactions/params') {
        return send(200, { 'consensus-version': 'future', fee: 0, 'genesis-hash': 'SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI=', 'genesis-id': 'testnet-v1.0', 'last-round': chain.round, 'min-fee': 1000 });
      }
      if (url.pathname === '/v2/status') return send(200, status());
      if (url.pathname.startsWith('/v2/status/wait-for-block-after/')) { chain.round++; return send(200, status()); }
      if (url.pathname === '/v2/transactions' && req.method === 'POST') { chain.sent.push(Buffer.from(body, 'latin1')); return send(200, { txId: 'X' }); }
      const pending = /^\/v2\/transactions\/pending\/(\w+)$/.exec(url.pathname);
      if (pending) {
        const blob = chain.confirmed.get(pending[1]!);
        if (!blob) return send(404, {});
        res.writeHead(200, { 'content-type': 'application/msgpack' });
        return res.end(algosdk.encodeMsgpack(new algosdk.modelsv2.PendingTransactionResponse({ poolError: '', txn: algosdk.decodeSignedTransaction(blob), confirmedRound: chain.round })));
      }
      const byId = /^\/v2\/transactions\/(\w+)$/.exec(url.pathname);
      if (byId) { const t = chain.txs.get(byId[1]!); return t ? send(200, { 'current-round': chain.round, transaction: t }) : send(404, {}); }
      const account = /^\/v2\/accounts\/(\w+)$/.exec(url.pathname);
      if (account) {
        const a = chain.accounts.get(account[1]!) ?? { amount: 0, assets: [] };
        return send(200, { address: account[1], amount: a.amount, 'amount-without-pending-rewards': a.amount, 'min-balance': 100000, 'pending-rewards': 0, rewards: 0,
          round: chain.round, status: 'Offline', 'total-apps-opted-in': 0, 'total-assets-opted-in': a.assets.length, 'total-created-apps': 0, 'total-created-assets': 0,
          assets: a.assets.map((id) => ({ 'asset-id': Number(id), amount: 0, 'is-frozen': false })) });
      }
      if (/^\/v2\/accounts\/\w+\/transactions$/.test(url.pathname)) return send(200, { 'current-round': chain.round, transactions: [...chain.txs.values()] });
      send(404, {});
    });
  });
  return new Promise((ok) => world.listen(0, '127.0.0.1', () => ok((world.address() as AddressInfo).port)));
}
export const stopWorld = () => { world.closeAllConnections(); world.close(); };

let serial = 0;
export function putOnChain(p: { note: string; amount: number; asset?: string; receiver?: string; id?: string }): string {
  const id = p.id ?? `TX${String(++serial).replace(/\d/g, (d) => 'ABCDEFGHIJ'[Number(d)]!).padStart(50, 'Z')}`;
  const asset = p.asset ?? USDC;
  const transfer = { receiver: p.receiver ?? company, amount: p.amount, ...(asset === '0' ? {} : { 'asset-id': Number(asset) }) };
  chain.txs.set(id, { id, sender: payer.addr.toString(), 'confirmed-round': ++chain.round, note: Buffer.from(p.note).toString('base64'), [asset === '0' ? 'payment-transaction' : 'asset-transfer-transaction']: transfer });
  return id;
}
