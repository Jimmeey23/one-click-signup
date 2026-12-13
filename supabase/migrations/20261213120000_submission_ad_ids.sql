-- Ad-level attribution ids, lifted from the landing-page URL at insert time.
-- Additive and nullable: existing rows and queries are unaffected.
-- APPLY THIS BEFORE DEPLOYING THE MATCHING APP CODE: the app only sends these
-- columns when the landing page carried a value, but a value sent to a database
-- without the column would make PostgREST reject that row.
alter table public.signup_submissions
  add column if not exists ad_id text,
  add column if not exists adset_id text,
  add column if not exists adgroup_id text,
  add column if not exists campaign_id text,
  add column if not exists gbraid text,
  add column if not exists wbraid text,
  add column if not exists site_source text,
  add column if not exists placement text;

alter table public.partial_submissions
  add column if not exists ad_id text,
  add column if not exists adset_id text,
  add column if not exists adgroup_id text,
  add column if not exists campaign_id text,
  add column if not exists gbraid text,
  add column if not exists wbraid text,
  add column if not exists site_source text,
  add column if not exists placement text;

create index if not exists signup_submissions_ad_id_idx on public.signup_submissions (ad_id) where ad_id is not null;
create index if not exists signup_submissions_campaign_id_idx on public.signup_submissions (campaign_id) where campaign_id is not null;
