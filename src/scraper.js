// src/scraper.js — Scraping de portales inmobiliarios
import axios from 'axios'
import * as cheerio from 'cheerio'

const PORTALES = [
  /zonaprop\.com\.ar/,
  /inmuebles\.mercadolibre\.com\.ar/,
  /mercadolibre\.com\.ar/,
  /argenprop\.com/,
  /properati\.com\.ar/,
  /navent\.com/,
  /tokko\.com/,
  /remax\.com\.ar/,
  /laencontre\.com\.ar/,
  /clasificados\.clarin\.com/,
  /roomix\.ai/,
]

const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
  'Accept-Language': 'es-AR,es;q=0.9,en;q=0.8',
  'Accept-Encoding': 'gzip, deflate, br',
  'Cache-Control': 'no-cache',
  'Sec-Fetch-Dest': 'document',
  'Sec-Fetch-Mode': 'navigate',
  'Sec-Fetch-Site': 'none',
  'Upgrade-Insecure-Requests': '1',
}

export function extractUrls(text) {
  return (text.match(/https?:\/\/[^\s\])"]+/g) || [])
}

export function esPortalUrl(url) {
  return PORTALES.some(p => p.test(url))
}

export async function scrapearPropiedad(url) {
  try {
    const { data } = await axios.get(url, {
      headers: HEADERS,
      timeout: 12000,
      maxRedirects: 5,
    })

    const $ = cheerio.load(data)

    // JSON-LD: fuente más rica (muchos portales lo incluyen)
    const jsonLds = $('script[type="application/ld+json"]').map((_, el) => {
      try { return JSON.parse($(el).html()) } catch { return null }
    }).get().filter(Boolean)

    const listing = jsonLds.find(j =>
      ['Apartment', 'House', 'RealEstateListing', 'Product', 'Offer'].includes(j?.['@type'])
    )

    if (listing) {
      const campos = [
        listing.name,
        listing.description,
        listing.price ? `Precio: ${listing.price} ${listing.priceCurrency || ''}` : null,
        listing.address ? `Dirección: ${typeof listing.address === 'string' ? listing.address : listing.address.streetAddress}` : null,
        listing.numberOfRooms ? `Ambientes: ${listing.numberOfRooms}` : null,
        listing.floorSize ? `Superficie: ${listing.floorSize.value} ${listing.floorSize.unitCode || 'm²'}` : null,
      ].filter(Boolean)
      if (campos.length) return campos.join('\n').slice(0, 1200)
    }

    // Open Graph como fallback
    const ogTitle = $('meta[property="og:title"]').attr('content') ||
                    $('meta[name="twitter:title"]').attr('content')
    const ogDesc  = $('meta[property="og:description"]').attr('content') ||
                    $('meta[name="twitter:description"]').attr('content')
    const ogPrice = $('meta[property="product:price:amount"]').attr('content') ||
                    $('meta[name="price"]').attr('content')

    if (ogTitle || ogDesc) {
      return [ogTitle, ogDesc, ogPrice ? `Precio: $${ogPrice}` : null].filter(Boolean).join('\n').slice(0, 1200)
    }

    // ZonaProp: intentar extraer del título de la página
    const title = $('title').text().trim()
    const metaDesc = $('meta[name="description"]').attr('content') || ''
    if (title) return `${title}\n${metaDesc}`.slice(0, 1200)

    return null
  } catch (err) {
    if (err.response?.status === 403 || err.response?.status === 429) {
      return '[BLOQUEADO]'
    }
    console.error('❌ scraper error:', err.message)
    return null
  }
}
