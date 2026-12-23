// Copyright (c) 2026 SlewCityIndustries
// Licensed under the MIT License. See LICENSE file in the project root.

import { one, type Queryable } from './db.js';
import { config } from './config.js';
import { randomToken, sha256 } from './crypto.js';

/** A link with which an administrator chooses a password. Also removes the second factor: this is the way back in. */
export async function inviteAdmin(q: Queryable, adminId: string): Promise<string> {
  const token = randomToken();
  await q.query('DELETE FROM admin_invites WHERE admin_id = $1', [adminId]);
  await q.query(`INSERT INTO admin_invites (token_hash, admin_id, expires_at) VALUES ($1,$2, now() + interval '3 days')`, [sha256(token), adminId]);
  return `${config.publicUrl}/setup/${token}`;
}
export async function putAdmin(q: Queryable, email: string, role: 'admin' | 'viewer' = 'admin', name = ''): Promise<string> {
  return (await one(q,
    `INSERT INTO admins (email, role, display_name) VALUES ($1,$2,$3) ON CONFLICT (email) DO UPDATE SET role = $2, active = true RETURNING id`, [email, role, name]))!.id;
}
