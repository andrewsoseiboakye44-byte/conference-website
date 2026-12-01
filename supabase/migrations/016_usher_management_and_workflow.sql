-- ============================================================
-- Migration 016: Usher Account Management & Door Workflow Fixes
-- 1. Adds admin-only SECURITY DEFINER RPCs so admins can finalize,
--    recover orphan auth accounts, reset passwords, and delete
--    usher accounts reliably even without external Edge Functions.
-- 2. Updates foreign keys referencing auth.users(id) to ON DELETE SET NULL
--    so deleting an usher account never fails due to past activity logs.
-- 3. Lets ushers view their own door activity log and undo mistaken
--    check-ins recorded at the door station.
-- ============================================================

-- 1. Make auth.users foreign keys delete-safe (ON DELETE SET NULL)
alter table public.registrants
  drop constraint if exists registrants_registered_by_fkey,
  add constraint registrants_registered_by_fkey
  foreign key (registered_by) references auth.users(id) on delete set null;

alter table public.check_ins
  drop constraint if exists check_ins_checked_in_by_fkey,
  add constraint check_ins_checked_in_by_fkey
  foreign key (checked_in_by) references auth.users(id) on delete set null;

alter table public.invitations
  drop constraint if exists invitations_uploaded_by_fkey,
  add constraint invitations_uploaded_by_fkey
  foreign key (uploaded_by) references auth.users(id) on delete set null;

alter table public.usher_activity_log
  drop constraint if exists usher_activity_log_usher_id_fkey,
  add constraint usher_activity_log_usher_id_fkey
  foreign key (usher_id) references auth.users(id) on delete set null;

-- 2. Usher RLS policies for door station feed & undo mistake
drop policy if exists "Ushers can view own activity" on public.usher_activity_log;
create policy "Ushers can view own activity"
  on public.usher_activity_log for select
  using (usher_id = auth.uid() or public.is_admin());

drop policy if exists "Ushers and admins can undo check-ins" on public.check_ins;
create policy "Ushers and admins can undo check-ins"
  on public.check_ins for delete
  using (public.is_usher_or_admin());

-- 3. Finalize usher account after signup (creates profile & confirms email)
create or replace function public.admin_finalize_usher_account(
  p_user_id uuid,
  p_username text
)
returns json
language plpgsql
security definer
set search_path = public, auth, extensions
as $$
declare
  clean_user text;
begin
  if not public.is_admin() then
    raise exception 'Admin access required';
  end if;

  clean_user := lower(regexp_replace(trim(coalesce(p_username, '')), '[^a-z0-9_.-]', '', 'g'));
  if clean_user = '' then
    raise exception 'Valid username is required';
  end if;

  insert into public.profiles (id, role, username, is_active, created_at)
  values (p_user_id, 'usher', clean_user, true, now())
  on conflict (id) do update
    set role = 'usher',
        username = excluded.username,
        is_active = true;

  -- Confirm auth user email immediately so usher can sign in right away
  begin
    update auth.users
    set email_confirmed_at = coalesce(email_confirmed_at, now()),
        confirmation_token = '',
        raw_user_meta_data = coalesce(raw_user_meta_data, '{}'::jsonb) || jsonb_build_object('role', 'usher', 'username', clean_user)
    where id = p_user_id;
  exception when insufficient_privilege then
    null;
  end;

  return json_build_object('ok', true, 'id', p_user_id, 'username', clean_user);
end;
$$;

grant execute on function public.admin_finalize_usher_account(uuid, text) to authenticated;

-- 4. Recover an existing auth user whose profile was missing or previously deleted
create or replace function public.admin_recover_orphan_usher(
  p_username text,
  p_new_password text default null
)
returns json
language plpgsql
security definer
set search_path = public, auth, extensions
as $$
declare
  clean_user text;
  found_id uuid;
begin
  if not public.is_admin() then
    raise exception 'Admin access required';
  end if;

  clean_user := lower(regexp_replace(trim(coalesce(p_username, '')), '[^a-z0-9_.-]', '', 'g'));
  if clean_user = '' then
    raise exception 'Valid username is required';
  end if;

  begin
    select id into found_id
    from auth.users
    where lower(email) in (
      clean_user || '@usher.conference.com',
      clean_user || '@usher.local'
    )
    order by created_at desc
    limit 1;
  exception when insufficient_privilege then
    return json_build_object('ok', false, 'reason', 'insufficient_privilege');
  end;

  if found_id is null then
    return json_build_object('ok', false, 'reason', 'not_found');
  end if;

  insert into public.profiles (id, role, username, is_active, created_at)
  values (found_id, 'usher', clean_user, true, now())
  on conflict (id) do update
    set role = 'usher',
        username = excluded.username,
        is_active = true;

  begin
    if p_new_password is not null and length(p_new_password) >= 6 then
      update auth.users
      set encrypted_password = extensions.crypt(p_new_password, extensions.gen_salt('bf')),
          email_confirmed_at = coalesce(email_confirmed_at, now()),
          confirmation_token = '',
          updated_at = now(),
          raw_user_meta_data = coalesce(raw_user_meta_data, '{}'::jsonb) || jsonb_build_object('role', 'usher', 'username', clean_user)
      where id = found_id;
    else
      update auth.users
      set email_confirmed_at = coalesce(email_confirmed_at, now()),
          confirmation_token = '',
          updated_at = now(),
          raw_user_meta_data = coalesce(raw_user_meta_data, '{}'::jsonb) || jsonb_build_object('role', 'usher', 'username', clean_user)
      where id = found_id;
    end if;
  exception when insufficient_privilege then
    null;
  end;

  return json_build_object('ok', true, 'recovered', true, 'id', found_id, 'username', clean_user);
end;
$$;

grant execute on function public.admin_recover_orphan_usher(text, text) to authenticated;

-- 5. Admin reset usher password directly via database RPC
create or replace function public.admin_reset_usher_password(
  p_user_id uuid,
  p_new_password text
)
returns json
language plpgsql
security definer
set search_path = public, auth, extensions
as $$
begin
  if not public.is_admin() then
    raise exception 'Admin access required';
  end if;

  if p_new_password is null or length(p_new_password) < 6 then
    raise exception 'Password must be at least 6 characters';
  end if;

  update auth.users
  set encrypted_password = extensions.crypt(p_new_password, extensions.gen_salt('bf')),
      email_confirmed_at = coalesce(email_confirmed_at, now()),
      updated_at = now()
  where id = p_user_id;

  if not found then
    return json_build_object('ok', false, 'error', 'Usher auth user not found');
  end if;

  return json_build_object('ok', true);
end;
$$;

grant execute on function public.admin_reset_usher_password(uuid, text) to authenticated;

-- 6. Admin permanently delete usher account (both profile & auth.users)
create or replace function public.admin_delete_usher_account(
  p_user_id uuid
)
returns json
language plpgsql
security definer
set search_path = public, auth
as $$
begin
  if not public.is_admin() then
    raise exception 'Admin access required';
  end if;

  update public.registrants set registered_by = null where registered_by = p_user_id;
  update public.check_ins set checked_in_by = null where checked_in_by = p_user_id;
  update public.invitations set uploaded_by = null where uploaded_by = p_user_id;
  update public.usher_activity_log set usher_id = null where usher_id = p_user_id;

  delete from public.profiles where id = p_user_id and role = 'usher';

  begin
    delete from auth.users where id = p_user_id;
  exception when insufficient_privilege then
    null;
  end;

  return json_build_object('ok', true);
end;
$$;

grant execute on function public.admin_delete_usher_account(uuid) to authenticated;
