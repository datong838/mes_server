import { Pool } from 'pg';
import { assembleRoleFacts, factsToMessage } from '../src/ai/role-facts.js';

const pool = new Pool({ connectionString: process.env.DATABASE_URL || 'postgres://mrpmes@127.0.0.1:5432/mes_911_ddl_probe' });
const tenant = '11111111-1111-4111-8111-111111111111';

const roles = ['ROLE-25', 'ROLE-14', 'ROLE-06'];
for (const r of roles) {
  const t0 = Date.now();
  const f = await assembleRoleFacts(pool, tenant, r, undefined);
  console.log(`\n========== ${r} · ${f.title} (hasDetail=${f.hasDetail}, ${Date.now() - t0}ms)`);
  console.log(factsToMessage(f));
}
await pool.end();
