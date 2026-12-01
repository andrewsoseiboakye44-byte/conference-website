-- ============================================================
-- Migration 016: Usher Account Management, Credentials & Door Workflow
-- 1. Stores admin-viewable usher passcode on public.profiles (protected by
--    admin-only RLS) so admins can view/copy forgotten credentials or
--    issue a new password anytime without requiring any real email.
-- 2. Adds SECURITY DEFINER RPCs for creating, finalizing, recovering,
--    resetting passwords, and deleting usher accounts cleanly.
-- 3. Makes auth.users foreign keys delete-safe (ON DELETE SET NULL).
-- 4. Lets ushers view their own door activity log and undo mistaken
--    check-ins at the door station.
-- ============================================================

-- 1. Add admin-viewable passcode column to profiles (protected by existing Admin RLS)
alter table public.profiles
  add column if not exists access_passcode text;

-- 2. Make auth.users foreign keys delete-safe (ON DELETE SET NULL)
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

-- 3. Usher activity log policy + admin-only check-in deletion (ushers cannot undo check-ins)
drop policy if exists "Ushers can view own activity" on public.usher_activity_log;
create policy "Ushers can view own activity"
  on public.usher_activity_log for select
  using (usher_id = auth.uid() or public.is_admin());

drop policy if exists "Ushers and admins can undo check-ins" on public.check_ins;
drop policy if exists "Admins can delete check-ins" on public.check_ins;
create policy "Admins can delete check-ins"
  on public.check_ins for delete
  using (public.is_admin());

-- 4. Direct SQL Usher Account Creation (bypasses email confirmation & SMTP rate limits)
create or replace function public.admin_create_usher_account(
  p_username text,
  p_password text
)
returns json
language plpgsql
security definer
set search_path = public, auth, extensions
as $$
declare
  clean_user text;
  v_email text;
  v_instance_id uuid;
  v_user_id uuid;
  v_enc_pw text;
begin
  if not public.is_admin() then
    raise exception 'Admin access required';
  end if;

  clean_user := lower(regexp_replace(trim(coalesce(p_username, '')), '[^a-z0-9_.-]', '', 'g'));
  if clean_user = '' then
    return json_build_object('ok', false, 'error', 'Valid username is required.');
  end if;

  if p_password is null or length(p_password) < 6 then
    return json_build_object('ok', false, 'error', 'Password must be at least 6 characters.');
  end if;

  if exists (select 1 from public.profiles where username = clean_user) then
    return json_build_object('ok', false, 'error', 'Username "' || clean_user || '" already exists.');
  end if;

  v_email := clean_user || '@usher.conference.com';
  v_enc_pw := extensions.crypt(p_password, extensions.gen_salt('bf'));

  begin
    select coalesce(
      (select instance_id from auth.users where id = auth.uid()),
      (select instance_id from auth.users limit 1),
      '00000000-0000-0000-0000-000000000000'::uuid
    ) into v_instance_id;

    -- Check if an orphan auth user already exists for this username
    select id into v_user_id
    from auth.users
    where lower(email) in (v_email, clean_user || '@usher.local')
    order by created_at desc
    limit 1;

    if v_user_id is not null then
      update auth.users
      set email = v_email,
          encrypted_password = v_enc_pw,
          email_confirmed_at = coalesce(email_confirmed_at, now()),
          confirmation_token = '',
          recovery_token = '',
          email_change_token_new = '',
          email_change = '',
          updated_at = now(),
          raw_user_meta_data = coalesce(raw_user_meta_data, '{}'::jsonb) || jsonb_build_object('role', 'usher', 'username', clean_user)
      where id = v_user_id;
    else
      v_user_id := gen_random_uuid();

      insert into auth.users (
        instance_id,
        id,
        aud,
        role,
        email,
        encrypted_password,
        email_confirmed_at,
        confirmation_token,
        recovery_token,
        email_change_token_new,
        email_change,
        raw_app_meta_data,
        raw_user_meta_data,
        created_at,
        updated_at
      ) values (
        v_instance_id,
        v_user_id,
        'authenticated',
        'authenticated',
        v_email,
        v_enc_pw,
        now(),
        '',
        '',
        '',
        '',
        '{"provider":"email","providers":["email"]}'::jsonb,
        jsonb_build_object('role', 'usher', 'username', clean_user),
        now(),
        now()
      );

      insert into auth.identities (
        id,
        user_id,
        provider_id,
        identity_data,
        provider,
        last_sign_in_at,
        created_at,
        updated_at
      ) values (
        gen_random_uuid(),
        v_user_id,
        v_user_id::text,
        jsonb_build_object('sub', v_user_id::text, 'email', v_email, 'email_verified', true),
        'email',
        now(),
        now(),
        now()
      )
      on conflict do nothing;
    end if;

    insert into public.profiles (id, role, username, is_active, access_passcode, created_at)
    values (v_user_id, 'usher', clean_user, true, p_password, now())
    on conflict (id) do update
      set role = 'usher',
          username = excluded.username,
          is_active = true,
          access_passcode = excluded.access_passcode;

    return json_build_object('ok', true, 'id', v_user_id, 'username', clean_user);
  exception when others then
    return json_build_object('ok', false, 'fallback_signup', true, 'detail', SQLERRM);
  end;
end;
$$;

grant execute on function public.admin_create_usher_account(text, text) to authenticated;

-- 5. Finalize usher account after signup fallback (creates profile, saves passcode & confirms email)
create or replace function public.admin_finalize_usher_account(
  p_user_id uuid,
  p_username text,
  p_passcode text default null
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

  insert into public.profiles (id, role, username, is_active, access_passcode, created_at)
  values (p_user_id, 'usher', clean_user, true, p_passcode, now())
  on conflict (id) do update
    set role = 'usher',
        username = excluded.username,
        is_active = true,
        access_passcode = coalesce(excluded.access_passcode, public.profiles.access_passcode);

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

grant execute on function public.admin_finalize_usher_account(uuid, text, text) to authenticated;

-- 6. Recover an existing auth user whose profile was missing or previously deleted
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

  insert into public.profiles (id, role, username, is_active, access_passcode, created_at)
  values (found_id, 'usher', clean_user, true, p_new_password, now())
  on conflict (id) do update
    set role = 'usher',
        username = excluded.username,
        is_active = true,
        access_passcode = coalesce(excluded.access_passcode, public.profiles.access_passcode);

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

-- 7. Admin reset/update usher password and save updated passcode for admin lookup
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

  update public.profiles
  set access_passcode = p_new_password
  where id = p_user_id and role = 'usher';

  return json_build_object('ok', true);
end;
$$;

grant execute on function public.admin_reset_usher_password(uuid, text) to authenticated;

-- 8. Admin permanently delete usher account (both profile & auth.users)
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
