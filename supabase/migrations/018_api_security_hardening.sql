-- ============================================================
-- Migration 018: API, Storage & Secret Credential Hardening
-- Idempotent migration — safe to run on top of migrations 001-017.
-- ============================================================

-- 1. Remove public/anon read access to active SMS gateway credentials
drop policy if exists "Allow reading active gateway for dispatch" on public.sms_gateway_settings;
drop function if exists public.get_active_sms_gateway_for_dispatch();

-- 2. Tighten auto_confirmation sms_logs insert policy (anon inserts no longer allowed;
--    server /api/send-sms uses service_role and ushers/admins are authenticated)
drop policy if exists "Allow recording auto_confirmation sms logs" on public.sms_logs;
create policy "Ushers can log auto_confirmation sms"
  on public.sms_logs
  for insert
  with check (public.is_usher_or_admin() and campaign_type = 'auto_confirmation');

-- 3. Scrub any legacy plaintext sms_gateway credentials from conference_settings.daily_time
do $$
declare
  rec record;
  parsed jsonb;
  cleaned jsonb;
  key_count integer;
begin
  for rec in
    select id, daily_time
    from public.conference_settings
    where daily_time is not null
      and left(btrim(daily_time), 1) = '{'
  loop
    begin
      parsed := rec.daily_time::jsonb;
      if parsed ? 'sms_gateway' then
        cleaned := parsed - 'sms_gateway';
        select count(*) into key_count from jsonb_object_keys(cleaned);
        update public.conference_settings
        set daily_time = case
          when key_count = 0 then ''
          when key_count = 1 and (cleaned ? 'summary') then coalesce(cleaned->>'summary', '')
          else cleaned::text
        end
        where id = rec.id;
      end if;
    exception when others then
      null;
    end;
  end loop;
end $$;

-- 4. Restrict conference-assets storage bucket writes strictly to Admins
drop policy if exists "Authenticated users can upload conference-assets" on storage.objects;
drop policy if exists "Admins can upload conference-assets" on storage.objects;
create policy "Admins can upload conference-assets"
  on storage.objects for insert
  to authenticated
  with check (bucket_id = 'conference-assets' and public.is_admin());

drop policy if exists "Authenticated users can update conference-assets" on storage.objects;
drop policy if exists "Admins can update conference-assets" on storage.objects;
create policy "Admins can update conference-assets"
  on storage.objects for update
  to authenticated
  using (bucket_id = 'conference-assets' and public.is_admin())
  with check (bucket_id = 'conference-assets' and public.is_admin());

drop policy if exists "Authenticated users can delete conference-assets" on storage.objects;
drop policy if exists "Admins can delete conference-assets" on storage.objects;
create policy "Admins can delete conference-assets"
  on storage.objects for delete
  to authenticated
  using (bucket_id = 'conference-assets' and public.is_admin());

-- 5. Lock search_path on security definer role helpers
create or replace function public.is_admin()
returns boolean
language sql
security definer
stable
set search_path = public
as $$
  select exists (
    select 1 from public.profiles
    where id = auth.uid() and role = 'admin' and is_active = true
  );
$$;

create or replace function public.is_usher_or_admin()
returns boolean
language sql
security definer
stable
set search_path = public
as $$
  select exists (
    select 1 from public.profiles
    where id = auth.uid() and role in ('admin', 'usher') and is_active = true
  );
$$;
