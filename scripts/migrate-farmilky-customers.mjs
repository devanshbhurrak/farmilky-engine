import fs from 'node:fs';
import path from 'node:path';
import dns from 'node:dns';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import pg from 'pg';
import bcrypt from 'bcryptjs';

const { Pool } = pg;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const engineRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(engineRoot, '..');
const legacyRoot = path.join(repoRoot, 'outdated-repos', 'backend');
const legacyEnvPath = path.join(legacyRoot, '.env');
const engineEnvPath = path.join(engineRoot, '.env');
const legacyPkgPath = path.join(legacyRoot, 'package.json');

const TENANT_ID = 'b4843a3c-d3b3-475c-8d8e-5f3b4c695f70';
const PRODUCT_ID = '0ed27925-46a5-4288-a972-cb3deb1c661d';
const VARIANT_ID = 'e184943b-50a6-479c-bb9a-2aa3e23d7691';
const LEGACY_COW_MILK_PRODUCT_ID = '6a77557e5f1c35085e5eae8d';
const CHARGEABLE = new Set(['delivered', 'partial', 'extra']);
const DAY_MAP = {
  Mon: 'Monday',
  Tue: 'Tuesday',
  Wed: 'Wednesday',
  Thu: 'Thursday',
  Fri: 'Friday',
  Sat: 'Saturday',
  Sun: 'Sunday',
  Monday: 'Monday',
  Tuesday: 'Tuesday',
  Wednesday: 'Wednesday',
  Thursday: 'Thursday',
  Friday: 'Friday',
  Saturday: 'Saturday',
  Sunday: 'Sunday',
};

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

function round2(n) {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

function normalizeDays(days) {
  if (!Array.isArray(days)) return [];
  const seen = new Set();
  const out = [];
  for (const day of days) {
    const full = DAY_MAP[day];
    if (full && !seen.has(full)) {
      seen.add(full);
      out.push(full);
    }
  }
  return out;
}

function parseArgs(argv) {
  const args = { apply: false, syncNext: false, date: null, nextFrom: null };
  for (const raw of argv.slice(2)) {
    if (raw === '--apply') args.apply = true;
    else if (raw === '--sync-next') args.syncNext = true;
    else if (raw.startsWith('--date=')) args.date = raw.slice('--date='.length);
    else if (raw.startsWith('--next-from=')) args.nextFrom = raw.slice('--next-from='.length);
    else if (raw === '--help' || raw === '-h') args.help = true;
  }
  return args;
}

const args = parseArgs(process.argv);
if (args.help) {
  console.log(
    [
      'Usage: node farmilky-engine/scripts/migrate-farmilky-customers.mjs [options]',
      '',
      'Options:',
      '  --apply                  Commit changes (default: dry-run with rollback).',
      '  --date=YYYY-MM-DD        Delivery date that defines the cohort (default: yesterday IST).',
      '  --next-from=YYYY-MM-DD   Earliest next delivery date for active subscriptions',
      '                           (default: tomorrow IST).',
      '  --sync-next              Advance reused ACTIVE subscriptions whose stored next',
      '                           delivery date is earlier than the computed one.',
      '  -h, --help               Show this help.',
    ].join('\n'),
  );
  process.exit(0);
}

const today = todayYmd();
const targetDate = args.date ?? addDaysYmd(today, -1);
const nextFrom = args.nextFrom ?? addDaysYmd(today, 1);
assertYmd('--date', targetDate);
assertYmd('--next-from', nextFrom);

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

const pool = new Pool({
  connectionString: databaseUrl,
  ssl: { rejectUnauthorized: false },
  lookup: (host, opts, cb) => {
    if (typeof opts === 'function') {
      cb = opts;
      opts = {};
    }
    dns.resolve4(host, (err, addrs) => {
      if (err || !addrs?.length) return cb(err ?? new Error('no address'));
      if (opts?.all) return cb(null, addrs.map((address) => ({ address, family: 4 })));
      return cb(null, addrs[0], 4);
    });
  },
});

const requireFromLegacy = createRequire(pathToFileURL(legacyPkgPath).href);
const { MongoClient } = requireFromLegacy('mongodb');

const stats = {
  areasInserted: 0,
  areasReused: 0,
  usersInserted: 0,
  usersReused: 0,
  addressesInserted: 0,
  subsInserted: 0,
  subsReused: 0,
  subsSkipped: 0,
  slotsInserted: 0,
  customerPricesInserted: 0,
  nextAdvanced: 0,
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

  const [legacyUsers, legacyAreas, legacySubs, legacyOrders] = await Promise.all([
    legacyDb.collection('users').find({}).toArray(),
    legacyDb.collection('areas').find({}).toArray(),
    legacyDb.collection('subscriptions').find({}).toArray(),
    legacyDb.collection('orders').find({}).toArray(),
  ]);

  const selectedUserIds = new Set();
  for (const sub of legacySubs) {
    const matched = (sub.deliveryHistory ?? []).some(
      (entry) => istYmd(entry.deliveryDate) === targetDate && CHARGEABLE.has(entry.status),
    );
    if (matched) selectedUserIds.add(String(sub.userId));
  }
  for (const order of legacyOrders) {
    const status = order.orderStatus ?? order.status;
    const deliveredOn =
      istYmd(order.deliveredAt ?? order.orderDate ?? order.updatedAt ?? order.createdAt) ?? null;
    if (status === 'delivered' && deliveredOn === targetDate) {
      selectedUserIds.add(String(order.userId));
    }
  }

  const usersById = new Map(legacyUsers.map((u) => [String(u._id), u]));
  const selectedUsers = [...selectedUserIds]
    .map((id) => usersById.get(id))
    .filter(Boolean)
    .sort((a, b) => String(a.name).localeCompare(String(b.name)));

  const subsByUser = new Map();
  for (const sub of legacySubs) {
    const key = String(sub.userId);
    if (!selectedUserIds.has(key)) continue;
    if (!subsByUser.has(key)) subsByUser.set(key, []);
    subsByUser.get(key).push(sub);
  }

  console.log(`Target delivery date (IST): ${targetDate}`);
  console.log(`Today (IST): ${today}`);
  console.log(`Earliest next delivery date: ${nextFrom}`);
  console.log(`Customers with chargeable delivery that day: ${selectedUsers.length}`);
  console.log(`Mode: ${args.apply ? 'APPLY (commit)' : 'DRY-RUN (rollback)'}`);

  const client = await pool.connect();
  try {
    const product = await client.query(
      `select id, name, unit from products where id = $1 and tenant_id = $2 and deleted_at is null`,
      [PRODUCT_ID, TENANT_ID],
    );
    if (product.rowCount === 0) throw new Error('Target product not found in Farmilky tenant');

    const variant = await client.query(
      `select id, label, unit, quantity, price, discounted_price
         from product_variants where id = $1 and tenant_id = $2`,
      [VARIANT_ID, TENANT_ID],
    );
    if (variant.rowCount === 0) throw new Error('Target variant not found in Farmilky tenant');
    const variantRow = variant.rows[0];
    const variantQty = Number(variantRow.quantity) || 1;

    const existingUsers = await client.query(
      `select id, phone, email from users where tenant_id = $1 and deleted_at is null`,
      [TENANT_ID],
    );
    const userIdByPhone = new Map();
    const userIdByEmail = new Map();
    const userIds = new Set();
    for (const row of existingUsers.rows) {
      userIdByPhone.set(row.phone, row.id);
      if (row.email) userIdByEmail.set(String(row.email).toLowerCase(), row.id);
      userIds.add(row.id);
    }

    const existingAreas = await client.query(
      `select id, name from areas where tenant_id = $1 and deleted_at is null`,
      [TENANT_ID],
    );
    const areaIdByName = new Map(existingAreas.rows.map((row) => [row.name, row.id]));

    const existingAddressCounts = await client.query(
      `select user_id, count(*)::int n from user_addresses where tenant_id = $1 group by user_id`,
      [TENANT_ID],
    );
    const addressCountByUser = new Map(
      existingAddressCounts.rows.map((row) => [row.user_id, row.n]),
    );

    await client.query('BEGIN');

    const areaMap = new Map();
    const areaNameById = new Map();
    for (const area of [...legacyAreas].sort((a, b) => String(a.name).localeCompare(String(b.name)))) {
      const legacyId = String(area._id);
      areaNameById.set(legacyId, area.name);
      const existingId = areaIdByName.get(area.name);
      if (existingId) {
        areaMap.set(legacyId, existingId);
        stats.areasReused += 1;
        continue;
      }
      const newId = detUuid(`area:${legacyId}`);
      const inserted = await client.query(
        `insert into areas (id, tenant_id, name, pincodes, localities, sort_order, is_active, created_at, updated_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         on conflict (id) do nothing`,
        [
          newId,
          TENANT_ID,
          area.name,
          area.pincodes ?? [],
          area.localities ?? [],
          0,
          area.isActive !== false,
          area.createdAt ? new Date(area.createdAt) : new Date(),
          area.updatedAt ? new Date(area.updatedAt) : new Date(),
        ],
      );
      if (inserted.rowCount === 0) {
        const found = await client.query(
          `select id from areas where id = $1 and tenant_id = $2`,
          [newId, TENANT_ID],
        );
        if (found.rowCount === 0) throw new Error(`Area id collision for ${area.name}`);
        areaMap.set(legacyId, newId);
        stats.areasReused += 1;
      } else {
        areaMap.set(legacyId, newId);
        areaIdByName.set(area.name, newId);
        stats.areasInserted += 1;
      }
    }

    const userMap = new Map();

    for (const legacyUser of selectedUsers) {
      const legacyUserId = String(legacyUser._id);
      const displayName = String(legacyUser.name ?? 'Unknown');
      if (legacyUser.role && legacyUser.role !== 'customer') {
        warn(`${displayName}: legacy role "${legacyUser.role}" is not customer; skipping`);
        continue;
      }
      const phone = legacyUser.phone != null ? String(legacyUser.phone).trim() : '';
      if (!phone) {
        warn(`${displayName}: missing phone; skipping`);
        continue;
      }

      let pgUserId = userIdByPhone.get(phone);
      if (pgUserId) {
        stats.usersReused += 1;
      } else {
        let email = legacyUser.email?.trim() ? String(legacyUser.email).trim() : null;
        if (email && !email.includes('@')) email = null;
        if (email) {
          email = email.toLowerCase();
          const owner = userIdByEmail.get(email);
          if (owner) {
            warn(`${displayName}: email ${email} already used by ${owner}; storing null`);
            email = null;
          }
        }

        const legacyHash = typeof legacyUser.password === 'string' ? legacyUser.password : null;
        const passwordHash =
          legacyHash && /^\$2[aby]\$/.test(legacyHash)
            ? legacyHash
            : bcrypt.hashSync(crypto.randomUUID(), 10);
        if (legacyHash && passwordHash !== legacyHash) {
          warn(`${displayName}: unrecognised password hash format; generated a reset hash`);
        }

        const preferred = legacyUser.deliveryPreferences?.preferredTimeSlot;
        const preferredTimeSlot = ['morning', 'evening', 'anytime'].includes(preferred)
          ? preferred
          : 'morning';
        const notes = legacyUser.deliveryPreferences?.defaultDeliveryNotes?.trim() || null;
        const areaId = legacyUser.assignedArea
          ? areaMap.get(String(legacyUser.assignedArea)) ?? null
          : null;
        const newId = detUuid(`user:${legacyUserId}`);

        if (userIds.has(newId)) {
          pgUserId = newId;
          stats.usersReused += 1;
        } else {
          const inserted = await client.query(
            `insert into users (
               id, tenant_id, name, email, phone, password_hash, role, profile_pic_url,
               is_email_verified, is_active, account_balance, assigned_area_id, delivery_sequence,
               preferred_time_slot, default_delivery_notes, created_by_id, updated_by_id,
               created_at, updated_at, deleted_at
             ) values (
               $1, $2, $3, $4, $5, $6, 'customer', $7,
               $8, $9, '0', $10, $11,
               $12, $13, null, null,
               $14, $15, null
             ) on conflict (id) do nothing`,
            [
              newId,
              TENANT_ID,
              displayName,
              email,
              phone,
              passwordHash,
              legacyUser.profilePicture?.trim() || null,
              Boolean(legacyUser.isEmailVerified),
              legacyUser.isActive !== false,
              areaId,
              legacyUser.deliverySequence ?? null,
              preferredTimeSlot,
              notes,
              legacyUser.createdAt ? new Date(legacyUser.createdAt) : new Date(),
              legacyUser.updatedAt ? new Date(legacyUser.updatedAt) : new Date(),
            ],
          );

          if (inserted.rowCount === 0) {
            pgUserId = newId;
            stats.usersReused += 1;
          } else {
            pgUserId = newId;
            stats.usersInserted += 1;
            userIds.add(newId);
            userIdByPhone.set(phone, newId);
            if (email) userIdByEmail.set(email, newId);
            console.log(`  + ${displayName} (${phone}) created`);
          }
        }
      }

      userMap.set(legacyUserId, pgUserId);

      for (const [addressIndex, address] of (legacyUser.addresses ?? []).entries()) {
        const addressKey = address._id ? String(address._id) : `${legacyUserId}:addr:${addressIndex}`;
        const addressId = detUuid(`address:${addressKey}`);
        const addressType = ['home', 'work', 'other'].includes(address.type) ? address.type : 'home';
        const makeDefault = addressIndex === 0 && (addressCountByUser.get(pgUserId) ?? 0) === 0;
        const result = await client.query(
          `insert into user_addresses (
             id, tenant_id, user_id, street, city, state, pincode, address_type,
             lat, lng, is_default, created_at, updated_at
           ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
           on conflict (id) do nothing`,
          [
            addressId,
            TENANT_ID,
            pgUserId,
            address.street?.trim() || null,
            address.city?.trim() || null,
            address.state?.trim() || null,
            address.pincode != null ? String(address.pincode) : null,
            addressType,
            address.lat != null ? String(address.lat) : null,
            address.lng != null ? String(address.lng) : null,
            makeDefault,
            legacyUser.createdAt ? new Date(legacyUser.createdAt) : new Date(),
            legacyUser.updatedAt ? new Date(legacyUser.updatedAt) : new Date(),
          ],
        );
        stats.addressesInserted += result.rowCount;
      }
    }

    for (const legacyUser of selectedUsers) {
      const legacyUserId = String(legacyUser._id);
      const pgUserId = userMap.get(legacyUserId);
      if (!pgUserId) continue;

      for (const sub of subsByUser.get(legacyUserId) ?? []) {
        if (String(sub.productId) !== LEGACY_COW_MILK_PRODUCT_ID) {
          warn(`${legacyUser.name}: skipping non-Cow-Milk subscription ${sub._id}`);
          stats.subsSkipped += 1;
          continue;
        }
        if (sub.status === 'cancelled') {
          stats.subsSkipped += 1;
          continue;
        }

        const qty = Number(sub.quantityPerDay) > 0 ? Number(sub.quantityPerDay) : 1;
        const legacyPrice = Number(sub.pricePerUnit);
        const price =
          legacyPrice > 0
            ? legacyPrice
            : Number(sub.totalPricePerDay) > 0
              ? Number(sub.totalPricePerDay) / qty
              : Number(variantRow.discounted_price ?? variantRow.price);
        if (!(price > 0)) throw new Error(`${legacyUser.name}: no usable price for subscription ${sub._id}`);

        const schedule = ['daily', 'alternate', 'weekly', 'custom'].includes(sub.deliverySchedule)
          ? sub.deliverySchedule
          : 'daily';
        const customDays = normalizeDays(sub.customDays);
        const effectiveSchedule = schedule === 'custom' && customDays.length === 0 ? 'daily' : schedule;
        const preferred = legacyUser.deliveryPreferences?.preferredTimeSlot;
        const deliverySlot = ['morning', 'evening'].includes(preferred) ? preferred : 'morning';
        const status = ['active', 'paused', 'cancelled'].includes(sub.status) ? sub.status : 'active';
        const startDate = istYmd(sub.startDate) ?? today;
        let nextDate = istYmd(sub.nextDeliveryDate) ?? nextFrom;
        if (nextDate < startDate) nextDate = startDate;
        const floor = status === 'active' ? nextFrom : today;
        if (nextDate < floor) nextDate = floor;
        const total = round2(qty * price);
        const pricePerBaseUnit = round2(price / variantQty);
        const areaId = legacyUser.assignedArea ? areaMap.get(String(legacyUser.assignedArea)) ?? null : null;
        const skippedDates = (sub.skippedDates ?? []).map(istYmd).filter(Boolean);
        const subId = detUuid(`subscription:${String(sub._id)}`);

        const inserted = await client.query(
          `insert into subscriptions (
             id, tenant_id, user_id, product_id, variant_id, area_id,
             variant_label, variant_unit, variant_quantity,
             quantity_per_delivery, delivery_slot, delivery_schedule, custom_days,
             start_date, next_delivery_date,
             price_per_packet, price_per_base_unit, total_price_per_delivery,
             is_custom_price, status, skipped_dates,
             created_by_id, created_at, updated_at
           ) values (
             $1, $2, $3, $4, $5, $6,
             $7, $8, $9,
             $10, $11, $12, $13,
             $14, $15,
             $16, $17, $18,
             true, $19, $20,
             null, $21, $22
           ) on conflict (id) do nothing`,
          [
            subId,
            TENANT_ID,
            pgUserId,
            PRODUCT_ID,
            VARIANT_ID,
            areaId,
            variantRow.label,
            variantRow.unit,
            String(variantRow.quantity),
            String(qty),
            deliverySlot,
            effectiveSchedule,
            customDays,
            startDate,
            nextDate,
            price.toFixed(2),
            pricePerBaseUnit.toFixed(2),
            total.toFixed(2),
            status,
            skippedDates,
            sub.createdAt ? new Date(sub.createdAt) : new Date(),
            sub.updatedAt ? new Date(sub.updatedAt) : new Date(),
          ],
        );
        stats.subsInserted += inserted.rowCount;
        if (inserted.rowCount === 0) stats.subsReused += 1;

        if (inserted.rowCount === 0 && args.syncNext && status === 'active') {
          const advanced = await client.query(
            `update subscriptions
                set next_delivery_date = $3, updated_at = now()
              where id = $1 and tenant_id = $2 and next_delivery_date < $3`,
            [subId, TENANT_ID, nextDate],
          );
          if (advanced.rowCount > 0) {
            stats.nextAdvanced += 1;
            console.log(`  ^ ${legacyUser.name}: next delivery advanced to ${nextDate}`);
          }
        }

        const slot = await client.query(
          `insert into subscription_slots (tenant_id, subscription_id, delivery_slot, quantity_per_delivery)
           values ($1, $2, $3, $4)
           on conflict (subscription_id, delivery_slot) do nothing`,
          [TENANT_ID, subId, deliverySlot, String(qty)],
        );
        stats.slotsInserted += slot.rowCount;

        const effectiveFrom = startDate <= today ? startDate : today;
        const customerPrice = await client.query(
          `insert into customer_prices (
             id, tenant_id, user_id, product_id, variant_id, price,
             effective_from, effective_until, notes, created_by_id, created_at, updated_at
           ) values ($1, $2, $3, $4, $5, $6, $7, null, $8, null, $9, $10)
           on conflict (id) do nothing`,
          [
            detUuid(`customer-price:${String(sub._id)}`),
            TENANT_ID,
            pgUserId,
            PRODUCT_ID,
            VARIANT_ID,
            price.toFixed(2),
            effectiveFrom,
            `Migrated from legacy subscription ${String(sub._id)}`,
            sub.createdAt ? new Date(sub.createdAt) : new Date(),
            sub.updatedAt ? new Date(sub.updatedAt) : new Date(),
          ],
        );
        stats.customerPricesInserted += customerPrice.rowCount;

        const areaName = legacyUser.assignedArea
          ? areaNameById.get(String(legacyUser.assignedArea)) ?? '-'
          : '-';
        const marker = inserted.rowCount > 0 ? '+' : '=';
        console.log(
          `  ${marker} ${legacyUser.name} | ${legacyUser.phone} | ${areaName} | qty ${qty} @ ₹${price} = ₹${total} | ${effectiveSchedule} ${deliverySlot} | next ${nextDate}`,
        );
      }
    }

    if (args.apply) {
      await client.query('COMMIT');
    } else {
      await client.query('ROLLBACK');
    }
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
    await mongo.close();
  }

  console.log('\nSummary');
  console.log(`  areas:        inserted=${stats.areasInserted} reused=${stats.areasReused}`);
  console.log(`  users:        inserted=${stats.usersInserted} reused=${stats.usersReused}`);
  console.log(`  addresses:    inserted=${stats.addressesInserted}`);
  console.log(
    `  subscriptions inserted=${stats.subsInserted} reused=${stats.subsReused} skipped=${stats.subsSkipped}`,
  );
  console.log(`  slots:        inserted=${stats.slotsInserted}`);
  console.log(`  customer_prices inserted=${stats.customerPricesInserted}`);
  console.log(`  next advanced: ${stats.nextAdvanced}`);
  console.log(`  warnings:     ${stats.warnings.length}`);

  if (args.apply) {
    const verify = await pool.query(
      `select
         (select count(*)::int from areas where tenant_id = $1 and deleted_at is null) areas,
         (select count(*)::int from users where tenant_id = $1 and deleted_at is null) users,
         (select count(*)::int from user_addresses where tenant_id = $1) addresses,
         (select count(*)::int from subscriptions where tenant_id = $1) subscriptions,
         (select count(*)::int from subscription_slots where tenant_id = $1) slots,
         (select count(*)::int from customer_prices where tenant_id = $1) customer_prices`,
      [TENANT_ID],
    );
    console.log('  tenant totals:', verify.rows[0]);
  } else {
    console.log('  Dry-run only — nothing committed.');
  }
}

await main();
await pool.end();
