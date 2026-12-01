-- =====================================================================
-- IMC Inteligente - tabela + segurança (RLS)
-- Cole tudo no Supabase > SQL Editor > New query > Run
-- =====================================================================

-- 1) TABELA
-- user_id é uma chave estrangeira para auth.users (tabela interna do Supabase Auth).
--   * "references auth.users(id)" garante que só existam cálculos de usuários reais.
--   * "on delete cascade" apaga os cálculos se o usuário for removido.
--   * "default auth.uid()" preenche automaticamente com o id de quem está logado,
--     então o frontend não precisa (e não consegue) escolher o user_id.
create table if not exists public.calculos_imc (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid not null default auth.uid()
                  references auth.users (id) on delete cascade,
  idade         integer       not null check (idade between 1 and 120),
  peso          numeric(6,2)  not null check (peso > 0),
  altura        numeric(4,2)  not null check (altura > 0),
  imc           numeric(5,2)  not null,
  classificacao text          not null,
  created_at    timestamptz   not null default now()
);

-- Índice para listar rapidamente o histórico de um usuário (mais novo primeiro)
create index if not exists calculos_imc_user_data_idx
  on public.calculos_imc (user_id, created_at desc);

-- 2) ROW LEVEL SECURITY (RLS)
-- Com RLS ligado e sem política, ninguém acessa nada. As políticas abaixo
-- liberam somente as linhas em que user_id = id do usuário logado.
alter table public.calculos_imc enable row level security;

create policy "Usuário vê só os próprios cálculos"
  on public.calculos_imc for select
  to authenticated
  using ((select auth.uid()) = user_id);

create policy "Usuário insere só cálculos em seu nome"
  on public.calculos_imc for insert
  to authenticated
  with check ((select auth.uid()) = user_id);

create policy "Usuário exclui só os próprios cálculos"
  on public.calculos_imc for delete
  to authenticated
  using ((select auth.uid()) = user_id);

-- (Não criamos política de UPDATE de propósito: o histórico não é editável.)
