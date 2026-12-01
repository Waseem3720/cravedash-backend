/**
 * Public delivery checks for the website, with no sign-in: whether a postcode is in a delivery area, and the fee for it.
 * The tenant comes from the restaurant_id query, like the other public catalogue reads. The fee rules are the same as
 * the order route's (customerTotals.js), so the price shown before checkout is the price charged.
 */
const express = require('express');
const pool = require('@cravedash/shared/src/db');
const { ok } = require('@cravedash/shared/src/response');
const asyncHandler = require('@cravedash/shared/src/asyncHandler');
const { badRequest } = require('@cravedash/shared/src/errors');
const { decryptKeysObject } = require('@cravedash/shared/src/secretsCrypto');
const { getProvider } = require('@cravedash/shared/src/providers');
const { loadOrderSettings, loadDeliveryAreas } = require('../orderSettings');
const { matchDeliveryArea, deliveryFee, round2 } = require('../customerTotals');

const router = express.Router();

function restaurantOf(req) {
  const id = String(req.query.restaurant_id || '').trim();
  if (!id) throw badRequest('restaurant_id is required');
  return id;
}

/** "Where should we deliver?" gate: is this postcode inside a delivery area, and what does it cost? */
router.get('/check-postcode', asyncHandler(async (req, res) => {
  const restaurant = restaurantOf(req);
  const postcode = String(req.query.postcode || '').trim();
  if (!postcode) throw badRequest('postcode is required');
  const area = matchDeliveryArea(postcode, await loadDeliveryAreas(restaurant));
  ok(res, {
    postcode,
    deliverable: Boolean(area),
    zone: area ? area.area_name : '',
    delivery_fee: area ? round2(area.delivery_charge) : null,
  });
}));

/** Delivery fee for a postcode and basket subtotal (0 when the free-delivery threshold is met). */
router.get('/delivery-fee', asyncHandler(async (req, res) => {
  const restaurant = restaurantOf(req);
  const postcode = String(req.query.postcode || '').trim();
  const subtotal = round2(req.query.subtotal);
  const area = postcode ? matchDeliveryArea(postcode, await loadDeliveryAreas(restaurant)) : null;
  const settings = await loadOrderSettings(restaurant);
  ok(res, {
    postcode,
    deliverable: Boolean(area),
    delivery_fee: deliveryFee({ orderType: 'delivery', subtotal, settings, area }),
  });
}));

/** Public postcode lookup for customer address dropdown on the website */
router.get('/postcode-lookup', asyncHandler(async (req, res) => {
  const restaurant = restaurantOf(req);
  const postcode = String(req.query.postcode || '').trim();
  if (!postcode) throw badRequest('postcode is required');

  const { rows } = await pool.query(
    'SELECT data FROM restaurant_blobs WHERE restaurant_id = $1 AND key = $2',
    [restaurant, 'integrations'],
  );
  const all = rows[0]?.data;
  const entry = all?.postcode;
  if (!entry?.enabled) {
    return ok(res, { enabled: false, addresses: [] });
  }

  const keys = decryptKeysObject(entry.keys || {});
  const provider = getProvider('postcode');
  if (!provider || typeof provider.lookup !== 'function') {
    return ok(res, { enabled: false, addresses: [] });
  }

  try {
    const result = await provider.lookup(keys, { postcode });
    ok(res, {
      enabled: true,
      ...result,
    });
  } catch (err) {
    ok(res, {
      enabled: true,
      error: err.message || 'Lookup failed',
      addresses: [],
    });
  }
}));

module.exports = router;
