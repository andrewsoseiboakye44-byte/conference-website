-- ============================================================
-- Migration 017: System-Wide Audit Fixes (Schema, RLS, FKs, Triggers, Indexes)
-- Idempotent migration — safe to run cleanly on top of migrations 001-016.
-- ============================================================

-- 1. Add missing registration window/timeline columns to conference_settings
alter table public.conference_settings
  add column if not exists is_registration_open boolean default true,
  add column if not exists registration_start_date date,
  add column if not exists registration_end_date date,
  add column if not exists registration_closed_message text;

-- 2. Expand sms_logs.campaign_type check constraint to support all campaigns
alter table public.sms_logs
  drop constraint if exists sms_logs_campaign_type_check;

alter table public.sms_logs
  add constraint sms_logs_campaign_type_check
  check (campaign_type in (
    'auto_confirmation',
    'save_the_date_alert',
    'pre_event_reminder',
    'livestream_alert',
    'post_event_thank_you',
    'invite_contacts',
    'manual_send',
    'test_sms'
  ));

-- 3. Tighten check_ins deletion strictly to Admins (ushers cannot undo/delete check-ins)
drop policy if exists "Ushers and admins can undo check-ins" on public.check_ins;
drop policy if exists "Admins can delete check-ins" on public.check_ins;
create policy "Admins can delete check-ins"
  on public.check_ins for delete
  using (public.is_admin());

-- 4. Make remaining auth.users foreign keys delete-safe (ON DELETE SET NULL)
alter table public.sms_logs
  drop constraint if exists sms_logs_sent_by_fkey,
  add constraint sms_logs_sent_by_fkey
  foreign key (sent_by) references auth.users(id) on delete set null;

alter table public.sms_gateway_settings
  drop constraint if exists sms_gateway_settings_updated_by_fkey,
  add constraint sms_gateway_settings_updated_by_fkey
  foreign key (updated_by) references auth.users(id) on delete set null;

alter table public.conference_settings
  drop constraint if exists conference_settings_updated_by_fkey,
  add constraint conference_settings_updated_by_fkey
  foreign key (updated_by) references auth.users(id) on delete set null;

-- 5. Match invitation conversion on normalized last-9 digits (handles 024... vs 23324... formats)
create or replace function public.handle_registrant_conversion()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  new_norm text;
begin
  new_norm := right(regexp_replace(coalesce(NEW.contact_phone, ''), '\D', '', 'g'), 9);
  if new_norm = '' then
    return NEW;
  end if;

  update public.invitations
  set converted = true,
      registrant_id = NEW.id
  where converted = false
    and right(regexp_replace(coalesce(contact_phone, ''), '\D', '', 'g'), 9) = new_norm;

  return NEW;
end;
$$;

-- 6. Performance indexes for admin & usher analytics queries
create index if not exists profiles_role_active_idx on public.profiles (role, is_active);
create index if not exists registrants_registered_via_idx on public.registrants (registered_via, registered_by);
create index if not exists check_ins_checked_in_by_idx on public.check_ins (checked_in_by, checked_in_at);
create index if not exists usher_activity_usher_action_idx on public.usher_activity_log (usher_id, action, created_at);

-- 7. Security hardening: lock down registrant reads/updates from anonymous & non-admin callers
-- Removes the 60-second public SELECT window on registrants (public registration uses write-only insert)
drop policy if exists "Public registrants can read recent registration" on public.registrants;
-- Only Admin can update registrant check-in statuses (ushers cannot modify registrant rows)
drop policy if exists "Ushers can update check-in status" on public.registrants;
