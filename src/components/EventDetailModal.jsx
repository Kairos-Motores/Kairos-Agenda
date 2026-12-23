import React, { useState, useEffect } from 'react';
import ReactDOM from 'react-dom';
import { format } from 'date-fns';
import { ptBR } from 'date-fns/locale';
import { X, Lock, CalendarDays, Users, NotebookText, CheckCircle2, Circle, FileText, Pencil, MapPin, ExternalLink, Trash2 } from 'lucide-react';
import { useFocusTrap } from '../hooks/useFocusTrap';
import { parseAssignees } from '../utils/assignees';
import { getEventTypeLayer } from '../utils/eventTypeLayer';
import { fetchPlaceDetails, getCachedPlace } from '../utils/placesLookup';
import { Button } from './ui/button';
import { Badge } from './ui/badge';

const MODAL_WIDTH = 480;
const MODAL_HEIGHT = 560;
const TRANSITION = '0.35s cubic-bezier(0.2, 0.8, 0.2, 1)';

// Modal de leitura de um evento, que "cresce" a partir do card/linha clicada
// (container transform) em vez de simplesmente aparecer. Só mostra os dados;
// quem chama decide o que "Editar" faz (normalmente abrir o EventModal real).
export const EventDetailModal = ({ event, sourceRect, allUsers = [], eventTypes = [], workspaces = [], onClose, onEdit, onDelete }) => {
  const trapRef = useFocusTrap(!!event);
  const [isExpanded, setIsExpanded] = useState(false);
  const [isClosing, setIsClosing] = useState(false);
  const [placeInfo, setPlaceInfo] = useState(null);

  useEffect(() => {
    const localStr = (event?.cr4a1_local || '').trim();
    if (!localStr || /^https?:\/\//i.test(localStr)) {
      setPlaceInfo(null);
      return undefined;
    }
    const cached = getCachedPlace(localStr);
    if (cached) {
      setPlaceInfo(cached);
      return undefined;
    }
    setPlaceInfo(null);
    const controller = new AbortController();
    fetchPlaceDetails({ query: localStr, signal: controller.signal })
      .then((info) => {
        if (!controller.signal.aborted && info) setPlaceInfo(info);
      })
      .catch(() => {});
    return () => controller.abort();
  }, [event?.cr4a1_local]);

  useEffect(() => {
    if (!event) return;
    setIsClosing(false);
    setIsExpanded(false);
    const raf1 = requestAnimationFrame(() => {
      const raf2 = requestAnimationFrame(() => setIsExpanded(true));
      return () => cancelAnimationFrame(raf2);
    });
    return () => cancelAnimationFrame(raf1);
  }, [event]);

  useEffect(() => {
    if (!event) return;
    const handleKey = (e) => { if (e.key === 'Escape') handleClose(); };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [event]);

  if (!event) return null;

  const handleClose = () => {
    setIsExpanded(false);
    setIsClosing(true);
    setTimeout(() => onClose(), 340);
  };

  const workspace = workspaces.find(w => w.cr4a1_calendarios_workspacesid === event.cr4a1_workspace_id);
  const responsaveis = parseAssignees(event.cr4a1_user_login)
    .map(login => allUsers.find(u => u.cr4a1_username === login) || { cr4a1_username: login })
    .filter(Boolean);
  const accentColor = event.cr4a1_cor || responsaveis[0]?.cr4a1_cor || workspace?.cr4a1_cor_hex || 'var(--text-accent)';
  const typeLayer = getEventTypeLayer(event.cr4a1_tipo, eventTypes);

  let subtasks = [];
  try { subtasks = event.cr4a1_subtasks ? (typeof event.cr4a1_subtasks === 'string' ? JSON.parse(event.cr4a1_subtasks) : event.cr4a1_subtasks) : []; } catch { subtasks = []; }
  let files = [];
  try { files = event.cr4a1_arquivos ? (typeof event.cr4a1_arquivos === 'string' ? JSON.parse(event.cr4a1_arquivos) : event.cr4a1_arquivos) : []; } catch { files = []; }
  const completedSubtasks = subtasks.filter(s => s.completed).length;

  const formatDateLabel = (dateStr) => {
    if (!dateStr) return '';
    try { return format(new Date(dateStr.split('T')[0] + 'T12:00:00'), "EEEE, d 'de' MMMM", { locale: ptBR }); }
    catch { return dateStr; }
  };

  const sameDay = event.cr4a1_data_inicio === event.cr4a1_data_fim;
  const details = event.cr4a1_detalhes || event.cr4a1_descricao || '';

  const viewportW = window.innerWidth;
  const viewportH = window.innerHeight;
  const isMobile = viewportW < 640;
  const finalWidth = Math.min(MODAL_WIDTH, viewportW - (isMobile ? 16 : 32));
  const finalHeight = Math.min(MODAL_HEIGHT, viewportH - (isMobile ? 24 : 32));
  const finalTop = Math.max(8, (viewportH - finalHeight) / 2);
  const finalLeft = Math.max(8, (viewportW - finalWidth) / 2);
  const start = sourceRect || { top: finalTop, left: finalLeft, width: finalWidth, height: finalHeight };
  const grown = isExpanded && !isClosing;

  const cardStyle = {
    position: 'fixed',
    top: grown ? (isMobile ? 'auto' : finalTop) : start.top,
    bottom: grown ? (isMobile ? 0 : 'auto') : 'auto',
    left: grown ? (isMobile ? 0 : finalLeft) : start.left,
    right: grown ? (isMobile ? 0 : 'auto') : 'auto',
    width: grown ? (isMobile ? '100%' : finalWidth) : start.width,
    height: grown ? (isMobile ? 'auto' : finalHeight) : start.height,
    maxHeight: isMobile ? '90dvh' : 'none',
    borderRadius: grown ? (isMobile ? '28px 28px 0 0' : '28px') : '10px',
    transition: `top ${TRANSITION}, bottom ${TRANSITION}, left ${TRANSITION}, width ${TRANSITION}, height ${TRANSITION}, border-radius ${TRANSITION}`,
    background: 'var(--bg-primary)',
    boxShadow: isMobile ? '0 -6px 36px rgba(0,0,0,0.3)' : '0 24px 64px rgba(0,0,0,0.3)',
    border: '1px solid var(--border-color)',
    borderLeft: isMobile ? 'none' : `5px solid ${accentColor}`,
    borderTop: isMobile ? `4px solid ${accentColor}` : '1px solid var(--border-color)',
    overflow: 'hidden',
    zIndex: 2,
    display: 'flex',
    flexDirection: 'column',
    boxSizing: 'border-box'
  };

  return ReactDOM.createPortal(
    <div data-modal="true" style={{ position: 'fixed', inset: 0, zIndex: 100000 }}>
      <div onClick={handleClose} style={{ position: 'fixed', inset: 0, background: 'rgba(12,12,16,0.55)', opacity: grown ? 1 : 0, transition: 'opacity 0.3s ease', cursor: 'pointer' }} />

      <div ref={trapRef} tabIndex={-1} style={cardStyle}>
        <div style={{ overflowY: 'auto', flex: 1, opacity: grown ? 1 : 0, transition: 'opacity 0.25s ease 0.1s' }}>
          {placeInfo?.photoUrl && (
            <div className="relative h-44 sm:h-48 w-full shrink-0 overflow-hidden bg-muted">
              <img
                src={placeInfo.photoUrl}
                alt={placeInfo.name || event.cr4a1_local}
                className="h-full w-full object-cover"
              />
              <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/30 via-transparent to-black/35" />
              <Button
                onClick={handleClose}
                variant="ghost"
                size="icon"
                aria-label="Fechar"
                className="absolute right-3 top-3 size-9 rounded-full bg-black/45 text-white hover:bg-black/65 hover:text-white backdrop-blur-sm"
              >
                <X className="size-5" />
              </Button>
            </div>
          )}
          <div style={{ padding: isMobile ? '14px 16px 24px 16px' : '24px' }}>
          {isMobile && !placeInfo?.photoUrl && <div className="mx-auto mb-3 h-1.5 w-10 shrink-0 rounded-full bg-muted-foreground/30" />}
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '12px', marginBottom: '18px' }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', minWidth: 0 }}>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                <Badge className="uppercase" style={{ color: accentColor, background: `${accentColor}1f` }}>
                  {typeLayer.layer === 'icone' && typeLayer.emoji ? typeLayer.emoji + ' ' : ''}{event.cr4a1_tipo || 'Evento'}
                </Badge>
                {event.cr4a1_privado && (
                  <Badge variant="warning">
                    <Lock className="size-3" /> Privado
                  </Badge>
                )}
                {workspace && (
                  <Badge variant="secondary">
                    {workspace.cr4a1_nome}
                  </Badge>
                )}
              </div>
              <h2 style={{ margin: 0, fontSize: '21px', fontWeight: '800', color: 'var(--text-title)', lineHeight: 1.3, wordBreak: 'break-word' }}>
                {event.cr4a1_titulo || 'Sem título'}
              </h2>
            </div>
            {!placeInfo?.photoUrl && (
              <Button onClick={handleClose} variant="ghost" size="icon" aria-label="Fechar" className="shrink-0 rounded-full">
                <X className="size-5" />
              </Button>
            )}
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
            <div style={{ display: 'flex', alignItems: 'flex-start', gap: '10px' }}>
              <CalendarDays className="size-[19px] mt-px text-muted-foreground shrink-0" />
              <div style={{ fontSize: '14px', color: 'var(--text-primary)', textTransform: 'capitalize' }}>
                {formatDateLabel(event.cr4a1_data_inicio)}
                {!sameDay && event.cr4a1_data_fim && <> até {formatDateLabel(event.cr4a1_data_fim)}</>}
                {!event.cr4a1_dia_inteiro && event.cr4a1_hora_inicio && (
                  <div style={{ fontSize: '13px', color: 'var(--text-secondary)', textTransform: 'none' }}>
                    {event.cr4a1_hora_inicio} - {event.cr4a1_hora_fim}
                  </div>
                )}
              </div>
            </div>

            {responsaveis.length > 0 && (
              <div style={{ display: 'flex', alignItems: 'flex-start', gap: '10px' }}>
                <Users className="size-[19px] mt-px text-muted-foreground shrink-0" />
                <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                  {responsaveis.map((r, i) => (
                    <div key={i} style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                      <span style={{ width: '8px', height: '8px', borderRadius: '50%', backgroundColor: r.cr4a1_cor || '#ccc', flexShrink: 0 }} />
                      <span style={{ fontSize: '14px', color: 'var(--text-primary)' }}>{r.cr4a1_nome_exibicao || r.cr4a1_username}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {event.cr4a1_local && (
              <div style={{ display: 'flex', alignItems: 'flex-start', gap: '10px' }}>
                <MapPin className="size-[19px] mt-px text-primary shrink-0" />
                <div style={{ display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0, fontSize: '14px', color: 'var(--text-primary)' }}>
                  {/^https?:\/\//i.test(event.cr4a1_local.trim()) ? (
                    <a
                      href={event.cr4a1_local.trim()}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 font-medium text-primary hover:underline break-all"
                    >
                      {event.cr4a1_local.trim()} <ExternalLink className="size-3.5 shrink-0" />
                    </a>
                  ) : (
                    <>
                      <div className="flex items-center flex-wrap gap-2">
                        <span className="font-semibold">
                          {placeInfo?.name || event.cr4a1_local}
                        </span>
                        <a
                          href={`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(placeInfo?.address || event.cr4a1_local.trim())}`}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 rounded-full bg-primary/10 px-2 py-0.5 text-[11px] font-semibold text-primary hover:bg-primary/20 transition-colors"
                        >
                          Maps <ExternalLink className="size-3" />
                        </a>
                      </div>
                      {placeInfo?.address && placeInfo.address !== (placeInfo.name || event.cr4a1_local) && (
                        <span className="text-xs text-muted-foreground leading-snug">
                          {placeInfo.address}
                        </span>
                      )}
                    </>
                  )}
                </div>
              </div>
            )}

            {details && (
              <div style={{ display: 'flex', alignItems: 'flex-start', gap: '10px' }}>
                <NotebookText className="size-[19px] mt-px text-muted-foreground shrink-0" />
                <p style={{ margin: 0, fontSize: '14px', color: 'var(--text-primary)', lineHeight: '1.6', whiteSpace: 'pre-wrap' }}>{details}</p>
              </div>
            )}

            {subtasks.length > 0 && (
              <div style={{ background: 'var(--bg-secondary)', borderRadius: '14px', padding: '12px 14px', border: '1px solid var(--border-color)' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '12px', fontWeight: '700', color: 'var(--text-secondary)', marginBottom: '8px' }}>
                  <span>Checklist</span>
                  <span>{completedSubtasks}/{subtasks.length}</span>
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                  {subtasks.map((task, i) => (
                    <div key={i} style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px' }}>
                      {task.completed
                        ? <CheckCircle2 className="size-4 text-success shrink-0" />
                        : <Circle className="size-4 text-border shrink-0" />}
                      <span style={{ color: task.completed ? 'var(--text-secondary)' : 'var(--text-primary)', textDecoration: task.completed ? 'line-through' : 'none' }}>{task.text}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {files.length > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                {files.map((file, i) => (
                  <a key={i} href={file.base64} download={file.name} style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px', color: 'var(--text-accent)', textDecoration: 'none', padding: '8px 10px', background: 'var(--bg-secondary)', borderRadius: '10px', border: '1px solid var(--border-color)' }}>
                    <FileText className="size-[17px]" />
                    {file.name}
                  </a>
                ))}
              </div>
            )}
          </div>

          <div style={{ display: 'flex', gap: '10px', marginTop: isMobile ? '18px' : '28px' }}>
            {onDelete && !event.isExternal && !event._origemHub && (
              <Button
                type="button"
                variant="outline"
                onClick={() => onDelete(event)}
                className="border-destructive/30 text-destructive hover:bg-destructive/10 hover:text-destructive"
                title="Excluir evento"
              >
                <Trash2 className="size-[18px]" /> Excluir
              </Button>
            )}
            <Button onClick={handleClose} variant="secondary" className="flex-1">Fechar</Button>
            {event._origemHub ? (
              <Button
                type="button"
                onClick={() => window.open(event.hubUrl || 'https://hub.kairosmotores.com', '_blank', 'noopener,noreferrer')}
                className="flex-1 gap-1.5"
              >
                <ExternalLink className="size-[17px]" /> Abrir no Hub Kairós
              </Button>
            ) : (
              <Button onClick={() => onEdit(event)} className="flex-1">
                <Pencil className="size-[18px]" /> Editar
              </Button>
            )}
          </div>
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
};
