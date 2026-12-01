/**
 * Safe, idempotent reconciliation for existing restaurants:
 *   - Finds restaurants missing a default Main Branch.
 *   - Creates "Main Branch" only when missing (never duplicates existing branches).
 *   - Preserves existing branch IDs, product/category assignments, and branch pricing.
 *   - Syncs branch metadata into the SQL `branches` table and `restaurants.data.branch_list`.
 *   - Backfills unassigned master categories and master products to Main Branch (with
 *     price = NULL so master pricing is used) ONLY when Main Branch has 0 existing assignments
 *     yet (or when `--assign-all-masters` is passed), using ON CONFLICT DO NOTHING so existing
 *     assignments and overrides are never overwritten.
 *
 * Dry run by default; pass `--apply` to persist changes.
 */
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../.env') });
const pool = require('../shared/src/db');
const { restaurantBranches, isMainBranchRecord, ensureMainBranch, mainBranchIdFor } = require('../shared/src/branches');

async function countAssignments(db, restaurantId, branchId) {
  const [{ rows: catRows }, { rows: prodRows }] = await Promise.all([
    db.query('SELECT COUNT(*)::int AS n FROM category_branch_assignments WHERE restaurant_id = $1 AND branch_id = $2', [restaurantId, branchId]),
    db.query('SELECT COUNT(*)::int AS n FROM product_branch_assignments WHERE restaurant_id = $1 AND branch_id = $2', [restaurantId, branchId]),
  ]);
  return {
    categories: catRows[0]?.n || 0,
    products: prodRows[0]?.n || 0,
  };
}

async function countMasters(db, restaurantId) {
  const [{ rows: catRows }, { rows: prodRows }] = await Promise.all([
    db.query('SELECT COUNT(*)::int AS n FROM categories WHERE restaurant_id = $1 AND branch_id IS NULL', [restaurantId]),
    db.query('SELECT COUNT(*)::int AS n FROM products WHERE restaurant_id = $1 AND branch_id IS NULL', [restaurantId]),
  ]);
  return {
    categories: catRows[0]?.n || 0,
    products: prodRows[0]?.n || 0,
  };
}

async function main() {
  const apply = process.argv.includes('--apply');
  const assignAllMasters = process.argv.includes('--assign-all-masters');
  const { rows: restaurants } = await pool.query('SELECT id, name FROM restaurants ORDER BY id');

  let alreadyHadMain = 0;
  let createdMain = 0;
  let syncedExisting = 0;
  let assignedCategories = 0;
  let assignedProducts = 0;

  for (const r of restaurants) {
    if (!apply) {
      const branches = await restaurantBranches(pool, r.id);
      const main = branches.find(isMainBranchRecord);
      const targetBranchId = main ? String(main.id) : mainBranchIdFor(r.id);
      const [existingAssign, masters] = await Promise.all([
        countAssignments(pool, r.id, targetBranchId),
        countMasters(pool, r.id),
      ]);
      const willAssignCats = (existingAssign.categories === 0 || assignAllMasters) ? masters.categories : 0;
      const willAssignProds = (existingAssign.products === 0 || assignAllMasters) ? masters.products : 0;

      if (main) {
        alreadyHadMain += 1;
        console.log(
          `[DRY RUN] ${r.id} (${r.name}): Main Branch present -> ${main.id} (${main.name}) | ` +
          `master cats=${masters.categories} (assigned=${existingAssign.categories}, would_backfill=${willAssignCats}), ` +
          `master prods=${masters.products} (assigned=${existingAssign.products}, would_backfill=${willAssignProds})`,
        );
      } else {
        createdMain += 1;
        console.log(
          `[DRY RUN] ${r.id} (${r.name}): MISSING Main Branch -> would create ${targetBranchId} ("Main Branch") | ` +
          `would assign cats=${willAssignCats}, prods=${willAssignProds}`,
        );
      }
      continue;
    }

    const res = await ensureMainBranch(pool, r.id);
    if (!res.branch) continue;
    const branchId = String(res.branch.id);
    if (res.created) createdMain += 1;
    else {
      alreadyHadMain += 1;
      syncedExisting += 1;
    }

    const existingAssign = await countAssignments(pool, r.id, branchId);
    let catAdded = 0;
    let prodAdded = 0;

    if (res.created || existingAssign.categories === 0 || assignAllMasters) {
      const { rowCount } = await pool.query(
        `INSERT INTO category_branch_assignments (restaurant_id, category_id, branch_id, active, assigned_by)
         SELECT $1, id, $2, TRUE, 'reconcile'
           FROM categories
          WHERE restaurant_id = $1 AND branch_id IS NULL
         ON CONFLICT (category_id, branch_id) DO NOTHING`,
        [r.id, branchId],
      );
      catAdded = rowCount || 0;
      assignedCategories += catAdded;
    }

    if (res.created || existingAssign.products === 0 || assignAllMasters) {
      const { rowCount } = await pool.query(
        `INSERT INTO product_branch_assignments (restaurant_id, product_id, branch_id, price, active, assigned_by)
         SELECT $1, id, $2, NULL, TRUE, 'reconcile'
           FROM products
          WHERE restaurant_id = $1 AND branch_id IS NULL
         ON CONFLICT (product_id, branch_id) DO NOTHING`,
        [r.id, branchId],
      );
      prodAdded = rowCount || 0;
      assignedProducts += prodAdded;
    }

    console.log(
      `[APPLIED] ${r.id} (${r.name}): ${res.created ? 'created' : 'preserved'} Main Branch ${branchId} ("${res.branch.name}") | ` +
      `assigned master categories=${catAdded}, products=${prodAdded}`,
    );
  }

  console.log(
    `${apply ? 'APPLIED' : 'DRY RUN'} summary across ${restaurants.length} restaurant(s): ` +
    `existing_main=${alreadyHadMain}, missing_or_created=${createdMain}` +
    (apply ? `, synced=${syncedExisting}, assigned_categories=${assignedCategories}, assigned_products=${assignedProducts}` : ''),
  );
  await pool.end();
}

main().catch((err) => {
  console.error('[reconcile-default-branches] failed:', err);
  process.exit(1);
});
