-- Fixes the Supabase Security Advisor warnings. Changes permissions only, no data. Safe to run more than once.

-- 1) Function Search Path Mutable
alter function public.track_out_of_stock() set search_path = public, pg_temp;

-- 2) is_admin(): run with the caller's own rights. It only needs to see the caller's own admin_users row.
--    (Do NOT just revoke EXECUTE: the read policies call it, so shop queries would start failing.)
drop policy if exists "own admin row" on public.admin_users;
create policy "own admin row" on public.admin_users for select using (user_id = auth.uid());
grant select on public.admin_users to anon, authenticated;
alter function public.is_admin() security invoker;

-- 3) Trigger functions: nobody needs to call them directly (the triggers still fire)
revoke execute on function public.handle_new_user() from public, anon, authenticated;
do $$ begin
  if to_regprocedure('public.rls_auto_enable()') is not null then
    revoke execute on function public.rls_auto_enable() from public, anon, authenticated;
  end if;
end $$;
