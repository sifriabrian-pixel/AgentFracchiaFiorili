// src/claude.js
// Integración con la API de Claude — con prompt caching

import Anthropic from '@anthropic-ai/sdk'
import fs from 'fs'
import path from 'path'
import { buildSystemPrompt, FOLLOWUP_MSGS, FOLLOWUP_TEMPLATES } from '../prompts/fracchia.js'
import { buildSinglePropertyPrompt } from '../prompts/single.js'

export { FOLLOWUP_MSGS, FOLLOWUP_TEMPLATES }

const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY })

function loadProperties() {
  try {
    const filePath = path.resolve('./properties.json')
    const raw = fs.readFileSync(filePath, 'utf8')
    const data = JSON.parse(raw)
    return data.properties || []
  } catch {
    console.warn('⚠️  No se encontró properties.json')
    return []
  }
}

function extractPropertyId(text) {
  const match = text.match(/fracchiapropiedades\.com\.ar\/propiedad\/(\d+)/)
  return match ? match[1] : null
}

function findPropertyById(id, properties) {
  return properties.find(p => p.id === id) || null
}

// Abreviaciones comunes en direcciones argentinas — se expanden antes de comparar
// para que "Av. San Martín" matchee con "Avenida San Martin" y viceversa.
const ABREVIATIONS = [
  [/\bav\.?\b/g, 'avenida'],
  [/\bavda\.?\b/g, 'avenida'],
  [/\bgral\.?\b/g, 'general'],
  [/\bcnel\.?\b/g, 'coronel'],
  [/\btte\.?\b/g, 'teniente'],
  [/\bdr\.?\b/g, 'doctor'],
  [/\bdra\.?\b/g, 'doctora'],
  [/\bing\.?\b/g, 'ingeniero'],
  [/\bpte\.?\b/g, 'presidente'],
  [/\bsgto\.?\b/g, 'sargento'],
  [/\bbv\.?\b/g, 'bulevar'],
]

function normalizeAddress(str) {
  let s = str
    .toLowerCase()
    .normalize('NFD').replace(/[̀-ͯ]/g, '') // sin tildes
    .replace(/[.,]/g, ' ')
  for (const [pattern, full] of ABREVIATIONS) s = s.replace(pattern, full)
  return s.replace(/\s+/g, ' ').trim()
}

// Busca, dentro del texto libre del lead, una propiedad cuya dirección
// (calle + número) aparezca mencionada. Devuelve match solo si es único —
// si hay 0 o varias coincidencias, se descarta (ambiguo) y se usa el flujo normal.
function findPropertyByAddressInText(text, properties) {
  const normText = normalizeAddress(text)
  const matches = []

  for (const p of properties) {
    if (!p.direccion) continue
    const normDireccion = normalizeAddress(p.direccion)
    const m = normDireccion.match(/^(.*?)\s*(\d+)$/)
    if (!m) continue

    const calle = m[1].trim()
    const numero = m[2]
    if (calle.length < 3) continue // evitar direcciones demasiado cortas/ambiguas

    const numeroRegex = new RegExp(`\\b${numero}\\b`)
    if (normText.includes(calle) && numeroRegex.test(normText)) {
      matches.push(p)
    }
  }

  return matches.length === 1 ? matches[0] : null
}

function parseTriggers(text) {
  const defaults = {
    fichaEnviada:     false,
    linkEnviado:      false,
    agendoConfirmado: false,
    grupoNotificar:   false,
    propiedadInteres: null,
  }
  try {
    const match = sinRazonamiento(text).match(/<triggers>([\s\S]*?)<\/triggers>/)
    if (!match) return defaults
    return { ...defaults, ...JSON.parse(match[1]) }
  } catch (err) {
    console.warn('⚠️  Bloque de triggers ilegible:', err.message)
    return defaults
  }
}

// A veces el modelo escribe su razonamiento como texto. Si no lo cerró, se descarta todo lo que sigue
const sinRazonamiento = text => text.replace(/<(reasoning|thinking|analysis)\b[^>]*>[\s\S]*?(<\/\1>|$)/gi, '')

// El bloque interno nunca puede llegar al cliente, tampoco si la respuesta vino cortada y no se cerró
export function cleanText(text) {
  return sinRazonamiento(text).replace(/<triggers\b[\s\S]*?(<\/triggers>|$)/g, '').replace(/<\/?tri?g?g?e?r?s?$/, '').replace(/<\/?(reply|response|answer|message)>/gi, '').trim()
}

function getEnvVars() {
  return {
    CALENDLY_LINK:           process.env.CALENDLY_LINK           || '[PENDIENTE]',
    WHATSAPP_ASESOR_VENTA:   process.env.WHATSAPP_ASESOR_VENTA   || '5491156396534',
    WHATSAPP_ASESOR_ALQUILER: process.env.WHATSAPP_ASESOR_ALQUILER || '5491167012528',
    WHATSAPP_CONSULTAS:      process.env.WHATSAPP_CONSULTAS      || '[PENDIENTE]',
  }
}

let cachedProperties = null

export async function askClaude(history, esReintento = false) {
  if (!cachedProperties) cachedProperties = loadProperties()

  const lastUserMsg = [...history].reverse().find(m => m.role === 'user')
  const propId = lastUserMsg ? extractPropertyId(lastUserMsg.content) : null
  let matchedProperty = propId ? findPropertyById(propId, cachedProperties) : null
  let matchedBy = matchedProperty ? 'ID' : null

  // Fallback: cuando no hay ID (ej. el lead confirmó la dirección a mano tras
  // un link externo que no pudimos leer), buscamos por dirección en el texto.
  if (!matchedProperty && lastUserMsg) {
    matchedProperty = findPropertyByAddressInText(lastUserMsg.content, cachedProperties)
    if (matchedProperty) matchedBy = 'dirección'
  }

  let systemPrompt
  if (matchedProperty) {
    console.log(`🎯 Propiedad encontrada por ${matchedBy}: ${matchedProperty.titulo}`)
    systemPrompt = buildSinglePropertyPrompt(matchedProperty, getEnvVars())
  } else {
    systemPrompt = buildSystemPrompt(cachedProperties, getEnvVars())
  }

  const MAX_RETRIES = 2
  const RETRY_DELAY_MS = 1500
  let response
  for (let attempt = 1; attempt <= MAX_RETRIES + 1; attempt++) {
    try {
      response = await client.messages.create({
        model:      'claude-sonnet-5-5',
        // Incluye el razonamiento del modelo además de la respuesta: con 1024 se cortaba
        max_tokens: 4000,
        // Prompt caching — el system prompt se cachea y se cobra 90% menos en llamadas repetidas
        system: [
          {
            type: 'text',
            text: systemPrompt,
            cache_control: { type: 'ephemeral' }
          }
        ],
        messages: history,
      })
      break // éxito — salir del loop
    } catch (err) {
      const isNetworkError = err.code === 'ERR_STREAM_PREMATURE_CLOSE' || err.name === 'FetchError'
      if (isNetworkError && attempt <= MAX_RETRIES) {
        console.warn(`⚠️  Anthropic API error de red (intento ${attempt}/${MAX_RETRIES + 1}), reintentando en ${RETRY_DELAY_MS}ms...`)
        await new Promise(r => setTimeout(r, RETRY_DELAY_MS))
      } else {
        throw err // error no recuperable o agotamos reintentos
      }
    }
  }

  const textBlock = response.content.find(b => b.type === 'text')
  const rawText = textBlock?.text || ''
  if (response.stop_reason === 'max_tokens') console.warn('⚠️  Respuesta cortada por max_tokens')
  if (!/\p{L}/u.test(cleanText(rawText)) && !esReintento) {
    console.warn('⚠️  Respuesta sin texto para el cliente, se pide de nuevo')
    return askClaude(history, true)
  }
  const triggers = parseTriggers(rawText)
  const limpio   = cleanText(rawText)
  const text     = (/\p{L}/u.test(limpio) && limpio) || 'Disculpá, tuve un problema técnico. Intentá de nuevo 🙏'

  // Log de uso de cache
  const usage = response.usage
  if (usage?.cache_read_input_tokens > 0) {
    console.log(`💾 Cache hit: ${usage.cache_read_input_tokens} tokens desde cache`)
  }

  return { text, triggers }
}

export function reloadProperties() {
  cachedProperties = loadProperties()
  console.log(`🔄 Propiedades recargadas: ${cachedProperties.length}`)
}
