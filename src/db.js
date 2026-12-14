// Banco do CRM (SQLite embutido no Node): contatos, mensagens e ajustes.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const destino = process.env.DB_PATH || './dados/crm.db';
const caminho = destino === ':memory:' ? destino : resolve(destino);
if (caminho !== ':memory:') mkdirSync(dirname(caminho), { recursive: true });

export const db = new DatabaseSync(caminho);
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS contatos (
    jid TEXT PRIMARY KEY,
    nome TEXT,
    telefone TEXT,
    origem TEXT NOT NULL DEFAULT 'organico',
    anuncio_titulo TEXT, anuncio_texto TEXT, anuncio_url TEXT, anuncio_id TEXT, ctwa_clid TEXT, anuncio_em INTEGER,
    status TEXT NOT NULL DEFAULT 'novo',
    notas TEXT NOT NULL DEFAULT '',
    etapa TEXT,
    visto_em INTEGER NOT NULL DEFAULT 0,
    pausado_ate INTEGER NOT NULL DEFAULT 0,
    nao_lidas INTEGER NOT NULL DEFAULT 0,
    ultima_msg TEXT,
    ultima_msg_em INTEGER NOT NULL DEFAULT 0,
    criado_em INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS mensagens (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    wa_id TEXT UNIQUE,
    jid TEXT NOT NULL,
    autor TEXT NOT NULL,          -- cliente | bot | atendente
    tipo TEXT NOT NULL,
    texto TEXT,
    criado_em INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_mensagens_jid ON mensagens (jid, criado_em);
  CREATE TABLE IF NOT EXISTS ajustes (chave TEXT PRIMARY KEY, valor TEXT);
`);

// Colunas novas em bancos já existentes
for (const [tabela, col] of [
  ['contatos', 'perfil TEXT'], ['mensagens', 'midia_url TEXT'], ['mensagens', 'mimetype TEXT'],
  ['mensagens', 'cita_id TEXT'], ['mensagens', 'cita_texto TEXT'], // resposta citada (como no WhatsApp)
  ['contatos', 'bot_manual INTEGER NOT NULL DEFAULT 0'], // orgânico com o bot ligado na mão ("Iniciar bot")
]) {
  try { db.exec(`ALTER TABLE ${tabela} ADD COLUMN ${col}`); } catch { /* já existe */ }
}

// Pausa pelo botão: dura até alguém clicar em "Retomar"
export const PAUSA_MANUAL = 253402300799000;

export const STATUS = ['novo', 'aguardando humano', 'em atendimento', 'aguardando cliente', 'vendido', 'perdido'];

const CAMPOS = new Set([
  'nome', 'origem', 'anuncio_titulo', 'anuncio_texto', 'anuncio_url', 'anuncio_id', 'ctwa_clid', 'anuncio_em',
  'status', 'notas', 'etapa', 'perfil', 'visto_em', 'pausado_ate', 'nao_lidas', 'bot_manual',
]);

export const contato = (jid) => db.prepare('SELECT * FROM contatos WHERE jid = ?').get(jid);

// Uma pessoa da loja respondeu (celular ou painel): bot fica calado e "aguardando humano" vira "em atendimento"
export function atendenteRespondeu(jid, pausaMs) {
  const c = contato(jid);
  if (!c) return;
  const status = ['novo', 'aguardando humano'].includes(c.status) ? 'em atendimento' : c.status;
  db.prepare('UPDATE contatos SET pausado_ate = ?, status = ? WHERE jid = ?').run(Math.max(c.pausado_ate, Date.now() + pausaMs), status, jid);
}

export function garantirContato(jid, { nome, telefone } = {}) {
  db.prepare('INSERT OR IGNORE INTO contatos (jid, telefone, criado_em) VALUES (?, ?, ?)').run(jid, telefone ?? null, Date.now());
  if (nome) db.prepare('UPDATE contatos SET nome = ? WHERE jid = ?').run(nome, jid);
  return contato(jid);
}

export function atualizarContato(jid, campos) {
  const chaves = Object.keys(campos).filter((k) => CAMPOS.has(k));
  if (!chaves.length) return;
  db.prepare(`UPDATE contatos SET ${chaves.map((k) => `${k} = ?`).join(', ')} WHERE jid = ?`)
    .run(...chaves.map((k) => campos[k] ?? null), jid);
}

function tocarContato(jid, autor, texto, em) {
  db.prepare(`UPDATE contatos SET ultima_msg = ?, ultima_msg_em = ?, nao_lidas = nao_lidas + ? WHERE jid = ?`)
    .run(texto?.slice(0, 200) ?? '', em, autor === 'cliente' ? 1 : 0, jid);
}

const previa = (tipo, texto) => texto || (tipo !== 'texto' ? `[${tipo}]` : '');

// Mensagem que chegou pelo webhook (não sobrescreve se já existir). Devolve true se é nova.
export function registrarRecebida({ waId, jid, autor, tipo, texto, citaId, citaTexto }) {
  const em = Date.now();
  const r = db.prepare('INSERT OR IGNORE INTO mensagens (wa_id, jid, autor, tipo, texto, criado_em, cita_id, cita_texto) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(waId ?? null, jid, autor, tipo, texto ?? '', em, citaId ?? null, citaTexto ?? null);
  if (r.changes) tocarContato(jid, autor, previa(tipo, texto), em);
  return r.changes > 0;
}

// Mensagem enviada por nós: o autor daqui é o correto, mesmo se o webhook chegou antes
export function registrarEnviada({ waId, jid, autor, tipo, texto, midiaUrl, mimetype, citaId, citaTexto }) {
  const em = Date.now();
  db.prepare(`INSERT INTO mensagens (wa_id, jid, autor, tipo, texto, criado_em, midia_url, mimetype, cita_id, cita_texto)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT (wa_id) DO UPDATE SET autor = excluded.autor,
                midia_url = COALESCE(excluded.midia_url, midia_url), mimetype = COALESCE(excluded.mimetype, mimetype),
                cita_id = COALESCE(excluded.cita_id, cita_id), cita_texto = COALESCE(excluded.cita_texto, cita_texto)`)
    .run(waId ?? null, jid, autor, tipo, texto ?? '', em, midiaUrl ?? null, mimetype ?? null, citaId ?? null, citaTexto ?? null);
  tocarContato(jid, autor, previa(tipo, texto), em);
}

// Mídia baixada depois que a mensagem já foi registrada
export const definirMidia = (waId, midiaUrl, mimetype) =>
  db.prepare('UPDATE mensagens SET midia_url = ?, mimetype = ? WHERE wa_id = ?').run(midiaUrl, mimetype, waId);

export function listarConversas({ filtro = 'todas', busca = '', status = '', origem = '' } = {}) {
  const onde = [];
  const args = [];
  if (status && STATUS.includes(status)) {
    onde.push('status = ?');
    args.push(status);
  }
  if (filtro === 'anuncio') onde.push(`origem = 'anuncio'`);
  if (filtro === 'organico') onde.push(`origem = 'organico'`);
  if (origem === 'anuncio' || origem === 'organico') onde.push(`origem = '${origem}'`); // soma com os outros filtros
  if (filtro === 'pausado') {
    onde.push('pausado_ate > ?');
    args.push(Date.now());
  }
  if (filtro === 'nao_lidas') onde.push('nao_lidas > 0');
  // Sem resposta: a última mensagem é do cliente (conversa não encerrada, últimos 30 dias)
  if (filtro === 'sem_resposta') {
    onde.push(`ultimo_autor = 'cliente' AND status NOT IN ('vendido', 'perdido') AND ultima_msg_em > ?`);
    args.push(Date.now() - 30 * 86400_000);
  }
  if (busca) {
    onde.push('(nome LIKE ? OR telefone LIKE ? OR anuncio_titulo LIKE ?)');
    args.push(`%${busca}%`, `%${busca}%`, `%${busca}%`);
  }
  const ordem = filtro === 'sem_resposta' ? 'ultima_msg_em ASC' : 'ultima_msg_em DESC'; // quem espera há mais tempo primeiro
  return db.prepare(`SELECT * FROM (SELECT c.*, (SELECT m.autor FROM mensagens m WHERE m.jid = c.jid ORDER BY m.id DESC LIMIT 1) AS ultimo_autor
                     FROM contatos c) ${onde.length ? `WHERE ${onde.join(' AND ')}` : ''}
                     ORDER BY ${ordem} LIMIT 300`).all(...args);
}

// Aviso sonoro do painel: última mensagem recebida de cliente (o painel compara com a que já conhecia)
export const ultimaDeCliente = () =>
  db.prepare("SELECT COALESCE(MAX(id), 0) AS id FROM mensagens WHERE autor = 'cliente'").get().id;

export const mensagemPorWaId = (waId) => db.prepare('SELECT * FROM mensagens WHERE wa_id = ?').get(waId);

export const mensagensDe = (jid) =>
  db.prepare('SELECT * FROM (SELECT * FROM mensagens WHERE jid = ? ORDER BY id DESC LIMIT 500) ORDER BY id').all(jid);

export const ajuste = (chave, padrao) => db.prepare('SELECT valor FROM ajustes WHERE chave = ?').get(chave)?.valor ?? padrao;
export const salvarAjuste = (chave, valor) =>
  db.prepare('INSERT INTO ajustes (chave, valor) VALUES (?, ?) ON CONFLICT (chave) DO UPDATE SET valor = excluded.valor').run(chave, String(valor));
