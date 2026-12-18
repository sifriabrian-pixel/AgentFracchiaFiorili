// memory.js
// Gestión de historial de conversación y estado de cada lead
// Persiste en disco para sobrevivir reinicios de Railway

import fs from 'fs'
import path from 'path'
import { horasHabilesEntre } from './stats.js'

const DATA_DIR  = process.env.SESSION_PATH || path.join(process.cwd(), 'sessions')
const MEM_FILE  = path.join(DATA_DIR, 'fracchia-memory.json')

const conversations = new Map() // jid -> [{role, content}]
const leadStates    = new Map() // jid -> { ...estado }
let   notices       = []        // avisos al equipo pendientes de envío

const MAX_HISTORY = 6 // mensajes máximos por conversación

// ─── PERSISTENCIA ──────────────────────────────────────────────────────────

function ensureDir() {
  try { fs.mkdirSync(DATA_DIR, { recursive: true }) } catch {}
}

function loadFromDisk() {
  try {
    const raw = fs.readFileSync(MEM_FILE, 'utf8')
    const data = JSON.parse(raw)
    for (const [k, v] of Object.entries(data.conversations || {})) conversations.set(k, v)
    for (const [k, v] of Object.entries(data.leadStates    || {})) leadStates.set(k, v)
    notices = data.notices || []
    console.log(`💾 Memoria cargada: ${conversations.size} conversaciones, ${leadStates.size} leads`)
  } catch {
    // Primera vez o archivo corrupto — arranca vacío
  }
}

let saveTimer = null
function scheduleSave() {
  if (saveTimer) return
  saveTimer = setTimeout(() => {
    saveTimer = null
    saveToDisk()
  }, 2000)
}

function saveToDisk() {
  ensureDir()
  const data = {
    conversations: Object.fromEntries(conversations),
    leadStates:    Object.fromEntries(leadStates),
    notices,
  }
  try {
    fs.writeFileSync(MEM_FILE, JSON.stringify(data), 'utf8')
  } catch (err) {
    console.warn('⚠️  No se pudo guardar la memoria:', err.message)
  }
}

// Cargar al arrancar
ensureDir()
loadFromDisk()

// ─── HISTORIAL ─────────────────────────────────────────────────────────────

export function getHistory(jid) {
  return conversations.get(jid) || []
}

export function addToHistory(jid, role, content) {
  const history = conversations.get(jid) || []
  history.push({ role, content })
  // Mantener solo los últimos N mensajes para no sobrecargar el contexto
  if (history.length > MAX_HISTORY) history.splice(0, history.length - MAX_HISTORY)
  conversations.set(jid, history)
  scheduleSave()
}

// ─── ESTADO DEL LEAD ───────────────────────────────────────────────────────

const DEFAULT_STATE = {
  // Timestamps
  firstContactAt:     null,
  lastMessageAt:      null,

  // Tracking de flujo
  fichaEnviada:       false,   // Ya recibió la ficha de la propiedad
  linkEnviado:        false,   // Ya recibió el link de Calendly
  agendoConfirmado:   false,   // Confirmó que agendó

  // Seguimientos
  followup6Sent:      false,   // Seguimiento a las 6 h hábiles
  followup24Sent:     false,   // Seguimiento a las 24 h hábiles

  // Notificación interna
  grupoNotificado:    false,

  // Propiedad de interés (para la notificación al grupo)
  propiedadInteres:   null,
}

export function leadExists(jid) {
  return leadStates.has(jid)
}

export function getLeadState(jid) {
  if (!leadStates.has(jid)) {
    leadStates.set(jid, {
      ...DEFAULT_STATE,
      firstContactAt: Date.now()
    })
  }
  return leadStates.get(jid)
}

export function updateLeadState(jid, updates) {
  const current = getLeadState(jid)
  leadStates.set(jid, { ...current, ...updates })
  scheduleSave()
}

// ─── AVISOS AL EQUIPO ──────────────────────────────────────────────────────

export function addNotice(notice) {
  notices.push(notice)
  scheduleSave()
}

export function getNotices() {
  return notices
}

export function removeNotice(id) {
  notices = notices.filter(n => n.id !== id)
  scheduleSave()
}

export function bumpNotice(id) {
  const n = notices.find(x => x.id === id)
  if (n) n.attempts = (n.attempts || 0) + 1
  scheduleSave()
}

// ─── SEGUIMIENTOS PENDIENTES ───────────────────────────────────────────────

// Seguimiento 1 a las 6 h hábiles y seguimiento 2 a las 24 h hábiles, contadas desde el último
// mensaje del lead. Solo para leads que recibieron ficha o link y no confirmaron la agenda.
// Cuando el lead vuelve a escribir, index.js reinicia los flags.
export function getLeadsPendingFollowup() {
  const now = Date.now()
  const pending = []

  for (const [userId, state] of leadStates.entries()) {
    if (!state.fichaEnviada && !state.linkEnviado) continue
    if (state.agendoConfirmado) continue
    if (!state.lastMessageAt) continue

    const horas = horasHabilesEntre(state.lastMessageAt, now)

    if (horas >= 24 && !state.followup24Sent) {
      pending.push({ userId, type: '24h', lastMessageAt: state.lastMessageAt })
    } else if (horas >= 6 && horas < 24 && !state.followup6Sent) {
      pending.push({ userId, type: '6h', lastMessageAt: state.lastMessageAt })
    }
  }

  return pending
}
