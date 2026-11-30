/**
 * Seed demo users (demo12345) + all roles (Owner, Chef, Rider, EPOS Till & Staff)
 * for all restaurants + Porto Piri Piri catalogue into scripts/init-db schema.
 */
const path = require('path');
const fs = require('fs');
const bcrypt = require('bcryptjs');
const vm = require('vm');
const pool = require('../shared/src/db');

require('dotenv').config({ path: path.join(__dirname, '../.env') });

/**
 * Demo credentials are allowed only for an explicitly authorized seed run.
 * Database target resolution follows shared/src/db.js:
 * PGHOST takes precedence over DATABASE_URL.
 *
 * Local development can run without an override. Remote/production seeding
 * requires ALLOW_DEMO_SEED=1 and is restricted to the expected cravedash DB.
 */
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

function seedTarget() {
  if (process.env.PGHOST) {
    return {
      host: process.env.PGHOST,
      database: process.env.PGDATABASE || 'cravedash',
      user: process.env.PGUSER || 'cravedash',
    };
  }

  const connectionString =
    process.env.DATABASE_URL ||
    'postgres://cravedash:cravedash@localhost:5432/cravedash';

  try {
    const url = new URL(connectionString);
    return {
      host: url.hostname,
      database: decodeURIComponent(url.pathname.replace(/^\/+/, '')),
      user: decodeURIComponent(url.username),
    };
  } catch {
    return null;
  }
}

function assertSeedTarget() {
  const target = seedTarget();

  if (!target || !target.host || !target.database) {
    console.error('[seed-full] Refusing to run: database target cannot be verified.');
    process.exit(1);
  }

  const isLocal = LOCAL_HOSTS.has(target.host.toLowerCase());
  const explicitlyAuthorized = process.env.ALLOW_DEMO_SEED === '1';

  if (target.database !== 'cravedash') {
    console.error('[seed-full] Refusing to run: expected database "cravedash".');
    process.exit(1);
  }

  if ((process.env.NODE_ENV === 'production' || !isLocal) && !explicitlyAuthorized) {
    console.error(
      '[seed-full] Refusing to run: production/remote seeding requires ALLOW_DEMO_SEED=1.',
    );
    process.exit(1);
  }

  console.log(
    `[seed-full] Authorized target: ${target.host}/${target.database} (${isLocal ? 'local' : 'remote'})`,
  );
}

assertSeedTarget();

const DEMO_PASSWORD = 'demo12345';

function loadPortoSeed() {
  const candidates = [
    path.join(__dirname, '../database/seeds/porto-seed.js'),
    path.join(__dirname, '../../cravedash-hostinger-v18/assets/js/seed-porto.js'),
  ];
  const file = candidates.find((p) => fs.existsSync(p));
  if (!file) {
    console.warn('PORTO_SEED archive not found');
    return null;
  }
  const code = fs.readFileSync(file, 'utf8');
  const sandbox = { window: {}, console };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  return sandbox.window.PORTO_SEED || sandbox.PORTO_SEED;
}

async function upsert(sql, params) {
  await pool.query(sql, params);
}

function defaultModules(planId, isR1 = false) {
  return {
    pos: true,
    online: true,
    table_qr: planId !== 'plan_starter' || isR1,
    reports: true,
    delivery: planId === 'plan_pro' || planId === 'plan_enterprise',
    multi_branch: planId === 'plan_pro' || planId === 'plan_enterprise',
  };
}

/**
 * Platform defaults only.
 * Payment credentials, card details, balances, and payout flags are excluded.
 * Existing payment-related fields remain untouched in restaurants.data.
 */
function restaurantDataJson(planId, subStatus, opts = {}) {
  const now = new Date();
  const next = new Date(now);
  next.setDate(next.getDate() + 30);
  const expires = new Date(now);
  expires.setDate(expires.getDate() + (opts.expiresDays ?? 23));

  return {
    modules: defaultModules(planId, opts.id === 'r1'),
    access_level:
      subStatus === 'past_due'
        ? 'restricted'
        : subStatus === 'suspended'
          ? 'suspended'
          : 'full',
    next_charge:
      (opts.next_charge || next).toISOString?.() ||
      opts.next_charge ||
      next.toISOString(),
    api_key:
      opts.api_key ||
      `cd_live_${Math.random().toString(36).slice(2, 14)}${Math.random().toString(36).slice(2, 14)}`,
    api_key_status: true,
    billing_cycle: 'monthly',
    expires_at: expires.toISOString(),
    branches: opts.branches ?? 1,
    max_branches: opts.max_branches ?? 10,
    joined_at: opts.joined_at || now.toISOString(),
    timezone: 'Europe/London',
    currency: 'GBP',
  };
}

async function seedRestaurantPlatformData() {
  console.log('Seeding restaurant platform data (modules and access)…');

  const { rows } = await pool.query(
    'SELECT id, plan_id, sub_status, data FROM restaurants',
  );

  for (const row of rows) {
    const existing =
      row.data && typeof row.data === 'object' ? row.data : {};

    const defaults = restaurantDataJson(row.plan_id, row.sub_status, {
      id: row.id,
      joined_at: existing.joined_at,
      api_key: existing.api_key,
    });

    const merged = {
      ...defaults,
      ...existing,
      modules: {
        ...defaultModules(row.plan_id, row.id === 'r1'),
        ...(existing.modules || {}),
      },
    };

    // Payment-related fields are not generated or overwritten.
    await upsert(
      'UPDATE restaurants SET data = $2::jsonb WHERE id = $1',
      [row.id, JSON.stringify(merged)],
    );
  }
}

async function main() {
  const hash = await bcrypt.hash(DEMO_PASSWORD, 10);
  const pin1234 = await bcrypt.hash('1234', 10);
  const pin2345 = await bcrypt.hash('2345', 10);
  const pin3456 = await bcrypt.hash('3456', 10);
  const pin4567 = await bcrypt.hash('4567', 10);
  const chefPinHash = await bcrypt.hash('5678', 10);

  console.log('Seeding plans…');

  const plans = [
    ['plan_starter', 'Starter Plan', 29.99],
    ['plan_pro', 'Professional Plan', 79.99],
    ['plan_enterprise', 'Enterprise Plan', 199.99],
    ['plan_basix', 'BASIX PLAN', 25.00],
  ];

  for (const [id, name, price] of plans) {
    await upsert(
      `INSERT INTO plans (id, name, plan_type, price_monthly, price_yearly, status)
       VALUES ($1,$2,'restaurant',$3,$4,TRUE)
       ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, price_monthly = EXCLUDED.price_monthly`,
      [id, name, price, Math.round(price * 10 * 100) / 100],
    );
  }

  console.log('Seeding platform settings & super admins…');

  // Super Admin
  await upsert(
    `INSERT INTO users (id, email, password_hash, role, name, restaurant_id, till_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT (email) DO UPDATE SET password_hash = EXCLUDED.password_hash, role = EXCLUDED.role,
       name = EXCLUDED.name, restaurant_id = EXCLUDED.restaurant_id, till_id = EXCLUDED.till_id, status = TRUE`,
    ['u_super', 'owner@cravedash.co.uk', hash, 'super', 'Platform Owner', null, null],
  );

  await upsert(
    `INSERT INTO users (id, email, password_hash, role, name, restaurant_id)
     VALUES ($1,$2,$3,'super',$4,NULL)
     ON CONFLICT (email) DO UPDATE SET password_hash = EXCLUDED.password_hash`,
    ['u_super_legacy', 'admin@cravedash.co.uk', hash, 'Master Admin'],
  );

  // Platform admin table
  await upsert(
    `INSERT INTO platform_admins (id, name, email, phone, role, status, perms)
     VALUES ('a1', 'Master Admin', 'admin@cravedash.co.uk', '+44 7700 900001', 'owner', TRUE, '"ALL"')
     ON CONFLICT (id) DO NOTHING`,
    [],
  );

  // Clean up any legacy u_customer from users table so it conforms strictly to users_role_check
  await upsert(`DELETE FROM users WHERE email = 'customer@cravedash.co.uk'`, []);

  // Customer demo account for web/mobile ordering (stored in customers table)
  await upsert(
    `INSERT INTO customers (id, restaurant_id, name, email, phone, password_hash, status)
     VALUES ('cust_1', 'r1', 'Alice Customer', 'customer@cravedash.co.uk', '07700900333', $1, TRUE)
     ON CONFLICT (id) DO UPDATE SET password_hash = EXCLUDED.password_hash, status = TRUE`,
    [hash],
  );

  // All 7 restaurants configuration in clean sequential order (r1 through r7)
  const restaurants = [
    {
      id: 'r1',
      liveId: 1,
      name: 'Porto Piri Piri',
      ownerName: 'Faisal',
      plan: 'plan_starter',
      subStatus: 'active',
      city: 'Glasgow',
      address: '49 Kilmarnock Road, Shawlands, Glasgow G41 3YN',
      phone: '0141 000 1001',
      tillId: 'till-1',
      riderEmail: 'rider@portopiripiri.co.uk',
      riderName: 'Alex Rider',
      chefName: 'Marco Pierre',
    },
    {
      id: 'r2',
      liveId: 2,
      name: 'Shotts Tandoori',
      ownerName: 'Waseem',
      plan: 'plan_enterprise',
      subStatus: 'active',
      city: 'Shotts',
      address: 'Shotts, North Lanarkshire',
      phone: '0141 000 1002',
      tillId: 'till-r2-1',
      riderEmail: 'rider@shottstandoori.example',
      riderName: 'Tariq Rider',
      chefName: 'Amir Chef',
    },
    {
      id: 'r3',
      liveId: 3,
      name: 'ZEE GRILL',
      ownerName: 'Zahid Mehmood',
      plan: 'plan_enterprise',
      subStatus: 'past_due',
      city: 'Glasgow',
      address: 'Glasgow, United Kingdom',
      phone: '0141 000 1003',
      tillId: 'till-r3-1',
      riderEmail: 'rider@zeegrill.example',
      riderName: 'Hamza Rider',
      chefName: 'Zee Chef',
    },
    {
      id: 'r4',
      liveId: 4,
      name: 'Vinnies',
      ownerName: 'Mr Sukhwinder Singh',
      plan: 'plan_starter',
      subStatus: 'inactive',
      city: 'United Kingdom',
      address: 'United Kingdom',
      phone: '0141 000 1004',
      tillId: 'till-r4-1',
      riderEmail: 'rider@vinnies.example',
      riderName: 'Sunny Rider',
      chefName: 'Vinnie Chef',
    },
    {
      id: 'r5',
      liveId: 5,
      name: 'TKR',
      ownerName: 'Tahir Khan',
      plan: 'plan_starter',
      subStatus: 'inactive',
      city: 'United Kingdom',
      address: 'United Kingdom',
      phone: '0141 000 1005',
      tillId: 'till-r5-1',
      riderEmail: 'rider@tkr.example',
      riderName: 'Usman Rider',
      chefName: 'TKR Chef',
    },
    {
      id: 'r6',
      liveId: 6,
      name: 'DEMO',
      ownerName: 'Waseem',
      plan: 'plan_basix',
      subStatus: 'canceled',
      city: 'United Kingdom',
      address: 'United Kingdom',
      phone: '0141 000 1006',
      tillId: 'till-r6-1',
      riderEmail: 'rider@demo.example',
      riderName: 'Demo Rider',
      chefName: 'Demo Chef',
    },
    {
      id: 'r7',
      liveId: 7,
      name: 'Charsi Tikka',
      ownerName: 'Tahir Khan',
      plan: 'plan_starter',
      subStatus: 'inactive',
      city: 'United Kingdom',
      address: 'United Kingdom',
      phone: '0141 000 1007',
      tillId: 'till-r7-1',
      riderEmail: 'rider@charsitikka.example',
      riderName: 'Bilal Rider',
      chefName: 'Charsi Chef',
    },
  ];

  // Clean up previous demo restaurant data to ensure clean sequential re-assignment (r1 through r7)
  await upsert(
    `DELETE FROM users WHERE role IN ('restaurant', 'chef', 'rider', 'epos')`,
    [],
  );
  await upsert(
    `DELETE FROM restaurants`,
    [],
  );

  console.log('Seeding restaurants, branches, owners, chefs, riders, tills & staff (r1 through r7)…');

  for (const r of restaurants) {
    const slug = r.name.toLowerCase().replace(/[^a-z0-9]+/g, '');
    const ownerEmail = `owner@${slug}.example`;
    const chefEmail = `chef@${slug}.example`;
    const tillEmail = `till1@${slug}.example`;
    const riderEmail = r.riderEmail || `rider@${slug}.example`;

    const branchId = r.id === 'r1' ? 'b0' : `b_${r.id}_0`;
    const chefId = r.id === 'r1' ? 'chef_01' : `chef_${r.id}`;
    const riderId = r.id === 'r1' ? 'dm_1' : `dm_${r.id}`;
    const tillId = r.tillId;

    // 1. Restaurant Record
    await upsert(
      `INSERT INTO restaurants (id, live_id, name, owner, email, phone, address, city, plan_id, sub_status, status, data)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,TRUE,'{}'::jsonb)
       ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, plan_id = EXCLUDED.plan_id, sub_status = EXCLUDED.sub_status`,
      [
        r.id,
        r.liveId,
        r.name,
        r.ownerName,
        ownerEmail,
        r.phone,
        r.address,
        r.city,
        r.plan,
        r.subStatus,
      ],
    );

    // 2. Main Branch
    const branchItem = {
      id: branchId,
      name: 'Main Branch',
      address: r.address || '',
      phone: r.phone || '',
      email: ownerEmail,
      branch_type: 'Main',
      status: true,
      tills_need: 1,
      tills_give: 1,
    };

    await upsert(
      `INSERT INTO branches (id, restaurant_id, name, address, phone, email, branch_type, tills_need, tills_give, status, data)
       VALUES ($1, $2, 'Main Branch', $3, $4, $5, 'Main', 1, 1, TRUE, $6::jsonb)
       ON CONFLICT (id) DO UPDATE SET
         restaurant_id = EXCLUDED.restaurant_id,
         name = EXCLUDED.name,
         address = EXCLUDED.address,
         phone = EXCLUDED.phone,
         email = EXCLUDED.email,
         branch_type = EXCLUDED.branch_type,
         status = TRUE`,
      [
        branchId,
        r.id,
        r.address || '',
        r.phone || '',
        ownerEmail,
        JSON.stringify({ address: r.address, city: r.city, phone: r.phone }),
      ],
    );

    // Also populate domain_docs (ops/branches) and restaurants.data.branch_list so public storefront and restaurantBranches() find it
    await upsert(
      `INSERT INTO domain_docs (restaurant_id, domain, collection, data, updated_at, version)
       VALUES ($1, 'ops', 'branches', $2::jsonb, NOW(), 1)
       ON CONFLICT (restaurant_id, domain, collection)
       DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()`,
      [r.id, JSON.stringify([branchItem])],
    );

    await upsert(
      `UPDATE restaurants SET data = jsonb_set(COALESCE(data, '{}'::jsonb), '{branch_list}', $2::jsonb) WHERE id = $1`,
      [r.id, JSON.stringify([branchItem])],
    );

    // 3. EPOS Till Record
    await upsert(
      `INSERT INTO epos_tills (id, restaurant_id, name, status, branch_id)
       VALUES ($1,$2,'Till 1',TRUE,$3)
       ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, restaurant_id = EXCLUDED.restaurant_id, branch_id = EXCLUDED.branch_id, status = TRUE`,
      [tillId, r.id, branchId],
    );

    // 4. Restaurant Owner / Admin User (branch_id is NULL for restaurant-wide admin)
    const ownerUserId = r.id === 'r1' ? 'u_owner' : `u_${r.id}_owner`;
    await upsert(
      `INSERT INTO users (id, email, password_hash, role, name, restaurant_id, branch_id)
       VALUES ($1,$2,$3,'restaurant',$4,$5,NULL)
       ON CONFLICT (email) DO UPDATE SET password_hash = EXCLUDED.password_hash, name = EXCLUDED.name,
         restaurant_id = EXCLUDED.restaurant_id, role = 'restaurant', branch_id = NULL, status = TRUE`,
      [ownerUserId, ownerEmail, hash, r.ownerName, r.id],
    );

    // 4b. Branch Admin User (branch_id assigned for branch-level login)
    const branchAdminUserId = r.id === 'r1' ? 'u_branch_admin' : `u_${r.id}_branch_admin`;
    const branchEmail = `branch@${slug}.example`;
    await upsert(
      `INSERT INTO users (id, email, password_hash, role, name, restaurant_id, branch_id)
       VALUES ($1,$2,$3,'restaurant',$4,$5,$6)
       ON CONFLICT (email) DO UPDATE SET password_hash = EXCLUDED.password_hash, name = EXCLUDED.name,
         restaurant_id = EXCLUDED.restaurant_id, role = 'restaurant', branch_id = EXCLUDED.branch_id, status = TRUE`,
      [branchAdminUserId, branchEmail, hash, `${r.name} Branch Admin`, r.id, branchId],
    );

    // 5. Chef Record & User (KDS)
    const chefMetadata = JSON.stringify({
      pin_hash: chefPinHash,
      password_hash: hash,
    });

    await upsert(
      `INSERT INTO chefs (id, restaurant_id, name, email, phone, status, metadata)
       VALUES ($1,$2,$3,$4,$5,TRUE,$6::jsonb)
       ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, email = EXCLUDED.email, phone = EXCLUDED.phone,
         status = TRUE, metadata = COALESCE(chefs.metadata, '{}'::jsonb) || EXCLUDED.metadata`,
      [chefId, r.id, r.chefName, chefEmail, r.phone, chefMetadata],
    );

    await upsert(
      `INSERT INTO users (id, email, password_hash, role, name, restaurant_id, branch_id)
       VALUES ($1,$2,$3,'chef',$4,$5,$6)
       ON CONFLICT (email) DO UPDATE SET id = EXCLUDED.id, password_hash = EXCLUDED.password_hash,
         role = 'chef', name = EXCLUDED.name, restaurant_id = EXCLUDED.restaurant_id, branch_id = EXCLUDED.branch_id, status = TRUE`,
      [chefId, chefEmail, hash, r.chefName, r.id, branchId],
    );

    // 6. Deliveryman / Rider Record & User
    const riderMetadata = JSON.stringify({
      reg: `DEMO ${r.id.toUpperCase()}`,
      zones: [`${r.city} Central`],
      capacity: 3,
      password_hash: hash,
      available: true,
    });

    await upsert(
      `INSERT INTO deliverymen (id, restaurant_id, name, phone, email, vehicle, status, metadata)
       VALUES ($1,$2,$3,$4,$5,'Car','active',$6::jsonb)
       ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, phone = EXCLUDED.phone, email = EXCLUDED.email,
         vehicle = EXCLUDED.vehicle, status = 'active', metadata = COALESCE(deliverymen.metadata, '{}'::jsonb) || EXCLUDED.metadata`,
      [riderId, r.id, r.riderName, r.phone, riderEmail, riderMetadata],
    );

    await upsert(
      `INSERT INTO users (id, email, password_hash, role, name, restaurant_id, branch_id)
       VALUES ($1,$2,$3,'rider',$4,$5,$6)
       ON CONFLICT (email) DO UPDATE SET id = EXCLUDED.id, password_hash = EXCLUDED.password_hash,
         role = 'rider', name = EXCLUDED.name, restaurant_id = EXCLUDED.restaurant_id, branch_id = EXCLUDED.branch_id, status = TRUE`,
      [riderId, riderEmail, hash, r.riderName, r.id, branchId],
    );

    // 7. EPOS Till Terminal Login
    const eposUserId = r.id === 'r1' ? 'u_epos' : `u_${r.id}_epos`;
    await upsert(
      `INSERT INTO users (id, email, password_hash, role, name, restaurant_id, till_id, branch_id)
       VALUES ($1,$2,$3,'epos',$4,$5,$6,$7)
       ON CONFLICT (email) DO UPDATE SET password_hash = EXCLUDED.password_hash, role = 'epos',
         till_id = EXCLUDED.till_id, branch_id = EXCLUDED.branch_id, status = TRUE`,
      [eposUserId, tillEmail, hash, `${r.name} Till 1`, r.id, tillId, branchId],
    );

    // 8. Till Staff PINs
    const staffMembers = [
      [`ts_${r.id}_1`, 'Alex Khan', pin1234, 'manager', true],
      [`ts_${r.id}_2`, 'Sarah Johnson', pin2345, 'supervisor', true],
      [`ts_${r.id}_3`, 'Maria Clarke', pin3456, 'cashier', false],
      [`ts_${r.id}_4`, 'Omar Ali', pin4567, 'cashier', false],
    ];

    // For r1 maintain ts1..ts4 IDs for backward compatibility
    if (r.id === 'r1') {
      staffMembers[0][0] = 'ts1';
      staffMembers[1][0] = 'ts2';
      staffMembers[2][0] = 'ts3';
      staffMembers[3][0] = 'ts4';
    }

    for (const [staffId, staffName, ph, roleName, canApprove] of staffMembers) {
      await upsert(
        `INSERT INTO till_staff (id, restaurant_id, name, pin_hash, role, till_id, branch_id, status, data)
         VALUES ($1,$2,$3,$4,$5,$6,$7,TRUE,$8::jsonb)
         ON CONFLICT (id) DO UPDATE SET pin_hash = EXCLUDED.pin_hash, name = EXCLUDED.name, role = EXCLUDED.role,
           till_id = EXCLUDED.till_id, branch_id = EXCLUDED.branch_id, status = TRUE, data = EXCLUDED.data`,
        [staffId, r.id, staffName, ph, roleName, tillId, branchId, JSON.stringify({ can_approve: canApprove })],
      );
    }
  }

  // Porto Piri Piri Catalogue
  const porto = loadPortoSeed();

  if (!porto) {
    console.warn('PORTO_SEED not found — skipping catalogue');
  } else {
    console.log('Seeding Porto catalogue…');

    const colour = '#0b84f3';
    const text = '#ffffff';

    const cats = porto.categories.map((c, i) => ({
      id: `cat${i + 1}`,
      num: i + 1,
      name: c.name,
      image: c.image || null,
      colour,
      text_colour: text,
      priority: i + 1,
    }));

    for (const c of cats) {
      await upsert(
        `INSERT INTO categories (id, restaurant_id, num, name, image, colour, text_colour, priority, status)
         VALUES ($1,'r1',$2,$3,$4,$5,$6,$7,TRUE)
         ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, image = EXCLUDED.image, priority = EXCLUDED.priority`,
        [c.id, c.num, c.name, c.image, c.colour, c.text_colour, c.priority],
      );
    }

    const subs = (porto.subcategories || []).map((s, i) => {
      const parent = cats.find((c) => c.name === s[0]) || cats[0];
      return { id: `sub${i + 1}`, parent_id: parent.id, name: s[1] };
    });

    for (const s of subs) {
      await upsert(
        `INSERT INTO subcategories (id, restaurant_id, parent_id, name, status)
         VALUES ($1,'r1',$2,$3,TRUE)
         ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, parent_id = EXCLUDED.parent_id`,
        [s.id, s.parent_id, s.name],
      );
    }

    for (const a of porto.addons || []) {
      const id = typeof a === 'string' ? `ad_${a.replace(/\W+/g, '_').slice(0, 40)}` : a.id;
      const name = typeof a === 'string' ? a : a.name;
      const price = typeof a === 'object' ? Number(a.price || 0) : 0.6;

      await upsert(
        `INSERT INTO addons (id, restaurant_id, name, price, status)
         VALUES ($1,'r1',$2,$3,TRUE)
         ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, price = EXCLUDED.price`,
        [id, name, price],
      );
    }

    for (const [i, name] of (porto.cuisines || []).entries()) {
      await upsert(
        `INSERT INTO cuisines (id, restaurant_id, name, priority, status)
         VALUES ($1,'r1',$2,$3,TRUE)
         ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name`,
        [`cu${i + 1}`, name, i + 1],
      );
    }

    let n = 0;

    for (const p of porto.products || []) {
      const cat = cats.find((c) => c.name === p.category) || cats[0];
      const price = Number(p.price || 0);

      const data = {
        live_id: p.live_id,
        description: p.description || '',
        image: p.image || '',
        variations: p.variations || [],
        addons: p.addons || [],
        veg: !!p.veg,
        product_type: p.veg ? 'veg' : 'nonveg',
      };

      await upsert(
        `INSERT INTO products (id, restaurant_id, name, category_id, price, from_price, data, status, visible, description)
         VALUES ($1,'r1',$2,$3,$4,$5,$6::jsonb,TRUE,TRUE,$7)
         ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, category_id = EXCLUDED.category_id,
           price = EXCLUDED.price, from_price = EXCLUDED.from_price, data = EXCLUDED.data, description = EXCLUDED.description`,
        [p.id, p.name, cat.id, price, price, JSON.stringify(data), p.description || ''],
      );

      n++;
    }

    console.log(`  ${cats.length} categories, ${n} products`);
  }

  // Floor tables (Porto Piri Piri)
  const tables = [
    [1, 'area1', 'square', 2, 1, 1], [2, 'area1', 'square', 2, 3, 1], [3, 'area1', 'round', 4, 5, 1],
    [4, 'area1', 'rect', 6, 7, 1], [5, 'area1', 'round', 4, 1, 3], [6, 'area1', 'rect', 6, 3, 3],
    [7, 'area1', 'square', 4, 6, 3], [8, 'area1', 'rect', 8, 8, 3],
    [9, 'area2', 'round', 2, 1, 1], [10, 'area2', 'round', 2, 3, 1],
    [11, 'area2', 'square', 4, 5, 1], [12, 'area2', 'rect', 6, 2, 3],
    [13, 'area3', 'square', 2, 1, 1], [14, 'area3', 'square', 2, 1, 3], [15, 'area3', 'square', 2, 1, 5],
  ];

  for (const [areaId, name] of [
    ['area1', 'Main Hall'],
    ['area2', 'Patio'],
    ['area3', 'Window'],
  ]) {
    await upsert(
      `INSERT INTO areas (id, restaurant_id, name)
       VALUES ($1,'r1',$2)
       ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name`,
      [areaId, name],
    );
  }

  for (const t of tables) {
    await upsert(
      `INSERT INTO dining_tables (id, restaurant_id, number, area_id, shape, seats, pos_x, pos_y, active)
       VALUES ($1,'r1',$2,$3,$4,$5,$6,$7,TRUE)
       ON CONFLICT (id) DO UPDATE SET area_id = EXCLUDED.area_id, shape = EXCLUDED.shape, seats = EXCLUDED.seats`,
      [`T${t[0]}`, t[0], t[1], t[2], t[3], t[4], t[5]],
    );
  }

  await seedRestaurantPlatformData();

  console.log('Done.');
  console.log('  Password for all accounts:', DEMO_PASSWORD);
  console.log('  Super Admin: owner@cravedash.co.uk');
  console.log('  All restaurants seeded with Owner, Chef (PIN 5678), Rider, EPOS Till, and Staff (PINs 1234/2345/3456/4567)');

  await pool.end();
}

main().catch(async (e) => {
  console.error(e);

  try {
    await pool.end();
  } catch (closeError) {
    console.error('[seed-full] Failed to close database pool:', closeError);
  }

  process.exit(1);
});
