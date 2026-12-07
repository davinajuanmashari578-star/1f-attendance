-- 1C ATTENDANCE SYSTEM V4 (FINAL: 4 DIGIT NIM, FAST LOOKUP, & ANTI-TIMEOUT CSV)

create extension if not exists pgcrypto with schema extensions;

-- Naikkan batas waktu proses API menjadi 60 detik agar tidak timeout saat upload massal
alter role authenticator set statement_timeout = '60s';
notify pgrst, 'reload config';

-- ADMIN
create table if not exists public.admins (
  user_id uuid primary key references auth.users(id) on delete cascade,
  created_at timestamptz not null default now()
);

-- PESERTA
create table if not exists public.participants (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  code_hash text not null,
  code_lookup text,
  active boolean not null default true,
  created_at timestamptz not null default now()
);

alter table public.participants add column if not exists code_lookup text;

create index if not exists participants_name_idx on public.participants(lower(name));
create index if not exists participants_code_lookup_idx on public.participants(code_lookup);

-- IKATAN PERANGKAT: satu akun <-> satu identitas browser.
create table if not exists public.participant_devices (
  id uuid primary key default gen_random_uuid(),
  participant_id uuid not null unique
    references public.participants(id) on delete cascade,
  device_key_hash text not null unique,
  bound_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.participant_devices enable row level security;
revoke all on public.participant_devices from anon, authenticated;

-- KEGIATAN
create table if not exists public.events (
  id uuid primary key default gen_random_uuid(),
  title text not null,
  start_at timestamptz not null,
  late_after timestamptz not null,
  end_at timestamptz not null,
  is_open boolean not null default true,
  created_at timestamptz not null default now(),
  constraint valid_event_window check (
    start_at < end_at and start_at <= late_after and late_after <= end_at
  )
);
create index if not exists events_window_idx on public.events(is_open, start_at, end_at);

-- REKAP ABSENSI
create table if not exists public.attendance (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.events(id) on delete cascade,
  participant_id uuid not null references public.participants(id) on delete cascade,
  status text not null check (status in ('Hadir','Terlambat','Izin','Sakit')),
  note text,
  created_at timestamptz not null default now(),
  unique(event_id, participant_id)
);
create index if not exists attendance_event_idx on public.attendance(event_id);

-- QR TOKEN: token asli tidak pernah disimpan, hanya hash bcrypt.
create table if not exists public.qr_challenges (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.events(id) on delete cascade,
  token_hash text not null,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);
create index if not exists qr_challenges_event_idx on public.qr_challenges(event_id, expires_at desc);

-- RLS
alter table public.admins enable row level security;
alter table public.participants enable row level security;
alter table public.events enable row level security;
alter table public.attendance enable row level security;
alter table public.qr_challenges enable row level security;

revoke all on public.admins, public.participants, public.events, public.attendance, public.qr_challenges from anon, authenticated;
grant select, insert, update, delete on public.participants, public.events to authenticated;
grant select, update on public.attendance to authenticated;
grant select on public.admins to authenticated;

-- Fungsi pemeriksa admin.
create or replace function public.is_current_user_admin()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (select 1 from public.admins a where a.user_id = auth.uid());
$$;

drop policy if exists admins_read_self on public.admins;
create policy admins_read_self on public.admins
for select to authenticated using (user_id = auth.uid());

drop policy if exists admin_manage_participants on public.participants;
create policy admin_manage_participants on public.participants
for all to authenticated
using (public.is_current_user_admin())
with check (public.is_current_user_admin());

drop policy if exists admin_manage_events on public.events;
create policy admin_manage_events on public.events
for all to authenticated
using (public.is_current_user_admin())
with check (public.is_current_user_admin());

drop policy if exists admin_read_attendance on public.attendance;
create policy admin_read_attendance on public.attendance
for select to authenticated using (public.is_current_user_admin());

drop policy if exists admin_update_attendance on public.attendance;
create policy admin_update_attendance on public.attendance
for update to authenticated
using (public.is_current_user_admin())
with check (public.is_current_user_admin());

-- 1. Lookup otomatis nama peserta berdasarkan 4 digit terakhir NIM
create or replace function public.lookup_participant_by_code(p_code text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid;
  v_name text;
  v_clean_code text := trim(coalesce(p_code, ''));
begin
  if length(v_clean_code) < 4 then
    return jsonb_build_object('ok', false);
  end if;

  select p.id, p.name into v_id, v_name
  from public.participants p
  where p.active = true
    and (
      p.code_lookup = encode(extensions.digest(v_clean_code, 'sha256'), 'hex')
      or (p.code_lookup is null and p.code_hash = extensions.crypt(v_clean_code, p.code_hash))
    )
  limit 1;

  if v_id is null then
    return jsonb_build_object('ok', false);
  end if;

  return jsonb_build_object(
    'ok', true,
    'name', v_name
  );
end;
$$;

-- 2. Login peserta sekaligus mengikat perangkat browser pertama kali (4 digit NIM)
create or replace function public.participant_login_with_device(
  p_name text, p_code text, p_device_key text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid;
  v_name text;
  v_code_hash text;
  v_clean_code text := trim(coalesce(p_code, ''));
  v_device_hash text;
  v_existing_hash text;
begin
  if nullif(trim(p_name), '') is null
     or length(v_clean_code) < 4
     or length(coalesce(p_device_key, '')) < 32 then
    return jsonb_build_object('ok', false, 'message', 'Data login atau identitas perangkat tidak valid.');
  end if;

  select p.id, p.name, p.code_hash into v_id, v_name, v_code_hash
  from public.participants p
  where p.active = true
    and lower(trim(p.name)) = lower(trim(p_name))
    and (
      p.code_lookup = encode(extensions.digest(v_clean_code, 'sha256'), 'hex')
      or p.code_hash = extensions.crypt(v_clean_code, p.code_hash)
    )
  limit 1;

  if v_id is null or v_code_hash <> extensions.crypt(v_clean_code, v_code_hash) then
    return jsonb_build_object('ok', false, 'message', 'Nama atau kode akses tidak valid.');
  end if;

  v_device_hash := encode(extensions.digest(p_device_key, 'sha256'), 'hex');

  perform 1 from public.participants p where p.id = v_id for update;

  select d.device_key_hash into v_existing_hash
  from public.participant_devices d
  where d.participant_id = v_id;

  if v_existing_hash is not null and v_existing_hash <> v_device_hash then
    return jsonb_build_object('ok', false,
      'message', 'Akun ini sudah terikat ke perangkat lain. Hubungi admin untuk reset perangkat.');
  end if;

  insert into public.participant_devices(participant_id, device_key_hash)
  values (v_id, v_device_hash)
  on conflict (participant_id) do nothing;

  select d.device_key_hash into v_existing_hash
  from public.participant_devices d
  where d.participant_id = v_id;

  if v_existing_hash is distinct from v_device_hash then
    return jsonb_build_object('ok', false,
      'message', 'Perangkat ini sudah terdaftar pada akun peserta lain, atau akun memakai perangkat berbeda. Hubungi admin.');
  end if;

  return jsonb_build_object(
    'ok', true,
    'participant_id', v_id,
    'participant_name', v_name,
    'message', 'Login berhasil. Perangkat browser ini sudah terdaftar.'
  );
exception
  when unique_violation then
    return jsonb_build_object('ok', false,
      'message', 'Perangkat ini sudah terikat pada akun peserta lain.');
end;
$$;

-- 3. Verifikasi kode peserta
create or replace function public.verify_participant_code(p_name text, p_code text)
returns table(id uuid, name text)
language sql
security definer
set search_path = ''
as $$
  select p.id, p.name
  from public.participants p
  where p.active = true
    and lower(trim(p.name)) = lower(trim(p_name))
    and p.code_hash = extensions.crypt(trim(p_code), p.code_hash)
  limit 1;
$$;

-- 4. Daftar kegiatan yang sedang aktif
create or replace function public.get_open_events()
returns table(id uuid, title text, start_at timestamptz, late_after timestamptz, end_at timestamptz)
language sql
security definer
set search_path = ''
as $$
  select e.id, e.title, e.start_at, e.late_after, e.end_at
  from public.events e
  where e.is_open = true and now() between e.start_at and e.end_at
  order by e.start_at;
$$;

-- 5. Admin meminta QR baru (berlaku 30 detik)
create or replace function public.admin_issue_qr(p_event_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_event_id uuid;
  v_token text;
  v_expiry timestamptz;
begin
  if not public.is_current_user_admin() then
    raise exception 'Akses admin diperlukan.';
  end if;

  select e.id into v_event_id
  from public.events e
  where e.id = p_event_id and e.is_open = true and now() <= e.end_at;

  if v_event_id is null then
    raise exception 'Kegiatan ditutup atau sudah melewati batas akhir.';
  end if;

  delete from public.qr_challenges q where q.event_id = p_event_id;

  v_token := encode(extensions.gen_random_bytes(32), 'hex');
  v_expiry := now() + interval '30 seconds';

  insert into public.qr_challenges(event_id, token_hash, expires_at)
  values (p_event_id, extensions.crypt(v_token, extensions.gen_salt('bf', 6)), v_expiry);

  return jsonb_build_object('token', v_token, 'expires_at', v_expiry);
end;
$$;

-- 6. Submit absensi lewat QR aktif (minimal 4 digit NIM)
drop function if exists public.submit_attendance_qr(text,text,uuid,text);
create or replace function public.submit_attendance_qr(
  p_name text,
  p_code text,
  p_event_id uuid,
  p_qr_token text,
  p_device_key text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_participant_id uuid;
  v_participant_name text;
  v_code_hash text;
  v_clean_code text := trim(coalesce(p_code, ''));
  v_event_id uuid;
  v_late_after timestamptz;
  v_challenge_id uuid;
  v_status text;
begin
  if length(v_clean_code) < 4 or length(coalesce(p_qr_token,'')) < 32 then
    raise exception 'Data kode atau QR tidak valid.';
  end if;

  select p.id, p.name, p.code_hash into v_participant_id, v_participant_name, v_code_hash
  from public.participants p
  where p.active = true
    and lower(trim(p.name)) = lower(trim(p_name))
    and (
      p.code_lookup = encode(extensions.digest(v_clean_code, 'sha256'), 'hex')
      or p.code_hash = extensions.crypt(v_clean_code, p.code_hash)
    )
  limit 1;

  if v_participant_id is null or v_code_hash <> extensions.crypt(v_clean_code, v_code_hash) then
    raise exception 'Nama atau kode peserta tidak valid.';
  end if;

  if length(coalesce(p_device_key, '')) < 32 or not exists (
    select 1
    from public.participant_devices d
    where d.participant_id = v_participant_id
      and d.device_key_hash = encode(extensions.digest(p_device_key, 'sha256'), 'hex')
  ) then
    raise exception 'Perangkat ini tidak terdaftar untuk akun peserta. Login dari perangkat terdaftar atau hubungi admin untuk reset.';
  end if;

  select e.id, e.late_after into v_event_id, v_late_after
  from public.events e
  where e.id = p_event_id
    and e.is_open = true
    and now() >= e.start_at
    and now() <= e.end_at;

  if v_event_id is null then
    raise exception 'Absensi belum dimulai, sudah berakhir, atau ditutup admin.';
  end if;

  select q.id into v_challenge_id
  from public.qr_challenges q
  where q.event_id = p_event_id
    and q.expires_at > now()
    and q.token_hash = extensions.crypt(p_qr_token, q.token_hash)
  order by q.created_at desc
  limit 1;

  if v_challenge_id is null then
    raise exception 'QR sudah kedaluwarsa atau tidak valid. Scan QR terbaru.';
  end if;

  v_status := case when now() > v_late_after then 'Terlambat' else 'Hadir' end;

  insert into public.attendance(event_id, participant_id, status)
  values (v_event_id, v_participant_id, v_status)
  on conflict (event_id, participant_id) do nothing;

  if not found then
    raise exception 'Kamu sudah melakukan absensi untuk kegiatan ini.';
  end if;

  return jsonb_build_object(
    'success', true,
    'status', v_status,
    'participant_name', v_participant_name,
    'recorded_at', now()
  );
end;
$$;

-- 7. Admin menambah peserta satuan (4 digit NIM + fast lookup)
create or replace function public.admin_create_participant(p_name text, p_code text)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid;
  v_clean_code text := trim(coalesce(p_code, ''));
  v_lookup text;
begin
  if not public.is_current_user_admin() then
    raise exception 'Akses admin diperlukan.';
  end if;

  if length(trim(coalesce(p_name,''))) < 2 then
    raise exception 'Nama peserta minimal 2 karakter.';
  end if;
  if length(v_clean_code) < 4 then
    raise exception 'Kode akses minimal 4 karakter.';
  end if;

  v_lookup := encode(extensions.digest(v_clean_code, 'sha256'), 'hex');

  if exists (
    select 1 from public.participants p
    where p.code_lookup = v_lookup
       or (p.code_lookup is null and p.code_hash = extensions.crypt(v_clean_code, p.code_hash))
  ) then
    raise exception '4 digit NIM ini sudah terdaftar pada peserta lain.';
  end if;

  insert into public.participants(name, code_hash, code_lookup)
  values (trim(p_name), extensions.crypt(v_clean_code, extensions.gen_salt('bf', 4)), v_lookup)
  returning id into v_id;
  return v_id;
end;
$$;

-- 8. Admin impor massal peserta dari CSV (Enkripsi cepat cost 4)
create or replace function public.admin_bulk_create_participants(p_rows jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row jsonb;
  v_name text;
  v_code text;
  v_lookup text;
  v_inserted int := 0;
  v_skipped int := 0;
begin
  if not public.is_current_user_admin() then
    raise exception 'Akses admin diperlukan.';
  end if;

  for v_row in select * from jsonb_array_elements(p_rows)
  loop
    v_name := trim(coalesce(v_row->>'name', ''));
    v_code := right(concat('0000', regexp_replace(coalesce(v_row->>'code', ''), '\D', '', 'g')), 4);

    if length(v_name) >= 2 and length(v_code) = 4 then
      v_lookup := encode(extensions.digest(v_code, 'sha256'), 'hex');

      if not exists (
        select 1 from public.participants p
        where p.code_lookup = v_lookup
           or (p.code_lookup is null and p.code_hash = extensions.crypt(v_code, p.code_hash))
      ) then
        insert into public.participants(name, code_hash, code_lookup)
        values (v_name, extensions.crypt(v_code, extensions.gen_salt('bf', 4)), v_lookup);
        v_inserted := v_inserted + 1;
      else
        v_skipped := v_skipped + 1;
      end if;
    else
      v_skipped := v_skipped + 1;
    end if;
  end loop;

  return jsonb_build_object('inserted', v_inserted, 'skipped', v_skipped);
end;
$$;

-- 9. Admin melihat daftar ikatan perangkat
create or replace function public.admin_list_participant_devices()
returns table (
  participant_id uuid,
  participant_name text,
  bound_at timestamptz,
  updated_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not public.is_current_user_admin() then
    raise exception 'Akses admin diperlukan.';
  end if;

  return query
  select p.id, p.name, d.bound_at, d.updated_at
  from public.participants p
  left join public.participant_devices d on d.participant_id = p.id
  order by p.name;
end;
$$;

-- 10. Admin melepas ikatan perangkat
create or replace function public.admin_reset_participant_device(p_participant_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not public.is_current_user_admin() then
    raise exception 'Akses admin diperlukan.';
  end if;

  delete from public.participant_devices
  where participant_id = p_participant_id;

  return jsonb_build_object('ok', true,
    'message', 'Ikatan perangkat direset. Peserta dapat mengikat perangkat baru saat login berikutnya.');
end;
$$;

-- Hak akses fungsi
revoke all on function public.is_current_user_admin() from public;
revoke all on function public.lookup_participant_by_code(text) from public;
revoke all on function public.verify_participant_code(text,text) from public;
revoke all on function public.get_open_events() from public;
revoke all on function public.admin_issue_qr(uuid) from public;
revoke all on function public.submit_attendance_qr(text,text,uuid,text,text) from public;
revoke all on function public.participant_login_with_device(text,text,text) from public;
revoke all on function public.admin_list_participant_devices() from public;
revoke all on function public.admin_reset_participant_device(uuid) from public;
revoke all on function public.admin_create_participant(text,text) from public;
revoke all on function public.admin_bulk_create_participants(jsonb) from public;

grant execute on function public.is_current_user_admin() to authenticated;
grant execute on function public.lookup_participant_by_code(text) to anon, authenticated;
grant execute on function public.verify_participant_code(text,text) to anon, authenticated;
grant execute on function public.get_open_events() to anon, authenticated;
grant execute on function public.admin_issue_qr(uuid) to authenticated;
grant execute on function public.submit_attendance_qr(text,text,uuid,text,text) to anon, authenticated;
grant execute on function public.participant_login_with_device(text,text,text) to anon, authenticated;
grant execute on function public.admin_list_participant_devices() to authenticated;
grant execute on function public.admin_reset_participant_device(uuid) to authenticated;
grant execute on function public.admin_create_participant(text,text) to authenticated;
grant execute on function public.admin_bulk_create_participants(jsonb) to authenticated;

-- Nonaktifkan endpoint absensi versi lama bila project pernah memakai V1/V2
do $$
begin
  if to_regprocedure('public.submit_attendance(text,uuid,text,text)') is not null then
    execute 'revoke all on function public.submit_attendance(text,uuid,text,text) from public, anon, authenticated';
  end if;

  if to_regprocedure('public.submit_attendance_verified(text,text,uuid,text)') is not null then
    execute 'revoke all on function public.submit_attendance_verified(text,text,uuid,text) from public, anon, authenticated';
  end if;

  if to_regprocedure('public.submit_attendance_verified(text,uuid,text,double precision,double precision,double precision)') is not null then
    execute 'revoke all on function public.submit_attendance_verified(text,uuid,text,double precision,double precision,double precision) from public, anon, authenticated';
  end if;
end
$$;