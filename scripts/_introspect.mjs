import 'dotenv/config';
import pg from 'pg';
import dns from 'node:dns';
const { Pool } = pg;
dns.setServers(['8.8.8.8', '1.1.1.1']);
const T = 'b4843a3c-d3b3-475c-8d8e-5f3b4c695f70';
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  lookup: (host, opts, cb) => {
    if (typeof opts === 'function') { cb = opts; opts = {}; }
    dns.resolve4(host, (err, addrs) => {
      if (err || !addrs?.length) return cb(err ?? new Error('no addr'));
      if (opts?.all) return cb(null, addrs.map((a) => ({ address: a, family: 4 })));
      return cb(null, addrs[0], 4);
    });
  },
});
const j = async (label, sql, params = []) => {
  const r = await pool.query(sql, params);
  console.log(`\n== ${label} (${r.rows.length}) ==`);
  console.log(JSON.stringify(r.rows, null, 2));
};
try {
  await j('TENANT', `select * from tenants where id=$1`, [T]);
  await j('PRODUCTS', `select id,name,category,unit,base_price,is_available from products where tenant_id=$1 and deleted_at is null order by name`, [T]);
  await j('VARIANTS', `select pv.id,pv.product_id,p.name product_name,pv.label,pv.quantity,pv.unit,pv.price,pv.discounted_price,pv.is_default,pv.is_available from product_variants pv join products p on p.id=pv.product_id where pv.tenant_id=$1 order by p.name,pv.label`, [T]);
  await j('AREAS', `select id,name,pincodes,localities from areas where tenant_id=$1 and deleted_at is null order by name`, [T]);
  await j('USERS', `select id,name,phone,email,role,is_active,assigned_area_id from users where tenant_id=$1 and deleted_at is null order by created_at`, [T]);
  await j('SUBS COUNT', `select count(*)::int n from subscriptions where tenant_id=$1`, [T]);
  await j('COUNTS', `select
    (select count(*) from products where tenant_id=$1) products,
    (select count(*) from product_variants where tenant_id=$1) variants,
    (select count(*) from areas where tenant_id=$1) areas,
    (select count(*) from users where tenant_id=$1 and deleted_at is null) users,
    (select count(*) from subscriptions where tenant_id=$1) subs`, [T]);
} catch (e) { console.error('ERROR', e.message); } finally { await pool.end(); }
