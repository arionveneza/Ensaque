-- Pré-lote do Recebimento no mapa (15/12/2026, decisões do Arion).
-- O Recebimento (sistema de recebimento de sementes, schema `recebimento`
-- neste mesmo banco) fecha a ordem de retirada com os bags do pré-lote
-- (`PL-0003`, o nome que o PCP digita na Agrotis). Pedido do Arion: "o PL não
-- é usado no TSI, é um pré lote que depois será beneficiado, não tem nada a
-- ver com o lote de semente branca"; ele entra no mapa quando a ordem é
-- concluída, "e depois poderemos mudar, por enquanto é isso"; "a logística
-- dá baixa no mapa".
--
-- Como fica:
-- - Terceiro tipo no mapa: tratamento 'PRÉ-LOTE' (nunca 'SEM TSI': o upload
--   do SAP apaga toda branca fora da planilha, e branca entra nas contas de
--   estoque, ordens e cargas). Só o Recebimento cria a linha (gatilho abaixo).
-- - Embalagem BAGPL, bag de 1.000 kg de peso fixo, só para o pré-lote
--   (as telas do TSI não a oferecem: listarEmbalagens tira).
-- - Entra sem endereço ("Sem localização"); a Logística endereça e dá baixa
--   com o "Excluir" de sempre (motivo "Enviado para beneficiamento").
-- - Fora do inventário (decisão do Arion): não entra na lista do armazém,
--   o "Substituir o armazém pelo inventário" e o "Esvaziar armazém" não o
--   zeram, e a contagem não aceita o tipo.
-- - Fora da montagem de carga: não pode ser produto de carga.
-- Bases das 3 funções: definições VIVAS (pg_get_functiondef, 15/12/2026).
--
-- Execute no SQL Editor do Supabase (idempotente).
set search_path = tsi, public;
set lock_timeout = '10s';

-- ---------- 1. embalagem do pré-lote ----------
insert into embalagens (codigo, codigo_ext, descricao, sementes, fator_peso, peso_fixo_kg)
values ('BAGPL', null, 'Bag de pré-lote do Recebimento (1.000 kg)', null, null, 1000)
on conflict (codigo) do nothing;

-- ---------- 2. só o Recebimento cria pré-lote no mapa ----------
create or replace function fn_pre_lote_so_pelo_recebimento()
returns trigger
language plpgsql
set search_path = tsi, public
as $function$
begin
  if new.tratamento = 'PRÉ-LOTE'
     and (tg_op = 'INSERT' or old.tratamento is distinct from new.tratamento)
     and coalesce(current_setting('tsi.pre_lote_do_recebimento', true), '') <> '1' then
    raise exception 'PRÉ-LOTE é o tipo do pré-lote do Recebimento: ele entra no mapa sozinho quando a ordem de retirada é concluída';
  end if;
  return new;
end $function$;

drop trigger if exists tg_pre_lote_so_pelo_recebimento on lotes_mapa;
create trigger tg_pre_lote_so_pelo_recebimento
  before insert or update of tratamento on lotes_mapa
  for each row execute function fn_pre_lote_so_pelo_recebimento();

-- ---------- 3. pré-lote não vira produto de carga nem contagem de inventário ----------
create or replace function fn_pre_lote_fora_de_carga_e_inventario()
returns trigger
language plpgsql
set search_path = tsi, public
as $function$
begin
  if upper(btrim(coalesce(new.tratamento, ''))) in ('PRÉ-LOTE', 'PRE-LOTE') then
    if tg_table_name = 'carga_montada_produtos' then
      raise exception 'Pré-lote do Recebimento não é produto de carga: ele vai para o beneficiamento';
    end if;
    raise exception 'Pré-lote do Recebimento fica fora do inventário';
  end if;
  return new;
end $function$;

drop trigger if exists tg_pre_lote_fora_da_carga on carga_montada_produtos;
create trigger tg_pre_lote_fora_da_carga
  before insert or update of tratamento on carga_montada_produtos
  for each row execute function fn_pre_lote_fora_de_carga_e_inventario();

drop trigger if exists tg_pre_lote_fora_do_inventario on inventario_itens;
create trigger tg_pre_lote_fora_do_inventario
  before insert or update of tratamento on inventario_itens
  for each row execute function fn_pre_lote_fora_de_carga_e_inventario();

revoke execute on function fn_pre_lote_so_pelo_recebimento(), fn_pre_lote_fora_de_carga_e_inventario() from public, anon;

-- ---------- 4. inventário e esvaziar não mexem no pré-lote ----------
-- lista do inventário de um armazém (base: viva)
CREATE OR REPLACE FUNCTION tsi.inserir_mapa_no_inventario(p_id uuid)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'tsi', 'public'
AS $function$
declare
  v_arm text;
  v_qtd integer;
begin
  if not tem_acao('inventario','abrir') then
    raise exception 'Perfil sem permissão para inserir a lista do inventário';
  end if;
  select armazem into v_arm from inventarios
   where id = p_id and fechado_em is null for update;
  if not found then
    raise exception 'inventário não encontrado ou já fechado';
  end if;
  if v_arm is null then
    raise exception 'este inventário é do galpão inteiro — a lista dele é a planilha do SAP';
  end if;

  delete from inventario_saldos where inventario_id = p_id;

  insert into inventario_saldos (inventario_id, lote, tratamento, cultivar, embalagem, bags,
                                 pms, peso_bag_kg, destinacao, classificacao, peneira, categoria)
  select p_id, m.lote, m.tratamento, coalesce(m.cultivar, ''), m.embalagem,
         case when bool_and(e.bags is not null) then sum(e.bags)
              else greatest(m.bags - coalesce((select sum(o.bags) from lote_enderecos o
                                                where o.lote = m.lote and o.tratamento = m.tratamento
                                                  and o.armazem <> v_arm), 0), 0)
         end,
         m.pms, m.peso_bag_kg, m.destinacao, m.classificacao, m.peneira, m.categoria
    from lotes_mapa m
    join lote_enderecos e on e.lote = m.lote and e.tratamento = m.tratamento
   where e.armazem = v_arm and m.bags > 0
     and m.tratamento <> 'PRÉ-LOTE'  -- pré-lote do Recebimento fica fora do inventário
   group by m.lote, m.tratamento, m.cultivar, m.embalagem, m.bags, m.pms, m.peso_bag_kg,
            m.destinacao, m.classificacao, m.peneira, m.categoria;

  get diagnostics v_qtd = row_count;
  update inventarios set lista_origem = 'mapa' where id = p_id;
  return v_qtd;
end $function$;

-- substituir o armazém pelo inventário (base: viva)
CREATE OR REPLACE FUNCTION tsi.substituir_armazem_pelo_inventario(p_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'tsi', 'public'
AS $function$
declare
  v_inv inventarios%rowtype;
  v_arm text;
  r record;
  i inventario_itens%rowtype;
  v_novo numeric;
  v_aqui numeric;
  v_fora numeric;
  v_fora_desconhecido boolean;
  v_enderecos_fora integer;
  v_retiradas integer := 0;
  v_contadas integer := 0;
  v_criadas integer := 0;
  v_bags_antes numeric;
  v_bags_depois numeric;
  v_motivo text;
begin
  if not tem_acao('inventario','abrir') or not tem_acao('mapa','ajustar') then
    raise exception 'Perfil sem permissão para substituir o armazém pelo inventário';
  end if;
  perform set_config('tsi.rpc_inventario', '1', true);

  select * into v_inv from inventarios where id = p_id for update;
  if not found then
    raise exception 'inventário não encontrado';
  end if;
  if v_inv.armazem is null then
    raise exception 'este inventário é do galpão inteiro — use "Aplicar no mapa"';
  end if;
  if v_inv.fechado_em is null then
    raise exception 'feche o inventário antes de substituir o armazém — a contagem precisa estar pronta';
  end if;
  if v_inv.alimenta_mapa then
    raise exception 'este inventário já lança cada contagem no mapa — não há o que substituir';
  end if;
  v_arm := v_inv.armazem;
  v_motivo := 'Armazém ' || v_arm || ' substituído pelo inventário "' || v_inv.titulo || '"';

  -- foto do antes: toda combinação com endereço no armazém ou contada aqui
  drop table if exists tmp_antes;
  create temp table tmp_antes (lote text, tratamento text, saldo numeric) on commit drop;
  insert into tmp_antes
  select m.lote, m.tratamento, m.bags from lotes_mapa m
   where m.tratamento <> 'PRÉ-LOTE' and (exists (select 1 from lote_enderecos e
                  where e.lote = m.lote and e.tratamento = m.tratamento and e.armazem = v_arm)
      or exists (select 1 from inventario_itens t
                  where t.inventario_id = p_id
                    and regexp_replace(upper(btrim(t.lote)), '(-\d+)+$', '') = m.lote
                    and upper(btrim(t.tratamento)) = m.tratamento));
  select coalesce(sum(e.bags), 0) into v_bags_antes from lote_enderecos e where e.armazem = v_arm;

  -- a) o armazém real sai do mapa (mesma régua do esvaziar_armazem_mapa);
  --    o pré-lote do Recebimento não é contado no inventário e fica onde está
  for r in
    select m.lote, m.tratamento, m.bags as saldo
      from lotes_mapa m
     where m.tratamento <> 'PRÉ-LOTE'
       and exists (select 1 from lote_enderecos x
                    where x.lote = m.lote and x.tratamento = m.tratamento and x.armazem = v_arm)
     for update of m
  loop
    select sum(e.bags) filter (where e.armazem = v_arm),
           sum(e.bags) filter (where e.armazem <> v_arm),
           coalesce(bool_or(e.bags is null) filter (where e.armazem <> v_arm), false),
           count(*) filter (where e.armazem <> v_arm)
      into v_aqui, v_fora, v_fora_desconhecido, v_enderecos_fora
      from lote_enderecos e
     where e.lote = r.lote and e.tratamento = r.tratamento;
    v_novo := case when v_enderecos_fora = 0 then 0
                   when not v_fora_desconhecido then coalesce(v_fora, 0)
                   else greatest(r.saldo - coalesce(v_aqui, 0), 0) end;
    delete from lote_enderecos where lote = r.lote and tratamento = r.tratamento and armazem = v_arm;
    update lotes_mapa
       set bags = v_novo,
           nao_encontrado_inventario_em = case when v_novo <= 0 then null else nao_encontrado_inventario_em end,
           atualizado_em = now()
     where lote = r.lote and tratamento = r.tratamento;
    v_retiradas := v_retiradas + 1;
  end loop;

  -- b) a contagem entra, lançamento a lançamento — cada combinação volta a
  --    ser "1ª contagem" (substituir de novo refaz o armazém inteiro)
  delete from inventario_mapa_assumido where inventario_id = p_id;
  for i in select * from inventario_itens where inventario_id = p_id order by criado_em, id loop
    perform inventario_mapa_poe(i);
  end loop;
  select count(*) into v_contadas from (
    select 1 from inventario_itens t where t.inventario_id = p_id and t.bags > 0
     group by regexp_replace(upper(btrim(t.lote)), '(-\d+)+$', ''), upper(btrim(t.tratamento))) c;

  -- c) rastro: o delta líquido por combinação que mudou
  for r in
    select a.lote, a.tratamento, a.saldo as antes, m.bags as depois
      from tmp_antes a join lotes_mapa m on m.lote = a.lote and m.tratamento = a.tratamento
     where m.bags <> a.saldo
  loop
    insert into mapa_ajustes (lote, tratamento, delta, motivo, armazem, saldo_depois)
    values (r.lote, r.tratamento, r.depois - r.antes, v_motivo, v_arm, r.depois);
  end loop;
  -- combinação que NASCEU no mapa pela contagem (fora da lista)
  for r in
    select m.lote, m.tratamento, m.bags
      from lotes_mapa m
     where not exists (select 1 from tmp_antes a where a.lote = m.lote and a.tratamento = m.tratamento)
       and exists (select 1 from inventario_itens t
                    where t.inventario_id = p_id
                      and regexp_replace(upper(btrim(t.lote)), '(-\d+)+$', '') = m.lote
                      and upper(btrim(t.tratamento)) = m.tratamento)
  loop
    insert into mapa_ajustes (lote, tratamento, delta, motivo, armazem, saldo_depois)
    values (r.lote, r.tratamento, r.bags, v_motivo || ' (lote novo no mapa)', v_arm, r.bags);
    v_criadas := v_criadas + 1;
  end loop;

  select coalesce(sum(e.bags), 0) into v_bags_depois from lote_enderecos e where e.armazem = v_arm;

  update inventarios set aplicado_em = now(), aplicado_por = auth.uid() where id = p_id;

  return jsonb_build_object(
    'retiradas', v_retiradas, 'contadas', v_contadas, 'criadas', v_criadas,
    'bags_antes', v_bags_antes, 'bags_depois', v_bags_depois);
end $function$;

-- esvaziar armazém (base: viva); devolve também quantos pré-lotes ficaram
CREATE OR REPLACE FUNCTION tsi.esvaziar_armazem_mapa(p_armazem text, p_motivo text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'tsi', 'public'
AS $function$
declare
  v_arm text := upper(btrim(coalesce(p_armazem, '')));
  r record;
  v_novo numeric;
  v_combinacoes integer := 0;
  v_zerados integer := 0;
  v_retirados numeric := 0;
  v_aqui numeric;
  v_fora numeric;
  v_fora_desconhecido boolean;
  v_enderecos_fora integer;
begin
  if not tem_acao('mapa','ajustar') then
    raise exception 'Perfil sem permissão para ajustar o estoque do mapa';
  end if;
  if v_arm not in ('A','B','C','D','E') then
    raise exception 'armazém inválido: "%"', p_armazem;
  end if;
  if coalesce(btrim(p_motivo), '') = '' then
    raise exception 'o motivo é obrigatório';
  end if;

  -- trava a linha do mapa (FOR UPDATE não aceita GROUP BY: os totais dos
  -- endereços saem numa consulta à parte, já com a linha travada)
  -- o pré-lote do Recebimento só sai pela baixa dele mesmo (Excluir)
  for r in
    select m.lote, m.tratamento, m.bags as saldo
      from lotes_mapa m
     where m.tratamento <> 'PRÉ-LOTE'
       and exists (select 1 from lote_enderecos x
                    where x.lote = m.lote and x.tratamento = m.tratamento and x.armazem = v_arm)
     for update of m
  loop
    select sum(e.bags) filter (where e.armazem = v_arm),
           sum(e.bags) filter (where e.armazem <> v_arm),
           coalesce(bool_or(e.bags is null) filter (where e.armazem <> v_arm), false),
           count(*) filter (where e.armazem <> v_arm)
      into v_aqui, v_fora, v_fora_desconhecido, v_enderecos_fora
      from lote_enderecos e
     where e.lote = r.lote and e.tratamento = r.tratamento;

    v_combinacoes := v_combinacoes + 1;
    if v_enderecos_fora = 0 then
      -- só estava aqui (ou o resto nem tem endereço): sai inteiro do mapa
      v_novo := 0;
    elsif not v_fora_desconhecido then
      -- o que o mapa sabe que está nos outros armazéns fica
      v_novo := coalesce(v_fora, 0);
    else
      -- há endereço fora sem quantidade: desconta só o que se sabe que estava aqui
      v_novo := greatest(r.saldo - coalesce(v_aqui, 0), 0);
    end if;

    delete from lote_enderecos where lote = r.lote and tratamento = r.tratamento and armazem = v_arm;
    update lotes_mapa
       set bags = v_novo,
           nao_encontrado_inventario_em = case when v_novo <= 0 then null else nao_encontrado_inventario_em end,
           atualizado_em = now()
     where lote = r.lote and tratamento = r.tratamento;

    if v_novo <> r.saldo then
      insert into mapa_ajustes (lote, tratamento, delta, motivo, armazem, saldo_depois)
      values (r.lote, r.tratamento, v_novo - r.saldo,
              'Armazém ' || v_arm || ' esvaziado: ' || btrim(p_motivo), v_arm, v_novo);
      v_retirados := v_retirados + (r.saldo - v_novo);
    end if;
    if v_novo <= 0 then v_zerados := v_zerados + 1; end if;
  end loop;

  return jsonb_build_object('combinacoes', v_combinacoes, 'zerados', v_zerados,
                            'bags_retirados', v_retirados,
                            'pre_lotes_mantidos', (select count(distinct e.lote) from lote_enderecos e
                                                    where e.armazem = v_arm and e.tratamento = 'PRÉ-LOTE'));
end $function$;

-- ---------- 5. conferência ----------
select json_build_object(
  'embalagem', (select peso_fixo_kg from embalagens where codigo = 'BAGPL'),
  'gatilhos', (select json_agg(tgname::text order by tgname) from pg_trigger
                where not tgisinternal and tgname like 'tg_pre_lote%'),
  'protegidas', (select json_agg(p.proname order by p.proname) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                  where n.nspname = 'tsi'
                    and p.proname in ('inserir_mapa_no_inventario','substituir_armazem_pelo_inventario','esvaziar_armazem_mapa')
                    and p.prosrc like '%PRÉ-LOTE%'),
  'pre_lotes_no_mapa', (select count(*) from lotes_mapa where tratamento = 'PRÉ-LOTE')
) as conferencia;
