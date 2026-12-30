// scraper.js — Puppeteer con scroll optimizado para fracchiapropiedades.com.ar

import puppeteer from 'puppeteer'
import fs from 'fs'

const BASE_URL = 'https://www.fracchiapropiedades.com.ar'
const sleep = (ms) => new Promise(r => setTimeout(r, ms))

// La web bloquea por un rato si recibe muchos pedidos seguidos: ahí se corta, sin insistir
class Bloqueo extends Error {
  constructor(status) { super(`La web bloqueó el acceso (HTTP ${status}). Probar de nuevo en una hora.`) }
}

async function fetchIdsFromSection(page, url) {
  console.log(`\n📋 Cargando: ${url}`)
  const res = await page.goto(url, { waitUntil: 'networkidle2', timeout: 30000 })
  if (res && [403, 429].includes(res.status())) throw new Bloqueo(res.status())
  await sleep(2000)

  const ids = new Set()
  let stable = 0

  for (let i = 0; i < 30; i++) {
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight))
    await sleep(3500)

    const currentIds = await page.evaluate(() =>
      [...new Set([...document.querySelectorAll('a[href*="/propiedad/"]')].map(e => {
        const m = e.href.match(/\/propiedad\/(\d+)/)
        return m ? m[1] : null
      }).filter(Boolean))]
    )

    const prevSize = ids.size
    currentIds.forEach(id => ids.add(id))
    console.log(`  Scroll ${i + 1}: ${ids.size} propiedades`)

    if (ids.size === prevSize) {
      stable++
      if (stable >= 3) {
        console.log(`  ✅ Estabilizado en ${ids.size} propiedades`)
        break
      }
    } else {
      stable = 0
    }
  }

  return [...ids]
}

async function fetchProperty(page, id) {
  try {
    const url = `${BASE_URL}/propiedad/${id}`
    const res = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20000 })
    if (res && [403, 429].includes(res.status())) throw new Bloqueo(res.status())
    await sleep(800)

    const data = await page.evaluate(() => {
      const titulo = document.title.replace(' - Fracchia - Fiorioli Propiedades', '').trim()

      let precio = null
      document.querySelectorAll('*').forEach(el => {
        if (precio) return
        const t = el.childNodes.length === 1 ? el.innerText?.trim() : null
        if (t && (t.includes('USD') || t.match(/^\$\s*[\d.]+/)) && t.length < 25) precio = t
      })

      let operacion = null
      document.querySelectorAll('*').forEach(el => {
        if (operacion) return
        const t = el.innerText?.trim()
        if (t === 'Venta' || t === 'Alquiler') operacion = t
      })

      const tipos = ['Departamentos','Casas','Lotes / Terrenos','Dúplex/Tríplex','PH','Locales','Cocheras','Campos']
      let tipo = null
      document.querySelectorAll('*').forEach(el => {
        if (tipo) return
        const t = el.innerText?.trim()
        if (tipos.includes(t)) tipo = t
      })

      // Extraer dirección junto al ícono de location
      // Formato en la web: "Calle 123 - Localidad"
      //
      // FIX: querySelectorAll('img[src*="icon_location"]') sin acotar busca en
      // TODO el documento — incluye el ícono del header de la ficha (correcto)
      // y el ícono del footer de sucursal ("Yrigoyen 221, Monte Grande...").
      // El for...of rompía en el primer match válido por orden de DOM, no por
      // relevancia, mezclando la dirección de otra fuente con la propiedad actual.
      //
      // Solución: excluir explícitamente el <footer> y cualquier contenedor de
      // "Propiedades Relacionadas" antes de aceptar un match.
      let direccion = null
      let zona = null

      const footer = document.querySelector('footer')
      const relacionadasHeading = [...document.querySelectorAll('h2,h3,h4,div,section')].find(el => {
        const t = el.innerText?.trim().toLowerCase()
        return t === 'propiedades relacionadas' || t === 'datos propiedades relacionadas'
      })
      // Si encontramos el heading de relacionadas, todo lo que esté después
      // de él en el documento (mismo padre o hermano siguiente) se excluye.
      const relacionadasContainer = relacionadasHeading?.closest('section, div[class*="relacionad"]') || relacionadasHeading

      const isInsideExcluded = (node) => {
        if (footer && footer.contains(node)) return true
        if (relacionadasContainer && relacionadasContainer.contains(node)) return true
        return false
      }

      const locationImgs = document.querySelectorAll('img[src*="icon_location"]')
      for (const img of locationImgs) {
        if (isInsideExcluded(img)) continue  // saltear footer / relacionadas

        const parent = img.parentElement
        const t = parent?.innerText?.trim().replace(/\s+/g, ' ')
        // Validar que tenga formato de dirección: texto + número (no características)
        if (t && t.length > 3 && t.length < 100 && !t.includes('\n') && t.match(/\d/)) {
          const parts = t.split(' - ')
          if (parts.length >= 2) {
            direccion = parts[0].trim()
            zona = parts[parts.length - 1].trim()
          } else if (t.match(/[A-Za-z].*\d/)) {
            direccion = t
          }
          if (direccion) break
        }
      }

      const getNum = (kw) => {
        let val = null
        document.querySelectorAll('*').forEach(el => {
          if (val) return
          const t = el.innerText?.trim()?.toLowerCase()
          if (t?.includes(kw) && t.length < 50) {
            const m = t.match(/(\d+)/); if (m) val = m[1]
          }
        })
        return val
      }

      const comodidades = []
      const bodyText = document.body.innerText.toLowerCase()

      const financiacion = []
      // Chequear hipotecario primero (más específico) antes que el genérico
      if (bodyText.includes('apto crédito hipotecario') || bodyText.includes('apto credito hipotecario')) {
        financiacion.push('Apto Crédito Hipotecario')
      } else if (bodyText.includes('apto crédito') || bodyText.includes('apto credito')) {
        financiacion.push('Apto Crédito')
      }
      if (bodyText.includes('anticipo y cuotas')) financiacion.push('Anticipo y cuotas')
      if (bodyText.includes('acepta permuta')) financiacion.push('Acepta permuta')

      let descripcion = ''
      document.querySelectorAll('p').forEach(el => {
        const t = el.innerText?.trim().replace(/\s+/g, ' ')
        if (t?.length > descripcion.length && t.length > 80) descripcion = t
      })

      return { titulo, precio, operacion, tipo, direccion, zona,
        ambientes: getNum('ambiente'), dormitorios: getNum('dormitorio'),
        banos: getNum('baño'), supCubierta: getNum('cubierta'), supTotal: getNum('total'),
        comodidades, financiacion, descripcion: descripcion.substring(0, 1000) }
    })

    return { id, url, ...data,
      supCubierta: data.supCubierta ? `${data.supCubierta}m²` : null,
      supTotal:    data.supTotal    ? `${data.supTotal}m²`    : null,
      scrapedAt: new Date().toISOString() }
  } catch (e) {
    if (e instanceof Bloqueo) throw e
    return null
  }
}

async function main() {
  console.log('🚀 Scraper — Fracchia-Fiorioli Propiedades\n')

  const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox','--disable-setuid-sandbox'] })
  const page = await browser.newPage()
  await page.setViewport({ width: 1280, height: 900 })

  // Recolectar IDs de venta y alquiler
  const ventaIds  = await fetchIdsFromSection(page, `${BASE_URL}/propiedades/venta`)
  const alqIds    = await fetchIdsFromSection(page, `${BASE_URL}/propiedades/alquiler`)

  const allIds = [...new Set([...ventaIds, ...alqIds])]
  console.log(`\n✅ Total IDs únicos: ${allIds.length}\n`)

  console.log('🔍 Scrapeando fichas...\n')
  const properties = []
  let ok = 0, errors = 0

  for (let i = 0; i < allIds.length; i++) {
    process.stdout.write(`  [${i+1}/${allIds.length}] ${allIds[i]}... `)
    const prop = await fetchProperty(page, allIds[i])
    if (prop?.titulo) {
      properties.push(prop)
      ok++
      console.log(`✅ ${prop.titulo.substring(0, 55)}`)
    } else {
      errors++
      console.log('⚠️  sin datos')
    }
    await sleep(3000) // ritmo suave para que la web no bloquee
  }

  // En Windows el cierre a veces falla por un archivo temporal; no invalida los datos
  await browser.close().catch(e => console.warn(`⚠️  No se pudo cerrar el navegador: ${e.message}`))

  // Si la web falla o cambia, no pisar la base buena con una vacía o incompleta
  const anterior = fs.existsSync('./properties.json')
    ? JSON.parse(fs.readFileSync('./properties.json', 'utf8')).properties?.length || 0
    : 0
  if (properties.length === 0 || properties.length < anterior * 0.7) {
    throw new Error(`Solo se leyeron ${properties.length} propiedades (antes había ${anterior}). No se guarda nada.`)
  }

  fs.writeFileSync('./properties.json', JSON.stringify({
    lastUpdated: new Date().toISOString(),
    total: properties.length,
    properties
  }, null, 2), 'utf8')

  console.log(`\n✅ Listo: ${ok} propiedades guardadas, ${errors} errores`)
  console.log('📄 Archivo: properties.json')
}

// Salir con error para que GitHub avise cuando la actualización falla
main().catch(err => { console.error(err); process.exit(1) })
