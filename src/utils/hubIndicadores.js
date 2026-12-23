// Utilitário de integração ao vivo com o módulo "Indicadores Administrativo" do Hub Kairós.
// Lê diretamente a tabela `cr4a1_ind_atividades` no Dataverse compartilhado e aplica as regras
// de negócio do Hub, match de usuários, diferenciação por tipo e visibilidade por perfil.

import { parseRoles, hasCoordRole, ROLES } from './permissions';

export const HUB_KAIROS_BASE_URL = 'https://hub.kairosmotores.com';
const API_PROXY = '/api/dataverse-proxy';

/**
 * Mapeamento oficial dos setores do Hub Kairós que possuem workspace correspondente na Agenda.
 * Financeiro gera 2 colunas separadas no mesmo workspace ("Financeiro").
 */
export const SETORES_HUB_WORKSPACES = [
  {
    setor: 'suprimentos',
    nome: 'Suprimentos',
    colunaTitulo: 'Indicadores • Suprimentos',
    workspaceId: 'cc184400-1c76-f111-ab0e-002248df08ef',
    workspaceNome: 'Suprimentos',
    cor: '#607d8b',
  },
  {
    setor: 'qualidade',
    nome: 'Qualidade',
    colunaTitulo: 'Indicadores • Qualidade',
    workspaceId: '8a1ec02e-1c76-f111-ab0e-002248df08ef',
    workspaceNome: 'Qualidade',
    cor: '#af5cf7',
  },
  {
    setor: 'rh',
    nome: 'RH',
    colunaTitulo: 'Indicadores • RH',
    workspaceId: '131a1589-bc74-f111-ab0e-002248df08ef',
    workspaceNome: 'Recursos Humanos',
    cor: '#e91e63',
  },
  {
    setor: 'inovacao',
    nome: 'Inovação',
    colunaTitulo: 'Indicadores • Inovação',
    workspaceId: 'ebe7eb52-964f-f111-bec7-6045bd3afc18',
    workspaceNome: 'Desenvolvimento e Inovação',
    cor: '#2196f3',
  },
  {
    setor: 'comercial-peritagem',
    nome: 'Comercial/Peritagem',
    colunaTitulo: 'Indicadores • Comercial/Peritagem',
    workspaceId: '51d6b6b7-1b76-f111-ab0e-002248df08ef',
    workspaceNome: 'Comercial',
    cor: '#ff5722',
  },
  {
    setor: 'financeiro-brasil',
    nome: 'Financeiro Brasil',
    colunaTitulo: 'Indicadores • Financeiro Brasil',
    workspaceId: 'f07c4273-bc74-f111-ab0e-002248df08ef',
    workspaceNome: 'Financeiro',
    cor: '#188038',
  },
  {
    setor: 'financeiro-portugal',
    nome: 'Financeiro Portugal',
    colunaTitulo: 'Indicadores • Financeiro Portugal',
    workspaceId: 'f07c4273-bc74-f111-ab0e-002248df08ef',
    workspaceNome: 'Financeiro',
    cor: '#0f766e',
  },
];

/**
 * Setores do Hub Kairós sem workspace dedicado na Agenda ("Geladeira" visível apenas para ADMIN).
 */
export const SETORES_HUB_GELADEIRA = [
  { setor: 'logistica', nome: 'Logística', colunaTitulo: 'Geladeira • Logística', cor: '#475569' },
  { setor: 'lancamento-nf', nome: 'Lançamento de NF', colunaTitulo: 'Geladeira • Lançamento de NF', cor: '#475569' },
  { setor: 'limpeza', nome: 'Limpeza', colunaTitulo: 'Geladeira • Limpeza', cor: '#475569' },
  { setor: 'almoxarifado', nome: 'Almoxarifado/Apoio ADM', colunaTitulo: 'Geladeira • Almoxarifado/Apoio ADM', cor: '#475569' },
  { setor: 'planejador', nome: 'Planejador', colunaTitulo: 'Geladeira • Planejador', cor: '#475569' },
  { setor: 'treinamentos', nome: 'Treinamentos', colunaTitulo: 'Geladeira • Treinamentos', cor: '#475569' },
];

const MAPA_SETORES = new Map(
  [...SETORES_HUB_WORKSPACES, ...SETORES_HUB_GELADEIRA].map((s) => [s.setor, s])
);

export function obterDefinicaoSetorHub(setorSlug) {
  return MAPA_SETORES.get(String(setorSlug || '').trim().toLowerCase()) || null;
}

export function obterUrlSetorHub(setorSlug) {
  const slug = String(setorSlug || '').trim().toLowerCase();
  return slug ? `${HUB_KAIROS_BASE_URL}/indicadores-adm/${slug}` : `${HUB_KAIROS_BASE_URL}/indicadores-adm`;
}

/**
 * Retorna os setores mapeados para um workspace específico.
 * (Ex.: Financeiro retorna 2 entradas: financeiro-brasil e financeiro-portugal.)
 */
export function obterSetoresDoWorkspace(workspaceId) {
  if (!workspaceId) return [];
  const wsNorm = String(workspaceId).trim().toLowerCase();
  return SETORES_HUB_WORKSPACES.filter((s) => s.workspaceId.toLowerCase() === wsNorm);
}

/**
 * Normaliza o texto removendo acentos e espaços extras para fallback de match por nome.
 */
function normalizarTexto(valor) {
  return String(valor || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLowerCase();
}

/**
 * Espelha `normalizarStatusIndAdm` do Hub Kairós.
 */
export function normalizarStatusHub(bruto) {
  switch (bruto) {
    case 'Pendente':
    case 'Enviado':
    case 'Aprovado':
    case 'Reprovado':
    case 'Cancelado':
      return bruto;
    case 'Concluído':
      return 'Aprovado';
    case 'Não entregue':
    case 'Vencido':
    default:
      return 'Pendente';
  }
}

export function isEntregaConcluidaHub(atividade) {
  const status = normalizarStatusHub(atividade?.cr4a1_status ?? atividade?.hubStatus);
  return status === 'Aprovado' || status === 'Cancelado';
}

export function deveNotificarPrazoHub(atividade) {
  const status = normalizarStatusHub(atividade?.cr4a1_status ?? atividade?.hubStatus);
  return status === 'Pendente' || status === 'Reprovado';
}

/**
 * Retorna o prazo efetivo no formato `YYYY-MM-DD`, considerando postergação aprovada.
 */
export function obterPrazoEfetivoHub(atividade) {
  const decisaoPrazo = String(atividade?.cr4a1_decisao_prazo || '').trim();
  const prazoPostergado = atividade?.cr4a1_prazo_postergado;
  const bruto = (prazoPostergado && decisaoPrazo !== 'Reprovado')
    ? prazoPostergado
    : atividade?.cr4a1_prazo;
  if (!bruto) return '';
  const str = String(bruto).trim();
  const match = str.match(/^(\d{4}-\d{2}-\d{2})/);
  return match ? match[1] : '';
}

/**
 * Paleta determinística para diferenciar visualmente os `cr4a1_tipo` dentro de cada coluna.
 */
const PALETA_TIPOS = [
  '#0284c7', // sky
  '#7c3aed', // violet
  '#059669', // emerald
  '#d97706', // amber
  '#db2777', // pink
  '#4f46e5', // indigo
  '#0d9488', // teal
  '#ea580c', // orange
];

export function corDoTipoHub(tipo) {
  const texto = String(tipo || '').trim().toLowerCase();
  if (!texto) return '#64748b';
  let hash = 0;
  for (let i = 0; i < texto.length; i++) {
    hash = ((hash << 5) - hash) + texto.charCodeAt(i);
    hash |= 0;
  }
  return PALETA_TIPOS[Math.abs(hash) % PALETA_TIPOS.length];
}

export const COR_STATUS_HUB = {
  Pendente: '#f59e0b',
  Enviado: '#3b82f6',
  Aprovado: '#10b981',
  Reprovado: '#ef4444',
  Cancelado: '#6b7280',
};

/**
 * Resolve o usuário da Agenda correspondente ao responsável pela entrega no Hub Kairós.
 * 1) Match exato por login (`cr4a1_tecnico_login` <-> `cr4a1_username`)
 * 2) Fallback por nome normalizado (`cr4a1_responsavel` <-> `cr4a1_nome_exibicao`)
 */
export function resolverUsuarioAgendaParaHub(atividade, allUsers = []) {
  const loginHub = String(atividade?.cr4a1_tecnico_login || '').trim();
  const loginHubNorm = loginHub.toLowerCase();
  const nomeHub = String(atividade?.cr4a1_responsavel || '').trim();
  const nomeHubNorm = normalizarTexto(nomeHub);

  const lista = Array.isArray(allUsers) ? allUsers : [];

  let usuarioAgenda = null;
  if (loginHubNorm) {
    usuarioAgenda = lista.find(
      (u) => String(u?.cr4a1_username || '').trim().toLowerCase() === loginHubNorm
    ) || null;
  }
  if (!usuarioAgenda && nomeHubNorm) {
    usuarioAgenda = lista.find(
      (u) => normalizarTexto(u?.cr4a1_nome_exibicao) === nomeHubNorm
    ) || null;
  }

  return {
    usuarioAgenda,
    loginMatch: usuarioAgenda?.cr4a1_username || loginHub,
    nomeExibicao: usuarioAgenda?.cr4a1_nome_exibicao || nomeHub || loginHub || 'Sem responsável',
    foto: usuarioAgenda?.cr4a1_foto || '',
  };
}

/**
 * Diretoria, Coordenação (qualquer variante COORD*) e Admin veem todas as entregas do setor.
 * Colaboradores comuns veem apenas as entregas atribuídas a eles.
 */
export function isGestorHubVisao(userRole) {
  const roles = parseRoles(userRole);
  return roles.includes(ROLES.ADMIN) || roles.includes('DIRETORIA') || hasCoordRole(userRole);
}

export function usuarioPodeVerEntregaHub(atividade, { currentUserLogin, userRole, allUsers = [] } = {}) {
  if (isGestorHubVisao(userRole)) return true;
  const userNorm = String(currentUserLogin || '').trim().toLowerCase();
  if (!userNorm) return false;

  const loginHub = String(atividade?.cr4a1_tecnico_login || '').trim().toLowerCase();
  if (loginHub && loginHub === userNorm) return true;

  const { loginMatch } = resolverUsuarioAgendaParaHub(atividade, allUsers);
  return String(loginMatch || '').trim().toLowerCase() === userNorm;
}

const CAMPOS_IND_ATIVIDADES = [
  'cr4a1_ind_atividadeid',
  'cr4a1_setor',
  'cr4a1_tema',
  'cr4a1_tipo',
  'cr4a1_status',
  'cr4a1_prazo',
  'cr4a1_prazo_postergado',
  'cr4a1_decisao_prazo',
  'cr4a1_tecnico_login',
  'cr4a1_responsavel',
  'cr4a1_criticidade',
  'cr4a1_unidade',
  'cr4a1_competencia',
  'cr4a1_data_inicio',
  'cr4a1_data_envio',
  'cr4a1_data_fim_real',
  'cr4a1_enviado_atraso',
  'cr4a1_dias_atraso',
  'cr4a1_observacao',
  'cr4a1_obs_tecnico',
  'cr4a1_decisao_motivo',
  'cr4a1_decisao_por',
  'cr4a1_recorrencia_id',
].join(',');

/**
 * Busca todas as atividades do módulo Indicadores Administrativo no Dataverse.
 */
export async function fetchAtividadesHubAdm() {
  try {
    const res = await fetch(
      `${API_PROXY}?table=cr4a1_ind_atividades&$select=${CAMPOS_IND_ATIVIDADES}&$orderby=cr4a1_prazo asc`
    );
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const data = await res.json();
    return Array.isArray(data?.value) ? data.value : [];
  } catch (err) {
    console.warn('[hubIndicadores] Falha ao buscar cr4a1_ind_atividades:', err);
    return [];
  }
}

/**
 * Converte uma entrega do Hub Kairós em objeto compatível com card de ficha no TrelloPanel.
 */
export function mapearAtividadeHubParaFicha(atividade, allUsers = []) {
  const setorSlug = String(atividade?.cr4a1_setor || '').trim().toLowerCase();
  const setorDef = obterDefinicaoSetorHub(setorSlug);
  const status = normalizarStatusHub(atividade?.cr4a1_status);
  const prazoEfetivo = obterPrazoEfetivoHub(atividade);
  const concluida = isEntregaConcluidaHub(atividade);
  const tipo = String(atividade?.cr4a1_tipo || 'Geral').trim();
  const { loginMatch, nomeExibicao, foto } = resolverUsuarioAgendaParaHub(atividade, allUsers);

  return {
    cr4a1_fichaid: `hub-${atividade.cr4a1_ind_atividadeid}`,
    cr4a1_lista_id: `hub-lista-${setorSlug}`,
    cr4a1_workspace_id: setorDef?.workspaceId || 'hub-geladeira',
    cr4a1_titulo: atividade.cr4a1_tema || tipo || 'Indicador sem título',
    cr4a1_descricao: atividade.cr4a1_observacao || '',
    cr4a1_responsavel: loginMatch || '',
    cr4a1_responsavel_login: loginMatch || '',
    cr4a1_prazo: prazoEfetivo ? `${prazoEfetivo}T18:00:00` : '',
    cr4a1_data_inicio: prazoEfetivo ? `${prazoEfetivo}T18:00:00` : '',
    cr4a1_concluida: concluida ? 'Sim' : 'Não',
    cr4a1_prioridade: atividade.cr4a1_criticidade || 'Média',
    _origemHub: true,
    somenteLeitura: true,
    hubAtividadeId: atividade.cr4a1_ind_atividadeid,
    hubSetor: setorSlug,
    hubSetorNome: setorDef?.nome || setorSlug,
    hubTipo: tipo,
    hubTipoCor: corDoTipoHub(tipo),
    hubStatus: status,
    hubStatusCor: COR_STATUS_HUB[status] || '#64748b',
    hubCompetencia: atividade.cr4a1_competencia || '',
    hubUnidade: atividade.cr4a1_unidade || '',
    hubCriticidade: atividade.cr4a1_criticidade || '',
    hubResponsavelNome: nomeExibicao,
    hubResponsavelFoto: foto,
    hubPrazoOriginal: atividade.cr4a1_prazo ? String(atividade.cr4a1_prazo).slice(0, 10) : '',
    hubPrazoPostergado: atividade.cr4a1_prazo_postergado ? String(atividade.cr4a1_prazo_postergado).slice(0, 10) : '',
    hubDecisaoPrazo: atividade.cr4a1_decisao_prazo || '',
    hubObsTecnico: atividade.cr4a1_obs_tecnico || '',
    hubDecisaoMotivo: atividade.cr4a1_decisao_motivo || '',
    hubDecisaoPor: atividade.cr4a1_decisao_por || '',
    hubEnviadoComAtraso: Boolean(atividade.cr4a1_enviado_atraso),
    hubDiasAtraso: Number(atividade.cr4a1_dias_atraso || 0),
    hubUrl: obterUrlSetorHub(setorSlug),
    _hubRaw: atividade,
  };
}

/**
 * Converte uma entrega do Hub Kairós em evento virtual para exibição na Agenda.
 * Retorna null se não houver prazo definido.
 */
export function mapearAtividadeHubParaEventoAgenda(atividade, allUsers = []) {
  const prazoEfetivo = obterPrazoEfetivoHub(atividade);
  if (!prazoEfetivo) return null;

  const setorSlug = String(atividade?.cr4a1_setor || '').trim().toLowerCase();
  const setorDef = obterDefinicaoSetorHub(setorSlug);
  if (!setorDef?.workspaceId) return null;

  const status = normalizarStatusHub(atividade?.cr4a1_status);
  const tipo = String(atividade?.cr4a1_tipo || 'Indicador').trim();
  const { loginMatch, nomeExibicao } = resolverUsuarioAgendaParaHub(atividade, allUsers);

  return {
    cr4a1_agenda_kairosid: `hub-ev-${atividade.cr4a1_ind_atividadeid}`,
    cr4a1_titulo: `[Hub • ${setorDef.nome}] ${atividade.cr4a1_tema || tipo}`,
    cr4a1_descricao: [
      `Setor: ${setorDef.nome}`,
      `Tipo: ${tipo}`,
      `Status no Hub: ${status}`,
      atividade.cr4a1_competencia ? `Competência: ${atividade.cr4a1_competencia}` : null,
      atividade.cr4a1_unidade ? `Unidade: ${atividade.cr4a1_unidade}` : null,
      `Responsável: ${nomeExibicao}`,
      atividade.cr4a1_observacao ? `\n${atividade.cr4a1_observacao}` : null,
    ].filter(Boolean).join('\n'),
    cr4a1_data_inicio: `${prazoEfetivo}T08:00:00`,
    cr4a1_data_fim: `${prazoEfetivo}T09:00:00`,
    cr4a1_workspace_id: setorDef.workspaceId,
    cr4a1_user_login: loginMatch || '',
    cr4a1_cor: corDoTipoHub(tipo),
    cr4a1_privado: false,
    _origemHub: true,
    somenteLeitura: true,
    hubAtividadeId: atividade.cr4a1_ind_atividadeid,
    hubSetor: setorSlug,
    hubSetorNome: setorDef.nome,
    hubTipo: tipo,
    hubStatus: status,
    hubUrl: obterUrlSetorHub(setorSlug),
    _hubRaw: atividade,
  };
}
