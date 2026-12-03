-- A product worn only by one age group's teams (first: Wolves' SLG women's jersey, 2026-12-03).
-- When set, the widget lists only that age group's teams for the product, and for "SLG" it
-- always checks the club's SLG number pool, whichever team (or none) the buyer picks.
-- Null (every other product) = unchanged behaviour.
alter table shopify_product_club_map add column if not exists only_age_group text;

comment on column shopify_product_club_map.only_age_group is
  'Product worn only by teams of this age group (e.g. SLG). Widget shows only those teams and, for SLG, always checks the club SLG number pool. Null = all teams.';

update shopify_product_club_map
   set only_age_group = 'SLG', updated_at = now()
 where shopify_product_id = '15518697226539'
   and club_id = 'ffdf0cca-757a-491a-b43f-ae04aa8f5d47';
