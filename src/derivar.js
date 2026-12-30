// src/derivar.js — Aviso de leads al equipo (Elías) con ficha y contexto
import crypto from 'crypto'
import { sendMessage, sendTemplate, estadoPlantilla } from './whatsapp.js'
import { addNotice, getNotices, removeNotice, bumpNotice, getLeadState } from './memory.js'

// Meta cobra y limita aviso_lead como marketing (a Elías le rebotaba con 131049). lead_asignado es
// la misma ficha como aviso de servicio: se usa sola apenas Meta la aprueba.
const PLANTILLA       = { name: 'aviso_lead', language: 'es_AR' }
const PLANTILLA_NUEVA = { name: 'lead_asignado', language: 'es_AR' }
const WABA_ID         = process.env.WHATSAPP_BUSINESS_ACCOUNT_ID || '1808361589846956'
const REVISAR_CADA_MS = 10 * 60 * 1000
const VENTANA_MS  = 23.5 * 3600 * 1000
const VIGENCIA_MS = 48 * 3600 * 1000

// Elías y Ezequiel; se pueden cambiar con DERIVACION_WHATSAPP (números separados por coma)
const ultimos10 = n => String(n).replace(/\D/g, '').slice(-10)
export const destinatarios = () => (process.env.DERIVACION_WHATSAPP || '5491124602096,5491156396534').split(',').map(n => n.trim()).filter(Boolean)
export const esDelEquipo   = from => destinatarios().some(n => ultimos10(n) === ultimos10(from))
export const claveEquipo   = from => `equipo:${ultimos10(from)}`

// Meta no admite saltos de línea ni más de 4 espacios seguidos dentro de una variable
const limpiar = (v, max = 300) => String(v ?? '').replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max) || '—'

function cuerpo(p) {
  return `Hola, te escribe el asistente virtual de Fracchia-Fiorioli con un lead para vos: ${p[0]}\nNombre: ${p[1]}\nTeléfono: ${p[2]}\nPropiedad: ${p[3]}\nConsulta: ${p[4]}\nResumen: ${p[5]}\nLink de calendario: ${p[6]}\nPróximo paso: ${p[7]}\nPodés escribirle directo desde su número.`
}

function tipoDeConsulta(t) {
  if (/^direcci[oó]n no encontrada/i.test(t.propiedadInteres || '')) return { etiqueta: 'Revisar dirección', agenda: false, paso: 'Revisar si la propiedad sigue disponible y escribirle' }
  switch (t.operacion) {
    case 'Alquiler':       return { etiqueta: 'Alquiler',            agenda: true,  paso: 'Escribirle para coordinar la visita' }
    case 'Venta':          return { etiqueta: 'Venta',               agenda: true,  paso: 'Escribirle para coordinar la visita' }
    case 'Tasación':       return { etiqueta: 'Tasación',            agenda: false, paso: 'Contactar al propietario para coordinar la tasación' }
    case 'AlquilerActivo': return { etiqueta: 'Reclamo de inquilino', agenda: false, paso: 'Contactar al inquilino y resolver el reclamo' }
    default:               return { etiqueta: 'Consulta',            agenda: true,  paso: 'Escribirle para avanzar con la consulta' }
  }
}

function estadoAgenda(tipo, state) {
  if (!tipo.agenda) return 'No corresponde'
  if (state.agendoConfirmado) return 'Enviado, el lead confirmó que agendó'
  if (state.linkEnviado) return 'Enviado, todavía no confirmó la fecha'
  return 'Todavía no se le mandó'
}

export function armarParametros({ from, profileName, triggers, resumenFallback }) {
  const state = getLeadState(from)
  const tipo  = tipoDeConsulta(triggers)
  const titulo = triggers.pideAsesor
    ? `NUEVO LEAD · PIDE ASESOR · ${tipo.etiqueta.toUpperCase()}`
    : tipo.etiqueta === 'Reclamo de inquilino'
      ? 'AVISO · RECLAMO DE INQUILINO'
      : `NUEVO LEAD · ${tipo.etiqueta.toUpperCase()}`
  return [
    titulo,
    triggers.nombre || profileName || 'No informado',
    `+${String(from).replace(/\D/g, '')}`,
    triggers.propiedadInteres || 'Sin propiedad puntual',
    tipo.etiqueta,
    triggers.resumen || resumenFallback || 'Sin resumen',
    estadoAgenda(tipo, { ...state, linkEnviado: state.linkEnviado || triggers.linkEnviado, agendoConfirmado: state.agendoConfirmado || triggers.agendoConfirmado }),
    triggers.proximoPaso || (triggers.pideAsesor ? 'Escribirle ya: pidió hablar con un asesor' : tipo.paso),
  ].map(v => limpiar(v))
}

let nueva = { aprobada: false, vista: 0 }
async function plantillaVigente() {
  if (Date.now() - nueva.vista > REVISAR_CADA_MS) {
    try {
      nueva = { aprobada: await estadoPlantilla(WABA_ID, PLANTILLA_NUEVA.name, PLANTILLA_NUEVA.language) === 'APPROVED', vista: Date.now() }
    } catch (err) {
      console.warn('⚠️  No se pudo consultar la plantilla nueva:', err.message)
    }
  }
  return nueva.aprobada ? PLANTILLA_NUEVA : PLANTILLA
}

async function enviar(notice) {
  const equipo = getLeadState(claveEquipo(notice.to))
  // Si el equipo escribió a la línea hace menos de 24 h, el texto libre no se cobra
  if (equipo.lastMessageAt && Date.now() - equipo.lastMessageAt < VENTANA_MS) {
    await sendMessage(notice.to, cuerpo(notice.params))
  } else {
    const plantilla = await plantillaVigente()
    await sendTemplate(notice.to, plantilla.name, plantilla.language, notice.params)
  }
}

export async function derivarLead(datos) {
  const params = armarParametros(datos)
  // Un aviso por persona: si falla uno no afecta al otro y cada uno se reintenta por separado
  for (const to of destinatarios()) {
    const notice = { id: crypto.randomUUID(), to, params, createdAt: Date.now(), attempts: 0 }
    try {
      await enviar(notice)
      console.log(`📨 Derivación enviada a ${to}: ${params[0]} — ${params[1]}`)
    } catch (err) {
      console.error(`❌ Derivación a ${to} no enviada (se reintenta): ${err.message.slice(0, 200)}`)
      addNotice(notice)
    }
  }
}

// Reintenta los avisos que no salieron (p. ej. plantilla todavía sin aprobar)
export async function reintentarAvisos() {
  for (const notice of [...getNotices()]) {
    if (Date.now() - notice.createdAt > VIGENCIA_MS) {
      console.error(`❌ Derivación descartada tras 48 h sin poder enviarse: ${notice.params[0]} — ${notice.params[1]} ${notice.params[2]}`)
      removeNotice(notice.id)
      continue
    }
    try {
      await enviar(notice)
      removeNotice(notice.id)
      console.log(`📨 Derivación pendiente enviada: ${notice.params[1]}`)
    } catch (err) {
      bumpNotice(notice.id)
    }
  }
}
