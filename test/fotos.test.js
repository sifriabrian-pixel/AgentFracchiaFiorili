import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'

process.env.SESSION_PATH = fs.mkdtempSync(path.join(os.tmpdir(), 'fracchia-'))
process.env.WHATSAPP_API_BASE = 'https://api.kapso.ai/meta/whatsapp/v24.0'
process.env.WHATSAPP_TOKEN = 'x'
process.env.WHATSAPP_PHONE_NUMBER_ID = '1'
process.env.ANTHROPIC_API_KEY = 'x'
delete process.env.DERIVACION_WHATSAPP

const { armarMensaje, crearCola, leerFoto } = await import('../src/fotos.js')
const espera = ms => new Promise(r => setTimeout(r, ms))
const json = (body, status = 200) => new Response(JSON.stringify(body), { status })

test('la foto entra como texto, con su epígrafe', async () => {
  const { texto, ilegibles } = await armarMensaje([{ foto: 'a', epigrafe: 'esta' }], async () => 'Captura: Rivadavia 581')
  assert.match(texto, /^esta\n\[El cliente mandó una foto\. .*Rivadavia 581\]$/)
  assert.equal(ilegibles, 0)
})

test('foto que no se puede ver: pide los datos y queda marcada', async () => {
  const sola = await armarMensaje([{ foto: 'a' }], async () => null)
  assert.equal(sola.ilegibles, 1)
  assert.equal(sola.nadaLegible, true)
  for (const partes of [[{ foto: 'a', epigrafe: 'esta casa' }], [{ foto: 'a' }, { texto: 'sigue?' }]])
    assert.equal((await armarMensaje(partes, async () => null)).nadaLegible, false)
})

test('fotos y texto seguidos se procesan juntos y en orden; otro lead va aparte', async () => {
  const hechos = []
  const cola = crearCola((from, partes) => { hechos.push([from, partes.map(p => p.foto || p.texto)]) }, 30)
  cola.agregar('1', { foto: 'a' }); cola.agregar('2', { foto: 'z' }); cola.agregar('1', { foto: 'b' })
  assert.ok(cola.tiene('1'))
  cola.agregar('1', { texto: 'sigue?' })
  await espera(80)
  assert.deepEqual(hechos.sort(), [['1', ['a', 'b', 'sigue?']], ['2', ['z']]])
  assert.equal(cola.tiene('1'), false)
})

test('si la descarga falla no rompe', async () => {
  globalThis.fetch = async () => json({}, 404)
  assert.equal(await leerFoto('a'), null)
})

for (const [estado, esperada] of [['PENDING', 'aviso_lead'], ['error', 'aviso_lead'], ['APPROVED', 'lead_asignado']]) {
  test(`avisos con la plantilla nueva en ${estado}: sale ${esperada}`, async () => {
    const enviados = []
    globalThis.fetch = async (url, op) => {
      if (String(url).includes('message_templates')) return estado === 'error' ? json({}, 500) : json({ data: [{ name: 'lead_asignado', language: 'es_AR', status: estado }] })
      enviados.push(JSON.parse(op.body)); return json({ messages: [{ id: '1' }] })
    }
    const { derivarLead } = await import(`../src/derivar.js?${estado}`)
    await derivarLead({ from: '5491100000000', profileName: 'Ana', triggers: { operacion: 'Venta' } })
    assert.deepEqual(enviados.map(e => e.template.name), [esperada, esperada])
    assert.equal(enviados[0].template.components[0].parameters.length, 8)
  })
}

test('el razonamiento y el bloque interno nunca llegan al cliente', async () => {
  const { cleanText } = await import('../src/claude.js')
  assert.equal(cleanText('<reasoning>Need to ask\nmore</reasoning>\n¡Hola!<triggers>{}</triggers>'), '¡Hola!')
  assert.equal(cleanText('<reasoning>Need to include triggers block. Hola'), '')
  assert.equal(cleanText('<thinking>x</thinking>Dale<triggers>{"a"'), 'Dale')
  assert.equal(cleanText('<reply>\nUy\n</reply>'), 'Uy')
  assert.equal(cleanText('Precio: <consultar>'), 'Precio: <consultar>')
})
