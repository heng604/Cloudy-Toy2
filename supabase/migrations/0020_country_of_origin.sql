-- Country of origin on the Add / Edit Product window. Safe to run more than once.
alter table public.products add column if not exists country_of_origin text;
