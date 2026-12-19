-- Kitchen capacity is now counted in PLATES instead of abstract "prep points".
-- The columns keep their names (prep_points = plates). This converts data created before:
--   item weighing 2+ points per unit (a momo plate) → 1 plate; 0-1 point (drinks) → 0 plates;
--   size upgrades no longer add plates (a 10-pc plate is still one plate);
--   slot / branch limits divided by 4 (40 points ≈ 10 plates of steamed momos).

UPDATE products SET prep_points = CASE WHEN prep_points >= 2 THEN 1 ELSE 0 END;
UPDATE product_variants SET prep_points_delta = 0;

UPDATE order_items SET prep_points = CASE WHEN qty > 0 AND prep_points / qty >= 2 THEN qty ELSE 0 END;
UPDATE orders o SET prep_points = COALESCE((SELECT SUM(i.prep_points) FROM order_items i WHERE i.order_id = o.id), 0)
 WHERE o.surplus_offer_id IS NULL;
UPDATE slot_reservations r SET prep_points = o.prep_points FROM orders o WHERE o.id = r.order_id AND r.prep_points > 0;

UPDATE time_slots s SET
  used_prep_points = u.used,
  max_prep_points = GREATEST(CEIL(s.max_prep_points / 4.0)::int, u.used)
FROM (
  SELECT t.id, COALESCE((SELECT SUM(r.prep_points) FROM slot_reservations r WHERE r.slot_id = t.id AND r.status IN ('held','committed')), 0)::int AS used
    FROM time_slots t
) u
WHERE u.id = s.id;

UPDATE branches SET settings = jsonb_set(settings, '{maxPrepPoints}', to_jsonb(CEIL((settings->>'maxPrepPoints')::numeric / 4)::int))
 WHERE settings ? 'maxPrepPoints';
