// Cliente mínimo da Evolution API v2.
const { EVOLUTION_URL, EVOLUTION_APIKEY, EVOLUTION_INSTANCE, DRY_RUN } = process.env;

// IDs das mensagens que nós mandamos — para não confundir com o atendente digitando no celular
export const idsEnviados = new Set();

async function chamar(caminho, corpo) {
  await respiro();
  try { return await chamarJa(caminho, corpo); } finally { ultimoEnvio = Date.now(); }
}

async function chamarJa(caminho, corpo) {
  if (DRY_RUN) {
    console.log('[DRY_RUN]', caminho, JSON.stringify(corpo));
    return { key: { id: `dry-${Date.now()}-${Math.random().toString(36).slice(2)}` } };
  }
  const res = await fetch(`${EVOLUTION_URL}${caminho}/${encodeURIComponent(EVOLUTION_INSTANCE)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', apikey: EVOLUTION_APIKEY },
    body: JSON.stringify(corpo),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Evolution ${caminho} ${res.status}: ${JSON.stringify(json)}`);
  if (json?.key?.id) {
    idsEnviados.add(json.key.id);
    if (idsEnviados.size > 5000) idsEnviados.delete(idsEnviados.values().next().value);
  }
  return json;
}

// Ritmo de pessoa (menos risco de bloqueio do WhatsApp): "digitando…" proporcional ao texto,
// com variação aleatória, e um respiro entre uma mensagem e outra
const sorteio = (min, max) => Math.round(min + Math.random() * (max - min));
const tempoDigitando = (texto) => Math.min(8000, 1800 + String(texto).length * 45 + sorteio(0, 1500)); // ~2 s a 8 s
const tempoMidia = () => sorteio(2500, 4500); // "enviando foto/vídeo…"
const esperar = (ms) => new Promise((r) => setTimeout(r, ms));
let ultimoEnvio = 0;
async function respiro() {
  // pelo menos 0,8–2 s entre o fim de um envio e o começo do próximo (vale para o bot e o painel)
  const falta = ultimoEnvio + sorteio(800, 2000) - Date.now();
  if (falta > 0 && !DRY_RUN) await esperar(falta);
}

// quoted (opcional) = resposta citada: { key: { id, remoteJid, fromMe }, message: { conversation } }
export const enviarTexto = (numero, text, quoted) =>
  chamar('/message/sendText', { number: numero, text, delay: tempoDigitando(text), ...(quoted && { quoted }) });

export const enviarMidia = (numero, { tipo, url, mimetype, fileName, caption, quoted }) =>
  chamar('/message/sendMedia', { number: numero, mediatype: tipo, mimetype, media: url, fileName, caption, delay: tempoMidia(), ...(quoted && { quoted }) });

// Mensagem de voz (a Evolution converte o áudio para o formato do WhatsApp)
export const enviarAudio = (numero, url) =>
  chamar('/message/sendWhatsAppAudio', { number: numero, audio: url, encoding: true, delay: sorteio(2000, 3500) });

// Baixa a mídia de uma mensagem recebida: { base64, mimetype }
export async function baixarMidia(waId) {
  if (DRY_RUN) return null;
  const res = await fetch(`${EVOLUTION_URL}/chat/getBase64FromMediaMessage/${encodeURIComponent(EVOLUTION_INSTANCE)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', apikey: EVOLUTION_APIKEY },
    body: JSON.stringify({ message: { key: { id: waId } }, convertToMp4: false }),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.base64) throw new Error(`Evolution getBase64 ${res.status}: ${JSON.stringify(json).slice(0, 200)}`);
  return { base64: json.base64, mimetype: json.mimetype };
}
