import fs from 'node:fs';
import path from 'node:path';
import dns from 'node:dns';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import pg from 'pg';

const { Pool } = pg;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const engineRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(engineRoot, '..');
const legacyRoot = path.join(repoRoot, 'outdated-repos', 'backend');
const legacyEnvPath = path.join(legacyRoot, '.env');
const engineEnvPath = path.join(engineRoot, '.env');
const legacyPkgPath = path.join(legacyRoot, 'package.json');

const TENANT_ID = 'b4843a3c-d3b3-475c-8d8e-5f3b4c695f70';

function parseEnv(file) {
  const out = {};
  if (!fs.existsSync(file)) return out;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    let value = m[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    out[m[1]] = value;
  }
  return out;
}

function detUuid(key) {
  const hash = crypto.createHash('sha1').update(`farmilky:${key}`).digest();
  const b = Buffer.from(hash.subarray(0, 16));
  b[6] = (b[6] & 0x0f) | 0x50;
  b[8] = (b[8] & 0x3f) | 0x80;
  const x = b.toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
}

function istYmd(value) {
  if (value == null) return null;
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return new Date(d.getTime() + 19_800_000).toISOString().slice(0, 10);
}

function todayYmd() {
  return istYmd(new Date());
}

function addDaysYmd(ymd, days) {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function assertYmd(label, value) {
  const valid =
    /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    !Number.isNaN(new Date(`${value}T00:00:00Z`).getTime()) &&
    new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
  if (!valid) throw new Error(`${label} must be a valid YYYY-MM-DD date (got ${value})`);
}

function strOrNull(value) {
  if (value == null) return null;
  const s = String(value).trim();
  return s ? s : null;
}

function parseArgs(argv) {
  const args = { apply: false, start: null, end: null };
  for (const raw of argv.slice(2)) {
    if (raw === '--apply') args.apply = true;
    else if (raw.startsWith('--start=')) args.start = raw.slice('--start='.length);
    else if (raw.startsWith('--end=')) args.end = raw.slice('--end='.length);
    else if (raw === '--help' || raw === '-h') args.help = true;
  }
  return args;
}

const args = parseArgs(process.argv);
if (args.help) {
  console.log(
    [
      'Usage: node farmilky-engine/scripts/migrate-farmilky-suppliers.mjs [options]',
      '',
      'Migrates legacy suppliers (profile + daily collection config only) that had',
      'milk collections in the selected date range. Collection records, payments,',
      'adjustments, and balances are NOT migrated.',
      '',
      'Options:',
      '  --apply              Commit changes (default: dry-run with rollback).',
      '  --start=YYYY-MM-DD   First collection date to include (default: yesterday IST).',
      '  --end=YYYY-MM-DD     Last collection date to include (default: today IST).',
      '  -h, --help           Show this help.',
    ].join('\n'),
  );
  process.exit(0);
}

const today = todayYmd();
const startDate = args.start ?? addDaysYmd(today, -1);
const endDate = args.end ?? today;
assertYmd('--start', startDate);
assertYmd('--end', endDate);
if (startDate > endDate) throw new Error('--start must be <= --end');

const legacyEnv = parseEnv(legacyEnvPath);
const engineEnv = parseEnv(engineEnvPath);
const mongoUri = legacyEnv.MONGO_URI;
const databaseUrl = process.env.DATABASE_URL ?? engineEnv.DATABASE_URL;

if (!mongoUri) throw new Error(`MONGO_URI not found in ${legacyEnvPath}`);
if (!databaseUrl) throw new Error(`DATABASE_URL not found in ${engineEnvPath}`);

dns.setServers(['8.8.8.8', '1.1.1.1']);

const originalLookup = dns.lookup;
dns.lookup = function lookup(hostname, options, callback) {
  let cb = callback;
  let opts = options;
  if (typeof options === 'function') {
    cb = options;
    opts = {};
  }
  if (hostname && (hostname.includes('neon.tech') || hostname.includes('neon.build'))) {
    dns.resolve4(hostname, (err, addrs) => {
      if (!err && addrs?.length) {
        if (opts?.all) return cb(null, addrs.map((address) => ({ address, family: 4 })));
        return cb(null, addrs[0], 4);
      }
      return originalLookup(hostname, opts, cb);
    });
    return;
  }
  return originalLookup(hostname, opts, cb);
};

const requireFromLegacy = createRequire(pathToFileURL(legacyPkgPath).href);
const { MongoClient } = requireFromLegacy('mongodb');

const stats = {
  suppliersInserted: 0,
  suppliersReused: 0,
  suppliersSkipped: 0,
  warnings: [],
};

function warn(message) {
  stats.warnings.push(message);
  console.warn(`  ! ${message}`);
}

async function main() {
  const mongo = new MongoClient(mongoUri);
  await mongo.connect();
  const legacyDb = mongo.db('test');

  const [legacySuppliers, legacyCollections] = await Promise.all([
    legacyDb.collection('suppliers').find({}).toArray(),
    legacyDb.collection('milkcollections').find({}).toArray(),
  ]);

  const targetSupplierIds = new Set();
  let matchedCollections = 0;
  for (const c of legacyCollections) {
    const ymd = istYmd(c.date);
    if (!ymd || ymd < startDate || ymd > endDate) continue;
    matchedCollections += 1;
    targetSupplierIds.add(String(c.supplierId));
  }

  const supplierById = new Map(legacySuppliers.map((s) => [String(s._id), s]));
  const selected = [...targetSupplierIds]
    .map((id) => supplierById.get(id))
    .filter(Boolean)
    .sort((a, b) => String(a.name).localeCompare(String(b.name)));

  console.log(`Collection window (IST): ${startDate} .. ${endDate}`);
  console.log(`Legacy collections in window: ${matchedCollections}`);
  console.log(`Distinct suppliers with collections in window: ${targetSupplierIds.size}`);
  console.log(`Mode: ${args.apply ? 'APPLY (commit)' : 'DRY-RUN (rollback)'}`);

  const missing = [...targetSupplierIds].filter((id) => !supplierById.has(id));
  for (const id of missing) warn(`collection references unknown legacy supplier ${id}`);
  for (const supplier of selected) {
    if (supplier.isDeleted) warn(`${supplier.name} is deleted in legacy; importing as inactive`);
  }

  const pool = new Pool({
    connectionString: databaseUrl,
    ssl: { rejectUnauthorized: false },
  });
  const client = await pool.connect();

  try {
    await client.query('begin');

    const existing = await client.query(
      `select id, phone from suppliers where tenant_id = $1`,
      [TENANT_ID],
    );
    const supplierIdByPhone = new Map(existing.rows.map((row) => [row.phone, row.id]));
    const existingIds = new Set(existing.rows.map((row) => row.id));

    for (const supplier of selected) {
      const legacyId = String(supplier._id);
      const name = strOrNull(supplier.name);
      const phone = strOrNull(supplier.phone);
      if (!name) {
        warn(`supplier ${legacyId} has no name; skipping`);
        stats.suppliersSkipped += 1;
        continue;
      }
      if (!phone) {
        warn(`${name} has no phone; skipping`);
        stats.suppliersSkipped += 1;
        continue;
      }

      const existingByPhone = supplierIdByPhone.get(phone);
      if (existingByPhone) {
        stats.suppliersReused += 1;
        console.log(`  = ${name} (${phone}) already exists, reusing`);
        continue;
      }

      const newId = detUuid(`supplier:${legacyId}`);
      if (existingIds.has(newId)) {
        stats.suppliersReused += 1;
        console.log(`  = ${name} (${phone}) already exists, reusing`);
        continue;
      }

      let email = strOrNull(supplier.email);
      if (email) email = email.toLowerCase();

      const sessions = Array.isArray(supplier.collectionSessions)
        ? supplier.collectionSessions
        : ['morning', 'evening'];
      const morningSession = sessions.includes('morning');
      const eveningSession = sessions.includes('evening');
      const bank = supplier.bankDetails ?? {};
      const isDeleted = supplier.isDeleted === true;
      const createdAt = supplier.createdAt ? new Date(supplier.createdAt) : new Date();
      const updatedAt = supplier.updatedAt ? new Date(supplier.updatedAt) : createdAt;

      const inserted = await client.query(
        `insert into suppliers (
           id, tenant_id, name, phone, email, location, pincode, is_active, deleted_at,
           joining_date, morning_session, evening_session, default_morning_qty,
           expected_evening_qty, default_rate_per_liter, bank_account_no, bank_ifsc,
           bank_name, bank_holder_name, notes, linked_user_id, balance, updated_by_id,
           created_at, updated_at
         ) values (
           $1, $2, $3, $4, $5, $6, $7, $8, $9,
           $10, $11, $12, $13,
           $14, $15, $16, $17,
           $18, $19, $20, null, '0', null,
           $21, $22
         ) on conflict (id) do nothing`,
        [
          newId,
          TENANT_ID,
          name,
          phone,
          email,
          strOrNull(supplier.location),
          strOrNull(supplier.pincode),
          supplier.isActive !== false && !isDeleted,
          isDeleted ? updatedAt : null,
          istYmd(supplier.joiningDate),
          morningSession,
          eveningSession,
          String(Number(supplier.defaultMorningQty) || 0),
          String(Number(supplier.defaultEveningQty) || 0),
          String(Number(supplier.defaultRatePerLiter) || 0),
          strOrNull(bank.accountNo),
          strOrNull(bank.ifscCode),
          strOrNull(bank.bankName),
          strOrNull(bank.holderName),
          strOrNull(supplier.notes),
          createdAt,
          updatedAt,
        ],
      );

      if (inserted.rowCount === 0) {
        stats.suppliersReused += 1;
        console.log(`  = ${name} (${phone}) already exists, reusing`);
        continue;
      }

      const morningQty = Number(supplier.defaultMorningQty) || 0;
      const eveningQty = Number(supplier.defaultEveningQty) || 0;
      const ratePerLiter = Number(supplier.defaultRatePerLiter) || 0;
      const sessionLabel = [morningSession ? 'morning' : null, eveningSession ? 'evening' : null]
        .filter(Boolean)
        .join('+');

      stats.suppliersInserted += 1;
      supplierIdByPhone.set(phone, newId);
      existingIds.add(newId);
      console.log(
        `  + ${name} | ${phone} | ${sessionLabel || '-'} | M ${morningQty} / E ${eveningQty} @ ₹${ratePerLiter}/L`,
      );
    }

    if (!args.apply) {
      await client.query('rollback');
    } else {
      await client.query('commit');
    }
  } catch (err) {
    await client.query('rollback');
    throw err;
  } finally {
    client.release();
  }

  await mongo.close();

  console.log('\nSummary');
  console.log(
    `  suppliers: inserted=${stats.suppliersInserted} reused=${stats.suppliersReused} skipped=${stats.suppliersSkipped}`,
  );
  console.log(`  warnings:  ${stats.warnings.length}`);

  if (args.apply) {
    const verify = await pool.query(
      `select
         (select count(*)::int from suppliers where tenant_id = $1 and deleted_at is null) active_suppliers,
         (select count(*)::int from suppliers where tenant_id = $1) suppliers_total,
         (select count(*)::int from milk_collections where tenant_id = $1) collections_total,
         (select count(*)::int from transactions where tenant_id = $1 and party_type = 'supplier') supplier_transactions`,
      [TENANT_ID],
    );
    console.log('  tenant totals:', verify.rows[0]);
  } else {
    console.log('  Dry-run only — nothing committed.');
  }

  await pool.end();
}

await main();
