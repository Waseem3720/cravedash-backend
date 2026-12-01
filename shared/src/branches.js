/**
 * Unified branch resolution and Main Branch lifecycle helpers.
 *
 * Branches may exist in:
 *   1. SQL `branches` table (authoritative relational store when migrated)
 *   2. `restaurants.data.branch_list` (restaurant profile JSON)
 *   3. `domain_docs` (domain 'ops', collection 'branches')
 *
 * All services read through `restaurantBranches` / `defaultBranchOf` so branch IDs
 * and default-branch resolution behave identically everywhere.
 */

function mainBranchIdFor(restaurantId) {
  return `br_${String(restaurantId)}_main`;
}

function isBranchActive(b) {
  return !(b && (b.status === false || b.status === 0 || b.status === 'false'));
}

function isMainBranchRecord(b) {
  if (!b || typeof b !== 'object') return false;
  const name = String(b.name || '').trim().toLowerCase();
  return Boolean(
    b.is_default === true ||
    b.isDefault === true ||
    b.type === 'Main' ||
    b.branch_type === 'Main' ||
    String(b.id) === 'main' ||
    name === 'main branch',
  );
}

async function queryBranchesTable(db, restaurant) {
  try {
    const { rows } = await db.query(
      'SELECT * FROM branches WHERE restaurant_id = $1 ORDER BY is_default DESC, created_at ASC, id ASC',
      [restaurant],
    );
    return rows.map((row) => {
      const extra = row.data && typeof row.data === 'object' && !Array.isArray(row.data) ? row.data : {};
      const isDefault = Boolean(row.is_default || extra.is_default || row.branch_type === 'Main' || extra.type === 'Main');
      return {
        ...extra,
        id: String(row.id),
        name: row.name || extra.name || String(row.id),
        status: isBranchActive(row),
        is_default: isDefault,
        type: extra.type || row.branch_type || (isDefault ? 'Main' : 'Branch'),
      };
    });
  } catch (err) {
    // 42P01 = undefined_table (if migration 002 hasn't run in an isolated test schema)
    if (err && err.code === '42P01') return [];
    throw err;
  }
}

function mergeBranchRecords(base, incoming) {
  const merged = { ...(base || {}), ...(incoming || {}) };
  const id = String(merged.id);
  const isDefault = Boolean(
    merged.is_default ||
    merged.isDefault ||
    merged.type === 'Main' ||
    merged.branch_type === 'Main' ||
    (base && base.is_default),
  );
  return {
    ...merged,
    id,
    name: (merged.name && String(merged.name).trim()) || (base && base.name) || id,
    status: incoming && incoming.status !== undefined ? isBranchActive(incoming) : isBranchActive(base),
    is_default: isDefault,
    type: merged.type || merged.branch_type || (isDefault ? 'Main' : 'Branch'),
  };
}

/**
 * Returns the merged, deduplicated branch list for a restaurant across all sources,
 * ordered with the default/Main branch first.
 */
async function restaurantBranches(db, restaurant) {
  const [{ rows: restRows }, { rows: docRows }, fromSql] = await Promise.all([
    db.query('SELECT data FROM restaurants WHERE id = $1', [restaurant]),
    db.query("SELECT data FROM domain_docs WHERE restaurant_id = $1 AND domain = 'ops' AND collection = 'branches'", [restaurant]),
    queryBranchesTable(db, restaurant),
  ]);
  const fromRestaurant = Array.isArray(restRows[0]?.data?.branch_list) ? restRows[0].data.branch_list : [];
  const fromPanel = Array.isArray(docRows[0]?.data) ? docRows[0].data : [];

  const byId = new Map();
  for (const source of [fromPanel, fromRestaurant, fromSql]) {
    for (const b of source) {
      if (!b || b.id === undefined || b.id === null || String(b.id).trim() === '') continue;
      const id = String(b.id).trim();
      byId.set(id, mergeBranchRecords(byId.get(id), { ...b, id }));
    }
  }

  const list = [...byId.values()];
  list.sort((a, b) => Number(Boolean(b.is_default)) - Number(Boolean(a.is_default)));
  return list;
}

async function isRestaurantBranch(db, restaurant, branch) {
  const list = await restaurantBranches(db, restaurant);
  return list.some((b) => b.id === String(branch));
}

function pickDefaultBranch(branches) {
  const list = Array.isArray(branches) ? branches : [];
  if (!list.length) return null;
  const active = list.filter(isBranchActive);
  const poolList = active.length ? active : list;
  return (
    poolList.find((b) => b.is_default || b.isDefault) ||
    poolList.find((b) => b.type === 'Main' || b.branch_type === 'Main') ||
    poolList[0]
  );
}

async function defaultBranchOf(db, restaurant) {
  const list = await restaurantBranches(db, restaurant);
  return pickDefaultBranch(list);
}

/**
 * Syncs a restaurant's branch list into the SQL `branches` table idempotently.
 */
async function syncBranchesTable(db, restaurantId, branchList) {
  const list = Array.isArray(branchList) ? branchList : [];
  for (const raw of list) {
    if (!raw || raw.id === undefined || raw.id === null || String(raw.id).trim() === '') continue;
    const id = String(raw.id).trim();
    const name = (raw.name && String(raw.name).trim()) || 'Main Branch';
    const status = isBranchActive(raw);
    const isDefault = Boolean(raw.is_default || raw.isDefault || raw.type === 'Main' || raw.branch_type === 'Main');
    const data = { ...raw, id, name, status, is_default: isDefault };
    try {
      await db.query(
        `INSERT INTO branches (restaurant_id, id, name, status, is_default, data)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb)
         ON CONFLICT (restaurant_id, id) DO UPDATE
           SET name = EXCLUDED.name,
               status = EXCLUDED.status,
               is_default = EXCLUDED.is_default,
               data = EXCLUDED.data,
               updated_at = NOW()`,
        [restaurantId, id, name, status, isDefault, JSON.stringify(data)],
      );
    } catch (err) {
      // Tolerate missing table or legacy 001 schema cleanly
      if (err && (err.code === '42P01' || err.code === '42703')) return;
      throw err;
    }
  }
}

async function runInTx(db, fn) {
  if (typeof db.connect !== 'function') {
    return fn(db);
  }
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => { });
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Ensures the given restaurant has an active default "Main Branch".
 * Safe, non-destructive, and idempotent: preserves existing branches and IDs,
 * prevents duplicates, and keeps `branches` table + `restaurants.data.branch_list` aligned.
 */
async function ensureMainBranch(db, restaurantId, opts = {}) {
  return runInTx(db, async (client) => {
    const { rows: restRows } = await client.query(
      'SELECT id, name, address, phone, email, data FROM restaurants WHERE id = $1 FOR UPDATE',
      [restaurantId],
    );
    if (!restRows[0]) return { created: false, branch: null, branches: [] };

    const rest = restRows[0];
    const restData = rest.data && typeof rest.data === 'object' && !Array.isArray(rest.data) ? { ...rest.data } : {};
    const existingBranches = await restaurantBranches(client, restaurantId);

    const existingMain = existingBranches.find(isMainBranchRecord) || null;
    let created = false;
    let mainBranch;
    let nextList;

    if (existingMain) {
      mainBranch = {
        ...existingMain,
        id: String(existingMain.id),
        name: (existingMain.name && String(existingMain.name).trim()) || 'Main Branch',
        type: existingMain.type || existingMain.branch_type || 'Main',
        branch_type: existingMain.branch_type || existingMain.type || 'Main',
        is_default: true,
        status: existingMain.status !== false && existingMain.status !== 0,
      };
      nextList = existingBranches.map((b) => (String(b.id) === mainBranch.id ? mainBranch : b));
    } else {
      created = true;
      mainBranch = {
        id: mainBranchIdFor(restaurantId),
        name: opts.defaultName || 'Main Branch',
        type: 'Main',
        branch_type: 'Main',
        is_default: true,
        status: true,
        address: rest.address || '',
        phone: rest.phone || '',
        email: rest.email || '',
        tills_need: 1,
        tills_give: 1,
      };
      nextList = [mainBranch, ...existingBranches];
    }

    await syncBranchesTable(client, restaurantId, nextList);

    const currentJsonList = Array.isArray(restData.branch_list) ? restData.branch_list : [];
    const needsJsonSync =
      created ||
      currentJsonList.length !== nextList.length ||
      !currentJsonList.some((b) => b && String(b.id) === mainBranch.id && b.is_default === true);

    if (needsJsonSync) {
      restData.branch_list = nextList;
      restData.branches = nextList.length;
      if (restData.max_branches == null || Number(restData.max_branches) < nextList.length) {
        restData.max_branches = nextList.length;
      }
      await client.query(
        'UPDATE restaurants SET data = $2::jsonb, updated_at = NOW() WHERE id = $1',
        [restaurantId, JSON.stringify(restData)],
      );
    }

    return { created, branch: mainBranch, branches: nextList };
  });
}

module.exports = {
  mainBranchIdFor,
  isBranchActive,
  isMainBranchRecord,
  restaurantBranches,
  isRestaurantBranch,
  pickDefaultBranch,
  defaultBranchOf,
  syncBranchesTable,
  ensureMainBranch,
};
