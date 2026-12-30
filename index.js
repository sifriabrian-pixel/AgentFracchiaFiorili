// index.js — Agente WhatsApp Fracchia-Fiorioli Propiedades
// Usa Kapso / Meta Cloud API (webhook HTTP) en lugar de Baileys

import 'dotenv/config'
import http from 'http'
import cron from 'node-cron'

import { askClaude, reloadProperties, FOLLOWUP_MSGS, FOLLOWUP_TEMPLATES } from './src/claude.js'
import { getHistory, addToHistory, getLeadState, updateLeadState, getLeadsPendingFollowup } from './src/memory.js'
import { incrementStat, incrementTipo, getStats, formatStatsHtml, esFueraDeHorario } from './src/stats.js'
import { sendMessage, sendTemplate, markRead, verifySignature, kapsoAMeta } from './src/whatsapp.js'
import { extractUrls, esPortalUrl, scrapearPropiedad } from './src/scraper.js'
import { armarMensaje, crearCola, RESPUESTA_ILEGIBLE } from './src/fotos.js'
import { derivarLead, reintentarAvisos, esDelEquipo, claveEquipo } from './src/derivar.js'

const PORT           = process.env.PORT || 3000
const CLIENTE_NOMBRE = 'Fracchia-Fiorioli Propiedades'
const DELAY_MS       = 2000

const sleep = ms => new Promise(r => setTimeout(r, ms))

function checkEnv() {
  const required = ['ANTHROPIC_API_KEY', 'WHATSAPP_TOKEN', 'WHATSAPP_PHONE_NUMBER_ID', 'WEBHOOK_VERIFY_TOKEN']
  const missing = required.filter(k => !process.env[k])
  if (missing.length) console.warn(`⚠️  Faltan variables de entorno: ${missing.join(', ')}`)
  if (!process.env.KAPSO_WEBHOOK_SECRET && !process.env.WHATSAPP_APP_SECRET)
    console.error('❌ Sin KAPSO_WEBHOOK_SECRET ni WHATSAPP_APP_SECRET: el webhook rechazará todos los mensajes')
}

// Simula tiempo de escritura según longitud de respuesta (1.5s–6s)
const typingDelay = text => sleep(Math.min(1500 + text.length * 25, 6000))

// ─── PROCESAMIENTO DE MENSAJES ─────────────────────────────────────────────

async function enriquecerConPortal(text) {
  const urls = extractUrls(text)
  const portalUrl = urls.find(esPortalUrl)
  if (!portalUrl) return text

  console.log(`🔍 Scrapeando portal: ${portalUrl}`)
  const info = await scrapearPropiedad(portalUrl)

  if (!info || info === '[BLOQUEADO]') {
    return `${text}\n\n[El sistema intentó leer el aviso pero el portal lo bloqueó. Responde indicando que no pudiste verlo y pedí los datos al cliente.]`
  }

  return `${text}\n\n[Datos extraídos automáticamente del aviso:\n${info}]`
}

// Fotos (y textos que llegan pegados a ellas): se leen y se contestan juntas
const colaFotos = crearCola(async (from, partes, profileName) => {
  const { texto, ilegibles, nadaLegible } = await armarMensaje(partes)
  console.log(`🖼️  ${from}: ${partes.filter(p => p.foto).length} foto(s), ${ilegibles} sin poder leer`)
  await handleMessage(from, texto, profileName, { fotoIlegible: ilegibles > 0, respuestaFija: nadaLegible ? RESPUESTA_ILEGIBLE : null })
})

async function handleMessage(from, text, profileName, { fotoIlegible = false, respuestaFija = null } = {}) {
  const history = getHistory(from)
  const state   = getLeadState(from)

  // Si el lead responde después de un seguimiento, cuenta como reactivado y el ciclo arranca de nuevo
  if (state.followup6Sent || state.followup24Sent) incrementStat('leadsReactivados')
  updateLeadState(from, { lastMessageAt: Date.now(), followup6Sent: false, followup24Sent: false })

  // El agente atiende 24/7; solo se cuenta cuántos leads llegan fuera de horario
  if (history.length === 0) {
    incrementStat('leadsAtendidos')
    if (esFueraDeHorario()) incrementStat('fueraDeHorario')
  }

  const textEnriquecido = await enriquecerConPortal(text)
  addToHistory(from, 'user', textEnriquecido)

  try {
    const { text: reply, triggers } = respuestaFija ? { text: respuestaFija, triggers: {} } : await askClaude(getHistory(from))
    addToHistory(from, 'assistant', reply)

    // Pausa proporcional a la longitud de la respuesta (simula escritura)
    await typingDelay(reply)

    if (triggers.fichaEnviada) {
      incrementStat('fichasEnviadas')
      updateLeadState(from, { fichaEnviada: true })
    }
    if (triggers.linkEnviado) {
      incrementStat('linksAgenda')
      updateLeadState(from, { linkEnviado: true })
    }
    if (triggers.agendoConfirmado) {
      incrementStat('agendasConfirmadas')
      updateLeadState(from, { agendoConfirmado: true })
    }

    await sendMessage(from, reply)
    incrementStat('mensajesEnviados')

    // Una foto que no se pudo ver tiene que mirarla una persona
    if (fotoIlegible && !triggers.grupoNotificar) {
      Object.assign(triggers, {
        grupoNotificar: true,
        propiedadInteres: triggers.propiedadInteres || 'Mandó una foto que el asistente no pudo ver',
        resumen: 'Mandó una foto por WhatsApp que el asistente no pudo abrir. Se le pidieron los datos por escrito.',
        proximoPaso: 'Mirar la foto en el chat y escribirle',
      })
    }

    // Aviso al equipo con la ficha del lead (una vez por consulta distinta)
    if (triggers.grupoNotificar) {
      const clave = `${triggers.operacion || ''}|${triggers.propiedadInteres || ''}|${triggers.pideAsesor ? 'asesor' : ''}`
      if (getLeadState(from).notificadoClave !== clave) {
        updateLeadState(from, { grupoNotificado: true, notificadoClave: clave, propiedadInteres: triggers.propiedadInteres })
        await derivarLead({ from, profileName, triggers, resumenFallback: text.slice(0, 200) })
      }
    }
  } catch (err) {
    console.error('❌ Error procesando mensaje:', err.message)
  }
}

// ─── SERVIDOR HTTP ─────────────────────────────────────────────────────────

const server = http.createServer((req, res) => {
  // Verificación inicial del webhook (GET)
  if (req.method === 'GET' && req.url?.startsWith('/webhook')) {
    const url       = new URL(req.url, 'http://localhost')
    const mode      = url.searchParams.get('hub.mode')
    const token     = url.searchParams.get('hub.verify_token')
    const challenge = url.searchParams.get('hub.challenge')
    if (mode === 'subscribe' && token === (process.env.WEBHOOK_VERIFY_TOKEN || 'fracchia2024')) {
      res.writeHead(200)
      res.end(challenge)
      return
    }
    res.writeHead(403)
    res.end('Forbidden')
    return
  }

  // Webhook de mensajes entrantes (POST)
  if (req.method === 'POST' && req.url === '/webhook') {
    let rawBody = ''
    req.on('data', chunk => rawBody += chunk)
    req.on('end', async () => {
      if (!verifySignature(rawBody, req.headers)) {
        console.warn('⚠️  Firma de webhook inválida')
        res.writeHead(401)
        res.end('Unauthorized')
        return
      }
      res.writeHead(200)
      res.end('OK')

      try {
        let payload = JSON.parse(rawBody)
        if (!payload.entry && (payload.message || payload.batch)) {
          payload = kapsoAMeta(payload)
        }
        for (const entry of payload.entry || []) {
          for (const change of entry.changes || []) {
            const value    = change.value || {}
            const perfiles = Object.fromEntries((value.contacts || []).map(c => [c.wa_id, c.profile?.name || null]))
            for (const msg of value.messages || []) {
              if (!msg.from) continue
              const text = msg.type === 'text' ? msg.text?.body
                : msg.type === 'button' ? msg.button?.text
                : msg.type === 'interactive' ? (msg.interactive?.button_reply?.title || msg.interactive?.list_reply?.title)
                : null
              const foto = msg.type === 'image' ? msg.image?.id : null
              if (!text && !foto) continue
              const profileName = perfiles[msg.from] || null
              if (esDelEquipo(msg.from)) {
                // El equipo responde a los avisos: no es un lead. Abre la ventana de 24 h para avisarle sin plantilla.
                updateLeadState(claveEquipo(msg.from), { lastMessageAt: Date.now() })
                console.log(`👥 Mensaje del equipo ignorado (${msg.from})`)
                continue
              }
              console.log(`📩 ${msg.from} (${profileName || 'sin nombre'}): ${foto ? '[foto]' : text.slice(0, 80)}`)
              // Marcar como leído (doble tilde azul)
              if (msg.id) markRead(msg.id).catch(() => {})
              if (foto) colaFotos.agregar(msg.from, { foto, epigrafe: msg.image.caption || '' }, profileName)
              else if (colaFotos.tiene(msg.from)) colaFotos.agregar(msg.from, { texto: text }, profileName)
              else await handleMessage(msg.from, text, profileName)
            }
          }
        }
      } catch (err) {
        console.error('❌ Error en webhook:', err.message)
      }
    })
    return
  }

  // Health check para Railway
  if (req.url === '/health' || req.url === '/') {
    res.writeHead(200, { 'Content-Type': 'text/plain' })
    res.end('ok')
    return
  }

  // Panel de estadísticas
  if (req.url === '/stats') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end(formatStatsHtml(getStats()))
    return
  }

  // Recarga de propiedades
  if (req.url === '/reload-props') {
    reloadProperties()
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end('OK — propiedades recargadas')
    return
  }

  // Estado del agente (antes /qr — ya no se necesita QR)
  if (req.url === '/qr' || req.url === '/status') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>Agente Activo</title>
      <style>body{font-family:sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#128C7E;}
      .box{background:white;padding:40px;border-radius:16px;text-align:center;}h2{color:#075E54;}</style></head>
      <body><div class="box"><h2>✅ WhatsApp Conectado</h2>
      <p>El agente de <strong>${CLIENTE_NOMBRE}</strong> está activo via API oficial.</p>
      <p style="color:#25D366;font-size:22px;">🤖 En línea 24/7</p></div></body></html>`)
    return
  }

  res.writeHead(404)
  res.end('Not Found')
})

// ─── SCHEDULER DE SEGUIMIENTOS ─────────────────────────────────────────────

const VENTANA_24H_MS = 23.5 * 3600 * 1000

async function enviarSeguimiento({ userId, type, lastMessageAt }) {
  const plantilla = FOLLOWUP_TEMPLATES[type]
  // Con la ventana de 24 h abierta sale texto libre (gratis); si no, plantilla aprobada
  if (Date.now() - lastMessageAt < VENTANA_24H_MS) {
    await sendMessage(userId, FOLLOWUP_MSGS[type])
    addToHistory(userId, 'assistant', FOLLOWUP_MSGS[type])
  } else {
    await sendTemplate(userId, plantilla.name, plantilla.language)
    addToHistory(userId, 'assistant', plantilla.text)
  }
}

async function correrSeguimientos() {
  if (esFueraDeHorario()) return
  const pending = getLeadsPendingFollowup()
  if (!pending.length) return
  console.log(`📤 Enviando ${pending.length} seguimientos`)
  for (const item of pending) {
    try {
      await enviarSeguimiento(item)
      updateLeadState(item.userId, item.type === '6h' ? { followup6Sent: true } : { followup6Sent: true, followup24Sent: true })
      incrementStat('seguimientosEnviados')
      await sleep(DELAY_MS)
    } catch (err) {
      console.error(`❌ Error en seguimiento ${item.type} para ${item.userId}:`, err.message)
    }
  }
}

// Cada hora en punto, solo dentro del horario hábil (9 a 19, lun a sáb)
function startAvisosRetry() {
  setInterval(() => reintentarAvisos().catch(err => console.error('❌ Error reintentando avisos:', err.message)), 5 * 60 * 1000).unref()
}

function startFollowupScheduler() {
  cron.schedule('0 9-18 * * 1-6', () => {
    correrSeguimientos().catch(err => console.error('❌ Error en scheduler:', err.message))
  }, { timezone: 'America/Argentina/Buenos_Aires' })
}

// ─── ARRANQUE ──────────────────────────────────────────────────────────────

checkEnv()

server.listen(PORT, () => {
  console.log(`🚀 Agente ${CLIENTE_NOMBRE} activo en puerto ${PORT}`)
  console.log(`📡 Webhook: POST /webhook`)
  console.log(`📊 Stats:   GET  /stats`)
  startFollowupScheduler()
  startAvisosRetry()
  console.log(`⏰ Scheduler de seguimientos activo (6 y 24 h hábiles, revisa cada hora)`)
})

// Railway manda SIGTERM en cada redeploy — cerrar limpio para no perder estado
process.on('SIGTERM', () => {
  console.log('⏹️  SIGTERM recibido — cerrando...')
  server.close(() => {
    console.log('✅ Servidor cerrado')
    process.exit(0)
  })
  setTimeout(() => process.exit(0), 8000).unref()
})
