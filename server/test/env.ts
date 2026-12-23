import { generateKeyPairSync } from 'node:crypto';
// Imported first by every test: config.ts reads the environment when it loads.
Object.assign(process.env, {
  GATEWAY_HOST: 'gw.corp.test', PUBLIC_URL: 'https://mail.corp.test', APP_SECRET: 'x'.repeat(64), DB_NAME: process.env.DB_NAME ?? 'algomail_test',
  DB_HOST: process.env.DB_HOST ?? '127.0.0.1', DB_PASSWORD: process.env.DB_PASSWORD ?? 'test', LOG_LEVEL: process.env.LOG_LEVEL ?? 'silent',
  ENTRA_TENANT_ID: '22222222-2222-4222-8222-222222222222', ENTRA_CLIENT_ID: '11111111-1111-4111-8111-111111111111', ADDIN_ORIGINS: 'https://outlook.corp.test https://localhost:3000',
});
export const keys = () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return {
    pem: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
    dns: `v=DKIM1; k=rsa; p=${(publicKey.export({ type: 'spki', format: 'der' }) as Buffer).toString('base64')}`,
  };
};
