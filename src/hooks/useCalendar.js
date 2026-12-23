import { matchesSearch } from '../utils/search';
import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { addMonths, subMonths, addDays, format } from 'date-fns';
import { toast } from 'react-hot-toast';
import { fetchNationalHolidays } from '../api/holidays';
import { checkAccess, parseRoles, joinRoles, canBorrowUnit, parseUnidadesEmprestimo, joinUnidadesEmprestimo } from '../utils/permissions';
import { parseAssignees, joinAssignees, isAssignedTo } from '../utils/assignees';
import { renderUndoToast } from '../components/UndoToast';
import { ROLE_WORKSPACE_MAP, ALL_KNOWN_ROLES, PROTECTED_ROLES } from '../config/roleWorkspaceMap';
import { SSMA_FREQUENCIA_DIAS } from '../config/ssmaConfig';
import { proximoCicloPendente } from '../utils/ssmaRecorrencias';
import { parseCompartilhamento, serializeCompartilhamento } from '../utils/notasCompartilhamento';
import { parseFichaMeta, atualizarFichaMeta } from '../utils/atividades';
import { parseListaConvidados, serializarConfigLista } from '../utils/automacoes';
import {
    parseUserCorField,
    serializeUserCorField,
    adicionarCorRecenteNaFila,
    extrairMetaConteudoNota,
    empacotarMetaConteudoNota
} from '../utils/coresRecentes';
import { deduplicarEventosAgenda } from '../utils/fichas';
import {
    fetchAtividadesHubAdm,
    mapearAtividadeHubParaEventoAgenda,
    usuarioPodeVerEntregaHub,
    deveNotificarPrazoHub,
    obterPrazoEfetivoHub,
    resolverUsuarioAgendaParaHub,
    normalizarStatusHub
} from '../utils/hubIndicadores';
import { salvarNotificacaoNoApp } from '../utils/alertas';

const API_PROXY = '/api/dataverse-proxy';

// Converte uma data do Dataverse (UTC com Z, ou yyyy-MM-dd) para o dia no fuso local.
const diaLocal = (valor) => (valor?.includes('Z') ? format(new Date(valor), 'yyyy-MM-dd') : valor);

// Formata o primeiro e o último nome de cr4a1_title com a primeira letra maiúscula e as demais minúsculas
// Ex.: "MARCOS SOUSA BARRETO FILHO" -> "Marcos Filho"
export const formatarPrimeiroEUltimoNome = (title) => {
    if (!title || !String(title).trim()) return '';
    const partes = String(title).trim().split(/\s+/).filter(Boolean);
    const capitalizar = (palavra) => palavra.charAt(0).toUpperCase() + palavra.slice(1).toLowerCase();
    if (partes.length === 1) return capitalizar(partes[0]);
    return `${capitalizar(partes[0])} ${capitalizar(partes[partes.length - 1])}`;
};

// Mesmo username pode estar cadastrado mais de uma vez no Dataverse; a lista de
// usuários mostra uma linha por pessoa, preferindo o registro que já tem cargo.
const uniqueByUsername = (list) => {
    const byName = new Map();
    list.forEach(u => {
        const atual = byName.get(u.cr4a1_username);
        if (!atual || (!parseRoles(atual.cr4a1_role).length && parseRoles(u.cr4a1_role).length)) byName.set(u.cr4a1_username, u);
    });
    return [...byName.values()];
};

export const useCalendar = () => {
    const [view, setView] = useState('year');
    const [currentDate, setCurrentDate] = useState(new Date());
    const [holidays, setHolidays] = useState([]);
    const [events, setEvents] = useState([]);
    const [loading, setLoading] = useState(false);
    const [notification, setNotification] = useState(null);
    const [isOnline, setIsOnline] = useState(navigator.onLine);
    const [isSyncing, setIsSyncing] = useState(false);
    const [organizacoes, setOrganizacoes] = useState([]);
    const [visitas, setVisitas] = useState([]);
    const [googleEvents, setGoogleEvents] = useState([]);
    const [ssmaAtividades, setSsmaAtividades] = useState([]);
    const [ssmaGastos, setSsmaGastos] = useState([]);
    const [ssmaIndicadores, setSsmaIndicadores] = useState([]);
    const [ssmaRecorrencias, setSsmaRecorrencias] = useState([]);
    // Roles cadastradas em tela (tabela cr4a1_app_roles) — a lista completa exibida nos
    // seletores é availableRoles (roles do código + estas).
    const [appRoles, setAppRoles] = useState([]);
    const [notas, setNotas] = useState(() => {
        try {
            const cached = JSON.parse(localStorage.getItem('kairos_notas_cache') || '[]');
            return Array.isArray(cached) ? cached.map(n => {
                const { corNota, fichaId, fichaTitulo, blocosLimpos } = extrairMetaConteudoNota(n.cr4a1_conteudo, n.cr4a1_cor);
                return {
                    ...n,
                    cr4a1_cor: corNota || '',
                    cr4a1_ficha_id: fichaId || n.cr4a1_ficha_id || '',
                    cr4a1_ficha_titulo: fichaTitulo || n.cr4a1_ficha_titulo || '',
                    cr4a1_conteudo: blocosLimpos,
                    compartilhamento: n.compartilhamento || parseCompartilhamento(n.cr4a1_privado)
                };
            }) : [];
        } catch {
            return [];
        }
    });
    // Overrides de allowedRoles por painel de BI (tabela cr4a1_bi_permissaos), editáveis
    // pelo ADMIN em Gerir Utilizadores > Painéis BI. Um painel sem registro aqui usa o
    // allowedRoles padrão definido em src/config/biConfig.js.
    const [biPermissoes, setBiPermissoes] = useState([]);
    const [workspaces, setWorkspaces] = useState(() => {
        try {
            return JSON.parse(localStorage.getItem('kairos_workspaces_cache') || '[]');
        } catch {
            return [];
        }
    });
    const [activeWorkspaces, setActiveWorkspaces] = useState(() => {
        try {
            const saved = localStorage.getItem('kairos_active_workspaces');
            if (saved) return JSON.parse(saved);
            const cachedWs = JSON.parse(localStorage.getItem('kairos_workspaces_cache') || '[]');
            return cachedWs.map(w => w.cr4a1_calendarios_workspacesid);
        } catch {
            return [];
        }
    });
    const [filters, setFilters] = useState({ text: '', users: [], types: [] });
    const [user, setUser] = useState(() => localStorage.getItem('kairos_logged_user') || null);
    const [userRole, setUserRole] = useState(() => localStorage.getItem('kairos_user_role') || null);
    const [viewedUser, setViewedUser] = useState(() => localStorage.getItem('kairos_logged_user') || null);
    const [isValidatingSession, setIsValidatingSession] = useState(!!localStorage.getItem('kairos_logged_user'));
    const [allUsers, setAllUsers] = useState([]);
    const [credenciaisPendentes, setCredenciaisPendentes] = useState([]);
    const [eventTypes, setEventTypes] = useState(() => {
        const saved = localStorage.getItem('kairos_event_types');
        return saved ? JSON.parse(saved) : [{ id: '1', name: 'Tarefa', emoji: '📝', layer: 'nenhuma' }, { id: '2', name: 'Reunião', emoji: '🤝', layer: 'nenhuma' }];
    });

    const adicionarUsuarioAoCalendarioComum = async (username) => {
        try {
            const filter = encodeURIComponent(`cr4a1_nome eq 'Calendário Comum'`);
            const response = await fetch(`${API_PROXY}?table=cr4a1_calendarios_workspaceses&$filter=${filter}`);
            const data = await response.json();
            if (data.value && data.value.length > 0) {
                const workspace = data.value[0];
                const wsId = workspace.cr4a1_calendarios_workspacesid;
                let membrosAtuais = workspace.cr4a1_membros_logins || "";
                if (!membrosAtuais.includes(username)) {
                    const novosMembros = membrosAtuais ? `${membrosAtuais}, ${username}` : username;
                    await fetch(`${API_PROXY}?table=cr4a1_calendarios_workspaceses&id=${wsId}`, {
                        method: 'PATCH',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ cr4a1_membros_logins: novosMembros })
                    });
                }
            }
        } catch (err) { console.error("Erro ao adicionar ao Calendário Comum:", err); }
    };

    const login = async (username, password) => {
        try {
            const filter = encodeURIComponent(`cr4a1_username eq '${username}' and cr4a1_password eq '${password}'`);
            const response = await fetch(`${API_PROXY}?table=cr4a1_usuarios_agendas&$filter=${filter}`);
            if (!response.ok) return { success: false, reason: 'connection_error' };
            const data = await response.json();
            if (data.value && data.value.length === 1) {
                const userData = data.value[0];
                const userId = userData.cr4a1_usuarios_agendaid;
                let roleAtual = userData.cr4a1_role;
                if (!roleAtual || roleAtual === 'null' || roleAtual === '') {
                    roleAtual = 'COMUM';
                    if (userId) {
                        const patchRes = await fetch(`${API_PROXY}?table=cr4a1_usuarios_agendas&id=${userId}`, {
                            method: 'PATCH',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ cr4a1_role: roleAtual })
                        });
                        if (!patchRes.ok) console.warn('Falha ao salvar role COMUM no Dataverse.');
                    } else {
                        console.warn('Não foi possível identificar o ID do usuário para salvar a role.');
                    }
                    await adicionarUsuarioAoCalendarioComum(username);
                }
                localStorage.setItem('kairos_logged_user', username);
                localStorage.setItem('kairos_user_role', roleAtual);
                setUser(username);
                setUserRole(roleAtual);
                setViewedUser(username);
                return { success: true };
            }
            return { success: false, reason: 'invalid_credentials' };
        } catch (error) { return { success: false, reason: 'connection_error' }; }
    };

    const fetchEvents = useCallback(async () => {
        if (!user) { setEvents([]); return; }
        setLoading(true);
        try {
            const condicoes = [];
            const workspacesReais = workspaces.filter(w => !w._virtual && w.cr4a1_calendarios_workspacesid !== '__espaco_convidados__');
            if (workspacesReais.length > 0) {
                const wsFilter = workspacesReais.map(w => `cr4a1_workspace_id eq '${w.cr4a1_calendarios_workspacesid}'`).join(' or ');
                condicoes.push(`(${wsFilter})`);
            }
            // Além dos workspaces diretos, busca tarefas/subtasks atribuídas ao usuário onde quer que estejam (incluindo workspaces onde é convidado)
            condicoes.push(`(contains(cr4a1_user_login, '${user}') and cr4a1_tipo eq 'Tarefa')`);

            const filterQuery = encodeURIComponent(condicoes.join(' or '));
            const response = await fetch(`${API_PROXY}?table=cr4a1_agenda_kairoses&$filter=${filterQuery}`);
            const data = await response.json();
            const rawEvents = Array.isArray(data.value) ? data.value : [];

            // Normaliza datas e limpa detalhes dos eventos visíveis
            const eventosNormalizados = rawEvents
                .filter(e => !e.cr4a1_privado || isAssignedTo(e.cr4a1_user_login, user))
                .map(e => {
                    const inicio = diaLocal(e.cr4a1_data_inicio);
                    const fimBruto = diaLocal(e.cr4a1_data_fim);
                    const fim = fimBruto && inicio && fimBruto < inicio ? inicio : fimBruto;
                    return {
                        ...e,
                        cr4a1_data_inicio: inicio,
                        cr4a1_data_fim: fim,
                        cr4a1_dia_inteiro: e.cr4a1_detalhes?.includes('[DIA_INTEIRO]'),
                        cr4a1_detalhes: e.cr4a1_detalhes?.replace('[DIA_INTEIRO]', '').trim()
                    };
                });

            // Deduplicação estrita (por banco, event_id determinístico e chave lógica de tarefas/subtasks)
            setEvents(deduplicarEventosAgenda(eventosNormalizados));
        } catch (error) {
            console.error('Erro ao buscar eventos:', error);
            setEvents([]);
        } finally { setLoading(false); }
    }, [workspaces, user]);

    const triggerAndroidNotification = (message) => {
        setNotification(message);
        setTimeout(() => setNotification(null), 3500);
    };

    useEffect(() => {
        const storedUser = localStorage.getItem('kairos_logged_user');
        if (!storedUser) {
            setIsValidatingSession(false);
            return;
        }
        const validate = async () => {
            try {
                const filter = encodeURIComponent(`cr4a1_username eq '${storedUser}'`);
                const response = await fetch(`${API_PROXY}?table=cr4a1_usuarios_agendas&$filter=${filter}`);
                if (!response.ok) throw new Error(`API error: ${response.status}`);
                const data = await response.json();
                if (!data.value || data.value.length === 0) throw new Error('User not found');

                const dbUser = data.value[0];
                let freshRole = dbUser.cr4a1_role;

                // Autocura: usuário sem role no Dataverse (bug antigo ou conta nova) vira COMUM
                if (!freshRole || String(freshRole).trim() === '' || String(freshRole).trim() === 'null') {
                    freshRole = 'COMUM';
                    const userId = dbUser.cr4a1_usuarios_agendaid;
                    if (userId) {
                        await fetch(`${API_PROXY}?table=cr4a1_usuarios_agendas&id=${userId}`, {
                            method: 'PATCH',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ cr4a1_role: freshRole })
                        });
                        await adicionarUsuarioAoCalendarioComum(storedUser);
                    }
                }

                // O Dataverse é sempre a fonte da verdade: nunca ficamos presos a um cache local desatualizado
                setUserRole(freshRole);
                localStorage.setItem('kairos_user_role', freshRole);
            } catch (e) {
                console.warn('Sessão inválida:', e.message);
                localStorage.clear();
                setUser(null);
                setUserRole(null);
                setViewedUser(null);
            } finally {
                setIsValidatingSession(false);
            }
        };
        validate();
    }, []);

    const APP_VERSION = '1.0.2';

    useEffect(() => {
        const savedVersion = localStorage.getItem('kairos_version');
        if (savedVersion !== APP_VERSION) {
            localStorage.removeItem('kairos_events_cache');
            localStorage.removeItem('kairos_event_types');
            localStorage.setItem('kairos_version', APP_VERSION);
            window.location.reload();
        }
    }, []);

    useEffect(() => {
        const handleOnline = () => { setIsOnline(true); syncPendingQueue(); };
        const handleOffline = () => { setIsOnline(false); toast('Você está offline. Alterações serão salvas no dispositivo.', { icon: '✈️' }); };

        window.addEventListener('online', handleOnline);
        window.addEventListener('offline', handleOffline);
        return () => {
            window.removeEventListener('online', handleOnline);
            window.removeEventListener('offline', handleOffline);
        };
    }, []);

    // syncQueueVersion muda toda vez que a fila offline (localStorage) é mexida, pra forçar
    // quem lê a fila (ex.: notasComPendentes) a recalcular sem precisar duplicar o estado dela.
    const [syncQueueVersion, setSyncQueueVersion] = useState(0);
    const getQueue = () => JSON.parse(localStorage.getItem('kairos_sync_queue') || '[]');
    const setQueue = (queue) => {
        localStorage.setItem('kairos_sync_queue', JSON.stringify(queue));
        setSyncQueueVersion(v => v + 1);
    };

    const addToQueue = (task) => {
        const queue = getQueue();
        queue.push(task);
        setQueue(queue);
        toast('Salvo offline. Sincronizará automaticamente na volta da internet.', { icon: '☁️' });
    };

    const syncPendingQueue = async () => {
        const queue = getQueue();
        if (queue.length === 0) return;

        setIsSyncing(true);

        const newQueue = [];
        let successCount = 0;

        for (let i = 0; i < queue.length; i++) {
            const task = queue[i];
            try {
                let url = `${API_PROXY}?table=${task.table || 'cr4a1_agenda_kairoses'}`;
                if (task.method !== 'POST') url += `&id=${task.id}`;

                const response = await fetch(url, {
                    method: task.method,
                    headers: { 'Content-Type': 'application/json' },
                    body: task.body ? JSON.stringify(task.body) : undefined
                });

                if (!response.ok) {
                    // Se for 404 em DELETE ou PATCH de registro obsoleto que já não existe, não bloqueia a fila
                    if (response.status === 404 && (task.method === 'DELETE' || task.method === 'PATCH')) {
                        console.warn(`[syncPendingQueue] Registro inexistente (${task.id}), descartando tarefa obsoleta.`);
                        successCount++;
                        continue;
                    }
                    throw new Error(`Falha no envio da tarefa (HTTP ${response.status})`);
                }

                successCount++;

                // Se foi criação de nota com _tempId, resolver tempId para ID real do Dataverse nas próximas tarefas da fila
                if (task.table === 'cr4a1_notas_kairoses' && task._tempId) {
                    const createdData = await response.json().catch(() => null);
                    const realId = createdData?.cr4a1_notas_kairosid;
                    if (realId) {
                        for (let j = i + 1; j < queue.length; j++) {
                            if (queue[j].id === task._tempId) {
                                queue[j].id = realId;
                            }
                        }
                        setNotas(prev => {
                            const updated = prev.map(n => (n.cr4a1_notas_kairosid === task._tempId || n.cr4a1_id_da_nota === task._tempId) ? {
                                ...n,
                                cr4a1_notas_kairosid: realId,
                                _pendenteSync: false
                            } : n);
                            try { localStorage.setItem('kairos_notas_cache', JSON.stringify(updated)); } catch (e) { void e; }
                            return updated;
                        });
                    }
                }
            } catch (err) {
                console.warn('[syncPendingQueue] Falha ao sincronizar tarefa:', task, err);
                newQueue.push(task);
            }
        }

        setQueue(newQueue);
        setIsSyncing(false);
        if (successCount > 0) {
            toast.success(`${successCount} alteração(ões) sincronizada(s) com a nuvem!`);
            fetchEvents();
            fetchNotas();
        }
        if (newQueue.length > 0) {
            toast.error(`${newQueue.length} alteração(ões) ainda pendente(s). Sincronizaremos automaticamente.`);
        }
    };

    // Só o evento 'online' não basta: se a fila ficou pendente numa sessão anterior (ex.: a
    // pessoa fechou o app ainda offline), ninguém dispara a sincronização até o próximo login.
    useEffect(() => {
        if (user && navigator.onLine) syncPendingQueue();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [user]);

    // Mostra um toast com "Desfazer": se ninguém clicar dentro do prazo, onConfirm roda de verdade.
    const showUndoToast = (message, onUndo, onConfirm, duration = 5000) => {
        let undone = false;
        const toastId = toast(
            renderUndoToast(message, () => {
                undone = true;
                toast.dismiss(toastId);
                onUndo();
            }),
            { duration }
        );
        setTimeout(() => {
            if (!undone) onConfirm();
        }, duration + 50);
    };

    const fetchWorkspaces = useCallback(async (unidadesEmprestimoOverride = null) => {
        try {
            const condicoes = [
                `(cr4a1_criador_login eq '${user}')`,
                `(contains(cr4a1_membros_logins, '${user}'))`
            ];

            // Inclui workspaces correspondentes às unidades emprestadas (sem alterar a unidade principal do usuário)
            let unidadesEmprestadas = [];
            if (Array.isArray(unidadesEmprestimoOverride)) {
                unidadesEmprestadas = unidadesEmprestimoOverride;
            } else {
                try {
                    const cacheEmprestimo = JSON.parse(localStorage.getItem('kairos_unidades_emprestimo_cache') || '{}');
                    const userKey = String(user || '').trim().toLowerCase();
                    if (userKey && cacheEmprestimo[userKey]) {
                        unidadesEmprestadas = parseUnidadesEmprestimo(cacheEmprestimo[userKey]);
                    }
                } catch { /* ignora erro de localStorage */ }
            }

            unidadesEmprestadas.forEach(un => {
                const limpo = String(un || '').replace(/'/g, "''").trim();
                if (limpo) condicoes.push(`(cr4a1_nome eq '${limpo}')`);
            });

            const filter = encodeURIComponent(condicoes.join(' or '));
            const response = await fetch(`${API_PROXY}?table=cr4a1_calendarios_workspaceses&$filter=${filter}`);
            const data = await response.json();
            const rawList = data.value || [];
            const emprestadasSet = new Set(unidadesEmprestadas.map(u => String(u).toLowerCase()));
            const wsList = rawList.map(w => {
                const ehMembroDireto =
                    String(w.cr4a1_criador_login || '').toLowerCase() === String(user || '').toLowerCase() ||
                    parseAssignees(w.cr4a1_membros_logins).some(m => m.toLowerCase() === String(user || '').toLowerCase());
                return {
                    ...w,
                    _porEmprestimoUnidade: !ehMembroDireto && emprestadasSet.has(String(w.cr4a1_nome || '').trim().toLowerCase())
                };
            });

            // Descobre workspaces onde o usuário é apenas convidado externo em Fichas ou Listas
            const userLower = String(user || '').trim().toLowerCase();
            const wsConhecidos = new Set(wsList.map(w => w.cr4a1_calendarios_workspacesid));
            let wsConvidadosExtras = [];
            try {
                const userVariants = Array.from(new Set([user, userLower, user?.toUpperCase()].filter(Boolean)));
                const condFichas = userVariants.map(u => `contains(cr4a1_atividades, '${u}')`).join(' or ');
                const condListas = userVariants.map(u => `contains(cr4a1_automacao, '${u}')`).join(' or ');
                const [resFichasConv, resListasConv] = await Promise.all([
                    fetch(`${API_PROXY}?table=cr4a1_fichas&$select=cr4a1_workspace_id,cr4a1_atividades&$filter=${encodeURIComponent(condFichas)}`)
                        .then(r => r.ok ? r.json() : { value: [] }).catch(() => ({ value: [] })),
                    fetch(`${API_PROXY}?table=cr4a1_listas&$select=cr4a1_workspace_id,cr4a1_automacao&$filter=${encodeURIComponent(condListas)}`)
                        .then(r => r.ok ? r.json() : { value: [] }).catch(() => ({ value: [] }))
                ]);

                const wsIdsConvidados = new Set();
                (resFichasConv.value || []).forEach(f => {
                    const meta = parseFichaMeta(f.cr4a1_atividades);
                    if ((meta.convidados || []).some(c => String(c).toLowerCase() === userLower)) {
                        if (f.cr4a1_workspace_id && !wsConhecidos.has(f.cr4a1_workspace_id)) {
                            wsIdsConvidados.add(f.cr4a1_workspace_id);
                        }
                    }
                });
                (resListasConv.value || []).forEach(l => {
                    if (parseListaConvidados(l.cr4a1_automacao).some(c => String(c).toLowerCase() === userLower)) {
                        if (l.cr4a1_workspace_id && !wsConhecidos.has(l.cr4a1_workspace_id)) {
                            wsIdsConvidados.add(l.cr4a1_workspace_id);
                        }
                    }
                });

                if (wsIdsConvidados.size > 0) {
                    wsConvidadosExtras = [{
                        cr4a1_calendarios_workspacesid: '__espaco_convidados__',
                        cr4a1_nome: 'Espaço do Convidado',
                        cr4a1_cor_hex: '#6366f1',
                        _virtual: true,
                        _apenasFichasConvidado: true,
                        _workspacesOrigemIds: Array.from(wsIdsConvidados)
                    }];
                }
            } catch { /* ignora erro de busca de convidados */ }

            const wsListFinal = [...wsList, ...wsConvidadosExtras];

            setWorkspaces(wsListFinal);
            try { localStorage.setItem('kairos_workspaces_cache', JSON.stringify(wsListFinal)); } catch (e) { void e; }

            const idsParaAtivar = [];
            if (activeWorkspaces.length === 0) {
                const activeIds = wsListFinal.map(w => w.cr4a1_calendarios_workspacesid);
                setActiveWorkspaces(activeIds);
                try { localStorage.setItem('kairos_active_workspaces', JSON.stringify(activeIds)); } catch (e) { void e; }
            } else {
                if (unidadesEmprestadas.length > 0) {
                    wsList
                        .filter(w => emprestadasSet.has(String(w.cr4a1_nome || '').trim().toLowerCase()))
                        .forEach(w => idsParaAtivar.push(w.cr4a1_calendarios_workspacesid));
                }
                if (wsConvidadosExtras.length > 0) {
                    wsConvidadosExtras.forEach(w => idsParaAtivar.push(w.cr4a1_calendarios_workspacesid));
                }
                if (idsParaAtivar.length > 0) {
                    setActiveWorkspaces(prev => {
                        const proximo = [...new Set([...prev, ...idsParaAtivar])];
                        try { localStorage.setItem('kairos_active_workspaces', JSON.stringify(proximo)); } catch { /* ignora */ }
                        return proximo;
                    });
                }
            }
        } catch (error) {
            console.warn('Erro ao buscar Workspaces da nuvem, usando cache local:', error);
            try {
                const cached = localStorage.getItem('kairos_workspaces_cache');
                if (cached) {
                    const wsList = JSON.parse(cached);
                    if (Array.isArray(wsList) && wsList.length > 0) {
                        setWorkspaces(wsList);
                        if (activeWorkspaces.length === 0) {
                            setActiveWorkspaces(wsList.map(w => w.cr4a1_calendarios_workspacesid));
                        }
                    }
                }
            } catch (e) { void e; }
        }
    }, [user, activeWorkspaces.length]);

    const fetchUsers = useCallback(async () => {
        try {
            const baseSelect = 'cr4a1_usu_x00e1_rio,cr4a1_email,cr4a1_title,cr4a1_credenciaisid,cr4a1_matr_x00ed_cula,cr4a1_xstatus,cr4a1_filial,cr4a1_agenda_roles,statecode';
            const fetchCredenciais = async () => {
                // Tenta buscar incluindo a coluna cr4a1_unidades_emprestimo; caso a coluna ainda não exista no Dataverse, faz fallback sem quebrar o login/carregamento.
                const resComColuna = await fetch(`${API_PROXY}?table=cr4a1_credenciaises&$select=${baseSelect},cr4a1_unidades_emprestimo`).catch(() => null);
                if (resComColuna && resComColuna.ok) return { res: resComColuna, temColunaEmprestimo: true };
                const resSemColuna = await fetch(`${API_PROXY}?table=cr4a1_credenciaises&$select=${baseSelect}`).catch(() => null);
                return { res: resSemColuna, temColunaEmprestimo: false };
            };

            const [resUsers, credResult] = await Promise.all([
                fetch(`${API_PROXY}?table=cr4a1_usuarios_agendas`),
                fetchCredenciais()
            ]);
            const dataUsers = await resUsers.json();
            const dataCreds = credResult.res && credResult.res.ok ? await credResult.res.json() : { value: [] };
            const temColunaEmprestimo = credResult.temColunaEmprestimo;

            let cacheEmprestimoLocal = {};
            try {
                cacheEmprestimoLocal = JSON.parse(localStorage.getItem('kairos_unidades_emprestimo_cache') || '{}');
            } catch { cacheEmprestimoLocal = {}; }

            const credsMap = new Map();
            const credEmailsCache = {};
            (dataCreds.value || []).forEach(c => {
                if (c.cr4a1_usu_x00e1_rio) {
                    const key = c.cr4a1_usu_x00e1_rio.trim().toLowerCase();
                    const existing = credsMap.get(key);
                    const emailLimpo = (c.cr4a1_email || '').trim();
                    const emprestimoRaw = temColunaEmprestimo
                        ? (c.cr4a1_unidades_emprestimo || '')
                        : (cacheEmprestimoLocal[key] || '');
                    if (!existing || (!existing.email && emailLimpo)) {
                        credsMap.set(key, {
                            email: emailLimpo,
                            title: (c.cr4a1_title || '').trim(),
                            credenciaisId: c.cr4a1_credenciaisid,
                            matricula: String(c.cr4a1_matr_x00ed_cula || '').trim(),
                            status: (c.cr4a1_xstatus || '').trim(),
                            filial: (c.cr4a1_filial || '').trim(),
                            agendaRoles: (c.cr4a1_agenda_roles || '').trim(),
                            unidadesEmprestimo: parseUnidadesEmprestimo(emprestimoRaw),
                            unidadesEmprestimoRaw: joinUnidadesEmprestimo(parseUnidadesEmprestimo(emprestimoRaw)),
                            statecode: c.statecode,
                            rawUsername: c.cr4a1_usu_x00e1_rio.trim()
                        });
                    }
                    if (emailLimpo) {
                        credEmailsCache[key] = emailLimpo;
                    }
                    if (temColunaEmprestimo) {
                        cacheEmprestimoLocal[key] = joinUnidadesEmprestimo(parseUnidadesEmprestimo(c.cr4a1_unidades_emprestimo || ''));
                    }
                }
            });

            try {
                if (Object.keys(credEmailsCache).length > 0) {
                    localStorage.setItem('kairos_user_emails', JSON.stringify(credEmailsCache));
                }
                if (temColunaEmprestimo) {
                    localStorage.setItem('kairos_unidades_emprestimo_cache', JSON.stringify(cacheEmprestimoLocal));
                }
            } catch (e) { void e; }

            const agendaUsernamesSet = new Set();
            const merged = (dataUsers.value || []).map(u => {
                const uname = (u.cr4a1_username || '').trim().toLowerCase();
                if (uname) agendaUsernamesSet.add(uname);
                const cred = credsMap.get(uname);
                // Prioriza estritamente o e-mail cadastrado na tabela de credenciais (cr4a1_credenciaises)
                const email = cred?.email || (u.cr4a1_email || '').trim() || '';
                const nomeExibicaoJaPreenchido = u.cr4a1_nome_exibicao && String(u.cr4a1_nome_exibicao).trim();
                const nomeFormatadoPadrao = formatarPrimeiroEUltimoNome(cred?.title);
                const nomeExibicaoFinal = nomeExibicaoJaPreenchido
                    ? String(u.cr4a1_nome_exibicao).trim()
                    : (nomeFormatadoPadrao || u.cr4a1_username);

                // Se a coluna cr4a1_nome_exibicao ainda estiver vazia no Dataverse, persiste o padrão (Primeiro + Último nome)
                if (!nomeExibicaoJaPreenchido && nomeFormatadoPadrao && u.cr4a1_usuarios_agendaid) {
                    fetch(`${API_PROXY}?table=cr4a1_usuarios_agendas&id=${u.cr4a1_usuarios_agendaid}`, {
                        method: 'PATCH',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ cr4a1_nome_exibicao: nomeFormatadoPadrao })
                    }).catch(() => {});
                }

                const parsedCor = parseUserCorField(u.cr4a1_cor);
                const unidadePrincipal = (u.cr4a1_unidade || '').trim();
                const emprestadas = (cred?.unidadesEmprestimo || parseUnidadesEmprestimo(cacheEmprestimoLocal[uname] || ''))
                    .filter(un => un.toLowerCase() !== unidadePrincipal.toLowerCase());

                return {
                    ...u,
                    cr4a1_cor: parsedCor.corAvatar || u.cr4a1_cor,
                    _raw_cr4a1_cor: u.cr4a1_cor || '',
                    coresRecentesMarcaTexto: parsedCor.recentesMarcaTexto,
                    coresRecentesNota: parsedCor.recentesNota,
                    cr4a1_nome_exibicao: nomeExibicaoFinal,
                    cr4a1_email: email,
                    email: email,
                    cr4a1_credenciaisid: cred?.credenciaisId || u.cr4a1_credenciaisid,
                    cr4a1_unidades_emprestimo: joinUnidadesEmprestimo(emprestadas),
                    unidadesEmprestimo: emprestadas
                };
            });

            // Se o usuário logado tiver unidades emprestadas vindas da nuvem, garante carregamento dos workspaces correspondentes
            const userLogadoKey = String(user || '').trim().toLowerCase();
            if (userLogadoKey) {
                const meuRegistro = merged.find(u => String(u.cr4a1_username || '').trim().toLowerCase() === userLogadoKey);
                if (meuRegistro?.unidadesEmprestimo?.length > 0) {
                    fetchWorkspaces(meuRegistro.unidadesEmprestimo);
                }
            }

            // Usuários ativos em cr4a1_credenciaises que ainda não estão em cr4a1_usuarios_agendas
            const pendentes = [];
            credsMap.forEach((cred, key) => {
                const isInativo = cred.status.toLowerCase() === 'inativo' || cred.statecode === 1;
                if (!isInativo && !agendaUsernamesSet.has(key)) {
                    const nomePadrao = formatarPrimeiroEUltimoNome(cred.title) || cred.rawUsername;
                    pendentes.push({
                        cr4a1_username: cred.rawUsername,
                        cr4a1_nome_exibicao: nomePadrao,
                        cr4a1_title: cred.title,
                        cr4a1_password: cred.matricula || cred.rawUsername,
                        cr4a1_unidade: cred.filial || '',
                        cr4a1_role: cred.agendaRoles || 'COMUM',
                        cr4a1_email: cred.email || '',
                        email: cred.email || '',
                        cr4a1_credenciaisid: cred.credenciaisId,
                        cr4a1_xstatus: cred.status || 'Ativo',
                        _apenasCredencial: true
                    });
                }
            });
            pendentes.sort((a, b) => (a.cr4a1_nome_exibicao || '').localeCompare(b.cr4a1_nome_exibicao || '', 'pt-BR'));

            setCredenciaisPendentes(pendentes);
            setAllUsers(uniqueByUsername(merged));
        } catch (error) { console.error('Erro ao buscar usuários:', error); }
    }, []);

    const fetchEventTypes = useCallback(async () => {
        try {
            const response = await fetch(`${API_PROXY}?table=cr4a1_tipos_eventoses`);
            if (response.ok) {
                const data = await response.json();
                if (data.value && data.value.length > 0) {
                    const formatted = data.value.map(t => ({
                        id: t.cr4a1_tipos_eventoid,
                        name: t.cr4a1_nome,
                        emoji: t.cr4a1_emoji,
                        layer: t.cr4a1_camada || 'nenhuma'
                    }));
                    setEventTypes(formatted);
                    localStorage.setItem('kairos_event_types', JSON.stringify(formatted));
                }
            }
        } catch (error) { console.log("Usando tipos locais"); }
    }, []);

    const fetchBiPermissoes = useCallback(async () => {
        try {
            const response = await fetch(`${API_PROXY}?table=cr4a1_bi_permissaos`);
            const data = await response.json();
            setBiPermissoes(data.value || []);
        } catch (error) { console.error('Erro ao buscar permissões de BI:', error); }
    }, []);

    const fetchDadosComerciais = useCallback(async () => {
        try {
            const resOrgs = await fetch(`${API_PROXY}?table=cr4a1_echoe_organizacoeses`);
            const dataOrgs = await resOrgs.json();
            setOrganizacoes(dataOrgs.value || []);

            let filtroVisitas = '';
            const permissoesElevadas = ['SECRETARIA', 'ADMIN', 'COORD COMERCIAL'];
            if (!checkAccess(userRole, permissoesElevadas)) {
                filtroVisitas = `&$filter=cr4a1_visitante eq '${user}'`;
            }

            const resVisitas = await fetch(`${API_PROXY}?table=cr4a1_echoe_visitases${filtroVisitas}`);
            const dataVisitas = await resVisitas.json();
            setVisitas(dataVisitas.value || []);
        } catch (error) {
            console.error("Erro ao carregar dados comerciais:", error);
        }
    }, [user, userRole]);

    const fetchAppRoles = useCallback(async () => {
        try {
            const res = await fetch(`${API_PROXY}?table=cr4a1_app_roles`);
            const data = await res.json();
            setAppRoles(data.value || []);
        } catch (error) {
            console.error('Erro ao carregar roles:', error);
        }
    }, []);

    const fetchSsmaDados = useCallback(async () => {
        try {
            const resAtividades = await fetch(`${API_PROXY}?table=cr4a1_ssma_atividades`);
            const dataAtividades = await resAtividades.json();
            setSsmaAtividades(dataAtividades.value || []);

            const resGastos = await fetch(`${API_PROXY}?table=cr4a1_ssma_gastos`);
            const dataGastos = await resGastos.json();
            setSsmaGastos(dataGastos.value || []);

            const resIndicadores = await fetch(`${API_PROXY}?table=cr4a1_ssma_indicadors`);
            const dataIndicadores = await resIndicadores.json();
            setSsmaIndicadores(dataIndicadores.value || []);

            const resRecorrencias = await fetch(`${API_PROXY}?table=cr4a1_ssma_recorrencias`);
            const dataRecorrencias = await resRecorrencias.json();
            setSsmaRecorrencias(dataRecorrencias.value || []);
        } catch (error) {
            console.error("Erro ao carregar dados de SSMA:", error);
        }
    }, []);

    /*const fetchEvents = useCallback(async () => {
        if (workspaces.length === 0) {
            setEvents([]);
            return;
        }

        setLoading(true);
        try {
            if (!navigator.onLine) throw new Error('Offline');

            const wsFilter = workspaces.map(w => `cr4a1_workspace_id eq '${w.cr4a1_calendarios_workspacesid}'`).join(' or ');
            const response = await fetch(`${API_PROXY}?table=cr4a1_agenda_kairoses&$filter=${encodeURIComponent(wsFilter)}`);
            const data = await response.json();

            const mapped = (data.value || []).filter(e => !e.cr4a1_privado || e.cr4a1_user_login === user).map(e => {
                let localStart = e.cr4a1_data_inicio;
                if (e.cr4a1_data_inicio?.includes('Z')) {
                    const startObj = new Date(e.cr4a1_data_inicio);
                    localStart = format(startObj, 'yyyy-MM-dd');
                    e.cr4a1_hora_inicio = format(startObj, 'HH:mm');
                }
                return {
                    ...e,
                    cr4a1_data_inicio: localStart,
                    cr4a1_dia_inteiro: e.cr4a1_detalhes?.includes('[DIA_INTEIRO]'),
                    cr4a1_detalhes: e.cr4a1_detalhes?.replace('[DIA_INTEIRO]', '').trim(),
                    cr4a1_subtasks: e.cr4a1_subtasks || "[]"
                };
            });
            setEvents(mapped);
            localStorage.setItem('kairos_events_cache', JSON.stringify(mapped));
        } catch (error) {
            setEvents(JSON.parse(localStorage.getItem('kairos_events_cache') || '[]'));
        } finally { setLoading(false); }
    }, [workspaces, user]);*/

    // --- BUSCAR NOTAS COM RESILIÊNCIA E CACHE OFFLINE ---
    const fetchNotas = useCallback(async () => {
        if (!user) return;
        let currentWorkspaces = workspaces;
        if (currentWorkspaces.length === 0) {
            try {
                currentWorkspaces = JSON.parse(localStorage.getItem('kairos_workspaces_cache') || '[]');
            } catch (e) { void e; }
        }

        if (currentWorkspaces.length === 0) {
            return;
        }

        const safeParseJson = (str, fallback = []) => {
            if (!str) return fallback;
            if (typeof str !== 'string') return str;
            try {
                return JSON.parse(str);
            } catch (e) {
                console.warn('[fetchNotas] JSON corrompido em bloco de nota:', e);
                return fallback;
            }
        };

        try {
            const userLower = String(user || '').trim().toLowerCase();
            const userVariants = Array.from(new Set([user, userLower, user?.toUpperCase()].filter(Boolean)));
            const wsClauses = currentWorkspaces.map(w => `cr4a1_workspace_id eq '${w.cr4a1_calendarios_workspacesid}'`);
            const shareClauses = userVariants.map(u => `contains(cr4a1_privado, '${u}')`);
            const wsFilter = [...wsClauses, ...shareClauses].join(' or ');
            const response = await fetch(`${API_PROXY}?table=cr4a1_notas_kairoses`, {
                headers: {
                    'x-dataverse-filter': wsFilter
                }
            });

            if (!response.ok) {
                throw new Error(`Falha ao obter notas da nuvem (HTTP ${response.status})`);
            }

            const data = await response.json();
            const rawNotas = Array.isArray(data.value) ? data.value : [];

            // Regra de privacidade e parsing resiliente
            const notasFiltradas = rawNotas.filter(nota => {
                const compartilhamento = parseCompartilhamento(nota.cr4a1_privado);
                const isAuthor = String(nota.cr4a1_user_login || '').trim().toLowerCase() === userLower;
                const isShared = Object.keys(compartilhamento || {}).some(k => k.trim().toLowerCase() === userLower);
                return !nota.cr4a1_private || isAuthor || isShared;
            }).map(nota => {
                const parsedConteudo = safeParseJson(nota.cr4a1_conteudo, []);
                const { corNota, fichaId, fichaTitulo, notificacoesInbox, blocosLimpos } = extrairMetaConteudoNota(parsedConteudo, nota.cr4a1_cor);
                return {
                    ...nota,
                    cr4a1_cor: corNota || '',
                    cr4a1_ficha_id: fichaId || '',
                    cr4a1_ficha_titulo: fichaTitulo || '',
                    notificacoesInbox: notificacoesInbox || [],
                    compartilhamento: parseCompartilhamento(nota.cr4a1_privado),
                    cr4a1_conteudo: blocosLimpos,
                    cr4a1_arquivos: safeParseJson(nota.cr4a1_arquivos, [])
                };
            });

            setNotas(notasFiltradas);
            try {
                localStorage.setItem('kairos_notas_cache', JSON.stringify(notasFiltradas));
            } catch (err) {
                console.warn('[fetchNotas] Falha ao persistir cache de notas:', err);
            }
        } catch (error) {
            console.warn("Sem conexão com a nuvem, carregando notas do cache local:", error);
            try {
                const cached = localStorage.getItem('kairos_notas_cache');
                if (cached) {
                    const parsed = JSON.parse(cached);
                    if (Array.isArray(parsed) && parsed.length > 0) {
                        setNotas(parsed.map(n => {
                            const { corNota, fichaId, fichaTitulo, blocosLimpos } = extrairMetaConteudoNota(n.cr4a1_conteudo, n.cr4a1_cor);
                            return {
                                ...n,
                                cr4a1_cor: corNota || '',
                                cr4a1_ficha_id: fichaId || n.cr4a1_ficha_id || '',
                                cr4a1_ficha_titulo: fichaTitulo || n.cr4a1_ficha_titulo || '',
                                cr4a1_conteudo: blocosLimpos,
                                compartilhamento: n.compartilhamento || parseCompartilhamento(n.cr4a1_privado)
                            };
                        }));
                    }
                }
            } catch (cacheErr) {
                console.error("Falha ao recuperar cache local de notas:", cacheErr);
            }
        }
    }, [workspaces, user]);

    useEffect(() => { fetchNationalHolidays(currentDate.getFullYear()).then(setHolidays); }, [currentDate.getFullYear()]);

    useEffect(() => {
        if (user) {
            fetchUsers();
            fetchEventTypes();
            fetchWorkspaces();
            fetchDadosComerciais();
            fetchSsmaDados();
            fetchBiPermissoes();
            fetchAppRoles();
        }
    }, [user, fetchUsers, fetchEventTypes, fetchWorkspaces, fetchDadosComerciais, fetchSsmaDados, fetchBiPermissoes, fetchAppRoles]);

    const [hubAtividades, setHubAtividades] = useState([]);
    useEffect(() => {
        if (!user) { setHubAtividades([]); return; }
        let cancelado = false;
        const carregar = () => {
            fetchAtividadesHubAdm().then(dados => {
                if (!cancelado) setHubAtividades(dados);
            });
        };
        carregar();
        const intervalo = setInterval(carregar, 60000);
        return () => { cancelado = true; clearInterval(intervalo); };
    }, [user]);

    // Alertas locais no sininho e toast para entregas do Hub Kairós pendentes/reprovadas do usuário
    const hubNotificadosRef = useRef(new Set());
    useEffect(() => {
        if (!user || hubAtividades.length === 0) return;
        const userLower = String(user).trim().toLowerCase();
        const hoje = format(new Date(), 'yyyy-MM-dd');
        const em2Dias = format(addDays(new Date(), 2), 'yyyy-MM-dd');

        for (const a of hubAtividades) {
            if (!deveNotificarPrazoHub(a)) continue;
            const { loginMatch } = resolverUsuarioAgendaParaHub(a, allUsers);
            if (String(loginMatch || '').trim().toLowerCase() !== userLower) continue;

            const prazo = obterPrazoEfetivoHub(a);
            if (!prazo || prazo > em2Dias) continue;

            const status = normalizarStatusHub(a.cr4a1_status);
            const chave = `hub-alerta-${a.cr4a1_ind_atividadeid}-${status}-${prazo}`;
            if (hubNotificadosRef.current.has(chave)) continue;
            hubNotificadosRef.current.add(chave);

            const jaAvisado = (() => {
                try {
                    const vistos = JSON.parse(localStorage.getItem('kairos_hub_alertas_vistos') || '[]');
                    if (vistos.includes(chave)) return true;
                    localStorage.setItem('kairos_hub_alertas_vistos', JSON.stringify([...vistos, chave].slice(-200)));
                    return false;
                } catch { return false; }
            })();
            if (jaAvisado) continue;

            const tituloItem = a.cr4a1_tema || a.cr4a1_tipo || 'Indicador Hub';
            const prefixo = status === 'Reprovado'
                ? 'Entrega reprovada no Hub'
                : (prazo < hoje ? 'Entrega atrasada no Hub' : prazo === hoje ? 'Entrega vence hoje no Hub' : 'Entrega próxima no Hub');

            salvarNotificacaoNoApp({
                destinatario: user,
                tipo: 'evento_proximo',
                titulo: prefixo,
                mensagem: `${prefixo}: "${tituloItem}" (prazo ${prazo.split('-').reverse().join('/')}).`,
                itemTitulo: tituloItem,
                origem: 'Hub Kairós'
            });
            toast(`${prefixo}: ${tituloItem}`, { icon: status === 'Reprovado' ? '⚠️' : '📊', duration: 6000 });
        }
    }, [user, hubAtividades, allUsers]);

    useEffect(() => {
        if (user && workspaces.length > 0) {
            fetchEvents();
            fetchNotas(); // Busca as notas sempre que os workspaces ou utilizador mudam
        }
    }, [fetchEvents, fetchNotas, workspaces]);

    // Não existe cron/servidor rodando sozinho: a geração de atividades recorrentes do
    // SSMA só acontece quando alguém (qualquer usuário logado) abre o app e este efeito
    // roda. Se vários ciclos venceram sem ninguém abrir o app, gera só o mais recente
    // (proximoCicloPendente já resolve isso) — nunca uma fila de atrasados.
    const geracaoRecorrenciaEmAndamento = useRef(new Set());
    useEffect(() => {
        if (!user || ssmaRecorrencias.length === 0) return;

        ssmaRecorrencias.forEach(async (rec) => {
            const id = rec.cr4a1_ssma_recorrenciaid;
            if (rec.cr4a1_ativo === 'Não') return;
            if (geracaoRecorrenciaEmAndamento.current.has(id)) return;

            const ciclo = proximoCicloPendente(rec);
            if (!ciclo) return;

            const cicloStr = format(ciclo, 'yyyy-MM-dd');
            const jaExiste = ssmaAtividades.some(a => a.cr4a1_recorrencia_id === id && a.cr4a1_data_inicio === cicloStr);
            if (jaExiste) return;

            geracaoRecorrenciaEmAndamento.current.add(id);
            try {
                const intervalo = SSMA_FREQUENCIA_DIAS[rec.cr4a1_frequencia] || 1;
                await fetch(`${API_PROXY}?table=cr4a1_ssma_atividades`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        cr4a1_competencia: format(ciclo, 'MM/yyyy'),
                        cr4a1_unidade: rec.cr4a1_unidade,
                        cr4a1_tecnico_login: rec.cr4a1_tecnico_login,
                        cr4a1_tipo: rec.cr4a1_tipo,
                        cr4a1_tema: rec.cr4a1_tema || '',
                        cr4a1_data_inicio: cicloStr,
                        cr4a1_prazo: format(addDays(ciclo, intervalo - 1), 'yyyy-MM-dd'),
                        cr4a1_data_fim_real: '',
                        cr4a1_previsto: 1,
                        cr4a1_realizado: 0,
                        cr4a1_status: 'Não iniciado',
                        cr4a1_criticidade: rec.cr4a1_criticidade || 'Média',
                        cr4a1_responsavel: rec.cr4a1_tecnico_login,
                        cr4a1_evidencia: '',
                        cr4a1_arquivos_evidencia: '[]',
                        cr4a1_observacao: '',
                        cr4a1_recorrencia_id: id,
                        cr4a1_notificado: 'Não'
                    })
                });
                await fetch(`${API_PROXY}?table=cr4a1_ssma_recorrencias&id=${id}`, {
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ cr4a1_ultima_geracao: cicloStr })
                });
                await fetchSsmaDados();
            } catch (error) {
                console.error('Erro ao gerar atividade recorrente:', error);
            } finally {
                geracaoRecorrenciaEmAndamento.current.delete(id);
            }
        });
    }, [user, ssmaRecorrencias, ssmaAtividades, fetchSsmaDados]);

    // Avisa o técnico (dentro do app, via toast) quando uma atividade recorrente nova foi
    // gerada pra ele — só uma vez por atividade (cr4a1_notificado grava isso no Dataverse,
    // notificadosRef evita duplicar o toast por causa da corrida entre o PATCH e o refetch).
    const notificadosRef = useRef(new Set());
    useEffect(() => {
        if (!user) return;
        ssmaAtividades
            .filter(a => a.cr4a1_recorrencia_id && a.cr4a1_tecnico_login === user && a.cr4a1_notificado !== 'Sim' && !notificadosRef.current.has(a.cr4a1_ssma_atividadeid))
            .forEach(a => {
                notificadosRef.current.add(a.cr4a1_ssma_atividadeid);
                const prazoFmt = a.cr4a1_prazo ? format(new Date(a.cr4a1_prazo + 'T12:00:00'), 'dd/MM') : '-';
                toast.success(`Nova atividade SSMA: ${a.cr4a1_tipo}${a.cr4a1_tema ? ' — ' + a.cr4a1_tema : ''} (prazo ${prazoFmt})`, { icon: '🦺', duration: 6000 });
                fetch(`${API_PROXY}?table=cr4a1_ssma_atividades&id=${a.cr4a1_ssma_atividadeid}`, {
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ cr4a1_notificado: 'Sim' })
                }).catch(() => {});
            });
    }, [user, ssmaAtividades]);

    const filteredEvents = useMemo(() => {
        if (activeWorkspaces.length === 0) return [];
        const wsMap = new Map(workspaces.map(w => [w.cr4a1_calendarios_workspacesid, w]));
        const virtualConvidadosAtivo = activeWorkspaces.includes('__espaco_convidados__');

        const eventosNormais = events.filter(event => {
            if (!event.cr4a1_workspace_id) {
                // Eventos sem workspace específico são exibidos se o usuário tiver acesso
                return !event.cr4a1_privado || isAssignedTo(event.cr4a1_user_login, user);
            }

            const ehWorkspaceDireto = wsMap.has(event.cr4a1_workspace_id) && !wsMap.get(event.cr4a1_workspace_id)?._apenasFichasConvidado;

            if (ehWorkspaceDireto) {
                if (!activeWorkspaces.includes(event.cr4a1_workspace_id)) return false;
            } else {
                // Evento de tarefa/subtask originária de outro workspace onde o usuário é apenas convidado:
                // Só aparece se o filtro virtual "Espaço do Convidado" estiver ativo, for do tipo Tarefa e for competente a este usuário!
                if (!virtualConvidadosAtivo) return false;
                const ehMinhaTarefa = event.cr4a1_tipo === 'Tarefa' && isAssignedTo(event.cr4a1_user_login, user);
                if (!ehMinhaTarefa) return false;
            }

            const matchesText = !filters.text || (matchesSearch(event.cr4a1_titulo, filters.text)) || (matchesSearch(event.cr4a1_detalhes, filters.text)) || (matchesSearch(event.cr4a1_local, filters.text));
            const matchesUser = filters.users.length === 0 || parseAssignees(event.cr4a1_user_login).some(u => filters.users.includes(u));
            const matchesType = filters.types.length === 0 || filters.types.includes(event.cr4a1_tipo);
            return matchesText && matchesUser && matchesType;
        });

        const eventosHub = hubAtividades
            .filter(a => usuarioPodeVerEntregaHub(a, { currentUserLogin: user, userRole, allUsers }))
            .map(a => mapearAtividadeHubParaEventoAgenda(a, allUsers))
            .filter(Boolean)
            .filter(ev => {
                if (!activeWorkspaces.includes(ev.cr4a1_workspace_id)) return false;
                const matchesText = !filters.text || matchesSearch(ev.cr4a1_titulo, filters.text) || matchesSearch(ev.cr4a1_descricao, filters.text);
                const matchesUser = filters.users.length === 0 || parseAssignees(ev.cr4a1_user_login).some(u => filters.users.includes(u));
                const matchesType = filters.types.length === 0;
                return matchesText && matchesUser && matchesType;
            });

        return [...eventosNormais, ...eventosHub];
    }, [events, hubAtividades, filters, activeWorkspaces, workspaces, user, userRole, allUsers]);

    const toggleWorkspaceFilter = (wsId) => {
        setActiveWorkspaces(prev => {
            const next = prev.includes(wsId) ? prev.filter(id => id !== wsId) : [...prev, wsId];
            try { localStorage.setItem('kairos_active_workspaces', JSON.stringify(next)); } catch (e) { void e; }
            return next;
        });
    };

    /*const login = async (username, password) => {
        try {
            const filter = encodeURIComponent(`cr4a1_username eq '${username}' and cr4a1_password eq '${password}'`);
            const response = await fetch(`${API_PROXY}?table=cr4a1_usuarios_agendas&$filter=${filter}`);
            if (!response.ok) throw new Error(`API Error: ${response.status}`);
            const data = await response.json();

            const permissoesUsuario = data.value?.[0]?.cr4a1_role || 'COMUM';

            if (data.value && data.value.length === 1) {
                const userData = data.value[0];
                localStorage.setItem('kairos_logged_user', username);
                localStorage.setItem('kairos_user_role', permissoesUsuario);
                setUser(username);
                setUserRole(permissoesUsuario);
                setViewedUser(username);
                return { success: true };
            }
            return { success: false, reason: 'invalid_credentials' };
        } catch (error) {
            return { success: false, reason: 'connection_error' };
        }
    };*/

    const addEvent = async (eventData) => {
        const permissoesElevadas = ['SECRETARIA', 'ADMIN', 'COORD COMERCIAL'];
        const requestedUsers = parseAssignees(eventData.targetUser);
        const targetUsers = requestedUsers.length > 0 ? requestedUsers : [checkAccess(userRole, permissoesElevadas) ? viewedUser : user];
        const targetUser = joinAssignees(targetUsers);

        const detailsField = eventData.allDay ? `[DIA_INTEIRO] ${eventData.details || ''}` : eventData.details;
        const generatedId = crypto.randomUUID();

        let utcStartDate = eventData.startDate;
        let utcEndDate = eventData.endDate;
        if (!eventData.allDay) {
            utcStartDate = new Date(`${eventData.startDate}T${eventData.startHour}:00`).toISOString();
            utcEndDate = new Date(`${eventData.endDate}T${eventData.endHour}:00`).toISOString();
        }

        const newEventDB = {
            cr4a1_event_id: generatedId,
            cr4a1_titulo: eventData.cr4a1_titulo,
            cr4a1_user_login: targetUser,
            cr4a1_data_inicio: utcStartDate,
            cr4a1_data_fim: utcEndDate,
            cr4a1_hora_inicio: eventData.allDay ? '00:00' : eventData.startHour,
            cr4a1_hora_fim: eventData.allDay ? '23:59' : eventData.endHour,
            cr4a1_tipo: eventData.type,
            cr4a1_local: (eventData.local || '').trim(),
            cr4a1_detalhes: detailsField,
            cr4a1_subtasks: eventData.cr4a1_subtasks,
            cr4a1_privado: eventData.cr4a1_privado,
            cr4a1_arquivos: JSON.stringify(eventData.files || []),
            cr4a1_workspace_id: eventData.workspaceId
        };

        const optimisticEvent = {
            ...newEventDB,
            cr4a1_agenda_kairosid: generatedId,
            cr4a1_data_inicio: eventData.startDate,
            cr4a1_data_fim: eventData.endDate,
            cr4a1_dia_inteiro: eventData.allDay
        };
        setEvents(prev => [...prev, optimisticEvent]);

        if (!isOnline) { addToQueue({ method: 'POST', body: newEventDB }); return; }

        try {
            const response = await fetch(`${API_PROXY}?table=cr4a1_agenda_kairoses`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(newEventDB)
            });

            if (!response.ok) {
                const errorData = await response.json();
                throw new Error(errorData.error?.message || 'Erro ao salvar no Dataverse');
            }

            const savedData = await response.json().catch(() => ({}));
            fetchEvents();
            return { ...newEventDB, cr4a1_agenda_kairosid: savedData?.cr4a1_agenda_kairosid || generatedId };
        } catch (error) {
            toast.error(`Erro ao salvar evento.`);
            console.error("Erro detalhado:", error);
            setEvents(prev => prev.filter(e => e.cr4a1_agenda_kairosid !== generatedId));
        }
    };

    const updateEvent = async (eventData) => {
        const id = eventData.cr4a1_agenda_kairosid;
        const detailsField = eventData.allDay ? `[DIA_INTEIRO] ${eventData.details || ''}` : eventData.details;
        const requestedUsers = parseAssignees(eventData.targetUser);
        const updatedTargetUser = joinAssignees(requestedUsers.length > 0 ? requestedUsers : [user]);

        let utcStartDate = eventData.startDate;
        let utcEndDate = eventData.endDate;
        if (!eventData.allDay) {
            utcStartDate = new Date(`${eventData.startDate}T${eventData.startHour}:00`).toISOString();
            utcEndDate = new Date(`${eventData.endDate}T${eventData.endHour}:00`).toISOString();
        }

        const updatedEventDB = {
            cr4a1_titulo: eventData.cr4a1_titulo,
            cr4a1_user_login: updatedTargetUser,
            cr4a1_data_inicio: utcStartDate,
            cr4a1_data_fim: utcEndDate,
            cr4a1_hora_inicio: eventData.allDay ? '00:00' : eventData.startHour,
            cr4a1_hora_fim: eventData.allDay ? '23:59' : eventData.endHour,
            cr4a1_tipo: eventData.type,
            cr4a1_local: (eventData.local || '').trim(),
            cr4a1_detalhes: detailsField,
            cr4a1_subtasks: eventData.cr4a1_subtasks,
            cr4a1_privado: eventData.cr4a1_privado,
            cr4a1_arquivos: JSON.stringify(eventData.files || []),
            cr4a1_workspace_id: eventData.workspaceId
        };

        if (!isOnline) { addToQueue({ method: 'PATCH', id: id, body: updatedEventDB }); return; }

        try {
            const response = await fetch(`${API_PROXY}?table=cr4a1_agenda_kairoses&id=${id}`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(updatedEventDB)
            });

            if (!response.ok) throw new Error('Falha na resposta do servidor');

            fetchEvents();
            return { ...eventData, cr4a1_agenda_kairosid: id };
        } catch (error) {
            toast.error("Erro ao atualizar evento.");
            addToQueue({ method: 'PATCH', id: id, body: updatedEventDB });
        }
    };

    const deleteEvent = async (id, owner) => {
        const finalId = (typeof id === 'object') ? id.cr4a1_agenda_kairosid : id;
        const finalOwner = (typeof id === 'object') ? id.cr4a1_user_login : owner;

        const permissoesElevadas = ['SECRETARIA', 'ADMIN', 'COORD COMERCIAL'];
        if (!checkAccess(userRole, permissoesElevadas) && !isAssignedTo(finalOwner, user)) {
            toast.error("Permissão negada.");
            return;
        }

        const removedEvent = events.find(e => e.cr4a1_agenda_kairosid === finalId);
        setEvents(prev => prev.filter(e => e.cr4a1_agenda_kairosid !== finalId));

        showUndoToast(
            'Evento excluído.',
            () => { if (removedEvent) setEvents(prev => [...prev, removedEvent]); },
            async () => {
                if (!isOnline) { addToQueue({ method: 'DELETE', id: finalId }); return; }
                try {
                    await fetch(`${API_PROXY}?table=cr4a1_agenda_kairoses&id=${finalId}`, { method: 'DELETE' });
                    fetchEvents();
                } catch (error) { addToQueue({ method: 'DELETE', id: finalId }); }
            }
        );
    };

    const moveEvent = async (eventId, newDate) => {
        const event = events.find(e => e.cr4a1_agenda_kairosid === eventId);
        const permissoesElevadas = ['SECRETARIA', 'ADMIN', 'COORD COMERCIAL'];
        if (!event || (!checkAccess(userRole, permissoesElevadas) && !isAssignedTo(event.cr4a1_user_login, user))) return;

        await updateEvent({
            ...event,
            startDate: newDate,
            endDate: newDate,
            title: event.cr4a1_titulo,
            startHour: event.cr4a1_hora_inicio,
            allDay: event.cr4a1_dia_inteiro,
            local: event.cr4a1_local || '',
            details: event.cr4a1_detalhes,
            targetUser: event.cr4a1_user_login,
            workspaceId: event.cr4a1_workspace_id,
            cr4a1_subtasks: event.cr4a1_subtasks
        });
    };

    const addEventType = async (name, emoji, layer = 'nenhuma') => {
        try {
            const tempId = crypto.randomUUID();
            const newType = { id: tempId, name: name, emoji: emoji, layer: layer };

            setEventTypes(prev => {
                const updated = [...prev, newType];
                localStorage.setItem('kairos_event_types', JSON.stringify(updated));
                return updated;
            });

            await fetch(`${API_PROXY}?table=cr4a1_tipos_eventoses`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ cr4a1_nome: name, cr4a1_emoji: emoji, cr4a1_camada: layer })
            });

            fetchEventTypes();
        } catch (error) {
            console.error(error);
            toast.error("Erro ao adicionar tipo de evento");
        }
    };

    const updateEventType = async (id, name, emoji, layer = 'nenhuma') => {
        try {
            setEventTypes(prev => {
                const updated = prev.map(t => t.id === id ? { ...t, name, emoji, layer } : t);
                localStorage.setItem('kairos_event_types', JSON.stringify(updated));
                return updated;
            });

            await fetch(`${API_PROXY}?table=cr4a1_tipos_eventoses&id=${id}`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ cr4a1_nome: name, cr4a1_emoji: emoji, cr4a1_camada: layer })
            });

            fetchEventTypes();
        } catch (error) {
            console.error(error);
            toast.error("Erro ao atualizar tipo de evento");
        }
    };

    const deleteEventType = async (id) => {
        try {
            await fetch(`${API_PROXY}?table=cr4a1_tipos_eventoses&id=${id}`, { method: 'DELETE' });
            fetchEventTypes();
        } catch (error) { console.error(error); }
    };

    // Grava (cria ou atualiza) o override de roles de um painel de BI específico.
    // `rolesArray` é a lista completa e explícita de roles que passam a poder ver o
    // painel — mesmo vazia (painel escondido de todo mundo, exceto ADMIN, que sempre
    // vê tudo via checkAccess). Para voltar ao allowedRoles padrão do biConfig.js,
    // use resetBiPermission em vez de mandar a lista padrão aqui — isso apaga o
    // override em vez de duplicar o valor padrão numa linha no Dataverse.
    const upsertBiPermission = async (biId, biTitle, rolesArray) => {
        try {
            const existing = biPermissoes.find(p => p.cr4a1_biid === biId);
            const rolesStr = joinRoles(rolesArray);
            if (existing) {
                await fetch(`${API_PROXY}?table=cr4a1_bi_permissaos&id=${existing.cr4a1_bi_permissaoid}`, {
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ cr4a1_rolespermitidas: rolesStr })
                });
            } else {
                await fetch(`${API_PROXY}?table=cr4a1_bi_permissaos`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ cr4a1_nome: biTitle, cr4a1_biid: biId, cr4a1_rolespermitidas: rolesStr })
                });
            }
            await fetchBiPermissoes();
            toast.success('Permissões do painel BI atualizadas!');
        } catch (error) {
            console.error(error);
            toast.error('Erro ao atualizar permissões do painel BI.');
        }
    };

    // Remove o override, fazendo o painel voltar a usar o allowedRoles padrão do biConfig.js.
    const resetBiPermission = async (biId) => {
        try {
            const existing = biPermissoes.find(p => p.cr4a1_biid === biId);
            if (existing) {
                await fetch(`${API_PROXY}?table=cr4a1_bi_permissaos&id=${existing.cr4a1_bi_permissaoid}`, { method: 'DELETE' });
                await fetchBiPermissoes();
            }
            toast.success('Painel restaurado para as roles padrão.');
        } catch (error) {
            console.error(error);
            toast.error('Erro ao restaurar permissões do painel BI.');
        }
    };

    const availableRoles = useMemo(
        () => Array.from(new Set([...ALL_KNOWN_ROLES, ...appRoles.map(r => r.cr4a1_nome).filter(Boolean)])).sort(),
        [appRoles]
    );

    // cr4a1_role guarda as roles separadas por vírgula, então uma vírgula no nome quebraria
    // a leitura; "ALL" é o curinga dos painéis de BI. Devolve o nome normalizado ou null.
    const normalizeRoleName = (raw) => {
        const name = String(raw || '').trim().replace(/\s+/g, ' ').toUpperCase();
        if (!name) { toast.error('Informe o nome da role.'); return null; }
        if (name.includes(',')) { toast.error('O nome da role não pode ter vírgula.'); return null; }
        if (name === 'ALL') { toast.error('"ALL" é um nome reservado.'); return null; }
        return name;
    };

    // Troca (newName) ou remove (newName === null) uma role em todos os usuários que a têm e
    // nos overrides de painéis de BI que a citam, para nenhum registro ficar apontando pra
    // uma role que deixou de existir. Roles customizadas não têm mapeamento de workspace
    // (ROLE_WORKSPACE_MAP só cobre as do biConfig), então não há adesão a reconciliar.
    const cascadeRoleChange = async (oldName, newName) => {
        const swap = (list) => {
            const mapped = list.map(r => r === oldName ? newName : r).filter(Boolean);
            return Array.from(new Set(mapped));
        };

        const affectedUsers = allUsers.filter(u => parseRoles(u.cr4a1_role).includes(oldName));
        const affectedBis = biPermissoes.filter(p => parseRoles(p.cr4a1_rolespermitidas).includes(oldName));
        const patch = (table, id, body) => fetch(`${API_PROXY}?table=${table}&id=${id}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body)
        }).then(res => { if (!res.ok) throw new Error(`Falha ao atualizar ${table}.`); });

        await Promise.all([
            ...affectedUsers.map(u => patch('cr4a1_usuarios_agendas', u.cr4a1_usuarios_agendaid, { cr4a1_role: joinRoles(swap(parseRoles(u.cr4a1_role))) })),
            ...affectedBis.map(p => patch('cr4a1_bi_permissaos', p.cr4a1_bi_permissaoid, { cr4a1_rolespermitidas: joinRoles(swap(parseRoles(p.cr4a1_rolespermitidas))) }))
        ]);

        const me = allUsers.find(u => u.cr4a1_username === user);
        if (me && parseRoles(me.cr4a1_role).includes(oldName)) {
            const newRoleValue = joinRoles(swap(parseRoles(me.cr4a1_role)));
            setUserRole(newRoleValue);
            localStorage.setItem('kairos_user_role', newRoleValue);
        }

        await Promise.all([fetchUsers(), fetchBiPermissoes(), fetchAppRoles()]);
    };

    const addAppRole = async (rawName) => {
        const name = normalizeRoleName(rawName);
        if (!name) return { success: false };
        if (availableRoles.includes(name)) { toast.error('Essa role já existe.'); return { success: false }; }
        try {
            const response = await fetch(`${API_PROXY}?table=cr4a1_app_roles`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ cr4a1_nome: name })
            });
            if (!response.ok) throw new Error('Falha ao salvar no Dataverse.');
            await fetchAppRoles();
            toast.success(`Role "${name}" criada!`);
            return { success: true };
        } catch (error) {
            console.error(error);
            toast.error('Erro ao criar role.');
            return { success: false };
        }
    };

    const renameAppRole = async (roleId, oldName, rawNewName) => {
        const newName = normalizeRoleName(rawNewName);
        if (!newName || newName === oldName) return { success: false };
        if (PROTECTED_ROLES.includes(oldName)) { toast.error('Roles do sistema não podem ser renomeadas.'); return { success: false }; }
        if (availableRoles.includes(newName)) { toast.error('Já existe uma role com esse nome.'); return { success: false }; }
        try {
            const response = await fetch(`${API_PROXY}?table=cr4a1_app_roles&id=${roleId}`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ cr4a1_nome: newName })
            });
            if (!response.ok) throw new Error('Falha ao salvar no Dataverse.');
            await cascadeRoleChange(oldName, newName);
            toast.success(`Role renomeada para "${newName}".`);
            return { success: true };
        } catch (error) {
            console.error(error);
            toast.error('Erro ao renomear role.');
            return { success: false };
        }
    };

    const deleteAppRole = async (roleId, name) => {
        if (PROTECTED_ROLES.includes(name)) { toast.error('Roles do sistema não podem ser excluídas.'); return; }
        try {
            await cascadeRoleChange(name, null);
            const response = await fetch(`${API_PROXY}?table=cr4a1_app_roles&id=${roleId}`, { method: 'DELETE' });
            if (!response.ok) throw new Error('Falha ao remover no Dataverse.');
            await fetchAppRoles();
            toast.success(`Role "${name}" excluída.`);
        } catch (error) {
            console.error(error);
            toast.error('Erro ao excluir role.');
        }
    };

    const updateUserColor = async (userId, newColor) => {
        try {
            const targetUser = allUsers.find(u => u.cr4a1_usuarios_agendaid === userId);
            const serialized = serializeUserCorField({
                corAvatar: newColor,
                recentesMarcaTexto: targetUser?.coresRecentesMarcaTexto || [],
                recentesNota: targetUser?.coresRecentesNota || []
            });
            setAllUsers(prev => prev.map(u =>
                u.cr4a1_usuarios_agendaid === userId
                    ? { ...u, cr4a1_cor: newColor, _raw_cr4a1_cor: serialized }
                    : u
            ));
            const res = await fetch(`${API_PROXY}?table=cr4a1_usuarios_agendas&id=${userId}`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ cr4a1_cor: serialized })
            });
            if (!res.ok) throw new Error('Falha ao atualizar cor');
            fetchUsers();
            toast.success('Cor atualizada!');
        } catch (error) {
            fetchUsers();
            toast.error("Erro ao atualizar cor");
        }
    };

    const registrarCorRecenteUsuario = useCallback(async (tipo, hex) => {
        if (!hex || !user) return;
        const targetUser = allUsers.find(u => (u.cr4a1_username || '').toLowerCase() === user.toLowerCase());
        if (!targetUser) return;

        const novaFilaMarcaTexto = tipo === 'marcaTexto'
            ? adicionarCorRecenteNaFila(targetUser.coresRecentesMarcaTexto, hex)
            : (targetUser.coresRecentesMarcaTexto || []);
        const novaFilaNota = (tipo === 'nota' || tipo === 'ficha')
            ? adicionarCorRecenteNaFila(targetUser.coresRecentesNota, hex)
            : (targetUser.coresRecentesNota || []);

        const serialized = serializeUserCorField({
            corAvatar: targetUser.cr4a1_cor || '#1a73e8',
            recentesMarcaTexto: novaFilaMarcaTexto,
            recentesNota: novaFilaNota
        });

        setAllUsers(prev => prev.map(u => {
            if ((u.cr4a1_username || '').toLowerCase() === user.toLowerCase()) {
                return {
                    ...u,
                    _raw_cr4a1_cor: serialized,
                    coresRecentesMarcaTexto: novaFilaMarcaTexto,
                    coresRecentesNota: novaFilaNota
                };
            }
            return u;
        }));

        if (targetUser.cr4a1_usuarios_agendaid) {
            try {
                await fetch(`${API_PROXY}?table=cr4a1_usuarios_agendas&id=${targetUser.cr4a1_usuarios_agendaid}`, {
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ cr4a1_cor: serialized })
                });
            } catch (err) {
                console.warn('Falha ao sincronizar cores recentes no Dataverse:', err);
            }
        }
    }, [allUsers, user]);

    const getEventsForDay = (day) => {
        const targetDate = format(day, 'yyyy-MM-dd');
        return filteredEvents.filter(event => targetDate >= event.cr4a1_data_inicio && targetDate <= event.cr4a1_data_fim);
    };

    const updateWhatsApp = async (userId, phone) => {
        try {
            const cleanPhone = phone.replace(/\D/g, '');

            await fetch(`${API_PROXY}?table=cr4a1_usuarios_agendas&id=${userId}`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ cr4a1_whatsapp: cleanPhone })
            });

            toast.success("WhatsApp updated!");
            fetchUsers();
        } catch (error) {
            toast.error("Erro ao atualizar WhatsApp");
        }
    };

    const updateUnit = async (userId, unit) => {
        try {
            const response = await fetch(`${API_PROXY}?table=cr4a1_usuarios_agendas&id=${userId}`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ cr4a1_unidade: unit })
            });

            if (response.ok) {
                setAllUsers(prev => prev.map(u => u.cr4a1_usuarios_agendaid === userId ? { ...u, cr4a1_unidade: unit } : u));
                toast.success(`Unidade ${unit} configurada!`);
            } else {
                throw new Error('Falha no Dataverse');
            }
        } catch (error) {
            console.error(error);
            toast.error("Erro ao salvar unidade.");
        }
    };

    // Busca um workspace pelo nome exato — mesmo padrão usado no onboarding de filial
    // (App.jsx) e em adicionarUsuarioAoCalendarioComum, acima.
    const fetchWorkspaceByName = async (name) => {
        const filter = encodeURIComponent(`cr4a1_nome eq '${name}'`);
        const response = await fetch(`${API_PROXY}?table=cr4a1_calendarios_workspaceses&$filter=${filter}`);
        const data = await response.json();
        return data.value && data.value.length > 0 ? data.value[0] : null;
    };

    const addMemberToWorkspaceByName = async (name, username) => {
        const ws = await fetchWorkspaceByName(name);
        if (!ws) { console.warn(`Workspace "${name}" não encontrado ao vincular role de ${username}.`); return; }
        const membros = ws.cr4a1_membros_logins ? ws.cr4a1_membros_logins.split(',').map(s => s.trim()).filter(Boolean) : [];
        if (membros.includes(username)) return;
        await fetch(`${API_PROXY}?table=cr4a1_calendarios_workspaceses&id=${ws.cr4a1_calendarios_workspacesid}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ cr4a1_membros_logins: joinAssignees([...membros, username]) })
        });
    };

    const removeMemberFromWorkspaceByName = async (name, username) => {
        const ws = await fetchWorkspaceByName(name);
        if (!ws) return;
        if (ws.cr4a1_criador_login === username) return; // nunca remove o criador do próprio workspace
        const membros = ws.cr4a1_membros_logins ? ws.cr4a1_membros_logins.split(',').map(s => s.trim()).filter(Boolean) : [];
        if (!membros.includes(username)) return;
        await fetch(`${API_PROXY}?table=cr4a1_calendarios_workspaceses&id=${ws.cr4a1_calendarios_workspacesid}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ cr4a1_membros_logins: joinAssignees(membros.filter(m => m !== username)) })
        });
    };

    // Sincroniza a participação do usuário nos workspaces de acordo com o mapeamento
    // role -> workspace derivado do biConfig.js (ROLE_WORKSPACE_MAP): roles ganhas
    // somam o(s) workspace(s) correspondentes; roles perdidas só removem o usuário de
    // um workspace se nenhuma role remanescente ainda justificar essa participação —
    // e nunca mexe na unidade (filial) do usuário, que tem vínculo próprio (onboarding).
    const reconcileWorkspacesForRoleChange = async (username, oldRoleValue, newRoleValue, userUnit) => {
        const oldRoles = parseRoles(oldRoleValue);
        const newRoles = parseRoles(newRoleValue);
        const addedRoles = newRoles.filter(r => !oldRoles.includes(r));
        const removedRoles = oldRoles.filter(r => !newRoles.includes(r));
        if (addedRoles.length === 0 && removedRoles.length === 0) return;

        const wsToAdd = new Set();
        addedRoles.forEach(r => (ROLE_WORKSPACE_MAP[r] || []).forEach(ws => wsToAdd.add(ws)));

        const stillJustified = new Set();
        newRoles.forEach(r => (ROLE_WORKSPACE_MAP[r] || []).forEach(ws => stillJustified.add(ws)));

        const wsToRemove = new Set();
        removedRoles.forEach(r => (ROLE_WORKSPACE_MAP[r] || []).forEach(ws => {
            if (!stillJustified.has(ws) && ws !== userUnit && !wsToAdd.has(ws)) wsToRemove.add(ws);
        }));

        await Promise.all([
            ...[...wsToAdd].map(ws => addMemberToWorkspaceByName(ws, username)),
            ...[...wsToRemove].map(ws => removeMemberFromWorkspaceByName(ws, username))
        ]);
    };

    const updateUserRoles = async (targetUsername, newRolesArray) => {
        try {
            const userRecord = allUsers.find(u => u.cr4a1_username === targetUsername);
            if (!userRecord) throw new Error('Usuário não encontrado.');

            const oldRoleValue = userRecord.cr4a1_role;
            const newRoleValue = joinRoles(newRolesArray);

            const response = await fetch(`${API_PROXY}?table=cr4a1_usuarios_agendas&id=${userRecord.cr4a1_usuarios_agendaid}`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ cr4a1_role: newRoleValue })
            });
            if (!response.ok) throw new Error('Falha ao salvar no Dataverse.');

            setAllUsers(prev => prev.map(u => u.cr4a1_usuarios_agendaid === userRecord.cr4a1_usuarios_agendaid ? { ...u, cr4a1_role: newRoleValue } : u));

            await reconcileWorkspacesForRoleChange(targetUsername, oldRoleValue, newRoleValue, userRecord.cr4a1_unidade);

            if (targetUsername === user) {
                setUserRole(newRoleValue);
                localStorage.setItem('kairos_user_role', newRoleValue);
                await fetchWorkspaces();
            }

            toast.success('Roles atualizadas!');
        } catch (error) {
            console.error(error);
            toast.error('Erro ao atualizar roles.');
        }
    };

    const addUser = async (username, password) => {
        try {
            const trimmed = username.trim();
            if (!trimmed || !password) { toast.error('Preencha usuário e senha.'); return { success: false }; }

            const filter = encodeURIComponent(`cr4a1_username eq '${trimmed}'`);
            const checkRes = await fetch(`${API_PROXY}?table=cr4a1_usuarios_agendas&$filter=${filter}`);
            const checkData = await checkRes.json();
            if (checkData.value && checkData.value.length > 0) {
                toast.error('Já existe um usuário com esse nome.');
                return { success: false };
            }

            const credMatch = credenciaisPendentes.find(c => (c.cr4a1_username || '').toLowerCase() === trimmed.toLowerCase());
            const nomePadrao = credMatch?.cr4a1_nome_exibicao || '';

            const response = await fetch(`${API_PROXY}?table=cr4a1_usuarios_agendas`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    cr4a1_username: trimmed,
                    cr4a1_password: password,
                    cr4a1_role: credMatch?.cr4a1_role || '',
                    cr4a1_unidade: credMatch?.cr4a1_unidade || '',
                    ...(nomePadrao ? { cr4a1_nome_exibicao: nomePadrao } : {})
                })
            });
            if (!response.ok) throw new Error('Falha ao criar no Dataverse.');

            await fetchUsers();
            toast.success('Usuário criado! Ele escolhe a filial no primeiro login.');
            return { success: true };
        } catch (error) {
            console.error(error);
            toast.error('Erro ao criar usuário.');
            return { success: false };
        }
    };

    const criarUsuarioDaCredencial = async (credUser) => {
        try {
            const username = (credUser?.cr4a1_username || '').trim();
            if (!username) return { success: false };

            const filter = encodeURIComponent(`cr4a1_username eq '${username}'`);
            const checkRes = await fetch(`${API_PROXY}?table=cr4a1_usuarios_agendas&$filter=${filter}`);
            const checkData = await checkRes.json();
            if (checkData.value && checkData.value.length > 0) {
                await fetchUsers();
                toast.success(`Usuário "${credUser.cr4a1_nome_exibicao || username}" já está na agenda!`);
                return { success: true };
            }

            const nomeExibicao = credUser.cr4a1_nome_exibicao || formatarPrimeiroEUltimoNome(credUser.cr4a1_title) || username;
            const password = String(credUser.cr4a1_password || username).trim();
            const unidade = (credUser.cr4a1_unidade || '').trim();
            const role = (credUser.cr4a1_role || 'COMUM').trim();

            const payload = {
                cr4a1_username: username,
                cr4a1_password: password,
                cr4a1_nome_exibicao: nomeExibicao,
                cr4a1_unidade: unidade,
                cr4a1_role: role
            };

            const response = await fetch(`${API_PROXY}?table=cr4a1_usuarios_agendas`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            });
            if (!response.ok) throw new Error('Falha ao criar usuário na tabela da agenda.');

            await adicionarUsuarioAoCalendarioComum(username);
            if (unidade) {
                await addMemberToWorkspaceByName(unidade, username).catch(() => {});
            }

            await fetchUsers();
            await fetchWorkspaces();
            toast.success(`Usuário "${nomeExibicao}" criado automaticamente na agenda!`);
            return { success: true };
        } catch (error) {
            console.error('Erro ao criar usuário da credencial:', error);
            toast.error('Erro ao criar usuário na agenda.');
            return { success: false };
        }
    };

    const deleteUser = async (targetUsername) => {
        try {
            if (targetUsername === user) { toast.error('Você não pode remover a si mesmo.'); return; }

            const userRecord = allUsers.find(u => u.cr4a1_username === targetUsername);
            if (!userRecord) throw new Error('Usuário não encontrado.');

            await fetch(`${API_PROXY}?table=cr4a1_usuarios_agendas&id=${userRecord.cr4a1_usuarios_agendaid}`, { method: 'DELETE' });

            // Tira o login de qualquer workspace onde ele ainda apareça como membro, pra
            // não deixar um login fantasma em cr4a1_membros_logins. Busca a tabela toda
            // e confere por igualdade exata após split (mesmo padrão usado no resto do
            // arquivo) — contains() sozinho pegaria falsos positivos por substring.
            const wsRes = await fetch(`${API_PROXY}?table=cr4a1_calendarios_workspaceses`);
            const wsData = await wsRes.json();
            const affected = (wsData.value || []).filter(ws =>
                (ws.cr4a1_membros_logins || '').split(',').map(s => s.trim()).filter(Boolean).includes(targetUsername)
            );
            await Promise.all(affected.map(ws => {
                const membros = (ws.cr4a1_membros_logins || '').split(',').map(s => s.trim()).filter(Boolean).filter(m => m !== targetUsername);
                return fetch(`${API_PROXY}?table=cr4a1_calendarios_workspaceses&id=${ws.cr4a1_calendarios_workspacesid}`, {
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ cr4a1_membros_logins: joinAssignees(membros) })
                });
            }));

            setAllUsers(prev => prev.filter(u => u.cr4a1_username !== targetUsername));
            await fetchWorkspaces();
            toast.success('Usuário removido.');
        } catch (error) {
            console.error(error);
            toast.error('Erro ao remover usuário.');
        }
    };

    const addSsmaAtividade = async (atividade) => {
        try {
            const response = await fetch(`${API_PROXY}?table=cr4a1_ssma_atividades`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(atividade)
            });
            if (!response.ok) throw new Error('Falha ao salvar no Dataverse.');
            await fetchSsmaDados();
            toast.success('Atividade registrada!');
        } catch (error) {
            console.error(error);
            toast.error('Erro ao registrar atividade.');
        }
    };

    const updateSsmaAtividade = async (id, atividade) => {
        try {
            const response = await fetch(`${API_PROXY}?table=cr4a1_ssma_atividades&id=${id}`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(atividade)
            });
            if (!response.ok) throw new Error('Falha ao salvar no Dataverse.');
            await fetchSsmaDados();
            toast.success('Atividade atualizada!');
        } catch (error) {
            console.error(error);
            toast.error('Erro ao atualizar atividade.');
        }
    };

    const deleteSsmaAtividade = async (id) => {
        try {
            await fetch(`${API_PROXY}?table=cr4a1_ssma_atividades&id=${id}`, { method: 'DELETE' });
            await fetchSsmaDados();
            toast.success('Atividade removida.');
        } catch (error) {
            console.error(error);
            toast.error('Erro ao remover atividade.');
        }
    };

    const addSsmaGasto = async (gasto) => {
        try {
            const response = await fetch(`${API_PROXY}?table=cr4a1_ssma_gastos`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(gasto)
            });
            if (!response.ok) throw new Error('Falha ao salvar no Dataverse.');
            await fetchSsmaDados();
            toast.success('Gasto registrado!');
        } catch (error) {
            console.error(error);
            toast.error('Erro ao registrar gasto.');
        }
    };

    const updateSsmaGasto = async (id, gasto) => {
        try {
            const response = await fetch(`${API_PROXY}?table=cr4a1_ssma_gastos&id=${id}`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(gasto)
            });
            if (!response.ok) throw new Error('Falha ao salvar no Dataverse.');
            await fetchSsmaDados();
            toast.success('Gasto atualizado!');
        } catch (error) {
            console.error(error);
            toast.error('Erro ao atualizar gasto.');
        }
    };

    const deleteSsmaGasto = async (id) => {
        try {
            await fetch(`${API_PROXY}?table=cr4a1_ssma_gastos&id=${id}`, { method: 'DELETE' });
            await fetchSsmaDados();
            toast.success('Gasto removido.');
        } catch (error) {
            console.error(error);
            toast.error('Erro ao remover gasto.');
        }
    };

    const addSsmaIndicador = async (indicador) => {
        try {
            const response = await fetch(`${API_PROXY}?table=cr4a1_ssma_indicadors`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(indicador)
            });
            if (!response.ok) throw new Error('Falha ao salvar no Dataverse.');
            await fetchSsmaDados();
            toast.success('Indicador criado!');
        } catch (error) {
            console.error(error);
            toast.error('Erro ao criar indicador.');
        }
    };

    const updateSsmaIndicador = async (id, indicador) => {
        try {
            const response = await fetch(`${API_PROXY}?table=cr4a1_ssma_indicadors&id=${id}`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(indicador)
            });
            if (!response.ok) throw new Error('Falha ao salvar no Dataverse.');
            await fetchSsmaDados();
            toast.success('Indicador atualizado!');
        } catch (error) {
            console.error(error);
            toast.error('Erro ao atualizar indicador.');
        }
    };

    const deleteSsmaIndicador = async (id) => {
        try {
            await fetch(`${API_PROXY}?table=cr4a1_ssma_indicadors&id=${id}`, { method: 'DELETE' });
            await fetchSsmaDados();
            toast.success('Indicador removido.');
        } catch (error) {
            console.error(error);
            toast.error('Erro ao remover indicador.');
        }
    };

    const addSsmaRecorrencia = async (recorrencia) => {
        try {
            const response = await fetch(`${API_PROXY}?table=cr4a1_ssma_recorrencias`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(recorrencia)
            });
            if (!response.ok) throw new Error('Falha ao salvar no Dataverse.');
            await fetchSsmaDados();
            toast.success('Recorrência criada!');
        } catch (error) {
            console.error(error);
            toast.error('Erro ao criar recorrência.');
        }
    };

    const updateSsmaRecorrencia = async (id, recorrencia) => {
        try {
            const response = await fetch(`${API_PROXY}?table=cr4a1_ssma_recorrencias&id=${id}`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(recorrencia)
            });
            if (!response.ok) throw new Error('Falha ao salvar no Dataverse.');
            await fetchSsmaDados();
            toast.success('Recorrência atualizada!');
        } catch (error) {
            console.error(error);
            toast.error('Erro ao atualizar recorrência.');
        }
    };

    const deleteSsmaRecorrencia = async (id) => {
        try {
            await fetch(`${API_PROXY}?table=cr4a1_ssma_recorrencias&id=${id}`, { method: 'DELETE' });
            await fetchSsmaDados();
            toast.success('Recorrência removida.');
        } catch (error) {
            console.error(error);
            toast.error('Erro ao remover recorrência.');
        }
    };

    const addWorkspace = async (wsData) => {
        try {
            // WorkspaceModal sempre manda os campos já no formato do Dataverse
            // (cr4a1_nome, cr4a1_tipo_workspace...) — o mesmo formato que updateWorkspace
            // já espera. Antes esta função esperava um formato próprio (wsData.nome,
            // wsData.tipo...) que o modal nunca enviava, então criar um workspace novo
            // gravava um registro praticamente vazio (só cr4a1_criador_login).
            const newWS = {
                cr4a1_nome: wsData.cr4a1_nome,
                cr4a1_tipo_workspace: wsData.cr4a1_tipo_workspace,
                cr4a1_cor_hex: wsData.cr4a1_cor_hex,
                cr4a1_criador_login: user,
                cr4a1_membros_logins: wsData.cr4a1_tipo_workspace === 'PESSOAL' ? user : wsData.cr4a1_membros_logins
            };

            const response = await fetch(`${API_PROXY}?table=cr4a1_calendarios_workspaceses`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(newWS)
            });

            if (response.ok) {
                toast.success("Workspace criado com sucesso!");
                if (typeof fetchWorkspaces === 'function') await fetchWorkspaces();
            } else {
                toast.error("Erro ao criar Workspace.");
            }
        } catch (err) {
            console.error(err);
        }
    };

    const updateWorkspace = async (wsId, wsData) => {
        try {
            // CORREÇÃO: Não tente mapear campos que não existem. 
            // O wsData já está chegando do App.jsx com os nomes de colunas corretos do Dataverse.
            // Apenas garantimos que o campo de membros esteja presente.

            const payload = {
                cr4a1_nome: wsData.cr4a1_nome,
                cr4a1_tipo_workspace: wsData.cr4a1_tipo_workspace,
                cr4a1_cor_hex: wsData.cr4a1_cor_hex,
                cr4a1_membros_logins: wsData.cr4a1_membros_logins // Este é o campo que você quer salvar!
            };

            const response = await fetch(`${API_PROXY}?table=cr4a1_calendarios_workspaceses&id=${wsId}`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            });

            if (response.ok) {
                toast.success("Workspace atualizado com sucesso!");
                if (typeof fetchWorkspaces === 'function') await fetchWorkspaces();

                // Promoção automática: qualquer pessoa que agora é membro do workspace deixa de ser
                // "convidado externo" nas listas e fichas deste workspace, preservando 100% do que ela tem nas fichas.
                const membrosAtuais = new Set(
                    parseAssignees(wsData.cr4a1_membros_logins).map(m => m.toLowerCase())
                );
                if (membrosAtuais.size > 0) {
                    (async () => {
                        try {
                            const wsFilter = encodeURIComponent(`cr4a1_workspace_id eq '${wsId}'`);
                            const [resListas, resFichas] = await Promise.all([
                                fetch(`${API_PROXY}?table=cr4a1_listas&$filter=${wsFilter}`).then(r => r.ok ? r.json() : { value: [] }),
                                fetch(`${API_PROXY}?table=cr4a1_fichas&$filter=${wsFilter}`).then(r => r.ok ? r.json() : { value: [] })
                            ]);

                            for (const lista of (resListas.value || [])) {
                                const convs = parseListaConvidados(lista.cr4a1_automacao);
                                const restantes = convs.filter(c => !membrosAtuais.has(String(c).toLowerCase()));
                                if (restantes.length !== convs.length) {
                                    const novoJson = serializarConfigLista(lista.cr4a1_automacao, { convidados: restantes });
                                    await fetch(`${API_PROXY}?table=cr4a1_listas&id=${lista.cr4a1_listaid}`, {
                                        method: 'PATCH',
                                        headers: { 'Content-Type': 'application/json' },
                                        body: JSON.stringify({ cr4a1_automacao: novoJson })
                                    }).catch(() => {});
                                }
                            }

                            for (const ficha of (resFichas.value || [])) {
                                const meta = parseFichaMeta(ficha.cr4a1_atividades);
                                const convs = meta.convidados || [];
                                const restantes = convs.filter(c => !membrosAtuais.has(String(c).toLowerCase()));
                                if (restantes.length !== convs.length) {
                                    const novasAtividades = atualizarFichaMeta(ficha.cr4a1_atividades, { convidados: restantes });
                                    await fetch(`${API_PROXY}?table=cr4a1_fichas&id=${ficha.cr4a1_fichaid}`, {
                                        method: 'PATCH',
                                        headers: { 'Content-Type': 'application/json' },
                                        body: JSON.stringify({ cr4a1_atividades: novasAtividades })
                                    }).catch(() => {});
                                }
                            }
                        } catch (promoErr) {
                            console.warn('[updateWorkspace] Falha ao promover convidados:', promoErr);
                        }
                    })();
                }
            } else {
                const errorText = await response.text();
                console.error("Erro do servidor:", errorText);
                toast.error("Erro ao atualizar Workspace.");
            }
        } catch (err) {
            console.error("Erro de rede:", err);
            toast.error("Erro ao atualizar Workspace.");
        }
    };

    const updateUserEmail = async (userId, userLogin, newEmail) => {
        try {
            const cleanEmail = (newEmail || '').trim().toLowerCase();
            const targetUser = allUsers.find(u => u.cr4a1_usuarios_agendaid === userId || (u.cr4a1_username || '').toLowerCase() === (userLogin || '').toLowerCase());
            const login = targetUser?.cr4a1_username || userLogin;

            // 1. Persiste no cache local rápido
            if (login) {
                try {
                    const cached = JSON.parse(localStorage.getItem('kairos_user_emails') || '{}');
                    cached[login.toLowerCase()] = cleanEmail;
                    localStorage.setItem('kairos_user_emails', JSON.stringify(cached));
                } catch (e) { void e; }
            }

            // 2. Atualiza estado imediatamente
            setAllUsers(prev => prev.map(u => {
                if (u.cr4a1_usuarios_agendaid === userId || (u.cr4a1_username || '').toLowerCase() === (login || '').toLowerCase()) {
                    return { ...u, cr4a1_email: cleanEmail, email: cleanEmail };
                }
                return u;
            }));

            // 3. Salva no Dataverse cr4a1_credenciaises
            let credId = targetUser?.cr4a1_credenciaisid;
            if (!credId && login) {
                const filtro = encodeURIComponent(`cr4a1_usu_x00e1_rio eq '${login}'`);
                const resBusca = await fetch(`${API_PROXY}?table=cr4a1_credenciaises&$filter=${filtro}`).then(r => r.json()).catch(() => ({ value: [] }));
                credId = resBusca.value?.[0]?.cr4a1_credenciaisid;
            }

            if (credId) {
                await fetch(`${API_PROXY}?table=cr4a1_credenciaises&id=${credId}`, {
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ cr4a1_email: cleanEmail })
                });
            }
            return true;
        } catch (error) {
            console.error('Erro ao atualizar email:', error);
            return false;
        }
    };

    const updateProfile = async (userId, profileData) => {
        try {
            const formattedBirthday = profileData.aniversario ? `${profileData.aniversario}T12:00:00Z` : null;

            const response = await fetch(`${API_PROXY}?table=cr4a1_usuarios_agendas&id=${userId}`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    cr4a1_nome_exibicao: profileData.nomeExibicao,
                    cr4a1_foto: profileData.foto,
                    cr4a1_aniversario: formattedBirthday
                })
            });

            if (response.ok) {
                const targetUser = allUsers.find(u => u.cr4a1_usuarios_agendaid === userId);
                if (profileData.email !== undefined) {
                    await updateUserEmail(userId, targetUser?.cr4a1_username, profileData.email);
                }

                setAllUsers(prev => prev.map(u => u.cr4a1_usuarios_agendaid === userId ?
                    {
                        ...u,
                        cr4a1_nome_exibicao: profileData.nomeExibicao,
                        cr4a1_foto: profileData.foto,
                        cr4a1_aniversario: formattedBirthday,
                        ...(profileData.email !== undefined ? { cr4a1_email: profileData.email, email: profileData.email } : {})
                    } : u
                ));
                toast.success("Perfil atualizado!");
            } else {
                throw new Error("Erro na API Gateway");
            }
        } catch (error) {
            toast.error("Erro ao atualizar perfil.");
            console.error(error);
        }
    };

    // Fundo e fonte do Trello são por usuário (não por quadro): cada um vê o seu, mesmo dividindo o mesmo quadro.
    const updateTrelloFundo = async (userId, { cor, imagem, fonte }) => {
        try {
            const payload = {
                cr4a1_trello_fundo_cor: cor ?? '',
                cr4a1_trello_fundo_imagem: imagem ?? ''
            };
            if (fonte !== undefined) {
                payload.cr4a1_fonte_fichas = fonte || '';
            }
            const response = await fetch(`${API_PROXY}?table=cr4a1_usuarios_agendas&id=${userId}`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            });
            if (!response.ok) throw new Error("Erro na API Gateway");
            setAllUsers(prev => prev.map(u => {
                if (u.cr4a1_usuarios_agendaid !== userId) return u;
                const atualizado = {
                    ...u,
                    cr4a1_trello_fundo_cor: cor ?? '',
                    cr4a1_trello_fundo_imagem: imagem ?? ''
                };
                if (fonte !== undefined) {
                    atualizado.cr4a1_fonte_fichas = fonte || '';
                    try {
                        if (u.cr4a1_username) {
                            localStorage.setItem(`kairos_fichas_font_${u.cr4a1_username.toLowerCase()}`, fonte || '');
                        }
                    } catch {}
                }
                return atualizado;
            }));
            toast.success('Aparência do Fichas atualizada!');
        } catch (error) {
            toast.error("Erro ao atualizar aparência do Fichas.");
            console.error(error);
        }
    };

    // --- FUNÇÕES DE ESCRITA DE NOTAS RESILIENTES (CACHE-FIRST + OFFLINE) ---
    const encontrarRascunhoPendente = (notaId) => {
        const queue = getQueue();
        const idx = queue.findIndex(t => t.table === 'cr4a1_notas_kairoses' && t.method === 'POST' && (t._tempId === notaId || t.body?.cr4a1_id_da_nota === notaId));
        return { queue, idx };
    };

    const addNota = async (notaData) => {
        const generatedId = crypto.randomUUID();
        const targetWorkspace = notaData.workspaceId || (workspaces[0]?.cr4a1_calendarios_workspacesid) || (activeWorkspaces[0]) || '';
        const rawConteudoArray = Array.isArray(notaData.conteudo) ? notaData.conteudo : (notaData.cr4a1_conteudo || []);
        const corNotaEscolhida = notaData.cor ?? notaData.cr4a1_cor ?? '';
        const { corNota, fichaId, fichaTitulo, notificacoesInbox: metaInbox, blocosLimpos: conteudoArray } = extrairMetaConteudoNota(rawConteudoArray, corNotaEscolhida);
        const finalFichaId = notaData.fichaId ?? notaData.cr4a1_ficha_id ?? fichaId ?? '';
        const finalFichaTitulo = notaData.fichaTitulo ?? notaData.cr4a1_ficha_titulo ?? fichaTitulo ?? '';
        const finalNotificacoesInbox = Array.isArray(notaData.notificacoesInbox) ? notaData.notificacoesInbox : (metaInbox || []);
        const conteudoComMeta = empacotarMetaConteudoNota(conteudoArray, corNota, {
            fichaId: finalFichaId,
            fichaTitulo: finalFichaTitulo,
            workspaceId: targetWorkspace,
            notificacoesInbox: finalNotificacoesInbox
        });
        const anexosArray = Array.isArray(notaData.anexos) ? notaData.anexos : (notaData.cr4a1_arquivos || []);
                const compartilhamento = notaData.compartilhamento !== undefined
            ? parseCompartilhamento(notaData.compartilhamento)
            : (notaData.cr4a1_privado ? parseCompartilhamento(notaData.cr4a1_privado) : {});
        const serializedPrivado = serializeCompartilhamento(compartilhamento);

        const novaNota = {
            cr4a1_id_da_nota: generatedId,
            cr4a1_notas_kairosid: generatedId,
            cr4a1_titulo: notaData.titulo || '',
            cr4a1_user_login: user,
            cr4a1_workspace_id: targetWorkspace,
            cr4a1_private: !!(notaData.privado ?? notaData.cr4a1_private),
            cr4a1_cor: corNota || '',
            cr4a1_ficha_id: finalFichaId,
            cr4a1_ficha_titulo: finalFichaTitulo,
            notificacoesInbox: finalNotificacoesInbox,

            cr4a1_privado: serializedPrivado,
            compartilhamento: compartilhamento,
            cr4a1_evento_id: notaData.eventoId || null,
            cr4a1_conteudo: conteudoArray,
            cr4a1_arquivos: anexosArray,
            createdon: new Date().toISOString(),
            modifiedon: new Date().toISOString(),
            _pendenteSync: !isOnline
        };

        const novaNotaDB = {
            cr4a1_id_da_nota: generatedId,
            cr4a1_titulo: novaNota.cr4a1_titulo,
            cr4a1_user_login: user,
            cr4a1_workspace_id: targetWorkspace,
            cr4a1_private: novaNota.cr4a1_private,
            cr4a1_privado: serializedPrivado || null,

            cr4a1_evento_id: novaNota.cr4a1_evento_id,
            cr4a1_conteudo: JSON.stringify(conteudoComMeta),
            cr4a1_arquivos: JSON.stringify(anexosArray)
        };

        // 1. Atualização otimista imediata no estado local e cache
        setNotas(prev => {
            const updated = [novaNota, ...prev.filter(n => n.cr4a1_notas_kairosid !== generatedId && n.cr4a1_id_da_nota !== generatedId)];
            try { localStorage.setItem('kairos_notas_cache', JSON.stringify(updated)); } catch (e) { void e; }
            return updated;
        });

        if (!isOnline) {
            addToQueue({ table: 'cr4a1_notas_kairoses', method: 'POST', body: novaNotaDB, _tempId: generatedId });
            return generatedId;
        }

        try {
            const response = await fetch(`${API_PROXY}?table=cr4a1_notas_kairoses`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(novaNotaDB)
            });
            if (!response.ok) throw new Error(`Erro ao salvar nota (HTTP ${response.status})`);
            const createdData = await response.json().catch(() => null);
            const realId = createdData?.cr4a1_notas_kairosid || generatedId;

            // Atualiza com o ID real do Dataverse
            setNotas(prev => {
                const updated = prev.map(n => (n.cr4a1_notas_kairosid === generatedId || n.cr4a1_id_da_nota === generatedId) ? {
                    ...n,
                    cr4a1_notas_kairosid: realId,
                    _pendenteSync: false
                } : n);
                try { localStorage.setItem('kairos_notas_cache', JSON.stringify(updated)); } catch (e) { void e; }
                return updated;
            });

            toast.success("Nota salva com sucesso!");
            return realId;
        } catch (error) {
            console.warn("Sem conexão estável para criar nota online, enfileirando:", error);
            toast('Nota salva no dispositivo. Sincronizará quando houver internet.', { icon: '☁️' });
            addToQueue({ table: 'cr4a1_notas_kairoses', method: 'POST', body: novaNotaDB, _tempId: generatedId });
            return generatedId;
        }
    };

    const updateNota = async (notaId, notaData) => {
        const rawConteudoArray = Array.isArray(notaData.conteudo) ? notaData.conteudo : (notaData.cr4a1_conteudo || []);
        const anexosArray = Array.isArray(notaData.anexos) ? notaData.anexos : (notaData.cr4a1_arquivos || []);
        const notaExistente = notas.find(n => n.cr4a1_notas_kairosid === notaId || n.cr4a1_id_da_nota === notaId);
        const corEscolhida = notaData.cor !== undefined
            ? notaData.cor
            : (notaData.cr4a1_cor !== undefined ? notaData.cr4a1_cor : (notaExistente?.cr4a1_cor || ''));
        const { corNota, fichaId, fichaTitulo, notificacoesInbox: inboxDoConteudo, blocosLimpos: conteudoArray } = extrairMetaConteudoNota(rawConteudoArray, corEscolhida);
        const finalFichaId = notaData.fichaId !== undefined ? notaData.fichaId : (notaData.cr4a1_ficha_id !== undefined ? notaData.cr4a1_ficha_id : (fichaId || notaExistente?.cr4a1_ficha_id || ''));
        const finalFichaTitulo = notaData.fichaTitulo !== undefined ? notaData.fichaTitulo : (notaData.cr4a1_ficha_titulo !== undefined ? notaData.cr4a1_ficha_titulo : (fichaTitulo || notaExistente?.cr4a1_ficha_titulo || ''));
        const finalInbox = notaData.notificacoesInbox !== undefined ? notaData.notificacoesInbox : (inboxDoConteudo?.length ? inboxDoConteudo : (notaExistente?.notificacoesInbox || []));
        const targetWs = notaData.workspaceId || notaExistente?.cr4a1_workspace_id;
        const conteudoComMeta = empacotarMetaConteudoNota(conteudoArray, corNota, {
            fichaId: finalFichaId,
            fichaTitulo: finalFichaTitulo,
            workspaceId: targetWs,
            notificacoesInbox: finalInbox
        });
        const compartilhamento = notaData.compartilhamento !== undefined
            ? parseCompartilhamento(notaData.compartilhamento)
            : (notaData.cr4a1_privado ? parseCompartilhamento(notaData.cr4a1_privado) : (notaExistente?.compartilhamento || {}));
        const serializedPrivado = serializeCompartilhamento(compartilhamento);

        const payload = {
            cr4a1_titulo: notaData.titulo ?? notaData.cr4a1_titulo ?? '',
            cr4a1_private: !!(notaData.privado ?? notaData.cr4a1_private),
            cr4a1_privado: serializedPrivado || null,

            cr4a1_evento_id: notaData.eventoId ?? notaData.cr4a1_evento_id ?? null,
            ...(notaData.workspaceId ? { cr4a1_workspace_id: notaData.workspaceId } : {}),
            cr4a1_conteudo: JSON.stringify(conteudoComMeta),
            cr4a1_arquivos: JSON.stringify(anexosArray)
        };

        // 1. Atualização otimista imediata no estado local e cache
        setNotas(prev => {
            const updated = prev.map(n => {
                if (n.cr4a1_notas_kairosid === notaId || n.cr4a1_id_da_nota === notaId) {
                    return {
                        ...n,
                        cr4a1_titulo: payload.cr4a1_titulo,
                        cr4a1_private: payload.cr4a1_private,
                        cr4a1_privado: payload.cr4a1_privado,
                        cr4a1_cor: corNota || '',
                        cr4a1_ficha_id: finalFichaId,
                        cr4a1_ficha_titulo: finalFichaTitulo,
                        notificacoesInbox: finalInbox,
                        compartilhamento: compartilhamento,
                        cr4a1_evento_id: payload.cr4a1_evento_id,
                        ...(payload.cr4a1_workspace_id ? { cr4a1_workspace_id: payload.cr4a1_workspace_id } : {}),
                        cr4a1_conteudo: conteudoArray,
                        cr4a1_arquivos: anexosArray,
                        modifiedon: new Date().toISOString()
                    };
                }
                return n;
            });
            try { localStorage.setItem('kairos_notas_cache', JSON.stringify(updated)); } catch (e) { void e; }
            return updated;
        });

        const { queue, idx } = encontrarRascunhoPendente(notaId);
        if (idx >= 0) {
            queue[idx] = { ...queue[idx], body: { ...queue[idx].body, ...payload } };
            setQueue(queue);
            toast.success("Alterações salvas localmente!");
            return;
        }

        if (!isOnline) {
            addToQueue({ table: 'cr4a1_notas_kairoses', method: 'PATCH', id: notaId, body: payload });
            return;
        }

        try {
            const response = await fetch(`${API_PROXY}?table=cr4a1_notas_kairoses&id=${notaId}`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            });
            if (!response.ok) throw new Error(`Erro ao atualizar nota (HTTP ${response.status})`);
            toast.success("Nota atualizada com sucesso!");
        } catch (error) {
            console.warn("Sem conexão estável para PATCH, enfileirando:", error);
            toast('Sem conexão. Atualização salva no dispositivo e sincronizará depois.', { icon: '☁️' });
            addToQueue({ table: 'cr4a1_notas_kairoses', method: 'PATCH', id: notaId, body: payload });
        }
    };

    const deleteNota = async (notaId) => {
        const { queue, idx } = encontrarRascunhoPendente(notaId);
        if (idx >= 0) {
            queue.splice(idx, 1);
            setQueue(queue);
            setNotas(prev => {
                const updated = prev.filter(n => n.cr4a1_notas_kairosid !== notaId && n.cr4a1_id_da_nota !== notaId);
                try { localStorage.setItem('kairos_notas_cache', JSON.stringify(updated)); } catch (e) { void e; }
                return updated;
            });
            toast.success('Rascunho offline removido.');
            return;
        }

        const removedNota = notas.find(n => n.cr4a1_notas_kairosid === notaId || n.cr4a1_id_da_nota === notaId);
        const targetId = removedNota?.cr4a1_notas_kairosid || notaId;
        setNotas(prev => {
            const updated = prev.filter(n => n.cr4a1_notas_kairosid !== targetId && n.cr4a1_id_da_nota !== targetId);
            try { localStorage.setItem('kairos_notas_cache', JSON.stringify(updated)); } catch (e) { void e; }
            return updated;
        });

        showUndoToast(
            'Nota excluída.',
            () => {
                if (removedNota) {
                    setNotas(prev => {
                        const updated = [...prev, removedNota];
                        try { localStorage.setItem('kairos_notas_cache', JSON.stringify(updated)); } catch (e) { void e; }
                        return updated;
                    });
                }
            },
            async () => {
                if (!isOnline) { addToQueue({ table: 'cr4a1_notas_kairoses', method: 'DELETE', id: targetId }); return; }
                try {
                    const response = await fetch(`${API_PROXY}?table=cr4a1_notas_kairoses&id=${targetId}`, {
                        method: 'DELETE'
                    });
                    if (!response.ok && response.status !== 404) throw new Error('Erro ao deletar nota no servidor');
                } catch (error) {
                    console.warn("Erro ao deletar nota no servidor, enfileirando:", error);
                    addToQueue({ table: 'cr4a1_notas_kairoses', method: 'DELETE', id: targetId });
                }
            }
        );
    };

    // Mescla notas em memória com itens pendentes na fila offline
    const notasComPendentes = useMemo(() => {
        const queue = getQueue().filter(t => t.table === 'cr4a1_notas_kairoses');
        if (queue.length === 0) return notas;

        const idsExcluidosPendentes = new Set(queue.filter(t => t.method === 'DELETE').map(t => t.id));
        const patchesPendentes = queue.filter(t => t.method === 'PATCH');
        const criacoesPendentes = queue.filter(t => t.method === 'POST');

        const parseLista = (valor) => (typeof valor === 'string' ? JSON.parse(valor) : (valor || []));

        const existentesIds = new Set(notas.map(n => n.cr4a1_notas_kairosid || n.cr4a1_id_da_nota));

        const existentes = notas
            .filter(n => !idsExcluidosPendentes.has(n.cr4a1_notas_kairosid) && !idsExcluidosPendentes.has(n.cr4a1_id_da_nota))
            .map(n => {
                const patch = patchesPendentes.find(t => t.id === n.cr4a1_notas_kairosid || t.id === n.cr4a1_id_da_nota);
                if (!patch) return n;
                const parsedConteudo = parseLista(patch.body.cr4a1_conteudo);
                const { corNota, fichaId, fichaTitulo, blocosLimpos } = extrairMetaConteudoNota(parsedConteudo, n.cr4a1_cor);
                return {
                    ...n,
                    ...patch.body,
                    cr4a1_cor: corNota || '',
                    cr4a1_ficha_id: fichaId || n.cr4a1_ficha_id || '',
                    cr4a1_ficha_titulo: fichaTitulo || n.cr4a1_ficha_titulo || '',
                    compartilhamento: patch.body.cr4a1_privado !== undefined ? parseCompartilhamento(patch.body.cr4a1_privado) : n.compartilhamento,
                    cr4a1_conteudo: blocosLimpos,
                    cr4a1_arquivos: parseLista(patch.body.cr4a1_arquivos),
                    _pendenteSync: true
                };
            });

        // Adiciona pendentes apenas se ainda não existirem na lista
        const novasPendentes = criacoesPendentes
            .filter(t => !existentesIds.has(t._tempId))
            .map(t => {
                const parsedConteudo = parseLista(t.body.cr4a1_conteudo);
                const { corNota, fichaId, fichaTitulo, blocosLimpos } = extrairMetaConteudoNota(parsedConteudo, '');
                return {
                    ...t.body,
                    cr4a1_notas_kairosid: t._tempId,
                    cr4a1_cor: corNota || '',
                    cr4a1_ficha_id: fichaId || '',
                    cr4a1_ficha_titulo: fichaTitulo || '',
                    compartilhamento: parseCompartilhamento(t.body.cr4a1_privado),
                    cr4a1_conteudo: blocosLimpos,
                    cr4a1_arquivos: parseLista(t.body.cr4a1_arquivos),
                    _pendenteSync: true
                };
            });

        return [...existentes, ...novasPendentes];
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [notas, syncQueueVersion]);

    // eslint-disable-next-line react-hooks/exhaustive-deps
    const pendingSyncCount = useMemo(() => getQueue().length, [syncQueueVersion]);

    const marcarOrganizacaoComRecorrencia = async (nomeCliente) => {
        try {
            const filter = encodeURIComponent(`cr4a1_novacoluna eq '${nomeCliente}'`);
            const response = await fetch(`${API_PROXY}?table=cr4a1_echoe_organizacoeses&$filter=${filter}`);
            const data = await response.json();

            if (data.value && data.value.length > 0) {
                const orgId = data.value[0].cr4a1_echoe_organizacoesid;

                const patchRes = await fetch(`${API_PROXY}?table=cr4a1_echoe_organizacoeses&id=${orgId}`, {
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ cr4a1_visita_recorrente: 'Sim' })
                });
                if (!patchRes.ok) {
                    console.warn("Falha ao marcar organização como recorrente, mas as visitas foram salvas.");
                }
            }
        } catch (error) {
            console.error("Erro ao atualizar coluna cr4a1_visita_recorrente (não crítico):", error);
        }
    };

    const getVisitanteTitle = async (login) => {
        if (!login) return null;
        try {
            const filter = encodeURIComponent(`cr4a1_usu_x00e1_rio eq '${login}'`);
            const response = await fetch(`${API_PROXY}?table=cr4a1_credenciaises&$filter=${filter}`);
            if (response.ok) {
                const data = await response.json();
                if (data.value && data.value.length > 0 && data.value[0].cr4a1_title) {
                    return data.value[0].cr4a1_title;
                }
            }
        } catch (error) {
            console.warn("Erro ao buscar o title do visitante:", error);
        }
        return login;
    };

    const addVisitas = async (visitasArray) => {
        try {
            const permissoesElevadas = ['SECRETARIA', 'ADMIN', 'COORD COMERCIAL'];
            const podeAgendarParaOutros = checkAccess(userRole, permissoesElevadas);

            const visitasParaEnviar = await Promise.all(visitasArray.map(async ({ cr4a1_id, cr4a1_visita_id, cr4a1_data_visita, ...resto }) => {
                const loginParaBusca = podeAgendarParaOutros ? (resto.cr4a1_visitante || user) : user;
                const titleReal = await getVisitanteTitle(loginParaBusca);

                return {
                    ...resto,
                    cr4a1_visitante: titleReal,
                    cr4a1_data_visita: cr4a1_data_visita
                        ? new Date(cr4a1_data_visita + 'T00:00:00').toISOString()
                        : null
                };
            }));

            const requests = visitasParaEnviar.map(visita =>
                fetch(`${API_PROXY}?table=cr4a1_echoe_visitases`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(visita)
                })
            );
            const responses = await Promise.all(requests);

            for (const resp of responses) {
                if (!resp.ok) {
                    const errorBody = await resp.text();
                    throw new Error(`Erro ${resp.status}: ${errorBody}`);
                }
            }

            if (visitasArray.length > 0 && visitasArray[0].cr4a1_cliente) {
                marcarOrganizacaoComRecorrencia(visitasArray[0].cr4a1_cliente).catch(() => { });
            }

            await fetchDadosComerciais();
        } catch (error) {
            console.error("Erro ao gravar lote de visitas:", error);
            throw error;
        }
    };

    const updateVisitas = async (visitaData) => {
        try {
            const permissoesElevadas = ['SECRETARIA', 'ADMIN', 'COORD COMERCIAL'];
            const podeAgendarParaOutros = checkAccess(userRole, permissoesElevadas);

            const loginParaBusca = podeAgendarParaOutros ? (visitaData.cr4a1_visitante || user) : user;
            const titleReal = await getVisitanteTitle(loginParaBusca);

            const payload = {
                ...visitaData,
                cr4a1_visitante: titleReal,
                cr4a1_data_visita: visitaData.cr4a1_data_visita
                    ? new Date(visitaData.cr4a1_data_visita + 'T00:00:00').toISOString()
                    : null
            };
            delete payload.cr4a1_id;

            const response = await fetch(`${API_PROXY}?table=cr4a1_echoe_visitases&id=${visitaData.cr4a1_visita_id}`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            });

            if (!response.ok) {
                const err = await response.text();
                throw new Error(`Erro ${response.status}: ${err}`);
            }

            if (visitaData.cr4a1_cliente) {
                marcarOrganizacaoComRecorrencia(visitaData.cr4a1_cliente).catch(() => { });
            }

            setVisitas(prevVisitas =>
                prevVisitas.map(v =>
                    v.cr4a1_visita_id === visitaData.cr4a1_visita_id ? payload : v
                )
            );
        } catch (error) {
            console.error("Erro ao atualizar visita:", error);
            throw error;
        }
    };

    const gerarLinkAgendamento = async (userId) => {
        try {
            const novoToken = (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`).replace(/-/g, '');
            const response = await fetch(`${API_PROXY}?table=cr4a1_usuarios_agendas&id=${userId}`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ cr4a1_link_agendamento: novoToken })
            });
            if (!response.ok) throw new Error(await response.text());

            setAllUsers(prev => prev.map(u => u.cr4a1_usuarios_agendaid === userId ? { ...u, cr4a1_link_agendamento: novoToken } : u));
            return novoToken;
        } catch (error) {
            console.error("Erro ao gerar link de agendamento:", error);
            toast.error("Não foi possível gerar o link de agendamento.");
            return null;
        }
    };

    const confirmarVisita = async (visitaId) => {
        try {
            const response = await fetch(`${API_PROXY}?table=cr4a1_echoe_visitases&id=${visitaId}`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ cr4a1_status_agendamento: '' })
            });
            if (!response.ok) throw new Error(await response.text());

            setVisitas(prev => prev.map(v => v.cr4a1_visita_id === visitaId ? { ...v, cr4a1_status_agendamento: '' } : v));
            toast.success("Visita confirmada!");
        } catch (error) {
            console.error("Erro ao confirmar visita:", error);
            toast.error("Não foi possível confirmar a visita.");
        }
    };

    const recusarVisita = async (visitaId) => {
        try {
            const response = await fetch(`${API_PROXY}?table=cr4a1_echoe_visitases&id=${visitaId}`, { method: 'DELETE' });
            if (!response.ok) throw new Error(await response.text());

            setVisitas(prev => prev.filter(v => v.cr4a1_visita_id !== visitaId));
            toast.success("Solicitação recusada.");
        } catch (error) {
            console.error("Erro ao recusar visita:", error);
            toast.error("Não foi possível recusar a visita.");
        }
    };

    const fetchGoogleEvents = useCallback(async (userId) => {
        if (!userId) return;
        try {
            const response = await fetch(`/api/google-calendar-events?userId=${userId}`);
            if (!response.ok) {
                setGoogleEvents([]);
                return;
            }
            const data = await response.json();
            setGoogleEvents(data.events || []);
        } catch (error) {
            console.error("Erro ao buscar eventos do Google Calendar:", error);
            setGoogleEvents([]);
        }
    }, []);

    const disconnectGoogleCalendar = async (userId) => {
        try {
            const response = await fetch(`/api/google-calendar-events?userId=${userId}`, { method: 'DELETE' });
            if (!response.ok) throw new Error(await response.text());

            setGoogleEvents([]);
            setAllUsers(prev => prev.map(u => u.cr4a1_usuarios_agendaid === userId ? { ...u, cr4a1_googleconectadoem: null, cr4a1_google_conectado_em: null } : u));
            toast.success("Google Calendar desconectado.");
        } catch (error) {
            console.error("Erro ao desconectar o Google Calendar:", error);
            toast.error("Não foi possível desconectar o Google Calendar.");
        }
    };

    const atualizarFilialTemporaria = async (userId, dadosFilial) => {
        try {
            const response = await fetch(`${API_PROXY}?table=cr4a1_usuarios_agendas&id=${userId}`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    cr4a1_unidade_temporaria: dadosFilial.unidade,
                    cr4a1_inicio_temporario: dadosFilial.inicio ? `${dadosFilial.inicio}T00:00:00Z` : null,
                    cr4a1_fim_temporario: dadosFilial.fim ? `${dadosFilial.fim}T23:59:59Z` : null
                })
            });

            if (response.ok) {
                fetchUsers();
                return { success: true };
            }
            throw new Error("Erro na API Gateway");
        } catch (error) {
            console.error("Erro ao aplicar filial temporária:", error);
            return { success: false };
        }
    };

    // Empréstimo de Unidade: grava na coluna cr4a1_unidades_emprestimo da tabela cr4a1_credenciaises
    // sem alterar a unidade principal (cr4a1_unidade / cr4a1_filial) do usuário.
    // Permitido exclusivamente para ADMIN, DIRETORIA e COORD.
    const atualizarEmprestimoUnidade = async (targetUsername, unidadesSelecionadas = []) => {
        if (!canBorrowUnit(userRole)) {
            toast.error('Apenas ADMIN, DIRETORIA e COORD podem realizar empréstimo de unidade.');
            return { success: false, forbidden: true };
        }

        const loginAlvo = String(targetUsername || user || '').trim();
        const loginLower = loginAlvo.toLowerCase();
        const targetUser = allUsers.find(u => String(u.cr4a1_username || '').trim().toLowerCase() === loginLower);
        const unidadePrincipal = (targetUser?.cr4a1_unidade || '').trim();

        const unidadesLimpas = parseUnidadesEmprestimo(unidadesSelecionadas)
            .filter(un => un.toLowerCase() !== unidadePrincipal.toLowerCase());
        const valorCsv = joinUnidadesEmprestimo(unidadesLimpas);

        // 1. Atualiza estado local e cache imediatamente (sem tocar em cr4a1_unidade!)
        try {
            const cache = JSON.parse(localStorage.getItem('kairos_unidades_emprestimo_cache') || '{}');
            cache[loginLower] = valorCsv;
            localStorage.setItem('kairos_unidades_emprestimo_cache', JSON.stringify(cache));
        } catch { /* ignora erro de localStorage */ }

        setAllUsers(prev => prev.map(u => {
            if (String(u.cr4a1_username || '').trim().toLowerCase() === loginLower) {
                return {
                    ...u,
                    cr4a1_unidades_emprestimo: valorCsv,
                    unidadesEmprestimo: unidadesLimpas
                };
            }
            return u;
        }));

        // 2. Persiste na tabela cr4a1_credenciaises (coluna cr4a1_unidades_emprestimo)
        try {
            let credId = targetUser?.cr4a1_credenciaisid;
            if (!credId && loginAlvo) {
                const filtro = encodeURIComponent(`cr4a1_usu_x00e1_rio eq '${loginAlvo}'`);
                const resBusca = await fetch(`${API_PROXY}?table=cr4a1_credenciaises&$filter=${filtro}`).then(r => r.ok ? r.json() : { value: [] }).catch(() => ({ value: [] }));
                credId = resBusca.value?.[0]?.cr4a1_credenciaisid;
            }

            if (!credId) {
                toast.error('Registro de credenciais (cr4a1_credenciaises) não encontrado para este usuário.');
                return { success: false };
            }

            const patchRes = await fetch(`${API_PROXY}?table=cr4a1_credenciaises&id=${credId}`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ cr4a1_unidades_emprestimo: valorCsv })
            });

            if (!patchRes.ok) {
                const errText = await patchRes.text().catch(() => '');
                console.error('[atualizarEmprestimoUnidade] Erro Dataverse:', errText);
                const colunaAusente = errText.includes('cr4a1_unidades_emprestimo') || patchRes.status === 400;
                if (colunaAusente) {
                    toast.error('Crie a coluna "cr4a1_unidades_emprestimo" (Texto) na tabela Credenciaiss no Dataverse para salvar na nuvem.', { duration: 6000 });
                } else {
                    toast.error('Erro ao salvar empréstimo de unidade no Dataverse.');
                }
                if (loginLower === String(user || '').trim().toLowerCase()) {
                    await fetchWorkspaces(unidadesLimpas);
                }
                return { success: false, colunaAusente };
            }

            // Atualiza workspaces imediatamente se o empréstimo for do usuário logado
            if (loginLower === String(user || '').trim().toLowerCase()) {
                await fetchWorkspaces(unidadesLimpas);
            }

            toast.success(
                unidadesLimpas.length > 0
                    ? `Empréstimo ativo para: ${unidadesLimpas.join(', ')} (sua unidade principal continua ${unidadePrincipal || 'inalterada'}).`
                    : 'Empréstimo de unidade encerrado.'
            );
            return { success: true };
        } catch (error) {
            console.error('[atualizarEmprestimoUnidade] Erro de rede:', error);
            toast.error('Erro de conexão ao salvar empréstimo de unidade.');
            return { success: false };
        }
    };

    return {
        view, setView, currentDate, setCurrentDate, user, userRole, viewedUser, setViewedUser,
        allUsers, credenciaisPendentes, criarUsuarioDaCredencial, eventTypes, addEventType, updateEventType, deleteEventType, notification,
        updateUserColor, registrarCorRecenteUsuario, login, logout: () => { localStorage.clear(); window.location.reload(); },
        loading, isValidatingSession, fetchEvents, holidays, events, addEvent, updateEvent, getEventsForDay, deleteEvent, moveEvent,
        filters, setFilters, filteredEvents,
        isOnline, isSyncing, syncPendingQueue, pendingSyncCount, updateWhatsApp, addWorkspace, updateWorkspace,
        updateUnit, updateProfile, updateUserEmail, updateTrelloFundo, updateUserRoles, adicionarUsuarioAoCalendarioComum, addUser, deleteUser,
        workspaces, activeWorkspaces, toggleWorkspaceFilter,
        organizacoes, visitas, addVisitas, updateVisitas, atualizarFilialTemporaria, atualizarEmprestimoUnidade,
        gerarLinkAgendamento, confirmarVisita, recusarVisita,
        googleEvents, fetchGoogleEvents, disconnectGoogleCalendar,
        ssmaAtividades, ssmaGastos, ssmaIndicadores, addSsmaAtividade, updateSsmaAtividade, deleteSsmaAtividade, addSsmaGasto, updateSsmaGasto, deleteSsmaGasto,
        addSsmaIndicador, updateSsmaIndicador, deleteSsmaIndicador,
        ssmaRecorrencias, addSsmaRecorrencia, updateSsmaRecorrencia, deleteSsmaRecorrencia,
        appRoles, availableRoles, addAppRole, renameAppRole, deleteAppRole,
        notas: notasComPendentes, fetchNotas, addNota, updateNota, deleteNota,
        biPermissoes, upsertBiPermission, resetBiPermission,
        next: () => setCurrentDate(addMonths(currentDate, 1)), prev: () => setCurrentDate(subMonths(currentDate, 1))
    };
};