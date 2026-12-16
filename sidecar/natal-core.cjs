'use strict';

// ─────────────────────────────────────────────────────────────
// natal-core.cjs — Sidecar servidor do Sistema Natal (porta 9877)
//
// Roda no PC da VENDA (spawnado pelo electron-main do app PDV).
// O app do FOTÓGRAFO fala com ele pela rede local (LAN Wi-Fi).
//
// Responsabilidades:
//   - Sessões: criar, receber fotos (original + preview), estados
//   - Pedidos: criar, registrar pagamento externo, fila de impressão
//   - Caixa: abrir/fechar turno, meios de pagamento
//   - Impressão ASK-400 (porta 8080, Java sidecar) + consumo de ribbon
//   - SSE para as duas telas
//
// Zero deps (apenas node: built-ins). Executado com o próprio Node do
// Electron (ELECTRON_RUN_AS_NODE=1), igual ao kiosk-core.cjs.
// ─────────────────────────────────────────────────────────────
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { execFile } = require('node:child_process');
const { printBematech } = require('./thermal-print.cjs');

const PORT = parseInt(process.env.NATAL_PORT, 10) || 9877;
const HOST = process.env.NATAL_HOST || '0.0.0.0';
const IMPORTER_PORT = parseInt(process.env.NATAL_IMPORTER_PORT, 10) || 8099;
const IMPORTER_BASE = `http://127.0.0.1:${IMPORTER_PORT}`;

// Build id do PRÓPRIO arquivo (12 chars do sha256). O electron-main calcula o
// mesmo hash do natal-core.cjs no disco e compara com o /api/health: se forem
// diferentes, a instância na porta é ANTIGA (código anterior à atualização) e
// ele mata e relança — evita o bug de "Rota nao encontrada" por reuso de
// sidecar desatualizado (electron-main: "Porta 9877 ja em uso").
const BUILD_ID = (() => {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(__filename)).digest('hex').slice(0, 12);
  } catch {
    return null;
  }
})();

// Senha da manutenção "Limpar dados" (botão no ⚙ Config do PDV). Apaga vendas,
// sessões, fotos, caixa, fila de impressão, auditoria e contador de ribbon —
// preservando machineId/kioskCode (o pareamento com a loja sobrevive). Pode ser
// trocada por variável de ambiente no teste/Manutenção.
const SENHA_LIMPEZA = String(process.env.NATAL_LIMPEZA_SENHA || 'HCss221087');
const SENHA_LIMPEZA_ALT = '2512';
function senhaConfere(enviada) {
  const a = crypto.createHash('sha256').update(String(enviada || '')).digest();
  const b = crypto.createHash('sha256').update(SENHA_LIMPEZA).digest();
  const c = crypto.createHash('sha256').update(SENHA_LIMPEZA_ALT).digest();
  return crypto.timingSafeEqual(a, b) || crypto.timingSafeEqual(a, c);
}

// ─── Caminhos ────────────────────────────────────────────────
// Tudo (sessões, pedidos, caixa, counters, config) fica centralizado em
// <photosFolder>\natal-app — a pasta escolhida no ⚙ Configurações. Sem pasta
// configurada, usa o diretório legado (NATAL_DATA_DIR / %APPDATA%\natal-app).
const LEGACY_BOOT_DIR = process.env.NATAL_DATA_DIR || path.join(process.env.APPDATA || process.cwd(), 'natal-app');
const FOLDER_POINTER_FILE = path.join(LEGACY_BOOT_DIR, 'database', 'fotos-folder.txt');

function readBootstrapPhotosFolder() {
  const envFolder = String(process.env.NATAL_PHOTOS_FOLDER || '').trim();
  if (envFolder) return envFolder;
  try {
    const ptr = fs.readFileSync(FOLDER_POINTER_FILE, 'utf-8').trim();
    if (ptr) return ptr;
  } catch {}
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(LEGACY_BOOT_DIR, 'database', 'config.json'), 'utf-8'));
    if (cfg.photosFolder && String(cfg.photosFolder).trim()) return String(cfg.photosFolder).trim();
  } catch {}
  return '';
}

function computeDataDir(photosFolder) {
  const p = String(photosFolder || '').trim();
  return p ? path.join(p, 'natal-app') : LEGACY_BOOT_DIR;
}

function bindPaths(dataDir) {
  DB_DIR = path.join(dataDir, 'database');
  SESSOES_DIR = path.join(dataDir, 'sessoes');
  PEDIDOS_DIR = path.join(dataDir, 'pedidos');
  PRINT_QUEUE_DIR = path.join(dataDir, 'print-queue');
  PEDIDOS_FILE = path.join(DB_DIR, 'pedidos.json');
  CAIXA_FILE = path.join(DB_DIR, 'caixa.json');
  CAIXAS_FILE = path.join(DB_DIR, 'caixas.json');
  AUDITORIA_FILE = path.join(DB_DIR, 'auditoria.json');
  COUNTER_FILE = path.join(DB_DIR, 'counter.txt');
  RIBBON_FILE = path.join(DB_DIR, 'ribbon-counter.txt');
  CONFIG_FILE = path.join(DB_DIR, 'config.json');
  PASTA_IMPORTADAS_FILE = path.join(DB_DIR, 'pasta-importadas.json');
  FILA_IMPRESSAO_FILE = path.join(DB_DIR, 'fila-impressao.json');
  TESTES_FILE = path.join(DB_DIR, 'testes.json');
  IMPRESSOES_FILE = path.join(DB_DIR, 'impressoes.json');
  GALERIA_DIR = path.join(dataDir, 'galeria');
  FILA_PORTAL_FILE = path.join(DB_DIR, 'fila-portal.json');
  CACHE_PORTAL_FILE = path.join(DB_DIR, 'cache-portal.json');
  ENVIADOS_PORTAL_FILE = path.join(DB_DIR, 'enviados-portal.json');
}

// Move dados do diretório antigo para o novo (1º boot na pasta centralizada
// ou troca de pasta no ⚙). Não sobrescreve se o destino já tem dados. O
// fotos-folder.txt (ponteiro de bootstrap) fica no legado de propósito.
function moverDados(antigo, novo) {
  if (!antigo || !novo || antigo === novo) return;
  if (!fs.existsSync(path.join(antigo, 'database'))) return;
  if (fs.existsSync(path.join(novo, 'database', 'config.json'))) return;
  fs.mkdirSync(path.join(novo, 'database'), { recursive: true });
  for (const sub of ['sessoes', 'pedidos', 'print-queue', 'database']) {
    const src = path.join(antigo, sub);
    if (!fs.existsSync(src)) continue;
    const dest = path.join(novo, sub);
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src)) {
      if (sub === 'database' && entry === 'fotos-folder.txt') continue;
      const from = path.join(src, entry);
      const to = path.join(dest, entry);
      try { fs.renameSync(from, to); } catch {
        fs.cpSync(from, to, { recursive: true });
        fs.rmSync(from, { recursive: true, force: true });
      }
    }
  }
}

function persistFolderPointer(folder) {
  try {
    fs.mkdirSync(path.dirname(FOLDER_POINTER_FILE), { recursive: true });
    fs.writeFileSync(FOLDER_POINTER_FILE, String(folder || ''), 'utf-8');
  } catch {}
}

const BOOT_PHOTOS_FOLDER = readBootstrapPhotosFolder();
let DATA_DIR = computeDataDir(BOOT_PHOTOS_FOLDER);
let DB_DIR, SESSOES_DIR, PEDIDOS_DIR, PRINT_QUEUE_DIR;
let PEDIDOS_FILE, CAIXA_FILE, CAIXAS_FILE, AUDITORIA_FILE, COUNTER_FILE, RIBBON_FILE, CONFIG_FILE, PASTA_IMPORTADAS_FILE, FILA_IMPRESSAO_FILE, TESTES_FILE, IMPRESSOES_FILE, FILA_PORTAL_FILE, CACHE_PORTAL_FILE, ENVIADOS_PORTAL_FILE, GALERIA_DIR;
bindPaths(DATA_DIR);
moverDados(LEGACY_BOOT_DIR, DATA_DIR);

// ─── Estados de sessão ───────────────────────────────────────
const ESTADOS = {
  CRIADA: 'CRIADA',
  FOTOGRAFANDO: 'FOTOGRAFANDO',
  RECEBENDO: 'RECEBENDO',
  PRONTA: 'PRONTA',
  EM_ATENDIMENTO: 'EM_ATENDIMENTO',
  VENDIDA: 'VENDIDA',
  FINALIZADA: 'FINALIZADA',
  CANCELADA: 'CANCELADA',
};

// ─── Init de dados (idempotente) ─────────────────────────────
function inicializarDados() {
  for (const dir of [DB_DIR, SESSOES_DIR, PEDIDOS_DIR, PRINT_QUEUE_DIR, GALERIA_DIR]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  if (!fs.existsSync(PEDIDOS_FILE)) fs.writeFileSync(PEDIDOS_FILE, '[]', 'utf-8');
  if (!fs.existsSync(CAIXA_FILE)) fs.writeFileSync(CAIXA_FILE, 'null', 'utf-8');
  if (!fs.existsSync(CAIXAS_FILE)) fs.writeFileSync(CAIXAS_FILE, '[]', 'utf-8');
  if (!fs.existsSync(AUDITORIA_FILE)) fs.writeFileSync(AUDITORIA_FILE, '[]', 'utf-8');
  if (!fs.existsSync(TESTES_FILE)) fs.writeFileSync(TESTES_FILE, '[]', 'utf-8');
  if (!fs.existsSync(IMPRESSOES_FILE)) fs.writeFileSync(IMPRESSOES_FILE, '[]', 'utf-8');
  if (!fs.existsSync(RIBBON_FILE)) fs.writeFileSync(RIBBON_FILE, '400', 'utf-8');
  if (!fs.existsSync(PASTA_IMPORTADAS_FILE)) fs.writeFileSync(PASTA_IMPORTADAS_FILE, '{}', 'utf-8');
}
inicializarDados();

// ─── Helpers de IO ───────────────────────────────────────────
function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf-8')); } catch { return fallback; }
}
function writeJson(file, data) {
  // Escrita atômica: grava num .tmp e troca o arquivo de uma vez. Sem isso, uma
  // queda de energia no meio do writeFileSync deixava o JSON truncado e o boot
  // seguinte lia {} (perdendo machineId/kioskCode e, com eles, o pareamento).
  const conteudo = JSON.stringify(data, null, 2);
  const tmp = file + '.tmp';
  try {
    fs.writeFileSync(tmp, conteudo, 'utf-8');
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.writeFileSync(file, conteudo, 'utf-8'); } catch {}
    try { fs.rmSync(tmp, { force: true }); } catch {}
    void e;
  }
}
function readText(file) {
  try { return fs.readFileSync(file, 'utf-8').trim(); } catch { return ''; }
}
function writeText(file, value) {
  fs.writeFileSync(file, String(value), 'utf-8');
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function sanitizeSegment(s) {
  return String(s || '').replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 120);
}

// ─── Config da máquina ───────────────────────────────────────
// machineId: gerado pelo PDV no primeiro boot e persistido aqui — identifica
// a máquina física p/ emparelhamento no portal (kiosk.pair) e carimbos futuros.
const MACHINE_DEFAULTS = { pdvNome: '', photosFolder: '', thermalPrinterName: '', machineId: '', lojaId: '', lojaNome: '', pairingCode: '', logoTexto: 'SHOPPING PALLADIUM', importFolder: '', importSessoes: true, tabletToken: '', dslrEnabled: false, dslrFolder: '' };
let machineConfig = { ...MACHINE_DEFAULTS, ...readJson(CONFIG_FILE, {}) };
// Se o config.json sumiu (pasta de fotos apagada/movida) mas o ponteiro de
// bootstrap ainda sabe a pasta, devolve a pasta em vez de zerar a config —
// sem isso a maquina "esquece" o photosFolder e para de criar sessoes.
if (!String(machineConfig.photosFolder || '').trim() && BOOT_PHOTOS_FOLDER) {
  machineConfig.photosFolder = BOOT_PHOTOS_FOLDER;
  try { writeJson(CONFIG_FILE, machineConfig); } catch {}
}

// ─── Backup da identidade (machineId + kioskCode) ────────────
// O config.json fica em <photosFolder>\natal-app\database — se a pasta de fotos
// for apagada entre eventos, corrompida ou o disco falhar, o PDV perderia a
// identidade e geraria outro código (desemparelhando sozinho). Esta cópia vive
// FORA da pasta de fotos (C:\ProgramData\MaxxNatal) e é regravada a cada save;
// no boot, se o config.json vier sem machineId/kioskCode, a identidade volta
// do backup. Trocar de propósito continua sendo "Gerar novo código" (⚙) ou o
// limpar-dados-pdv.ps1 -Completo (que apaga este backup também).
const IDENTITY_BACKUP_FILE = (() => {
  const programData = String(process.env.ProgramData || process.env.PROGRAMDATA || '').trim();
  const dir = programData ? path.join(programData, 'MaxxNatal') : path.join(LEGACY_BOOT_DIR, 'database');
  return path.join(dir, 'kiosk-identity.json');
})();
function salvarBackupIdentidade(mc) {
  if (!mc || !mc.machineId || !mc.kioskCode) return;
  try {
    fs.mkdirSync(path.dirname(IDENTITY_BACKUP_FILE), { recursive: true });
    writeJson(IDENTITY_BACKUP_FILE, {
      machineId: mc.machineId,
      kioskCode: mc.kioskCode,
      lojaId: mc.lojaId || '',
      lojaNome: mc.lojaNome || '',
      pdvNome: mc.pdvNome || '',
      pareadoEm: mc.pareadoEm || '',
      pareadoLojaId: mc.pareadoLojaId || '',
      atualizadoEm: new Date().toISOString(),
    });
  } catch (e) {
    console.warn('[natal-core] nao consegui gravar o backup de identidade:', e.message);
  }
}
function restaurarIdentidadeSeFaltar() {
  if (machineConfig.machineId && machineConfig.kioskCode) {
    salvarBackupIdentidade(machineConfig); // mantém o backup fresco
    return;
  }
  let bk = null;
  try { bk = JSON.parse(fs.readFileSync(IDENTITY_BACKUP_FILE, 'utf-8')); } catch { return; }
  if (!bk || !bk.machineId || !bk.kioskCode) return;
  machineConfig = {
    ...machineConfig,
    machineId: bk.machineId,
    kioskCode: bk.kioskCode,
    lojaId: machineConfig.lojaId || bk.lojaId || '',
    lojaNome: machineConfig.lojaNome || bk.lojaNome || '',
    pdvNome: machineConfig.pdvNome || bk.pdvNome || '',
    pareadoEm: machineConfig.pareadoEm || bk.pareadoEm || '',
    pareadoLojaId: machineConfig.pareadoLojaId || bk.pareadoLojaId || '',
  };
  writeJson(CONFIG_FILE, machineConfig);
  console.warn(`[natal-core] IDENTIDADE RESTAURADA do backup (${bk.kioskCode}) — config.json estava sem machineId/kioskCode`);
}
restaurarIdentidadeSeFaltar();
persistFolderPointer(machineConfig.photosFolder || BOOT_PHOTOS_FOLDER);
function getMachineConfig() { return machineConfig; }
function setMachineConfig(partial) {
  const entrada = { ...partial };
  // Guarda de identidade: machineId/kioskCode já existentes NUNCA são
  // sobrescritos pelo POST /api/config genérico. Isso impede que um código
  // fantasma (gerado por bug de boot) substitua o código real persistido e
  // "desemparelhe" a máquina sozinha. Só a flag explícita _forceIdentity:true
  // (botão "Gerar novo código" do ⚙) permite trocar deliberadamente.
  const forcar = entrada._forceIdentity === true;
  delete entrada._forceIdentity;
  // Troca deliberada de loja (fluxo "vincular a uma loja existente" do wizard):
  // permite sobrescrever lojaId/lojaNome sem liberar machineId/kioskCode.
  const permitirLoja = entrada._allowLojaChange === true;
  delete entrada._allowLojaChange;
  if (!forcar) {
    if (machineConfig.machineId && entrada.machineId) delete entrada.machineId;
    if (machineConfig.kioskCode && entrada.kioskCode) delete entrada.kioskCode;
    // Pareamento/loja definidos no app também sobrevivem a saves parciais
    // (wizard, ⚙ Config, atualização do app). Só mudam com _allowLojaChange
    // ou com _forceIdentity (botão "Gerar novo código").
    if (!permitirLoja) {
      if (machineConfig.lojaId && entrada.lojaId) delete entrada.lojaId;
      if (machineConfig.lojaNome && entrada.lojaNome) delete entrada.lojaNome;
      if (machineConfig.pareadoEm && entrada.pareadoEm) delete entrada.pareadoEm;
      if (machineConfig.pareadoLojaId && entrada.pareadoLojaId) delete entrada.pareadoLojaId;
    }
  }
  const novo = { ...MACHINE_DEFAULTS, ...machineConfig, ...entrada };
  const novoFolder = String(novo.photosFolder || '').trim();
  const atualFolder = String(machineConfig.photosFolder || '').trim();
  machineConfig = novo;
  persistFolderPointer(novoFolder);
  const novoRoot = computeDataDir(novoFolder);
  if (novoRoot !== DATA_DIR) {
    moverDados(DATA_DIR, novoRoot);
    DATA_DIR = novoRoot;
    bindPaths(novoRoot);
    inicializarDados();
    recarregarEstadoLocal();
  }
  writeJson(CONFIG_FILE, machineConfig);
  salvarBackupIdentidade(machineConfig);
  ensurePhotosWatcher();
}

// ─── Config do "Envio digital" (galeria pública /natal) ──────
// O PDV manda o JPEG já composto; o sidecar sobe por FTP para a pasta da
// galeria. A senha fica FORA do machineConfig devolvido à UI (nunca vai pro
// renderer) — sobrescrevível por NATAL_FTP_PASS ou machineConfig.ftpPass.
const FTP_DEFAULTS = {
  host: process.env.NATAL_FTP_HOST || 'ftp.maxxfoto.com.br',
  port: parseInt(process.env.NATAL_FTP_PORT, 10) || 21,
  user: process.env.NATAL_FTP_USER || 'arenacaptour@maxxfoto.com.br',
  pass: process.env.NATAL_FTP_PASS || 'HCss221087!',
  folder: process.env.NATAL_FTP_FOLDER || '/public_html/natal/fotos',
  galeriaUrl: process.env.NATAL_GALERIA_URL || 'https://maxxfoto.com.br/natal',
};
function getFtpConfig() {
  return {
    host: String(machineConfig.ftpHost || FTP_DEFAULTS.host || '').trim(),
    port: parseInt(machineConfig.ftpPort, 10) || FTP_DEFAULTS.port || 21,
    user: String(machineConfig.ftpUser || FTP_DEFAULTS.user || '').trim(),
    pass: String(process.env.NATAL_FTP_PASS || machineConfig.ftpPass || FTP_DEFAULTS.pass || ''),
    folder: String(machineConfig.ftpFolder || FTP_DEFAULTS.folder || '').trim(),
    galeriaUrl: String(machineConfig.galeriaUrl || FTP_DEFAULTS.galeriaUrl || '').trim(),
  };
}
// IP da rede local (para o admin identificar o PC na lista de pendentes).
function scoreIpLocal(nome, ip) {
  if (/^169\.254\./.test(ip)) return -100;
  let score = 0;
  if (/^192\.168\./.test(ip)) score += 50;
  else if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) score += 40;
  else if (/^10\./.test(ip)) score += 30;
  else score += 10;
  const n = String(nome || '').toLowerCase();
  if (/wi-?fi|wlan|wireless|ethernet|lan|eth|en\d/.test(n)) score += 20;
  if (/vpn|tailscale|proton|wireguard|openvpn|zerotier|virtual|vmware|virtualbox|hyper-v|vethernet|bluetooth|loopback/.test(n)) score -= 25;
  return score;
}

function ipsLocais() {
  try {
    const nets = os.networkInterfaces();
    const porIp = new Map();
    for (const nome of Object.keys(nets)) {
      for (const ni of nets[nome] || []) {
        if (ni.family !== 'IPv4' || ni.internal) continue;
        if (/^169\.254\./.test(ni.address)) continue;
        const score = scoreIpLocal(nome, ni.address);
        const atual = porIp.get(ni.address);
        if (!atual || score > atual.score) porIp.set(ni.address, { ip: ni.address, score });
      }
    }
    return [...porIp.values()].sort((a, b) => b.score - a.score || a.ip.localeCompare(b.ip)).map((x) => x.ip);
  } catch {
    return [];
  }
}

function ipLocal() {
  return ipsLocais()[0] || '';
}

const PDV_COOKIE = 'natal_pdv';
const PDV_COOKIE_MAX_AGE = 365 * 24 * 60 * 60;
const PDV_TOKEN_MIN_LEN = 32;

function tokenIgual(a, b) {
  const alvo = String(b || '');
  if (!alvo) return false;
  const ha = crypto.createHash('sha256').update(String(a || '')).digest();
  const hb = crypto.createHash('sha256').update(alvo).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function garantirTabletToken(forcar = false) {
  const atual = String(machineConfig.tabletToken || '').trim();
  if (!forcar && atual.length >= PDV_TOKEN_MIN_LEN) return atual;
  const token = crypto.randomBytes(24).toString('hex');
  machineConfig = { ...machineConfig, tabletToken: token, tabletTokenCriadoEm: Date.now() };
  try {
    writeJson(CONFIG_FILE, machineConfig);
  } catch (e) {
    console.warn('[natal-core] Falha ao salvar token do tablet:', e.message);
  }
  return token;
}

function tabletLinkUrls(token) {
  const codigo = encodeURIComponent(token);
  return ipsLocais().map((ip) => ({ ip, url: `http://${ip}:${PORT}/pdv/?pair=${codigo}` }));
}

function tabletLinkUrl(token) {
  const primeiro = tabletLinkUrls(token)[0];
  return primeiro ? primeiro.url : '';
}

function isLoopbackReq(req) {
  const bruto = String((req && req.socket && req.socket.remoteAddress) || '');
  const ip = bruto.replace(/^::ffff:/i, '').split('%')[0];
  return ip === '127.0.0.1' || ip === '::1' || ip === 'localhost';
}

function lerCookie(req, nome) {
  const bruto = String((req && req.headers && req.headers.cookie) || '');
  for (const parte of bruto.split(';')) {
    const i = parte.indexOf('=');
    if (i < 0) continue;
    if (parte.slice(0, i).trim() !== nome) continue;
    const valor = parte.slice(i + 1).trim();
    try { return decodeURIComponent(valor); } catch { return valor; }
  }
  return '';
}

function tokenDaReq(req) {
  const cookie = lerCookie(req, PDV_COOKIE);
  if (cookie) return cookie;
  const auth = String((req && req.headers && req.headers.authorization) || '');
  const m = auth.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : '';
}

function isAutenticado(req) {
  if (isLoopbackReq(req)) return true;
  const alvo = String(machineConfig.tabletToken || '').trim();
  if (alvo.length < PDV_TOKEN_MIN_LEN) return false;
  return tokenIgual(tokenDaReq(req), alvo);
}

function isTabletAllowed(method, p) {
  if (method === 'GET') {
    if (p === '/api/config' || p === '/api/events' || p === '/api/import/status') return true;
    if (p === '/api/printer/status' || p === '/api/printer/fila') return true;
    if (p === '/api/pdv/status' || p === '/api/pdv/caixa' || p === '/api/pdv/caixas') return true;
    if (p === '/api/pdv/papel/resumo') return true;
    if (p === '/api/sessoes' || /^\/api\/sessoes\/[^/]+$/.test(p)) return true;
    if (/^\/api\/fotos\/(originais|previews|thumbs)\//.test(p)) return true;
    if (p === '/api/pedidos' || /^\/api\/pedidos\/[^/]+$/.test(p)) return true;
    if (p === '/api/auditoria' || p === '/api/testes/status') return true;
    if (p === '/api/portal/fila' || p === '/api/cache/portal' || p === '/api/galeria/fila') return true;
    if (p === '/api/dslr/status') return true;
    return false;
  }
  if (method === 'POST') {
    if (p === '/api/pedidos' || p === '/api/auditoria') return true;
    if (p === '/api/dslr/fechar' || p === '/api/dslr/descartar') return true;
    if (p === '/api/printer/thermal') return true;
    if (/^\/api\/pedidos\/[^/]+\/pagamento$/.test(p)) return true;
    if (/^\/api\/pedidos\/[^/]+\/impressao\/[^/]+$/.test(p)) return true;
    if (/^\/api\/pedidos\/[^/]+\/imprimir$/.test(p)) return true;
    if (/^\/api\/galeria\/upload\/[^/]+\/[^/]+$/.test(p)) return true;
    if (/^\/api\/galeria\/finalizar\/[^/]+$/.test(p)) return true;
    if (p === '/api/galeria/fila/sincronizar') return true;
    if (p === '/api/portal/fila' || p === '/api/portal/fila/confirmar' || p === '/api/portal/fila/erro') return true;
    if (p === '/api/cache/portal' || p === '/api/cache/portal/conferir') return true;
    if (p === '/api/testes/baixar') return true;
    return false;
  }
  if (method === 'PUT') return /^\/api\/pedidos\/[^/]+$/.test(p) || /^\/api\/pdv\/caixas\/[^/]+$/.test(p);
  return false;
}

// Versão da config segura para o renderer (sem a senha do FTP).
function configPublica() {
  const { ftpPass, tabletToken, tabletTokenCriadoEm, ...resto } = machineConfig;
  void ftpPass;
  void tabletToken;
  void tabletTokenCriadoEm;
  return {
    ...resto,
    machineName: String(process.env.COMPUTERNAME || os.hostname() || '').trim(),
    localIp: ipLocal(),
    importFolder: getImportFolder(),
    importFolderCustom: String(machineConfig.importFolder || ''),
    dslrFolder: String(machineConfig.dslrFolder || ''),
    dslrFolderResolved: pastaDslr(),
    dslrEnabled: dslrHabilitado(),
    dslrDetectado: pastaDigiCamControl(),
    ribbon: getRibbon(),
    tabletPareado: !!String(machineConfig.tabletToken || '').trim(),
  };
}

// ─── Pasta dos lotes do cartao (importador embutido) ─────────
// O importador (Pegar_Fotos headless) grava lotes NATAL-S#### nessa pasta.
// Default: <photosFolder>\_cartao. Pode ser trocada no ⚙ (ex.: outro disco).
function getImportFolder() {
  const custom = String(machineConfig.importFolder || '').trim();
  if (custom) return custom;
  const base = String(machineConfig.photosFolder || '').trim();
  return base ? path.join(base, '_cartao') : '';
}
// Subpastas de photosFolder que NAO sao drop zone de sessao.
function pastasReservadas(folder) {
  const reservadas = new Set(['importadas']);
  const imp = getImportFolder();
  try {
    if (imp) {
      const base = path.resolve(folder);
      const alvo = path.resolve(imp);
      if (alvo === base) return reservadas;
      if (alvo.startsWith(base + path.sep)) {
        // ignora o primeiro nivel que leva ate a pasta dos lotes (evita varrer
        // o cartao inteiro a cada poll e criar sessao da pasta-mae dos lotes)
        const first = path.relative(base, alvo).split(path.sep)[0];
        if (first) reservadas.add(first);
      }
    }
  } catch {}
  // Pasta da câmera DSLR (cabo direto): as fotos dela só viram sessão no
  // "Fechar sessão" — o watcher da drop zone nunca pode capturá-la.
  try {
    const dslr = pastaDslr();
    if (dslr) {
      const base = path.resolve(folder);
      const alvo = path.resolve(dslr);
      if (alvo !== base && alvo.startsWith(base + path.sep)) {
        const first = path.relative(base, alvo).split(path.sep)[0];
        if (first) reservadas.add(first);
      }
    }
  } catch {}
  return reservadas;
}

// ─── Importador de pasta de fotos (drop zone por sessão) ─────
// Regra: cada subpasta dentro de photosFolder = uma sessão. O outro
// programa salva as fotos do cliente numa subpasta nova; quando a pasta
// fica estável (sem alterações) o sidecar cria a sessão NATAL-XXXXX,
// importa as fotos (original + preview) e marca PRONTA. A subpasta do
// cliente NÃO é movida/removida (é do programa externo — se sumir, ele
// recria e gera sessões novas em loop). Pastas já importadas ficam
// registradas (pasta-importadas.json) e só geram sessão nova se o
// conteúdo mudar.
const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png']);
const SKIP_TAILS = ['.part', '.tmp', '.crdownload', '.download'];
// Reação rápida na chegada das fotos: varre a cada 900ms e importa com 3s
// sem mudança (antes 1500/8000 — dava 5-6s de atraso aparente). Segurança
// continua a mesma: qualquer troca de tamanho zera o cronômetro, arquivos
// <1KB ou com cauda .part/.tmp são ignorados, e a JANELA SÓ GARANTE que a
// cópia terminou — não mexe em qualidade: original entra byte a byte,
// preview é normalizado e a impressão usa o original a 300 DPI na venda.
const PHOTOS_POLL_MS = 900;
const PHOTOS_SETTLE_MS = 3000;
let photosWatcherTimer = null;
let dropState = new Map(); // subpasta -> { first, lastChange, names: {nome:size} }
let importingLock = false;
const preparandoSessoes = new Set(); // sessoes com previews sendo gerados em background

// Pastas de fotos JÁ importadas (abs path -> { id, snap }) — persistido em
// pasta-importadas.json p/ sobreviver a restart. Evita que a MESMA pasta
// gere sessões novas em loop (ex.: programa externo que recria a pasta ao
// perceber que ela sumiu). A pasta não é movida/removida pelo importer.
let pastaImportadas = readJson(PASTA_IMPORTADAS_FILE, {});
function savePastaImportadas() { try { writeJson(PASTA_IMPORTADAS_FILE, pastaImportadas); } catch {} }
const pastaPendentes = Object.keys(pastaImportadas).length;
if (pastaPendentes) console.log(`[natal-core] ${pastaPendentes} pasta(s) ja importadas (serao ignoradas se permanecerem na drop zone).`);

function ensurePhotosWatcher() {
  const folder = (machineConfig.photosFolder || '').trim();
  const importFolder = machineConfig.importSessoes !== false ? getImportFolder() : '';
  if (importFolder) {
    try { fs.mkdirSync(importFolder, { recursive: true }); } catch {}
  }
  if (photosWatcherTimer) { clearInterval(photosWatcherTimer); photosWatcherTimer = null; }
  if (!folder && !importFolder) { dropState.clear(); return; }
  photosWatcherTimer = setInterval(() => {
    const tarefas = [];
    if (folder) tarefas.push(scanPhotosFolder(folder));
    if (importFolder) tarefas.push(scanImportFolder(importFolder));
    Promise.all(tarefas).catch((e) => console.error('[natal-core] scan photos:', e.message));
  }, PHOTOS_POLL_MS);
}

function listImageEntries(dir) {
  return safeReadDir(dir)
    .filter((f) => {
      const low = f.toLowerCase();
      if (low.startsWith('.')) return false;
      if (SKIP_TAILS.some((t) => low.endsWith(t))) return false;
      return IMAGE_EXTS.has(path.extname(low));
    })
    .filter((f) => {
      try { return fs.statSync(path.join(dir, f)).size > 1024; } catch { return false; }
    });
}

function snapshotOf(dir) {
  const snap = {};
  for (const f of safeReadDir(dir)) {
    try { snap[f] = fs.statSync(path.join(dir, f)).size; } catch {}
  }
  return JSON.stringify(snap);
}

function dirStampOf(dir) {
  try { return fs.statSync(dir).mtimeMs || 0; } catch { return 0; }
}

function signatureOfEntries(entries) {
  return JSON.stringify(
    entries
      .map(([name, size]) => [String(name).toLowerCase(), Number(size) || 0])
      .sort((a, b) => a[0].localeCompare(b[0]))
  );
}

function sourceSignatureOf(dir, photos) {
  const entries = [];
  for (const file of photos) {
    try { entries.push([file, fs.statSync(path.join(dir, file)).size]); } catch {}
  }
  return signatureOfEntries(entries);
}

function sessionOriginalsSignature(dir) {
  const entries = [];
  for (const file of safeReadDir(path.join(dir, 'originais'))) {
    if (!IMAGE_EXTS.has(path.extname(file).toLowerCase())) continue;
    try { entries.push([file, fs.statSync(path.join(dir, 'originais', file)).size]); } catch {}
  }
  return signatureOfEntries(entries);
}

function findSessionForBatch(sub, subPath, photos) {
  const wanted = sourceSignatureOf(subPath, photos);
  let best = null;
  for (const sid of safeReadDir(SESSOES_DIR)) {
    const meta = readJson(sessaoMetaPath(sid), null);
    if (!meta || meta.importadaDe !== sub) continue;
    const dir = sessaoDir(sid);
    if (sessionOriginalsSignature(dir) !== wanted) continue;
    const ready = Number(meta.prontaEm) || 0;
    if (!best || ready > best.ready) best = { id: sid, ready };
  }
  return best;
}

// Reconstroi o registro a partir das sessoes existentes. Isso evita que uma
// perda/restauracao de pasta-importadas.json reimporte todos os lotes antigos
// e crie uma segunda sessao para cada um.
function reconcilePastaImportadas() {
  const importFolder = getImportFolder();
  if (!importFolder || !fs.existsSync(importFolder)) return 0;
  const byBatch = new Map();
  for (const sid of safeReadDir(SESSOES_DIR)) {
    const meta = readJson(sessaoMetaPath(sid), null);
    if (!meta || !meta.importadaDe) continue;
    const batchPath = path.join(importFolder, meta.importadaDe);
    let st;
    try { st = fs.statSync(batchPath); } catch { continue; }
    if (!st.isDirectory()) continue;
    const list = byBatch.get(meta.importadaDe) || [];
    list.push({ id: sid, ready: Number(meta.prontaEm) || 0, meta });
    byBatch.set(meta.importadaDe, list);
  }
  let changed = 0;
  for (const [batch, entries] of byBatch) {
    const batchPath = path.join(importFolder, batch);
    const key = path.resolve(batchPath);
    const atual = pastaImportadas[key];
    if (atual && typeof atual === 'object' && entries.some((item) => item.id === atual.id)) continue;
    entries.sort((a, b) => (b.ready - a.ready) || b.id.localeCompare(a.id));
    const escolhida = entries[0];
    pastaImportadas[key] = {
      id: escolhida.id,
      snap: snapshotOf(batchPath),
      dirStamp: dirStampOf(batchPath),
      importadaEm: escolhida.ready || Date.now(),
      reconciliada: true,
      preparando: !!escolhida.meta.preparando,
    };
    changed += 1;
  }
  if (changed) {
    savePastaImportadas();
    console.log(`[natal-core] pasta-importadas reconciliado: ${changed} lote(s)`);
  }
  return changed;
}

reconcilePastaImportadas();

function sessionCriadaEm(subPath, photos) {
  try {
    const folderBirth = fs.statSync(subPath).birthtimeMs;
    if (typeof folderBirth === 'number' && folderBirth > 0) return folderBirth;
  } catch {}
  let earliest = null;
  for (const f of photos) {
    try {
      const b = fs.statSync(path.join(subPath, f)).birthtimeMs;
      if (typeof b === 'number' && b > 0 && (earliest === null || b < earliest)) earliest = b;
    } catch {}
  }
  return earliest || Date.now();
}

async function scanPhotosFolder(folder) {
  if (importingLock) return;
  const now = Date.now();
  const reservadas = pastasReservadas(folder);
  let stampChanged = false;
  for (const sub of safeReadDir(folder)) {
    if (reservadas.has(sub)) continue;
    // pastas ocultas/temporarias (.tmp_importando_*) nunca sao sessoes
    if (sub.startsWith('.')) continue;
    const subPath = path.join(folder, sub);
    let st;
    try { st = fs.statSync(subPath); } catch { continue; }
    if (!st.isDirectory()) continue;

    const chave = path.resolve(subPath);
    const jaImportada = pastaImportadas[chave];
    const stamp = st.mtimeMs || 0;
    let snapAtual = null;
    const prev = dropState.get(sub);
    const reimportando = !!(prev && prev.reimportando);

    if (jaImportada && typeof jaImportada === 'object' && !jaImportada.parcial && !jaImportada.preparando && !jaImportada.cancelada) {
      if (jaImportada.dirStamp === stamp) continue;
      snapAtual = snapshotOf(subPath);
      if (jaImportada.snap === snapAtual) {
        jaImportada.dirStamp = stamp;
        stampChanged = true;
        continue;
      }
    }

    if (jaImportada && typeof jaImportada === 'object' && jaImportada.preparando) {
      if (!preparandoSessoes.has(jaImportada.id)) {
        void prepararSessaoEmSegundoPlano(jaImportada.id, subPath, sub);
      }
      continue;
    }

    // Pasta já importada (soma de fotos daquele cliente). NÃO mexemos nela —
    // o programa externo é dono da pasta: se ela sumir, ele recria e o
    // ping-pong (mover → recriar → nova sessão) recomeça. Mesmo conteúdo p/
    // já importado = ignora sempre. Só re-importa se o conteúdo MUDOU de
    // verdade (nova leva de fotos); registros antigos (sem snapshot, string)
    // nunca são re-importados p/ não refazer o loop.
    if (jaImportada) {
      if (snapAtual === null) snapAtual = snapshotOf(subPath);
      const mesmoConteudo = typeof jaImportada === 'object' && !!jaImportada.snap && jaImportada.snap === snapAtual;
      if (mesmoConteudo || reimportando === false) {
        if (mesmoConteudo) continue;
        // conteúdo mudou: reinicia a estabilização SEM atualizar o mapa (o
        // mapa só muda quando a nova leva for de fato importada).
        dropState.set(sub, { first: now, lastChange: now, snap: snapAtual, reimportando: true });
        continue;
      }
    }

    if (snapAtual === null) snapAtual = snapshotOf(subPath);

    const photos = listImageEntries(subPath);

    if (!prev) {
      dropState.set(sub, { first: now, lastChange: now, snap: snapAtual });
      continue;
    }
    if (prev.snap !== snapAtual) {
      dropState.set(sub, { ...prev, lastChange: now, snap: snapAtual });
      continue;
    }
    // sem mudanças; precisa de ≥1 foto e idade suficiente p/ não cortar cópia
    if (photos.length === 0) {
      if (now - prev.lastChange >= PHOTOS_SETTLE_MS) dropState.delete(sub);
      continue;
    }
    if (now - prev.lastChange < PHOTOS_SETTLE_MS) continue;

    importingLock = true;
    try {
      await importarSubpastaSessao(subPath, sub, photos, reimportando);
    } finally {
      importingLock = false;
    }
  }
  if (stampChanged) savePastaImportadas();
}

// ─── Lotes do cartao (pasta do importador embutido) ─────────
// Marcador de lote do importador. Versoes antigas gravavam `.natal_done`
// mesmo com downloads falhando; entao o marcador so vale se os arquivos
// listados existem (ou, no formato antigo, se a contagem confere).
function marcadorLoteCompleto(subPath) {
  const markerPath = path.join(subPath, '.natal_done');
  let data;
  try {
    data = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
  } catch {
    return false;
  }
  const files = data && data.files;
  if (files && typeof files === 'object' && Object.keys(files).length) {
    for (const name of Object.keys(files)) {
      try {
        const st = fs.statSync(path.join(subPath, name));
        if (!st.isFile() || st.size <= 0) return false;
      } catch {
        return false;
      }
    }
    return true;
  }
  const expected = Number(data && data.count) || 0;
  if (expected > 0) return listImageEntries(subPath).length >= expected;
  return true;
}

// ─── Lote chegando do outro PC (sessao parcial) ──────────────
// O importador baixa do outro PC foto a foto e só grava `.natal_done` no
// fim. Para o vendedor acompanhar, a sessão nasce na primeira foto e vai
// sendo completada (MESMO id) até o marcador final.
const IMPORT_STATUS_TTL_MS = 2000;
const LOTE_PARCIAL_RECENTE_MS = 30 * 60 * 1000;
let importStatusCache = { at: 0, data: null, promise: null };

async function getImporterStatus(ttlMs = IMPORT_STATUS_TTL_MS) {
  const agora = Date.now();
  if (importStatusCache.at && agora - importStatusCache.at < ttlMs) return importStatusCache.data;
  if (importStatusCache.promise) return importStatusCache.promise;
  const promessa = (async () => {
    try {
      const resp = await fetch(`${IMPORTER_BASE}/api/status`, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(5000),
      });
      const data = resp.ok ? await resp.json() : null;
      importStatusCache = { at: Date.now(), data, promise: null };
      return data;
    } catch {
      importStatusCache = { at: Date.now(), data: null, promise: null };
      return null;
    }
  })();
  importStatusCache.promise = promessa;
  return promessa;
}

// O lote só é criado parcialmente se o importador souber que ele existe
// (download em andamento ou listado pelo outro PC). Isso evita ressuscitar
// pasta velha/incompleta que ficou na drop zone.
function loteRecebendoInfo(sub, status) {
  if (!status || !status.ok) return null;
  const dl = status.download;
  if (dl && dl.batch === sub) {
    const total = Number(dl.total) || 0;
    return { total: total > 0 ? total : null, count: Number(dl.count) || 0, ativo: true };
  }
  const batches = Array.isArray(status.peer && status.peer.batches) ? status.peer.batches : [];
  const b = batches.find((x) => x && x.name === sub);
  if (b) return { total: Number(b.count) || null, count: 0, ativo: false };
  return null;
}

function nomesDoMarcador(subPath) {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(subPath, '.natal_done'), 'utf8'));
    return data && data.files && typeof data.files === 'object' ? Object.keys(data.files) : [];
  } catch { return []; }
}

function nomeDestinoFoto(file, usados) {
  const ext = path.extname(file).toLowerCase() === '.png' ? '.png' : '.jpg';
  const base = sanitizeSegment(path.basename(file, path.extname(file))) || 'foto';
  let nome = base + ext;
  let n = 2;
  while (usados.has(nome.toLowerCase())) nome = `${base}-${n++}${ext}`;
  return nome;
}

const HARDLINK_ORIGINALS = process.env.NATAL_HARDLINK_ORIGINALS !== '0';

function linkOrCopy(src, dest) {
  if (HARDLINK_ORIGINALS) {
    try {
      fs.linkSync(src, dest);
      return true;
    } catch {}
  }
  fs.copyFileSync(src, dest);
  return false;
}

async function copiarFotoParaSessao(id, subPath, file, destino) {
  const dir = sessaoDir(id);
  const ext = path.extname(destino).toLowerCase() === '.png' ? '.png' : '.jpg';
  const origPath = path.join(dir, 'originais', destino);
  const prevPath = path.join(dir, 'previews', destino);
  linkOrCopy(path.join(subPath, file), origPath);
  await criarPreviewLeve(origPath, prevPath, ext, 1);
  await criarThumbLeve(prevPath, path.join(dir, 'thumbs', destino), ext, 1);
}

// Copia só o que ainda não está na sessão. O mapa reg.fotos (origem -> nome
// final) é persistido para uma nova varredura/restart nunca duplicar foto.
//
// Cache em memória (nunca persistido, some com restart) das fotos já
// confirmadas no disco nesta execução. O watcher chama esta função a cada
// ~900ms enquanto a sessão está RECEBENDO; sem o cache, cada tick reconferia
// no disco TODAS as fotos já importadas até então (2 fs.existsSync por foto),
// um custo que crescia com o tamanho do lote e travava a importação de levas
// grandes. Uma vez confirmada, a foto não é reconferida de novo nesta mesma
// execução — se o arquivo for apagado por fora depois disso, só é detectado
// no próximo restart (mesma rede de segurança, só que por boot em vez de a
// cada 900ms).
const verificadosPorSessao = new Map();
async function importarFotosNaSessao(id, subPath, files, reg) {
  if (!reg.fotos || typeof reg.fotos !== 'object') reg.fotos = {};
  const dir = sessaoDir(id);
  let verificados = verificadosPorSessao.get(id);
  if (!verificados) { verificados = new Set(); verificadosPorSessao.set(id, verificados); }
  let usados = null;
  const garantirUsados = () => {
    if (usados) return usados;
    usados = new Set();
    try {
      for (const nome of safeReadDir(path.join(dir, 'previews'))) usados.add(nome.toLowerCase());
    } catch {}
    for (const destino of Object.values(reg.fotos)) usados.add(String(destino).toLowerCase());
    return usados;
  };
  const added = [];
  for (const file of files) {
    let destino = reg.fotos[file];
    if (destino) {
      if (verificados.has(destino)) continue;
      if (fs.existsSync(path.join(dir, 'previews', destino)) && fs.existsSync(path.join(dir, 'originais', destino))) {
        verificados.add(destino);
        continue;
      }
    }
    if (!destino) destino = nomeDestinoFoto(file, garantirUsados());
    try {
      await copiarFotoParaSessao(id, subPath, file, destino);
      reg.fotos[file] = destino;
      verificados.add(destino);
      garantirUsados().add(destino.toLowerCase());
      added.push(destino);
    } catch (e) {
      console.error(`[natal-core] Falha ao importar ${file} (${id}): ${e.message}`);
    }
  }
  return added;
}

async function criarSessaoParcial(subPath, sub, photos, info) {
  const id = nextSessionId();
  const dir = sessaoDir(id);
  fs.mkdirSync(path.join(dir, 'previews'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'thumbs'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'originais'), { recursive: true });
  const meta = {
    id,
    estado: ESTADOS.RECEBENDO,
    criadaEm: sessionCriadaEm(subPath, photos),
    fotosEsperadas: info && info.total ? info.total : null,
    operadorFotografo: 'PASTA',
    importadaDe: sub,
    importacaoParcial: true,
    recebendoDesde: Date.now(),
    ultimoProgressoEm: Date.now(),
  };
  writeJson(sessaoMetaPath(id), meta);
  const reg = {
    id,
    parcial: true,
    batch: sub,
    fotos: {},
    total: meta.fotosEsperadas,
    criadaEm: meta.criadaEm,
    snap: snapshotOf(subPath),
    dirStamp: dirStampOf(subPath),
  };
  pastaImportadas[path.resolve(subPath)] = reg;
  savePastaImportadas();
  const added = await importarFotosNaSessao(id, subPath, photos, reg);
  if (added.length) {
    meta.ultimoProgressoEm = Date.now();
    writeJson(sessaoMetaPath(id), meta);
  }
  reg.snap = snapshotOf(subPath);
  reg.dirStamp = dirStampOf(subPath);
  savePastaImportadas();
  dropState.delete('cartao:' + sub);
  emit('sessao:criada', { id });
  emit('sessao:status', {
    id,
    estado: ESTADOS.RECEBENDO,
    fotosQtd: getSessao(id).fotosQtd,
    fotosEsperadas: meta.fotosEsperadas || null,
  });
  console.log(`[natal-core] Sessao ${id} recebendo do outro PC (${getSessao(id).fotosQtd}${meta.fotosEsperadas ? '/' + meta.fotosEsperadas : ''}): ${sub}`);
  return reg;
}

async function atualizarSessaoParcial(reg, subPath, photos, total) {
  const meta = readJson(sessaoMetaPath(reg.id), null);
  if (!meta) return [];
  let mudou = false;
  if (total && Number(total) !== Number(reg.total)) {
    reg.total = Number(total);
    meta.fotosEsperadas = Number(total);
    mudou = true;
  }
  const added = await importarFotosNaSessao(reg.id, subPath, photos, reg);
  if (added.length) {
    meta.ultimoProgressoEm = Date.now();
    mudou = true;
  }
  if (!mudou) return added;
  writeJson(sessaoMetaPath(reg.id), meta);
  reg.snap = snapshotOf(subPath);
  reg.dirStamp = dirStampOf(subPath);
  savePastaImportadas();
  emit('sessao:status', {
    id: reg.id,
    estado: ESTADOS.RECEBENDO,
    fotosQtd: getSessao(reg.id).fotosQtd,
    fotosEsperadas: meta.fotosEsperadas || null,
  });
  return added;
}

async function finalizarSessaoParcial(reg, subPath) {
  if (!reg || !reg.id) return false;
  const meta = readJson(sessaoMetaPath(reg.id), null);
  if (!meta) return false;
  const photos = listImageEntries(subPath);
  await importarFotosNaSessao(reg.id, subPath, photos, reg);
  const faltando = photos.filter((f) => !reg.fotos[f]);
  if (faltando.length) return false; // tenta de novo na próxima varredura
  const marcador = nomesDoMarcador(subPath)
    .filter((n) => IMAGE_EXTS.has(path.extname(n).toLowerCase()));
  const importados = new Set(Object.keys(reg.fotos).map((n) => n.toLowerCase()));
  if (marcador.some((n) => !importados.has(n.toLowerCase()))) return false;
  const atual = getSessao(reg.id);
  meta.estado = ESTADOS.PRONTA;
  meta.fotosEsperadas = atual ? atual.fotosQtd : meta.fotosEsperadas;
  meta.prontaEm = Date.now();
  delete meta.importacaoParcial;
  delete meta.recebendoDesde;
  writeJson(sessaoMetaPath(reg.id), meta);
  reg.parcial = false;
  reg.total = meta.fotosEsperadas;
  reg.snap = snapshotOf(subPath);
  reg.dirStamp = dirStampOf(subPath);
  reg.importadaEm = Date.now();
  savePastaImportadas();
  dropState.delete('cartao:' + reg.batch);
  console.log(`[natal-core] Sessao ${reg.id} completa (${meta.fotosEsperadas} fotos): ${reg.batch}`);
  emit('sessao:concluida', { id: reg.id });
  emit('sessao:status', { id: reg.id, estado: ESTADOS.PRONTA, fotosQtd: meta.fotosEsperadas });
  return true;
}

// Cada subpasta com o marcador `.natal_done` (gravado pelo importador DEPOIS
// de copiar tudo) vira uma sessao PRONTA, sem esperar o programa externo.
// Sem o marcador, o lote ainda esta sendo copiado -> sessao RECEBENDO.
async function scanImportFolder(folder) {
  if (importingLock) return;
  const now = Date.now();
  let dslrPasta = '';
  try { dslrPasta = path.resolve(pastaDslr()); } catch {}
  let stampChanged = false;
  for (const sub of safeReadDir(folder)) {
    if (sub.startsWith('.') || sub.startsWith('_')) continue;
    const subPath = path.join(folder, sub);
    // A pasta da câmera direta pode estar dentro da pasta de lotes: nunca
    // deixa o watcher do cartão transformá-la em sessão.
    if (dslrPasta && path.resolve(subPath) === dslrPasta) continue;
    let st;
    try { st = fs.statSync(subPath); } catch { continue; }
    if (!st.isDirectory()) continue;

    const chave = path.resolve(subPath);
    const jaImportada = pastaImportadas[chave];
    const stamp = st.mtimeMs || 0;
    const registroEstavel = jaImportada && typeof jaImportada === 'object'
      && !jaImportada.parcial && !jaImportada.preparando && !jaImportada.cancelada;
    let snapAtual = null;
    if (registroEstavel && jaImportada.dirStamp === stamp) continue;
    const completo = marcadorLoteCompleto(subPath);
    if (registroEstavel) {
      if (!completo) {
        jaImportada.dirStamp = stamp;
        stampChanged = true;
        continue;
      }
      snapAtual = snapshotOf(subPath);
      if (jaImportada.snap === snapAtual) {
        jaImportada.dirStamp = stamp;
        stampChanged = true;
        continue;
      }
    }

    // Sessão parcial existente: vai completando com as fotos que chegaram.
    if (!completo && jaImportada && typeof jaImportada === 'object' && jaImportada.parcial) {
      if (jaImportada.cancelada) continue;
      importingLock = true;
      try {
        const status = await getImporterStatus();
        const info = loteRecebendoInfo(sub, status);
        const photos = listImageEntries(subPath);
        if (photos.length) {
          await atualizarSessaoParcial(jaImportada, subPath, photos, info && info.total);
        }
      } catch (e) {
        console.error(`[natal-core] Parcial ${sub}: ${e.message}`);
      } finally {
        importingLock = false;
      }
      continue;
    }

    if (completo) {
      if (jaImportada && typeof jaImportada === 'object' && jaImportada.cancelada) continue;
      // Marcador chegou: fecha a mesma sessão que já estava aparecendo.
      if (jaImportada && typeof jaImportada === 'object' && jaImportada.parcial) {
        importingLock = true;
        try {
          await finalizarSessaoParcial(jaImportada, subPath);
        } catch (e) {
          console.error(`[natal-core] Finalizar parcial ${sub}: ${e.message}`);
        } finally {
          importingLock = false;
        }
        continue;
      }

      // Se o sidecar caiu no meio da geração de previews, retoma em background
      // em vez de deixar a sessão presa em RECEBENDO.
      if (jaImportada && typeof jaImportada === 'object' && jaImportada.preparando) {
        if (!preparandoSessoes.has(jaImportada.id)) {
          void prepararSessaoEmSegundoPlano(jaImportada.id, subPath, sub);
        }
        continue;
      }

      if (snapAtual === null) snapAtual = snapshotOf(subPath);
      const mesmoConteudo = !!(jaImportada && typeof jaImportada === 'object' && jaImportada.snap === snapAtual);
      if (mesmoConteudo) continue;

      const stateKey = 'cartao:' + sub;
      const photos = listImageEntries(subPath);
      // Lote só com RAW/HEIC/vídeo: o sidecar não sabe servir — ignora (o
      // fotógrafo precisa exportar JPEG; o importador pode converter no cartao).
      if (photos.length === 0) continue;

      // O .natal_done é a prova de que o lote terminou de ser gravado. O
      // settle de 3s existia para pastas sem marcador; aqui só adicionava 3s
      // em cada lote.
      importingLock = true;
      try {
        await importarSubpastaSessao(subPath, sub, photos, !!jaImportada);
        if (pastaImportadas[chave]) dropState.delete(stateKey);
      } finally {
        importingLock = false;
      }
      continue;
    }

    // Sem marcador e sem sessão parcial: cria assim que a primeira foto
    // terminar e o importador souber que esse lote está chegando.
    if (jaImportada) continue; // lote antigo sem marcador (não ressuscita)
    const photos = listImageEntries(subPath);
    if (photos.length === 0) continue;
    if (now - (st.mtimeMs || 0) > LOTE_PARCIAL_RECENTE_MS) continue;
    importingLock = true;
    try {
      const status = await getImporterStatus();
      const info = loteRecebendoInfo(sub, status);
      if (info) await criarSessaoParcial(subPath, sub, photos, info);
    } catch (e) {
      console.error(`[natal-core] Parcial ${sub}: ${e.message}`);
    } finally {
      importingLock = false;
    }
  }
  if (stampChanged) savePastaImportadas();
}

// ─── Previews leves (vitrine do iPad) ────────────────────────
// A impressão e o envio digital usam SEMPRE `originais` (vendas.html), então o
// preview pode ser pequeno: ele é só o que aparece na tela do tablet. Antes o
// importador copiava o original inteiro como preview (2–4 MB por foto) e uma
// sessão de 10 fotos travava o iPad. Aqui reduzimos para um JPEG leve usando o
// System.Drawing do Windows (sem dependência nova). Se a redução falhar, cai na
// cópia antiga para nunca deixar a sessão sem preview.
const PREVIEW_MAX_DIM = Math.max(400, parseInt(process.env.NATAL_PREVIEW_MAX, 10) || 1100);
const PREVIEW_QUALITY = Math.min(95, Math.max(50, parseInt(process.env.NATAL_PREVIEW_QUALITY, 10) || 80));
const PREVIEW_SKIP_BYTES = 300 * 1024; // já é leve o bastante; evita reprocessar a cada boot
const PREVIEW_CONCURRENCY = Math.max(1, parseInt(process.env.NATAL_PREVIEW_CONCURRENCY, 10) || 2);
const PREVIEW_BIG_BYTES = Math.max(1, parseInt(process.env.NATAL_PREVIEW_BIG_BYTES, 10) || 4 * 1024 * 1024);
// Miniaturas da vitrine/grade: o iPad não precisa da foto de 1100 px para
// mostrar um card de 240 px. Geramos um JPEG bem menor a partir do preview
// (sem decodificar o original de novo). A rota /api/fotos/thumbs cai no
// preview se a miniatura ainda não existir (migração em background).
const THUMB_MAX_DIM = Math.max(160, parseInt(process.env.NATAL_THUMB_MAX, 10) || 360);
const THUMB_QUALITY = Math.min(90, Math.max(40, parseInt(process.env.NATAL_THUMB_QUALITY, 10) || 70));

// Fotos grandes (26 MP ~ 7 MB) decodificadas por 3 PowerShell ao mesmo tempo
// estouravam a memória e caíam no fallback (preview = cópia do original). Aqui
// limitamos os processos simultâneos e damos vaga exclusiva para as grandes;
// o import e a migração compartilham o mesmo semáforo.
let previewAtivos = 0;
const previewFila = [];
// `prioridade` 1 = sessão ao vivo (fechar da câmera/import do cartão);
// 0 = migração de fundo. A fila atende primeiro quem tem prioridade maior e,
// dentro da mesma prioridade, mantém a ordem de chegada. Sem isso a migração
// de previews antigos que roda no boot segurava o semáforo por minutos e o
// "Fechar sessão" da câmera ficava esperando na fila.
function previewPeso(peso) {
  const n = Number(peso) || 1;
  return Math.max(1, Math.min(PREVIEW_CONCURRENCY, n));
}
function previewCabe(peso) {
  return previewAtivos + peso <= PREVIEW_CONCURRENCY;
}
function previewDrenar() {
  while (previewFila.length) {
    // Prioridade estrita: enquanto houver sessão ao vivo na fila, a migração
    // de fundo não ocupa vaga (nem a última que a foto grande precisa).
    let melhor = -Infinity;
    for (const item of previewFila) {
      if (item.prioridade > melhor) melhor = item.prioridade;
    }
    let escolhido = -1;
    for (let i = 0; i < previewFila.length; i++) {
      const item = previewFila[i];
      if (item.prioridade !== melhor || !previewCabe(item.peso)) continue;
      escolhido = i;
      break;
    }
    if (escolhido === -1) return;
    const [item] = previewFila.splice(escolhido, 1);
    previewAtivos += item.peso;
    item.resolve();
  }
}
function previewAdquirir(peso, prioridade = 0) {
  const p = previewPeso(peso);
  return new Promise((resolve) => {
    previewFila.push({ peso: p, prioridade: Number(prioridade) || 0, resolve });
    previewDrenar();
  });
}
function previewLiberar(peso) {
  previewAtivos = Math.max(0, previewAtivos - previewPeso(peso));
  previewDrenar();
}
async function comPreviewSlot(srcSize, fn, prioridade = 0) {
  const peso = srcSize >= PREVIEW_BIG_BYTES ? PREVIEW_CONCURRENCY : 1;
  await previewAdquirir(peso, prioridade);
  try {
    return await fn();
  } finally {
    previewLiberar(peso);
  }
}

function gerarDerivado(src, dst, ext, maxDim, quality) {
  const png = String(ext).toLowerCase() === '.png';
  // Aspas simples do PowerShell = literal (não interpola $ nem trata \ como
  // escape); aspas simples internas são duplicadas.
  const psStr = (s) => "'" + String(s).replace(/'/g, "''") + "'";
  const linhas = [
    'Add-Type -AssemblyName System.Drawing',
    // Previews rodam em prioridade Idle: se o PDV estiver compondo/enviando a
    // foto da impressao ao mesmo tempo, o Windows da CPU a venda primeiro.
    'try { [System.Diagnostics.Process]::GetCurrentProcess().PriorityClass = [System.Diagnostics.ProcessPriorityClass]::Idle } catch {}',
    '$ErrorActionPreference = "Stop"',
    `$src = ${psStr(src)}`,
    `$dst = ${psStr(dst)}`,
    `$max = ${maxDim}`,
    '$img = $null; $bmp = $null; $g = $null',
    'try {',
    '  $img = [System.Drawing.Image]::FromFile($src)',
    '  $scale = [Math]::Min(1.0, $max / [Math]::Max($img.Width, $img.Height))',
    '  $w = [int][Math]::Max(1, [Math]::Round($img.Width * $scale))',
    '  $h = [int][Math]::Max(1, [Math]::Round($img.Height * $scale))',
    '  $bmp = New-Object System.Drawing.Bitmap($w, $h)',
    '  $g = [System.Drawing.Graphics]::FromImage($bmp)',
    '  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic',
    '  $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality',
    '  $g.DrawImage($img, 0, 0, $w, $h)',
    // Mantém o tag EXIF de orientação: o preview fica com os mesmos pixels do
    // original (só reduzidos) e o navegador continua girando como antes. Sem
    // isso, foto de retrato apareceria deitada na tela do iPad.
    '  try { $op = $img.GetPropertyItem(0x0112); $bmp.SetPropertyItem($op) } catch {}',
  ];
  if (png) {
    linhas.push('  $bmp.Save($dst, [System.Drawing.Imaging.ImageFormat]::Png)');
  } else {
    linhas.push(
      "  $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' }",
      '  $ep = New-Object System.Drawing.Imaging.EncoderParameters(1)',
      `  $ep.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, [long]${quality})`,
      '  $bmp.Save($dst, $codec, $ep)',
    );
  }
  linhas.push(
    '} finally {',
    '  if ($g) { $g.Dispose() }',
    '  if ($bmp) { $bmp.Dispose() }',
    '  if ($img) { $img.Dispose() }',
    '}',
  );
  const script = linhas.join('\r\n');
  return new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { windowsHide: true, timeout: 120000 },
      (err, stdout, stderr) => {
        if (err) reject(new Error(String(stderr || err.message).trim()));
        else resolve();
      },
    );
  });
}

function gerarPreviewLeve(src, dst, ext) {
  return gerarDerivado(src, dst, ext, PREVIEW_MAX_DIM, PREVIEW_QUALITY);
}

// Gera o preview leve a partir do original; em caso de falha, copia o original
// (comportamento antigo) para a sessão não ficar sem preview.
async function criarPreviewLeve(srcPath, prevPath, ext, prioridade = 0) {
  const tmp = path.join(path.dirname(prevPath), `.tmp-${process.pid}-${Date.now()}-${path.basename(prevPath)}`);
  let srcSize = 0;
  try { srcSize = fs.statSync(srcPath).size; } catch {}
  let ultimoErro = null;
  for (let tentativa = 1; tentativa <= 2; tentativa++) {
    try {
      await comPreviewSlot(srcSize, () => gerarPreviewLeve(srcPath, tmp, ext), prioridade);
      for (let i = 0; ; i++) {
        try { fs.renameSync(tmp, prevPath); return; } catch (e) {
          if (i >= 3) throw e;
          await new Promise((r) => setTimeout(r, 200));
        }
      }
    } catch (e) {
      ultimoErro = e;
      try { fs.rmSync(tmp, { force: true }); } catch {}
      if (tentativa < 2) await new Promise((r) => setTimeout(r, 500));
    }
  }
  const mesmo = path.resolve(srcPath) === path.resolve(prevPath);
  console.error(`[natal-core] Preview leve falhou (${path.basename(prevPath)})${mesmo ? '' : ', usando copia'}: ${ultimoErro ? ultimoErro.message : 'erro desconhecido'}`);
  if (!mesmo) fs.copyFileSync(srcPath, prevPath);
}

// Miniatura leve (grade/vitrine). Diferente do preview, não tem fallback de
// cópia: se falhar, a rota serve o preview e a próxima migração retenta.
async function criarThumbLeve(srcPath, thumbPath, ext, prioridade = 0) {
  try {
    const srcStat = fs.statSync(srcPath);
    try {
      const stThumb = fs.statSync(thumbPath);
      if (stThumb.isFile() && stThumb.size > 0 && stThumb.mtimeMs >= srcStat.mtimeMs) return;
    } catch {}
    fs.mkdirSync(path.dirname(thumbPath), { recursive: true });
    const tmp = path.join(path.dirname(thumbPath), `.tmp-${process.pid}-${Date.now()}-${path.basename(thumbPath)}`);
    let ultimoErro = null;
    for (let tentativa = 1; tentativa <= 2; tentativa++) {
      try {
        await comPreviewSlot(1, () => gerarDerivado(srcPath, tmp, ext, THUMB_MAX_DIM, THUMB_QUALITY), prioridade);
        fs.renameSync(tmp, thumbPath);
        return;
      } catch (e) {
        ultimoErro = e;
        try { fs.rmSync(tmp, { force: true }); } catch {}
        if (tentativa < 2) await new Promise((r) => setTimeout(r, 250));
      }
    }
    console.error(`[natal-core] Miniatura falhou (${path.basename(thumbPath)}): ${ultimoErro ? ultimoErro.message : 'erro desconhecido'}`);
  } catch (e) {
    console.error(`[natal-core] Miniatura falhou (${path.basename(thumbPath)}): ${e.message}`);
  }
}

// ─── Previews em lote (background) ───────────────────────────
// Um processo PowerShell por lote, em vez de dois processos por foto. O
// gargalo antigo era o startup do PowerShell: 72 fotos levavam ~73s mesmo
// com 2 processos simultâneos. Aqui cada worker decodifica uma foto por vez e
// gera preview + thumb no mesmo processo, sem bloquear a criação da sessão.
const PREVIEW_WORKERS = Math.max(1, Math.min(2, parseInt(process.env.NATAL_PREVIEW_WORKERS, 10) || 2));

function lerResultadoLotePreview(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    const data = JSON.parse(raw);
    return Array.isArray(data) ? data : (data ? [data] : []);
  } catch {
    return [];
  }
}

function executarLotePreview(items) {
  return new Promise((resolve) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'natal-preview-'));
    const manifest = path.join(tmp, 'itens.json');
    const result = path.join(tmp, 'resultado.json');
    const scriptPath = path.join(tmp, 'gerar.ps1');
    const script = `param(
  [string]$Manifest,
  [string]$Result,
  [int]$PreviewMax = 1100,
  [int]$PreviewQuality = 80,
  [int]$ThumbMax = 360,
  [int]$ThumbQuality = 70
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try { [System.Diagnostics.Process]::GetCurrentProcess().PriorityClass = [System.Diagnostics.ProcessPriorityClass]::Idle } catch {}
Add-Type -AssemblyName System.Drawing
$items = Get-Content -LiteralPath $Manifest -Raw -Encoding UTF8 | ConvertFrom-Json
$jpegCodec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1
$out = New-Object System.Collections.ArrayList
foreach ($it in @($items)) {
  $src = [string]$it.src
  $ok = $true
  $err = ''
  $img = $null
  try {
    $img = [System.Drawing.Image]::FromFile($src)
    $png = ([IO.Path]::GetExtension($src).ToLowerInvariant() -eq '.png')
    $specs = @(
      @{ dst = [string]$it.preview; max = $PreviewMax; quality = $PreviewQuality },
      @{ dst = [string]$it.thumb; max = $ThumbMax; quality = $ThumbQuality }
    )
    foreach ($spec in $specs) {
      $dst = [string]$spec.dst
      $dir = [IO.Path]::GetDirectoryName($dst)
      if ($dir) { [IO.Directory]::CreateDirectory($dir) | Out-Null }
      $tmpFile = $dst + '.tmp-' + $PID + '-' + [Guid]::NewGuid().ToString('N')
      $bmp = $null
      $g = $null
      try {
        $max = [int]$spec.max
        $scale = [Math]::Min(1.0, $max / [Math]::Max($img.Width, $img.Height))
        $w = [int][Math]::Max(1, [Math]::Round($img.Width * $scale))
        $h = [int][Math]::Max(1, [Math]::Round($img.Height * $scale))
        $bmp = New-Object System.Drawing.Bitmap($w, $h)
        $g = [System.Drawing.Graphics]::FromImage($bmp)
        $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
        $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
        $g.DrawImage($img, 0, 0, $w, $h)
        try { $op = $img.GetPropertyItem(0x0112); $bmp.SetPropertyItem($op) } catch {}
        if ($png) {
          $bmp.Save($tmpFile, [System.Drawing.Imaging.ImageFormat]::Png)
        } else {
          $ep = New-Object System.Drawing.Imaging.EncoderParameters(1)
          $ep.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, [long]$spec.quality)
          $bmp.Save($tmpFile, $jpegCodec, $ep)
          $ep.Dispose()
        }
        Move-Item -LiteralPath $tmpFile -Destination $dst -Force
      } catch {
        try { Remove-Item -LiteralPath $tmpFile -Force -ErrorAction SilentlyContinue } catch {}
        throw
      } finally {
        if ($g) { $g.Dispose() }
        if ($bmp) { $bmp.Dispose() }
      }
    }
  } catch {
    $ok = $false
    $err = $_.Exception.Message
  } finally {
    if ($img) { $img.Dispose() }
  }
  [void]$out.Add([pscustomobject]@{ src = $src; ok = $ok; error = $err })
}
$json = (@($out) | ConvertTo-Json -Compress)
[IO.File]::WriteAllText($Result, $json, (New-Object System.Text.UTF8Encoding($false)))
`;
    fs.writeFileSync(manifest, JSON.stringify(items), 'utf8');
    fs.writeFileSync(scriptPath, script, 'utf8');
    execFile(
      'powershell.exe',
      [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath,
        '-Manifest', manifest, '-Result', result,
        '-PreviewMax', String(PREVIEW_MAX_DIM), '-PreviewQuality', String(PREVIEW_QUALITY),
        '-ThumbMax', String(THUMB_MAX_DIM), '-ThumbQuality', String(THUMB_QUALITY),
      ],
      { windowsHide: true, timeout: 300000 },
      (err) => {
        const results = lerResultadoLotePreview(result);
        try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
        resolve({ err, results });
      },
    );
  });
}

async function gerarDerivadosSessao(id, nomes, opcoes = {}) {
  const prioridade = Number(opcoes.prioridade) || 0;
  const dir = sessaoDir(id);
  const itens = [];
  let temGrande = false;
  for (const nome of nomes) {
    const src = path.join(dir, 'originais', nome);
    const preview = path.join(dir, 'previews', nome);
    const thumb = path.join(dir, 'thumbs', nome);
    let st;
    try { st = fs.statSync(src); } catch { continue; }
    if (!st.isFile() || st.size <= 0) continue;
    try {
      // Retomada após queda: não refaz o que já está completo.
      if (fs.statSync(preview).size > 0 && fs.statSync(thumb).size > 0) continue;
    } catch {}
    itens.push({
      src,
      preview,
      thumb,
      ext: path.extname(nome).toLowerCase(),
      size: st.size,
    });
    if (st.size >= PREVIEW_BIG_BYTES) temGrande = true;
  }
  if (!itens.length) return;

  // Fotos grandes decodificam sozinhas (mesma regra do semáforo antigo).
  const workers = temGrande
    ? 1
    : Math.max(1, Math.min(PREVIEW_WORKERS, PREVIEW_CONCURRENCY, itens.length));
  const peso = temGrande ? PREVIEW_CONCURRENCY : 1;
  const lotes = Array.from({ length: workers }, () => []);
  itens.sort((a, b) => b.size - a.size);
  itens.forEach((item, i) => lotes[i % workers].push(item));

  for (let i = 0; i < workers; i++) await previewAdquirir(peso, prioridade);
  let resultados = [];
  try {
    resultados = await Promise.all(lotes.map((lote) => executarLotePreview(lote)));
  } finally {
    for (let i = 0; i < workers; i++) previewLiberar(peso);
  }

  const ok = new Set();
  for (const res of resultados) {
    for (const item of res.results || []) {
      if (item && item.ok) ok.add(path.resolve(String(item.src)));
    }
  }
  for (const item of itens) {
    if (ok.has(path.resolve(item.src))) continue;
    // Falha isolada no lote: repete só esse arquivo pelo caminho antigo.
    try {
      await criarPreviewLeve(item.src, item.preview, item.ext, prioridade);
      await criarThumbLeve(item.preview, item.thumb, item.ext, prioridade);
    } catch (e) {
      console.error(`[natal-core] Preview em lote falhou (${path.basename(item.src)}): ${e.message}`);
    }
  }
  // Nunca deixa a sessão sem preview: a rota de thumbs cai no preview.
  for (const item of itens) {
    try {
      if (!fs.existsSync(item.preview)) fs.copyFileSync(item.src, item.preview);
    } catch {}
  }
}

async function prepararSessaoEmSegundoPlano(id, subPath, sub, opcoes = {}) {
  if (!id || preparandoSessoes.has(id)) return;
  preparandoSessoes.add(id);
  const chave = path.resolve(subPath);
  try {
    const dir = sessaoDir(id);
    const nomes = safeReadDir(path.join(dir, 'originais'))
      .filter((nome) => IMAGE_EXTS.has(path.extname(nome).toLowerCase()));
    // Sessão ao vivo tem prioridade sobre a migração de fundo.
    await gerarDerivadosSessao(id, nomes, { prioridade: 1 });
    if (opcoes.apenasDerivados) {
      console.log(`[natal-core] Sessao ${id}: previews leves prontos (${nomes.length} fotos): ${sub}`);
      return;
    }

    const meta = readJson(sessaoMetaPath(id), null);
    if (!meta) return;
    meta.estado = ESTADOS.PRONTA;
    meta.fotosEsperadas = nomes.length;
    meta.prontaEm = Date.now();
    delete meta.preparando;
    delete meta.importacaoParcial;
    delete meta.recebendoDesde;
    writeJson(sessaoMetaPath(id), meta);

    const reg = pastaImportadas[chave];
    if (reg && typeof reg === 'object') {
      reg.preparando = false;
      reg.importadaEm = Date.now();
      reg.snap = snapshotOf(subPath);
      reg.dirStamp = dirStampOf(subPath);
      savePastaImportadas();
    }
    dropState.delete('cartao:' + sub);
    dropState.delete(sub);
    emit('sessao:concluida', { id });
    emit('sessao:status', {
      id,
      estado: ESTADOS.PRONTA,
      fotosQtd: getSessao(id).fotosQtd,
    });
    console.log(`[natal-core] Sessao ${id} pronta (${nomes.length} fotos): ${sub}`);
  } catch (e) {
    console.error(`[natal-core] Preparo da sessao ${id} falhou: ${e.message}`);
    if (opcoes.apenasDerivados) return; // sessão já está PRONTA (preview = original)
    // Mesmo com falha, tira a sessão de RECEBENDO para não travar a tela.
    try {
      const meta = readJson(sessaoMetaPath(id), null);
      if (meta) {
        meta.estado = ESTADOS.PRONTA;
        meta.prontaEm = Date.now();
        delete meta.preparando;
        writeJson(sessaoMetaPath(id), meta);
        const reg = pastaImportadas[chave];
        if (reg && typeof reg === 'object') {
          reg.preparando = false;
          savePastaImportadas();
        }
        emit('sessao:concluida', { id });
        emit('sessao:status', { id, estado: ESTADOS.PRONTA, fotosQtd: getSessao(id).fotosQtd });
      }
    } catch {}
  } finally {
    preparandoSessoes.delete(id);
  }
}

async function importarSubpastaSessao(subPath, sub, photos, reimportando) {
  // Re-settle que voltou ao conteúdo JÁ importado (mudança transitória):
  // não cria sessão duplicada.
  if (reimportando) {
    const chave = path.resolve(subPath);
    const ant = pastaImportadas[chave];
    if (ant && typeof ant === 'object' && ant.snap === snapshotOf(subPath)) {
      dropState.delete(sub);
      dropState.delete('cartao:' + sub);
      return;
    }
  }
  if (!reimportando) {
    const existente = findSessionForBatch(sub, subPath, photos);
    if (existente) {
      const chave = path.resolve(subPath);
      pastaImportadas[chave] = {
        id: existente.id,
        snap: snapshotOf(subPath),
        dirStamp: dirStampOf(subPath),
        importadaEm: Date.now(),
        reutilizada: true,
      };
      savePastaImportadas();
      dropState.delete(sub);
      dropState.delete('cartao:' + sub);
      console.log(`[natal-core] Lote ${sub} ja tem sessao ${existente.id}; nao duplicou`);
      return existente.id;
    }
  }

  const id = nextSessionId();
  const dir = sessaoDir(id);
  fs.mkdirSync(path.join(dir, 'previews'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'thumbs'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'originais'), { recursive: true });

  // Fase 1: só copia os originais (hardlink quando possível). É rápido e não
  // depende de PowerShell. Assim que a sessão existe, o PDV já a mostra em
  // RECEBENDO; a geração de previews roda em background.
  const imported = [];
  for (const file of photos) {
    const ext = path.extname(file).toLowerCase() === '.png' ? '.png' : '.jpg';
    const base = sanitizeSegment(path.basename(file, path.extname(file))) || 'foto';
    const name = base + ext;
    const srcPath = path.join(subPath, file);
    try {
      linkOrCopy(srcPath, path.join(dir, 'originais', name));
      imported.push(name);
    } catch (e) {
      console.error(`[natal-core] Falha ao importar ${file}: ${e.message}`);
    }
  }
  if (imported.length === 0) return;

  const meta = {
    id,
    estado: ESTADOS.RECEBENDO,
    criadaEm: sessionCriadaEm(subPath, photos),
    fotosEsperadas: imported.length,
    operadorFotografo: 'PASTA',
    importadaDe: sub,
    preparando: true,
    recebendoDesde: Date.now(),
    ultimoProgressoEm: Date.now(),
  };
  writeJson(sessaoMetaPath(id), meta);

  // Registra como importada com o snapshot do conteúdo. A pasta NÃO é movida
  // nem removida: pertence ao programa externo que alimenta a drop zone — se
  // ela sumir, ele a recria e o loop recomeça.
  pastaImportadas[path.resolve(subPath)] = {
    id,
    snap: snapshotOf(subPath),
    dirStamp: dirStampOf(subPath),
    importadaEm: Date.now(),
    preparando: true,
  };
  savePastaImportadas();
  dropState.delete(sub);
  dropState.delete('cartao:' + sub);

  emit('sessao:criada', { id });
  emit('sessao:status', {
    id,
    estado: ESTADOS.RECEBENDO,
    fotosQtd: 0,
    fotosEsperadas: imported.length,
  });
  console.log(`[natal-core] Sessao ${id} criada (${imported.length} fotos), gerando previews em background: ${sub}`);

  void prepararSessaoEmSegundoPlano(id, subPath, sub);
  return id;
}

// ─── Câmera DSLR direta (digiCamControl no PC da venda) ──────
// Modalidade "cabo 100% direto": o fotógrafo dispara pelo botão da câmera e o
// digiCamControl grava o JPEG numa pasta local. Nada de cartão/importador. A
// sessão NATAL só nasce quando o operador clica em "Fechar sessão": aí as fotos
// da pasta são COPIADAS para a sessão (a pasta do digiCam é arquivada em
// backup e limpa para a próxima sessão) e os previews são gerados em background.
const DSLR_EXTS = new Set(['.jpg', '.jpeg', '.png']);
const DSLR_SETTLE_MS = 1000; // arquivo parado por 1s = gravação concluída
const DSLR_CLOSE_TIMEOUT_MS = 8000; // espera máx. no "Fechar sessão"
let dslrSeen = new Map(); // nome -> { size, mtimeMs, stableAt }
let dslrFolderCache = '';
let dslrDetectCache = { at: 0, folder: '' };
let dslrClosing = false;
let dslrWebCache = { at: 0, online: false };

// Pasta onde o digiCamControl salva (settings.json em ProgramData). Lê a
// sessão ativa (DefaultSessionName) e cai no padrão Pictures\digiCamControl.
function pastaDigiCamControl() {
  const programData = String(process.env.ProgramData || process.env.PROGRAMDATA || '').trim();
  const userProfile = String(process.env.USERPROFILE || os.homedir() || '').trim();
  let nomeSessao = '';
  if (programData) {
    const cfg = readJson(path.join(programData, 'digiCamControl', 'settings.json'), null);
    if (cfg && cfg.DefaultSessionName) nomeSessao = String(cfg.DefaultSessionName).trim();
  }
  const raiz = userProfile ? path.join(userProfile, 'Pictures', 'digiCamControl') : '';
  if (!raiz) return '';
  return path.join(raiz, nomeSessao || 'Session1');
}
function dslrConfigurado() {
  return !!String(machineConfig.dslrFolder || '').trim() || !!String(process.env.NATAL_DSLR_FOLDER || '').trim();
}
function dslrHabilitado() {
  // Modo "cabo direto" só vale quando o PDV marcou a opção (o botão do painel
  // também grava dslrEnabled=true). Ter pasta configurada NÃO liga o modo: era
  // isso que abria o CameraControl no boot sem o operador pedir.
  return machineConfig.dslrEnabled === true;
}
// Pasta efetiva das fotos da câmera: env > config da máquina > digiCamControl.
// NUNCA cria a pasta do digiCamControl se ela não existir (ele a recria no
// próximo disparo); só a versão customizada é criada para não falhar o scan.
function pastaDslr() {
  const env = String(process.env.NATAL_DSLR_FOLDER || '').trim();
  if (env) return env;
  const custom = String(machineConfig.dslrFolder || '').trim();
  if (custom) return custom;
  const agora = Date.now();
  if (dslrDetectCache.folder && agora - dslrDetectCache.at < 10000) return dslrDetectCache.folder;
  const detectada = pastaDigiCamControl();
  dslrDetectCache = { at: agora, folder: detectada };
  return detectada;
}
function scanDslr() {
  const pasta = pastaDslr();
  if (!pasta) return { folder: '', exists: false, photos: [], pending: 0 };
  let existe = false;
  try { existe = fs.statSync(pasta).isDirectory(); } catch { existe = false; }
  if (!existe) return { folder: pasta, exists: false, photos: [], pending: 0 };
  const agora = Date.now();
  const fotos = [];
  let pendentes = 0;
  const vistos = new Set();
  for (const nome of safeReadDir(pasta)) {
    const low = nome.toLowerCase();
    if (low.startsWith('.') || low.startsWith('~')) continue;
    if (SKIP_TAILS.some((t) => low.endsWith(t))) continue;
    if (!DSLR_EXTS.has(path.extname(low))) continue;
    let st;
    try { st = fs.statSync(path.join(pasta, nome)); } catch { continue; }
    if (!st.isFile() || st.size <= 1024) continue;
    vistos.add(nome);
    const ant = dslrSeen.get(nome);
    if (!ant || ant.size !== st.size || ant.mtimeMs !== st.mtimeMs) {
      dslrSeen.set(nome, { size: st.size, mtimeMs: st.mtimeMs, stableAt: agora });
      pendentes += 1;
      continue;
    }
    if (agora - ant.stableAt < DSLR_SETTLE_MS) { pendentes += 1; continue; }
    fotos.push({ name: nome, size: st.size, mtimeMs: st.mtimeMs });
  }
  for (const chave of Array.from(dslrSeen.keys())) if (!vistos.has(chave)) dslrSeen.delete(chave);
  fotos.sort((a, b) => (a.mtimeMs - b.mtimeMs) || a.name.localeCompare(b.name));
  return { folder: pasta, exists: true, photos: fotos, pending: pendentes };
}
function processoDigiCam() {
  return new Promise((resolve) => {
    execFile('tasklist', ['/FI', 'IMAGENAME eq CameraControl.exe', '/NH'], { windowsHide: true, timeout: 4000 }, (err, stdout) => {
      if (err) return resolve(false);
      resolve(/CameraControl\.exe/i.test(String(stdout || '')));
    });
  });
}
function digiCamOnline() {
  const agora = Date.now();
  if (agora - dslrWebCache.at < 6000) return Promise.resolve(dslrWebCache.online);
  return new Promise((resolve) => {
    const terminar = (online) => {
      dslrWebCache = { at: Date.now(), online: !!online };
      if (online) return resolve(true);
      // Sem webserver pode ser que ele esteja aberto com a porta desligada.
      processoDigiCam().then((aberto) => {
        if (aberto) dslrWebCache = { at: Date.now(), online: true };
        resolve(aberto);
      });
    };
    try {
      const req = http.get({ host: '127.0.0.1', port: 5513, path: '/', timeout: 1200 }, (res) => {
        res.resume();
        terminar(true);
      });
      req.on('timeout', () => { try { req.destroy(); } catch {} terminar(false); });
      req.on('error', () => terminar(false));
    } catch { terminar(false); }
  });
}
function statusDslr() {
  const scan = scanDslr();
  const fotos = scan.photos.map((f) => ({ name: f.name, size: f.size, mtime: f.mtimeMs }));
  return Promise.resolve(digiCamOnline()).then((online) => ({
    success: true,
    enabled: dslrHabilitado(),
    configurado: dslrConfigurado() || scan.exists,
    folder: scan.folder,
    exists: scan.exists,
    online,
    closing: dslrClosing,
    count: fotos.length,
    pending: scan.pending,
    total: fotos.length + scan.pending,
    photos: fotos.slice(-60),
  }));
}
// Cria a sessão a partir da pasta da câmera. A ORDEM do disparo é a ordem dos
// mtime, então as fotos entram prefixadas (f0001_...), diferente do importador
// de cartão (que usa o nome original do arquivo).
async function criarSessaoDslr(fotos, pasta) {
  const id = nextSessionId();
  const dir = sessaoDir(id);
  fs.mkdirSync(path.join(dir, 'previews'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'thumbs'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'originais'), { recursive: true });
  const importadas = [];
  fotos.forEach((foto, idx) => {
    const ext = path.extname(foto.name).toLowerCase() === '.png' ? '.png' : '.jpg';
    const base = sanitizeSegment(path.basename(foto.name, path.extname(foto.name))) || 'foto';
    const destino = `f${String(idx + 1).padStart(4, '0')}_${base}${ext}`;
    try {
      linkOrCopy(path.join(pasta, foto.name), path.join(dir, 'originais', destino));
      importadas.push({ origem: foto.name, destino, mtimeMs: foto.mtimeMs });
    } catch (e) {
      console.error(`[natal-core] DSLR: falha ao copiar ${foto.name}: ${e.message}`);
    }
  });
  if (!importadas.length) return null;
  // Deixa a sessão utilizável na hora: o preview começa como cópia do original
  // (JPEG válido, já com orientação EXIF) e a versão leve + miniatura são
  // geradas em background. Antes o "Fechar sessão" esperava o PowerShell
  // reduzir todas as fotos (e podia esperar a migração de fundo por minutos).
  // Cópia (não hardlink) para o lote conseguir substituir o preview sem
  // disputar o handle aberto do original.
  for (const imp of importadas) {
    try {
      fs.copyFileSync(path.join(dir, 'originais', imp.destino), path.join(dir, 'previews', imp.destino));
    } catch (e) {
      console.error(`[natal-core] DSLR: preview inicial de ${imp.destino}: ${e.message}`);
    }
  }
  const criadaEm = importadas.reduce((min, f) => Math.min(min, f.mtimeMs || Date.now()), Date.now());
  const meta = {
    id,
    estado: ESTADOS.PRONTA,
    criadaEm,
    prontaEm: Date.now(),
    fotosEsperadas: importadas.length,
    operadorFotografo: 'DSLR',
    importadaDe: 'dslr',
    origem: 'dslr',
  };
  writeJson(sessaoMetaPath(id), meta);
  emit('sessao:criada', { id });
  emit('sessao:concluida', { id });
  emit('sessao:status', { id, estado: ESTADOS.PRONTA, fotosQtd: importadas.length });
  console.log(`[natal-core] Sessao ${id} criada pela camera (${importadas.length} fotos), previews leves em background: ${pasta}`);
  void prepararSessaoEmSegundoPlano(id, pasta, 'DSLR', { apenasDerivados: true });
  return { id, importadas };
}
function moverArquivoParaArquivo(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  try { fs.renameSync(src, dest); return true; } catch {}
  try { fs.copyFileSync(src, dest); fs.rmSync(src, { force: true }); return true; } catch {}
  return false;
}
async function fecharSessaoDslr() {
  if (!dslrHabilitado()) return { success: false, error: 'DESATIVADO' };
  if (dslrClosing) return { success: false, error: 'FECHANDO' };
  const pasta = pastaDslr();
  if (!pasta) return { success: false, error: 'SEM_PASTA' };
  dslrClosing = true;
  try {
    let scan = scanDslr();
    const limite = Date.now() + DSLR_CLOSE_TIMEOUT_MS;
    while (scan.pending > 0 && Date.now() < limite) {
      await sleep(500);
      scan = scanDslr();
    }
    if (!scan.photos.length) return { success: false, error: 'SEM_FOTOS', folder: pasta };
    const sessao = await criarSessaoDslr(scan.photos, pasta);
    if (!sessao) return { success: false, error: 'SEM_FOTOS', folder: pasta };

    // Backup durável da pasta original (rede de segurança) e limpeza para a
    // próxima sessão. Se o arquivamento falhar, o arquivo de origem NÃO é
    // apagado — só ganha sufixo .enviado para não entrar na sessão seguinte.
    const carimbo = new Date().toISOString().replace(/[:.]/g, '-');
    const backupDir = path.join(DATA_DIR, 'dslr', `${carimbo}-${sessao.id}`);
    let arquivadas = 0;
    let falhas = 0;
    for (const foto of scan.photos) {
      const src = path.join(pasta, foto.name);
      try {
        if (!moverArquivoParaArquivo(src, path.join(backupDir, foto.name))) throw new Error('rename/copy');
        arquivadas += 1;
      } catch (e) {
        falhas += 1;
        try { fs.renameSync(src, src + '.enviado'); } catch {}
        console.warn(`[natal-core] DSLR: nao consegui arquivar ${foto.name}: ${e.message}`);
      }
    }
    dslrSeen.clear();
    return {
      success: true,
      sessaoId: sessao.id,
      count: sessao.importadas.length,
      fotos: sessao.importadas,
      folder: pasta,
      backup: backupDir,
      arquivadas,
      falhas,
    };
  } finally {
    dslrClosing = false;
  }
}
async function descartarDslr() {
  if (!dslrHabilitado()) return { success: false, error: 'DESATIVADO' };
  const pasta = pastaDslr();
  if (!pasta) return { success: false, error: 'SEM_PASTA' };
  const scan = scanDslr();
  if (!scan.photos.length) return { success: true, descartadas: 0, folder: pasta };
  const carimbo = new Date().toISOString().replace(/[:.]/g, '-');
  const destino = path.join(DATA_DIR, 'dslr-descartadas', carimbo);
  let descartadas = 0;
  for (const foto of scan.photos) {
    const src = path.join(pasta, foto.name);
    if (moverArquivoParaArquivo(src, path.join(destino, foto.name))) descartadas += 1;
    else { try { fs.renameSync(src, src + '.enviado'); } catch {} }
  }
  dslrSeen.clear();
  console.log(`[natal-core] DSLR: ${descartadas} foto(s) descartada(s) -> ${destino}`);
  return { success: true, descartadas, folder: pasta, destino };
}

// Sessão ainda pode ganhar/perder fotos (CRIADA/FOTOGRAFANDO/RECEBENDO):
// nunca marcamos ela como "já migrada" pra não perder o próximo boot que
// precisaria reconferir. Qualquer estado depois disso (PRONTA em diante,
// inclusive VENDIDA/FINALIZADA/CANCELADA) é considerado fechado.
const ESTADOS_AINDA_MUDANDO = new Set([ESTADOS.CRIADA, ESTADOS.FOTOGRAFANDO, ESTADOS.RECEBENDO]);
function sessaoFechada(meta) {
  return !!(meta && meta.estado && !ESTADOS_AINDA_MUDANDO.has(meta.estado));
}

// Migração idempotente dos previews antigos (que eram cópia do original).
// Reduz só os arquivos ainda pesados, usando o ORIGINAL como fonte (melhor
// qualidade) e preservando `originais/` intactos. Roda em background após o
// boot para não atrasar o servidor; se algo falhar, a próxima abertura retenta.
let migracaoPreviewsIniciada = false;
async function migrarPreviewsPesados() {
  if (migracaoPreviewsIniciada) return;
  migracaoPreviewsIniciada = true;
  let reduzidos = 0;
  let falhas = 0;
  const pendentes = [];
  const falhouSid = new Set();
  // Sessões já migradas (meta.previewsReduzidos) nem têm a pasta de previews
  // reaberta: sem isso, todo boot reabria e fazia stat em cada foto de TODAS
  // as sessões já vendidas desde que a loja existe, cada vez mais pesado.
  const metaPorSid = new Map();
  const sidsComTarefa = new Set();
  try {
    // 1) Coleta só o que está pesado (stat é barato) e 2) reduz com um pool
    // pequeno; o semáforo de previews limita os PowerShell simultâneos (fotos
    // grandes rodam sozinhas) para não estourar a memória do PC da loja.
    const tarefas = [];
    for (const sid of safeReadDir(SESSOES_DIR)) {
      const meta = readJson(sessaoMetaPath(sid), null);
      if (meta && meta.previewsReduzidos) continue;
      metaPorSid.set(sid, meta);
      const pdir = path.join(SESSOES_DIR, sid, 'previews');
      let arquivos = [];
      try { arquivos = fs.readdirSync(pdir); } catch { continue; }
      for (const f of arquivos) {
        if (!IMAGE_EXTS.has(path.extname(f).toLowerCase()) || f.startsWith('.tmp-')) continue;
        const prevPath = path.join(pdir, f);
        let st;
        try { st = fs.statSync(prevPath); } catch { continue; }
        if (!st.isFile() || st.size <= PREVIEW_SKIP_BYTES) continue;
        sidsComTarefa.add(sid);
        const origPath = path.join(SESSOES_DIR, sid, 'originais', f);
        tarefas.push({
          sid,
          f,
          prevPath,
          antes: st.size,
          srcPath: fs.existsSync(origPath) ? origPath : prevPath,
          ext: path.extname(f).toLowerCase() === '.png' ? '.png' : '.jpg',
        });
      }
    }
    // Sessão sem nenhuma foto pesada: já está ok, marca pra nunca mais reabrir.
    // Só em sessões fechadas (sessaoFechada) — uma ainda recebendo fotos
    // pode ganhar mais antes do próximo boot, então sempre reconferimos essas.
    for (const [sid, meta] of metaPorSid) {
      if (!meta || sidsComTarefa.has(sid) || !sessaoFechada(meta)) continue;
      meta.previewsReduzidos = true;
      try { writeJson(sessaoMetaPath(sid), meta); } catch {}
    }
    if (!tarefas.length) return;
    console.log(`[natal-core] previews leves: ${tarefas.length} arquivo(s) a reduzir`);
    let idx = 0;
    const limite = Math.max(1, Math.min(3, os.cpus().length || 1));
    const trabalhar = async () => {
      while (idx < tarefas.length) {
        // Sessão ao vivo (fechar da câmera/import do cartão) manda primeiro.
        while (preparandoSessoes.size > 0) await sleep(500);
        const t = tarefas[idx++];
        try {
          await criarPreviewLeve(t.srcPath, t.prevPath, t.ext);
          let depois = t.antes;
          try { depois = fs.statSync(t.prevPath).size; } catch {}
          if (depois < t.antes) {
            reduzidos += 1;
            if (reduzidos % 20 === 0) {
              console.log(`[natal-core] previews leves: ${reduzidos}/${tarefas.length}...`);
            }
          } else {
            pendentes.push(t);
          }
        } catch (e) {
          falhas += 1;
          falhouSid.add(t.sid);
          console.error(`[natal-core] migrar preview ${t.sid}/${t.f}: ${e.message}`);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(limite, tarefas.length) }, trabalhar));
    // Segunda passada em série: se alguma foto grande caiu no fallback (cópia),
    // tenta de novo sozinha — sem disputar memória com as outras.
    if (pendentes.length) {
      console.log(`[natal-core] previews leves: ${pendentes.length} pendente(s), retentando em serie`);
      for (const t of pendentes) {
        try {
          await criarPreviewLeve(t.srcPath, t.prevPath, t.ext);
          let depois = t.antes;
          try { depois = fs.statSync(t.prevPath).size; } catch {}
          if (depois < t.antes) {
            reduzidos += 1;
            console.log(`[natal-core] previews leves: recuperado ${t.sid}/${t.f} (${t.antes} -> ${depois})`);
          } else {
            falhas += 1;
            falhouSid.add(t.sid);
            console.error(`[natal-core] previews leves: ${t.sid}/${t.f} continua pesado (${depois} bytes)`);
          }
        } catch (e) {
          falhas += 1;
          falhouSid.add(t.sid);
          console.error(`[natal-core] retry preview ${t.sid}/${t.f}: ${e.message}`);
        }
      }
    }
    // Sessão cujas fotos todas reduziram com sucesso: não reabre mais no boot.
    for (const sid of sidsComTarefa) {
      if (falhouSid.has(sid)) continue;
      const meta = metaPorSid.get(sid);
      if (!meta || !sessaoFechada(meta)) continue;
      meta.previewsReduzidos = true;
      try { writeJson(sessaoMetaPath(sid), meta); } catch {}
    }
    console.log(`[natal-core] previews leves: ${reduzidos} reduzido(s), ${falhas} falha(s)`);
  } catch (e) {
    console.error(`[natal-core] migrar previews: ${e.message}`);
  }
}

// Migração idempotente das miniaturas: para cada preview sem thumb (ou com
// thumb mais antigo que o preview), gera a versão de 360 px a partir do
// próprio preview. Roda em background; a rota cai no preview enquanto isso.
let migracaoThumbsIniciada = false;
async function migrarThumbs() {
  if (migracaoThumbsIniciada) return;
  migracaoThumbsIniciada = true;
  let criados = 0;
  let falhas = 0;
  const falhouSid = new Set();
  const metaPorSid = new Map();
  const sidsComTarefa = new Set();
  try {
    const tarefas = [];
    for (const sid of safeReadDir(SESSOES_DIR)) {
      const meta = readJson(sessaoMetaPath(sid), null);
      if (meta && meta.thumbsGerados) continue;
      metaPorSid.set(sid, meta);
      const pdir = path.join(SESSOES_DIR, sid, 'previews');
      let arquivos = [];
      try { arquivos = fs.readdirSync(pdir); } catch { continue; }
      const tdir = path.join(SESSOES_DIR, sid, 'thumbs');
      for (const f of arquivos) {
        if (!IMAGE_EXTS.has(path.extname(f).toLowerCase()) || f.startsWith('.tmp-')) continue;
        const prevPath = path.join(pdir, f);
        const thumbPath = path.join(tdir, f);
        let stPrev;
        try { stPrev = fs.statSync(prevPath); } catch { continue; }
        if (!stPrev.isFile()) continue;
        try {
          const stThumb = fs.statSync(thumbPath);
          if (stThumb.isFile() && stThumb.size > 0 && stThumb.mtimeMs >= stPrev.mtimeMs) continue;
        } catch {}
        sidsComTarefa.add(sid);
        tarefas.push({
          sid,
          f,
          prevPath,
          thumbPath,
          ext: path.extname(f).toLowerCase() === '.png' ? '.png' : '.jpg',
        });
      }
    }
    // Sessão fechada sem nenhuma miniatura pendente: não reabre mais no boot.
    for (const [sid, meta] of metaPorSid) {
      if (!meta || sidsComTarefa.has(sid) || !sessaoFechada(meta)) continue;
      meta.thumbsGerados = true;
      try { writeJson(sessaoMetaPath(sid), meta); } catch {}
    }
    if (!tarefas.length) return;
    console.log(`[natal-core] miniaturas: ${tarefas.length} arquivo(s) a gerar`);
    let idx = 0;
    const trabalhar = async () => {
      while (idx < tarefas.length) {
        while (preparandoSessoes.size > 0) await sleep(500);
        const t = tarefas[idx++];
        await criarThumbLeve(t.prevPath, t.thumbPath, t.ext);
        let ok = false;
        try { ok = fs.statSync(t.thumbPath).size > 0; } catch {}
        if (ok) {
          criados += 1;
          if (criados % 50 === 0) console.log(`[natal-core] miniaturas: ${criados}/${tarefas.length}...`);
        } else {
          falhas += 1;
          falhouSid.add(t.sid);
          console.error(`[natal-core] miniaturas: ${t.sid}/${t.f} nao gerou`);
        }
      }
    };
    const limite = Math.max(1, Math.min(2, os.cpus().length || 1));
    await Promise.all(Array.from({ length: Math.min(limite, tarefas.length) }, trabalhar));
    // Sessão fechada cujas miniaturas todas geraram com sucesso: não reabre mais.
    for (const sid of sidsComTarefa) {
      if (falhouSid.has(sid)) continue;
      const meta = metaPorSid.get(sid);
      if (!meta || !sessaoFechada(meta)) continue;
      meta.thumbsGerados = true;
      try { writeJson(sessaoMetaPath(sid), meta); } catch {}
    }
    console.log(`[natal-core] miniaturas: ${criados} criada(s), ${falhas} falha(s)`);
  } catch (e) {
    console.error(`[natal-core] migrar miniaturas: ${e.message}`);
  }
}

// ─── Contador de sessões (NATAL-XXXXX) ───────────────────────
let counter = parseInt(readText(COUNTER_FILE), 10) || 0;
function nextSessionId() {
  counter += 1;
  writeText(COUNTER_FILE, String(counter));
  return `NATAL-${String(counter).padStart(5, '0')}`;
}

// ─── Pedidos ─────────────────────────────────────────────────
let pedidos = readJson(PEDIDOS_FILE, []);
function savePedidos() { writeJson(PEDIDOS_FILE, pedidos); }

// Testes de impressão do fotógrafo: no máximo 2 por loja por dia. O registro
// fica no sidecar (sobrevive a restart) e é impresso pelo mesmo pipeline da
// ASK-400, mas NÃO entra como pedido/venda nem mexe no estado da sessão.
const TESTES_LIMITE_DIA = 2;
let testes = readJson(TESTES_FILE, []);
function saveTestes() { writeJson(TESTES_FILE, testes); }
function dataLocal(ts = Date.now()) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
function testesDoDia(lojaId) {
  const hoje = dataLocal();
  const alvo = String(lojaId || '');
  return testes.filter((t) => t && t.data === hoje
    && String(t.lojaId || '') === alvo
    && t.status !== 'CANCELADO'
    // FALHOU = nada saiu na impressora; não deve queimar a cota do dia.
    && t.status !== 'FALHOU');
}
function statusTestes() {
  const itens = testesDoDia(machineConfig.lojaId);
  const pendentes = itens.filter((t) => t.status === 'IMPRESSO' && !t.baixadoEm);
  return {
    limite: TESTES_LIMITE_DIA,
    usados: itens.length,
    restantes: Math.max(0, TESTES_LIMITE_DIA - itens.length),
    pendentes: pendentes.length,
    itens: itens.map((t) => ({
      id: t.id, sessaoId: t.sessaoId, sessaoSenha: t.sessaoSenha,
      opcao: t.label, criadoEm: t.criadoEm, status: t.status,
      impressoEm: t.impressoEm || null,
      baixadoEm: t.baixadoEm || null,
      baixadoPor: t.baixadoPor || '',
    })),
  };
}

// ─── Ledger de impressões e conciliação de papel ─────────────
// Cada impressão concluída (venda, reimpressão ou teste) vira um evento
// imutável. O relatório do dia cruza esses eventos com as leituras de papel
// informadas na abertura/fechamento do caixa. O ledger é local (não depende do
// portal) e o snapshot diário leva o resumo para auditoria.
let impressoes = readJson(IMPRESSOES_FILE, []);
function saveImpressoes() { writeJson(IMPRESSOES_FILE, impressoes); }

function resumoFotosImpressao(fotos) {
  let fotos10x15 = 0, fotos15x20 = 0;
  for (const item of (Array.isArray(fotos) ? fotos : [])) {
    if (!item) continue;
    const qtd = Math.max(0, Number(item.qty || item.quantidade || 1) || 0);
    const modelo = String(item.key || item.modelo || item.produtoId || '').toLowerCase();
    if (modelo.includes('15x20')) fotos15x20 += qtd;
    else fotos10x15 += qtd;
  }
  return { fotos10x15, fotos15x20, unidadesRibbon: fotos10x15 + fotos15x20 * 2 };
}
function resumoPedidoImpressao(p) {
  if (Array.isArray(p && p.fotos) && p.fotos.length) return resumoFotosImpressao(p.fotos);
  const f10 = Number(p && p.fotos10x15);
  const f15 = Number(p && p.fotos15x20);
  if (Number.isFinite(f10) || Number.isFinite(f15)) {
    const fotos10x15 = Number.isFinite(f10) ? f10 : 0;
    const fotos15x20 = Number.isFinite(f15) ? f15 : 0;
    return { fotos10x15, fotos15x20, unidadesRibbon: fotos10x15 + fotos15x20 * 2 };
  }
  return resumoFotosImpressao(p && p.itens);
}
function normalizarLeituraPapel(raw) {
  if (raw === undefined || raw === null || raw === '') return { papel: null };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: 'Leitura de papel invalida' };
  }
  const papel = { '10x15': null, '15x20': null };
  for (const size of ['10x15', '15x20']) {
    const valor = raw[size];
    if (valor === undefined || valor === null || valor === '') continue;
    const n = Number(valor);
    if (!Number.isFinite(n) || n < 0 || !Number.isInteger(n)) {
      return { error: `Leitura de papel ${size} invalida` };
    }
    papel[size] = n;
  }
  if (papel['10x15'] === null && papel['15x20'] === null) return { papel: null };
  return { papel };
}
function mesclarPapelInicio(existente, novo) {
  const atual = existente && typeof existente === 'object' && !Array.isArray(existente) ? existente : {};
  const lido = novo && typeof novo === 'object' && !Array.isArray(novo) ? novo : {};
  const papel = { '10x15': null, '15x20': null };
  let mudou = false;
  for (const size of ['10x15', '15x20']) {
    const antes = Number(atual[size]);
    const depois = Number(lido[size]);
    const antesOk = Number.isInteger(antes) && antes > 0;
    const depoisOk = Number.isInteger(depois) && depois > 0;
    papel[size] = antesOk ? antes : (depoisOk ? depois : null);
    if (!antesOk && depoisOk) mudou = true;
  }
  return { papel, mudou };
}
function testesPendentesDoDia(lojaId = machineConfig.lojaId, dia = dataLocal()) {
  return testes.filter((t) => t && t.data === dia
    && String(t.lojaId || '') === String(lojaId || '')
    && t.status === 'IMPRESSO' && !t.baixadoEm);
}
function baixarTestes(ids, operador) {
  const alvo = new Set((Array.isArray(ids) ? ids : []).map(String).filter(Boolean));
  if (!alvo.size) return { atualizados: 0, itens: [] };
  const agora = Date.now();
  const itens = [];
  testes = testes.map((t) => {
    if (!t || !alvo.has(String(t.id)) || t.status !== 'IMPRESSO' || t.baixadoEm) return t;
    const atualizado = {
      ...t,
      baixadoEm: agora,
      baixadoPor: String(operador || 'Operador'),
      baixa: 'DESCARTE',
    };
    itens.push(atualizado);
    return atualizado;
  });
  if (itens.length) {
    saveTestes();
    emit('teste:baixado', { ids: itens.map((t) => t.id), lojaId: machineConfig.lojaId || '' });
  }
  return { atualizados: itens.length, itens };
}
function registrarImpressao(pedido, fotos, opts = {}) {
  const resumo = resumoFotosImpressao(fotos);
  const tipo = opts.teste ? 'teste' : (opts.reimpressao ? 'reimpressao' : 'venda');
  const evento = {
    id: `IMP-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`,
    tipo,
    em: Date.now(),
    data: dataLocal(),
    lojaId: String(machineConfig.lojaId || ''),
    lojaNome: String(machineConfig.lojaNome || ''),
    pdv: String(machineConfig.pdvNome || ''),
    pedidoId: String(pedido.id),
    numero: pedido.numero ?? null,
    testeId: opts.teste ? String(pedido.id) : null,
    // Reimpressão de pedido antigo continua no caixa de origem; só usa o caixa
    // aberto quando o próprio pedido não tem vínculo (ex.: teste de impressão).
    caixaId: String(pedido.caixaId || (caixa && !caixa.fechadoEm ? caixa.id : '') || ''),
    operador: String((opts.teste ? pedido.operador : (opts.operador || pedido.operador)) || ''),
    motivo: tipo === 'reimpressao' ? String(opts.motivo || '').trim() : '',
    fotos10x15: resumo.fotos10x15,
    fotos15x20: resumo.fotos15x20,
    unidadesRibbon: resumo.unidadesRibbon,
    itens: (Array.isArray(fotos) ? fotos : []).slice(0, 50).map((f) => ({
      key: String(f && f.key || ''),
      qty: Math.max(1, Number(f && f.qty) || 1),
      filename: String(f && f.filename || ''),
    })),
    // Impressão interrompida no meio: o registro cobre só as fotos que saíram.
    parcial: opts.parcial === true,
  };
  impressoes.push(evento);
  saveImpressoes();
  emit('impressao:registrada', {
    id: evento.id, tipo, pedidoId: evento.pedidoId,
    fotos10x15: evento.fotos10x15, fotos15x20: evento.fotos15x20,
  });
  return evento;
}
function resumoPapel(dataIso = dataLocal(), caixaExtra = null) {
  const dia = /^\d{4}-\d{2}-\d{2}$/.test(String(dataIso || '')) ? String(dataIso) : dataLocal();
  const lojaAtual = String(machineConfig.lojaId || '');
  const eventos = impressoes.filter((e) => e && e.data === dia && String(e.lojaId || '') === lojaAtual);
  const vazio = () => ({ fotos10x15: 0, fotos15x20: 0, unidadesRibbon: 0, eventos: 0 });
  const porTipo = { venda: vazio(), reimpressao: vazio(), teste: vazio() };
  const motivos = new Map();
  for (const e of eventos) {
    const tipo = porTipo[e.tipo] ? e.tipo : 'venda';
    const b = porTipo[tipo];
    const f10 = Math.max(0, Number(e.fotos10x15) || 0);
    const f15 = Math.max(0, Number(e.fotos15x20) || 0);
    b.fotos10x15 += f10;
    b.fotos15x20 += f15;
    b.unidadesRibbon += f10 + f15 * 2;
    b.eventos++;
    if (tipo === 'reimpressao') {
      const motivo = String(e.motivo || 'Sem motivo registrado').trim() || 'Sem motivo registrado';
      const m = motivos.get(motivo) || { motivo, vezes: 0, fotos10x15: 0, fotos15x20: 0 };
      m.vezes++;
      m.fotos10x15 += f10;
      m.fotos15x20 += f15;
      motivos.set(motivo, m);
    }
  }
  const esperado = {
    '10x15': porTipo.venda.fotos10x15 + porTipo.reimpressao.fotos10x15 + porTipo.teste.fotos10x15,
    '15x20': porTipo.venda.fotos15x20 + porTipo.reimpressao.fotos15x20 + porTipo.teste.fotos15x20,
    unidadesRibbon: porTipo.venda.unidadesRibbon + porTipo.reimpressao.unidadesRibbon + porTipo.teste.unidadesRibbon,
  };
  const vendidos = vazio();
  let pedidosVendidos = 0;
  for (const p of pedidos) {
    if (!p || !statusPedidoVenda(p)) continue;
    const quando = Number(p.pagoEm || p.criadoEm || p.em || 0);
    if (!quando || dataLocal(quando) !== dia) continue;
    const r = resumoPedidoImpressao(p);
    vendidos.fotos10x15 += r.fotos10x15;
    vendidos.fotos15x20 += r.fotos15x20;
    vendidos.unidadesRibbon += r.unidadesRibbon;
    vendidos.eventos++;
    pedidosVendidos++;
  }
  const mapaCaixas = new Map();
  for (const c of [...caixas, ...(caixaExtra ? [caixaExtra] : []), ...(caixa && !caixa.fechadoEm ? [caixa] : [])]) {
    if (!c || !c.id) continue;
    const quando = Number(c.abertoEm || c.fechadoEm || 0);
    if (!quando || dataLocal(quando) !== dia) continue;
    mapaCaixas.set(String(c.id), c);
  }
  const caixasDia = [...mapaCaixas.values()].sort((a, b) => (Number(a.abertoEm) || 0) - (Number(b.abertoEm) || 0));
  const inicio = { '10x15': null, '15x20': null };
  const fim = { '10x15': null, '15x20': null };
  for (const c of caixasDia) {
    for (const size of ['10x15', '15x20']) {
      const li = c.papelInicio && Number(c.papelInicio[size]);
      if (inicio[size] === null && Number.isFinite(li)) inicio[size] = li;
    }
  }
  for (const c of [...caixasDia].reverse()) {
    for (const size of ['10x15', '15x20']) {
      const lf = c.papelFim && Number(c.papelFim[size]);
      if (fim[size] === null && Number.isFinite(lf)) fim[size] = lf;
    }
  }
  const consumo = { '10x15': null, '15x20': null };
  const divergencia = { '10x15': null, '15x20': null };
  for (const size of ['10x15', '15x20']) {
    if (inicio[size] !== null && fim[size] !== null) {
      consumo[size] = inicio[size] - fim[size];
      divergencia[size] = consumo[size] - esperado[size];
    }
  }
  const temConsumo = Object.values(consumo).some((v) => v !== null);
  const temParcial = Object.values(consumo).some((v) => v === null);
  const temDivergencia = Object.values(divergencia).some((v) => v !== null && Math.abs(v) > 2);
  const status = !temConsumo ? 'SEM_LEITURA' : (temParcial ? 'PARCIAL' : (temDivergencia ? 'DIVERGENTE' : 'OK'));
  const pendentes = testesPendentesDoDia(machineConfig.lojaId, dia);
  return {
    data: dia,
    lojaId: String(machineConfig.lojaId || ''),
    inicio,
    fim,
    consumo,
    divergencia,
    esperado,
    vendas: porTipo.venda,
    reimpressoes: porTipo.reimpressao,
    testes: {
      ...porTipo.teste,
      pendentes: pendentes.length,
      pendentesDetalhes: pendentes.map((t) => ({
        id: t.id, sessaoSenha: t.sessaoSenha, opcao: t.label,
        operador: t.operador || '', impressoEm: t.impressoEm || null,
      })),
    },
    vendidos: { ...vendidos, pedidos: pedidosVendidos },
    diferencaVendas: {
      '10x15': vendidos.fotos10x15 - porTipo.venda.fotos10x15,
      '15x20': vendidos.fotos15x20 - porTipo.venda.fotos15x20,
    },
    motivosReimpressao: [...motivos.values()].sort((a, b) => b.vezes - a.vezes),
    status,
    caixas: caixasDia.map((c) => ({
      id: c.id, numero: c.numero || null,
      abertoEm: c.abertoEm || null, fechadoEm: c.fechadoEm || null,
      papelInicio: c.papelInicio || null, papelFim: c.papelFim || null,
    })),
  };
}
function nextPedidoNumero() {
  const max = pedidos.reduce((m, p) => Math.max(m, p.numero || 0), 0);
  return max + 1;
}

// ─── Auditoria (uso de senha master) — persiste local pra sobreviver a
// restart e ser reenviada ao portal (idempotente por id). ─────────────
let auditoria = readJson(AUDITORIA_FILE, []);
function saveAuditoria() { writeJson(AUDITORIA_FILE, auditoria); }

// ─── Caixa ───────────────────────────────────────────────────
let caixa = readJson(CAIXA_FILE, null);
function saveCaixa() { writeJson(CAIXA_FILE, caixa); }
function requireCaixaAberto() {
  return caixa && !caixa.fechadoEm ? caixa : null;
}
// Histórico de caixas fechados (append-only) — consultado pelo PDV
let caixas = readJson(CAIXAS_FILE, []);
const pedidosImprimindo = new Set(); // lock anti impressão dupla (pipeline concorrente)
function arquivarCaixa(fechada) {
  caixas.push({ ...fechada, numero: fechada.numero || caixas.length + 1 });
  writeJson(CAIXAS_FILE, caixas);
}
function statusPedidoVenda(x) {
  return ['PAGO', 'IMPRESSO'].includes(String((x && x.status) || '').toUpperCase());
}
// Formas canônicas do caixa. O PDV e o portal sempre falam estas 4 chaves;
// qualquer rótulo legado ("Dinheiro", "Crédito 3x", "Cartão") é normalizado
// aqui para não criar uma "forma fantasma" no fechamento.
const MEIOS_CAIXA = ['dinheiro', 'debito', 'credito', 'pix'];
const TOLERANCIA_CAIXA = 0.05;
function normalizarMeioCaixa(valor) {
  const s = String(valor || '').trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  if (s.startsWith('dinheiro')) return 'dinheiro';
  if (s.startsWith('debito')) return 'debito';
  if (s.startsWith('pix')) return 'pix';
  if (s.startsWith('credito') || s.startsWith('cartao')) return 'credito';
  return '';
}
function meioDoPagamento(pg) {
  if (!pg) return '';
  return normalizarMeioCaixa(pg.meio) || normalizarMeioCaixa(pg.forma);
}
function lerMeiosDeclarados(raw, { exigirTodos = true } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: 'Informe os valores declarados das 4 formas' };
  }
  const meios = {};
  for (const [forma, valor] of Object.entries(raw)) {
    const chave = normalizarMeioCaixa(forma);
    if (!chave) return { error: `Forma de pagamento desconhecida: ${forma}` };
    const numero = Number(valor);
    if (!Number.isFinite(numero) || numero < 0) {
      return { error: `Valor invalido para ${chave}` };
    }
    meios[chave] = Number(((meios[chave] || 0) + numero).toFixed(2));
  }
  for (const meio of MEIOS_CAIXA) {
    if (!(meio in meios)) {
      if (exigirTodos) return { error: `Informe o valor de ${meio}` };
      meios[meio] = 0;
    }
  }
  return { meios };
}
// Devolução de uma venda do próprio caixa já sai das vendas no fechamento.
// Ela fica registrada em sangrias para auditoria, mas só abate do dinheiro
// esperado a parte que não entrou em dinheiro na venda original (ex.: venda
// mista de R$ 100 com R$ 60 em dinheiro e devolução de R$ 100 em dinheiro
// abate R$ 40). Sem isso o caixa fecharia com falta em dobro.
function dinheiroDoPedido(pedido) {
  if (!pedido) return 0;
  if (Array.isArray(pedido.pagamentos) && pedido.pagamentos.length) {
    return pedido.pagamentos.reduce((s, pg) => (
      meioDoPagamento(pg) === 'dinheiro' ? s + (Number(pg.valor) || 0) : s
    ), 0);
  }
  if (normalizarMeioCaixa(pedido.meio) === 'dinheiro') return Number(pedido.total) || 0;
  return 0;
}
function abatimentoDaSangria(c, sangria) {
  const valor = Number(sangria && sangria.valor) || 0;
  if (sangria && sangria.abatimento !== undefined && sangria.abatimento !== null) {
    return Number(sangria.abatimento) || 0;
  }
  const pedidoId = String((sangria && sangria.pedidoId) || '');
  if (!pedidoId || !c || !c.id) return valor;
  const pedido = pedidos.find((p) => String(p && p.id) === pedidoId
    && String(p && p.caixaId) === String(c.id));
  if (!pedido) return valor;
  return Number(Math.max(0, valor - dinheiroDoPedido(pedido)).toFixed(2));
}
function totalSangriasAbatidas(c) {
  if (!c || !Array.isArray(c.sangrias)) return 0;
  const total = c.sangrias.reduce((s, x) => s + (x ? abatimentoDaSangria(c, x) : 0), 0);
  return Number(total.toFixed(2));
}
function totaisPedidosCaixa(caixaId) {
  let total = 0;
  const porMeio = {};
  for (const p of pedidos) {
    if (!p || String(p.caixaId || '') !== String(caixaId || '')) continue;
    if (!statusPedidoVenda(p)) continue;
    const valorPedido = Number(p.total) || 0;
    total += valorPedido;
    if (Array.isArray(p.pagamentos) && p.pagamentos.length) {
      for (const pg of p.pagamentos) {
        const chave = meioDoPagamento(pg);
        if (chave && Number(pg.valor) > 0) {
          porMeio[chave] = (porMeio[chave] || 0) + Number(pg.valor);
        }
      }
    } else {
      const chave = normalizarMeioCaixa(p.meio);
      if (chave) porMeio[chave] = (porMeio[chave] || 0) + valorPedido;
    }
  }
  for (const k of Object.keys(porMeio)) {
    porMeio[k] = Number(porMeio[k].toFixed(2));
    if (Math.abs(porMeio[k]) <= 0.004) delete porMeio[k];
  }
  return { total: Number(total.toFixed(2)), porMeio };
}
function sessaoCriadaEm(id) {
  const meta = readJson(sessaoMetaPath(id), null);
  const ts = Number(meta && meta.criadaEm);
  return Number.isFinite(ts) && ts > 0 ? ts : 0;
}

// Caixa que estava aberto no instante informado (o mais recente aberto antes dele).
function caixaDoInstante(ts) {
  const todos = [...(Array.isArray(caixas) ? caixas : []), caixa].filter((c) => c && c.id);
  const alvo = Number(ts) || 0;
  let melhor = null;
  for (const c of todos) {
    const abertoEm = Number(c.abertoEm) || 0;
    if (abertoEm && abertoEm <= alvo + 1000 && (!melhor || abertoEm > (Number(melhor.abertoEm) || 0))) {
      melhor = c;
    }
  }
  return melhor;
}

// Periodo real da venda: o pedido de origem (quando veio de edicao) ou a
// sessao mais antiga. E esse periodo, e nao o momento do clique, que define
// em qual caixa a venda entra.
function periodoDoPedido(p) {
  if (!p) return { ts: 0, origem: null, caixaId: '' };
  // Edicao em cadeia (editou a edicao): sobe ate o pedido raiz, senao um
  // segundo "Editar" herdaria a data do primeiro e voltaria para o dia errado.
  let raiz = p;
  const vistos = new Set();
  while (raiz && raiz.origemPedidoId) {
    const chave = String(raiz.id || '');
    if (chave) {
      if (vistos.has(chave)) break;
      vistos.add(chave);
    }
    const origem = pedidos.find((x) => x && (x.id === raiz.origemPedidoId || String(x.numero) === String(raiz.origemPedidoId)));
    if (!origem) break;
    raiz = origem;
  }
  if (raiz !== p && Number(raiz.criadoEm) > 0) {
    return { ts: Number(raiz.criadoEm), origem: raiz, caixaId: String(raiz.caixaId || '') };
  }
  const ids = [...new Set([p.sessaoId, ...(Array.isArray(p.sessoes) ? p.sessoes.map((s) => (s && s.id) || s) : [])].filter(Boolean))];
  const datas = ids.map(sessaoCriadaEm).filter((t) => t > 0);
  if (datas.length) return { ts: Math.min(...datas), origem: null, caixaId: '' };
  return { ts: Number(p.criadoEm) || 0, origem: null, caixaId: '' };
}

function caixaObjeto(id) {
  if (!id) return null;
  if (caixa && String(caixa.id) === String(id)) return caixa;
  return (Array.isArray(caixas) ? caixas.find((c) => c && String(c.id) === String(id)) : null) || null;
}

function adicionarPedidoNoCaixa(caixaId, pedidoId) {
  const alvo = caixaObjeto(caixaId);
  if (!alvo || !pedidoId) return false;
  if (!Array.isArray(alvo.pedidos)) alvo.pedidos = [];
  if (alvo.pedidos.some((id) => String(id) === String(pedidoId))) return false;
  alvo.pedidos.push(pedidoId);
  if (alvo === caixa) saveCaixa(); else writeJson(CAIXAS_FILE, caixas);
  return true;
}

function removerPedidoDosCaixas(pedidoId, excetoCaixaId) {
  let mudou = false;
  const remover = (c) => {
    if (!c || !Array.isArray(c.pedidos)) return false;
    if (excetoCaixaId && String(c.id) === String(excetoCaixaId)) return false;
    const antes = c.pedidos.length;
    c.pedidos = c.pedidos.filter((id) => String(id) !== String(pedidoId));
    return c.pedidos.length !== antes;
  };
  if (remover(caixa)) { saveCaixa(); mudou = true; }
  for (const c of (Array.isArray(caixas) ? caixas : [])) if (remover(c)) mudou = true;
  if (mudou) writeJson(CAIXAS_FILE, caixas);
  return mudou;
}

// Recalcula um caixa FECHADO depois de mover pedidos. Diferente de
// reconciliarCaixasHistorico, aqui pode DIMINUIR (o caixa de hoje pode ter
// recebido por engano uma venda de ontem).
function recalcularCaixaFechado(c) {
  if (!c || !c.id || !c.fechadoEm) return false;
  const calc = totaisPedidosCaixa(c.id);
  const atual = Number(c.totalVendido) || 0;
  const porMeioAtual = c.totalPorMeio && typeof c.totalPorMeio === 'object' ? c.totalPorMeio : {};
  if (Math.abs(atual - calc.total) <= 0.004 && JSON.stringify(porMeioAtual) === JSON.stringify(calc.porMeio)) return false;
  const antes = { totalVendido: c.totalVendido ?? null, totalPorMeio: c.totalPorMeio || {} };
  c.totalVendido = calc.total;
  c.totalPorMeio = calc.porMeio;
  if (c.meiosDeclarados && Object.keys(c.meiosDeclarados).length) {
    const declarados = {};
    for (const [forma, valor] of Object.entries(c.meiosDeclarados)) {
      const chave = normalizarMeioCaixa(forma);
      if (!chave) continue;
      declarados[chave] = Number(((declarados[chave] || 0) + (Number(valor) || 0)).toFixed(2));
    }
    const sistema = { ...calc.porMeio };
    sistema.dinheiro = Number((Number(sistema.dinheiro || 0) + (Number(c.valorInicial) || 0) - totalSangriasAbatidas(c)).toFixed(2));
    let diferenca = 0;
    for (const forma of new Set([...Object.keys(declarados), ...Object.keys(sistema)])) {
      diferenca += (Number(declarados[forma]) || 0) - (Number(sistema[forma]) || 0);
    }
    c.meiosDeclarados = declarados;
    c.totalRecebido = Number(Object.values(declarados).reduce((s, v) => s + Math.max(0, Number(v) || 0), 0).toFixed(2));
    c.diferenca = Number(diferenca.toFixed(2));
  }
  c.reconciliacoes = [
    ...(Array.isArray(c.reconciliacoes) ? c.reconciliacoes : []),
    { em: new Date().toISOString(), motivo: 'pedido devolvido ao caixa de origem', antes, depois: {
      totalVendido: c.totalVendido, totalPorMeio: c.totalPorMeio,
    } },
  ].slice(-50);
  c.reconciliadoEm = new Date().toISOString();
  return true;
}

// Migração (uma vez): até a 1.3.32, venda de sessão de outro dia era gravada no
// caixa do PERÍODO (já fechado), então o dinheiro recebido hoje não entrava no
// fechamento de hoje e o caixa fechava sempre com sobra. Agora o caixa é o que
// estava aberto no instante do registro (`registradoEm`). Esta rotina acerta o
// histórico uma única vez e marca o arquivo para não rodar de novo.
function reconciliarPedidosForaDoPeriodo() {
  const marcadorFile = path.join(DATA_DIR, 'migracao-caixa-registro.json');
  if (readJson(marcadorFile, null)) return;
  let mudou = false;
  const afetados = new Set();
  for (const p of pedidos) {
    if (!p) continue;
    if (String(p.status || '').toUpperCase() === 'CANCELADO') continue;
    if (p.caixaPeriodoDivergente === true) continue; // já está no caixa do dia do registro
    const registradoEm = Number(p.registradoEm) || 0;
    if (!registradoEm) continue;
    const destino = caixaDoInstante(registradoEm);
    if (!destino || !destino.id || String(destino.id) === String(p.caixaId || '')) continue;
    afetados.add(String(p.caixaId || ''));
    afetados.add(String(destino.id));
    const de = String(p.caixaId || '');
    p.caixaId = String(destino.id);
    p.caixaPeriodoDivergente = Number(p.periodoEm) > 0
      && dataLocal(Number(destino.abertoEm) || registradoEm) !== dataLocal(Number(p.periodoEm));
    p.caixaReajuste = {
      de,
      para: String(destino.id),
      motivo: 'dinheiro recebido em dia diferente do da sessão',
      em: new Date().toISOString(),
    };
    p.atualizadoEm = Date.now();
    adicionarPedidoNoCaixa(String(destino.id), p.id);
    removerPedidoDosCaixas(p.id, String(destino.id));
    mudou = true;
  }
  writeJson(marcadorFile, { versao: 1, em: new Date().toISOString() });
  if (!mudou) return;
  savePedidos();
  for (const id of afetados) {
    const c = caixaObjeto(id);
    if (c && c.fechadoEm && recalcularCaixaFechado(c)) writeJson(CAIXAS_FILE, caixas);
  }
}

function reconciliarCaixasHistorico() {
  let mudou = false;
  caixas = caixas.map((c) => {
    if (!c || !c.id || !c.fechadoEm) return c;
    if (!c.meiosDeclarados || !Object.keys(c.meiosDeclarados).length) return c;
    const calc = totaisPedidosCaixa(c.id);
    if (calc.total <= 0.004) return c;
    const atual = Number(c.totalVendido) || 0;
    if (atual > calc.total + 0.004) return c;
    const declarados = {};
    for (const [forma, valor] of Object.entries(c.meiosDeclarados)) {
      const chave = normalizarMeioCaixa(forma);
      if (!chave) continue;
      declarados[chave] = Number(((declarados[chave] || 0) + (Number(valor) || 0)).toFixed(2));
    }
    const sistema = { ...calc.porMeio };
    sistema.dinheiro = Number(sistema.dinheiro || 0) + (Number(c.valorInicial) || 0) - totalSangriasAbatidas(c);
    const formas = new Set([...Object.keys(declarados), ...Object.keys(sistema)]);
    let diferenca = 0;
    for (const forma of formas) {
      diferenca += (Number(declarados[forma]) || 0) - (Number(sistema[forma]) || 0);
    }
    const totalRecebido = Object.values(declarados)
      .reduce((acc, v) => acc + Math.max(0, Number(v) || 0), 0);
    const novo = {
      ...c,
      meiosDeclarados: declarados,
      totalVendido: calc.total,
      totalPorMeio: calc.porMeio,
      totalRecebido: Number(totalRecebido.toFixed(2)),
      diferenca: Number(diferenca.toFixed(2)),
    };
    const mudouValores = Number(c.totalVendido || 0) !== novo.totalVendido
      || JSON.stringify(c.totalPorMeio || {}) !== JSON.stringify(novo.totalPorMeio)
      || Number(c.totalRecebido || 0) !== novo.totalRecebido
      || Number(c.diferenca || 0) !== novo.diferenca;
    if (!mudouValores && c.reconciliadoEm) return c;
    const antes = {
      totalVendido: c.totalVendido,
      totalPorMeio: c.totalPorMeio,
      totalRecebido: c.totalRecebido,
      diferenca: c.diferenca,
    };
    novo.reconciliacoes = [
      ...(Array.isArray(c.reconciliacoes) ? c.reconciliacoes : []),
      { em: new Date().toISOString(), antes, depois: {
        totalVendido: novo.totalVendido,
        totalPorMeio: novo.totalPorMeio,
        totalRecebido: novo.totalRecebido,
        diferenca: novo.diferenca,
      } },
    ].slice(-50);
    novo.reconciliadoEm = new Date().toISOString();
    mudou = true;
    return novo;
  });
  if (mudou) writeJson(CAIXAS_FILE, caixas);
}
reconciliarCaixasHistorico();
reconciliarPedidosForaDoPeriodo();

// ─── Outbox para o portal (fila durável de envio) ─────────────
// O PDV funciona OFFLINE: nada é enviado direto do balcão. Tudo que o
// portal precisa registrar (snapshot do dia, pedido a pedido, caixa e uso
// de senha master) é gravado AQUI primeiro e fica no arquivo até a
// internet voltar. O portal é idempotente (pedido por pedido.id,
// snapshot por loja+data, auditoria por uso.id), então reenviar é seguro.
//
// item = { id, tipo, chave, payload, criadoEm, atualizadoEm,
//          tentativas, ultimoErro, ultimoEnvioEm }
//   tipo  = 'vendas' | 'pedido' | 'caixa' | 'auditoria'
//   chave = identificador do registro no portal (data | pedidoId | usoId)
let filaPortal = readJson(FILA_PORTAL_FILE, []);
if (!Array.isArray(filaPortal)) filaPortal = [];
function saveFilaPortal() { writeJson(FILA_PORTAL_FILE, filaPortal); }

// Registro do que JÁ foi confirmado pelo portal:
// { "tipo:chave": { em: timestamp, hash: hashDoPayloadEnviado } }.
// Serve para o PDV não reenviar o histórico inteiro a cada boot (o portal é
// idempotente, mas reenviar tudo o tempo todo é desperdício e risco). O hash
// permite reenviar quando o registro mudou (ex.: pedido cancelado depois de
// pago) sem reenfileirar o que está igual.
let enviadosPortal = readJson(ENVIADOS_PORTAL_FILE, {});
if (!enviadosPortal || typeof enviadosPortal !== 'object' || Array.isArray(enviadosPortal)) enviadosPortal = {};
function saveEnviadosPortal() { writeJson(ENVIADOS_PORTAL_FILE, enviadosPortal); }

function hashPayload(payload) {
  try {
    return crypto.createHash('sha256').update(JSON.stringify(payload === undefined ? null : payload)).digest('hex');
  } catch {
    return null;
  }
}

function filaPortalItem(tipo, chave) {
  return filaPortal.find((i) => i && i.tipo === tipo && i.chave === String(chave)) || null;
}

// Enfileira (ou atualiza) um registro. Reenfileirar o mesmo tipo+chave
// ATUALIZA o payload em vez de duplicar (o snapshot do dia evolui com
// as vendas que entram depois).
//
// prioridade=true coloca o item NA FRENTE da fila. É usado por cancelamento e
// mudança de status: esses registros não podem esperar atrás de um backlog de
// histórico (senão o admin só vê o cancelamento horas depois).
function enfileirarPortal({ tipo, chave, payload, prioridade = false } = {}) {
  const t = String(tipo || '').trim();
  const c = String(chave || '').trim();
  if (!t || !c) return null;

  const paraFrente = (item) => {
    if (!prioridade) return;
    const idx = filaPortal.indexOf(item);
    if (idx > 0) {
      filaPortal.splice(idx, 1);
      filaPortal.unshift(item);
    }
  };

  const existente = filaPortalItem(t, c);
  if (existente) {
    if (payload !== undefined && payload !== null) existente.payload = payload;
    existente.atualizadoEm = Date.now();
    paraFrente(existente);
    saveFilaPortal();
    return { item: existente, criado: false };
  }
  // Já foi confirmado com ESTE conteúdo? Então não há nada de novo a enviar.
  // Comparar o hash (e não só a chave) é o que permite propagar alterações
  // posteriores — p.ex. cancelamento de um pedido que já subiu como pago.
  const enviado = enviadosPortal[t + ':' + c];
  const hashEnviado = enviado && typeof enviado === 'object' ? enviado.hash : null;
  const hashNovo = hashPayload(payload);
  if (hashEnviado && hashNovo && hashEnviado === hashNovo) {
    return { item: null, criado: false, inalterado: true };
  }
  const item = {
    id: 'q-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex'),
    tipo: t,
    chave: c,
    payload: payload === undefined ? null : payload,
    criadoEm: Date.now(),
    atualizadoEm: Date.now(),
    tentativas: 0,
    ultimoErro: '',
    ultimoEnvioEm: null,
  };
  if (prioridade) filaPortal.unshift(item);
  else filaPortal.push(item);
  saveFilaPortal();
  emit('portal:fila', { total: filaPortal.length });
  return { item, criado: true };
}

// Confirmação do portal: o item saiu com sucesso e sai da fila (e fica
// registrado como enviado para não ser reenviado).
function confirmarPortal({ id, tipo, chave } = {}) {
  const removidos = [];
  filaPortal = filaPortal.filter((i) => {
    if (id && i.id === id) { removidos.push(i); return false; }
    if (!id && tipo && chave && i.tipo === tipo && i.chave === String(chave)) { removidos.push(i); return false; }
    return true;
  });
  if (removidos.length) {
    saveFilaPortal();
    for (const i of removidos) {
      enviadosPortal[i.tipo + ':' + i.chave] = { em: Date.now(), hash: hashPayload(i.payload) };
    }
    saveEnviadosPortal();
    emit('portal:fila', { total: filaPortal.length });
  }
  return { success: true, restantes: filaPortal.length, confirmados: removidos.length };
}

// Falha no envio: o item CONTINUA na fila (não se perde nada) e a
// tentativa fica registrada para o operador ver no ⚙.
function erroPortal({ id, erro, offline = false } = {}) {
  const item = filaPortal.find((i) => i.id === id);
  if (!item) return { success: false, error: 'ITEM_NAO_ENCONTRADO' };
  if (offline) {
    item.tentativas = 0;
    item.ultimoErro = 'sem conexão: ' + String(erro || '').slice(0, 280);
  } else {
    item.tentativas = (item.tentativas || 0) + 1;
    item.ultimoErro = String(erro || '').slice(0, 300);
  }
  item.ultimoEnvioEm = Date.now();
  saveFilaPortal();
  return { success: true, tentativas: item.tentativas };
}
function reativarFilaPortal() {
  let reativados = 0;
  for (const item of filaPortal) {
    if ((item.tentativas || 0) >= 5) {
      item.tentativas = 0;
      item.ultimoErro = '';
      reativados++;
    }
  }
  if (reativados) saveFilaPortal();
  return { success: true, reativados, total: filaPortal.length };
}

function filaPortalParaUI() {
  return filaPortal.map((i) => ({
    id: i.id,
    tipo: i.tipo,
    chave: i.chave,
    // payload é obrigatório: o drain do PDV envia o registro COMPLETO ao
    // portal (sem ele o item seria reenviado como objeto vazio).
    payload: i.payload,
    tentativas: i.tentativas || 0,
    ultimoErro: i.ultimoErro || '',
    criadoEm: i.criadoEm || null,
    ultimoEnvioEm: i.ultimoEnvioEm || null,
  }));
}

// ─── Cache local do portal (preços, equipe, credenciais) ──────
// O PDV precisa continuar funcionando sem internet: guarda aqui a última
// versão conhecida do catálogo e da equipe para cobrar o PREÇO CERTO e
// autenticar o operador quando a rede cai. As senhas nunca são
// gravadas em claro — só o hash sha256 (para conferência offline).
let cachePortal = readJson(CACHE_PORTAL_FILE, {});
if (!cachePortal || typeof cachePortal !== 'object' || Array.isArray(cachePortal)) cachePortal = {};
function saveCachePortal() { writeJson(CACHE_PORTAL_FILE, cachePortal); }

function mesclarCachePortal(partial = {}) {
  const p = partial || {};
  // Credenciais: { usuario: senha } → { usuario: { hash, atualizadoEm } }
  if (p.credenciais && typeof p.credenciais === 'object') {
    const cred = { ...(cachePortal.credenciais || {}) };
    for (const [usuario, senha] of Object.entries(p.credenciais)) {
      const u = String(usuario || '').trim();
      if (!u || !senha) continue;
      cred[u] = {
        hash: crypto.createHash('sha256').update(String(senha)).digest('hex'),
        atualizadoEm: Date.now(),
      };
    }
    p.credenciais = cred;
  }
  cachePortal = { ...cachePortal, ...p, atualizadoEm: Date.now() };
  saveCachePortal();
  return cachePortal;
}

function conferirCredencialCache(usuario, senha) {
  const u = String(usuario || '').trim();
  const h = crypto.createHash('sha256').update(String(senha || '')).digest('hex');
  const entry = (cachePortal.credenciais || {})[u];
  if (entry && entry.hash && h === entry.hash) return true;
  const alvo = u.toLowerCase();
  return (Array.isArray(cachePortal.equipe) ? cachePortal.equipe : []).some((x) => {
    if (!x || !x.senhaHash || x.senhaHash !== h) return false;
    const nome = String(x.usuario || x.login || x.nome || '').trim().toLowerCase();
    return nome === alvo;
  });
}

// Re-carrega o estado em memória após relocar o diretório de dados (troca de
// pasta no ⚙): o outro diretório pode ter seus próprios pedidos/caixa/etc.
function recarregarEstadoLocal() {
  counter = parseInt(readText(COUNTER_FILE), 10) || 0;
  pedidos = readJson(PEDIDOS_FILE, []);
  auditoria = readJson(AUDITORIA_FILE, []);
  testes = readJson(TESTES_FILE, []);
  impressoes = readJson(IMPRESSOES_FILE, []);
  caixa = readJson(CAIXA_FILE, null);
  caixas = readJson(CAIXAS_FILE, []);
  reconciliarCaixasHistorico();
  reconciliarPedidosForaDoPeriodo();
  pastaImportadas = readJson(PASTA_IMPORTADAS_FILE, {});
  const filaRecarregada = normalizarFilaImpressao(readJson(FILA_IMPRESSAO_FILE, []));
  filaImpressao = filaRecarregada.lista;
  if (filaRecarregada.mudou) saveFila();
  filaPortal = (() => {
    const arr = readJson(FILA_PORTAL_FILE, []);
    return Array.isArray(arr) ? arr.filter((i) => i && i.tipo && i.chave) : [];
  })();
  cachePortal = readJson(CACHE_PORTAL_FILE, {});
  if (!cachePortal || typeof cachePortal !== 'object' || Array.isArray(cachePortal)) cachePortal = {};
  enviadosPortal = readJson(ENVIADOS_PORTAL_FILE, {});
  if (!enviadosPortal || typeof enviadosPortal !== 'object' || Array.isArray(enviadosPortal)) enviadosPortal = {};
}

// ─── Ribbon (contagem de papel) ──────────────────────────────
function getRibbon() {
  let v = parseInt(readText(RIBBON_FILE), 10);
  if (Number.isNaN(v)) v = 400;
  return v;
}
function consumeRibbon(units) {
  const current = getRibbon();
  const waste = (current + units) % 2;
  const consumed = units + waste;
  const remaining = Math.max(current - consumed, 0);
  writeText(RIBBON_FILE, String(remaining));
  return { consumed, previous: current, remaining, waste };
}

// ─── SSE ─────────────────────────────────────────────────────
const sseClients = new Set();
const ssePdvDispositivos = new Map();
function ipDoCliente(req) {
  return String((req && req.socket && req.socket.remoteAddress) || '').replace(/^::ffff:/, '');
}
function contarDispositivosPdv() {
  const ips = new Set();
  for (const ip of ssePdvDispositivos.values()) {
    if (ip) ips.add(ip);
  }
  return ips.size;
}
function emit(event, data) {
  const payload = typeof data === 'string'
    ? `event: ${event}\ndata: ${data}\n\n`
    : `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const client of sseClients) {
    try { client.write(payload); } catch {
      sseClients.delete(client);
      ssePdvDispositivos.delete(client);
    }
  }
}

// ─── Sessões ─────────────────────────────────────────────────
function sessaoDir(id) { return path.join(SESSOES_DIR, sanitizeSegment(id)); }
function sessaoMetaPath(id) { return path.join(sessaoDir(id), 'meta.json'); }

function sessaoComFotos(id, meta) {
  const dir = sessaoDir(id);
  const previews = safeReadDir(path.join(dir, 'previews'));
  const originais = safeReadDir(path.join(dir, 'originais'));
  const originalSet = new Set(originais);
  return {
    ...meta,
    fotos: previews.map((f) => ({ name: f, preview: true, original: originalSet.has(f) })),
    fotosQtd: previews.length,
  };
}

function getSessao(id) {
  const meta = readJson(sessaoMetaPath(id), null);
  if (!meta) return null;
  return sessaoComFotos(id, meta);
}

function safeReadDir(dir) {
  try { return fs.readdirSync(dir).filter((f) => !f.startsWith('.')); } catch { return []; }
}

function sessaoDataIso(sessao) {
  const t = Number(sessao && sessao.criadaEm);
  if (!t) return '';
  const d = new Date(t);
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

function listarSessoes({ data = '', limite = 0, resumo = false } = {}) {
  const ids = safeReadDir(SESSOES_DIR);
  const out = [];
  for (const id of ids) {
    const meta = readJson(sessaoMetaPath(id), null);
    if (!meta) continue;
    if (data && sessaoDataIso(meta) !== data) continue;
    if (resumo) {
      const fotosQtd = safeReadDir(path.join(sessaoDir(id), 'previews')).length;
      out.push({ ...meta, fotos: [], fotosQtd, resumo: true });
    } else {
      const sessao = sessaoComFotos(id, meta);
      if (sessao) out.push(sessao);
    }
  }
  out.sort((a, b) => (b.criadaEm || 0) - (a.criadaEm || 0));
  return limite > 0 ? out.slice(0, limite) : out;
}

function atualizarSessao(id, patch) {
  const meta = readJson(sessaoMetaPath(id), null);
  if (!meta) return;
  writeJson(sessaoMetaPath(id), { ...meta, ...patch });
}

// ─── HTTP helpers ────────────────────────────────────────────
function sendJson(res, code, data) {
  const body = JSON.stringify(data);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,PUT,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  });
  res.end(body);
}
function readBody(req, maxBytes = 200 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('Corpo maior que o limite'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

const WEB_DIR = (() => {
  const env = String(process.env.NATAL_WEB_DIR || '').trim();
  if (env) return path.resolve(env);
  const aoLado = path.join(__dirname, 'web');
  if (fs.existsSync(path.join(aoLado, 'vendas.html'))) return aoLado;
  return path.resolve(__dirname, '..', 'dist');
})();

const WEB_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

// ─── Compressão do PDV web (iPad carrega JS/CSS/HTML a cada abertura) ──────
// Sem compressão o shell do PDV passa de 400 KB; com brotli/gzip cai para
// ~110 KB. O cache abaixo evita recomprimir o mesmo arquivo a cada request;
// a chave inclui mtime/tamanho para invalidar sozinha depois de um build.
const COMPRESSIBLE_WEB_EXTS = new Set(['.html', '.js', '.css', '.json', '.svg', '.webmanifest', '.txt', '.map']);
const COMPRESS_CACHE_MAX = 48;
const _compressCache = new Map();

function encodingAceita(req) {
  const a = String(req.headers['accept-encoding'] || '').toLowerCase();
  if (/\bbr\b/.test(a)) return 'br';
  if (/\bgzip\b/.test(a)) return 'gzip';
  return '';
}

function etagArquivo(st, enc) {
  const base = `${st.size.toString(16)}-${Math.floor(st.mtimeMs || st.mtime.getTime()).toString(16)}`;
  return `"${base}${enc ? '-' + enc : ''}"`;
}

function comprimidoPara(full, st, enc) {
  const key = `${full}|${st.size}|${Math.floor(st.mtimeMs || st.mtime.getTime())}|${enc}`;
  const hit = _compressCache.get(key);
  if (hit) return hit;
  const raw = fs.readFileSync(full);
  const out = enc === 'br'
    ? zlib.brotliCompressSync(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } })
    : zlib.gzipSync(raw, { level: 9 });
  _compressCache.set(key, out);
  if (_compressCache.size > COMPRESS_CACHE_MAX) {
    const primeira = _compressCache.keys().next().value;
    _compressCache.delete(primeira);
  }
  return out;
}

function sendPdvPairingPage(res, code, titulo, mensagem) {
  const body = `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${titulo} - Maxx Foto</title>
<style>
  :root{color-scheme:dark}
  *{box-sizing:border-box}
  body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;background:#0a1626;color:#f5efe3;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
  main{width:100%;max-width:480px;background:#0f2039;border:1px solid #24466f;border-radius:16px;padding:28px;text-align:center}
  h1{margin:0 0 12px;font-size:24px;color:#e8c787}
  p{margin:0 0 18px;line-height:1.55;color:#a9b8cc}
  a{display:inline-block;padding:12px 20px;border-radius:10px;background:#d4a24c;color:#0a1626;font-weight:700;text-decoration:none}
</style>
</head>
<body>
<main>
  <h1>${titulo}</h1>
  <p>${mensagem}</p>
  <a href="/pdv/">Atualizar</a>
</main>
</body>
</html>`;
  res.writeHead(code, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function servirPdv(req, res, relativo) {
  let alvo;
  try {
    alvo = decodeURIComponent(String(relativo || '')).replace(/^\/+/, '');
  } catch {
    return sendJson(res, 400, { success: false, error: 'Caminho inválido' });
  }
  const partes = alvo.split(/[\\/]+/);
  if (!alvo || partes.some((seg) => seg === '..' || seg.startsWith('.'))) {
    return sendJson(res, 404, { success: false, error: 'Rota nao encontrada' });
  }
  const full = path.resolve(WEB_DIR, alvo);
  if (full !== WEB_DIR && !full.startsWith(WEB_DIR + path.sep)) {
    return sendJson(res, 403, { success: false, error: 'Acesso negado' });
  }
  let st;
  try {
    st = fs.statSync(full);
  } catch {
    return sendJson(res, 404, { success: false, error: 'Rota nao encontrada' });
  }
  if (!st.isFile()) {
    return sendJson(res, 404, { success: false, error: 'Rota nao encontrada' });
  }
  const ext = path.extname(full).toLowerCase();
  const html = ext === '.html';
  const assetLongo = /^assets[\\/]/.test(alvo);
  const comprimivel = COMPRESSIBLE_WEB_EXTS.has(ext) && st.size >= 1024 && st.size <= 8 * 1024 * 1024;
  const enc = comprimivel ? encodingAceita(req) : '';
  const etag = etagArquivo(st, enc);
  const cacheControl = html ? 'no-cache' : (assetLongo ? 'public, max-age=31536000, immutable' : 'public, max-age=3600');
  const headers = {
    'Content-Type': WEB_MIME[ext] || 'application/octet-stream',
    'Cache-Control': cacheControl,
    'X-Content-Type-Options': 'nosniff',
    'ETag': etag,
    'Last-Modified': st.mtime.toUTCString(),
  };
  if (comprimivel) headers['Vary'] = 'Accept-Encoding';

  const inm = String(req.headers['if-none-match'] || '');
  const ims = req.headers['if-modified-since'];
  const etagSemAspas = etag.replace(/^"|"$/g, '');
  const bateEtag = inm ? inm.split(',').some((s) => {
    const v = s.trim().replace(/^W\//, '').replace(/^"|"$/g, '');
    return v === etagSemAspas;
  }) : false;
  const bateData = !inm && ims && Date.parse(ims) >= Math.floor(st.mtimeMs / 1000) * 1000;
  if (bateEtag || bateData) {
    res.writeHead(304, headers);
    res.end();
    return;
  }

  if (enc) {
    let body = null;
    try {
      body = comprimidoPara(full, st, enc);
    } catch (e) {
      console.error(`[natal-core] compressao PDV falhou (${path.basename(full)}): ${e.message}`);
    }
    if (body) {
      headers['Content-Encoding'] = enc;
      headers['Content-Length'] = body.length;
      res.writeHead(200, headers);
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      res.end(body);
      return;
    }
    // Compressão falhou: responde sem compressão e com ETag sem o sufixo.
    delete headers['Vary'];
    headers['ETag'] = etagArquivo(st, '');
  }

  headers['Content-Length'] = st.size;
  res.writeHead(200, headers);
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  const stream = fs.createReadStream(full);
  stream.on('error', () => { try { res.destroy(); } catch {} });
  stream.pipe(res);
}

// ─── Envio digital — galeria pública /natal (FTP, fila durável) ────────────
// O PDV compõe o JPEG da foto digital (pose única) e manda com o CÓDIGO da
// venda + sequência. O sidecar grava em disco (galeria/<CODIGO>/<seq>.jpg),
// sobe por FTP como <CODIGO>_<seq>.jpg e, por ÚLTIMO, o manifesto
// <CODIGO>.json — a página /natal só lista as fotos quando o manifesto
// existe, então nunca aparece meia venda. Sem internet nada se perde: tudo
// fica na pasta local e um worker reenvia sozinho (60s + gatilhos). A venda
// nunca depende do envio ter dado certo.
const GALERIA_SYNC_MS = 60000;
const GALERIA_FTP_TIMEOUT_MS = 60000;
const GALERIA_FTP_TENTATIVAS = 3; // o host FTP do portal conecta lento/intermitente
const GALERIA_LOCK_MS = 5 * 60000;
const GALERIA_RECUPERACAO_MS = 90000;
const galeriaLocks = new Map();
let _galeriaWorkerRodando = false;
let _galeriaWorkerInicio = 0;

function comTimeout(promise, ms, mensagem) {
  let timer;
  const limite = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(mensagem)), ms);
  });
  return Promise.race([promise, limite]).finally(() => clearTimeout(timer));
}

function galeriaCodigoValido(codigo) {
  return /^[A-Z0-9]{4,12}$/.test(String(codigo || ''));
}
function galeriaCodigoDir(codigo) { return path.join(GALERIA_DIR, sanitizeSegment(String(codigo || '').toUpperCase())); }
function galeriaMetaPath(codigo) { return path.join(galeriaCodigoDir(codigo), 'meta.json'); }
function lerGaleriaMeta(codigo) { return readJson(galeriaMetaPath(codigo), null); }
function salvarGaleriaMeta(meta) {
  fs.mkdirSync(galeriaCodigoDir(meta.codigo), { recursive: true });
  writeJson(galeriaMetaPath(meta.codigo), meta);
}
function galeriaArquivoRemoto(codigo, seq) { return `${codigo}_${seq}.jpg`; }
function galeriaPendente(meta) {
  if (!meta) return false;
  const fotos = Array.isArray(meta.fotos) ? meta.fotos : [];
  if (fotos.some((f) => !f.enviadoEm)) return true;
  // finalizou com mais fotos do que chegaram ao disco: não publica pela metade.
  if (Number(meta.total || 0) > fotos.length) return true;
  // o manifesto só vale DEPOIS que o PDV finaliza a venda (todas as fotos já
  // chegaram) — evita publicar uma venda pela metade se uma foto falhar.
  return !!meta.finalizadoEm && !meta.manifestoEnviadoEm;
}
function listarGalerias() {
  const out = [];
  let entradas = [];
  try { entradas = fs.readdirSync(GALERIA_DIR, { withFileTypes: true }); } catch { return out; }
  for (const ent of entradas) {
    if (!ent.isDirectory()) continue;
    const meta = lerGaleriaMeta(ent.name);
    if (meta && meta.codigo) out.push(meta);
  }
  return out.sort((a, b) => (b.criadoEm || 0) - (a.criadoEm || 0));
}
function galeriaStatusUI(meta) {
  const fotos = Array.isArray(meta.fotos) ? meta.fotos : [];
  const total = Math.max(Number(meta.total || 0) || 0, fotos.length);
  return {
    codigo: meta.codigo,
    pedidoId: meta.pedidoId || null,
    criadoEm: meta.criadoEm || null,
    total,
    fotos: fotos.length,
    faltamFotos: Math.max(0, total - fotos.length),
    enviadas: fotos.filter((f) => f.enviadoEm).length,
    finalizado: !!meta.finalizadoEm,
    manifestoEnviado: !!meta.manifestoEnviadoEm,
    recuperado: !!meta.recuperadoEm,
    pendente: galeriaPendente(meta),
    tentativas: meta.tentativas || 0,
    ultimoErro: meta.ultimoErro || '',
    ultimoEnvioEm: meta.ultimoEnvioEm || null,
    // Referências das fotos (sessão/arquivo + ajustes) enviadas pelo PDV no
    // /finalizar. Permite ao PDV REGERAR a foto se ela não chegou ao disco
    // (app fechou no meio do compose) sem precisar refazer a venda.
    refs: Array.isArray(meta.refs) ? meta.refs : [],
  };
}

// Cliente FTP mínimo (USER/PASS/TYPE I/CWD/PASV/STOR) em cima de node:net —
// zero deps, como o resto do sidecar. Usa PASV e conecta o canal de dados no
// MESMO host do controle (não no IP anunciado no 227), que costuma ser
// interno em servidores com NAT.
function ftpUpload({ host, port = 21, user, pass, folder = '', filename, buffer, timeout = 45000 }) {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host, port, timeout });
    sock.setTimeout(timeout);
    let buf = '';
    let cur = [];
    const queue = [];
    let pending = null;
    let settled = false;

    const settle = (err, val) => {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch {}
      pending = null;
      if (err) reject(err); else resolve(val);
    };
    const onData = (chunk) => {
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl + 1);
        buf = buf.slice(nl + 1);
        const clean = line.replace(/\r?\n$/, '');
        cur.push(clean);
        // uma resposta termina quando a linha começa com "NNN " (espaço, não '-')
        if (/^\d{3} /.test(clean)) {
          const resp = cur.join('\n');
          cur = [];
          if (pending) { const p = pending; pending = null; p(resp); }
          else queue.push(resp);
        }
      }
    };
    const readResp = () => {
      if (queue.length) return Promise.resolve(queue.shift());
      return new Promise((res) => { pending = res; });
    };
    const cmd = async (linha, ...ok) => {
      sock.write(linha + '\r\n');
      const resp = await readResp();
      const code = resp.slice(0, 3);
      if (ok.length && !ok.includes(code)) throw new Error(`${linha.split(' ')[0]}: ${resp.replace(/\s+/g, ' ')}`);
      return resp;
    };

    sock.on('data', onData);
    sock.on('timeout', () => settle(new Error('Timeout no FTP')));
    sock.on('error', (e) => settle(e));
    sock.on('close', () => { if (!settled) settle(new Error('FTP: conexão encerrada')); });

    (async () => {
      try {
        const greeting = await readResp();
        if (!greeting.startsWith('220')) throw new Error('FTP: ' + greeting.replace(/\s+/g, ' '));
        let r = await cmd(`USER ${user}`);
        if (r.startsWith('331')) r = await cmd(`PASS ${pass}`);
        if (!r.startsWith('230')) throw new Error('FTP login: ' + r.replace(/\s+/g, ' '));
        await cmd('TYPE I', '200');
        if (folder) await cmd(`CWD ${folder}`, '250', '200');
        const pasv = await cmd('PASV', '227');
        const m = /\(([0-9,]+)\)/.exec(pasv);
        if (!m) throw new Error('FTP PASV inválido');
        const nums = m[1].split(',').map(Number);
        const dataPort = nums[4] * 256 + nums[5];

        const dataSock = net.connect({ host, port: dataPort });
        dataSock.setTimeout(timeout);
        await new Promise((res, rej) => {
          dataSock.once('connect', res);
          dataSock.once('error', rej);
          dataSock.once('timeout', () => rej(new Error('Timeout no canal de dados FTP')));
        });

        sock.write(`STOR ${filename}\r\n`);
        const st = await readResp();
        if (!(st.startsWith('150') || st.startsWith('125'))) {
          dataSock.destroy();
          throw new Error('FTP STOR: ' + st.replace(/\s+/g, ' '));
        }
        dataSock.end(buffer);
        await new Promise((res) => dataSock.once('close', res));
        const fin = await readResp();
        if (!(fin.startsWith('226') || fin.startsWith('250'))) throw new Error('FTP upload: ' + fin.replace(/\s+/g, ' '));
        try { sock.write('QUIT\r\n'); } catch {}
        settle(null, true);
      } catch (e) {
        settle(e);
      }
    })();
  });
}

// O servidor FTP do portal (maxxfoto.com.br) às vezes demora ~30s para aceitar
// o TCP e às vezes nem responde (o SO devolve ETIMEDOUT). Como é intermitente,
// vale reabrir a conexão: uma nova tentativa costuma passar. Tenta algumas
// vezes antes de desistir — sem isso a UI acusava "sem internet" à toa.
async function ftpUploadComRetry(opts, rotulo) {
  let ultimoErro;
  for (let tentativa = 1; tentativa <= GALERIA_FTP_TENTATIVAS; tentativa++) {
    try {
      await comTimeout(
        ftpUpload({ ...opts, timeout: GALERIA_FTP_TIMEOUT_MS }),
        GALERIA_FTP_TIMEOUT_MS + 10000,
        `Timeout no envio ${rotulo} (FTP)`
      );
      return;
    } catch (e) {
      ultimoErro = e;
      if (tentativa < GALERIA_FTP_TENTATIVAS) await new Promise((r) => setTimeout(r, 3000 * tentativa));
    }
  }
  throw ultimoErro;
}

// Sobe um código inteiro: fotos que faltam + manifesto por último.
async function sincronizarGaleria(codigo, { forcar = false } = {}) {
  const c = String(codigo || '').toUpperCase();
  if (!galeriaCodigoValido(c)) return { success: false, error: 'Código inválido' };
  const lockAtual = galeriaLocks.get(c);
  if (lockAtual && Date.now() - lockAtual < GALERIA_LOCK_MS) {
    return { success: false, sincronizando: true, pendente: true };
  }
  if (lockAtual) galeriaLocks.delete(c); // lock órfão de um envio que travou
  let meta = lerGaleriaMeta(c);
  if (!meta) return { success: false, error: 'Código desconhecido' };
  if (!galeriaPendente(meta) && !forcar) {
    return { success: true, jaEnviado: true, pendente: false, codigo: c, fotos: (meta.fotos || []).length, manifestoEnviado: true };
  }
  const lockToken = { at: Date.now() };
  galeriaLocks.set(c, lockToken);
  const ftp = getFtpConfig();
  let falhou = false;
  let ultimoErro = '';
  try {
    if (!ftp.host || !ftp.user || !ftp.pass) throw new Error('Envio digital não configurado (FTP)');
    meta = lerGaleriaMeta(c); // relê (pode ter recebido foto nova enquanto esperava)
    for (const foto of meta.fotos || []) {
      if (foto.enviadoEm) continue;
      try {
        const file = path.join(galeriaCodigoDir(c), `${foto.seq}.jpg`);
        const buffer = fs.readFileSync(file);
        lockToken.at = Date.now();
        await ftpUploadComRetry(
          { host: ftp.host, port: ftp.port, user: ftp.user, pass: ftp.pass, folder: ftp.folder, filename: galeriaArquivoRemoto(c, foto.seq), buffer },
          `da foto ${c}/${foto.seq}`
        );
        foto.enviadoEm = Date.now();
        foto.erro = '';
        salvarGaleriaMeta(meta);
      } catch (e) {
        falhou = true;
        ultimoErro = (e && e.message) || String(e);
        foto.erro = ultimoErro;
        salvarGaleriaMeta(meta);
        break; // sem internet: para aqui e tenta de novo no próximo ciclo
      }
    }
    const fotos = meta.fotos || [];
    const todasOk = !!meta.finalizadoEm && fotos.length > 0
      && fotos.length >= Number(meta.total || 0) && fotos.every((f) => f.enviadoEm);
    if (!falhou && todasOk && !meta.manifestoEnviadoEm) {
      const manifesto = {
        codigo: c,
        criadoEm: meta.criadoEm || Date.now(),
        pedidoId: meta.pedidoId || null,
        total: fotos.length,
        fotos: fotos.map((f) => ({ seq: f.seq, arquivo: galeriaArquivoRemoto(c, f.seq) })),
      };
      try {
        lockToken.at = Date.now();
        await ftpUploadComRetry(
          { host: ftp.host, port: ftp.port, user: ftp.user, pass: ftp.pass, folder: ftp.folder, filename: `${c}.json`, buffer: Buffer.from(JSON.stringify(manifesto), 'utf-8') },
          `do manifesto ${c}`
        );
        meta.manifestoEnviadoEm = Date.now();
        meta.ultimoErro = '';
        salvarGaleriaMeta(meta);
        console.log(`[natal-core] Envio digital OK: ${c} (${fotos.length} foto${fotos.length === 1 ? '' : 's'})`);
        emit('galeria:enviado', { codigo: c, fotos: fotos.length });
      } catch (e) {
        falhou = true;
        ultimoErro = (e && e.message) || String(e);
      }
    }
  } catch (e) {
    falhou = true;
    ultimoErro = (e && e.message) || String(e);
  } finally {
    if (galeriaLocks.get(c) === lockToken) galeriaLocks.delete(c);
  }
  meta = lerGaleriaMeta(c) || meta;
  meta.atualizadoEm = Date.now();
  meta.ultimoEnvioEm = Date.now();
  meta.tentativas = (meta.tentativas || 0) + (falhou ? 1 : 0);
  if (falhou) {
    meta.ultimoErro = ultimoErro;
    console.warn(`[natal-core] Envio digital pendente (${c}): ${ultimoErro}`);
  }
  salvarGaleriaMeta(meta);
  return {
    success: !falhou && !!meta.manifestoEnviadoEm,
    codigo: c,
    pendente: galeriaPendente(meta),
    fotos: (meta.fotos || []).length,
    enviadas: (meta.fotos || []).filter((f) => f.enviadoEm).length,
    manifestoEnviado: !!meta.manifestoEnviadoEm,
    error: falhou ? ultimoErro : undefined,
  };
}

function pedidoDaGaleria(meta) {
  if (!meta) return null;
  const lista = Array.isArray(pedidos) ? pedidos : readJson(PEDIDOS_FILE, []);
  const codigo = String(meta.codigo || '').toUpperCase();
  return lista.find((p) => {
    if (!p) return false;
    if (meta.pedidoId && String(p.id || '') === String(meta.pedidoId)) return true;
    return codigo && String(p.codigoDigital || '').toUpperCase() === codigo;
  }) || null;
}

// Galerias antigas podiam ficar com todas as fotos no disco mas sem
// finalizadoEm (o PDV fechou antes do /finalizar ou o FTP travou o request).
// Se a venda existe e está paga, recupera o marcador e deixa o worker publicar.
function recuperarGaleriasOrfas() {
  const agora = Date.now();
  for (const meta of listarGalerias()) {
    if (!meta || meta.finalizadoEm || meta.manifestoEnviadoEm) continue;
    const fotos = Array.isArray(meta.fotos) ? meta.fotos : [];
    if (!fotos.length || !fotos.every((f) => f.enviadoEm)) continue;
    if (agora - Number(meta.atualizadoEm || meta.criadoEm || 0) < GALERIA_RECUPERACAO_MS) continue;
    const pedido = pedidoDaGaleria(meta);
    if (!pedido) continue;
    const status = String(pedido.status || '').toLowerCase();
    if (status !== 'pago' && status !== 'impresso') continue;
    const digitais = (Array.isArray(pedido.produtos) ? pedido.produtos : [])
      .filter((p) => p && p.key === 'foto-digital')
      .reduce((s, p) => s + Math.max(1, Number(p.qty) || 1), 0);
    const esperado = Math.max(Number(meta.total || 0) || 0, digitais, fotos.length);
    meta.total = esperado;
    meta.pedidoId = meta.pedidoId || pedido.id || null;
    if (fotos.length < esperado) {
      // faltam arquivos locais: mantém visível na fila, mas não publica pela metade.
      if (!meta.ultimoErro) meta.ultimoErro = `Faltam ${esperado - fotos.length} foto(s) no disco do PDV`;
      meta.atualizadoEm = agora;
      salvarGaleriaMeta(meta);
      continue;
    }
    meta.finalizadoEm = Number(pedido.pagoEm || pedido.criadoEm) || agora;
    meta.recuperadoEm = agora;
    meta.atualizadoEm = agora;
    salvarGaleriaMeta(meta);
    console.log(`[natal-core] Galeria recuperada: ${meta.codigo} (venda ${pedido.id})`);
  }
}

async function sincronizarGaleriasPendentes() {
  if (_galeriaWorkerRodando && Date.now() - _galeriaWorkerInicio < 10 * 60000) return;
  _galeriaWorkerRodando = true;
  _galeriaWorkerInicio = Date.now();
  try {
    recuperarGaleriasOrfas();
    for (const meta of listarGalerias()) {
      if (!galeriaPendente(meta)) continue;
      try {
        await comTimeout(sincronizarGaleria(meta.codigo), 4 * 60000, `Timeout ao sincronizar ${meta.codigo}`);
      } catch {}
    }
  } finally {
    _galeriaWorkerRodando = false;
  }
}

function galeriaReceberFoto(codigo, seq, buffer) {
  const c = String(codigo || '').toUpperCase();
  if (!galeriaCodigoValido(c)) return { error: 'Código inválido' };
  if (!Number.isFinite(seq) || seq < 1 || seq > 50) return { error: 'Sequência inválida' };
  if (!buffer || !buffer.length) return { error: 'Imagem vazia' };
  if (buffer.length > 16 * 1024 * 1024) return { error: 'Imagem muito grande' };
  if (buffer[0] !== 0xFF || buffer[1] !== 0xD8 || buffer[2] !== 0xFF) return { error: 'Formato inválido (JPEG)' };
  const dir = galeriaCodigoDir(c);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${seq}.jpg`), buffer);
  const meta = lerGaleriaMeta(c) || {
    codigo: c, criadoEm: Date.now(), pedidoId: null, total: 0,
    fotos: [], manifestoEnviadoEm: null, tentativas: 0, ultimoErro: '',
  };
  meta.fotos = Array.isArray(meta.fotos) ? meta.fotos : [];
  const existente = meta.fotos.find((f) => f.seq === seq);
  if (existente) {
    existente.enviadoEm = null; // reenvio (ex.: "Tentar novamente")
    existente.erro = '';
  } else {
    meta.fotos.push({ seq, enviadoEm: null, erro: '' });
    if (meta.manifestoEnviadoEm) meta.manifestoEnviadoEm = null; // manifesto precisa incluir a nova foto
  }
  meta.fotos.sort((a, b) => a.seq - b.seq);
  meta.atualizadoEm = Date.now();
  salvarGaleriaMeta(meta);
  return { meta };
}

// ─── Impressão ASK-400 ───────────────────────────────────────
// FILA PERSISTENTE de impressão: quando a impressora está desligada, o pedido
// PAGO fica enfileirado (fila-impressao.json) e um worker (a cada 15s + kick no
// enfileiramento e no /api/printer/status) retoma SOZINHO assim que a impressora
// voltar — inclusive depois de reiniciar o app. Nada mais fica dependendo de
// modal/clique do operador para a foto sair.
const JAVA_PRINTER_URL = 'http://localhost:8080/kws/v1/printer/print2';
const JAVA_CHECK_URL = 'http://localhost:8080/kws/v1/kiosk/checkPrinter';
const FILA_SCAN_MS = 15000;

function mediaForPaper(paper) {
  return paper === '15x20' ? '6x8' : '6x4';
}
// Normaliza a fila lida do disco. Um job só fica IMPRIMINDO enquanto ESTE
// processo está imprimindo; se veio assim do arquivo, o processo anterior morreu
// no meio (queda de energia/crash) e ninguém mais retomaria o job — ele ficaria
// preso para sempre e ainda bloquearia a reimpressão (409 "já está na fila").
// Devolver para PENDENTE é seguro: no boot não há impressão em andamento.
function normalizarFilaImpressao(arr) {
  const lista = Array.isArray(arr) ? arr.filter((j) => j && j.pedidoId) : [];
  let mudou = false;
  for (const j of lista) {
    if (j.estado === 'IMPRIMINDO') {
      j.estado = 'PENDENTE';
      j.tentadoEm = null;
      j.interrompidoEm = Date.now();
      mudou = true;
    }
  }
  return { lista, mudou };
}
const _filaInicial = normalizarFilaImpressao(readJson(FILA_IMPRESSAO_FILE, []));
let filaImpressao = _filaInicial.lista;
let _workerRodando = false;
function saveFila() {
  try { writeJson(FILA_IMPRESSAO_FILE, filaImpressao); } catch (e) { console.warn('[natal-core] falha ao salvar fila:', e.message); }
}
if (_filaInicial.mudou) saveFila();
function lerLeituraPapel(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
}
function infoImpressoraTemLeitura(info) {
  if (!info) return false;
  if (/impressora\s+n[ãa]o\s+encontrada/i.test(String(info.lastError || ''))) return false;
  return lerLeituraPapel(info.paperRemainHalfSize) !== null
    || lerLeituraPapel(info.paperRemain) !== null;
}
// Impressora "disponivel" para imprimir: o criterio do .28. A leitura de papel
// serve para exibir o estoque (e pode vir nula enquanto a ASK-400 termina uma
// foto), mas NAO pode segurar a fila de impressao.
function infoImpressoraDisponivel(info) {
  if (!info) return false;
  return !/impressora\s+n[ãa]o\s+encontrada/i.test(String(info.lastError || ''));
}
// Cache curto do checkPrinter: o PDV consulta /api/printer/status a cada 15s e
// o worker reaproveita essa leitura em vez de disparar outro checkPrinter
// (o Java sidecar atende em serie, entao cada chamada atrasa o print2).
const IMPRESSORA_CACHE_MS = 10000;
let _impressoraCache = { em: 0, online: false };
function invalidarCacheImpressora() {
  _impressoraCache = { em: 0, online: false };
}
// Impressora REAL respondendo (Java sidecar porta 8080 → checkPrinter).
async function impressoraOnline(forcar = false) {
  if (!forcar && Date.now() - _impressoraCache.em < IMPRESSORA_CACHE_MS) {
    return _impressoraCache.online;
  }
  const inicio = Date.now();
  let online = false;
  try {
    const resp = await fetch(JAVA_CHECK_URL, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(4000) });
    if (resp.ok) {
      const json = await resp.json();
      online = !!(json && json.status === 'OK' && Array.isArray(json.retorno)
        && json.retorno.some(infoImpressoraDisponivel));
    }
  } catch { online = false; }
  _impressoraCache = { em: Date.now(), online };
  const decorrido = Date.now() - inicio;
  if (decorrido > 1200) {
    console.log(`[natal-core] checkPrinter ${decorrido}ms -> ${online ? 'online' : 'offline'}`);
  }
  return online;
}
// Ultimo status lido do checkPrinter. O PDV consulta /api/printer/status a
// cada 15s, o resumo de papel e o fechamento tambem; repetir a chamada a cada
// poucos segundos so enfileira trabalho no Java (que atende em serie e fica
// atras do print2). Reaproveita a leitura recente e, durante uma impressao,
// nunca dispara outra.
let _ultimoStatusImpressora = { em: 0, status: null };
async function consultarImpressora(opts = {}) {
  const imprimindo = pedidosImprimindo.size > 0;
  const cacheado = _ultimoStatusImpressora.status;
  if (cacheado) {
    const idade = Date.now() - _ultimoStatusImpressora.em;
    if (imprimindo) return cacheado;
    if (idade < (Number.isFinite(opts.ttlMs) ? opts.ttlMs : 8000)) return cacheado;
  }
  let status = { connected: false, paper10x15: null, paper15x20: null, lastError: null };
  let disponivel = false;
  try {
    const resp = await fetch('http://localhost:8080/kws/v1/kiosk/checkPrinter', {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(5000),
    });
    if (resp.ok) {
      const json = await resp.json();
      if (json.status === 'OK' && Array.isArray(json.retorno) && json.retorno.length) {
        disponivel = json.retorno.some(infoImpressoraDisponivel);
        const info = json.retorno[0];
        const leitura10x15 = lerLeituraPapel(info.paperRemainHalfSize);
        const leitura15x20 = lerLeituraPapel(info.paperRemain);
        const temLeitura = infoImpressoraTemLeitura(info);
        const erroInfo = String(info.lastError || '').trim();
        status = {
          connected: temLeitura,
          paper10x15: temLeitura ? leitura10x15 : null,
          paper15x20: temLeitura ? leitura15x20 : null,
          lastError: temLeitura
            ? (erroInfo || null)
            : (erroInfo && erroInfo !== 'Sem erros' ? erroInfo : 'Impressora sem leitura de papel'),
        };
      } else {
        status.lastError = 'Impressora sem resposta (desligada ou sem papel)';
      }
    } else {
      status.lastError = 'HTTP ' + resp.status;
    }
  } catch (e) {
    status.lastError = e.message || String(e);
  }
  _impressoraCache = { em: Date.now(), online: disponivel };
  _ultimoStatusImpressora = { em: Date.now(), status };
  if (disponivel && filaImpressao.some((j) => j.estado === 'PENDENTE')) kickFila();
  return status;
}
async function callPrinter(url) {
  const ctrl = new AbortController();
  let estourou = false;
  const timer = setTimeout(() => { estourou = true; ctrl.abort(); }, 120000);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    const texto = await res.text().catch(() => '');
    if (!res.ok) throw new Error(`HTTP ${res.status}${texto ? ` — ${texto.slice(0, 160)}` : ''}`);
    // O Java responde HTTP 200 mesmo quando a ASK-400 recusa a foto (papel
    // acabou, jam, driver). O corpo diz o que realmente saiu
    // ({"status":"OK","retorno":{"totalFiles":N,"printed":N,"errors":N}});
    // ignorar isso marcava o pedido IMPRESSO e descontava ribbon de uma
    // impressão que não aconteceu.
    let json = null;
    try { json = texto ? JSON.parse(texto) : null; } catch { json = null; }
    if (json && String(json.status || '').toUpperCase() === 'ERROR') {
      throw new Error(json.descricao || json.error || 'Falha na impressora');
    }
    const ret = json && json.retorno && typeof json.retorno === 'object' && !Array.isArray(json.retorno)
      ? json.retorno : null;
    if (ret && (ret.totalFiles !== undefined || ret.printed !== undefined)) {
      const totalFiles = Number(ret.totalFiles) || 0;
      const printed = Number(ret.printed) || 0;
      const errors = Number(ret.errors) || 0;
      if (errors > 0 || printed < totalFiles) {
        throw new Error(`Impressora não imprimiu (${printed}/${totalFiles}${errors ? `, ${errors} erro(s)` : ''})`);
      }
    }
    return json;
  } catch (e) {
    // Timeout do print2 significa "não sei se saiu": re-tentar sozinho poderia
    // imprimir a mesma foto duas vezes. Marca para o worker não re-tentar e
    // pede conferência ao operador.
    if (estourou) {
      const err = new Error('A impressora não respondeu em 2 minutos — confira se a foto saiu antes de reimprimir.');
      err.timeout = true;
      throw err;
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}
function buildPrintList(items, pedidoId) {
  const list = [];
  const dir = path.join(PRINT_QUEUE_DIR, sanitizeSegment(pedidoId));
  for (const item of items) {
    const filename = sanitizeSegment(item.filename);
    const src = path.join(dir, filename);
    const dotIdx = filename.lastIndexOf('.');
    const baseName = dotIdx > 0 ? filename.substring(0, dotIdx) : filename;
    const ext = dotIdx > 0 ? filename.substring(dotIdx) : '';
    const media = mediaForPaper(item.key);
    const units = item.key === '15x20' ? 2 : 1;
    for (let q = 0; q < (item.qty || 1); q++) {
      list.push({
        src,
        destName: q === 0 ? filename : `${baseName}_${q}${ext}`,
        media,
        units,
        key: item.key,
      });
    }
  }
  return list;
}

// Roda o pipeline de impressão de um pedido. Retorna true se TODAS as fotos
// saíram (ribbon consumido, pedido IMPRESSO, sessão FINALIZADA). Retorna false
// se falhou NO MEIO (erro real de hardware/ribbon — o worker NÃO re-tenta sozinho
// pra não imprimir foto duplicada; o modal de erro continua no PDV).
async function runPrintPipeline(pedido, fotos, opts = {}) {
  const pedidoId = String(pedido.id);
  const reimpressao = opts.reimpressao === true;
  const listaFotos = Array.isArray(fotos) ? fotos : (pedido.fotos || []);
  const tmpRoot = path.join(os.tmpdir(), 'natal-print', sanitizeSegment(pedidoId));
  const queueDir = path.join(PRINT_QUEUE_DIR, sanitizeSegment(pedidoId));
  const inicioPipeline = Date.now();
  let printedUnits = 0;
  let ribbonConsumed = false;
  const fotosImpressas = []; // {key, qty} do que realmente saiu (ledger de papel)
  const consumirRibbonImpresso = () => {
    if (ribbonConsumed || printedUnits <= 0) return;
    consumeRibbon(printedUnits);
    ribbonConsumed = true;
  };
  const cancelado = () => pedido.status === 'CANCELADO';
  const pararPorCancelamento = () => {
    consumirRibbonImpresso();
    console.log(`[natal-core] Impressao do pedido ${pedido.numero} interrompida: pedido cancelado`);
    emit('print-complete', { pedidoId, success: false, canceled: true, reimpressao });
    return { ok: false, printedUnits, canceled: true };
  };
  try {
    const allPrints = buildPrintList(listaFotos, pedidoId);
    const total = allPrints.length;
    // Foto faltando no disco não pode ser "pulada": antes o pedido terminava
    // IMPRESSO, a sessão FINALIZADA e o ribbon era descontado sem a foto sair.
    const faltando = [...new Set(allPrints.filter((p) => !fs.existsSync(p.src)).map((p) => path.basename(p.src)))];
    if (faltando.length) {
      throw new Error(`Foto(s) não encontrada(s) na fila: ${faltando.slice(0, 3).join(', ')}${faltando.length > 3 ? ` (+${faltando.length - 3})` : ''}. Reenvie a impressão.`);
    }
    emit('print-start', { pedidoId, total, reimpressao, teste: !!opts.teste });

    for (let i = 0; i < total; i++) {
      if (cancelado()) return pararPorCancelamento();
      const { src, destName, media, units } = allPrints[i];
      if (!fs.existsSync(src)) {
        throw new Error(`Foto desapareceu durante a impressão: ${path.basename(src)}`);
      }
      const dir = path.join(tmpRoot, `${media}_${i}`);
      fs.mkdirSync(dir, { recursive: true });
      fs.copyFileSync(src, path.join(dir, destName));

      console.log(`[natal-core] Imprimindo ${i + 1}/${total}: ${destName} (${media})`);
      const inicioFoto = Date.now();
      await callPrinter(`${JAVA_PRINTER_URL}?code=${encodeURIComponent(dir)}&media=${media}&printerName=`);
      console.log(`[natal-core] print2 ${i + 1}/${total} ok em ${Date.now() - inicioFoto}ms`);

      printedUnits += units || 1;
      fotosImpressas.push({ key: allPrints[i].key, qty: 1 });
      emit('printer:progress', { current: i + 1, total });
      fs.rmSync(dir, { recursive: true, force: true });
      if (i < total - 1) await sleep(i === 0 ? 2000 : 1000);
    }

    if (cancelado()) return pararPorCancelamento();

    consumirRibbonImpresso();
    const ribbon = getRibbon();

    if (opts.teste) {
      const idx = testes.findIndex((t) => t.id === pedido.id);
      if (idx >= 0) {
        testes[idx] = { ...testes[idx], status: 'IMPRESSO', impressoEm: Date.now() };
        saveTestes();
      }
      registrarImpressao(pedido, listaFotos, { ...opts, teste: true });
      emit('teste:impresso', { testeId: pedido.id, lojaId: pedido.lojaId || '' });
      emit('print-complete', { pedidoId, testeId: pedido.id, success: true, teste: true });
      fs.rmSync(queueDir, { recursive: true, force: true });
      fs.rmSync(tmpRoot, { recursive: true, force: true });
      console.log(`[natal-core] Teste ${pedido.id} impresso em ${Date.now() - inicioPipeline}ms (ribbon: ${ribbon})`);
      return { ok: true, printedUnits };
    }

    pedidos = pedidos.map((p) => (p.id === pedido.id
      ? { ...p, status: 'IMPRESSO', impressoEm: p.impressoEm || Date.now() }
      : p));
    savePedidos();
    const sessaoAtual = pedido.sessaoId ? getSessao(pedido.sessaoId) : null;
    if (sessaoAtual && sessaoAtual.estado !== ESTADOS.FINALIZADA) {
      atualizarSessao(pedido.sessaoId, { estado: ESTADOS.FINALIZADA, finalizadaEm: Date.now() });
      emit('sessao:status', { id: pedido.sessaoId, estado: ESTADOS.FINALIZADA });
    }

    registrarImpressao(pedido, listaFotos, { ...opts, reimpressao });
    emit('pedido:impresso', { pedidoId, numero: pedido.numero, reimpressao });
    emit('print-complete', { pedidoId, success: true, reimpressao });

    fs.rmSync(queueDir, { recursive: true, force: true });
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    console.log(`[natal-core] Pedido ${pedido.numero} ${reimpressao ? 'reimpresso' : 'impresso'} em ${Date.now() - inicioPipeline}ms (ribbon: ${ribbon})`);
    return { ok: true, printedUnits };
  } catch (e) {
    consumirRibbonImpresso();
    // Em falha parcial, o ledger de papel registra só o que saiu — antes ele
    // ficava sem registro nenhum e o relatório de papel acusava divergência.
    if (fotosImpressas.length) {
      const agregadas = [];
      const porKey = new Map();
      for (const f of fotosImpressas) {
        const k = String(f.key || '');
        const atual = porKey.get(k);
        if (atual) atual.qty += f.qty;
        else { const item = { key: k, qty: f.qty }; porKey.set(k, item); agregadas.push(item); }
      }
      try { registrarImpressao(pedido, agregadas, { ...opts, reimpressao, parcial: true }); } catch {}
    }
    console.error(`[natal-core] Falha na impressao do pedido ${pedidoId}: ${e.message}`);
    emit('print-complete', { pedidoId, success: false, reimpressao, teste: !!opts.teste, error: `Falha Java sidecar: ${e.message}` });
    return { ok: false, printedUnits, error: e.message, timeout: e.timeout === true };
  }
}

// Enfileira um pedido PAGO pra impressão (upsert por pedidoId — idempotente).
// `opts.reimpressao` também permite pedido já IMPRESSO sem alterar o histórico.
// `motivo`/`operador` ficam no job persistente para o ledger sobreviver a restart.
function enfileirarImpressao(pedido, fotos, opts = {}) {
  const o = typeof opts === 'boolean' ? { reimpressao: opts } : (opts || {});
  const reimpressao = o.reimpressao === true;
  const motivo = reimpressao ? String(o.motivo || '').trim() : '';
  const operador = String(o.operador || pedido.operador || '');
  const pedidoId = String(pedido.id);
  let job = filaImpressao.find((j) => j.pedidoId === pedidoId);
  if (job) {
    job.fotos = fotos;
    job.reimpressao = reimpressao;
    job.teste = pedido.teste === true;
    job.motivo = motivo;
    job.operador = operador;
    job.estado = 'PENDENTE'; // reenviado manualmente → volta pra fila
    job.tentadoEm = null;
  } else {
    filaImpressao.push({
      pedidoId,
      numero: pedido.numero,
      sessaoId: pedido.sessaoId || null,
      teste: pedido.teste === true,
      fotos,
      reimpressao,
      motivo,
      operador,
      estado: 'PENDENTE',
      tries: 0,
      criadoEm: Date.now(),
      tentadoEm: null,
    });
  }
  saveFila();
  // Job novo: o worker faz UM checkPrinter fresquinho e imprime. Sem isso ele
  // poderia reaproveitar um cache "offline" e só tentar de novo no scan de 15s.
  invalidarCacheImpressora();
}

// Worker da fila: pega o PENDENTE mais antigo. Impressora offline → mantém na
// fila (emite print-waiting pro PDV mostrar "na fila", sem modal). Online →
// imprime e, no sucesso, remove o job. Falha no meio → job FALHOU (não re-tenta).
async function processarFila() {
  if (_workerRodando) return;
  _workerRodando = true;
  try {
    const job = filaImpressao.find((j) => j.estado === 'PENDENTE');
    if (!job) return;
    if (pedidosImprimindo.has(job.pedidoId)) return;
    const pendentes = filaImpressao.filter((j) => j.estado === 'PENDENTE').length;
    const inicioCheck = Date.now();
    if (!(await impressoraOnline())) {
      emit('print-waiting', { qtd: pendentes });
      return;
    }
    console.log(`[natal-core] Fila: impressora online em ${Date.now() - inicioCheck}ms (job ${job.pedidoId}, ${pendentes} pendente(s))`);
    // Papel zerado para o formato do job: espera o operador repor em vez de
    // tentar imprimir (falharia e iria para FALHOU, que não volta sozinho).
    // Só bloqueia quando a leitura existe de verdade — sem leitura, mantém o
    // critério do .28 (não trava a fila por falta de telemetria).
    const statusImpressora = await consultarImpressora({ ttlMs: IMPRESSORA_CACHE_MS }).catch(() => null);
    const precisa15x20 = (job.fotos || []).some((f) => f && f.key === '15x20');
    const papelDoJob = statusImpressora
      ? (precisa15x20 ? statusImpressora.paper15x20 : statusImpressora.paper10x15)
      : null;
    if (papelDoJob === 0) {
      emit('print-waiting', { qtd: pendentes, motivo: precisa15x20 ? 'sem_papel_15x20' : 'sem_papel_10x15' });
      return;
    }
    const teste = job.teste === true
      ? testes.find((t) => t.id === job.pedidoId)
      : null;
    const pedido = teste || pedidos.find((p) => p.id === job.pedidoId || String(p.numero) === job.pedidoId);
    const reimpressao = job.reimpressao === true;
    const statusPermitido = teste
      ? ['AGUARDANDO', 'ENFILEIRADO'].includes(teste.status)
      : (pedido && (pedido.status === 'PAGO'
        || (reimpressao && pedido.status === 'IMPRESSO')));
    if (!statusPermitido) {
      filaImpressao = filaImpressao.filter((j) => j !== job);
      saveFila();
      try { fs.rmSync(path.join(PRINT_QUEUE_DIR, sanitizeSegment(job.pedidoId)), { recursive: true, force: true }); } catch {}
      emit('print-fila:atualizada', { qtd: filaImpressao.filter((j) => j.estado === 'PENDENTE').length, removidos: 1 });
      return;
    }
    if (!reimpressao) {
      pedido.fotos = job.fotos;
      if (teste) saveTestes(); else savePedidos();
    }
    job.estado = 'IMPRIMINDO';
    job.tentadoEm = Date.now();
    job.tries++;
    saveFila();
    pedidosImprimindo.add(job.pedidoId);
    try {
      const resultado = await runPrintPipeline(pedido, job.fotos, {
        reimpressao,
        teste: !!teste,
        motivo: job.motivo || '',
        operador: job.operador || pedido.operador || '',
      });
      const ok = !!(resultado && resultado.ok === true);
      if (ok) {
        filaImpressao = filaImpressao.filter((j) => j !== job);
        saveFila();
      } else if (pedido.status === 'CANCELADO') {
        filaImpressao = filaImpressao.filter((j) => j !== job);
        saveFila();
        try { fs.rmSync(path.join(PRINT_QUEUE_DIR, sanitizeSegment(job.pedidoId)), { recursive: true, force: true }); } catch {}
        emit('print-fila:atualizada', { qtd: filaImpressao.filter((j) => j.estado === 'PENDENTE').length, removidos: 1 });
      } else if ((resultado && resultado.printedUnits || 0) === 0 && !(resultado && resultado.timeout) && (job.tries || 0) < 3) {
        // Nada saiu nesta tentativa: re-tentar é seguro (não duplica foto).
        // Deixa PENDENTE para o próximo scan; se o problema for papel/energia,
        // o gate acima segura até normalizar.
        job.estado = 'PENDENTE';
        job.tentadoEm = null;
        job.ultimoErro = resultado && resultado.error ? resultado.error : '';
        saveFila();
        emit('print-waiting', { qtd: pendentes, motivo: 'falha_temporaria', erro: job.ultimoErro });
      } else {
        job.estado = 'FALHOU';
        job.ultimoErro = resultado && resultado.error ? resultado.error : '';
        saveFila();
        if (teste) {
          const idx = testes.findIndex((t) => t.id === teste.id);
          if (idx >= 0) { testes[idx] = { ...testes[idx], status: 'FALHOU' }; saveTestes(); }
        }
      }
    } finally {
      pedidosImprimindo.delete(job.pedidoId);
    }
  } finally {
    _workerRodando = false;
  }
}
function kickFila() { setImmediate(() => processarFila().catch(() => {})); }
setInterval(() => { processarFila().catch(() => {}); }, FILA_SCAN_MS);

// Lista resumida da fila pro modal ⚙ do PDV (limpeza de impressão).
function filaParaUI() {
  return filaImpressao.map((j) => ({
    pedidoId: j.pedidoId,
    numero: j.numero,
    sessaoId: j.sessaoId,
    teste: j.teste === true,
    fotos: (j.fotos || []).length,
    estado: j.estado,
    tries: j.tries || 0,
    criadoEm: j.criadoEm || null,
  }));
}
// Limpa 1 job ou todos os jobs da fila. Jobs IMPRIMINDO (saindo agora) NÃO são
// removidos — evita foto pela metade. Remove também a pasta de fotos do print-queue.
function limparFila(opts = {}) {
  const alvo = String(opts.pedidoId || '').trim();
  const todos = opts.todos === true;
  const removidos = [];
  filaImpressao = filaImpressao.filter((j) => {
    // Só preserva o que ESTE processo está imprimindo agora. Um IMPRIMINDO
    // órfão (crash anterior) precisa poder ser removido.
    if (j.estado === 'IMPRIMINDO' && pedidosImprimindo.has(j.pedidoId)) return true;
    if (todos) { removidos.push(j); return false; }
    if (alvo && (j.pedidoId === alvo || String(j.numero) === alvo)) { removidos.push(j); return false; }
    return true;
  });
  saveFila();
  for (const j of removidos) {
    const dir = path.join(PRINT_QUEUE_DIR, sanitizeSegment(j.pedidoId));
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
  const pendentes = filaImpressao.filter((j) => j.estado === 'PENDENTE').length;
  emit('print-fila:atualizada', { qtd: pendentes, removidos: removidos.length });
  return { success: true, removidos: removidos.map((j) => j.pedidoId), qtd: pendentes };
}

// ─── Manutenção: limpar todos os dados de teste do PDV ───────
// Usado pelo botão "Limpar dados" no ⚙ Config (protegido por senha). Faz
// backup do database/ antes, apaga sessões (com as fotos), pedidos, caixa,
// fila de impressão, auditoria e contador de ribbon, e RECARREGA o estado em
// memória — o app aberto continua funcionando e já nasce sem caixa aberto.
// database\config.json é preservado: machineId/kioskCode (pareamento) sobrevivem.
function limparDadosLocais(opts = {}) {
  // Nunca apagar dados com uma impressão em andamento: o pipeline perderia as
  // fotos da print-queue no meio, o lock seria limpo e um novo POST poderia
  // disparar uma segunda impressão do mesmo pedido.
  if (pedidosImprimindo.size > 0 && opts.forcar !== true) {
    return {
      success: false,
      error: 'IMPRIMINDO',
      message: 'Há uma impressão em andamento. Aguarde terminar antes de limpar os dados.',
    };
  }
  const aberto = requireCaixaAberto();
  if (aberto && opts.forcar !== true) {
    return {
      success: false,
      error: 'CAIXA_ABERTO',
      message: `Há um caixa aberto (${aberto.numero || aberto.id}). Feche o caixa antes de limpar os dados.`,
      caixa: { id: aberto.id, numero: aberto.numero || null },
    };
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const backupDir = path.join(path.dirname(DATA_DIR), `${path.basename(DATA_DIR)}-backup-${stamp}`);
  const resumo = {
    sessoes: (() => { try { return fs.readdirSync(SESSOES_DIR).length; } catch { return 0; } })(),
    pedidos: pedidos.length,
    auditoria: auditoria.length,
    testes: testes.length,
    filaImpressao: filaImpressao.length,
    filaPortal: filaPortal.length,
    caixaAberto: !!(aberto && aberto.numero),
    ribbon: getRibbon(),
    em: new Date().toISOString(),
  };

  // Backup: só o database/ (JSONs e contadores são leves). As fotos das
  // sessões não são copiadas — são descartadas junto com as sessões de teste.
  try {
    fs.mkdirSync(backupDir, { recursive: true });
    if (fs.existsSync(DB_DIR)) fs.cpSync(DB_DIR, path.join(backupDir, 'database'), { recursive: true });
    fs.writeFileSync(path.join(backupDir, 'resumo.json'), JSON.stringify(resumo, null, 2), 'utf-8');
  } catch (e) {
    return { success: false, error: 'BACKUP', message: 'Não consegui criar o backup: ' + (e.message || e) };
  }

  // Apaga as pastas e recria vazias (o sidecar e o PDV esperam que existam).
  for (const dir of [SESSOES_DIR, PEDIDOS_DIR, PRINT_QUEUE_DIR]) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.mkdirSync(DB_DIR, { recursive: true });

  // Zera os arquivos. caixa.json some junto: o PDV passa a pedir "abrir caixa".
  writeJson(PEDIDOS_FILE, []);
  writeJson(CAIXAS_FILE, []);
  writeJson(AUDITORIA_FILE, []);
  writeJson(TESTES_FILE, []);
  writeJson(IMPRESSOES_FILE, []);
  writeJson(PASTA_IMPORTADAS_FILE, {});
  writeJson(FILA_IMPRESSAO_FILE, []);
  writeJson(FILA_PORTAL_FILE, []);
  writeJson(CACHE_PORTAL_FILE, {});
  writeJson(ENVIADOS_PORTAL_FILE, {});
  writeText(COUNTER_FILE, '0');
  writeText(RIBBON_FILE, '400');
  try { fs.rmSync(CAIXA_FILE, { force: true }); } catch {}

  pedidosImprimindo.clear();
  recarregarEstadoLocal();

  console.log(`[natal-core] DADOS LIMPOS (backup em ${backupDir}):`, JSON.stringify(resumo));
  emit('dados:limpos', resumo);
  return { success: true, ...resumo, backup: backupDir, ribbon: getRibbon() };
}

// ─── Roteador ────────────────────────────────────────────────
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const p = url.pathname;
  const method = req.method;

  if (method === 'OPTIONS') return sendJson(res, 200, { success: true });

  try {
    if (method === 'GET' && (p === '/pdv' || p === '/pdv/')) {
      const pair = url.searchParams.get('pair');
      if (pair) {
        const alvo = String(machineConfig.tabletToken || '').trim();
        if (alvo.length >= PDV_TOKEN_MIN_LEN && tokenIgual(pair, alvo)) {
          res.writeHead(302, {
            Location: '/pdv/',
            'Set-Cookie': `${PDV_COOKIE}=${alvo}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${PDV_COOKIE_MAX_AGE}`,
            'Cache-Control': 'no-store',
          });
          res.end();
          return;
        }
        if (isAutenticado(req)) {
          res.writeHead(302, { Location: '/pdv/', 'Cache-Control': 'no-store' });
          res.end();
          return;
        }
        return sendPdvPairingPage(res, 401, 'QR expirado', 'Este QR não é mais válido. Gere um novo QR no PDV do PC.');
      }
      if (!isAutenticado(req)) {
        return sendPdvPairingPage(res, 200, 'Pareamento necessário', 'Abra o PDV no PC e clique em "PDV Tablet" no topo para exibir o QR.');
      }
      return servirPdv(req, res, 'vendas.html');
    }
    if (method === 'HEAD' && (p === '/pdv' || p === '/pdv/')) {
      if (!isAutenticado(req)) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end();
        return;
      }
      return servirPdv(req, res, 'vendas.html');
    }
    if ((method === 'GET' || method === 'HEAD') && p.startsWith('/pdv/')) {
      if (p.endsWith('.html') && !isAutenticado(req)) {
        return sendPdvPairingPage(res, 200, 'Pareamento necessário', 'Abra o PDV no PC e clique em "PDV Tablet" no topo para exibir o QR.');
      }
      return servirPdv(req, res, p.slice('/pdv/'.length));
    }
    if (method === 'GET' && p === '/api/pdv/status') {
      return sendJson(res, 200, {
        success: true,
        authorized: isAutenticado(req),
        loopback: isLoopbackReq(req),
        paired: !!String(machineConfig.tabletToken || '').trim(),
        dispositivosConectados: contarDispositivosPdv(),
        serverTime: Date.now(),
      });
    }
    if (method === 'GET' && p === '/api/pdv/link') {
      if (!isLoopbackReq(req)) {
        return sendJson(res, 403, { success: false, error: 'LOOPBACK_ONLY', message: 'Este link só pode ser gerado no PC do PDV.' });
      }
      const token = garantirTabletToken(false);
      const urlPdv = tabletLinkUrl(token);
      if (!urlPdv) {
        return sendJson(res, 503, { success: false, error: 'SEM_REDE', message: 'Nenhum IP de rede local encontrado.' });
      }
      return sendJson(res, 200, { success: true, url: urlPdv, ip: ipLocal(), ips: ipsLocais(), urls: tabletLinkUrls(token), port: PORT });
    }
    if (method === 'POST' && p === '/api/pdv/link/rotate') {
      if (!isLoopbackReq(req)) {
        return sendJson(res, 403, { success: false, error: 'LOOPBACK_ONLY', message: 'Este link só pode ser gerado no PC do PDV.' });
      }
      const token = garantirTabletToken(true);
      const urlPdv = tabletLinkUrl(token);
      if (!urlPdv) {
        return sendJson(res, 503, { success: false, error: 'SEM_REDE', message: 'Nenhum IP de rede local encontrado.' });
      }
      return sendJson(res, 200, { success: true, url: urlPdv, ip: ipLocal(), ips: ipsLocais(), urls: tabletLinkUrls(token), port: PORT });
    }

    const loopback = isLoopbackReq(req);
    if (!loopback && p.startsWith('/api/') && p !== '/api/health') {
      if (!isAutenticado(req)) {
        return sendJson(res, 401, { success: false, error: 'PAIRING_REQUIRED', message: 'Pareie este dispositivo escaneando o QR do PDV.' });
      }
      if (!isTabletAllowed(method, p)) {
        return sendJson(res, 403, { success: false, error: 'TABLET_FORBIDDEN', message: 'Esta ação só pode ser feita no PC do PDV.' });
      }
    }

    // �"?�"? SSE �"?�"?
    if (method === 'GET' && p === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
        'Access-Control-Allow-Origin': '*',
      });
      res.write(': connected\n\n');
      sseClients.add(res);
      if (!isLoopbackReq(req)) {
        const ipCliente = ipDoCliente(req);
        if (ipCliente) ssePdvDispositivos.set(res, ipCliente);
      }
      const limparSse = () => {
        sseClients.delete(res);
        ssePdvDispositivos.delete(res);
      };
      req.on('close', limparSse);
      res.on('close', limparSse);
      return;
    }

    // ── Health / config ──
    if (method === 'GET' && p === '/api/health') {
      return sendJson(res, 200, { ok: true, pdv: machineConfig.pdvNome || os.hostname(), time: Date.now(), ribbon: getRibbon(), filaPortal: filaPortal.length, build: BUILD_ID, pid: process.pid });
    }
    if (method === 'GET' && p === '/api/config') {
      return sendJson(res, 200, configPublica());
    }
    // ── Câmera DSLR direta (digiCamControl) ──
    if (method === 'GET' && p === '/api/dslr/status') {
      const status = await statusDslr();
      return sendJson(res, 200, status);
    }
    if (method === 'POST' && p === '/api/dslr/fechar') {
      const resultado = await fecharSessaoDslr();
      return sendJson(res, resultado.success ? 200 : 409, resultado);
    }
    if (method === 'POST' && p === '/api/dslr/descartar') {
      const resultado = await descartarDslr();
      return sendJson(res, 200, resultado);
    }
    // Status real da impressora ASK-400 (proxy do Java sidecar na porta 8080)
    if (method === 'GET' && p === '/api/printer/status') {
      const status = await consultarImpressora();
      return sendJson(res, 200, { success: true, ...status, source: 'ask400' });
    }
    // Fila de impressão: listar (pro modal ⚙) e limpar (1 pedido ou todos).
    if (method === 'GET' && p === '/api/printer/fila') {
      return sendJson(res, 200, { success: true, fila: filaParaUI() });
    }
    if (method === 'POST' && p === '/api/printer/fila/limpar') {
      const body = JSON.parse((await readBody(req, 1024 * 1024)).toString() || '{}');
      if (!body.todos && !String(body.pedidoId || '').trim()) {
        return sendJson(res, 400, { success: false, error: 'Informe pedidoId ou todos:true' });
      }
      return sendJson(res, 200, limparFila(body));
    }
    // Cupom texto na impressora termica (Bematech/driver do Windows). No tablet
    // o renderer nao tem Electron; esta rota faz a impressao pelo PC da venda.
    if (method === 'POST' && p === '/api/printer/thermal') {
      let body;
      try {
        body = JSON.parse((await readBody(req, 1024 * 1024)).toString() || '{}');
      } catch {
        return sendJson(res, 400, { success: false, error: 'JSON invalido' });
      }
      const texto = typeof body.texto === 'string' ? body.texto : '';
      if (!texto.trim()) return sendJson(res, 400, { success: false, error: 'texto vazio' });
      const printerName = String(body.printerName || machineConfig.thermalPrinterName || '').trim();
      const resultado = await printBematech({
        texto,
        qr: body.qr,
        titulo: body.titulo,
        subtitulo: body.subtitulo,
        telefone: body.telefone,
        qrLabel: body.qrLabel,
        printerName,
      });
      return sendJson(res, resultado && resultado.success ? 200 : 500, resultado);
    }
    if (method === 'POST' && p === '/api/config') {
      const body = JSON.parse((await readBody(req, 1024 * 1024)).toString() || '{}');
      setMachineConfig(body);
      return sendJson(res, 200, { success: true, config: configPublica() });
    }
    // ── Importador de fotos do cartao (Pegar_Fotos headless) ──
    // Proxy do /api/status do importador (porta 8099) + sessoes ja criadas por
    // lote. O PDV usa isso na aba "Cartao" e no chip da topbar.
    if (method === 'GET' && p === '/api/import/status') {
      const importFolder = getImportFolder();
      const importer = await getImporterStatus();
      const sessoes = {};
      for (const [abs, reg] of Object.entries(pastaImportadas)) {
        if (reg && typeof reg === 'object' && reg.id) sessoes[path.basename(abs)] = reg.id;
      }
      return sendJson(res, 200, {
        success: true,
        online: !!(importer && importer.ok),
        importFolder,
        importSessoes: machineConfig.importSessoes !== false,
        importer: importer || null,
        sessoes,
      });
    }
    // Botao "Procurar agora" da aba Cartao: forca o importador a buscar o cartao.
    if (method === 'POST' && p === '/api/import/sincronizar') {
      let ok = false;
      let erro = null;
      try {
        const resp = await fetch(`${IMPORTER_BASE}/api/sync-now`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: AbortSignal.timeout(8000),
        });
        ok = resp.ok;
        if (!resp.ok) erro = 'HTTP ' + resp.status;
      } catch (e) {
        erro = e.message || String(e);
      }
      return sendJson(res, ok ? 200 : 502, { success: ok, error: erro });
    }
    // Camera USB (WPD/MTP): lista as fotos novas e dispara a captura manual
    // (o fotografo escolhe quando fechar a sessao).
    if (method === 'POST' && p === '/api/import/camera/scan') {
      let data = null;
      let erro = null;
      try {
        const resp = await fetch(`${IMPORTER_BASE}/api/camera/scan`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: AbortSignal.timeout(120000),
        });
        data = await resp.json().catch(() => null);
        if (!resp.ok) erro = (data && data.error) || ('HTTP ' + resp.status);
      } catch (e) {
        erro = e.message || String(e);
      }
      return sendJson(res, data ? 200 : 502, {
        success: !!(data && data.ok),
        camera: data || null,
        error: erro || (data && data.error) || null,
      });
    }
    if (method === 'POST' && p === '/api/import/camera/capture') {
      let data = null;
      let erro = null;
      try {
        const resp = await fetch(`${IMPORTER_BASE}/api/camera/capture`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: AbortSignal.timeout(15000),
        });
        data = await resp.json().catch(() => null);
        if (!resp.ok) erro = (data && data.error) || ('HTTP ' + resp.status);
      } catch (e) {
        erro = e.message || String(e);
      }
      return sendJson(res, data ? 200 : 502, {
        success: !!(data && data.ok),
        camera: data || null,
        error: erro || (data && data.error) || null,
      });
    }
    if (method === 'POST' && p === '/api/import/camera/settings') {
      let data = null;
      let erro = null;
      try {
        const body = JSON.parse((await readBody(req, 64 * 1024)).toString() || '{}');
        const resp = await fetch(`${IMPORTER_BASE}/api/camera/settings`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(5000),
        });
        data = await resp.json().catch(() => null);
        if (!resp.ok) erro = (data && data.error) || ('HTTP ' + resp.status);
      } catch (e) {
        erro = e.message || String(e);
      }
      return sendJson(res, data ? 200 : 502, {
        success: !!(data && data.ok),
        settings: (data && data.settings) || null,
        error: erro || (data && data.error) || null,
      });
    }

    // ── Outbox do portal (fila durável de envio) ──────────────
    // O PDV enfileira aqui tudo que precisa registrar no portal e só
    // remove quando o portal confirma. Sem internet, a fila só cresce.
    if (method === 'GET' && p === '/api/portal/fila') {
      // enviadosAt: quando cada chave foi confirmada (ms). Usado pelo PDV para
      // saber se um registro antigo mudou DEPOIS do último envio (ex.: um dia
      // cujo pedido foi cancelado depois do snapshot já ter subido).
      const enviadosAt = {};
      for (const [k, v] of Object.entries(enviadosPortal)) {
        enviadosAt[k] = v && typeof v === 'object' ? Number(v.em || 0) : Number(v || 0);
      }
      return sendJson(res, 200, {
        success: true,
        itens: filaPortalParaUI(),
        total: filaPortal.length,
        enviados: Object.keys(enviadosPortal),
        enviadosAt,
      });
    }
    if (method === 'POST' && p === '/api/portal/fila') {
      const body = JSON.parse((await readBody(req, 8 * 1024 * 1024)).toString() || '{}');
      const r = enfileirarPortal({ tipo: body.tipo, chave: body.chave, payload: body.payload, prioridade: !!body.prioridade });
      if (!r) return sendJson(res, 400, { success: false, error: 'DADOS_INCOMPLETOS: tipo e chave são obrigatórios' });
      return sendJson(res, 200, {
        success: true,
        id: r.item ? r.item.id : null,
        criado: r.criado,
        inalterado: !!r.inalterado,
        total: filaPortal.length,
      });
    }
    if (method === 'POST' && p === '/api/portal/fila/confirmar') {
      const body = JSON.parse((await readBody(req, 1024 * 1024)).toString() || '{}');
      return sendJson(res, 200, confirmarPortal(body));
    }
    if (method === 'POST' && p === '/api/portal/fila/erro') {
      const body = JSON.parse((await readBody(req, 1024 * 1024)).toString() || '{}');
      const r = erroPortal(body);
      return sendJson(res, r.success ? 200 : 404, r);
    }
    if (method === 'POST' && p === '/api/portal/fila/reativar') {
      return sendJson(res, 200, reativarFilaPortal());
    }
    if (method === 'POST' && p === '/api/portal/fila/limpar') {
      const body = JSON.parse((await readBody(req, 1024 * 1024)).toString() || '{}');
      if (!senhaConfere(body.senha)) {
        return sendJson(res, 401, { success: false, error: 'SENHA', message: 'Senha incorreta.' });
      }
      const total = filaPortal.length;
      filaPortal = [];
      saveFilaPortal();
      emit('portal:fila', { total: 0 });
      return sendJson(res, 200, { success: true, removidos: total });
    }
    // Zera o registro do que já foi enviado → o PDV reenvia tudo ao portal.
    if (method === 'POST' && p === '/api/portal/enviados/limpar') {
      const body = JSON.parse((await readBody(req, 1024 * 1024)).toString() || '{}');
      if (!senhaConfere(body.senha)) {
        return sendJson(res, 401, { success: false, error: 'SENHA', message: 'Senha incorreta.' });
      }
      const total = Object.keys(enviadosPortal).length;
      enviadosPortal = {};
      saveEnviadosPortal();
      return sendJson(res, 200, { success: true, removidos: total });
    }

    // ── Cache local do portal (preços, equipe, credenciais) ────
    if (method === 'GET' && p === '/api/cache/portal') {
      return sendJson(res, 200, { success: true, cache: cachePortal });
    }
    if (method === 'POST' && p === '/api/cache/portal') {
      const body = JSON.parse((await readBody(req, 4 * 1024 * 1024)).toString() || '{}');
      const cache = mesclarCachePortal(body);
      return sendJson(res, 200, { success: true, cache });
    }
    // Conferência de credencial em cache (login offline). Não expõe hash.
    if (method === 'POST' && p === '/api/cache/portal/conferir') {
      const body = JSON.parse((await readBody(req, 1024 * 1024)).toString() || '{}');
      return sendJson(res, 200, { success: true, ok: conferirCredencialCache(body.usuario, body.senha) });
    }
    // Manutenção: limpa TODOS os dados de teste do PDV (senha obrigatória).
    if (method === 'POST' && p === '/api/manutencao/limpar') {
      const body = JSON.parse((await readBody(req, 64 * 1024)).toString() || '{}');
      if (!senhaConfere(body.senha)) {
        return sendJson(res, 401, { success: false, error: 'SENHA', message: 'Senha incorreta.' });
      }
      return sendJson(res, 200, limparDadosLocais(body));
    }

    // ── Envio digital (galeria pública /natal) ─────────────────
    // O PDV manda: POST /api/galeria/upload/<CODIGO>/<seq> (JPEG binário) por
    // foto e depois POST /api/galeria/finalizar/<CODIGO> { total, pedidoId }.
    // O manifesto só sobe depois de todas as fotos → a página nunca mostra
    // uma venda pela metade. Sem FTP, fica em fila local e reenvia sozinho.
    const galeriaUpload = p.match(/^\/api\/galeria\/upload\/([^/]+)\/([^/]+)$/);
    if (method === 'POST' && galeriaUpload) {
      const codigo = String(galeriaUpload[1] || '').toUpperCase();
      const seq = parseInt(galeriaUpload[2], 10);
      const buffer = await readBody(req, 16 * 1024 * 1024);
      const r = galeriaReceberFoto(codigo, seq, buffer);
      if (r.error) return sendJson(res, 400, { success: false, error: r.error });
      // Salvar no disco é o que importa para a venda. O FTP roda em background:
      // internet lenta/offline nunca pode segurar o caixa nem perder a foto.
      setImmediate(() => { sincronizarGaleria(codigo).catch(() => {}); });
      return sendJson(res, 200, { success: true, salvo: true, ...galeriaStatusUI(r.meta) });
    }
    const galeriaFinalizar = p.match(/^\/api\/galeria\/finalizar\/([^/]+)$/);
    if (method === 'POST' && galeriaFinalizar) {
      const codigo = String(galeriaFinalizar[1] || '').toUpperCase();
      if (!galeriaCodigoValido(codigo)) return sendJson(res, 400, { success: false, error: 'Código inválido' });
      const body = JSON.parse((await readBody(req, 1024 * 1024)).toString() || '{}');
      let meta = lerGaleriaMeta(codigo);
      if (!meta) {
        meta = {
          codigo, criadoEm: Date.now(), pedidoId: null, total: 0,
          fotos: [], manifestoEnviadoEm: null, tentativas: 0, ultimoErro: '',
        };
      }
      meta.total = Math.max(Number(body.total || 0) || 0, (meta.fotos || []).length);
      meta.finalizadoEm = meta.finalizadoEm || Date.now();
      if (body.pedidoId) meta.pedidoId = String(body.pedidoId);
      if (Array.isArray(body.refs) && body.refs.length) meta.refs = body.refs;
      meta.atualizadoEm = Date.now();
      salvarGaleriaMeta(meta);
      setImmediate(() => { sincronizarGaleria(codigo).catch(() => {}); });
      return sendJson(res, 200, { success: true, salvo: true, ...galeriaStatusUI(meta) });
    }
    if (method === 'GET' && p === '/api/galeria/fila') {
      const itens = listarGalerias().map(galeriaStatusUI);
      const pendentes = itens.filter((i) => i.pendente);
      return sendJson(res, 200, {
        success: true,
        itens,
        pendentes: pendentes.length,
        fotosPendentes: pendentes.reduce((s, i) => s + (i.fotos - i.enviadas), 0),
        urlBase: getFtpConfig().galeriaUrl,
      });
    }
    if (method === 'POST' && p === '/api/galeria/fila/sincronizar') {
      let body = {};
      try {
        const raw = await readBody(req, 64 * 1024);
        if (raw.length) body = JSON.parse(raw.toString('utf-8') || '{}');
      } catch {}
      const codigo = String(body.codigo || '').trim().toUpperCase();
      recuperarGaleriasOrfas();
      if (codigo && galeriaCodigoValido(codigo)) {
        await comTimeout(sincronizarGaleria(codigo), 4 * 60000, 'Timeout ao sincronizar'); // só o código pedido (respeita o que já subiu)
      } else {
        await sincronizarGaleriasPendentes();
      }
      const itens = listarGalerias().map(galeriaStatusUI);
      return sendJson(res, 200, { success: true, itens, pendentes: itens.filter((i) => i.pendente).length });
    }

    // ── Sessões ──
    if (method === 'POST' && p === '/api/sessoes') {
      const id = nextSessionId();
      const meta = {
        id,
        estado: ESTADOS.CRIADA,
        criadaEm: Date.now(),
        fotosEsperadas: 0,
        operadorFotografo: '',
      };
      fs.mkdirSync(path.join(sessaoDir(id), 'previews'), { recursive: true });
      fs.mkdirSync(path.join(sessaoDir(id), 'thumbs'), { recursive: true });
      fs.mkdirSync(path.join(sessaoDir(id), 'originais'), { recursive: true });
      writeJson(sessaoMetaPath(id), meta);
      emit('sessao:criada', { id });
      emit('sessao:status', { id, estado: ESTADOS.CRIADA });
      console.log(`[natal-core] Sessao criada: ${id}`);
      return sendJson(res, 200, { success: true, sessao: meta });
    }

    if (method === 'GET' && p === '/api/sessoes') {
      const dataRaw = String(url.searchParams.get('data') || '').trim();
      const data = /^\d{4}-\d{2}-\d{2}$/.test(dataRaw) ? dataRaw : '';
      const limiteRaw = Number(url.searchParams.get('limite'));
      const limite = Number.isFinite(limiteRaw) ? Math.max(0, Math.min(500, Math.floor(limiteRaw))) : 0;
      const resumoRaw = String(url.searchParams.get('resumo') || '').toLowerCase();
      const resumo = resumoRaw === '1' || resumoRaw === 'true' || resumoRaw === 'sim';
      return sendJson(res, 200, { success: true, sessoes: listarSessoes({ data, limite, resumo }) });
    }

    const sessaoMatch = p.match(/^\/api\/sessoes\/([^/]+)$/);
    if (method === 'GET' && sessaoMatch) {
      const sessao = getSessao(sessaoMatch[1]);
      if (!sessao) return sendJson(res, 404, { success: false, error: 'Sessao nao encontrada' });
      return sendJson(res, 200, { success: true, sessao });
    }

    // Upload de fotos (binário cru): originais | preview
    const uploadMatch = p.match(/^\/api\/sessoes\/([^/]+)\/(originais|previews)\/([^/]+)$/);
    if (method === 'POST' && uploadMatch) {
      const [, id, type, filenameRaw] = uploadMatch;
      const filename = sanitizeSegment(filenameRaw);
      const sessao = getSessao(id);
      if (!sessao) return sendJson(res, 404, { success: false, error: 'Sessao nao encontrada' });
      const buf = await readBody(req);
      const dir = path.join(sessaoDir(id), type);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, filename), buf);
      if (type === 'previews') {
        // Não bloqueia o upload: a miniatura é gerada em segundo plano e a
        // rota /api/fotos/thumbs usa o preview até ela existir.
        const thumbDir = path.join(sessaoDir(id), 'thumbs');
        fs.mkdirSync(thumbDir, { recursive: true });
        const extThumb = path.extname(filename).toLowerCase() === '.png' ? '.png' : '.jpg';
        criarThumbLeve(path.join(dir, filename), path.join(thumbDir, filename), extThumb, 1);
      }

      if (sessao.estado === ESTADOS.CRIADA || sessao.estado === ESTADOS.FOTOGRAFANDO) {
        atualizarSessao(id, { estado: ESTADOS.RECEBENDO });
      }
      emit('sessao:status', { id, estado: ESTADOS.RECEBENDO, fotosQtd: getSessao(id).fotosQtd });
      return sendJson(res, 200, { success: true, filename });
    }

    const finalizarMatch = p.match(/^\/api\/sessoes\/([^/]+)\/finalizar$/);
    if (method === 'POST' && finalizarMatch) {
      const sessao = getSessao(finalizarMatch[1]);
      if (!sessao) return sendJson(res, 404, { success: false, error: 'Sessao nao encontrada' });
      if (sessao.fotosQtd === 0) return sendJson(res, 400, { success: false, error: 'Sessao sem fotos' });
      if (sessao.importacaoParcial) {
        return sendJson(res, 409, { success: false, error: 'Sessao ainda recebendo fotos do outro PC. Aguarde o download terminar.' });
      }
      if (![ESTADOS.RECEBENDO, ESTADOS.FOTOGRAFANDO].includes(sessao.estado)) {
        return sendJson(res, 400, { success: false, error: `Sessao em estado invalido: ${sessao.estado}` });
      }
      atualizarSessao(sessao.id, { estado: ESTADOS.PRONTA, prontaEm: Date.now() });
      emit('sessao:concluida', { id: sessao.id });
      emit('sessao:status', { id: sessao.id, estado: ESTADOS.PRONTA });
      return sendJson(res, 200, { success: true, sessao: getSessao(sessao.id) });
    }

    const cancelarMatch = p.match(/^\/api\/sessoes\/([^/]+)\/cancelar$/);
    if (method === 'POST' && cancelarMatch) {
      const sessao = getSessao(cancelarMatch[1]);
      if (!sessao) return sendJson(res, 404, { success: false, error: 'Sessao nao encontrada' });
      if (sessao.estado === ESTADOS.FINALIZADA || sessao.estado === ESTADOS.VENDIDA) {
        return sendJson(res, 400, { success: false, error: 'Sessao ja finalizada' });
      }
      atualizarSessao(sessao.id, { estado: ESTADOS.CANCELADA, canceladaEm: Date.now() });
      if (sessao.importacaoParcial) {
        for (const reg of Object.values(pastaImportadas)) {
          if (reg && typeof reg === 'object' && reg.id === sessao.id) {
            reg.cancelada = true;
            savePastaImportadas();
            break;
          }
        }
      }
      emit('sessao:status', { id: sessao.id, estado: ESTADOS.CANCELADA });
      return sendJson(res, 200, { success: true, sessao: getSessao(sessao.id) });
    }

    // ── Fotos (servir previews/thumbs/originais) ──
    const fotoMatch = p.match(/^\/api\/fotos\/(originais|previews|thumbs)\/([^/]+)\/([^/]+)$/);
    if (method === 'GET' && fotoMatch) {
      const [, type, id, filenameRaw] = fotoMatch;
      const filename = sanitizeSegment(filenameRaw);
      const baseDir = sessaoDir(id);
      let file = path.join(baseDir, type, filename);
      let fallbackPreview = false;
      let st = null;
      try {
        st = fs.statSync(file);
        if (!st.isFile()) st = null;
      } catch {}
      if (!st && type === 'thumbs') {
        // Miniatura ainda não gerada (migração em background): usa o preview.
        file = path.join(baseDir, 'previews', filename);
        fallbackPreview = true;
        try {
          st = fs.statSync(file);
          if (!st.isFile()) st = null;
        } catch { st = null; }
      }
      if (!st) return sendJson(res, 404, { success: false, error: 'Foto nao encontrada' });
      const extLower = path.extname(filename).toLowerCase();
      const headers = {
        'Content-Type': extLower === '.png' ? 'image/png' : 'image/jpeg',
        'Access-Control-Allow-Origin': '*',
        'ETag': `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`,
        'Last-Modified': st.mtime.toUTCString(),
      };
      if (type === 'previews') {
        // O preview pode ser regravado pela migração (leve) sem mudar o nome.
        // Nada de `immutable`: o iPad revalida por ETag e pega a versão nova
        // sozinho, sem precisar limpar o cache do Safari.
        headers['Cache-Control'] = 'public, max-age=0, must-revalidate';
        const ims = req.headers['if-modified-since'];
        const inm = req.headers['if-none-match'];
        const naoMudou = (inm && inm === headers['ETag']) ||
          (!inm && ims && Date.parse(ims) >= Math.floor(st.mtimeMs / 1000) * 1000);
        if (naoMudou) {
          res.writeHead(304, headers);
          res.end();
          return;
        }
      } else if (type === 'thumbs') {
        // Miniaturas não mudam depois de geradas; o fallback para o preview
        // fica com cache curto para pegar a miniatura assim que ela existir.
        headers['Cache-Control'] = fallbackPreview ? 'public, max-age=60' : 'public, max-age=604800, immutable';
      } else {
        // originais nunca mudam (sessão nova = ID novo): cache longo
        headers['Cache-Control'] = 'public, max-age=604800, immutable';
      }
      headers['Content-Length'] = st.size;
      res.writeHead(200, headers);
      fs.createReadStream(file).pipe(res);
      return;
    }

    // ── Pedidos ──
    if (method === 'POST' && p === '/api/pedidos') {
      const body = JSON.parse((await readBody(req, 5 * 1024 * 1024)).toString() || '{}');
      const caixaAtual = requireCaixaAberto();
      if (!caixaAtual) return sendJson(res, 400, { success: false, error: 'Caixa nao esta aberto' });
      const sessao = getSessao(body.sessaoId);
      if (!sessao) return sendJson(res, 404, { success: false, error: 'Sessao nao encontrada' });

      const sessoesPedido = Array.isArray(body.sessoes) && body.sessoes.length
        ? body.sessoes.map((s) => String((s && s.id) || s))
        : [sessao.id];
      const emRecebimento = [sessao.id, ...sessoesPedido]
        .map((id) => getSessao(id))
        .find((s) => s && s.estado === ESTADOS.RECEBENDO);
      if (emRecebimento) {
        return sendJson(res, 409, { success: false, error: `Sessao ${emRecebimento.id} ainda recebendo fotos do outro PC. Aguarde o download terminar.` });
      }

      const totalPedido = Number(body.total || 0);
      if (!Number.isFinite(totalPedido) || totalPedido < 0) {
        return sendJson(res, 400, { success: false, error: 'Total do pedido invalido' });
      }
      let pagamentos = null;
      if (Array.isArray(body.pagamentos) && body.pagamentos.length) {
        pagamentos = [];
        for (const pg of body.pagamentos) {
          const valor = Number(pg && pg.valor);
          if (!Number.isFinite(valor) || valor < 0) {
            return sendJson(res, 400, { success: false, error: 'Pagamento com valor invalido' });
          }
          if (valor === 0) continue;
          const forma = normalizarMeioCaixa(pg && (pg.meio || pg.forma));
          if (!forma) return sendJson(res, 400, { success: false, error: 'Forma de pagamento invalida' });
          pagamentos.push({
            meio: forma,
            valor: Number(valor.toFixed(2)),
            parcelas: pg.parcelas ? Number(pg.parcelas) : undefined,
          });
        }
        const soma = +pagamentos.reduce((s, pg) => s + pg.valor, 0).toFixed(2);
        if (Math.abs(soma - totalPedido) > 0.005) {
          return sendJson(res, 400, { success: false, error: `Soma dos pagamentos (${soma.toFixed(2)}) diferente do total (${totalPedido.toFixed(2)})` });
        }
        if (!pagamentos.length) pagamentos = null;
      }

      // Duas datas diferentes, de propósito:
      //  - periodoEm (e criadoEm/pagoEm quando fora do dia) = dia da SESSÃO, que
      //    é como a venda aparece nos relatórios/DRE;
      //  - caixa = caixa ABERTO agora, porque é nele que o dinheiro entra
      //    fisicamente. Antes a venda de sessão de outro dia era gravada num
      //    caixa já fechado: o dinheiro recebido hoje não aparecia no fechamento
      //    de hoje (fechava sempre com sobra) e alterava um caixa já conciliado.
      const periodo = periodoDoPedido({
        origemPedidoId: body.origemPedidoId || null,
        sessaoId: sessao.id,
        sessoes: sessoesPedido,
      });
      const periodoEm = periodo.ts > 0 ? periodo.ts : Date.now();
      const caixaDestino = caixaAtual;
      const foraDoDia = dataLocal(periodoEm) !== dataLocal();
      const caixaDeOutroDia = caixaDestino && Number(caixaDestino.abertoEm) > 0
        && dataLocal(caixaDestino.abertoEm) !== dataLocal(periodoEm);
      const numero = nextPedidoNumero();
      const meio = pagamentos && pagamentos.length
        ? (pagamentos.length === 1 ? pagamentos[0].meio : 'MULTI')
        : (body.meio || null);
      const pedido = {
        id: `PED-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`,
        numero,
        sessaoId: sessao.id,
        // Multi-sessão: todas as sessões que participaram do pedido (a 1ª é a
        // sessaoId). O PDV usa essa lista no push ao portal (pedido.push).
        sessoes: (Array.isArray(body.sessoes) && body.sessoes.length)
          ? body.sessoes.map((s) => ({ id: String((s && s.id) || s) }))
          : [{ id: sessao.id }],
        itens: body.itens || [],       // fotos: [{ key, qty }]
        produtos: body.produtos || [], // produtos físicos
        total: totalPedido,
        caixaId: String(caixaDestino.id),
        origemTerminal: isLoopbackReq(req) ? 'caixa' : 'tablet',
        status: 'AGUARDANDO',
        // Pedido de outro dia entra com a data do periodo para aparecer no
        // dia certo (lista, snapshot e DRE do portal), nao no dia do clique.
        criadoEm: foraDoDia ? periodoEm : Date.now(),
        periodoEm,
        caixaPeriodoDivergente: !!caixaDeOutroDia,
        registradoEm: Date.now(),
        meio,
        pagamentos,
        origemPedidoId: body.origemPedidoId || null,
        operador: body.operador || null,
        desconto: body.desconto || null,
        pagoEm: null,
        guiaImpressa: false,
        impressoEm: null,
        // Marca de "mudou depois do último envio": o snapshot do DIA da sessão
        // (que pode ser anterior a hoje) precisa ser reenviado ao portal.
        atualizadoEm: Date.now(),
      };
      pedidos.push(pedido);
      if (!Array.isArray(caixaDestino.pedidos)) caixaDestino.pedidos = [];
      if (!caixaDestino.pedidos.includes(pedido.id)) caixaDestino.pedidos.push(pedido.id);
      if (caixaDestino === caixa) saveCaixa(); else writeJson(CAIXAS_FILE, caixas);
      savePedidos();
      atualizarSessao(sessao.id, { estado: ESTADOS.EM_ATENDIMENTO, pedidoNumero: numero });
      emit('pedido:criado', { pedidoId: pedido.id, numero, sessaoId: sessao.id, total: pedido.total });
      emit('sessao:status', { id: sessao.id, estado: ESTADOS.EM_ATENDIMENTO });
      return sendJson(res, 200, { success: true, pedido });
    }

    const pedidoGet = p.match(/^\/api\/pedidos\/([^/]+)$/);
    if (method === 'GET' && pedidoGet) {
      const pedido = pedidos.find((x) => x.id === pedidoGet[1] || String(x.numero) === pedidoGet[1]);
      if (!pedido) return sendJson(res, 404, { success: false, error: 'Pedido nao encontrado' });
      return sendJson(res, 200, { success: true, pedido });
    }

    const pagamentoMatch = p.match(/^\/api\/pedidos\/([^/]+)\/pagamento$/);
    if (method === 'POST' && pagamentoMatch) {
      const body = JSON.parse((await readBody(req, 1024 * 1024)).toString() || '{}');
      const pedido = pedidos.find((x) => x.id === pagamentoMatch[1]);
      if (!pedido) return sendJson(res, 404, { success: false, error: 'Pedido nao encontrado' });
      if (pedido.status !== 'AGUARDANDO') {
        return sendJson(res, 409, { success: false, error: 'Pedido ja foi pago/cancelado' });
      }
      const totalPedido = Number(pedido.total);
      if (!Number.isFinite(totalPedido) || totalPedido < 0) {
        return sendJson(res, 400, { success: false, error: 'Total do pedido invalido' });
      }
      const pgsIn = Array.isArray(body.pagamentos) ? body.pagamentos : [];
      if (!pgsIn.length && totalPedido > 0) {
        return sendJson(res, 400, { success: false, error: 'Informe ao menos uma forma de pagamento' });
      }
      const pgs = [];
      for (const pg of pgsIn) {
        const valor = Number(pg && pg.valor);
        if (!Number.isFinite(valor) || valor < 0) {
          return sendJson(res, 400, { success: false, error: 'Pagamento com valor invalido' });
        }
        if (valor === 0) continue;
        const forma = normalizarMeioCaixa(pg && (pg.meio || pg.forma));
        if (!forma) return sendJson(res, 400, { success: false, error: 'Forma de pagamento invalida' });
        pgs.push({
          meio: forma,
          valor: Number(valor.toFixed(2)),
          parcelas: pg && pg.parcelas ? Number(pg.parcelas) : undefined,
        });
      }
      if (!pgs.length && totalPedido > 0) {
        return sendJson(res, 400, { success: false, error: 'Informe ao menos uma forma de pagamento com valor positivo' });
      }
      const somaPaga = +pgs.reduce((s, pg) => s + pg.valor, 0).toFixed(2);
      if (Math.abs(somaPaga - totalPedido) > 0.005) {
        return sendJson(res, 400, { success: false, error: `Soma dos pagamentos (${somaPaga.toFixed(2)}) diferente do total (${totalPedido.toFixed(2)})` });
      }
      pedido.pagamentos = pgs;
      pedido.meio = pgs.length === 0 ? 'CORTESIA' : (pgs.length === 1 ? pgs[0].meio : 'MULTI');
      pedido.status = 'PAGO';
      // Venda de outro dia (sessao/edicao antiga) mantem a data do periodo;
      // sem isso o portal jogaria o valor no DRE/ranking de hoje.
      pedido.pagoEm = (Number(pedido.periodoEm) > 0 && dataLocal(pedido.periodoEm) !== dataLocal())
        ? Number(pedido.periodoEm)
        : Date.now();
      pedido.atualizadoEm = Date.now();
      savePedidos();
      atualizarSessao(pedido.sessaoId, { estado: ESTADOS.VENDIDA });
      emit('pedido:pago', { pedidoId: pedido.id, numero: pedido.numero, meio: pedido.meio });
      emit('sessao:status', { id: pedido.sessaoId, estado: ESTADOS.VENDIDA });
      return sendJson(res, 200, { success: true, pedido });
    }

    if (method === 'GET' && p === '/api/pedidos') {
      return sendJson(res, 200, { success: true, pedidos: [...pedidos].sort((a, b) => b.criadoEm - a.criadoEm) });
    }

    // Atualização de correções pós-pagamento feitas no PDV (cobrança de
    // diferença, correção da forma de pagamento, cancelamento com devolução).
    // Persiste no sidecar para sobreviver a restart e mantém o portal coerente.
    const pedidoPut = p.match(/^\/api\/pedidos\/([^/]+)$/);
    if (method === 'PUT' && pedidoPut) {
      const body = JSON.parse((await readBody(req, 1024 * 1024)).toString() || '{}');
      const idx = pedidos.findIndex((x) => x.id === pedidoPut[1] || String(x.numero) === pedidoPut[1]);
      if (idx < 0) return sendJson(res, 404, { success: false, error: 'Pedido nao encontrado' });
      const pedido = pedidos[idx];
      const original = { ...pedido };
      const falhar = (status, error) => {
        Object.assign(pedido, original);
        return sendJson(res, status, { success: false, error });
      };
      let totalFinal = Number(pedido.total) || 0;
      if (body.total !== undefined) {
        const total = Number(body.total);
        if (!Number.isFinite(total) || total < 0) {
          return falhar(400, 'Total do pedido invalido');
        }
        totalFinal = Number(total.toFixed(2));
      }
      if (Array.isArray(body.pagamentos)) {
        const pgs = [];
        for (const pg of body.pagamentos) {
          const valor = Number(pg && pg.valor);
          if (!Number.isFinite(valor) || valor < 0) {
            return falhar(400, 'Pagamento com valor invalido');
          }
          if (valor === 0) continue;
          const forma = normalizarMeioCaixa(pg && (pg.meio || pg.forma));
          if (!forma) return falhar(400, 'Forma de pagamento invalida');
          pgs.push({
            meio: forma,
            valor: Number(valor.toFixed(2)),
            parcelas: pg.parcelas ? Number(pg.parcelas) : undefined,
          });
        }
        if (!pgs.length && totalFinal > 0.005) {
          return falhar(400, 'Informe ao menos uma forma de pagamento com valor positivo');
        }
        const soma = +pgs.reduce((s, pg) => s + pg.valor, 0).toFixed(2);
        if (Math.abs(soma - totalFinal) > 0.005) {
          return falhar(400, `Soma dos pagamentos (${soma.toFixed(2)}) diferente do total (${totalFinal.toFixed(2)})`);
        }
        pedido.pagamentos = pgs;
        pedido.meio = pgs.length === 0 ? 'CORTESIA' : (pgs.length === 1 ? pgs[0].meio : 'MULTI');
      }
      pedido.total = totalFinal;
      if (Array.isArray(body.itens)) pedido.itens = body.itens;
      if (Array.isArray(body.produtos)) pedido.produtos = body.produtos;
      if (body.desconto !== undefined) pedido.desconto = body.desconto || null;
      if (typeof body.guiaImpressa === 'boolean') pedido.guiaImpressa = body.guiaImpressa;
      if (body.codigoDigital !== undefined) pedido.codigoDigital = body.codigoDigital ? String(body.codigoDigital) : null;
      if (Array.isArray(body.sessoes) && body.sessoes.length) {
        pedido.sessoes = body.sessoes.map((s) => ({ id: String((s && s.id) || s) }));
      }
      if (body.devolucao !== undefined) {
        const d = body.devolucao || {};
        const forma = String(d.forma || '').trim().toLowerCase();
        if (!['dinheiro', 'cartao', 'pix', 'nao'].includes(forma)) {
          return falhar(400, 'Forma de devolucao invalida');
        }
        const valor = Number(d.valor || 0);
        if (!Number.isFinite(valor) || valor < 0) {
          return falhar(400, 'Valor de devolucao invalido');
        }
        pedido.devolucao = {
          forma,
          valor: Number(valor.toFixed(2)),
          registradoEm: Date.now(),
        };
      }
      // Cancelamento pelo portal: o PDV registra a solicitação (sem motivo) e,
      // depois, a decisão tomada pelo admin (aprovado/recusado + estoque/reembolso).
      if (body.cancelamentoSolicitado !== undefined) {
        const ped = !!body.cancelamentoSolicitado;
        pedido.cancelamentoSolicitado = ped;
        if (ped) {
          pedido.cancelamentoSolicitadoEm = Number(body.cancelamentoSolicitadoEm) || Date.now();
          pedido.cancelamentoSolicitadoPor = String(body.cancelamentoSolicitadoPor || '').slice(0, 80);
          if (!pedido.cancelamentoDecisao || pedido.cancelamentoDecisao.status === 'recusado') pedido.cancelamentoDecisao = null;
        } else {
          pedido.cancelamentoSolicitadoEm = null;
          pedido.cancelamentoSolicitadoPor = '';
        }
      }
      if (body.cancelamentoDecisao !== undefined) {
        const d = body.cancelamentoDecisao;
        if (d && typeof d === 'object') {
          const re = d.reembolso && typeof d.reembolso === 'object' ? d.reembolso : null;
          pedido.cancelamentoDecisao = {
            status: String(d.status || ''),
            estoque: String(d.estoque || ''),
            reembolso: re ? { forma: String(re.forma || 'nao'), valor: Number(re.valor) || 0 } : null,
            itens: Array.isArray(d.itens)
              ? d.itens.map(x => ({ chave: String((x && (x.chave || x.key)) || ''), volta: !!(x && x.volta) })).slice(0, 300)
              : undefined,
            decididoEm: Number(d.decididoEm) || Date.now(),
          };
        } else {
          pedido.cancelamentoDecisao = null;
        }
      }
      if (Array.isArray(body.itensDevolvidos)) pedido.itensDevolvidos = body.itensDevolvidos.map(String).slice(0, 300);
      if (Array.isArray(body.itensPerdidos)) pedido.itensPerdidos = body.itensPerdidos.map(String).slice(0, 300);
      if (typeof body.status === 'string') {
        const st = body.status.toUpperCase();
        if (['AGUARDANDO', 'PAGO', 'IMPRESSO', 'CANCELADO'].includes(st)) {
          const statusAnterior = pedido.status;
          if (['PAGO', 'IMPRESSO'].includes(st) && statusAnterior === 'CANCELADO') {
            const motivo = String(body.motivo || '').trim();
            if (!motivo) {
              return falhar(400, 'Informe o motivo para reabrir um pedido cancelado');
            }
            pedido.reabertoMotivo = motivo;
            pedido.reabertoEm = Date.now();
            pedido.canceladoEm = null;
          }
          pedido.status = st;
          if (st === 'CANCELADO') {
            pedido.canceladoEm = pedido.canceladoEm || Date.now();
            pedido.cancelamentoSolicitado = false;
          }
        }
      }
      // Marca a última alteração (correção de pagamento, cancelamento etc.)
      // para o PDV saber que o snapshot do dia mudou e reenviá-lo ao portal.
      pedido.atualizadoEm = Date.now();
      pedidos[idx] = pedido;
      savePedidos();
      emit('pedido:atualizado', { pedidoId: pedido.id, status: pedido.status, total: pedido.total });
      return sendJson(res, 200, { success: true, pedido });
    }

    // ── Auditoria (usos de senha master) — persistência local ──
    if (method === 'GET' && p === '/api/auditoria') {
      return sendJson(res, 200, { success: true, usos: [...auditoria].sort((a, b) => String(b.id).localeCompare(String(a.id))) });
    }
    if (method === 'POST' && p === '/api/auditoria') {
      const body = JSON.parse((await readBody(req, 1024 * 1024)).toString() || '{}');
      if (!body || !Array.isArray(body.usos)) {
        return sendJson(res, 400, { success: false, error: 'Esperado { usos: [...] }' });
      }
      body.usos.forEach((u) => {
        if (!u || !u.id) return;
        const idx = auditoria.findIndex((x) => x.id === u.id);
        if (idx >= 0) auditoria[idx] = u; else auditoria.push(u);
      });
      saveAuditoria();
      return sendJson(res, 200, { success: true, total: auditoria.length });
    }

    // Upload de imagem pronta para impressão
    const impressaoUpload = p.match(/^\/api\/pedidos\/([^/]+)\/impressao\/([^/]+)$/);
    if (method === 'POST' && impressaoUpload) {
      const [, pedidoId, filenameRaw] = impressaoUpload;
      const filename = sanitizeSegment(filenameRaw);
      const dir = path.join(PRINT_QUEUE_DIR, sanitizeSegment(pedidoId));
      fs.mkdirSync(dir, { recursive: true });
      const buf = await readBody(req);
      fs.writeFileSync(path.join(dir, filename), buf);
      return sendJson(res, 200, { success: true, filename });
    }

    // Iniciar impressão de um pedido PAGO (enfileira na fila persistente).
    // `reimpressao:true` também aceita pedido já IMPRESSO.
    const imprimirMatch = p.match(/^\/api\/pedidos\/([^/]+)\/imprimir$/);
    if (method === 'POST' && imprimirMatch) {
      const body = JSON.parse((await readBody(req, 5 * 1024 * 1024)).toString() || '{}');
      const pedido = pedidos.find((x) => x.id === imprimirMatch[1] || String(x.numero) === imprimirMatch[1]);
      if (!pedido) return sendJson(res, 404, { success: false, error: 'Pedido nao encontrado' });
      const reimpressao = body.reimpressao === true;
      const motivo = reimpressao ? String(body.motivo || '').trim() : '';
      if (reimpressao && motivo.length < 3) {
        return sendJson(res, 400, { success: false, error: 'Informe o motivo da reimpressao (minimo 3 caracteres)' });
      }
      const operador = String(body.operador || pedido.operador || '');
      const statusPermitido = pedido.status === 'PAGO'
        || (reimpressao && pedido.status === 'IMPRESSO');
      if (!statusPermitido) {
        return sendJson(res, 400, {
          success: false,
          error: pedido.status === 'CANCELADO' ? 'Pedido cancelado' : 'Pedido nao pago',
        });
      }
      const fotos = Array.isArray(body.fotos) ? body.fotos : [];
      if (!fotos.length) return sendJson(res, 400, { success: false, error: 'Nenhuma foto para imprimir' });
      const pedidoId = String(pedido.id);
      const jaAtivo = pedidosImprimindo.has(pedido.id);
      if (jaAtivo && reimpressao) {
        return sendJson(res, 409, { success: false, error: 'Pedido ja esta imprimindo' });
      }
      if (reimpressao) {
        const naFila = filaImpressao.some((j) => j.pedidoId === pedidoId && j.estado !== 'FALHOU');
        if (naFila) {
          return sendJson(res, 409, { success: false, error: 'Pedido ja esta na fila de impressao' });
        }
      }
      if (!reimpressao) {
        pedido.fotos = fotos;
        savePedidos();
      }
      // Se já está IMPRIMINDO agora, ignora (não duplica); se está aguardando,
      // atualiza as fotos e mantém. O worker resolve o resto.
      if (!jaAtivo) enfileirarImpressao(pedido, fotos, { reimpressao, motivo, operador });
      kickFila(); // online → imprime já; offline → fica na fila e o worker retoma
      return sendJson(res, 200, { success: true, enfileirado: !jaAtivo });
    }

    // ?? Teste de impressao do fotografo (2 por loja/dia) ??
    if (method === 'GET' && p === '/api/testes/status') {
      return sendJson(res, 200, { success: true, ...statusTestes() });
    }
    if (method === 'POST' && p === '/api/testes') {
      const body = JSON.parse((await readBody(req, 1024 * 1024)).toString() || '{}');
      const sessao = getSessao(body.sessaoId);
      if (!sessao) return sendJson(res, 404, { success: false, error: 'Sessao nao encontrada' });
      const status = statusTestes();
      if (status.restantes <= 0) {
        return sendJson(res, 429, {
          success: false, error: 'LIMITE_TESTES',
          message: `Limite de ${status.limite} testes por loja/dia atingido`,
          ...status,
        });
      }
      const fotoFilename = sanitizeSegment(body.fotoFilename || '');
      if (!fotoFilename || !sessao.fotos.some((f) => f.name === fotoFilename)) {
        return sendJson(res, 400, { success: false, error: 'Foto nao encontrada na sessao' });
      }
      const teste = {
        id: `TST-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`,
        teste: true,
        lojaId: String(machineConfig.lojaId || ''),
        sessaoId: sessao.id,
        sessaoSenha: String(body.sessaoSenha || ''),
        fotoFilename,
        key: String(body.key || '10x15'),
        label: String(body.label || body.key || 'Teste'),
        operador: String(body.operador || ''),
        status: 'AGUARDANDO',
        criadoEm: Date.now(),
        data: dataLocal(),
        fotos: [],
      };
      testes.push(teste);
      saveTestes();
      emit('teste:criado', { testeId: teste.id, lojaId: teste.lojaId });
      return sendJson(res, 200, { success: true, teste, ...statusTestes() });
    }
    const testeUpload = p.match(/^\/api\/testes\/([^/]+)\/impressao\/([^/]+)$/);
    if (method === 'POST' && testeUpload) {
      const [, testeId, filenameRaw] = testeUpload;
      const teste = testes.find((t) => t.id === testeId);
      if (!teste) return sendJson(res, 404, { success: false, error: 'Teste nao encontrado' });
      const filename = sanitizeSegment(filenameRaw);
      const dir = path.join(PRINT_QUEUE_DIR, sanitizeSegment(teste.id));
      fs.mkdirSync(dir, { recursive: true });
      const buf = await readBody(req);
      fs.writeFileSync(path.join(dir, filename), buf);
      return sendJson(res, 200, { success: true, filename });
    }
    const testeImprimir = p.match(/^\/api\/testes\/([^/]+)\/imprimir$/);
    if (method === 'POST' && testeImprimir) {
      const body = JSON.parse((await readBody(req, 5 * 1024 * 1024)).toString() || '{}');
      const teste = testes.find((t) => t.id === testeImprimir[1]);
      if (!teste) return sendJson(res, 404, { success: false, error: 'Teste nao encontrado' });
      if (!['AGUARDANDO', 'ENFILEIRADO', 'FALHOU'].includes(teste.status)) {
        return sendJson(res, 409, { success: false, error: 'Teste ja foi impresso' });
      }
      const fotos = Array.isArray(body.fotos) ? body.fotos : [];
      if (!fotos.length) return sendJson(res, 400, { success: false, error: 'Nenhuma foto para imprimir' });
      teste.fotos = fotos;
      teste.status = 'ENFILEIRADO';
      teste.tentadoEm = Date.now();
      saveTestes();
      if (!pedidosImprimindo.has(teste.id)) enfileirarImpressao(teste, fotos, { operador: teste.operador || '' });
      kickFila();
      return sendJson(res, 200, { success: true, enfileirado: !pedidosImprimindo.has(teste.id), teste });
    }
    if (method === 'POST' && p === '/api/testes/baixar') {
      const body = JSON.parse((await readBody(req, 1024 * 1024)).toString() || '{}');
      const ids = Array.isArray(body.ids) ? body.ids : [];
      if (!ids.length) return sendJson(res, 400, { success: false, error: 'Nenhum teste selecionado' });
      const r = baixarTestes(ids, body.operador);
      return sendJson(res, 200, { success: true, ...r, ...statusTestes() });
    }

    // ── Caixa ──
    if (method === 'GET' && p === '/api/pdv/papel/resumo') {
      const data = url.searchParams.get('data') || dataLocal();
      return sendJson(res, 200, { success: true, ...resumoPapel(data) });
    }
    if (method === 'GET' && p === '/api/pdv/caixa') {
      return sendJson(res, 200, { success: true, caixa: caixa });
    }
    if (method === 'GET' && p === '/api/pdv/caixas') {
      const historico = [...caixas].sort((a, b) => (b.fechadoEm || 0) - (a.fechadoEm || 0));
      return sendJson(res, 200, { success: true, caixas: historico });
    }
    const caixaCorrigirGet = p.match(/^\/api\/pdv\/caixas\/([^/]+)$/);
    if (method === 'PUT' && caixaCorrigirGet) {
      const id = decodeURIComponent(caixaCorrigirGet[1]);
      const idx = caixas.findIndex((c) => c && String(c.id) === id);
      if (idx < 0) return sendJson(res, 404, { success: false, error: 'Caixa nao encontrado' });
      const atual = caixas[idx];
      if (!atual.fechadoEm) return sendJson(res, 400, { success: false, error: 'Feche o caixa antes de corrigir' });
      let body;
      try {
        body = JSON.parse((await readBody(req, 1024 * 1024)).toString() || '{}');
      } catch {
        return sendJson(res, 400, { success: false, error: 'JSON invalido' });
      }
      const motivo = String(body.motivo || '').trim();
      if (!motivo) return sendJson(res, 400, { success: false, error: 'Informe o motivo da correcao' });
      const lido = lerMeiosDeclarados(body.meios, { exigirTodos: false });
      if (lido.error) return sendJson(res, 400, { success: false, error: lido.error });
      const meios = lido.meios;
      const valorEnvelope = Number(body.valorEnvelope !== undefined ? body.valorEnvelope : (atual.valorEnvelope || 0));
      if (!Number.isFinite(valorEnvelope) || valorEnvelope < 0 || Math.abs(valorEnvelope % 50) > 0.004) {
        return sendJson(res, 400, { success: false, error: 'O valor do malote deve ser multiplo de 50' });
      }
      let saldoRestante;
      const saldoInformado = body.saldoRestante;
      if (saldoInformado !== undefined && saldoInformado !== null && saldoInformado !== '') {
        saldoRestante = Number(saldoInformado);
        if (!Number.isFinite(saldoRestante)) {
          return sendJson(res, 400, { success: false, error: 'Saldo restante invalido' });
        }
        saldoRestante = Number(saldoRestante.toFixed(2));
      } else {
        saldoRestante = Number(((Number(meios.dinheiro) || 0) - valorEnvelope).toFixed(2));
      }
      const calc = totaisPedidosCaixa(atual.id);
      const sistema = { ...calc.porMeio };
      sistema.dinheiro = Number(sistema.dinheiro || 0) + Number(atual.valorInicial || 0) - totalSangriasAbatidas(atual);
      const formas = new Set([...Object.keys(meios), ...Object.keys(sistema)]);
      let diferenca = 0;
      for (const forma of formas) {
        diferenca += (Number(meios[forma]) || 0) - (Number(sistema[forma]) || 0);
      }
      const totalRecebido = Object.values(meios)
        .reduce((acc, v) => acc + Math.max(0, Number(v) || 0), 0);
      const corrigidoPor = String(body.corrigidoPor || 'Operador');
      const agora = Date.now();
      const antes = {
        totalVendido: atual.totalVendido,
        totalPorMeio: atual.totalPorMeio,
        meiosDeclarados: atual.meiosDeclarados,
        totalRecebido: atual.totalRecebido,
        diferenca: atual.diferenca,
        valorEnvelope: atual.valorEnvelope,
        saldoRestante: atual.saldoRestante,
      };
      const depois = {
        totalVendido: calc.total,
        totalPorMeio: calc.porMeio,
        meiosDeclarados: meios,
        totalRecebido: Number(totalRecebido.toFixed(2)),
        diferenca: Number(diferenca.toFixed(2)),
        valorEnvelope: Number(valorEnvelope.toFixed(2)),
        saldoRestante,
      };
      const corrigido = {
        ...atual,
        ...depois,
        corrigidoEm: agora,
        corrigidoPor,
        motivoCorrecao: motivo,
        correcoes: [
          ...(Array.isArray(atual.correcoes) ? atual.correcoes : []),
          { em: agora, por: corrigidoPor, motivo, antes, depois },
        ],
      };
      caixas[idx] = corrigido;
      writeJson(CAIXAS_FILE, caixas);
      emit('caixa:corrigido', { id: corrigido.id, numero: corrigido.numero, diferenca: corrigido.diferenca });
      return sendJson(res, 200, { success: true, caixa: corrigido });
    }
    if (method === 'POST' && p === '/api/pdv/caixa/abrir') {
      if (requireCaixaAberto()) return sendJson(res, 400, { success: false, error: 'Caixa ja esta aberto' });
      const body = JSON.parse((await readBody(req, 1024 * 1024)).toString() || '{}');
      const leituraInicio = normalizarLeituraPapel(body.papelInicio);
      if (leituraInicio.error) return sendJson(res, 400, { success: false, error: leituraInicio.error });
      caixa = {
        id: `CX-${Date.now().toString(36).toUpperCase()}`,
        operador: String(body.operador || 'Operador'),
        valorInicial: Number(body.valorInicial || 0),
        abertoEm: Date.now(),
        fechadoEm: null,
        pedidos: [],
        meios: {},
        sangrias: [],
        papelInicio: leituraInicio.papel,
      };
      saveCaixa();
      emit('caixa:aberto', { id: caixa.id, operador: caixa.operador });
      return sendJson(res, 200, { success: true, caixa });
    }
    if (method === 'POST' && p === '/api/pdv/caixa/papel-inicio') {
      if (!requireCaixaAberto()) return sendJson(res, 400, { success: false, error: 'Caixa nao esta aberto' });
      let body = {};
      try {
        body = JSON.parse((await readBody(req, 1024 * 1024)).toString() || '{}');
      } catch {
        return sendJson(res, 400, { success: false, error: 'JSON invalido' });
      }
      let leitura = normalizarLeituraPapel(body.papelInicio);
      if (leitura.error) return sendJson(res, 400, { success: false, error: leitura.error });
      if (!leitura.papel) {
        const status = await consultarImpressora();
        if (status.connected) {
          leitura = normalizarLeituraPapel({
            '10x15': status.paper10x15,
            '15x20': status.paper15x20,
          });
          if (leitura.error) return sendJson(res, 400, { success: false, error: leitura.error });
        }
      }
      const mesclado = mesclarPapelInicio(caixa.papelInicio, leitura.papel);
      if (!mesclado.mudou) {
        return sendJson(res, 200, { success: true, salvo: false, caixa });
      }
      caixa = { ...caixa, papelInicio: mesclado.papel };
      saveCaixa();
      emit('caixa:papel-inicio', { id: caixa.id, papelInicio: caixa.papelInicio });
      return sendJson(res, 200, { success: true, salvo: true, caixa });
    }
    if (method === 'POST' && p === '/api/pdv/caixa/sangria') {
      if (!requireCaixaAberto()) return sendJson(res, 400, { success: false, error: 'Caixa nao esta aberto' });
      let body;
      try {
        body = JSON.parse((await readBody(req, 1024 * 1024)).toString() || '{}');
      } catch {
        return sendJson(res, 400, { success: false, error: 'JSON invalido' });
      }
      const valor = Number(body.valor);
      if (!Number.isFinite(valor) || valor <= 0) {
        return sendJson(res, 400, { success: false, error: 'Informe um valor de sangria maior que zero' });
      }
      const motivo = String(body.motivo || '').trim();
      if (!motivo) return sendJson(res, 400, { success: false, error: 'Informe o motivo da sangria' });
      const sangria = {
        id: `SG-${Date.now().toString(36).toUpperCase()}`,
        em: Date.now(),
        valor: Number(valor.toFixed(2)),
        motivo,
        pedidoId: body.pedidoId ? String(body.pedidoId) : '',
        por: String(body.por || caixa.operador || ''),
      };
      sangria.abatimento = abatimentoDaSangria(caixa, sangria);
      caixa = {
        ...caixa,
        sangrias: [...(Array.isArray(caixa.sangrias) ? caixa.sangrias : []), sangria],
      };
      saveCaixa();
      emit('caixa:sangria', { id: caixa.id, valor: sangria.valor, pedidoId: sangria.pedidoId });
      return sendJson(res, 200, { success: true, caixa, sangria });
    }
    if (method === 'POST' && p === '/api/pdv/caixa/fechar') {
      if (!requireCaixaAberto()) return sendJson(res, 400, { success: false, error: 'Caixa nao esta aberto' });
      const body = JSON.parse((await readBody(req, 1024 * 1024)).toString() || '{}');
      const pendentes = testesPendentesDoDia();
      if (pendentes.length) {
        return sendJson(res, 409, {
          success: false,
          codigo: 'TESTES_PENDENTES',
          error: `Baixe ${pendentes.length} teste(s) de impressao antes de fechar o caixa`,
          testes: pendentes.map((t) => ({
            id: t.id, sessaoSenha: t.sessaoSenha, opcao: t.label,
            operador: t.operador || '', impressoEm: t.impressoEm || null,
          })),
          ...statusTestes(),
        });
      }
      const leituraFim = normalizarLeituraPapel(body.papelFim);
      if (leituraFim.error) return sendJson(res, 400, { success: false, error: leituraFim.error });
      const lido = lerMeiosDeclarados(body.meios);
      if (lido.error) return sendJson(res, 400, { success: false, error: lido.error });
      const meios = lido.meios;
      const pedidosDoCaixa = pedidos.filter((x) => x.caixaId === caixa.id);
      const totalVendido = pedidosDoCaixa
        .filter(statusPedidoVenda)
        .reduce((acc, x) => acc + (Number(x.total) || 0), 0);
      const totalPorMeio = {};
      for (const pedido of pedidosDoCaixa) {
        if (!statusPedidoVenda(pedido)) continue;
        if (Array.isArray(pedido.pagamentos) && pedido.pagamentos.length) {
          for (const pg of pedido.pagamentos) {
            const chave = meioDoPagamento(pg);
            if (chave && Number(pg.valor) > 0) {
              totalPorMeio[chave] = (totalPorMeio[chave] || 0) + Number(pg.valor);
            }
          }
        } else {
          const chave = normalizarMeioCaixa(pedido.meio);
          if (chave) totalPorMeio[chave] = (totalPorMeio[chave] || 0) + (Number(pedido.total) || 0);
        }
      }
      for (const chave of Object.keys(totalPorMeio)) {
        totalPorMeio[chave] = Number(totalPorMeio[chave].toFixed(2));
      }
      const totalRecebido = Object.values(meios).reduce((a, b) => a + Number(b || 0), 0);
      // O dinheiro declarado inclui o fundo de troco; o totalPorMeio só tem
      // vendas. Soma o fundo e desconta as sangrias já retiradas da gaveta.
      const sistemaPorMeio = { ...totalPorMeio };
      sistemaPorMeio.dinheiro = Number(sistemaPorMeio.dinheiro || 0)
        + Number(caixa.valorInicial || 0)
        - totalSangriasAbatidas(caixa);
      const formasConferidas = new Set([...Object.keys(meios), ...Object.keys(sistemaPorMeio)]);
      let diferencaCaixa = 0;
      for (const forma of formasConferidas) {
        diferencaCaixa += Number(meios[forma] || 0) - Number(sistemaPorMeio[forma] || 0);
      }
      diferencaCaixa = Number(diferencaCaixa.toFixed(2));
      const justificativa = String(body.justificativa || '').trim();
      const diferencaAceita = Math.abs(diferencaCaixa) > TOLERANCIA_CAIXA + 0.0001;
      if (diferencaAceita && justificativa.length < 5) {
        return sendJson(res, 400, {
          success: false,
          error: 'Informe a justificativa da diferenca de caixa (minimo 5 caracteres)',
        });
      }
      const valorEnvelope = Number(body.valorEnvelope || 0);
      if (!Number.isFinite(valorEnvelope) || valorEnvelope < 0 || Math.abs(valorEnvelope % 50) > 0.004) {
        return sendJson(res, 400, { success: false, error: 'O valor do malote deve ser multiplo de 50' });
      }
      const saldoInformado = body.saldoRestante;
      const saldoRestante = (saldoInformado !== undefined && saldoInformado !== null && saldoInformado !== '' && Number.isFinite(Number(saldoInformado)))
        ? Number(Number(saldoInformado).toFixed(2))
        : Number(((meios['dinheiro'] || 0) - valorEnvelope).toFixed(2));
      const fechadoPor = String(body.fechadoPor || caixa.operador || '');
      caixa = {
        ...caixa,
        numero: caixas.length + 1,
        fechadoEm: Date.now(),
        totalVendido: Number(totalVendido.toFixed(2)),
        totalPorMeio,
        meiosDeclarados: meios,
        totalRecebido: Number(totalRecebido.toFixed(2)),
        diferenca: diferencaCaixa,
        diferencaAceita,
        tolerancia: TOLERANCIA_CAIXA,
        justificativa,
        autorizadoPor: String(body.autorizadoPor || (justificativa ? fechadoPor : '')),
        valorEnvelope,
        saldoRestante,
        fechadoPor,
        observacoes: body.observacoes || '',
        sangrias: Array.isArray(caixa.sangrias) ? caixa.sangrias : [],
        papelFim: leituraFim.papel,
      };
      let papelRelatorio = null;
      try {
        papelRelatorio = resumoPapel(dataLocal(caixa.abertoEm), caixa);
      } catch (e) {
        console.warn('[natal-core] nao consegui montar o relatorio de papel:', e.message);
      }
      caixa.papelRelatorio = papelRelatorio;
      arquivarCaixa(caixa);
      saveCaixa();
      emit('caixa:fechado', { id: caixa.id, totalVendido });
      return sendJson(res, 200, { success: true, caixa, papelRelatorio });
    }

    return sendJson(res, 404, { success: false, error: 'Rota nao encontrada' });
  } catch (e) {
    console.error(`[natal-core] Erro ${method} ${p}:`, e.message);
    sendJson(res, 500, { success: false, error: e.message });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`[natal-core] Sidecar Natal rodando em http://${HOST}:${PORT}`);
  console.log(`[natal-core] Dados em: ${DATA_DIR}`);
  console.log(`[natal-core] PDV web em: ${WEB_DIR}${fs.existsSync(path.join(WEB_DIR, 'vendas.html')) ? '' : ' (vendas.html nao encontrado)'}`);
  if (machineConfig.photosFolder) {
    console.log(`[natal-core] Importador de pasta ativo: ${machineConfig.photosFolder}`);
  }
  ensurePhotosWatcher();
  kickFila(); // fila persistente do disco → retoma impressões que ficaram pra trás
  sincronizarGaleriasPendentes().catch(() => {}); // envio digital que ficou na fila offline
  // Previews antigos (cópia do original) → leves e miniaturas, em background.
  // Não bloqueia o boot; a rota de thumbs usa o preview até a miniatura existir.
  setTimeout(() => {
    migrarPreviewsPesados()
      .catch(() => {})
      .finally(() => { migrarThumbs().catch(() => {}); });
  }, 5000);
});

server.on('error', (e) => {
  console.error('[natal-core] Erro fatal no servidor:', e.message);
  process.exit(1);
});

setInterval(() => {
  for (const client of sseClients) {
    try { client.write(': keepalive\n\n'); } catch { sseClients.delete(client); }
  }
}, 25000);

// Reenvio automático das fotos digitais que ficaram sem internet na venda.
setInterval(() => { sincronizarGaleriasPendentes().catch(() => {}); }, GALERIA_SYNC_MS);

// Se o pai (electron-main) morrer, o stdin fecha -> sai junto (evita orphan).
process.stdin.on('end', () => {
  console.log('[natal-core] stdin fechado (pai encerrado), saindo...');
  process.exit(0);
});
