alter table public.portal_supervisor_contacts
  alter column phone drop not null;

alter table public.portal_supervisor_contacts
  add column if not exists email text;
