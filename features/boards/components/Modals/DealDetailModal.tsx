import { useCardRepetido } from '@/store/cardRepetido';
import React, { useState, useRef, useEffect, useId, useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  useContacts,
  useContatoDoCard,
  useActivities,
  useBoards,
  useLifecycleStages,
  useUpdateDeal,
  useDeleteDeal,
  useAddDealItem,
  useRemoveDealItem,
  useCreateActivity,
  useUpdateActivity,
  useDeleteActivity,
} from '@/lib/query/hooks';
import { useUIState } from '@/store/uiState';
import { useActiveProducts } from '@/lib/query/hooks/useProductsQuery';
import { useCustomFields } from '@/lib/query/hooks/useCustomFieldsQuery';
import { useAuth } from '@/context/AuthContext';
import { useToast } from '@/context/ToastContext';
import { ConfirmDialog as ConfirmModal } from '@/components/ui/confirm-dialog';
import { LossReasonModal } from '@/components/ui/LossReasonModal';
import { LIMITE_LOCAL, LIMITE_OBSERVACAO, localSugeridoDoCard } from '@/components/ui/localDaPerda';
import { LeadNameEditor } from '@/components/LeadNameEditor';
import { CustomFieldInput } from './CustomFieldInput';
import { separarCamposDoFormularioMeta, TITULO_SECAO_FORMULARIO_META } from './secaoFormularioMeta';
import { FecharComPendenciasDialog } from './FecharComPendenciasDialog';
import { useMoveDealSimple } from '@/lib/query/hooks';
import { DEALS_VIEW_KEY } from '@/lib/query';
import { FocusTrap, useFocusReturn } from '@/lib/a11y';
import { Activity, DealView } from '@/types';
import { usePersistedState } from '@/hooks/usePersistedState';
import { useResponsiveMode } from '@/hooks/useResponsiveMode';
import { DealSheet } from '../DealSheet';
import {
  analyzeLead,
  generateEmailDraft,
  generateObjectionResponse,
} from '@/lib/ai/tasksClient';
import {
  BrainCircuit,
  Mail,
  Phone,
  Calendar,
  Check,
  X,
  Trash2,
  Pencil,
  ThumbsUp,
  ThumbsDown,
  Building2,
  User,
  Package,
  Sword,
  CheckCircle2,
  Bot,
  Tag as TagIcon,
  Plus,
  FileText,
  MapPin,
} from 'lucide-react';
import { useRouter } from 'next/navigation';
import { StageProgressBar } from '../StageProgressBar';
import { ActivityRow } from '@/features/activities/components/ActivityRow';
import { formatPriorityPtBr } from '@/lib/utils/priority';
import { BriefingDrawer } from '@/features/deals/components/BriefingDrawer';
import { AIExtractedFields } from '@/features/deals/components/AIExtractedFields';
import { PainelDaNota } from '@/features/deals/components/PainelDaNota';
import { BotaoConversaDoCard } from '@/features/messaging/components/IniciarConversa/BotaoConversaDoCard';
import { formatarTelefoneParaExibir } from '@/lib/messaging/iniciar-conversa/telefone';

interface DealDetailModalProps {
  dealId: string | null;
  isOpen: boolean;
  onClose: () => void;
}

// Performance: reuse date formatter instance.
const PT_BR_DATE_FORMATTER = new Intl.DateTimeFormat('pt-BR');

/**
 * Componente React `DealDetailModal`.
 *
 * @param {DealDetailModalProps} { dealId, isOpen, onClose } - Parâmetro `{ dealId, isOpen, onClose }`.
 * @returns {Element | null} Retorna um valor do tipo `Element | null`.
 */
export const DealDetailModal: React.FC<DealDetailModalProps> = ({ dealId, isOpen, onClose }) => {
  // Accessibility: Unique ID for ARIA labelling
  const headingId = useId();

  // Accessibility: Return focus to trigger element when modal closes
  useFocusReturn({ enabled: isOpen });

  const { mode } = useResponsiveMode();
  const isMobile = mode === 'mobile';

  const updateDealMutation = useUpdateDeal();
  const deleteDealMutation = useDeleteDeal();
  const addDealItemMutation = useAddDealItem();
  const removeDealItemMutation = useRemoveDealItem();
  const updateDeal = (id: string, updates: Partial<import('@/types').Deal>) => updateDealMutation.mutateAsync({ id, updates });
  const deleteDeal = (id: string) => deleteDealMutation.mutateAsync(id);
  const addItemToDeal = (dealId: string, item: Omit<import('@/types').DealItem, 'id'>) => addDealItemMutation.mutateAsync({ dealId, item });
  const removeItemFromDeal = (dealId: string, itemId: string) => removeDealItemMutation.mutateAsync({ dealId, itemId });

  // Story 2.75 — a lista dos 1.000 contatos mais novos continua sendo a 1ª fonte
  // (sem consulta extra); quem não está nela é buscado pelo id no `useContatoDoCard`.
  const contatosDaLista = useContacts();
  const { data: activities = [] } = useActivities();
  const { data: boards = [] } = useBoards();
  const { activeBoardId } = useUIState();
  const activeBoard = boards.find(b => b.id === activeBoardId) || boards.find(b => b.isDefault) || boards[0] || null;
  const { data: lifecycleStages = [] } = useLifecycleStages();

  const createActivityMutation = useCreateActivity();
  const updateActivityMutation = useUpdateActivity();
  const deleteActivityMutation = useDeleteActivity();
  const addActivity = (activity: Omit<import('@/types').Activity, 'id' | 'createdAt'>) => createActivityMutation.mutateAsync({ activity });
  const updateActivity = (id: string, updates: Partial<import('@/types').Activity>) => updateActivityMutation.mutateAsync({ id, updates });
  const deleteActivity = (id: string) => deleteActivityMutation.mutateAsync(id);
  const { data: products = [] } = useActiveProducts();
  const { data: customFieldDefinitions = [] } = useCustomFields('deal');
  // Story 2.60 — os campos que só o formulário da Meta preenche ganham seção
  // própria, com título; os demais continuam em "Campos Personalizados".
  const camposSeparados = useMemo(
    () => separarCamposDoFormularioMeta(customFieldDefinitions),
    [customFieldDefinitions]
  );
  const tituloFormularioMetaId = useId();
  const tituloCamposPersonalizadosId = useId();
  const { profile } = useAuth();
  const { addToast } = useToast();
  const router = useRouter();

  // Subscribe to the same cache the Kanban uses (DEALS_VIEW_KEY).
  // This ensures newly-created deals (written there by the optimistic insert in CRMContext.addDeal)
  // are immediately visible to the modal, without waiting for Realtime to update ['deals', 'list'].
  const { data: allDeals = [] } = useQuery<DealView[]>({
    queryKey: DEALS_VIEW_KEY,
    queryFn: () => [] as DealView[], // never called — enabled: false; queryFn required by TanStack Query v5
    enabled: false, // don't trigger a new fetch — data is always hydrated by the Kanban's useDealsByBoard
  });

  // Performance: avoid repeated `find(...)` on large arrays.
  const dealsById = useMemo(() => new Map(allDeals.map((d) => [d.id, d])), [allDeals]);
  const boardsById = useMemo(() => new Map(boards.map((b) => [b.id, b])), [boards]);
  const lifecycleStageById = useMemo(() => new Map(lifecycleStages.map((s) => [s.id, s])), [lifecycleStages]);
  const productsById = useMemo(() => new Map(products.map((p) => [p.id, p])), [products]);
  const activitiesById = useMemo(() => new Map(activities.map((a) => [a.id, a])), [activities]);

  const deal = dealId ? dealsById.get(dealId) : undefined;
  const {
    contato: contact,
    carregando: carregandoContato,
    erro: erroDoContato,
  } = useContatoDoCard(deal?.contactId, {
    data: contatosDaLista.data,
    isFetched: contatosDaLista.isFetched,
    isError: contatosDaLista.isError,
  });

  // Determine the correct board for this deal
  const dealBoard = deal ? (boardsById.get(deal.boardId) ?? activeBoard) : activeBoard;

  // Use unified TanStack Query hook for moving deals
  const { moveDeal } = useMoveDealSimple(dealBoard, lifecycleStages);

  const [isEditingTitle, setIsEditingTitle] = useState(false);
  const [isEditingValue, setIsEditingValue] = useState(false);
  const [editTitle, setEditTitle] = useState('');
  const [editValue, setEditValue] = useState('');

  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [isDrafting, setIsDrafting] = useState(false);
  const [aiResult, setAiResult] = useState<{ suggestion: string; score: number } | null>(null);
  const [emailDraft, setEmailDraft] = useState<string | null>(null);
  const [newNote, setNewNote] = useState('');
  const [activeTab, setActiveTab] = useState<'timeline' | 'products' | 'info'>('timeline');
  const noteTextareaRef = useRef<HTMLTextAreaElement | null>(null);

  const [objection, setObjection] = useState('');
  const [objectionResponses, setObjectionResponses] = useState<string[]>([]);
  const [isGeneratingObjections, setIsGeneratingObjections] = useState(false);

  const [selectedProductId, setSelectedProductId] = useState('');
  const [productQuantity, setProductQuantity] = useState(1);
  const [showCustomItem, setShowCustomItem] = useState(false);
  const [customItemName, setCustomItemName] = useState('');
  const [customItemPrice, setCustomItemPrice] = useState<string>('0');
  const [customItemQuantity, setCustomItemQuantity] = useState(1);

  const [deleteId, setDeleteId] = useState<string | null>(null);
  const [showLossReasonModal, setShowLossReasonModal] = useState(false);
  const [pendingLostStageId, setPendingLostStageId] = useState<string | null>(null);
  const [lossReasonOrigin, setLossReasonOrigin] = useState<'button' | 'stage'>('button');
  // Story 2.67 (AC3) — "Onde mora", editável em qualquer etapa.
  const [editandoLocal, setEditandoLocal] = useState(false);
  const [rascunhoLocal, setRascunhoLocal] = useState('');
  const [salvandoLocal, setSalvandoLocal] = useState(false);
  const localInputId = useId();
  // Story 2.67 (AC4, Q2) — observação da perda, editável no card perdido.
  const [editandoObservacao, setEditandoObservacao] = useState(false);
  const [rascunhoObservacao, setRascunhoObservacao] = useState('');
  const [salvandoObservacao, setSalvandoObservacao] = useState(false);
  const observacaoInputId = useId();
  const [showBriefingDrawer, setShowBriefingDrawer] = useState(false);

  // Story 2.27 — campos personalizados só gravam quando ela clica em Salvar.
  const [camposPendentes, setCamposPendentes] = useState<Record<string, string>>({});
  const [avisoPendencia, setAvisoPendencia] = useState(false);

  // Trocar de card não pode carregar rascunho do card anterior.
  useEffect(() => {
    setCamposPendentes({});
    setAvisoPendencia(false);
  }, [dealId]);

  // Story 2.78 (D6) — a janela do card repetido precisa saber qual card está
  // aberto: se ela juntar e o card que sai for este, abre o que ficou.
  const definirCardAberto = useCardRepetido((s) => s.definirCardAberto);
  useEffect(() => {
    if (!isOpen || !dealId) return;
    definirCardAberto(dealId);
    return () => {
      if (useCardRepetido.getState().cardAbertoId === dealId) definirCardAberto(null);
    };
  }, [isOpen, dealId, definirCardAberto]);

  // Tags suggestions (local for now; Settings UI writes to the same key)
  const [availableTags, setAvailableTags] = usePersistedState<string[]>('crm_tags', []);
  const [tagQuery, setTagQuery] = useState('');

  const normalizeTag = (value: string) => value.trim().replace(/\s+/g, ' ');
  const tagsLower = useMemo(() => new Set((deal?.tags || []).map(t => t.toLowerCase())), [deal?.tags]);
  const availableTagsLower = useMemo(() => new Set((availableTags || []).map(t => t.toLowerCase())), [availableTags]);

  // Helper functions removed as they are now handled by ActivityRow component

  // Reset state when deal changes or modal opens
  useEffect(() => {
    if (isOpen && deal) {
      setEditTitle(deal.title);
      setEditValue(deal.value.toString());
      setAiResult(null);
      setEmailDraft(null);
      setObjectionResponses([]);
      setObjection('');
      setActiveTab('timeline');
      setIsEditingTitle(false);
      setIsEditingValue(false);
      setShowLossReasonModal(false);
      setPendingLostStageId(null);
      setLossReasonOrigin('button');
      setEditandoLocal(false);
      setRascunhoLocal('');
      setTagQuery('');
      setShowBriefingDrawer(false);
    }
  }, [isOpen, dealId]); // Depend on dealId to reset when switching deals

  // UX: preselect board's default product when opening the Products tab (non-invasive).
  useEffect(() => {
    if (!isOpen) return;
    if (activeTab !== 'products') return;
    const defaultId = dealBoard?.defaultProductId;
    if (!defaultId) return;
    if (selectedProductId) return;
    // Only suggest if product exists & is active.
    const p = productsById.get(defaultId);
    if (!p || p.active === false) return;
    setSelectedProductId(defaultId);
    setProductQuantity(1);
  }, [activeTab, dealBoard?.defaultProductId, isOpen, productsById, selectedProductId]);

  // Pre-compute stage label once for tool prompts (avoid repeated stage lookup).
  const stageLabel = useMemo(() => {
    if (!dealBoard) return undefined;
    const stage = dealBoard.stages.find((s) => s.id === deal?.status);
    return stage?.label;
  }, [deal?.status, dealBoard]);

  // Performance: filter deal activities once per deal change (avoid filtering inside render).
  const dealActivities = useMemo(() => {
    if (!deal) return [] as Activity[];
    return activities.filter((a) => a.dealId === deal.id);
  }, [activities, deal]);

  if (!isOpen || !deal) return null;

  const addDealTag = (raw: string) => {
    const next = normalizeTag(raw);
    if (!next) return;
    if (tagsLower.has(next.toLowerCase())) return;

    const current = deal.tags || [];
    const nextTags = [...current, next];
    updateDeal(deal.id, { tags: nextTags });

    // Keep suggestions up-to-date (case-insensitive)
    if (!availableTagsLower.has(next.toLowerCase())) {
      setAvailableTags(prev => [...(prev || []), next]);
    }

    setTagQuery('');
  };

  const removeDealTag = (tag: string) => {
    const current = deal.tags || [];
    const nextTags = current.filter(t => t !== tag);
    updateDeal(deal.id, { tags: nextTags });
  };

  const tagSuggestions = (() => {
    const q = normalizeTag(tagQuery);
    if (!q) return [];
    const qLower = q.toLowerCase();
    return (availableTags || [])
      .filter(t => !tagsLower.has(t.toLowerCase()))
      .filter(t => t.toLowerCase().includes(qLower))
      .slice(0, 8);
  })();

  const handleAnalyzeDeal = async () => {
    setIsAnalyzing(true);
    try {
      // Performance: stageLabel memoized above.
      const result = await analyzeLead(deal, stageLabel);
      setAiResult({ suggestion: result.suggestion, score: result.probabilityScore });
      updateDeal(deal.id, { aiSummary: result.suggestion, probability: result.probabilityScore });
    } catch (error: any) {
      console.error('[DealDetailModal] analyzeLead failed:', error);
      addToast(
        error?.message || 'Falha ao analisar deal com IA. Verifique Configurações → Inteligência Artificial.',
        'warning'
      );
    } finally {
      setIsAnalyzing(false);
    }
  };

  const handleDraftEmail = async () => {
    setIsDrafting(true);
    try {
      // Performance: stageLabel memoized above.
      const draft = await generateEmailDraft(deal, stageLabel);
      setEmailDraft(draft);
    } catch (error: any) {
      console.error('[DealDetailModal] generateEmailDraft failed:', error);
      addToast(
        error?.message || 'Falha ao gerar e-mail com IA. Verifique Configurações → Inteligência Artificial.',
        'warning'
      );
    } finally {
      setIsDrafting(false);
    }
  };


  const handleObjection = async () => {
    if (!objection.trim()) return;
    setIsGeneratingObjections(true);
    try {
      const responses = await generateObjectionResponse(deal, objection);
      setObjectionResponses(responses);
    } catch (error: any) {
      console.error('[DealDetailModal] generateObjectionResponse failed:', error);
      addToast(
        error?.message || 'Falha ao gerar respostas. Verifique Configurações → Inteligência Artificial.',
        'warning'
      );
    } finally {
      setIsGeneratingObjections(false);
    }
  };

  const handleAddNote = () => {
    if (!newNote.trim()) return;

    const noteActivity: Activity = {
      id: crypto.randomUUID(),
      dealId: deal.id,
      dealTitle: deal.title,
      type: 'NOTE',
      title: 'Nota Adicionada',
      description: newNote,
      date: new Date().toISOString(),
      user: { name: 'Eu', avatar: 'https://i.pravatar.cc/150?u=me' },
      completed: true,
    };

    addActivity(noteActivity);
    setNewNote('');
  };

  const handleAddProduct = () => {
    if (!selectedProductId) return;
    // Performance: O(1) lookup instead of scanning all products.
    const product = productsById.get(selectedProductId);
    if (!product) return;

    addItemToDeal(deal.id, {
      productId: product.id,
      name: product.name,
      price: product.price,
      quantity: productQuantity,
    });

    setSelectedProductId('');
    setProductQuantity(1);
  };

  const handleAddCustomItem = () => {
    const name = customItemName.trim();
    const price = Number(customItemPrice);
    const qty = Number(customItemQuantity);
    if (!name) {
      addToast('Digite o nome do item.', 'warning');
      return;
    }
    if (!Number.isFinite(price) || price < 0) {
      addToast('Preço inválido.', 'warning');
      return;
    }
    if (!Number.isFinite(qty) || qty < 1) {
      addToast('Quantidade inválida.', 'warning');
      return;
    }

    // "Produto depende do cliente": item livre, sem product_id.
    addItemToDeal(deal.id, {
      productId: '', // deal_items.product_id é opcional no schema; sanitizeUUID('') => null
      name,
      price,
      quantity: qty,
    });

    setCustomItemName('');
    setCustomItemPrice('0');
    setCustomItemQuantity(1);
    setShowCustomItem(false);
  };

  const confirmDeleteDeal = () => {
    if (deleteId) {
      deleteDeal(deleteId);
      addToast('Negócio excluído com sucesso', 'success');
      setDeleteId(null);
      onClose();
    }
  };

  const saveTitle = () => {
    if (editTitle) {
      updateDeal(deal.id, { title: editTitle });
      setIsEditingTitle(false);
    }
  };

  const saveValue = () => {
    if (editValue) {
      updateDeal(deal.id, { value: Number(editValue) });
      setIsEditingValue(false);
    }
  };

  /**
   * Campos personalizados com Salvar explícito — story 2.27.
   *
   * Pedido da Fernanda: *"toda alteração, quando for feita, precisa clicar em
   * salvar"*. Digitar só mexe em `camposPendentes`; a gravação é do botão.
   *
   * O pendente também é o que impede o piscar da story 2.26: enquanto ele
   * existir, é ele que aparece — o refetch do servidor não chega ao input.
   */
  const valorDoCampo = (key: string) =>
    camposPendentes[key] ?? String(deal.customFields?.[key] ?? '');

  const campoAlterado = (key: string) =>
    key in camposPendentes && camposPendentes[key] !== String(deal.customFields?.[key] ?? '');

  const camposAlterados = Object.keys(camposPendentes).filter(campoAlterado);
  const temPendencia = camposAlterados.length > 0;

  const anotarCampo = (key: string, value: string) => {
    setCamposPendentes(anterior => ({ ...anterior, [key]: value }));
  };

  const descartarCampos = () => setCamposPendentes({});

  /**
   * Grava os pendentes. Devolve `true` só se a escrita foi aceita.
   *
   * ⚠️ Limpar `camposPendentes` ANTES de saber o resultado apagaria o que ela
   * digitou quando a gravação falhasse — e, como o botão some junto com a
   * barra, ela acharia que salvou. Com salvamento automático isso era invisível;
   * com botão explícito, é promessa quebrada.
   */
  /**
   * Story 2.18 AC4 — ela define a nota na mão, e a alteração GANHA.
   *
   * `source = 'manual'` é o que faz o recálculo (a RPC e o cron de 10 min)
   * pular este card para sempre. Sem isso, a nota dela seria desfeita sozinha
   * em minutos — e ela concluiria, com razão, que o sistema desfaz o trabalho
   * dela. Foi exatamente o que aconteceu no board em 11/08 (story 2.31).
   *
   * O denominador vira 5 porque a escala dela é de 1 a 5 — quando ela decide,
   * ela decide sobre o todo, não sobre "o que a conversa revelou".
   *
   * Voltar ao automático limpa a nota e devolve o card ao cálculo: o cron
   * repõe em no máximo 10 minutos.
   */
  const alterarNota = async (nota: number | null) => {
    try {
      await updateDeal(deal.id, {
        leadScore: nota,
        leadScoreKnown: nota === null ? null : 5,
        leadScoreSource: nota === null ? null : 'manual',
      });
      addToast(
        nota === null
          ? 'Nota devolvida ao cálculo automático.'
          : `Prioridade definida como ${nota} de 5.`,
        'success'
      );
    } catch {
      addToast('Não deu para salvar a prioridade.', 'error');
    }
  };

  /**
   * Story 2.67 (AC3) — salva SÓ a chave `leadLocation` (update parcial: nada de
   * `customFields`, nada de `lossReason`). Texto vazio grava `null` (via
   * `transformDealToDb`) — é o único ponto do código que apaga o local, e de propósito.
   *
   * ⚠️ O `useUpdateDeal` desfaz o otimista em silêncio no erro: o aviso tem de
   * vir daqui, e o campo continua aberto com o que ela digitou.
   */
  const salvarLocal = async () => {
    setSalvandoLocal(true);
    try {
      await updateDeal(deal.id, { leadLocation: rascunhoLocal.trim() });
      setEditandoLocal(false);
      addToast('Local salvo.', 'success');
    } catch {
      addToast('Não deu para salvar o local. O que você digitou continua aí.', 'error');
    } finally {
      setSalvandoLocal(false);
    }
  };

  // Story 2.67 (AC3) — dica do campo "Onde mora": o `ondeReside`, ou a padrão.
  // É só placeholder: nunca é gravada.
  const ondeResideDoCard = localSugeridoDoCard(deal);
  const dicaDoLocal = ondeResideDoCard
    ? `Ex.: ${ondeResideDoCard}`
    : 'Ex.: Santana (Zona Norte) — depende de apoio para vir';

  /**
   * Story 2.67 (AC4, Q2) — salva SÓ a chave `lossNote`. Não mexe em
   * `lossReason`, `isLost`, `status` nem `closedAt`, e não gera atividade.
   * Vazio grava `null` (via `transformDealToDb`).
   */
  const salvarObservacao = async () => {
    setSalvandoObservacao(true);
    try {
      await updateDeal(deal.id, { lossNote: rascunhoObservacao.trim() });
      setEditandoObservacao(false);
      addToast('Observação salva.', 'success');
    } catch {
      addToast('Não deu para salvar a observação. O que você digitou continua aí.', 'error');
    } finally {
      setSalvandoObservacao(false);
    }
  };

  const salvarCampos = async (): Promise<boolean> => {
    if (!temPendencia) return true;
    // UMA escrita com todos os campos de uma vez. Um UPDATE por campo geraria
    // um broadcast de Realtime e um refetch do board por campo.
    const atualizados = { ...deal.customFields };
    for (const key of camposAlterados) atualizados[key] = camposPendentes[key];
    try {
      await updateDeal(deal.id, { customFields: atualizados });
      setCamposPendentes({});
      return true;
    } catch {
      addToast('Não deu para salvar os campos. O que você digitou continua aí.', 'error');
      return false;
    }
  };

  /**
   * O modal tem TRÊS saídas — X, backdrop e Escape. As três passam por aqui,
   * senão o aviso vira decorativo em duas delas.
   */
  const tentarFechar = () => {
    if (temPendencia) {
      setAvisoPendencia(true);
      return;
    }
    onClose();
  };

  // dealActivities memoized above.

  // Handle escape key to close modal
  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape' && !isEditingTitle && !isEditingValue) {
      tentarFechar();
    }
  };

  const inner = (
    <>
    <div
      className={
        isMobile
          ? 'bg-white dark:bg-dark-card border border-slate-200 dark:border-white/10 w-full h-[100dvh] flex flex-col overflow-hidden pb-[var(--app-safe-area-bottom,0px)]'
          : 'bg-white dark:bg-dark-card border border-slate-200 dark:border-white/10 rounded-2xl shadow-2xl w-full max-w-4xl h-[85vh] flex flex-col overflow-hidden animate-in zoom-in-95 duration-200'
      }
    >
          {/* HEADER (Stage Bar + Won/Lost) */}
          <div className="bg-slate-50 dark:bg-black/20 border-b border-slate-200 dark:border-white/10 p-6 shrink-0">
            <div className="flex justify-between items-start mb-6">
              <div className="flex-1 mr-8">
                {isEditingTitle ? (
                  <div className="flex gap-2 mb-1">
                    <input
                      autoFocus
                      type="text"
                      className="text-2xl font-bold text-slate-900 dark:text-white bg-white dark:bg-black/20 border border-slate-300 dark:border-slate-600 rounded px-2 py-1 w-full outline-none focus:ring-2 focus:ring-primary-500"
                      value={editTitle}
                      onChange={e => setEditTitle(e.target.value)}
                      onBlur={saveTitle}
                      onKeyDown={e => e.key === 'Enter' && saveTitle()}
                    />
                    <button onClick={saveTitle} className="text-green-500 hover:text-green-400">
                      <Check size={24} />
                    </button>
                  </div>
                ) : (
                  <h2
                    id={headingId}
                    onClick={() => {
                      setEditTitle(deal.title);
                      setIsEditingTitle(true);
                    }}
                    className="text-2xl font-bold text-slate-900 dark:text-white font-display leading-tight cursor-pointer hover:text-primary-600 dark:hover:text-primary-400 flex items-center gap-2 group transition-colors"
                    title="Clique para editar"
                  >
                    {deal.title}
                    <Pencil size={16} className="opacity-0 group-hover:opacity-50 text-slate-400" />
                  </h2>
                )}

                {/* Story 2.20 — o NOME DO LEAD, separado do título do card.
                    São coisas diferentes: o título acima é livre (pode virar
                    anotação), o nome abaixo é o do lead e vale nas 3 telas.
                    Editar aqui grava em `contacts.name` e o banco propaga. */}
                {deal.contactId && (
                  <p className="text-sm text-slate-500 dark:text-slate-400 flex items-center gap-1.5 mt-0.5">
                    <span className="flex-shrink-0">Lead:</span>
                    <LeadNameEditor
                      contactId={deal.contactId}
                      displayName={deal.contactName || 'Sem nome'}
                      className="text-sm text-slate-700 dark:text-slate-200 font-medium"
                      ariaLabel="Editar o nome do lead (vale em Conversas, Boards e Contatos)"
                    />
                  </p>
                )}

                {isEditingValue ? (
                  <div className="flex gap-2 items-center">
                    <span className="text-lg font-mono font-bold text-slate-500">$</span>
                    <input
                      autoFocus
                      type="number"
                      className="text-lg font-mono font-bold text-primary-600 dark:text-primary-400 bg-white dark:bg-black/20 border border-slate-300 dark:border-slate-600 rounded px-2 py-1 w-32 outline-none focus:ring-2 focus:ring-primary-500"
                      value={editValue}
                      onChange={e => setEditValue(e.target.value)}
                      onBlur={saveValue}
                      onKeyDown={e => e.key === 'Enter' && saveValue()}
                    />
                    <button onClick={saveValue} className="text-green-500 hover:text-green-400">
                      <Check size={20} />
                    </button>
                  </div>
                ) : (
                  <p
                    onClick={() => {
                      setEditValue(deal.value.toString());
                      setIsEditingValue(true);
                    }}
                    className="text-lg text-primary-600 dark:text-primary-400 font-mono font-bold cursor-pointer hover:underline decoration-dashed underline-offset-4"
                    title="Clique para editar valor"
                  >
                    ${deal.value.toLocaleString()}
                  </p>
                )}
              </div>
              <div className="flex gap-3 items-center">
                {/* Se fechado: mostra badge + botão Reabrir */}
                {(deal.isWon || deal.isLost) ? (
                  <>
                    <span className={`text-xs font-bold px-3 py-1.5 rounded-lg ${deal.isWon ? 'bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400' : 'bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400'}`}>
                      {deal.isWon ? '✓ GANHO' : '✗ PERDIDO'}
                    </span>
                    <button
                      onClick={() => {
                        // Find first non-won/lost stage to reopen to
                        const firstRegularStage = dealBoard?.stages.find(
                          s => s.linkedLifecycleStage !== 'CUSTOMER' && s.linkedLifecycleStage !== 'OTHER'
                        );
                        if (firstRegularStage) {
                          moveDeal(deal, firstRegularStage.id);
                        } else {
                          // Fallback: just clear the won/lost flags
                          updateDeal(deal.id, { isWon: false, isLost: false, closedAt: undefined });
                        }
                      }}
                      className="px-4 py-2 bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-300 rounded-lg font-bold text-sm flex items-center gap-2 transition-all"
                    >
                      ↩ Reabrir
                    </button>
                  </>
                ) : (
                  /* Se aberto: mostra botões Ganho e Perdido */
                  <>
                    <button
                      onClick={() => {
                        // Intelligent "Won" Logic:
                        // 0. Check for "Stay in Stage" flag (Archive/Close in place)
                        if (dealBoard?.wonStayInStage) {
                          moveDeal(deal, deal.status, undefined, true, false);
                          onClose();
                          return;
                        }

                        // 1. Check if board has explicit Won Stage configured
                        if (dealBoard?.wonStageId) {
                          moveDeal(deal, dealBoard.wonStageId);
                          onClose();
                          return;
                        }

                        // 2. Find the appropriate "Success Stage" for this board based on lifecycle
                        const successStage = dealBoard?.stages.find(
                          s => s.linkedLifecycleStage === 'CUSTOMER'
                        ) || dealBoard?.stages.find(
                          s => s.linkedLifecycleStage === 'MQL'
                        ) || dealBoard?.stages.find(
                          s => s.linkedLifecycleStage === 'SALES_QUALIFIED'
                        );

                        if (successStage) {
                          moveDeal(deal, successStage.id);
                        } else {
                          // Fallback: just mark as won without moving
                          updateDeal(deal.id, { isWon: true, isLost: false, closedAt: new Date().toISOString() });
                        }
                        onClose();
                      }}
                      className="px-4 py-2 bg-green-600 hover:bg-green-500 text-white rounded-lg font-bold text-sm shadow-sm flex items-center gap-2"
                    >
                      <ThumbsUp size={16} /> GANHO
                    </button>
                    <button
                      onClick={() => {
                        // 0. Check for "Stay in Stage" flag
                        if (dealBoard?.lostStayInStage) {
                          // We don't set pendingLostStageId because we aren't moving to a new stage ID
                          // But the modal logic relies on it? No, if pendingLostStageId is null, we might need another flag.
                          // Actually, let's keep it clean.
                          // setPendingLostStageId(deal.status); // Hack?
                          // Better: Just open modal, and handle logic in confirm.
                        }

                        // If board has explicit Lost Stage, queue it
                        if (dealBoard?.lostStageId) {
                          setPendingLostStageId(dealBoard.lostStageId);
                        }
                        setLossReasonOrigin('button');
                        setShowLossReasonModal(true);
                      }}
                      className="px-4 py-2 bg-transparent border border-red-200 dark:border-red-900 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/20 rounded-lg font-bold text-sm shadow-sm flex items-center gap-2"
                    >
                      <ThumbsDown size={16} /> PERDIDO
                    </button>
                  </>
                )}
                <button
                  onClick={() => setShowBriefingDrawer(true)}
                  className="ml-2 px-3 py-1.5 bg-primary-100 dark:bg-primary-500/20 text-primary-700 dark:text-primary-300 hover:bg-primary-200 dark:hover:bg-primary-500/30 rounded-lg text-xs font-bold transition-colors flex items-center gap-1.5"
                  title="Preparar para a conversa com este lead"
                  aria-label="Preparar conversa com este lead"
                >
                  <FileText size={14} aria-hidden="true" />
                  <span className="hidden sm:inline">Preparar</span>
                </button>
                <button
                  onClick={() => setDeleteId(deal.id)}
                  className="ml-2 text-slate-400 hover:text-red-500 dark:hover:text-red-400 transition-colors"
                  title="Excluir Negócio"
                  aria-label="Excluir negócio"
                >
                  <Trash2 size={24} aria-hidden="true" />
                </button>
                <button
                  onClick={tentarFechar}
                  className="ml-2 text-slate-400 hover:text-slate-600 dark:hover:text-white"
                  aria-label="Fechar modal"
                >
                  <X size={24} aria-hidden="true" />
                </button>
              </div>
            </div>

            {/* Story 2.67 (AC4) — motivo e observação de TODO card perdido. O
                local não se repete aqui (S10): está no topo da coluna esquerda. */}
            {deal.isLost && (
              <section
                aria-label="Motivo e observação da perda"
                className="mb-4 rounded-lg border border-red-200/70 bg-red-50/60 px-4 py-3 text-sm dark:border-red-900/40 dark:bg-red-900/10"
              >
                <p className="text-slate-700 dark:text-slate-300">
                  <span className="font-semibold">Motivo da perda:</span> {deal.lossReason || 'Não informado'}
                </p>
                {editandoObservacao ? (
                  <form
                    className="mt-2"
                    onSubmit={e => {
                      e.preventDefault();
                      void salvarObservacao();
                    }}
                  >
                    <label
                      htmlFor={observacaoInputId}
                      className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1"
                    >
                      Observação da perda
                    </label>
                    <textarea
                      id={observacaoInputId}
                      autoFocus
                      rows={3}
                      maxLength={LIMITE_OBSERVACAO}
                      value={rascunhoObservacao}
                      onChange={e => setRascunhoObservacao(e.target.value)}
                      className="w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-900 outline-none focus:ring-2 focus:ring-primary-500 dark:border-slate-600 dark:bg-black/20 dark:text-white"
                    />
                    <div className="mt-1 flex flex-wrap gap-2 items-center">
                      <span className="text-xs text-slate-400">{rascunhoObservacao.length}/{LIMITE_OBSERVACAO}</span>
                      <button
                        type="submit"
                        disabled={salvandoObservacao}
                        className="rounded-lg bg-primary-600 px-3 py-1.5 text-xs font-bold text-white hover:bg-primary-500 disabled:opacity-50"
                      >
                        Salvar
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setEditandoObservacao(false);
                          setRascunhoObservacao('');
                        }}
                        className="rounded-lg px-3 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-white/5"
                      >
                        Cancelar
                      </button>
                    </div>
                  </form>
                ) : (
                  <p className="mt-1 flex flex-wrap items-center gap-2 text-slate-700 dark:text-slate-300">
                    <span className="whitespace-pre-line">
                      <span className="font-semibold">Observação:</span>{' '}
                      {deal.lossNote || <span className="italic text-slate-500">Sem observação</span>}
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        setRascunhoObservacao(deal.lossNote ?? '');
                        setEditandoObservacao(true);
                      }}
                      className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-xs font-medium text-primary-600 hover:bg-primary-50 dark:text-primary-400 dark:hover:bg-primary-500/10"
                    >
                      <Pencil size={12} aria-hidden="true" /> Editar observação
                    </button>
                  </p>
                )}
              </section>
            )}

            {dealBoard ? (
              <StageProgressBar
                stages={dealBoard.stages}
                currentStatus={deal.status}
                variant="timeline"
                onStageClick={stageId => {
                  // Check if clicking on a LOST stage
                  const targetStage = dealBoard.stages.find(s => s.id === stageId);
                  // Check if it matches configured Lost Stage OR explicitly linked 'OTHER' stage
                  const isLostStage =
                    dealBoard.lostStageId === stageId ||
                    targetStage?.linkedLifecycleStage === 'OTHER';

                  if (isLostStage) {
                    // Show loss reason modal
                    setPendingLostStageId(stageId);
                    setLossReasonOrigin('stage');
                    setShowLossReasonModal(true);
                  } else {
                    // Regular move
                    moveDeal(deal, stageId);
                  }
                }}
              />
            ) : (
              <div className="mt-4 rounded-lg border border-slate-200/60 bg-slate-50 px-4 py-3 text-xs text-slate-600 dark:border-white/10 dark:bg-white/5 dark:text-slate-300">
                Board não encontrado para este negócio. Algumas ações (mover estágio) podem ficar indisponíveis.
              </div>
            )}
          </div>

          <div className="flex-1 flex flex-col md:flex-row overflow-hidden min-h-0">
            {/* Left Sidebar (Static Info + Custom Fields) */}
            <div className="w-full md:w-1/3 border-b md:border-b-0 md:border-r border-slate-200 dark:border-white/5 p-4 sm:p-6 overflow-y-auto bg-white dark:bg-dark-card max-h-[38vh] md:max-h-none">
              <div className="space-y-6">
                {/* Story 2.67 (AC3) — "Onde mora" é o 1º item, em QUALQUER etapa. */}
                <section aria-label="Onde mora">
                  <h3 className="text-xs font-bold text-slate-400 uppercase mb-2 flex items-center gap-2">
                    <MapPin size={14} aria-hidden="true" /> Onde mora
                  </h3>
                  {editandoLocal ? (
                    <form
                      onSubmit={e => {
                        e.preventDefault();
                        void salvarLocal();
                      }}
                    >
                      <label
                        htmlFor={localInputId}
                        className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1"
                      >
                        Onde a pessoa mora?
                      </label>
                      <input
                        id={localInputId}
                        type="text"
                        autoFocus
                        maxLength={LIMITE_LOCAL}
                        value={rascunhoLocal}
                        onChange={e => setRascunhoLocal(e.target.value)}
                        placeholder={dicaDoLocal}
                        className="w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-900 outline-none focus:ring-2 focus:ring-primary-500 dark:border-slate-600 dark:bg-black/20 dark:text-white"
                      />
                      <div className="mt-1 flex flex-wrap gap-2 items-center">
                        <span className="text-xs text-slate-400">{rascunhoLocal.length}/{LIMITE_LOCAL}</span>
                        <button
                          type="submit"
                          disabled={salvandoLocal}
                          className="rounded-lg bg-primary-600 px-3 py-1.5 text-xs font-bold text-white hover:bg-primary-500 disabled:opacity-50"
                        >
                          Salvar
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setEditandoLocal(false);
                            setRascunhoLocal('');
                          }}
                          className="rounded-lg px-3 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-white/5"
                        >
                          Cancelar
                        </button>
                      </div>
                    </form>
                  ) : (
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="text-slate-900 dark:text-white font-medium text-sm break-words">
                        {deal.leadLocation || <span className="italic font-normal text-slate-500">Não informado</span>}
                      </p>
                      <button
                        type="button"
                        onClick={() => {
                          setRascunhoLocal(deal.leadLocation ?? '');
                          setEditandoLocal(true);
                        }}
                        className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-xs font-medium text-primary-600 hover:bg-primary-50 dark:text-primary-400 dark:hover:bg-primary-500/10"
                      >
                        <Pencil size={12} aria-hidden="true" /> Editar
                      </button>
                    </div>
                  )}
                </section>
                <div>
                  <h3 className="text-xs font-bold text-slate-400 uppercase mb-2 flex items-center gap-2">
                    <Building2 size={14} /> Empresa (Conta)
                  </h3>
                  <p className="text-slate-900 dark:text-white font-medium">{deal.companyName}</p>
                </div>
                <div>
                  <h3 className="text-xs font-bold text-slate-400 uppercase mb-2 flex items-center gap-2">
                    <User size={14} /> Contato Principal
                  </h3>
                  <div className="flex flex-wrap items-center gap-3">
                    <div className="w-8 h-8 rounded-full bg-slate-200 dark:bg-slate-700 flex items-center justify-center text-xs font-bold">
                      {(deal.contactName || '?').charAt(0)}
                    </div>
                    <div className="flex-1 min-w-0">
                      <p className="text-slate-900 dark:text-white font-medium text-sm flex items-center gap-2">
                        {deal.contactName || 'Sem contato'}
                        {contact?.stage &&
                          (() => {
                            const stage = lifecycleStageById.get(contact.stage);
                            if (!stage) return null;

                            // Extract base color name (e.g. 'blue' from 'bg-blue-500')
                            const colorClass = stage.color; // e.g. bg-blue-500
                            // We need to construct text and ring classes dynamically or just use inline styles/safe list
                            // For now, let's just use the background color provided and white text

                            return (
                              <span
                                className={`text-[10px] font-black px-2 py-0.5 rounded shadow-sm uppercase tracking-wider flex items-center gap-1 text-white ${colorClass}`}
                              >
                                {stage.name}
                              </span>
                            );
                          })()}
                      </p>
                      {/* Story 2.77 (D5) — o telefone do contato, para a atendente ver e ligar. */}
                      <p className="text-slate-500 text-xs flex flex-wrap items-center gap-x-3 gap-y-0.5">
                        {contact?.id && (
                          <span className="inline-flex items-center gap-1 select-all" data-testid="telefone-do-contato">
                            <Phone size={12} aria-hidden="true" />
                            {formatarTelefoneParaExibir(contact.phone) ?? 'Sem telefone'}
                          </span>
                        )}
                        {deal.contactEmail && <span>{deal.contactEmail}</span>}
                      </p>
                    </div>
                    {/* Story 2.52 — três estados: sem contato (nada), contato sem
                        conversa ("Iniciar conversa no WhatsApp", com o compositor
                        da 1ª mensagem) e contato com conversa ("Mensagem", o botão
                        de antes). O vínculo com a conversa é o `contact_id`. */}
                    {contact?.id ? (
                      <BotaoConversaDoCard
                        dealId={deal.id}
                        contact={{ id: contact.id, phone: contact.phone }}
                        onNavegar={onClose}
                      />
                    ) : carregandoContato ? (
                      // Story 2.75 (D2) — contato fora da lista, buscado pelo id.
                      <p role="status" className="text-xs text-slate-500 dark:text-slate-400">
                        Carregando contato…
                      </p>
                    ) : erroDoContato ? (
                      <p className="text-xs text-slate-500 dark:text-slate-400">
                        Não deu para carregar o contato. Feche e abra o card de novo.
                      </p>
                    ) : null}
                  </div>
                </div>

                <div className="pt-4 border-t border-slate-100 dark:border-white/5">
                  <h3 className="text-xs font-bold text-slate-400 uppercase mb-2">Detalhes</h3>
                  <div className="space-y-2">
                    <div className="flex justify-between text-sm">
                      <span className="text-slate-500">Prioridade</span>
                      <span className="text-slate-900 dark:text-white">
                        {formatPriorityPtBr(deal.priority)}
                      </span>
                    </div>
                    <div className="flex justify-between text-sm">
                      <span className="text-slate-500">Criado em</span>
                      <span className="text-slate-900 dark:text-white">
                        {PT_BR_DATE_FORMATTER.format(new Date(deal.createdAt))}
                      </span>
                    </div>
                    <div className="flex justify-between text-sm">
                      <span className="text-slate-500">Probabilidade</span>
                      <span className="text-slate-900 dark:text-white">{deal.probability}%</span>
                    </div>
                  </div>
                </div>

                {/* TAGS */}
                <div className="pt-4 border-t border-slate-100 dark:border-white/5">
                  <h3 className="text-xs font-bold text-slate-400 uppercase mb-3 flex items-center gap-2">
                    <TagIcon size={14} /> Tags
                  </h3>

                  <div className="flex flex-wrap gap-2">
                    {(deal.tags || []).length === 0 ? (
                      <p className="text-xs text-slate-500 italic">Sem tags.</p>
                    ) : (
                      (deal.tags || []).map((tag) => (
                        <span
                          key={tag}
                          className="inline-flex items-center gap-1 text-[11px] font-medium px-2 py-1 rounded-full bg-slate-100 dark:bg-white/5 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-white/10"
                        >
                          {tag}
                          <button
                            type="button"
                            onClick={() => removeDealTag(tag)}
                            className="ml-0.5 text-slate-400 hover:text-red-500 dark:hover:text-red-400"
                            aria-label={`Remover tag ${tag}`}
                            title="Remover tag"
                          >
                            <X size={12} />
                          </button>
                        </span>
                      ))
                    )}
                  </div>

                  <div className="mt-3">
                    <label className="block text-[11px] font-bold text-slate-400 uppercase mb-1">
                      Adicionar tag
                    </label>
                    <div className="flex gap-2">
                      <input
                        type="text"
                        value={tagQuery}
                        onChange={(e) => setTagQuery(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            addDealTag(tagQuery);
                          }
                        }}
                        placeholder="Ex: VIP, Urgente, Q4..."
                        className="min-w-0 flex-1 bg-slate-50 dark:bg-black/20 border border-slate-200 dark:border-white/10 rounded-lg px-3 py-2.5 text-sm outline-none focus:ring-2 focus:ring-primary-500 dark:text-white"
                        aria-label="Adicionar tag"
                      />
                      <button
                        type="button"
                        onClick={() => addDealTag(tagQuery)}
                        disabled={!normalizeTag(tagQuery)}
                        className="shrink-0 h-10 w-10 inline-flex items-center justify-center rounded-lg bg-primary-600 hover:bg-primary-500 disabled:opacity-50 disabled:cursor-not-allowed text-white transition-colors"
                        aria-label="Adicionar tag"
                        title="Adicionar tag"
                      >
                        <Plus size={18} aria-hidden="true" />
                      </button>
                    </div>

                    {(normalizeTag(tagQuery) && tagSuggestions.length > 0) && (
                      <div className="mt-2 bg-white dark:bg-black/20 border border-slate-200 dark:border-white/10 rounded-lg overflow-hidden">
                        {tagSuggestions.map((t) => (
                          <button
                            key={t}
                            type="button"
                            onClick={() => addDealTag(t)}
                            className="w-full text-left px-3 py-2 text-sm text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-white/5 transition-colors"
                          >
                            {t}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                </div>

                {/* Story 2.18 — a nota, o porquê dela (AC5) e o direito de discordar (AC4) */}
                <div className="pt-4 border-t border-slate-100 dark:border-white/5">
                  <PainelDaNota
                    score={deal.leadScore}
                    known={deal.leadScoreKnown}
                    source={deal.leadScoreSource}
                    detail={deal.leadScoreDetail}
                    onAlterar={alterarNota}
                  />
                </div>

                {/* AI EXTRACTED FIELDS (Zero Config BANT) */}
                <div className="pt-4 border-t border-slate-100 dark:border-white/5">
                  <AIExtractedFields
                    data={deal.aiExtracted as import('@/lib/ai/extraction/schemas').AIExtractedData | undefined}
                    compact
                  />
                </div>

                {/* DYNAMIC CUSTOM FIELDS INPUTS */}
                {customFieldDefinitions.length > 0 && (
                  <div className="pt-4 border-t border-slate-100 dark:border-white/5">
                    {/* Story 2.60 — o que o próprio lead marcou no formulário da
                        Meta. Mesma barra Salvar e mesmo pendente da 2.27: a seção
                        só muda ONDE o campo aparece, não como ele grava. */}
                    {camposSeparados.doFormulario.length > 0 && (
                      <section aria-labelledby={tituloFormularioMetaId}>
                        <h3
                          id={tituloFormularioMetaId}
                          className="text-xs font-bold text-slate-500 dark:text-slate-300 mb-3"
                        >
                          {TITULO_SECAO_FORMULARIO_META}
                        </h3>
                        <div className="space-y-4">
                          {camposSeparados.doFormulario.map(field => (
                            <div key={field.id}>
                              <label className="block text-xs font-medium text-slate-500 dark:text-slate-400 mb-1">
                                {field.label}
                              </label>
                              <CustomFieldInput
                                field={field}
                                valor={valorDoCampo(field.key)}
                                alterado={campoAlterado(field.key)}
                                onMudar={anotarCampo}
                              />
                            </div>
                          ))}
                        </div>
                      </section>
                    )}

                    {camposSeparados.demais.length > 0 && (
                      <section
                        aria-labelledby={tituloCamposPersonalizadosId}
                        className={camposSeparados.doFormulario.length > 0 ? 'mt-6' : undefined}
                      >
                        <h3
                          id={tituloCamposPersonalizadosId}
                          className="text-xs font-bold text-slate-400 uppercase mb-3"
                        >
                          Campos Personalizados
                        </h3>
                        <div className="space-y-4">
                          {camposSeparados.demais.map(field => (
                            <div key={field.id}>
                              <label className="block text-xs font-medium text-slate-500 dark:text-slate-400 mb-1">
                                {field.label}
                              </label>
                              {/* Story 2.27: digitar não grava — fica pendente até o
                                  botão Salvar. O pendente também é o que impede o
                                  piscar da 2.26: o refetch não chega ao input. */}
                              <CustomFieldInput
                                field={field}
                                valor={valorDoCampo(field.key)}
                                alterado={campoAlterado(field.key)}
                                onMudar={anotarCampo}
                              />
                            </div>
                          ))}
                        </div>
                      </section>
                    )}

                    {/* Barra de Salvar — story 2.27.
                        Aparece SÓ quando há alteração pendente. Visível e com
                        rótulo, não ícone escondido: a lição da 2.20 é que
                        funcionalidade que não se vê não existe para quem usa. */}
                    {temPendencia && (
                      <div
                        className="mt-4 flex items-center gap-2 rounded-lg border border-amber-300 dark:border-amber-500/40 bg-amber-50 dark:bg-amber-900/15 px-3 py-2"
                        role="status"
                      >
                        <span className="text-xs text-amber-800 dark:text-amber-300 flex-1">
                          {camposAlterados.length === 1
                            ? '1 campo alterado, ainda não salvo'
                            : `${camposAlterados.length} campos alterados, ainda não salvos`}
                        </span>
                        <button
                          type="button"
                          onClick={descartarCampos}
                          className="text-xs px-2 py-1 rounded text-slate-600 dark:text-slate-300 hover:bg-white/60 dark:hover:bg-white/5 focus-visible-ring"
                        >
                          Descartar
                        </button>
                        <button
                          type="button"
                          onClick={salvarCampos}
                          className="text-xs font-semibold px-3 py-1 rounded bg-primary-600 text-white hover:bg-primary-500 focus-visible-ring"
                        >
                          Salvar
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>

            {/* Right Content (Tabs & Timeline) */}
            <div className="flex-1 min-h-0 flex flex-col bg-white dark:bg-dark-card">
              <div className="h-14 border-b border-slate-200 dark:border-white/5 flex items-center px-6 shrink-0">
                <div className="flex gap-6">
                  <button
                    onClick={() => setActiveTab('timeline')}
                    className={`text-sm font-bold h-14 border-b-2 transition-colors ${activeTab === 'timeline' ? 'border-primary-500 text-primary-600 dark:text-white' : 'border-transparent text-slate-500 hover:text-slate-700 dark:hover:text-white'}`}
                  >
                    Timeline
                  </button>
                  <button
                    onClick={() => setActiveTab('products')}
                    className={`text-sm font-bold h-14 border-b-2 transition-colors ${activeTab === 'products' ? 'border-primary-500 text-primary-600 dark:text-white' : 'border-transparent text-slate-500 hover:text-slate-700 dark:hover:text-white'}`}
                  >
                    Produtos
                  </button>
                  <button
                    onClick={() => setActiveTab('info')}
                    className={`text-sm font-bold h-14 border-b-2 transition-colors ${activeTab === 'info' ? 'border-primary-500 text-primary-600 dark:text-white' : 'border-transparent text-slate-500 hover:text-slate-700 dark:hover:text-white'}`}
                  >
                    IA Insights
                  </button>
                </div>
              </div>

              <div className="flex-1 overflow-y-auto p-6 bg-slate-50/30 dark:bg-black/10">
                {activeTab === 'timeline' && (
                  <div className="space-y-6">
                    <div className="bg-white dark:bg-white/5 border border-slate-200 dark:border-white/10 rounded-xl p-4 shadow-sm">
                      <textarea
                        ref={noteTextareaRef}
                        className="w-full bg-transparent text-sm text-slate-900 dark:text-white placeholder:text-slate-400 outline-none resize-none min-h-[80px]"
                        placeholder="Escreva uma nota..."
                        value={newNote}
                        onChange={e => setNewNote(e.target.value)}
                      ></textarea>
                      <div className="flex justify-between items-center mt-2 pt-2 border-t border-slate-100 dark:border-white/5">
                        <div />
                        <button
                          onClick={handleAddNote}
                          disabled={!newNote.trim()}
                          className="bg-primary-600 hover:bg-primary-500 disabled:opacity-50 disabled:cursor-not-allowed text-white px-4 py-1.5 rounded-lg text-xs font-bold flex items-center gap-2 transition-all"
                        >
                          <Check size={14} /> Enviar
                        </button>
                      </div>
                    </div>

                    <div className="space-y-3 pl-4 border-l border-slate-200 dark:border-slate-800">
                      {dealActivities.length === 0 && (
                        <p className="text-sm text-slate-500 italic pl-4">
                          Nenhuma atividade registrada.
                        </p>
                      )}
                      {dealActivities.map(activity => (
                        <ActivityRow
                          key={activity.id}
                          activity={activity}
                          deal={deal}
                          onToggleComplete={id => {
                            // Performance: O(1) lookup instead of scanning all activities.
                            const act = activitiesById.get(id);
                            if (act) updateActivity(id, { completed: !act.completed });
                          }}
                          onEdit={() => { }} // Edit not implemented in modal yet
                          onDelete={id => deleteActivity(id)}
                        />
                      ))}
                    </div>
                  </div>
                )}

                {activeTab === 'products' && (
                  <div className="space-y-6 animate-in fade-in slide-in-from-bottom-4">
                    <div className="bg-slate-50 dark:bg-black/20 p-4 rounded-xl border border-slate-200 dark:border-white/10">
                      <h3 className="text-sm font-bold text-slate-700 dark:text-white mb-3 flex items-center gap-2">
                        <Package size={16} /> Adicionar Produto/Serviço
                      </h3>
                      <div className="flex gap-3">
                        <select
                          className="flex-1 bg-white dark:bg-white/5 border border-slate-200 dark:border-white/10 rounded-lg px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-primary-500 dark:text-white"
                          value={selectedProductId}
                          onChange={e => setSelectedProductId(e.target.value)}
                        >
                          <option value="">Selecione um item...</option>
                          {products.map(p => (
                            <option key={p.id} value={p.id}>
                              {p.name} - ${p.price}
                            </option>
                          ))}
                        </select>
                        <input
                          type="number"
                          min="1"
                          className="w-20 bg-white dark:bg-white/5 border border-slate-200 dark:border-white/10 rounded-lg px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-primary-500 dark:text-white"
                          value={productQuantity}
                          onChange={e => setProductQuantity(parseInt(e.target.value))}
                        />
                        <button
                          onClick={handleAddProduct}
                          disabled={!selectedProductId}
                          className="bg-primary-600 hover:bg-primary-500 disabled:opacity-50 disabled:cursor-not-allowed text-white px-4 py-2 rounded-lg text-sm font-bold transition-colors"
                        >
                          Adicionar
                        </button>
                      </div>

                      <div className="mt-3 flex items-center justify-between gap-3">
                        <div className="text-xs text-slate-500 dark:text-slate-400">
                          Produto depende do cliente? Use um item personalizado (não precisa estar no catálogo).
                        </div>
                        <button
                          type="button"
                          onClick={() => setShowCustomItem(v => !v)}
                          className="text-xs font-bold text-primary-600 dark:text-primary-400 hover:underline"
                        >
                          {showCustomItem ? 'Fechar' : 'Adicionar item personalizado'}
                        </button>
                      </div>

                      {showCustomItem && (
                        <div className="mt-3 rounded-xl border border-slate-200 dark:border-white/10 bg-white/60 dark:bg-white/5 p-3">
                          <div className="grid grid-cols-1 sm:grid-cols-12 gap-3 items-end">
                            <div className="sm:col-span-6">
                              <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1">Nome do item</label>
                              <input
                                value={customItemName}
                                onChange={e => setCustomItemName(e.target.value)}
                                placeholder="Ex.: Pacote personalizado, Procedimento X…"
                                className="w-full bg-white dark:bg-black/20 border border-slate-200 dark:border-white/10 rounded-lg px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-primary-500 dark:text-white"
                              />
                            </div>
                            <div className="sm:col-span-3">
                              <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1">Preço</label>
                              <input
                                value={customItemPrice}
                                onChange={e => setCustomItemPrice(e.target.value)}
                                inputMode="decimal"
                                className="w-full bg-white dark:bg-black/20 border border-slate-200 dark:border-white/10 rounded-lg px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-primary-500 dark:text-white"
                              />
                            </div>
                            <div className="sm:col-span-2">
                              <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1">Qtd</label>
                              <input
                                type="number"
                                min={1}
                                value={customItemQuantity}
                                onChange={e => setCustomItemQuantity(parseInt(e.target.value))}
                                className="w-full bg-white dark:bg-black/20 border border-slate-200 dark:border-white/10 rounded-lg px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-primary-500 dark:text-white"
                              />
                            </div>
                            <div className="sm:col-span-1">
                              <button
                                type="button"
                                onClick={handleAddCustomItem}
                                className="w-full bg-primary-600 hover:bg-primary-500 text-white px-3 py-2 rounded-lg text-sm font-bold transition-colors"
                              >
                                +
                              </button>
                            </div>
                          </div>
                        </div>
                      )}
                    </div>

                    <div className="bg-white dark:bg-white/5 border border-slate-200 dark:border-white/5 rounded-xl overflow-hidden">
                      <table className="w-full text-left text-sm">
                        <thead className="bg-slate-50 dark:bg-black/20 border-b border-slate-200 dark:border-white/5 text-slate-500 dark:text-slate-400 font-medium">
                          <tr>
                            <th className="px-4 py-3">Item</th>
                            <th className="px-4 py-3 w-20 text-center">Qtd</th>
                            <th className="px-4 py-3 w-32 text-right">Preço Unit.</th>
                            <th className="px-4 py-3 w-32 text-right">Total</th>
                            <th className="px-4 py-3 w-10"></th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100 dark:divide-white/5">
                          {!deal.items || deal.items.length === 0 ? (
                            <tr>
                              <td colSpan={5} className="px-4 py-8 text-center text-slate-500 italic">
                                Nenhum produto adicionado. O valor do negócio é manual.
                              </td>
                            </tr>
                          ) : (
                            deal.items.map(item => (
                              <tr key={item.id}>
                                <td className="px-4 py-3 text-slate-900 dark:text-white font-medium">
                                  {item.name}
                                </td>
                                <td className="px-4 py-3 text-center text-slate-600 dark:text-slate-300">
                                  {item.quantity}
                                </td>
                                <td className="px-4 py-3 text-right text-slate-600 dark:text-slate-300">
                                  ${item.price.toLocaleString()}
                                </td>
                                <td className="px-4 py-3 text-right font-bold text-slate-900 dark:text-white">
                                  ${(item.price * item.quantity).toLocaleString()}
                                </td>
                                <td className="px-4 py-3 text-center">
                                  <button
                                    onClick={() => removeItemFromDeal(deal.id, item.id)}
                                    className="text-slate-400 hover:text-red-500 transition-colors"
                                  >
                                    <Trash2 size={14} />
                                  </button>
                                </td>
                              </tr>
                            ))
                          )}
                        </tbody>
                        <tfoot className="bg-slate-50 dark:bg-black/20 border-t border-slate-200 dark:border-white/5">
                          <tr>
                            <td
                              colSpan={3}
                              className="px-4 py-3 text-right font-bold text-slate-700 dark:text-slate-300 uppercase text-xs tracking-wider"
                            >
                              Total do Pedido
                            </td>
                            <td className="px-4 py-3 text-right font-bold text-primary-600 dark:text-primary-400 text-lg">
                              ${deal.value.toLocaleString()}
                            </td>
                            <td></td>
                          </tr>
                        </tfoot>
                      </table>
                    </div>
                  </div>
                )}

                {activeTab === 'info' && (
                  <div className="space-y-6 animate-in fade-in slide-in-from-bottom-4">
                    <div className="bg-linear-to-br from-primary-50 to-white dark:from-primary-900/10 dark:to-dark-card p-6 rounded-xl border border-primary-100 dark:border-primary-500/20">
                      <div className="flex items-center gap-3 mb-4">
                        <div className="p-2 bg-primary-100 dark:bg-primary-500/20 rounded-lg text-primary-600 dark:text-primary-400">
                          <BrainCircuit size={20} />
                        </div>
                        <div>
                          <h3 className="font-bold text-slate-900 dark:text-white font-display text-lg">
                            Insights Gemini
                          </h3>
                          <p className="text-xs text-slate-500 dark:text-slate-400">
                            Inteligência Artificial aplicada ao negócio
                          </p>
                        </div>
                      </div>

                      {/* STRATEGY CONTEXT BAR */}
                      {dealBoard?.agentPersona && (
                        <div className="mb-6 bg-slate-900/5 dark:bg-white/5 border border-slate-200 dark:border-white/10 rounded-lg p-3 flex items-center gap-3">
                          <div className="w-10 h-10 rounded-full bg-linear-to-br from-purple-500 to-indigo-600 flex items-center justify-center text-white shadow-lg">
                            <Bot size={20} />
                          </div>
                          <div className="flex-1">
                            <div className="flex items-center gap-2">
                              <span className="text-[10px] font-bold uppercase tracking-widest text-purple-600 dark:text-purple-400 bg-purple-100 dark:bg-purple-900/30 px-1.5 py-0.5 rounded">
                                Atuando como
                              </span>
                            </div>
                            <p className="text-sm font-bold text-slate-900 dark:text-white mt-0.5">
                              {dealBoard.agentPersona?.name}
                            </p>
                            <p className="text-xs text-slate-500 dark:text-slate-400">
                              {dealBoard.agentPersona?.role} • Foco: {dealBoard.goal?.kpi || 'Geral'}
                            </p>
                          </div>
                        </div>
                      )}
                      <div className="flex gap-3 mb-5">
                        <button
                          onClick={handleAnalyzeDeal}
                          disabled={isAnalyzing}
                          className="flex-1 py-2.5 bg-white dark:bg-white/5 text-slate-700 dark:text-white text-sm font-medium rounded-lg shadow-sm border border-slate-200 dark:border-white/10 hover:bg-slate-50 dark:hover:bg-white/10 transition-all flex items-center justify-center gap-2"
                        >
                          {isAnalyzing ? (
                            <div className="animate-spin w-4 h-4 border-2 border-current border-t-transparent rounded-full" />
                          ) : (
                            <BrainCircuit size={16} />
                          )}
                          Analisar Negócio
                        </button>
                        <button
                          onClick={handleDraftEmail}
                          disabled={isDrafting}
                          className="flex-1 py-2.5 bg-white dark:bg-white/5 text-slate-700 dark:text-white text-sm font-medium rounded-lg shadow-sm border border-slate-200 dark:border-white/10 hover:bg-slate-50 dark:hover:bg-white/10 transition-all flex items-center justify-center gap-2"
                        >
                          {isDrafting ? (
                            <div className="animate-spin w-4 h-4 border-2 border-current border-t-transparent rounded-full" />
                          ) : (
                            <Mail size={16} />
                          )}
                          Escrever Email
                        </button>
                      </div>
                      {aiResult && (
                        <div className="bg-white/80 dark:bg-black/40 backdrop-blur-md p-4 rounded-lg border border-primary-100 dark:border-primary-500/20 mb-4">
                          <div className="flex justify-between mb-2 border-b border-primary-100 dark:border-white/5 pb-2">
                            <span className="text-xs font-bold text-primary-700 dark:text-primary-300 uppercase tracking-wider">
                              Sugestão
                            </span>
                            <span className="text-xs font-bold text-emerald-600 dark:text-emerald-400 bg-emerald-100 dark:bg-emerald-500/10 px-2 rounded">
                              {aiResult.score}% Chance
                            </span>
                          </div>
                          <p className="text-sm text-slate-700 dark:text-slate-200 leading-relaxed">
                            {aiResult.suggestion}
                          </p>
                        </div>
                      )}
                      {emailDraft && (
                        <div className="bg-white/80 dark:bg-black/40 backdrop-blur-md p-4 rounded-lg border border-primary-100 dark:border-primary-500/20">
                          <h4 className="text-xs font-bold text-primary-700 dark:text-primary-300 uppercase tracking-wider mb-2">
                            Rascunho de Email
                          </h4>
                          <p className="text-sm text-slate-700 dark:text-slate-200 leading-relaxed italic">
                            "{emailDraft}"
                          </p>
                        </div>
                      )}
                    </div>

                    <div className="bg-rose-50 dark:bg-rose-900/10 p-6 rounded-xl border border-rose-100 dark:border-rose-500/20">
                      <div className="flex items-center gap-3 mb-4">
                        <div className="p-2 bg-rose-100 dark:bg-rose-500/20 rounded-lg text-rose-600 dark:text-rose-400">
                          <Sword size={20} />
                        </div>
                        <div>
                          <h3 className="font-bold text-slate-900 dark:text-white font-display text-lg">
                            Objection Killer
                          </h3>
                          <p className="text-xs text-slate-500 dark:text-slate-400">
                            O cliente está difícil? A IA te ajuda a negociar.
                          </p>
                        </div>
                      </div>

                      <div className="flex gap-2 mb-4">
                        <input
                          type="text"
                          className="flex-1 bg-white dark:bg-white/5 border border-rose-200 dark:border-rose-500/20 rounded-lg px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-rose-500 dark:text-white"
                          placeholder="Ex: 'Achamos o preço muito alto' ou 'Preciso falar com meu sócio'"
                          value={objection}
                          onChange={e => setObjection(e.target.value)}
                        />
                        <button
                          onClick={handleObjection}
                          disabled={isGeneratingObjections || !objection.trim()}
                          className="bg-rose-600 hover:bg-rose-500 text-white px-4 py-2 rounded-lg text-sm font-bold transition-colors disabled:opacity-50"
                        >
                          {isGeneratingObjections ? (
                            <div className="animate-spin w-4 h-4 border-2 border-current border-t-transparent rounded-full" />
                          ) : (
                            'Gerar Respostas'
                          )}
                        </button>
                      </div>

                      {objectionResponses.length > 0 && (
                        <div className="space-y-3">
                          {objectionResponses.map((resp, idx) => (
                            <div
                              key={idx}
                              className="bg-white dark:bg-white/5 p-3 rounded-lg border border-rose-100 dark:border-rose-500/10 flex gap-3"
                            >
                              <div className="shrink-0 w-6 h-6 bg-rose-100 dark:bg-rose-500/20 rounded-full flex items-center justify-center text-rose-600 dark:text-rose-400 font-bold text-xs">
                                {idx + 1}
                              </div>
                              <p className="text-sm text-slate-700 dark:text-slate-200">{resp}</p>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                )}

              </div>
            </div>
          </div>
        </div>

        <ConfirmModal
          isOpen={Boolean(deleteId)}
          onClose={() => setDeleteId(null)}
          onConfirm={confirmDeleteDeal}
          title="Excluir Negócio"
          message="Tem certeza que deseja excluir este negócio? Esta ação não pode ser desfeita."
          confirmText="Excluir"
          variant="danger"
        />

        <LossReasonModal
          isOpen={showLossReasonModal}
          onClose={() => {
            setShowLossReasonModal(false);
            setPendingLostStageId(null);
            setLossReasonOrigin('button');
          }}
          onConfirm={(reason, extras) => {
            // Story 2.67 — local e observação vão na MESMA escrita da perda,
            // nos três caminhos abaixo. A observação vem sempre do modal
            // (texto ou ''), e o hook grava `null` quando vazia (S9).
            const leadLocation = extras?.leadLocation;
            const lossNote = extras?.lossNote ?? '';

            // Priority:
            // 0. Stay in stage flag (Archive)
            // 1. Pending Stage (if set via click or explicit button)
            // 2. Explicit Lost Stage on Board
            // 3. Stage linked to 'OTHER' lifecycle

            if (dealBoard?.lostStayInStage) {
              moveDeal(deal, deal.status, reason, false, true, leadLocation, lossNote); // explicitLost = true
              setShowLossReasonModal(false);
              setPendingLostStageId(null);
              if (lossReasonOrigin === 'button') onClose();
              return;
            }

            let targetStageId = pendingLostStageId;

            if (!targetStageId && dealBoard?.lostStageId) {
              targetStageId = dealBoard.lostStageId;
            }

            if (!targetStageId) {
              targetStageId =
                dealBoard?.stages.find(s => s.linkedLifecycleStage === 'OTHER')?.id ?? null;
            }

            if (targetStageId) {
              moveDeal(deal, targetStageId, reason, undefined, undefined, leadLocation, lossNote);
            } else {
              // Fallback: just mark as lost without moving
              // ⚠️ Dívida anterior (story 2.66, Riscos): sem await/catch — se falhar, some sem aviso.
              updateDeal(deal.id, {
                isLost: true,
                isWon: false,
                closedAt: new Date().toISOString(),
                lossReason: reason,
                ...(leadLocation && { leadLocation }),
                lossNote: lossNote || null,
              });
            }
            setShowLossReasonModal(false);
            setPendingLostStageId(null);
            // Only close the deal modal if it was triggered via the "PERDIDO" button
            if (lossReasonOrigin === 'button') onClose();
          }}
          dealTitle={deal.title}
          localSugerido={localSugeridoDoCard(deal)}
          localAtual={deal.leadLocation}
        />

        <BriefingDrawer
          dealId={deal.id}
          dealTitle={deal.title}
          isOpen={showBriefingDrawer}
          onClose={() => setShowBriefingDrawer(false)}
        />

        {/* Story 2.27 — as três saídas (X, backdrop, Escape) passam por
            `tentarFechar`, que abre este aviso quando há pendência. */}
        <FecharComPendenciasDialog
          isOpen={avisoPendencia}
          quantidade={camposAlterados.length}
          onSalvarEFechar={async () => {
            // Só fecha se a gravação foi aceita. Fechar mesmo assim jogaria
            // fora o que ela digitou, calado.
            const ok = await salvarCampos();
            setAvisoPendencia(false);
            if (ok) onClose();
          }}
          onDescartarEFechar={() => {
            descartarCampos();
            setAvisoPendencia(false);
            onClose();
          }}
          onContinuarEditando={() => setAvisoPendencia(false)}
        />
    </>
  );

  if (isMobile) {
    return (
      <DealSheet isOpen={isOpen} onClose={tentarFechar} ariaLabel={`Negócio: ${deal.title}`}>
        <div onKeyDown={handleKeyDown}>{inner}</div>
      </DealSheet>
    );
  }

  return (
    // Story 2.28 — o trap do card CEDE enquanto há um diálogo em portal por cima.
    // Motivo: o Radix (`AlertDialog`) traz o próprio confinamento de foco, e dois
    // traps ativos ao mesmo tempo disputam o `focusin` — o de fora puxa o foco de
    // volta para o card e o usuário não consegue percorrer os botões do diálogo
    // pelo teclado. Ceder não afrouxa a acessibilidade: transfere-a para quem está
    // por cima, que é quem deve mandar. Enquanto NÃO há diálogo, o trap é o mesmo
    // de sempre (AC5).
    <FocusTrap active={isOpen && !avisoPendencia && !deleteId} onEscape={tentarFechar}>
      <div
        // Backdrop + positioning wrapper. Clicking outside the panel should close the modal.
        // No desktop, este modal não deve cobrir a sidebar de navegação.
        // Em md+ deslocamos o overlay pela largura da sidebar via `--app-sidebar-width`.
        className="fixed inset-0 md:left-[var(--app-sidebar-width,0px)] z-[9999] flex items-center justify-center bg-slate-900/60 backdrop-blur-sm p-4"
        role="dialog"
        aria-modal="true"
        aria-labelledby={headingId}
        onKeyDown={handleKeyDown}
        onClick={(e) => {
          // Only close when clicking the backdrop, not when clicking inside the panel.
          if (e.target === e.currentTarget) tentarFechar();
        }}
      >
        {inner}
      </div>
    </FocusTrap>
  );
};
