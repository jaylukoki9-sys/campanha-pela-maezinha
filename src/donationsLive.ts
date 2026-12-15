/**
 * ============================================================================
 * SISTEMA DE DOAÇÕES EM TEMPO REAL + PAINEL DE ADMINISTRAÇÃO (pt-AO)
 * ============================================================================
 *
 * COMO ESTÁ LIGADO À BASE DE DADOS (FIREBASE FIRESTORE):
 * 1. A configuração do projecto Firebase está em `/firebase-applet-config.json`
 *    e é inicializada em `/src/firebase.ts` com o `firestoreDatabaseId` dedicado.
 * 2. As regras de segurança estão em `/firestore.rules`:
 *    - Visitantes públicos só conseguem ler doações com `confirmada == true`
 *      e o documento de configuração pública `campanha/estado`.
 *    - Apenas o administrador autenticado com Google (`jaylukoki9@gmail.com`
 *      ou UID listado em `/admins/{uid}`) pode criar, confirmar ou eliminar
 *      doações e ajustar a meta/saldo base.
 * 3. Como usar no dia-a-dia:
 *    - Altere a palavra-passe do painel em `CONFIGURACAO.adminSenha` no
 *      ficheiro `/index.html` (valor inicial: "chipema2026").
 *    - Clique em "Administração" no rodapé da página, introduza a palavra-passe
 *      e entre com a sua conta Google de administrador.
 *    - Ao registar ou confirmar uma doação no painel, todos os visitantes que
 *      estiverem com o site aberto recebem a notificação (toast) em tempo real
 *      e vêem a barra de progresso e o contador subir suavemente sem recarregar.
 */

import {
  onAuthStateChanged,
  signInWithPopup,
  signOut,
  type User,
} from 'firebase/auth';
import {
  addDoc,
  collection,
  deleteDoc,
  doc,
  getDoc,
  limit,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc,
  where,
  type Unsubscribe,
} from 'firebase/firestore';
import { auth, db, googleProvider } from './firebase.ts';
import { handleFirestoreError, OperationType } from './firestoreErrors.ts';

// ---------------------------------------------------------------------------
// TIPOS E CONFIGURAÇÃO GLOBAL VINDAS DO INDEX.HTML
// ---------------------------------------------------------------------------
interface CampanhaConfigHtml {
  META_KZ?: number;
  ARRECADADO_KZ?: number;
  NUMERO_DOADORES?: number;
  adminSenha?: string;
  referenciaMulticaixa?: string;
  ultimasDoacoes?: Array<{
    nome?: string;
    valorKz?: number;
    mensagem?: string;
    ref?: string;
  }>;
}

declare global {
  interface Window {
    CAMPANHA_CONFIG?: CampanhaConfigHtml;
    CAMPANHA_SELECCAO?: {
      valorKz: number | null;
    };
  }
}

export interface DoacaoDoc {
  id: string;
  nome?: string;
  valor: number;
  mensagem?: string;
  referencia?: string;
  confirmada: boolean;
  criadoEmMs: number;
  confirmadaEmMs: number | null;
  criadoPorUid: string;
}

export interface ComprovativoDoc {
  id: string;
  nome?: string;
  valor: number;
  referencia?: string;
  mensagem?: string;
  ficheiroNome: string;
  ficheiroTipo: string;
  ficheiroTamanhoBytes: number;
  estado: 'pendente' | 'confirmado' | 'rejeitado';
  criadoEmMs: number;
}

interface CampanhaEstado {
  metaKz: number;
  baseArrecadadoKz: number;
  baseDoadores: number;
}

interface ToastItem {
  id: string;
  nome?: string;
  valor: number;
  timestampMs: number;
  tempoTexto?: string;
  onMostrar?: () => void;
  onFechar?: () => void;
}

const ADMIN_EMAIL_PRINCIPAL = 'jaylukoki9@gmail.com';
const CHAVE_SESSAO_SENHA = 'maezinha_admin_desbloqueado';
const DURACAO_TOAST_MS = 4000;
const INTERVALO_TOAST_MS = 2000;
const TOTAL_NOTIFICACOES_PROGRAMADAS = 4;
const ATRASO_PRIMEIRA_NOTIFICACAO_MS = 8000;
const INTERVALOS_APOS_ANTERIOR_MS = [25000, 30000, 25000];

// ---------------------------------------------------------------------------
// UTILITÁRIOS DE FORMATAÇÃO (PORTUGUÊS DE ANGOLA)
// ---------------------------------------------------------------------------
function formatarKzEspaco(valor: number): string {
  const numero = Math.max(0, Math.round(Number(valor) || 0));
  return numero.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ' ') + ' Kz';
}

function formatarKzPonto(valor: number): string {
  const numero = Math.max(0, Math.round(Number(valor) || 0));
  return numero.toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.') + ' Kz';
}

/**
 * Privacidade: mostra apenas o primeiro nome e a inicial do último apelido.
 * Ex.: "Maria Sebastião" -> "Maria S." | "" -> "Anónimo"
 */
export function formatarNomePrivado(nomeBruto?: string | null): string {
  const limpo = (nomeBruto ?? '').trim();
  if (!limpo) return 'Anónimo';
  const minusculo = limpo.toLowerCase();
  if (minusculo === 'anónimo' || minusculo === 'anonimo' || minusculo === 'anônimo') {
    return 'Anónimo';
  }
  const partes = limpo.split(/\s+/).filter(Boolean);
  if (partes.length === 0) return 'Anónimo';
  const primeiro = capitalizarPalavra(partes[0]);
  if (partes.length === 1) return primeiro;
  const ultimo = partes[partes.length - 1];
  const inicial = ultimo.charAt(0).toUpperCase();
  return `${primeiro} ${inicial}.`;
}

function capitalizarPalavra(palavra: string): string {
  if (!palavra) return '';
  return palavra.charAt(0).toUpperCase() + palavra.slice(1);
}

export function formatarTempoRelativo(timestampMs: number): string {
  const agora = Date.now();
  const diffSeg = Math.max(0, Math.floor((agora - timestampMs) / 1000));

  if (diffSeg < 45) return 'agora mesmo';
  if (diffSeg < 90) return 'há 1 minuto';
  const mins = Math.floor(diffSeg / 60);
  if (mins < 60) return `há ${mins} minutos`;
  const horas = Math.floor(mins / 60);
  if (horas === 1) return 'há 1 hora';
  if (horas < 24) return `há ${horas} horas`;
  const dias = Math.floor(horas / 24);
  if (dias === 1) return 'há 1 dia';
  return `há ${dias} dias`;
}

function timestampParaMs(valor: unknown): number | null {
  if (valor instanceof Timestamp) {
    return valor.toMillis();
  }
  if (
    typeof valor === 'object' &&
    valor !== null &&
    'toMillis' in valor &&
    typeof (valor as { toMillis: unknown }).toMillis === 'function'
  ) {
    return (valor as { toMillis: () => number }).toMillis();
  }
  return null;
}

function mapearDocDoacao(id: string, data: Record<string, unknown>): DoacaoDoc {
  const criadoEmMs = timestampParaMs(data.criadoEm) ?? Date.now();
  const confirmadaEmMs = timestampParaMs(data.confirmadaEm);
  return {
    id,
    nome: typeof data.nome === 'string' ? data.nome : undefined,
    valor: typeof data.valor === 'number' ? data.valor : Number(data.valor) || 0,
    mensagem: typeof data.mensagem === 'string' ? data.mensagem : undefined,
    referencia: typeof data.referencia === 'string' ? data.referencia : undefined,
    confirmada: Boolean(data.confirmada),
    criadoEmMs,
    confirmadaEmMs,
    criadoPorUid: typeof data.criadoPorUid === 'string' ? data.criadoPorUid : '',
  };
}

function mapearDocComprovativo(id: string, data: Record<string, unknown>): ComprovativoDoc {
  const criadoEmMs = timestampParaMs(data.criadoEm) ?? Date.now();
  const estadoBruto = data.estado;
  const estado: ComprovativoDoc['estado'] =
    estadoBruto === 'confirmado' || estadoBruto === 'rejeitado' ? estadoBruto : 'pendente';

  return {
    id,
    nome: typeof data.nome === 'string' ? data.nome : undefined,
    valor: typeof data.valor === 'number' ? data.valor : Number(data.valor) || 0,
    referencia: typeof data.referencia === 'string' ? data.referencia : undefined,
    mensagem: typeof data.mensagem === 'string' ? data.mensagem : undefined,
    ficheiroNome: typeof data.ficheiroNome === 'string' ? data.ficheiroNome : 'comprovativo',
    ficheiroTipo: typeof data.ficheiroTipo === 'string' ? data.ficheiroTipo : 'application/pdf',
    ficheiroTamanhoBytes:
      typeof data.ficheiroTamanhoBytes === 'number'
        ? data.ficheiroTamanhoBytes
        : Number(data.ficheiroTamanhoBytes) || 0,
    estado,
    criadoEmMs,
  };
}

function formatarTamanhoFicheiro(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1).replace('.', ',')} MB`;
}

const TIPOS_MIME_PERMITIDOS = new Set([
  'application/pdf',
  'image/jpeg',
  'image/png',
  'image/webp',
]);

function resolverTipoMimePermitido(file: File): string | null {
  const tipo = file.type.trim().toLowerCase();
  if (TIPOS_MIME_PERMITIDOS.has(tipo)) return tipo;
  if (tipo === 'image/jpg') return 'image/jpeg';

  const nome = file.name.trim().toLowerCase();
  if (nome.endsWith('.pdf')) return 'application/pdf';
  if (nome.endsWith('.jpg') || nome.endsWith('.jpeg')) return 'image/jpeg';
  if (nome.endsWith('.png')) return 'image/png';
  if (nome.endsWith('.webp')) return 'image/webp';
  return null;
}

// ---------------------------------------------------------------------------
// ESTADO GLOBAL DA CAMPANHA & ANIMAÇÃO SINCRONIZADA DA META
// ---------------------------------------------------------------------------
function obterDefaultsHtml(): CampanhaEstado {
  const cfg = window.CAMPANHA_CONFIG ?? {};
  return {
    metaKz: Math.max(1000, Number(cfg.META_KZ) || 800000),
    baseArrecadadoKz: Math.max(0, Number(cfg.ARRECADADO_KZ) || 472000),
    baseDoadores: Math.max(0, Number(cfg.NUMERO_DOADORES) || 33),
  };
}

let estadoBase: CampanhaEstado = obterDefaultsHtml();
let doacoesConfirmadas: DoacaoDoc[] = [];
let doacoesAdminTodas: DoacaoDoc[] = [];
let comprovativosAdmin: ComprovativoDoc[] = [];

// Totais efectivamente visíveis (incrementados em sincronia com a fila de toasts
// quando chegam novas doações em tempo real ou notificações automáticas)
let valorFirestoreVisivelKz = 0;
let doadoresFirestoreVisiveis = 0;
let valorSimuladoVisivelKz = 0;
let doadoresSimuladosVisiveis = 0;

let arrecadadoAnimadoAtual = estadoBase.baseArrecadadoKz;
let doadoresAnimadoAtual = estadoBase.baseDoadores;
let animacaoFrameId: number | null = null;

function aplicarValoresMetaNoDom(arrecadado: number, doadores: number, meta: number): void {
  const metaSegura = Math.max(1, meta);
  const arrecadadoSeguro = Math.max(0, arrecadado);
  const doadoresInt = Math.max(0, Math.round(doadores));
  const arrecadadoInt = Math.round(arrecadadoSeguro);

  const percentagemExacta = Math.min(100, (arrecadadoInt / metaSegura) * 100);
  const percentagemArred = Number(((arrecadadoInt / metaSegura) * 100).toFixed(1));
  const percentagemTexto =
    (Number.isInteger(percentagemArred)
      ? String(percentagemArred)
      : percentagemArred.toFixed(1).replace('.', ',')) + '%';

  const faltam = Math.max(0, metaSegura - arrecadadoInt);
  const textoDoadores =
    doadoresInt === 1 ? '1 pessoa já doou' : `${doadoresInt} pessoas já doaram`;

  const setText = (id: string, texto: string): void => {
    const el = document.getElementById(id);
    if (el) el.textContent = texto;
  };

  setText('chip-numero-doadores', textoDoadores);
  setText('titulo-meta-central', `A Meta: ${formatarKzPonto(metaSegura)}`);
  setText('sub-arrecadado-central', formatarKzEspaco(arrecadadoInt));
  setText('progresso-percentagem', percentagemTexto);
  setText('progresso-arrecadado', formatarKzEspaco(arrecadadoInt));
  setText('legenda-doadores', textoDoadores);
  setText('legenda-meta', `Meta: ${formatarKzPonto(metaSegura)}`);
  setText('contador-discreto-doadores', textoDoadores);
  setText('card-arrecadado', formatarKzEspaco(arrecadadoInt));
  setText('card-arrecadado-sub', `Já alcançado ${percentagemTexto} da meta`);
  setText('card-faltam', formatarKzEspaco(faltam));
  setText('card-meta', formatarKzEspaco(metaSegura));
  setText('barra-texto-interno', percentagemTexto);

  const barraAcessivel = document.getElementById('barra-acessivel');
  const barraPreenchimento = document.getElementById('barra-preenchimento');
  const proporcao = String(percentagemExacta / 100);

  if (barraAcessivel) {
    barraAcessivel.setAttribute('aria-valuenow', String(Math.round(percentagemExacta)));
    barraAcessivel.dataset.proporcao = proporcao;
  }

  if (barraPreenchimento) {
    // Se o cartão de progresso já tiver sido revelado no scroll, actualiza logo a barra
    const cartaoProgresso = barraPreenchimento.closest('.revelar');
    if (!cartaoProgresso || cartaoProgresso.classList.contains('visivel')) {
      barraPreenchimento.style.transform = `scaleX(${proporcao})`;
    }
  }
}

function animarMetaPara(destinoArrecadado: number, destinoDoadores: number, meta: number): void {
  if (animacaoFrameId !== null) {
    cancelAnimationFrame(animacaoFrameId);
    animacaoFrameId = null;
  }

  const inicioArrecadado = arrecadadoAnimadoAtual;
  const inicioDoadores = doadoresAnimadoAtual;

  if (
    Math.round(inicioArrecadado) === Math.round(destinoArrecadado) &&
    Math.round(inicioDoadores) === Math.round(destinoDoadores)
  ) {
    arrecadadoAnimadoAtual = destinoArrecadado;
    doadoresAnimadoAtual = destinoDoadores;
    aplicarValoresMetaNoDom(destinoArrecadado, destinoDoadores, meta);
    return;
  }

  const prefereMenosMovimento = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (prefereMenosMovimento) {
    arrecadadoAnimadoAtual = destinoArrecadado;
    doadoresAnimadoAtual = destinoDoadores;
    aplicarValoresMetaNoDom(destinoArrecadado, destinoDoadores, meta);
    return;
  }

  const duracaoMs = 950;
  const inicioTempo = performance.now();

  const passo = (agora: number): void => {
    const progressoLinear = Math.min(1, (agora - inicioTempo) / duracaoMs);
    const suavizado = 1 - Math.pow(1 - progressoLinear, 3);

    arrecadadoAnimadoAtual =
      inicioArrecadado + (destinoArrecadado - inicioArrecadado) * suavizado;
    doadoresAnimadoAtual = inicioDoadores + (destinoDoadores - inicioDoadores) * suavizado;

    aplicarValoresMetaNoDom(arrecadadoAnimadoAtual, doadoresAnimadoAtual, meta);

    if (progressoLinear < 1) {
      animacaoFrameId = requestAnimationFrame(passo);
    } else {
      arrecadadoAnimadoAtual = destinoArrecadado;
      doadoresAnimadoAtual = destinoDoadores;
      animacaoFrameId = null;
      aplicarValoresMetaNoDom(destinoArrecadado, destinoDoadores, meta);
    }
  };

  animacaoFrameId = requestAnimationFrame(passo);
}

function obterTotalArrecadadoVisivel(): number {
  return estadoBase.baseArrecadadoKz + valorFirestoreVisivelKz + valorSimuladoVisivelKz;
}

function obterTotalDoadoresVisivel(): number {
  return estadoBase.baseDoadores + doadoresFirestoreVisiveis + doadoresSimuladosVisiveis;
}

function sincronizarMetaComFirestore(usarAnimacao: boolean): void {
  const somaFirestore = doacoesConfirmadas.reduce((acc, item) => acc + item.valor, 0);
  valorFirestoreVisivelKz = somaFirestore;
  doadoresFirestoreVisiveis = doacoesConfirmadas.length;

  const totalArrecadado = obterTotalArrecadadoVisivel();
  const totalDoadores = obterTotalDoadoresVisivel();

  if (usarAnimacao) {
    animarMetaPara(totalArrecadado, totalDoadores, estadoBase.metaKz);
  } else {
    arrecadadoAnimadoAtual = totalArrecadado;
    doadoresAnimadoAtual = totalDoadores;
    aplicarValoresMetaNoDom(totalArrecadado, totalDoadores, estadoBase.metaKz);
  }
}

// ---------------------------------------------------------------------------
// FILA DE NOTIFICAÇÕES (TOASTS NO CANTO INFERIOR ESQUERDO / SEM TAPAR BOTÃO)
// ---------------------------------------------------------------------------
const filaToasts: ToastItem[] = [];
let toastAtivo = false;
let aguardandoIntervalo = false;
let timerExibicaoId: number | null = null;
let timerIntervaloId: number | null = null;
let timerInicialToastsId: number | null = null;

function enfileirarToast(item: ToastItem): void {
  // Evita duplicar a mesma doação na fila caso haja snapshots seguidos
  if (filaToasts.some((t) => t.id === item.id)) return;
  filaToasts.push(item);
  processarFilaToasts();
}

let audioCtxNotificacao: AudioContext | null = null;
let audioDesbloqueioConfigurado = false;

function obterAudioContext(): AudioContext | null {
  try {
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext })
        .webkitAudioContext;
    if (!AudioCtx) return null;
    if (!audioCtxNotificacao || audioCtxNotificacao.state === 'closed') {
      audioCtxNotificacao = new AudioCtx();
    }
    return audioCtxNotificacao;
  } catch {
    return null;
  }
}

function desbloquearAudioNotificacoes(): void {
  if (audioDesbloqueioConfigurado) return;
  audioDesbloqueioConfigurado = true;

  const tentarDesbloquear = (): void => {
    const ctx = obterAudioContext();
    if (!ctx) return;
    const limparListeners = (): void => {
      if (ctx.state === 'running') {
        window.removeEventListener('pointerdown', tentarDesbloquear);
        window.removeEventListener('touchstart', tentarDesbloquear);
        window.removeEventListener('keydown', tentarDesbloquear);
      }
    };
    if (ctx.state === 'running') {
      limparListeners();
    } else if (ctx.state === 'suspended') {
      void ctx.resume().then(limparListeners).catch(() => {});
    }
  };

  window.addEventListener('pointerdown', tentarDesbloquear, { passive: true });
  window.addEventListener('touchstart', tentarDesbloquear, { passive: true });
  window.addEventListener('keydown', tentarDesbloquear, { passive: true });
}

function agendarNotasPositivas(ctx: AudioContext): void {
  const agora = ctx.currentTime;
  const notas: Array<{ freq: number; inicio: number; duracao: number; ganho: number }> = [
    { freq: 523.25, inicio: 0.0, duracao: 0.28, ganho: 0.065 }, // Dó5
    { freq: 659.25, inicio: 0.085, duracao: 0.32, ganho: 0.075 }, // Mi5
    { freq: 783.99, inicio: 0.17, duracao: 0.42, ganho: 0.085 }, // Sol5
    { freq: 1046.5, inicio: 0.24, duracao: 0.48, ganho: 0.055 }, // Dó6 suave
  ];

  notas.forEach((nota) => {
    const osc = ctx.createOscillator();
    const env = ctx.createGain();

    osc.type = 'sine';
    osc.frequency.setValueAtTime(nota.freq, agora + nota.inicio);

    const t0 = agora + nota.inicio;
    env.gain.setValueAtTime(0.0001, t0);
    env.gain.linearRampToValueAtTime(nota.ganho, t0 + 0.015);
    env.gain.exponentialRampToValueAtTime(0.0001, t0 + nota.duracao);

    osc.connect(env);
    env.connect(ctx.destination);

    osc.start(t0);
    osc.stop(t0 + nota.duracao + 0.02);
  });
}

function tocarSomPositivoNotificacao(): void {
  if (document.hidden) return;
  try {
    const ctx = obterAudioContext();
    if (!ctx) return;

    if (ctx.state === 'running') {
      agendarNotasPositivas(ctx);
      return;
    }

    if (ctx.state === 'suspended') {
      void ctx
        .resume()
        .then(() => {
          if (ctx.state === 'running' && !document.hidden) {
            agendarNotasPositivas(ctx);
          }
        })
        .catch(() => {});
    }
  } catch {
    // Ignora silenciosamente se o navegador bloquear áudio automático
  }
}

function processarFilaToasts(): void {
  if (toastAtivo || aguardandoIntervalo || filaToasts.length === 0) return;

  const container = document.getElementById('toast-doacoes-wrap');
  if (!container) return;

  const proximo = filaToasts.shift();
  if (!proximo) return;

  toastAtivo = true;

  // Sincroniza o contador animado e a barra de progresso no exacto momento da notificação
  proximo.onMostrar?.();
  tocarSomPositivoNotificacao();

  const card = document.createElement('div');
  card.className = 'toast-doacao';
  card.setAttribute('role', 'status');
  card.setAttribute('aria-live', 'polite');

  const iconeWrap = document.createElement('span');
  iconeWrap.className = 'toast-coracao';
  iconeWrap.setAttribute('aria-hidden', 'true');
  iconeWrap.textContent = '❤️';

  const conteudo = document.createElement('div');
  conteudo.className = 'toast-conteudo';

  const linha = document.createElement('p');
  linha.className = 'toast-texto';

  const nomeStrong = document.createElement('strong');
  nomeStrong.textContent = formatarNomePrivado(proximo.nome);

  const textoMeio = document.createTextNode(' acabou de doar ');

  const valorStrong = document.createElement('strong');
  valorStrong.className = 'toast-valor tabular';
  valorStrong.textContent = formatarKzPonto(proximo.valor);

  const textoTraco = document.createTextNode(' — ');

  const tempoSpan = document.createElement('span');
  tempoSpan.className = 'toast-tempo';
  tempoSpan.textContent =
    proximo.tempoTexto ?? formatarTempoRelativo(proximo.timestampMs);

  linha.append(nomeStrong, textoMeio, valorStrong, textoTraco, tempoSpan);
  conteudo.appendChild(linha);

  const btnFechar = document.createElement('button');
  btnFechar.type = 'button';
  btnFechar.className = 'toast-fechar';
  btnFechar.setAttribute('aria-label', 'Fechar notificação');
  btnFechar.textContent = '×';

  card.append(iconeWrap, conteudo, btnFechar);
  container.replaceChildren(card);

  // Força reflow para disparar transição suave de entrada (slide + fade)
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      card.classList.add('visivel');
    });
  });

  let jaFechou = false;
  const encerrarToast = (): void => {
    if (jaFechou) return;
    jaFechou = true;

    if (timerExibicaoId !== null) {
      window.clearTimeout(timerExibicaoId);
      timerExibicaoId = null;
    }

    card.classList.remove('visivel');
    card.classList.add('saindo');

    window.setTimeout(() => {
      if (card.parentElement === container) {
        card.remove();
      }
      toastAtivo = false;
      proximo.onFechar?.();

      if (filaToasts.length > 0) {
        aguardandoIntervalo = true;
        timerIntervaloId = window.setTimeout(() => {
          aguardandoIntervalo = false;
          timerIntervaloId = null;
          processarFilaToasts();
        }, INTERVALO_TOAST_MS);
      }
    }, 320);
  };

  btnFechar.addEventListener('click', encerrarToast);

  timerExibicaoId = window.setTimeout(encerrarToast, DURACAO_TOAST_MS);
}

// ---------------------------------------------------------------------------
// LISTENERS EM TEMPO REAL (FIRESTORE onSnapshot)
// ---------------------------------------------------------------------------
let unsubPublicDoacoes: Unsubscribe | null = null;
let unsubEstadoCampanha: Unsubscribe | null = null;
let unsubAdminDoacoes: Unsubscribe | null = null;
let unsubAdminComprovativos: Unsubscribe | null = null;
let unsubAuth: Unsubscribe | null = null;

let cargaInicialConcluida = false;
const idsJaConhecidosConfirmados = new Set<string>();
let sequenciaProgramadaIniciada = false;
let timerSimulacaoProximaId: number | null = null;
let inicioSessaoMs = Date.now();

interface DoacaoProgramada {
  id: string;
  nome: string;
  valor: number;
  timestampMs?: number;
  tempoTexto?: string;
  incrementarMetaAoMostrar: boolean;
}

const DOACOES_PROGRAMADAS_PADRAO: Array<{ nome: string; valor: number }> = [
  { nome: 'Paulo Kapata', valor: 10000 },
  { nome: 'Teresa Ngunza', valor: 5000 },
  { nome: 'Anónimo', valor: 15000 },
  { nome: 'Domingos Francisco', valor: 10000 },
];

function montarQuatroNotificacoesIniciais(reais: DoacaoDoc[]): DoacaoProgramada[] {
  const resultado: DoacaoProgramada[] = [];

  for (const d of reais.slice(0, TOTAL_NOTIFICACOES_PROGRAMADAS)) {
    resultado.push({
      id: `init_${d.id}`,
      nome: d.nome ?? 'Anónimo',
      valor: d.valor,
      timestampMs: d.confirmadaEmMs ?? d.criadoEmMs,
      incrementarMetaAoMostrar: false,
    });
  }

  let idxPadrao = 0;
  while (
    resultado.length < TOTAL_NOTIFICACOES_PROGRAMADAS &&
    idxPadrao < DOACOES_PROGRAMADAS_PADRAO.length
  ) {
    const item = DOACOES_PROGRAMADAS_PADRAO[idxPadrao];
    resultado.push({
      id: `sim_prog_${idxPadrao}`,
      nome: item.nome,
      valor: item.valor,
      tempoTexto: 'agora mesmo',
      incrementarMetaAoMostrar: true,
    });
    idxPadrao += 1;
  }

  return resultado;
}

function executarPassoNotificacaoProgramada(
  lista: DoacaoProgramada[],
  indice: number,
  atrasoMs: number,
): void {
  if (indice >= lista.length) return;

  if (timerSimulacaoProximaId !== null) {
    window.clearTimeout(timerSimulacaoProximaId);
  }

  timerSimulacaoProximaId = window.setTimeout(() => {
    timerSimulacaoProximaId = null;

    if (document.hidden) {
      executarPassoNotificacaoProgramada(lista, indice, 2000);
      return;
    }

    const item = lista[indice];
    const limiteSeguro = Math.floor(estadoBase.metaKz * 0.96);

    enfileirarToast({
      id: item.id,
      nome: item.nome,
      valor: item.valor,
      timestampMs: item.timestampMs ?? Date.now(),
      tempoTexto: item.tempoTexto,
      onMostrar: () => {
        if (
          item.incrementarMetaAoMostrar &&
          obterTotalArrecadadoVisivel() + item.valor <= limiteSeguro
        ) {
          valorSimuladoVisivelKz += item.valor;
          doadoresSimuladosVisiveis += 1;
          animarMetaPara(
            obterTotalArrecadadoVisivel(),
            obterTotalDoadoresVisivel(),
            estadoBase.metaKz,
          );
        }
      },
      onFechar: () => {
        const proximoIndice = indice + 1;
        if (proximoIndice < lista.length) {
          const proximoIntervaloMs =
            INTERVALOS_APOS_ANTERIOR_MS[indice] ?? 25000;
          executarPassoNotificacaoProgramada(
            lista,
            proximoIndice,
            proximoIntervaloMs,
          );
        }
      },
    });
  }, Math.max(0, atrasoMs));
}

function iniciarSequenciaQuatroNotificacoes(reais: DoacaoDoc[]): void {
  if (sequenciaProgramadaIniciada) return;
  sequenciaProgramadaIniciada = true;

  if (timerInicialToastsId !== null) {
    window.clearTimeout(timerInicialToastsId);
    timerInicialToastsId = null;
  }

  const quatroNotificacoes = montarQuatroNotificacoesIniciais(reais);
  const decorridoMs = Date.now() - inicioSessaoMs;
  const atrasoRestantePrimeiraMs = Math.max(
    400,
    ATRASO_PRIMEIRA_NOTIFICACAO_MS - decorridoMs,
  );

  executarPassoNotificacaoProgramada(
    quatroNotificacoes,
    0,
    atrasoRestantePrimeiraMs,
  );
}

function iniciarNotificacoesAutomaticas(): void {
  inicioSessaoMs = Date.now();

  if (timerInicialToastsId !== null) {
    window.clearTimeout(timerInicialToastsId);
    timerInicialToastsId = null;
  }

  // Fallback caso o Firestore demore ou esteja offline ao carregar a página
  timerInicialToastsId = window.setTimeout(() => {
    timerInicialToastsId = null;
    if (!sequenciaProgramadaIniciada) {
      iniciarSequenciaQuatroNotificacoes(doacoesConfirmadas);
    }
  }, 2500);
}

function iniciarListenersPublicos(): void {
  // Inicia contagem para a primeira notificação aparecer dentro dos primeiros 12s
  iniciarNotificacoesAutomaticas();

  // 1. Listener da configuração/base da campanha (`campanha/estado`)
  const refEstado = doc(db, 'campanha', 'estado');
  unsubEstadoCampanha = onSnapshot(
    refEstado,
    (snap) => {
      if (snap.exists()) {
        const dados = snap.data();
        estadoBase = {
          metaKz: Math.max(1000, Number(dados.metaKz) || obterDefaultsHtml().metaKz),
          baseArrecadadoKz: Math.max(0, Number(dados.baseArrecadadoKz) || 0),
          baseDoadores: Math.max(0, Number(dados.baseDoadores) || 0),
        };
      } else {
        estadoBase = obterDefaultsHtml();
      }

      if (cargaInicialConcluida) {
        animarMetaPara(
          obterTotalArrecadadoVisivel(),
          obterTotalDoadoresVisivel(),
          estadoBase.metaKz,
        );
      } else {
        sincronizarMetaComFirestore(false);
      }
      preencherFormularioBaseAdmin();
    },
    (erro) => {
      handleFirestoreError(erro, OperationType.GET, 'campanha/estado');
    },
  );

  // 2. Listener de doações reais confirmadas (sem orderBy composto para evitar índice manual)
  const qConfirmadas = query(
    collection(db, 'doacoes'),
    where('confirmada', '==', true),
    limit(100),
  );

  unsubPublicDoacoes = onSnapshot(
    qConfirmadas,
    (snapshot) => {
      const lista = snapshot.docs
        .map((d) => mapearDocDoacao(d.id, d.data() as Record<string, unknown>))
        .sort(
          (a, b) =>
            (b.confirmadaEmMs ?? b.criadoEmMs) - (a.confirmadaEmMs ?? a.criadoEmMs),
        );

      doacoesConfirmadas = lista;

      if (!cargaInicialConcluida) {
        cargaInicialConcluida = true;
        lista.forEach((d) => idsJaConhecidosConfirmados.add(d.id));

        // Actualiza a meta com o total real actual do Firestore
        sincronizarMetaComFirestore(true);

        if (!sequenciaProgramadaIniciada) {
          iniciarSequenciaQuatroNotificacoes(lista);
        }
        return;
      }

      // Detecta doações novas confirmadas (ou pendentes que acabaram de ser confirmadas)
      const novas = lista.filter((d) => !idsJaConhecidosConfirmados.has(d.id));

      if (novas.length === 0) {
        // Caso uma doação tenha sido editada ou removida no painel, resincroniza
        sincronizarMetaComFirestore(true);
        return;
      }

      // Ordena as novas da mais antiga para a mais recente para entrar em fila
      const novasCronologicas = [...novas].sort(
        (a, b) => (a.confirmadaEmMs ?? a.criadoEmMs) - (b.confirmadaEmMs ?? b.criadoEmMs),
      );

      novasCronologicas.forEach((nova) => {
        idsJaConhecidosConfirmados.add(nova.id);
        enfileirarToast({
          id: `live_${nova.id}`,
          nome: nova.nome,
          valor: nova.valor,
          timestampMs: nova.confirmadaEmMs ?? nova.criadoEmMs,
          onMostrar: () => {
            valorFirestoreVisivelKz += nova.valor;
            doadoresFirestoreVisiveis += 1;
            animarMetaPara(
              obterTotalArrecadadoVisivel(),
              obterTotalDoadoresVisivel(),
              estadoBase.metaKz,
            );
          },
        });
      });
    },
    (erro) => {
      handleFirestoreError(erro, OperationType.LIST, 'doacoes');
    },
  );
}

// ---------------------------------------------------------------------------
// PAINEL SIMPLES DE ADMINISTRAÇÃO (PALAVRA-PASSE + GOOGLE AUTH)
// ---------------------------------------------------------------------------
let usuarioActual: User | null = null;
let usuarioEhAdminVerificado = false;
let senhaDesbloqueada = sessionStorage.getItem(CHAVE_SESSAO_SENHA) === '1';
let idConfirmarExclusao: string | null = null;
let idConfirmarExclusaoComp: string | null = null;

async function verificarPermissaoAdmin(user: User | null): Promise<boolean> {
  if (!user || !user.emailVerified) return false;
  if (user.email?.toLowerCase() === ADMIN_EMAIL_PRINCIPAL) return true;
  try {
    const snap = await getDoc(doc(db, 'admins', user.uid));
    return snap.exists();
  } catch {
    return false;
  }
}

function pararListenerAdmin(): void {
  if (unsubAdminDoacoes) {
    unsubAdminDoacoes();
    unsubAdminDoacoes = null;
  }
  if (unsubAdminComprovativos) {
    unsubAdminComprovativos();
    unsubAdminComprovativos = null;
  }
  doacoesAdminTodas = [];
  comprovativosAdmin = [];
}

function iniciarListenerAdminSeAutorizado(): void {
  if (!senhaDesbloqueada || !usuarioEhAdminVerificado) {
    pararListenerAdmin();
    return;
  }

  if (!unsubAdminDoacoes) {
    const qTodas = query(collection(db, 'doacoes'), limit(100));
    unsubAdminDoacoes = onSnapshot(
      qTodas,
      (snapshot) => {
        doacoesAdminTodas = snapshot.docs
          .map((d) => mapearDocDoacao(d.id, d.data() as Record<string, unknown>))
          .sort((a, b) => {
            // Mostra pendentes primeiro para facilitar a confirmação rápida
            if (a.confirmada !== b.confirmada) return a.confirmada ? 1 : -1;
            return (b.confirmadaEmMs ?? b.criadoEmMs) - (a.confirmadaEmMs ?? a.criadoEmMs);
          });
        renderizarListaAdmin();
      },
      (erro) => {
        handleFirestoreError(erro, OperationType.LIST, 'doacoes (admin)');
      },
    );
  }

  if (!unsubAdminComprovativos) {
    const qComprovativos = query(collection(db, 'comprovativos'), limit(100));
    unsubAdminComprovativos = onSnapshot(
      qComprovativos,
      (snapshot) => {
        comprovativosAdmin = snapshot.docs
          .map((d) => mapearDocComprovativo(d.id, d.data() as Record<string, unknown>))
          .sort((a, b) => {
            if (a.estado !== b.estado) {
              if (a.estado === 'pendente') return -1;
              if (b.estado === 'pendente') return 1;
            }
            return b.criadoEmMs - a.criadoEmMs;
          });
        renderizarComprovativosAdmin();
      },
      (erro) => {
        handleFirestoreError(erro, OperationType.LIST, 'comprovativos (admin)');
      },
    );
  }
}

function definirFeedbackAdmin(texto: string, tipo: 'sucesso' | 'erro' | ''): void {
  const el = document.getElementById('admin-feedback');
  if (!el) return;
  el.textContent = texto;
  el.className = 'admin-feedback';
  if (tipo) el.classList.add(tipo);
}

function preencherFormularioBaseAdmin(): void {
  const inputMeta = document.getElementById('admin-base-meta') as HTMLInputElement | null;
  const inputArrecadado = document.getElementById(
    'admin-base-arrecadado',
  ) as HTMLInputElement | null;
  const inputDoadores = document.getElementById(
    'admin-base-doadores',
  ) as HTMLInputElement | null;

  if (inputMeta) inputMeta.value = String(estadoBase.metaKz);
  if (inputArrecadado) inputArrecadado.value = String(estadoBase.baseArrecadadoKz);
  if (inputDoadores) inputDoadores.value = String(estadoBase.baseDoadores);
}

function actualizarVistaAdmin(): void {
  const passoSenha = document.getElementById('admin-passo-senha');
  const passoGoogle = document.getElementById('admin-passo-google');
  const areaTrabalho = document.getElementById('admin-area-trabalho');
  const contaEmail = document.getElementById('admin-conta-email');
  const avisoConta = document.getElementById('admin-aviso-conta');

  if (!passoSenha || !passoGoogle || !areaTrabalho) return;

  if (!senhaDesbloqueada) {
    passoSenha.hidden = false;
    passoGoogle.hidden = true;
    areaTrabalho.hidden = true;
    return;
  }

  passoSenha.hidden = true;

  if (!usuarioEhAdminVerificado) {
    passoGoogle.hidden = false;
    areaTrabalho.hidden = true;
    if (avisoConta) {
      if (usuarioActual && !usuarioEhAdminVerificado) {
        avisoConta.textContent = `A conta "${usuarioActual.email ?? 'sem e-mail'}" não tem permissão de administrador. Entre com ${ADMIN_EMAIL_PRINCIPAL}.`;
        avisoConta.hidden = false;
      } else {
        avisoConta.hidden = true;
      }
    }
    return;
  }

  passoGoogle.hidden = true;
  areaTrabalho.hidden = false;
  if (contaEmail && usuarioActual?.email) {
    contaEmail.textContent = usuarioActual.email;
  }
  preencherFormularioBaseAdmin();
  iniciarListenerAdminSeAutorizado();
}

function renderizarListaAdmin(): void {
  const lista = document.getElementById('admin-lista-doacoes');
  const boxImportar = document.getElementById('admin-importar-mural-box');
  if (boxImportar) {
    boxImportar.hidden = doacoesAdminTodas.length > 0;
  }
  if (!lista) return;

  lista.innerHTML = '';

  if (doacoesAdminTodas.length === 0) {
    const vazio = document.createElement('p');
    vazio.className = 'admin-vazio';
    vazio.textContent = 'Ainda não existem doações registadas na base de dados.';
    lista.appendChild(vazio);
    return;
  }

  doacoesAdminTodas.forEach((d) => {
    const item = document.createElement('div');
    item.className = 'admin-doacao-item';

    const info = document.createElement('div');
    info.className = 'admin-doacao-info';

    const linhaTitulo = document.createElement('div');
    linhaTitulo.className = 'admin-doacao-linha';

    const nomeEl = document.createElement('strong');
    nomeEl.textContent = d.nome?.trim() || 'Anónimo';

    const valorEl = document.createElement('span');
    valorEl.className = 'admin-doacao-valor tabular';
    valorEl.textContent = formatarKzPonto(d.valor);

    const estadoBadge = document.createElement('span');
    estadoBadge.className = d.confirmada ? 'admin-estado confirmado' : 'admin-estado pendente';
    estadoBadge.textContent = d.confirmada ? 'Confirmada' : 'Pendente';

    linhaTitulo.append(nomeEl, valorEl, estadoBadge);

    const metaEl = document.createElement('div');
    metaEl.className = 'admin-doacao-meta';
    const tempo = formatarTempoRelativo(d.confirmadaEmMs ?? d.criadoEmMs);
    const refPart = d.referencia ? ` · Ref: ${d.referencia}` : '';
    metaEl.textContent = `Visível como "${formatarNomePrivado(d.nome)}" · ${tempo}${refPart}`;

    info.append(linhaTitulo, metaEl);

    if (d.mensagem) {
      const msgEl = document.createElement('p');
      msgEl.className = 'admin-doacao-msg';
      msgEl.textContent = `“${d.mensagem}”`;
      info.appendChild(msgEl);
    }

    const accoes = document.createElement('div');
    accoes.className = 'admin-doacao-accoes';

    if (!d.confirmada) {
      const btnConfirmar = document.createElement('button');
      btnConfirmar.type = 'button';
      btnConfirmar.className = 'btn-admin-confirmar';
      btnConfirmar.textContent = 'Confirmar e notificar';
      btnConfirmar.addEventListener('click', () => {
        void confirmarDoacaoAdmin(d.id);
      });
      accoes.appendChild(btnConfirmar);
    }

    if (idConfirmarExclusao === d.id) {
      const btnSim = document.createElement('button');
      btnSim.type = 'button';
      btnSim.className = 'btn-admin-apagar-confirmar';
      btnSim.textContent = 'Confirmar?';
      btnSim.addEventListener('click', () => {
        void eliminarDoacaoAdmin(d.id);
      });

      const btnNao = document.createElement('button');
      btnNao.type = 'button';
      btnNao.className = 'btn-admin-cancelar';
      btnNao.textContent = 'Cancelar';
      btnNao.addEventListener('click', () => {
        idConfirmarExclusao = null;
        renderizarListaAdmin();
      });

      accoes.append(btnSim, btnNao);
    } else {
      const btnApagar = document.createElement('button');
      btnApagar.type = 'button';
      btnApagar.className = 'btn-admin-apagar';
      btnApagar.textContent = 'Eliminar';
      btnApagar.addEventListener('click', () => {
        idConfirmarExclusao = d.id;
        renderizarListaAdmin();
      });
      accoes.appendChild(btnApagar);
    }

    item.append(info, accoes);
    lista.appendChild(item);
  });
}

async function confirmarDoacaoAdmin(id: string): Promise<void> {
  try {
    definirFeedbackAdmin('A confirmar doação...', '');
    await updateDoc(doc(db, 'doacoes', id), {
      confirmada: true,
      confirmadaEm: serverTimestamp(),
      atualizadoEm: serverTimestamp(),
    });
    definirFeedbackAdmin(
      'Doação confirmada! A notificação foi enviada em tempo real aos visitantes.',
      'sucesso',
    );
  } catch (erro) {
    definirFeedbackAdmin('Não foi possível confirmar a doação.', 'erro');
    handleFirestoreError(erro, OperationType.UPDATE, `doacoes/${id}`);
  }
}

async function eliminarDoacaoAdmin(id: string): Promise<void> {
  try {
    definirFeedbackAdmin('A eliminar registo...', '');
    await deleteDoc(doc(db, 'doacoes', id));
    idConfirmarExclusao = null;
    definirFeedbackAdmin('Registo eliminado com sucesso.', 'sucesso');
  } catch (erro) {
    definirFeedbackAdmin('Erro ao eliminar o registo.', 'erro');
    handleFirestoreError(erro, OperationType.DELETE, `doacoes/${id}`);
  }
}

function renderizarComprovativosAdmin(): void {
  const lista = document.getElementById('admin-lista-comprovativos');
  if (!lista) return;

  lista.innerHTML = '';

  if (comprovativosAdmin.length === 0) {
    const vazio = document.createElement('p');
    vazio.className = 'admin-vazio';
    vazio.textContent = 'Ainda não existem comprovativos carregados pelo formulário do site.';
    lista.appendChild(vazio);
    return;
  }

  comprovativosAdmin.forEach((c) => {
    const item = document.createElement('div');
    item.className = 'admin-doacao-item';

    const info = document.createElement('div');
    info.className = 'admin-doacao-info';

    const linhaTitulo = document.createElement('div');
    linhaTitulo.className = 'admin-doacao-linha';

    const nomeEl = document.createElement('strong');
    nomeEl.textContent = c.nome?.trim() || 'Anónimo';

    const valorEl = document.createElement('span');
    valorEl.className = 'admin-doacao-valor tabular';
    valorEl.textContent = formatarKzPonto(c.valor);

    const estadoBadge = document.createElement('span');
    estadoBadge.className = `admin-estado ${c.estado}`;
    estadoBadge.textContent =
      c.estado === 'confirmado'
        ? 'Confirmado'
        : c.estado === 'rejeitado'
          ? 'Rejeitado'
          : 'Pendente';

    linhaTitulo.append(nomeEl, valorEl, estadoBadge);

    const metaEl = document.createElement('div');
    metaEl.className = 'admin-doacao-meta';
    const tempo = formatarTempoRelativo(c.criadoEmMs);
    const refPart = c.referencia ? ` · Ref: ${c.referencia}` : '';
    metaEl.textContent = `Ficheiro: ${c.ficheiroNome} (${formatarTamanhoFicheiro(c.ficheiroTamanhoBytes)}) · ${tempo}${refPart}`;

    info.append(linhaTitulo, metaEl);

    if (c.mensagem) {
      const msgEl = document.createElement('p');
      msgEl.className = 'admin-doacao-msg';
      msgEl.textContent = `“${c.mensagem}”`;
      info.appendChild(msgEl);
    }

    const accoes = document.createElement('div');
    accoes.className = 'admin-doacao-accoes';

    if (c.estado === 'pendente') {
      const btnConfirmar = document.createElement('button');
      btnConfirmar.type = 'button';
      btnConfirmar.className = 'btn-admin-confirmar';
      btnConfirmar.textContent = 'Confirmar e publicar doação';
      btnConfirmar.addEventListener('click', () => {
        void confirmarComprovativoAdmin(c);
      });

      const btnRejeitar = document.createElement('button');
      btnRejeitar.type = 'button';
      btnRejeitar.className = 'btn-admin-cancelar';
      btnRejeitar.textContent = 'Rejeitar';
      btnRejeitar.addEventListener('click', () => {
        void rejeitarComprovativoAdmin(c.id);
      });

      accoes.append(btnConfirmar, btnRejeitar);
    }

    if (idConfirmarExclusaoComp === c.id) {
      const btnSim = document.createElement('button');
      btnSim.type = 'button';
      btnSim.className = 'btn-admin-apagar-confirmar';
      btnSim.textContent = 'Confirmar?';
      btnSim.addEventListener('click', () => {
        void eliminarComprovativoAdmin(c.id);
      });

      const btnNao = document.createElement('button');
      btnNao.type = 'button';
      btnNao.className = 'btn-admin-cancelar';
      btnNao.textContent = 'Cancelar';
      btnNao.addEventListener('click', () => {
        idConfirmarExclusaoComp = null;
        renderizarComprovativosAdmin();
      });

      accoes.append(btnSim, btnNao);
    } else {
      const btnApagar = document.createElement('button');
      btnApagar.type = 'button';
      btnApagar.className = 'btn-admin-apagar';
      btnApagar.textContent = 'Eliminar';
      btnApagar.addEventListener('click', () => {
        idConfirmarExclusaoComp = c.id;
        renderizarComprovativosAdmin();
      });
      accoes.appendChild(btnApagar);
    }

    item.append(info, accoes);
    lista.appendChild(item);
  });
}

async function confirmarComprovativoAdmin(c: ComprovativoDoc): Promise<void> {
  if (!usuarioActual || !usuarioEhAdminVerificado) return;

  try {
    definirFeedbackAdmin('A confirmar comprovativo e publicar doação...', '');

    await updateDoc(doc(db, 'comprovativos', c.id), {
      estado: 'confirmado',
      atualizadoEm: serverTimestamp(),
    });

    const payloadDoacao: Record<string, unknown> = {
      valor: Math.max(100, Math.min(100000000, Math.round(c.valor))),
      confirmada: true,
      criadoEm: serverTimestamp(),
      confirmadaEm: serverTimestamp(),
      atualizadoEm: serverTimestamp(),
      criadoPorUid: usuarioActual.uid,
    };

    if (c.nome?.trim()) payloadDoacao.nome = c.nome.trim().slice(0, 80);
    if (c.referencia?.trim()) payloadDoacao.referencia = c.referencia.trim().slice(0, 32);
    if (c.mensagem?.trim()) payloadDoacao.mensagem = c.mensagem.trim().slice(0, 280);

    await addDoc(collection(db, 'doacoes'), payloadDoacao);

    definirFeedbackAdmin(
      'Comprovativo confirmado! A doação foi publicada e notificada em tempo real.',
      'sucesso',
    );
  } catch (erro) {
    definirFeedbackAdmin('Não foi possível confirmar o comprovativo.', 'erro');
    handleFirestoreError(erro, OperationType.UPDATE, `comprovativos/${c.id}`);
  }
}

async function rejeitarComprovativoAdmin(id: string): Promise<void> {
  try {
    definirFeedbackAdmin('A marcar comprovativo como rejeitado...', '');
    await updateDoc(doc(db, 'comprovativos', id), {
      estado: 'rejeitado',
      atualizadoEm: serverTimestamp(),
    });
    definirFeedbackAdmin('Comprovativo marcado como rejeitado.', 'sucesso');
  } catch (erro) {
    definirFeedbackAdmin('Erro ao rejeitar o comprovativo.', 'erro');
    handleFirestoreError(erro, OperationType.UPDATE, `comprovativos/${id}`);
  }
}

async function eliminarComprovativoAdmin(id: string): Promise<void> {
  try {
    definirFeedbackAdmin('A eliminar comprovativo...', '');
    await deleteDoc(doc(db, 'comprovativos', id));
    idConfirmarExclusaoComp = null;
    definirFeedbackAdmin('Comprovativo eliminado com sucesso.', 'sucesso');
  } catch (erro) {
    definirFeedbackAdmin('Erro ao eliminar o comprovativo.', 'erro');
    handleFirestoreError(erro, OperationType.DELETE, `comprovativos/${id}`);
  }
}

function configurarPainelAdmin(): void {
  const modalAdmin = document.getElementById('modal-admin');
  const btnAbrirAdmin = document.getElementById('btn-abrir-admin');
  const btnFecharAdmin = document.getElementById('admin-fechar-btn');

  const formSenha = document.getElementById('admin-form-senha') as HTMLFormElement | null;
  const inputSenha = document.getElementById('admin-input-senha') as HTMLInputElement | null;
  const erroSenha = document.getElementById('admin-erro-senha');

  const btnGoogle = document.getElementById('admin-btn-google');
  const btnSair = document.getElementById('admin-btn-sair');
  const formNovaDoacao = document.getElementById(
    'admin-form-doacao',
  ) as HTMLFormElement | null;
  const formBase = document.getElementById('admin-form-base') as HTMLFormElement | null;
  const btnZerarBase = document.getElementById('admin-btn-zerar-base');
  const btnImportarMural = document.getElementById(
    'admin-btn-importar-mural',
  ) as HTMLButtonElement | null;

  if (!modalAdmin || !btnFecharAdmin) return;

  const abrirModalAdmin = (): void => {
    modalAdmin.classList.add('aberto');
    modalAdmin.setAttribute('aria-hidden', 'false');
    document.body.style.overflow = 'hidden';
    actualizarVistaAdmin();
    if (!senhaDesbloqueada && inputSenha) {
      window.setTimeout(() => inputSenha.focus(), 60);
    }
  };

  const fecharModalAdmin = (): void => {
    modalAdmin.classList.remove('aberto');
    modalAdmin.setAttribute('aria-hidden', 'true');
    document.body.style.overflow = '';
  };

  btnAbrirAdmin?.addEventListener('click', abrirModalAdmin);
  btnFecharAdmin.addEventListener('click', fecharModalAdmin);

  const verificarRotaAdmin = (): void => {
    const params = new URLSearchParams(window.location.search);
    if (window.location.hash === '#admin' || params.get('admin') === '1') {
      abrirModalAdmin();
    }
  };
  verificarRotaAdmin();
  window.addEventListener('hashchange', verificarRotaAdmin);

  // Acesso discreto ao painel por 5 cliques no texto de copyright do rodapé ou Ctrl+Shift+A
  const rodapeCopy = document.querySelector('.rodape-copy');
  let toquesRodape = 0;
  let timerToquesRodape: number | null = null;
  rodapeCopy?.addEventListener('click', () => {
    toquesRodape += 1;
    if (timerToquesRodape !== null) window.clearTimeout(timerToquesRodape);
    if (toquesRodape >= 5) {
      toquesRodape = 0;
      abrirModalAdmin();
      return;
    }
    timerToquesRodape = window.setTimeout(() => {
      toquesRodape = 0;
    }, 1800);
  });

  modalAdmin.addEventListener('click', (e) => {
    if (e.target === modalAdmin) fecharModalAdmin();
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && modalAdmin.classList.contains('aberto')) {
      fecharModalAdmin();
    } else if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'a') {
      e.preventDefault();
      abrirModalAdmin();
    }
  });

  let importandoMural = false;
  btnImportarMural?.addEventListener('click', async () => {
    if (importandoMural || !usuarioActual || !usuarioEhAdminVerificado) return;
    if (doacoesAdminTodas.length > 0) return;

    const origem = (window.CAMPANHA_CONFIG?.ultimasDoacoes ?? []).slice(0, 10);
    const validas = origem.filter((item) => {
      const val = Math.round(Number(item.valorKz) || 0);
      return val >= 100 && val <= 100000000;
    });
    if (validas.length === 0) return;

    importandoMural = true;
    btnImportarMural.disabled = true;
    btnImportarMural.textContent = 'A publicar doações no Firestore...';

    try {
      definirFeedbackAdmin('A publicar as doações reais iniciais no Firestore...', '');
      let somaImportada = 0;

      for (const item of validas) {
        const valorNum = Math.round(Number(item.valorKz) || 0);
        somaImportada += valorNum;

        const payload: Record<string, unknown> = {
          valor: valorNum,
          confirmada: true,
          criadoEm: serverTimestamp(),
          confirmadaEm: serverTimestamp(),
          atualizadoEm: serverTimestamp(),
          criadoPorUid: usuarioActual.uid,
        };

        const nomeTrim = (item.nome ?? '').trim().slice(0, 80);
        const refTrim = (item.ref ?? '').trim().slice(0, 32);
        const msgTrim = (item.mensagem ?? '').trim().slice(0, 280);

        if (nomeTrim && nomeTrim.toLowerCase() !== 'anónimo') payload.nome = nomeTrim;
        if (refTrim) payload.referencia = refTrim;
        if (msgTrim) payload.mensagem = msgTrim;

        await addDoc(collection(db, 'doacoes'), payload);
      }

      if (
        estadoBase.baseArrecadadoKz >= somaImportada &&
        estadoBase.baseDoadores >= validas.length
      ) {
        await setDoc(doc(db, 'campanha', 'estado'), {
          baseArrecadadoKz: estadoBase.baseArrecadadoKz - somaImportada,
          baseDoadores: estadoBase.baseDoadores - validas.length,
          metaKz: estadoBase.metaKz,
          atualizadoEm: serverTimestamp(),
        });
      }

      definirFeedbackAdmin(
        'Doações reais publicadas! As notificações já estão activas em tempo real.',
        'sucesso',
      );
    } catch (erro) {
      definirFeedbackAdmin('Não foi possível publicar as doações iniciais.', 'erro');
      handleFirestoreError(erro, OperationType.CREATE, 'doacoes');
    } finally {
      importandoMural = false;
      btnImportarMural.disabled = false;
      btnImportarMural.textContent = 'Publicar as 4 doações reais iniciais nas notificações';
    }
  });

  formSenha?.addEventListener('submit', (e) => {
    e.preventDefault();
    const senhaEsperada = String(window.CAMPANHA_CONFIG?.adminSenha || 'chipema2026');
    const senhaDigitada = inputSenha?.value ?? '';

    if (senhaDigitada === senhaEsperada) {
      senhaDesbloqueada = true;
      sessionStorage.setItem(CHAVE_SESSAO_SENHA, '1');
      if (erroSenha) erroSenha.textContent = '';
      if (inputSenha) inputSenha.value = '';
      actualizarVistaAdmin();
    } else if (erroSenha) {
      erroSenha.textContent = 'Palavra-passe incorrecta. Tente novamente.';
    }
  });

  btnGoogle?.addEventListener('click', async () => {
    try {
      await signInWithPopup(auth, googleProvider);
    } catch (erro) {
      console.error('Erro na autenticação Google:', erro);
      const avisoConta = document.getElementById('admin-aviso-conta');
      if (avisoConta) {
        avisoConta.textContent = 'Não foi possível concluir a autenticação Google. Tente novamente.';
        avisoConta.hidden = false;
      }
    }
  });

  btnSair?.addEventListener('click', async () => {
    senhaDesbloqueada = false;
    sessionStorage.removeItem(CHAVE_SESSAO_SENHA);
    pararListenerAdmin();
    try {
      await signOut(auth);
    } catch (erro) {
      console.error('Erro ao terminar sessão:', erro);
    }
    actualizarVistaAdmin();
  });

  formNovaDoacao?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!usuarioActual || !usuarioEhAdminVerificado) return;

    const nomeInput = document.getElementById('admin-doacao-nome') as HTMLInputElement | null;
    const valorInput = document.getElementById('admin-doacao-valor') as HTMLInputElement | null;
    const refInput = document.getElementById('admin-doacao-ref') as HTMLInputElement | null;
    const msgInput = document.getElementById(
      'admin-doacao-msg',
    ) as HTMLTextAreaElement | null;
    const confirmadaCheck = document.getElementById(
      'admin-doacao-confirmada',
    ) as HTMLInputElement | null;

    const valorNum = Math.round(Number(valorInput?.value ?? 0));
    if (!Number.isFinite(valorNum) || valorNum < 100 || valorNum > 100000000) {
      definirFeedbackAdmin('Introduza um valor válido entre 100 Kz e 100.000.000 Kz.', 'erro');
      return;
    }

    const nomeTrim = (nomeInput?.value ?? '').trim().slice(0, 80);
    const refTrim = (refInput?.value ?? '').trim().slice(0, 32);
    const msgTrim = (msgInput?.value ?? '').trim().slice(0, 280);
    const confirmada = Boolean(confirmadaCheck?.checked);

    const payload: Record<string, unknown> = {
      valor: valorNum,
      confirmada,
      criadoEm: serverTimestamp(),
      atualizadoEm: serverTimestamp(),
      criadoPorUid: usuarioActual.uid,
    };

    if (nomeTrim) payload.nome = nomeTrim;
    if (refTrim) payload.referencia = refTrim;
    if (msgTrim) payload.mensagem = msgTrim;
    if (confirmada) payload.confirmadaEm = serverTimestamp();

    try {
      definirFeedbackAdmin('A guardar doação na base de dados...', '');
      await addDoc(collection(db, 'doacoes'), payload);
      formNovaDoacao.reset();
      if (confirmadaCheck) confirmadaCheck.checked = true;
      definirFeedbackAdmin(
        confirmada
          ? 'Doação registada e notificação enviada em tempo real!'
          : 'Doação guardada como pendente. Confirme-a na lista quando validar o comprovativo.',
        'sucesso',
      );
    } catch (erro) {
      definirFeedbackAdmin('Erro ao guardar doação no Firestore.', 'erro');
      handleFirestoreError(erro, OperationType.CREATE, 'doacoes');
    }
  });

  const guardarBaseCampanha = async (
    baseArrecadadoKz: number,
    baseDoadores: number,
    metaKz: number,
  ): Promise<void> => {
    try {
      definirFeedbackAdmin('A actualizar valores da meta...', '');
      await setDoc(doc(db, 'campanha', 'estado'), {
        baseArrecadadoKz,
        baseDoadores,
        metaKz,
        atualizadoEm: serverTimestamp(),
      });
      definirFeedbackAdmin('Configuração da meta actualizada em tempo real.', 'sucesso');
    } catch (erro) {
      definirFeedbackAdmin('Erro ao actualizar configuração da meta.', 'erro');
      handleFirestoreError(erro, OperationType.WRITE, 'campanha/estado');
    }
  };

  formBase?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const inputMeta = document.getElementById('admin-base-meta') as HTMLInputElement | null;
    const inputArrecadado = document.getElementById(
      'admin-base-arrecadado',
    ) as HTMLInputElement | null;
    const inputDoadores = document.getElementById(
      'admin-base-doadores',
    ) as HTMLInputElement | null;

    const metaKz = Math.max(1000, Math.round(Number(inputMeta?.value ?? 800000)));
    const baseArrecadadoKz = Math.max(0, Math.round(Number(inputArrecadado?.value ?? 0)));
    const baseDoadores = Math.max(0, Math.round(Number(inputDoadores?.value ?? 0)));

    await guardarBaseCampanha(baseArrecadadoKz, baseDoadores, metaKz);
  });

  btnZerarBase?.addEventListener('click', async () => {
    const inputMeta = document.getElementById('admin-base-meta') as HTMLInputElement | null;
    const metaKz = Math.max(1000, Math.round(Number(inputMeta?.value ?? estadoBase.metaKz)));
    await guardarBaseCampanha(0, 0, metaKz);
  });

  unsubAuth = onAuthStateChanged(auth, async (user) => {
    usuarioActual = user;
    usuarioEhAdminVerificado = await verificarPermissaoAdmin(user);
    if (!usuarioEhAdminVerificado) {
      pararListenerAdmin();
    }
    actualizarVistaAdmin();
  });
}

// ---------------------------------------------------------------------------
// MODAL DE SUBMISSÃO DE COMPROVATIVO (CARREGAMENTO DE DOCUMENTO)
// ---------------------------------------------------------------------------
function configurarModalComprovativo(): () => void {
  const modalComp = document.getElementById('modal-comprovativo');
  const modalPagamento = document.getElementById('modal-pagamento');
  const btnFechar = document.getElementById('comp-fechar-btn');
  const form = document.getElementById('comp-form') as HTMLFormElement | null;
  const subtitulo = document.getElementById('comp-subtitulo');

  const inputFicheiro = document.getElementById('comp-ficheiro') as HTMLInputElement | null;
  const dropzone = document.getElementById('comp-dropzone');
  const previewWrap = document.getElementById('comp-ficheiro-preview');
  const previewImg = document.getElementById('comp-preview-img') as HTMLImageElement | null;
  const previewPdf = document.getElementById('comp-preview-pdf');
  const previewNome = document.getElementById('comp-preview-nome');
  const previewTamanho = document.getElementById('comp-preview-tamanho');
  const btnTrocar = document.getElementById('comp-btn-trocar');
  const btnRemover = document.getElementById('comp-btn-remover');

  const inputValor = document.getElementById('comp-valor') as HTMLInputElement | null;
  const inputNome = document.getElementById('comp-nome') as HTMLInputElement | null;
  const inputReferencia = document.getElementById('comp-referencia') as HTMLInputElement | null;
  const inputMensagem = document.getElementById('comp-mensagem') as HTMLTextAreaElement | null;
  const erroEl = document.getElementById('comp-erro');
  const btnEnviar = document.getElementById('comp-btn-enviar') as HTMLButtonElement | null;

  const sucessoCard = document.getElementById('comp-sucesso-card');
  const sucessoResumo = document.getElementById('comp-sucesso-resumo');
  const btnSucessoFechar = document.getElementById('comp-sucesso-fechar');
  const btnSucessoOutro = document.getElementById('comp-sucesso-outro');

  if (!modalComp || !btnFechar || !form || !inputFicheiro || !dropzone) {
    return () => {};
  }

  let ficheiroActual: File | null = null;
  let tipoMimeActual: string | null = null;
  let objectUrlActual: string | null = null;
  let enviando = false;

  const revogarPreviewUrl = (): void => {
    if (objectUrlActual) {
      URL.revokeObjectURL(objectUrlActual);
      objectUrlActual = null;
    }
  };

  const definirErro = (texto: string | null): void => {
    if (!erroEl) return;
    if (!texto) {
      erroEl.textContent = '';
      erroEl.hidden = true;
    } else {
      erroEl.textContent = texto;
      erroEl.hidden = false;
    }
  };

  const limparFicheiro = (): void => {
    revogarPreviewUrl();
    ficheiroActual = null;
    tipoMimeActual = null;
    inputFicheiro.value = '';
    dropzone.hidden = false;
    if (previewWrap) previewWrap.hidden = true;
    if (previewImg) {
      previewImg.hidden = true;
      previewImg.removeAttribute('src');
    }
    if (previewPdf) previewPdf.hidden = true;
  };

  const seleccionarFicheiro = (file: File | null): void => {
    definirErro(null);
    if (!file) {
      limparFicheiro();
      return;
    }

    const mimePermitido = resolverTipoMimePermitido(file);
    if (!mimePermitido) {
      limparFicheiro();
      definirErro('Formato inválido. Carregue um ficheiro PDF, JPG, PNG ou WebP.');
      return;
    }

    if (file.size <= 0) {
      limparFicheiro();
      definirErro('O ficheiro seleccionado está vazio. Escolha outro documento.');
      return;
    }

    if (file.size > 5 * 1024 * 1024) {
      limparFicheiro();
      definirErro('O documento excede 5 MB. Carregue um ficheiro mais leve.');
      return;
    }

    revogarPreviewUrl();
    ficheiroActual = file;
    tipoMimeActual = mimePermitido;

    dropzone.hidden = true;
    if (previewWrap) previewWrap.hidden = false;
    if (previewNome) previewNome.textContent = file.name;
    if (previewTamanho) previewTamanho.textContent = formatarTamanhoFicheiro(file.size);

    if (mimePermitido.startsWith('image/') && previewImg && previewPdf) {
      objectUrlActual = URL.createObjectURL(file);
      previewImg.src = objectUrlActual;
      previewImg.hidden = false;
      previewPdf.hidden = true;
    } else if (previewImg && previewPdf) {
      previewImg.hidden = true;
      previewImg.removeAttribute('src');
      previewPdf.hidden = false;
    }
  };

  const mostrarFormulario = (): void => {
    form.hidden = false;
    if (subtitulo) subtitulo.hidden = false;
    if (sucessoCard) sucessoCard.hidden = true;
    definirErro(null);
  };

  const prefillValorSeleccionado = (): void => {
    const valorSel = window.CAMPANHA_SELECCAO?.valorKz;
    if (inputValor && valorSel && valorSel > 0) {
      inputValor.value = String(Math.round(valorSel));
    }
    if (inputReferencia && !inputReferencia.value && window.CAMPANHA_CONFIG?.referenciaMulticaixa) {
      inputReferencia.placeholder = `Ex: ${window.CAMPANHA_CONFIG.referenciaMulticaixa}`;
    }
  };

  const abrirModalComprovativo = (): void => {
    if (modalPagamento && modalPagamento.classList.contains('aberto')) {
      modalPagamento.classList.remove('aberto');
      modalPagamento.setAttribute('aria-hidden', 'true');
    }

    if (sucessoCard && !sucessoCard.hidden) {
      form.reset();
      limparFicheiro();
      mostrarFormulario();
    }

    prefillValorSeleccionado();
    modalComp.classList.add('aberto');
    modalComp.setAttribute('aria-hidden', 'false');
    document.body.style.overflow = 'hidden';
  };

  const fecharModalComprovativo = (): void => {
    modalComp.classList.remove('aberto');
    modalComp.setAttribute('aria-hidden', 'true');
    document.body.style.overflow = '';
  };

  document.querySelectorAll<HTMLElement>('[data-abrir-comprovativo]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      abrirModalComprovativo();
    });
  });

  btnFechar.addEventListener('click', fecharModalComprovativo);
  btnSucessoFechar?.addEventListener('click', fecharModalComprovativo);

  btnSucessoOutro?.addEventListener('click', () => {
    form.reset();
    limparFicheiro();
    mostrarFormulario();
    prefillValorSeleccionado();
  });

  modalComp.addEventListener('click', (e) => {
    if (e.target === modalComp) fecharModalComprovativo();
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && modalComp.classList.contains('aberto')) {
      fecharModalComprovativo();
    }
  });

  inputFicheiro.addEventListener('change', () => {
    const file = inputFicheiro.files?.[0] ?? null;
    seleccionarFicheiro(file);
  });

  btnTrocar?.addEventListener('click', () => {
    inputFicheiro.click();
  });

  btnRemover?.addEventListener('click', () => {
    limparFicheiro();
  });

  const cancelarPadraoArrasto = (e: DragEvent): void => {
    e.preventDefault();
    e.stopPropagation();
  };

  dropzone.addEventListener('dragenter', (e) => {
    cancelarPadraoArrasto(e);
    dropzone.classList.add('arrastar');
  });

  dropzone.addEventListener('dragover', (e) => {
    cancelarPadraoArrasto(e);
    dropzone.classList.add('arrastar');
  });

  dropzone.addEventListener('dragleave', (e) => {
    cancelarPadraoArrasto(e);
    dropzone.classList.remove('arrastar');
  });

  dropzone.addEventListener('drop', (e) => {
    cancelarPadraoArrasto(e);
    dropzone.classList.remove('arrastar');
    const file = e.dataTransfer?.files?.[0] ?? null;
    seleccionarFicheiro(file);
  });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (enviando) return;
    definirErro(null);

    if (!ficheiroActual || !tipoMimeActual) {
      definirErro('Carregue primeiro o documento do comprovativo (PDF ou foto).');
      return;
    }

    const valorNum = Math.round(Number(inputValor?.value ?? 0));
    if (!Number.isFinite(valorNum) || valorNum < 100 || valorNum > 100000000) {
      definirErro('Introduza o valor contribuído entre 100 Kz e 100.000.000 Kz.');
      inputValor?.focus();
      return;
    }

    const nomeTrim = (inputNome?.value ?? '').trim().slice(0, 80);
    const refTrim = (inputReferencia?.value ?? '').trim().slice(0, 32);
    const msgTrim = (inputMensagem?.value ?? '').trim().slice(0, 280);
    const nomeFicheiroTrim = ficheiroActual.name.trim().slice(0, 160) || 'comprovativo';

    const payload: Record<string, unknown> = {
      valor: valorNum,
      ficheiroNome: nomeFicheiroTrim,
      ficheiroTipo: tipoMimeActual,
      ficheiroTamanhoBytes: ficheiroActual.size,
      estado: 'pendente',
      criadoEm: serverTimestamp(),
      atualizadoEm: serverTimestamp(),
    };

    if (nomeTrim) payload.nome = nomeTrim;
    if (refTrim) payload.referencia = refTrim;
    if (msgTrim) payload.mensagem = msgTrim;

    enviando = true;
    if (btnEnviar) {
      btnEnviar.disabled = true;
      btnEnviar.textContent = 'A enviar comprovativo...';
    }

    try {
      await addDoc(collection(db, 'comprovativos'), payload);

      if (sucessoResumo) {
        sucessoResumo.replaceChildren();
        const linhaFicheiro = document.createElement('div');
        const strongArq = document.createElement('strong');
        strongArq.textContent = 'Documento: ';
        linhaFicheiro.append(
          strongArq,
          document.createTextNode(
            `${nomeFicheiroTrim} (${formatarTamanhoFicheiro(ficheiroActual.size)})`,
          ),
        );

        const linhaValor = document.createElement('div');
        const strongVal = document.createElement('strong');
        strongVal.textContent = 'Valor: ';
        linhaValor.append(strongVal, document.createTextNode(formatarKzPonto(valorNum)));

        const linhaNome = document.createElement('div');
        const strongNome = document.createElement('strong');
        strongNome.textContent = 'Doador: ';
        linhaNome.append(strongNome, document.createTextNode(nomeTrim || 'Anónimo'));

        sucessoResumo.append(linhaFicheiro, linhaValor, linhaNome);
      }

      limparFicheiro();
      form.hidden = true;
      if (subtitulo) subtitulo.hidden = true;
      if (sucessoCard) sucessoCard.hidden = false;
    } catch (erro) {
      definirErro(
        'Não foi possível registar o comprovativo agora. Verifique a sua ligação e tente novamente.',
      );
      handleFirestoreError(erro, OperationType.CREATE, 'comprovativos');
    } finally {
      enviando = false;
      if (btnEnviar) {
        btnEnviar.disabled = false;
        btnEnviar.textContent = 'Enviar comprovativo';
      }
    }
  });

  return revogarPreviewUrl;
}

// ---------------------------------------------------------------------------
// ARRANQUE E LIMPEZA SEGURA DOS LISTENERS
// ---------------------------------------------------------------------------
function iniciarSistemaDoacoes(): void {
  estadoBase = obterDefaultsHtml();
  sincronizarMetaComFirestore(false);
  desbloquearAudioNotificacoes();
  iniciarListenersPublicos();
  const limparComprovativoPreview = configurarModalComprovativo();
  configurarPainelAdmin();

  window.addEventListener('pagehide', () => {
    unsubPublicDoacoes?.();
    unsubEstadoCampanha?.();
    unsubAdminDoacoes?.();
    unsubAdminComprovativos?.();
    unsubAuth?.();
    limparComprovativoPreview();
    if (audioCtxNotificacao && audioCtxNotificacao.state !== 'closed') {
      void audioCtxNotificacao.close().catch(() => {});
    }
    if (timerExibicaoId !== null) window.clearTimeout(timerExibicaoId);
    if (timerIntervaloId !== null) window.clearTimeout(timerIntervaloId);
    if (timerInicialToastsId !== null) window.clearTimeout(timerInicialToastsId);
    if (timerSimulacaoProximaId !== null) window.clearTimeout(timerSimulacaoProximaId);
    if (animacaoFrameId !== null) cancelAnimationFrame(animacaoFrameId);
  });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', iniciarSistemaDoacoes);
} else {
  iniciarSistemaDoacoes();
}
