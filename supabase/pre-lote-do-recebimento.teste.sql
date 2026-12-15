do $t$
declare
  r jsonb := '{}';
  v_uid uuid;
  ok boolean;
  x jsonb;
begin
  select u.id into v_uid from tsi.usuarios u join auth.users a on a.id = u.id
   where lower(a.email) = 'arion.pereira@sementesveneza.com.br';
  perform set_config('request.jwt.claims', json_build_object('sub', v_uid, 'role', 'authenticated')::text, true);

  -- 1. sem a marca do Recebimento, não entra
  begin
    insert into tsi.lotes_mapa (lote, tratamento, cultivar, embalagem, peso_bag_kg, bags)
    values ('PL-T001', 'PRÉ-LOTE', 'X', 'BAGPL', 1000, 5);
    ok := false;
  exception when others then ok := sqlerrm like 'PRÉ-LOTE é o tipo%';
  end;
  r := r || jsonb_build_object('1_sem_marca_recusa', ok);

  -- 2. com a marca, entra; e uma branca de teste no armazém E
  perform set_config('tsi.pre_lote_do_recebimento', '1', true);
  insert into tsi.lotes_mapa (lote, tratamento, cultivar, embalagem, peso_bag_kg, bags)
  values ('PL-T001', 'PRÉ-LOTE', 'X', 'BAGPL', 1000, 5);
  perform set_config('tsi.pre_lote_do_recebimento', '', true);
  insert into tsi.lotes_mapa (lote, tratamento, cultivar, embalagem, peso_bag_kg, bags)
  values ('TESTEBR', 'SEM TSI', 'X', 'BG5M', 900, 7);
  insert into tsi.lote_enderecos (lote, tratamento, armazem, bloco, quadra, bags)
  values ('PL-T001', 'PRÉ-LOTE', 'E', '1', '1', 5), ('TESTEBR', 'SEM TSI', 'E', '1', '2', 7);
  r := r || jsonb_build_object('2_com_marca_entra', (select bags from tsi.lotes_mapa where lote = 'PL-T001'));

  -- 3. mudar o tipo de uma linha para PRÉ-LOTE é recusado
  begin
    update tsi.lotes_mapa set tratamento = 'PRÉ-LOTE' where lote = 'TESTEBR';
    ok := false;
  exception when others then ok := true;
  end;
  r := r || jsonb_build_object('3_virar_pre_lote_recusa', ok);

  -- 4. produto de carga PRÉ-LOTE é recusado
  begin
    insert into tsi.carga_montada_produtos (carga_id, cultivar, tratamento, bags_solicitados)
    values (gen_random_uuid(), 'X', 'PRÉ-LOTE', 1);
    ok := false;
  exception when others then ok := sqlerrm like 'Pré-lote do Recebimento não é produto%';
  end;
  r := r || jsonb_build_object('4_carga_recusa', ok);

  -- 5. contagem de inventário PRÉ-LOTE é recusada
  begin
    insert into tsi.inventario_itens (inventario_id, lote, tratamento, bags)
    values (gen_random_uuid(), 'PL-T001', 'pré-lote', 1);
    ok := false;
  exception when others then ok := sqlerrm like 'Pré-lote do Recebimento fica fora%';
  end;
  r := r || jsonb_build_object('5_inventario_recusa', ok);

  -- 6. esvaziar o armazém E zera a branca e mantém o pré-lote
  x := tsi.esvaziar_armazem_mapa('E', 'teste');
  r := r || jsonb_build_object('6_esvaziar', x,
     '6_branca', (select bags from tsi.lotes_mapa where lote = 'TESTEBR'),
     '6_pre_lote', (select bags from tsi.lotes_mapa where lote = 'PL-T001'),
     '6_pre_lote_endereco', (select count(*) from tsi.lote_enderecos where lote = 'PL-T001'));

  -- 7. o Excluir (baixa) funciona no pré-lote
  perform tsi.excluir_lote_mapa('PL-T001', 'PRÉ-LOTE', 'Enviado para beneficiamento');
  r := r || jsonb_build_object('7_baixa', (select bags from tsi.lotes_mapa where lote = 'PL-T001'),
     '7_rastro', (select motivo from tsi.mapa_ajustes where lote = 'PL-T001' order by 1 desc limit 1));

  raise exception 'RESULTADO %', r;
end $t$;
