// src/whatsapp.js — WhatsApp Cloud API + Kapso
//
// Para usar con Kapso:
//   WHATSAPP_API_BASE=https://api.kapso.ai/meta/whatsapp/v24.0
//   WHATSAPP_TOKEN=<API key del proyecto Kapso>
//   WHATSAPP_PHONE_NUMBER_ID=<phone_number_id del número conectado>
//   KAPSO_WEBHOOK_SECRET=<secret_key del webhook creado en Kapso>

import crypto from 'crypto'

const apiBase = () => (process.env.WHATSAPP_API_BASE || 'https://graph.facebook.com/v21.0').replace(/\/+$/, '')
const esKapso = () => /(^|\.)kapso\.ai$/.test(new URL(apiBase()).hostname)
const dryRun  = () => process.env.WHATSAPP_DRY_RUN === '1'

// Kapso usa X-API-Key; Meta Cloud API usa Authorization: Bearer
function encabezados() {
  const token = process.env.WHATSAPP_TOKEN
  const auth  = esKapso() ? { 'X-API-Key': token } : { Authorization: `Bearer ${token}` }
  return { ...auth, 'Content-Type': 'application/json' }
}

// Argentina (549…) y México (521…) llevan un dígito extra que Meta rechaza como destinatario.
// Kapso espera el número tal cual llega, así que solo se normaliza sin Kapso.
function normalizeTo(to) {
  const n = String(to)
  if (/^549\d{10}$/.test(n)) return `54${n.slice(3)}`
  if (/^521\d{10}$/.test(n)) return `52${n.slice(3)}`
  return n
}

async function post(body) {
  if (!process.env.WHATSAPP_API_BASE) body = { ...body, to: normalizeTo(body.to) }
  if (dryRun()) {
    const id = `wamid.dry.${crypto.randomUUID()}`
    console.log(`[wa:dry] → ${body.to}: ${body.text?.body || body.template?.name || ''}`)
    return { messages: [{ id }] }
  }
  const url = `${apiBase()}/${process.env.WHATSAPP_PHONE_NUMBER_ID}/messages`
  const enviar = () => fetch(url, {
    method: 'POST',
    headers: encabezados(),
    body: JSON.stringify({ messaging_product: 'whatsapp', ...body }),
  })
  let res = await enviar()
  // Kapso puede rechazar con 422 cuando la ventana de 24h recién abre — reintento único
  if (res.status === 422 && esKapso() && body.type !== 'template') {
    const detalle = await res.text()
    if (!/24-hour window/i.test(detalle)) throw new Error(`WhatsApp API 422: ${detalle}`)
    await new Promise(r => setTimeout(r, 5000))
    res = await enviar()
  }
  if (!res.ok) throw new Error(`WhatsApp API ${res.status}: ${await res.text()}`)
  return res.json()
}

export async function sendMessage(to, text) {
  return post({ to, type: 'text', text: { body: text } })
}

export async function sendTemplate(to, name, language = 'es_AR', params = []) {
  const template = { name, language: { code: language } }
  if (params.length) template.components = [{ type: 'body', parameters: params.map(text => ({ type: 'text', text })) }]
  return post({ to, type: 'template', template })
}

// Baja un archivo recibido. Kapso entrega un enlace propio (download_url); Meta, uno que pide el token.
export async function bajarArchivo(mediaId) {
  const conTiempo = { signal: AbortSignal.timeout(20000) }
  const res = await fetch(`${apiBase()}/${mediaId}?phone_number_id=${process.env.WHATSAPP_PHONE_NUMBER_ID}`, { headers: encabezados(), ...conTiempo })
  if (!res.ok) throw new Error(`archivo ${res.status}`)
  const datos = await res.json()
  const archivo = datos.download_url
    ? await fetch(datos.download_url, conTiempo)
    : await fetch(datos.url, { headers: encabezados(), ...conTiempo })
  if (!archivo.ok) throw new Error(`descarga ${archivo.status}`)
  return Buffer.from(await archivo.arrayBuffer())
}

// Estado de una plantilla en Meta (APPROVED, PENDING…), o null si no se pudo consultar
export async function estadoPlantilla(wabaId, name, language) {
  const res = await fetch(`${apiBase()}/${wabaId}/message_templates?limit=100`, { headers: encabezados(), signal: AbortSignal.timeout(10000) })
  if (!res.ok) throw new Error(`plantillas ${res.status}`)
  const { data = [] } = await res.json()
  return data.find(t => t.name === name && t.language === language)?.status || null
}

export async function markRead(messageId) {
  return post({ status: 'read', message_id: messageId })
}

export async function sendTyping(to) {
  // Indicador de escritura — soportado en Meta Cloud API v19+
  return post({ to, type: 'text', text: { body: '​' }, typing: true })
    .catch(() => {}) // silencia si la versión de API no lo soporta
}

function igualSeguro(esperado, recibido) {
  const a = Buffer.from(esperado)
  const b = Buffer.from(String(recibido))
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}

// Verifica la firma del webhook.
// Kapso: X-Webhook-Signature (HMAC hex sin prefijo) con KAPSO_WEBHOOK_SECRET
// Meta:  X-Hub-Signature-256 (sha256=HMAC hex) con WHATSAPP_APP_SECRET
export function verifySignature(rawBody, headers = {}) {
  const secrets = [
    process.env.KAPSO_WEBHOOK_SECRET,
    process.env.WHATSAPP_APP_SECRET,
  ].filter(Boolean)

  // Sin ningún secreto configurado, se permite todo
  if (!secrets.length) return true

  // Kapso puede usar x-webhook-signature (hex sin prefijo) con cualquiera de los secretos
  const firmaKapso = headers['x-webhook-signature']
  if (firmaKapso) {
    for (const s of secrets) {
      if (igualSeguro(crypto.createHmac('sha256', s).update(rawBody).digest('hex'), String(firmaKapso).toLowerCase())) return true
    }
  }

  // Meta Cloud API usa x-hub-signature-256 (sha256=hex)
  const firmaMeta = headers['x-hub-signature-256']
  if (firmaMeta) {
    for (const s of secrets) {
      if (igualSeguro(`sha256=${crypto.createHmac('sha256', s).update(rawBody).digest('hex')}`, firmaMeta)) return true
    }
  }

  return false
}

// Kapso envía su propio formato; lo traducimos al sobre estándar de Meta.
export function kapsoAMeta(payload) {
  const eventos  = payload.batch ? payload.data || [] : [payload]
  const mensajes  = []
  const contactos = []
  for (const ev of eventos) {
    const m = ev?.message
    if (!m || m.kapso?.direction !== 'inbound') continue
    const from = m.from || ev.conversation?.phone_number
    if (!from) continue
    const { kapso, ...meta } = m
    mensajes.push({ ...meta, from: String(from).replace(/\D/g, '') })
    contactos.push({ wa_id: String(from).replace(/\D/g, ''), profile: { name: ev.conversation?.contact_name || null } })
  }
  return {
    object: 'whatsapp_business_account',
    entry: [{ changes: [{ field: 'messages', value: { contacts: contactos, messages: mensajes } }] }],
  }
}
