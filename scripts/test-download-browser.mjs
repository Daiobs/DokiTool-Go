// Real Chromium, two loopback origins, production download worker. Node 22.15+.
// 1. node scripts/test-download-browser.mjs serve <empty-run-dir>
// 2. Start a separate Chromium: --headless=new --remote-debugging-port=0
//    --user-data-dir=<new-test-profile>. Never reuse a personal profile.
// 3. Build frontend/dist for the full check (individual cases only need the Worker).
// 4. node scripts/test-download-browser.mjs check <run-dir> <new-test-profile>
// Optional trailing case name runs a single fixture for regression diagnosis.
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { crc32, deflateSync, gzipSync } from 'node:zlib'
import { connect, until } from './download-browser-session.mjs'

const [command, directory, profile, only] = process.argv.slice(2)
const workerRoot = new URL('../frontend/public/downloads/', import.meta.url)
const fixtures = new URL('../frontend/tests/fixtures/download/', import.meta.url)
const runDir = path.resolve(directory)
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

// A real PNG with uncompressed scanlines makes encoded and decoded lengths
// very different. The MOV and MP4 fixtures each contain one 16x16 blue frame.
function pngChunk(name, data) {
  const payload = Buffer.concat([Buffer.from(name), data])
  const chunk = Buffer.alloc(payload.length + 8)
  chunk.writeUInt32BE(data.length)
  payload.copy(chunk, 4)
  chunk.writeUInt32BE(crc32(payload), payload.length + 4)
  return chunk
}
const ihdr = Buffer.from('00000100000001000802000000', 'hex')
const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), pngChunk('IHDR', ihdr),
  pngChunk('IDAT', deflateSync(Buffer.alloc(256 * (1 + 256 * 3)), { level: 0 })), pngChunk('IEND', Buffer.alloc(0))])
const media = { png, mov: await readFile(new URL('one-frame.mov', fixtures)), mp4: await readFile(new URL('one-frame.mp4', fixtures)), jpg: await readFile(new URL('sample.jpg', fixtures)) }

function buildSyntheticJpeg(seed, targetBytes = 202_546) {
  const base = media.jpg
  assert.equal(base[0], 0xff)
  assert.equal(base[1], 0xd8)
  const extraNeeded = Math.max(0, targetBytes - base.length)
  const segments = []
  let remaining = extraNeeded
  let segIdx = 0
  while (remaining >= 4) {
    const segTotal = Math.min(remaining, 65_535)
    const payloadLen = segTotal - 4
    const seg = Buffer.alloc(segTotal)
    seg[0] = 0xff
    seg[1] = 0xfe
    seg.writeUInt16BE(payloadLen + 2, 2)
    seg.fill((seed * 31 + segIdx * 17 + 0x41) & 0xff, 4)
    segments.push(seg)
    remaining -= segTotal
    segIdx++
  }
  return Buffer.concat([base.subarray(0, 2), ...segments, base.subarray(2)])
}
const cases = [
  { name: 'gzip-hidden', gzip: true },
  { name: 'gzip-visible', gzip: true, expose: true },
  { name: 'identity-visible', identity: true, expose: true, known: true },
  { name: 'plain-cors' },
  { name: 'plain-basic', sameOrigin: true, known: true },
  { name: 'chunked', chunked: true },
  { name: 'truncated', broken: true, status: 'failed' },
  { name: 'overlong', sizeAdjustment: -1, chunked: true, status: 'failed' },
  { name: 'short-at-eof', sizeAdjustment: 1, chunked: true, status: 'failed' },
  { name: 'cancel', slow: true, status: 'cancelled' },
  { name: 'mov-conflict', file: 'mov', declared: 'video/mp4', format: 'video/quicktime' },
  { name: 'mp4-conflict', file: 'mp4', declared: 'video/quicktime', format: 'video/mp4' },
  { name: 'png-conflict', declared: 'image/jpeg', format: 'image/png' },
  { name: 'mov-no-mime', file: 'mov', declared: null, format: 'video/quicktime' },
  { name: 'media-family-conflict', file: 'mov', declared: 'image/jpeg', format: 'video/quicktime', status: 'failed' },
  { name: 'mime-fallback', file: 'mp4', declared: 'video/mp4', inputExt: 'mov' },
  { name: 'unsafe-no-mime', declared: null, inputExt: 'exe', outputExt: 'bin' },
]
const mimeFor = type => ({ png: 'image/png', mov: 'video/quicktime', mp4: 'video/mp4' })[type]
function specimen(test) {
  const file = test.file || 'png'
  const body = media[file]
  const wire = test.gzip ? gzipSync(body) : body
  const headers = { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' }
  const declared = test.declared === undefined ? mimeFor(file) : test.declared
  if (declared) headers['Content-Type'] = declared
  if (!test.chunked) headers['Content-Length'] = String(wire.length)
  if (test.gzip || test.identity) headers['Content-Encoding'] = test.gzip ? 'gzip' : 'identity'
  if (test.expose) headers['Access-Control-Expose-Headers'] = 'Content-Encoding'
  return { file, body, wire, headers }
}

async function serve() {
  await mkdir(runDir, { recursive: true })
  const listen = async handler => {
    const server = createServer(handler)
    await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
    return 'http://127.0.0.1:' + server.address().port
  }
  function sendMedia(req, res) {
    const test = command === 'serve-ui' && req.url === '/fixture/claim-video'
      ? {name:'claim-video', file:'mp4', slow:true}
      : cases.find(test => req.url === '/fixture/' + test.name)
    if (!test) { res.writeHead(404).end(); return }
    const { wire, headers } = specimen(test)
    res.writeHead(200, headers)
    if (test.broken || test.slow || test.sizeAdjustment === -1) {
      const first = Math.min(4096, Math.ceil(wire.length / 2))
      res.write(wire.subarray(0, first))
      const end = setTimeout(() => test.broken ? res.destroy() : res.end(wire.subarray(first)), test.slow ? 6000 : 250)
      res.on('close', () => clearTimeout(end))
    } else if (test.chunked) {
      res.write(wire.subarray(0, 4096))
      res.end(wire.subarray(4096))
    } else res.end(wire)
  }
  const cdn = await listen(sendMedia)
  const app = await listen(async (req, res) => {
    if (command === 'serve-ui') {
      const pathname = new URL(req.url, 'http://localhost').pathname;
      if (pathname === '/api/parse') {
        const mediaUrl = cdn + '/fixture/claim-video';
        const item = { id: 'video', type: 'video', variants: [{ id: 'mp4', metadata: { extension: 'mp4', mime_type: 'video/mp4', evidence: 'upstream' }, delivery: { kind: 'file', sources: [{ url: mediaUrl, size_bytes: media.mp4.length }] } }], default: { variant_id: 'mp4', url: mediaUrl } };
        return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ schema_version: '1.0', code: 'OK', data: { platform: 'douyin', title: 'Local claim check', items: [item] } }));
      }
      if (pathname === '/api/platforms') return res.writeHead(200, { 'Content-Type': 'application/json' })
        .end(await readFile(new URL('../frontend/src/generated/platform-catalog.json', import.meta.url)));
      const root = path.resolve(profile);
      const file = path.resolve(root, '.' + (pathname === '/' ? '/index.html' : pathname));
      if (!file.startsWith(root + path.sep)) return res.writeHead(404).end();
      const type = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' }[path.extname(file)] || 'application/octet-stream';
      try { const body = await readFile(file); return res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' }).end(body) }
      catch (error) { if (error.code === 'ENOENT') return res.writeHead(404).end(); throw error }
    }
    if (req.url?.startsWith('/fixture/')) return sendMedia(req, res)
    if (req.url === '/downloads/check') return res.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html><title>Download test</title>')
    if (/^\/downloads\/[a-z][a-z-]*\.js$/.test(req.url)) {
      const source = await readFile(new URL(path.basename(req.url), workerRoot))
      return res.writeHead(200, { 'Content-Type': 'text/javascript', 'Cache-Control': 'no-store' }).end(source)
    }
    res.writeHead(404).end()
  })
  await writeFile(path.join(runDir, 'servers.json'), JSON.stringify({ app, cdn, ...(command === 'serve-ui' ? { claimFixture: { mime:'video/mp4', bytes: media.mp4.length, sha256: sha256(media.mp4) } } : {}) }))
  console.log('Loopback fixtures ready', app, cdn)
}

// Observe the native response at the SW fetch boundary and the synthetic
// attachment headers. Do not substitute a Response, read the stream, or
// change any request, header, chunk or Content-Disposition.
function observe() {
  self.observations = {}
  const originalFetch = self.fetch
  self.fetch = async function (...args) {
    const response = await originalFetch.apply(this, args)
    self.observations.source = { type: response.type, status: response.status, headers: Object.fromEntries(response.headers) }
    return response
  }
  const respondWith = FetchEvent.prototype.respondWith
  FetchEvent.prototype.respondWith = function (promise) {
    Promise.resolve(promise).then(response => { self.observations.attachment = Object.fromEntries(response.headers) })
    return respondWith.call(this, promise)
  }
}
function client() {
  window.rpc = data => new Promise(resolve => {
    const channel = new MessageChannel()
    channel.port1.onmessage = message => { channel.port1.close(); resolve(message.data) }
    navigator.serviceWorker.controller.postMessage({ protocol: 1, ...data }, [channel.port2])
  })
  window.claim = url => {
    const frame = Object.assign(document.createElement('iframe'), { src: url, hidden: true, referrerPolicy: 'no-referrer' })
    document.body.append(frame)
  }
}

async function check() {
  const { app, cdn } = JSON.parse(await readFile(path.join(runDir, 'servers.json')))
  const build = (await readFile(new URL('worker.js', workerRoot), 'utf8')).match(/const BUILD = "([^"]+)"/)[1]
  const selected = cases.filter(test => !only || test.name === only)
  assert.ok(selected.length, 'unknown fixture')
  const downloads = path.join(runDir, 'saved')
  await mkdir(downloads, { recursive: true })
  assert.equal((await readdir(downloads)).length, 0, 'use an empty download directory')
  const browser = await connect(profile)
  const { send } = browser
  const report = { browser: await send('Browser.getVersion'), build, cases: [] }
  try {
    await send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads })
    const { targetId } = await send('Target.createTarget', { url: app + '/downloads/check' })
    const attach = async id => (await send('Target.attachToTarget', { targetId: id, flatten: true })).sessionId
    const page = await attach(targetId)
    async function evaluate(session, expression) {
      const reply = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true }, session)
      if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description || reply.exceptionDetails.text)
      return reply.result.value
    }
    await until(() => evaluate(page, 'location.href === ' + JSON.stringify(app + '/downloads/check')), 'initial page')
    await evaluate(page, `(async () => {await navigator.serviceWorker.register('/downloads/worker.js',{type:'module'}); await navigator.serviceWorker.ready; return true})()`)
    await send('Page.reload', {}, page)
    await until(() => evaluate(page, '!!navigator.serviceWorker?.controller').catch(() => false), 'controlled page')
    await evaluate(page, '(' + client + ')()')
    const workerTarget = (await send('Target.getTargets')).targetInfos.find(target => target.type === 'service_worker' && target.url === app + '/downloads/worker.js')
    assert.ok(workerTarget, 'active download worker target')
    const worker = await attach(workerTarget.targetId)
    await evaluate(worker, '(' + observe + ')()')
    const rpc = data => evaluate(page, 'rpc(' + JSON.stringify(data) + ')')
    const ping = await rpc({ action: 'ping' })
    assert.equal(ping.workerBuild, build)
    report.worker = ping

    for (const test of selected) {
      const { file, body, headers } = specimen(test)
      const url = (test.sameOrigin ? app : cdn) + '/fixture/' + test.name
      const id = randomUUID(), token = randomUUID()
      const request = { id, url, filename: test.name + '.' + (test.inputExt || file) }
      if (test.format) request.formatMime = test.format
      if (test.sizeAdjustment !== undefined) request.sourceSizes = { [url]: body.length + test.sizeAdjustment }
      await evaluate(worker, 'self.observations = {}')
      const start = await rpc({ action: 'start', token, request, admission: true })
      assert.equal(start.snapshot.delivery, 'ready')
      await evaluate(page, 'claim(' + JSON.stringify('/downloads/file/' + id + '/' + token) + ')')
      const query = async () => (await rpc({ action: 'query', tasks: [{ id, token }] })).snapshots[0]
      if (test.slow) {
        await until(async () => (await query()).status === 'downloading', 'active transfer to cancel')
        await rpc({ action: 'cancel', id, token })
      }
      const row = { name: test.name, wire: headers }
      report.cases.push(row)
      const terminal = await until(async () => {
        const snapshot = row.lastObserved = await query()
        return ['completed', 'failed', 'cancelled'].includes(snapshot?.status) && snapshot
      }, test.name + ' terminal')
      const observed = await evaluate(worker, 'self.observations')
      delete row.lastObserved
      Object.assign(row, { source: observed.source, attachment: observed.attachment, terminal })
      assert.equal(observed.source.status, 200)
      assert.equal(observed.source.type, test.sameOrigin ? 'basic' : 'cors')
      assert.equal(observed.source.headers['content-encoding'], test.expose ? headers['Content-Encoding'] : undefined)
      assert.equal(terminal.status, test.status || 'completed', test.name + ': ' + (terminal.error || terminal.status))
      assert.equal(terminal.workerBuild, build)
      if (test.status) {
        if (test.name === 'truncated') {
          assert.ok(terminal.loaded < body.length)
          assert.match(terminal.error, /network|fetch|stream|load|connection|连接|网络/i)
        } else if (test.name === 'overlong') {
          assert.ok(terminal.loaded > 0 && terminal.loaded < body.length)
          assert.match(terminal.error, /长度与来源声明不一致/)
        } else if (test.name === 'short-at-eof') {
          assert.equal(terminal.loaded, body.length)
          assert.match(terminal.error, /下载不完整/)
        } else if (test.name === 'media-family-conflict') {
          assert.match(terminal.error, /媒体类型与已确认的文件格式不一致/)
        }
        continue
      }
      assert.equal(terminal.loaded, body.length)
      assert.equal(terminal.total, test.known ? body.length : 0, test.name + ' trusted total')
      assert.equal(observed.attachment['content-length'], test.known ? String(body.length) : undefined)
      const filename = test.name + '.' + (test.outputExt || file)
      assert.equal(terminal.filename, filename)
      assert.ok(observed.attachment['content-disposition'].includes("filename*=UTF-8''" + filename))
      const expectedMime = test.format || headers['Content-Type'] || 'application/octet-stream'
      assert.equal(observed.attachment['content-type'], expectedMime)
      const saved = await until(async () => {
        const data = await readFile(path.join(downloads, filename)).catch(() => null)
        return data?.length === body.length && data
      }, 'browser-named on-disk file ' + filename)
      assert.equal(sha256(saved), sha256(body))
      row.file = { filename, bytes: saved.length, sha256: sha256(saved) }
    }
    report.passed = true
  } finally {
    await writeFile(path.join(runDir, 'browser-results.json'), JSON.stringify(report, null, 2) + '\n')
    browser.close()
  }
  console.log('Browser download fixtures passed:', report.cases.length, report.build)
}

async function checkNative() {
  await mkdir(runDir, { recursive: true })
  const downloads = path.join(runDir, 'saved-native')
  await mkdir(downloads, { recursive: true })
  assert.equal((await readdir(downloads)).length, 0, 'use an empty download directory')
  const distRoot = path.resolve(only || new URL('../frontend/dist', import.meta.url).pathname)
  const received = []
  let cdnPort = 0

  const cdnServer = createServer((req, res) => {
    const u = new URL(req.url, `http://127.0.0.1:${cdnPort}`)
    if (u.pathname === '/favicon.ico') return res.writeHead(204).end()
    const id = u.searchParams.get('id') || ''
    received.push({
      id,
      path: u.pathname,
      query: u.search,
      referer: req.headers.referer || null,
      range: req.headers.range || null,
    })
    if (id === 'attachment') {
      res.writeHead(200, {
        'Content-Type': 'video/mp4',
        'Content-Disposition': 'attachment; filename="r1-direct.mp4"',
        'Content-Length': String(media.mp4.length),
        'Cache-Control': 'no-store',
      })
      res.end(media.mp4)
    } else if (id === 'redirect-attachment') {
      res.writeHead(302, { Location: `/videoplayback?id=redirect-attachment-hop2&itag=18&source=youtube&sparams=id,itag,source&title=R1_redirect-attachment` })
      res.end()
    } else if (id === 'redirect-attachment-hop2') {
      res.writeHead(200, {
        'Content-Type': 'video/mp4',
        'Content-Disposition': 'attachment; filename="r1-redirected.mp4"',
        'Content-Length': String(media.mp4.length),
        'Cache-Control': 'no-store',
      })
      res.end(media.mp4)
    } else if (id === 'redirect-403') {
      res.writeHead(302, { Location: `/videoplayback?id=redirect-403-hop2&itag=18` })
      res.end()
    } else if (id === 'redirect-403-hop2') {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end('403 Forbidden (simulated cross-network rejection)')
    } else if (id === 'inline') {
      res.writeHead(200, {
        'Content-Type': 'video/mp4',
        'Content-Disposition': 'inline',
        'Content-Length': String(media.mp4.length),
        'Cache-Control': 'no-store',
      })
      res.end(media.mp4)
    } else if (id === 'network-failure') {
      req.socket.destroy()
    } else if (id === 'popup-restricted') {
      res.writeHead(200, {
        'Content-Type': 'video/mp4',
        'Content-Disposition': 'attachment; filename="r1-popup-recovered.mp4"',
        'Content-Length': String(media.mp4.length),
        'Cache-Control': 'no-store',
      })
      res.end(media.mp4)
    } else {
      res.writeHead(404).end()
    }
  })
  await new Promise((resolve, reject) => cdnServer.once('error', reject).listen(0, '127.0.0.1', resolve))
  cdnPort = cdnServer.address().port
  const cdnHost = `http://rr2---sn-a5mekn6s.googlevideo.com:${cdnPort}`

  const appServer = createServer(async (req, res) => {
    const u = new URL(req.url, 'http://localhost')
    if (u.pathname === '/api/parse') {
      const inputUrl = u.searchParams.get('url') || ''
      const caseMatch = /r1_([a-z0-9-]+)/i.exec(inputUrl)
      const caseName = caseMatch ? caseMatch[1] : 'attachment'
      const primaryUrl = `${cdnHost}/videoplayback?id=${caseName}&itag=18&source=youtube&sparams=id%2Citag%2Csource&title=R1_${caseName}`
      const silent4kUrl = `${cdnHost}/videoplayback?id=${caseName}-4k&itag=401&source=youtube&sparams=id%2Citag%2Csource`
      const item = {
        id: `video-${caseName}`,
        type: 'video',
        state: 'ready',
        title: `Title_${caseName}`,
        default: { variant_id: 'v-360p', source_id: `s-360p-${caseName}`, url: primaryUrl },
        variants: [
          {
            id: 'v-4k-silent',
            label: '2160p60 (4K · 仅视频无声)',
            metadata: { width: 3840, height: 2160, has_audio: false, container: 'mp4', extension: 'mp4', mime_type: 'video/mp4' },
            delivery: { kind: 'file', sources: [{ id: `s-4k-${caseName}`, url: silent4kUrl, size_bytes: media.mp4.length }] },
          },
          {
            id: 'v-360p',
            label: '360p (含音频)',
            metadata: { width: 640, height: 360, has_audio: true, container: 'mp4', extension: 'mp4', mime_type: 'video/mp4' },
            delivery: { kind: 'file', sources: [{ id: `s-360p-${caseName}`, url: primaryUrl, size_bytes: media.mp4.length }] },
          },
        ],
      }
      return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        schema_version: '1.0',
        code: 'OK',
        data: { platform: 'youtube', title: `Title_${caseName}`, source_url: inputUrl, default_item_id: item.id, items: [item] },
      }))
    }
    if (u.pathname === '/api/platforms') {
      return res.writeHead(200, { 'Content-Type': 'application/json' })
        .end(await readFile(new URL('../frontend/src/generated/platform-catalog.json', import.meta.url)))
    }
    const file = path.resolve(distRoot, '.' + (u.pathname === '/' ? '/index.html' : u.pathname))
    if (!file.startsWith(distRoot + path.sep)) return res.writeHead(404).end()
    const type = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.ico': 'image/x-icon' }[path.extname(file)] || 'application/octet-stream'
    try {
      const body = await readFile(file)
      return res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' }).end(body)
    } catch (error) {
      if (error.code === 'ENOENT') return res.writeHead(404).end()
      throw error
    }
  })
  await new Promise((resolve, reject) => appServer.once('error', reject).listen(0, '127.0.0.1', resolve))
  const appOrigin = `http://127.0.0.1:${appServer.address().port}`

  const browser = await connect(profile)
  const { send } = browser
  const report = { browser: await send('Browser.getVersion'), appOrigin, cdnHost, cases: [] }
  try {
    await send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads })
    const { targetId } = await send('Target.createTarget', { url: appOrigin + '/' })
    const attach = async id => (await send('Target.attachToTarget', { targetId: id, flatten: true })).sessionId
    const page = await attach(targetId)
    async function evaluate(session, expression, userGesture = false) {
      const reply = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture }, session)
      if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description || reply.exceptionDetails.text)
      return reply.result.value
    }

    await until(() => evaluate(page, "!!document.querySelector('input[data-initial-url]')"), 'initial SPA form')

    const readPageState = () => evaluate(page, `(() => ({
      href: location.href,
      title: document.querySelector('.rs-info-val')?.textContent?.trim() || '',
      activeQuality: document.querySelector('.rs-quality-tag')?.textContent?.trim() || '',
      videoSrc: document.querySelector('video.rs-video')?.getAttribute('src') || '',
      tasks: [...document.querySelectorAll('[data-download-state]')].map(el => ({
        id: el.dataset.downloadId,
        state: el.dataset.downloadState,
        transport: el.dataset.downloadTransport || null,
        hasManualLink: [...el.querySelectorAll('button')].some(b => b.textContent.includes('打开源链接')),
      })),
    }))()`, false)

    const nativeCases = [
      { name: 'popup-restricted', file: 'r1-popup-recovered.mp4', restrictFirst: true },
      { name: 'attachment', file: 'r1-direct.mp4' },
      { name: 'redirect-attachment', file: 'r1-redirected.mp4' },
      { name: 'redirect-403', inspectNewTab: true },
      { name: 'inline', inspectNewTab: true },
      { name: 'network-failure' },
    ]

    for (const tc of nativeCases) {
      await evaluate(page, `(() => {
        const clearBtn = [...document.querySelectorAll('[data-download-panel] button')].find(b => /清空|清除/.test(b.textContent));
        if (clearBtn) clearBtn.click();
        const input = document.querySelector('input[data-initial-url]');
        input.value = ${JSON.stringify('https://www.youtube.com/watch?v=r1_' + tc.name)};
        input.dispatchEvent(new Event('input', { bubbles: true }));
      })()`, false)
      await until(() => evaluate(page, "!!document.querySelector('button.enterprise-btn:enabled')"), 'native parse button')
      await evaluate(page, "document.querySelector('button.enterprise-btn').click()", false)
      await until(async () => {
        const st = await readPageState()
        return st.title === `Title_${tc.name}` && st.videoSrc.includes(`id=${tc.name}`) && st
      }, `parsed ${tc.name}`)

      const before = await readPageState()
      const beforeReqCount = received.length

      if (tc.restrictFirst) {
        // Trigger primary download WITHOUT transient user activation (popup restricted)
        await evaluate(page, `(() => {
          const btn = [...document.querySelectorAll('button.rs-btn--primary')].find(x => /Download Video|下载视频/i.test(x.innerText));
          if (!btn) throw new Error('missing primary download button');
          btn.click();
        })()`, false)
        await delay(300)
        const mid = await readPageState()
        assert.equal(mid.href, before.href, 'popup-restricted attempt must not navigate current page')
        assert.equal(mid.title, before.title, 'popup-restricted attempt must preserve parsed result')
        assert.equal(mid.activeQuality, before.activeQuality, 'popup-restricted attempt must preserve active quality label')
        assert.equal(mid.videoSrc, before.videoSrc, 'popup-restricted attempt must preserve selected source')
        const midNavReqs = received.slice(beforeReqCount).filter(r => !r.range)
        assert.equal(midNavReqs.length, 0, 'popup-restricted attempt must not issue any document navigation request')
        const manualTask = mid.tasks.find(t => t.state === 'manual' && t.hasManualLink)
        assert.ok(manualTask, 'popup-restricted attempt must settle in manual state with explicit 打开源链接 button')

        // Register a document bubble-phase listener that cancels anchor click default action
        await evaluate(page, `(() => {
          window.__bubblePreventedSawUnpreventedTarget = false;
          window.__cancelAnchorBubble = (e) => {
            const a = e.target && e.target.closest ? e.target.closest('a') : null;
            if (a) {
              window.__bubblePreventedSawUnpreventedTarget = (e.defaultPrevented === false);
              e.preventDefault();
            }
          };
          document.addEventListener('click', window.__cancelAnchorBubble, false);
          const btn = [...document.querySelectorAll('[data-download-state="manual"] button')].find(b => b.textContent.includes('打开源链接'));
          if (!btn) throw new Error('missing 打开源链接 button');
          btn.click();
        })()`, true)
        await delay(200)
        const bubbleSawTargetUnprevented = await evaluate(page, 'Boolean(window.__bubblePreventedSawUnpreventedTarget)', false)
        assert.equal(bubbleSawTargetUnprevented, true, 'document bubble listener must observe defaultPrevented===false after anchor target listener before calling preventDefault()')
        const bubbleMid = await readPageState()
        assert.equal(bubbleMid.href, before.href, 'document bubble preventDefault() must not navigate current page')
        assert.equal(bubbleMid.title, before.title, 'document bubble preventDefault() must preserve parsed result')
        assert.equal(bubbleMid.activeQuality, before.activeQuality, 'document bubble preventDefault() must preserve active quality label')
        assert.equal(bubbleMid.videoSrc, before.videoSrc, 'document bubble preventDefault() must preserve selected source')
        const bubbleNavReqs = received.slice(beforeReqCount).filter(r => !r.range)
        assert.equal(bubbleNavReqs.length, 0, 'document bubble preventDefault() must not issue any document navigation request')
        assert.ok(bubbleMid.tasks.find(t => t.state === 'manual' && t.hasManualLink), 'document bubble preventDefault() must keep task in manual state, not false handed-off')

        // Remove document bubble listener and click explicit 打开源链接 button WITH user gesture
        await evaluate(page, `(() => {
          document.removeEventListener('click', window.__cancelAnchorBubble, false);
          delete window.__cancelAnchorBubble;
          const btn = [...document.querySelectorAll('[data-download-state="manual"] button')].find(b => b.textContent.includes('打开源链接'));
          if (!btn) throw new Error('missing 打开源链接 button');
          btn.click();
        })()`, true)
      } else {
        await evaluate(page, `(() => {
          const btn = [...document.querySelectorAll('button.rs-btn--primary')].find(x => /Download Video|下载视频/i.test(x.innerText));
          if (!btn) throw new Error('missing primary download button');
          btn.click();
        })()`, true)
      }

      await delay(500)
      const after = await readPageState()
      assert.equal(after.href, before.href, `${tc.name}: current DokiTool page URL must be preserved`)
      assert.equal(after.title, before.title, `${tc.name}: parsed result title must be preserved`)
      assert.equal(after.activeQuality, before.activeQuality, `${tc.name}: active quality selection must be preserved`)
      assert.equal(after.videoSrc, before.videoSrc, `${tc.name}: selected variant/source must be preserved`)
      assert.ok(after.tasks.some(t => t.state === 'handed-off'), `${tc.name}: download card state must be handed-off`)

      const caseReqs = received.slice(beforeReqCount)
      const navReqs = caseReqs.filter(r => !r.range)
      assert.ok(navReqs.length >= 1, `${tc.name}: expected CDN document navigation request`)
      for (const r of navReqs) {
        assert.equal(r.referer, null, `${tc.name}: navigation Referer header must be omitted (no-referrer)`)
      }
      for (const r of caseReqs) {
        assert.equal(Boolean(r.referer && r.referer.includes(appOrigin)), false, `${tc.name}: Referer must never leak DokiTool origin`)
      }

      let isolatedOpenerNull = null
      if (tc.inspectNewTab) {
        const targets = (await send('Target.getTargets')).targetInfos
        const aux = targets.find(t => t.type === 'page' && t.targetId !== targetId && t.url.includes('googlevideo.com'))
        assert.ok(aux, `${tc.name}: expected isolated auxiliary tab for non-attachment response`)
        const auxSession = await attach(aux.targetId)
        isolatedOpenerNull = await evaluate(auxSession, 'window.opener === null', false)
        assert.equal(isolatedOpenerNull, true, `${tc.name}: auxiliary tab must have window.opener === null`)
        await send('Target.closeTarget', { targetId: aux.targetId })
      }

      let savedFile = null
      if (tc.file) {
        const data = await until(async () => {
          const bytes = await readFile(path.join(downloads, tc.file)).catch(() => null)
          return bytes?.length === media.mp4.length && bytes
        }, `saved file ${tc.file}`)
        assert.equal(sha256(data), sha256(media.mp4))
        savedFile = { filename: tc.file, bytes: data.length, sha256: sha256(data) }
      }

      report.cases.push({
        name: tc.name,
        preservedHref: after.href === before.href,
        preservedResult: after.title === before.title,
        preservedQuality: after.activeQuality,
        preservedSelection: after.videoSrc === before.videoSrc,
        taskState: after.tasks[0]?.state,
        requests: caseReqs,
        isolatedOpenerNull,
        savedFile,
      })
    }
    report.passed = true
  } finally {
    await writeFile(path.join(runDir, 'native-isolation-results.json'), JSON.stringify(report, null, 2) + '\n')
    browser.close()
    cdnServer.closeAllConnections?.()
    appServer.closeAllConnections?.()
    cdnServer.close()
    appServer.close()
  }
  console.log('Cross-origin native isolation browser fixtures passed:', report.cases.length)
}

async function checkContinuity() {
  await mkdir(runDir, { recursive: true })
  const downloads = path.join(runDir, 'saved-continuity')
  await mkdir(downloads, { recursive: true })
  assert.equal((await readdir(downloads)).length, 0, 'use an empty download directory')
  const distRoot = path.resolve(only || new URL('../frontend/dist', import.meta.url).pathname)

  const fixturesByKey = {
    'single-1.jpg': buildSyntheticJpeg(1, 202_546),
    'single-2.jpg': buildSyntheticJpeg(2, 202_546),
    'restart-a.jpg': buildSyntheticJpeg(3, 2_200_000),
    'restart-b.jpg': buildSyntheticJpeg(4, 2_200_000),
    'restart-c.jpg': buildSyntheticJpeg(5, 202_546),
    'slow-ok.jpg': buildSyntheticJpeg(6, 202_546),
    'slow-cancel.jpg': buildSyntheticJpeg(7, 202_546),
    'inflight-1.jpg': buildSyntheticJpeg(8, 2_200_000),
    'inflight-2.jpg': buildSyntheticJpeg(9, 2_200_000),
    'inflight-3.jpg': buildSyntheticJpeg(10, 202_546),
  }

  const cdnHits = []
  const activeSlowResponses = []
  const prefixSize = 512 * 1024
  let finishFallback
  const fullGets = key => cdnHits.filter(h => h.key === key && !h.range)
  const rangeGets = key => cdnHits.filter(h => h.key === key && h.range).map(h => h.range)
  const cdnServer = createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1')
    const key = u.pathname.replace(/^\/media\//, '')
    const buf = fixturesByKey[key]
    if (!buf) { res.writeHead(404).end(); return }
    const baseHeaders = {
      'Content-Type': 'image/jpeg',
      'Accept-Ranges': 'bytes',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store',
    }
    // The gallery also previews the original URL. It must not consume a
    // stalled body or count as a transfer from the download Worker.
    if (req.headers['sec-fetch-dest'] === 'image' || u.searchParams.has('preview')) {
      res.writeHead(200, baseHeaders).end(buf)
      return
    }
    if (req.method !== 'GET') { res.writeHead(405).end(); return }
    const rangeHeader = req.headers.range
    const hit = { at: performance.now(), key, range: rangeHeader || null }
    cdnHits.push(hit)
    res.on('close', () => { hit.aborted = !res.writableEnded })
    if (key === 'restart-a.jpg') baseHeaders['Access-Control-Expose-Headers'] = 'Accept-Ranges, Content-Range'
    if (typeof rangeHeader === 'string') {
      const m = /^bytes=(\d+)-(\d*)$/i.exec(rangeHeader.trim())
      if (m) {
        const start = Number(m[1])
        const end = m[2] ? Math.min(Number(m[2]), buf.length - 1) : buf.length - 1
        const slice = buf.subarray(start, end + 1)
        res.writeHead(206, {
          ...baseHeaders,
          'Content-Length': String(slice.length),
          'Content-Range': `bytes ${start}-${end}/${buf.length}`,
        })
        // The header-hidden probe deliberately disagrees with the initial body.
        // A successful hash can only come from retaining the initial stream.
        res.end(key === 'restart-b.jpg' ? Buffer.alloc(slice.length) : slice)
        if (key === 'restart-b.jpg') finishFallback?.()
        return
      }
    }
    if (key === 'restart-a.jpg' || key === 'restart-b.jpg') {
      // Keep the initial read bounded on both paths. Only B gets an initial
      // stream tail, released when the Range probe arrives.
      res.writeHead(200, { ...baseHeaders, 'Content-Length': String(buf.length) })
      res.write(buf.subarray(0, prefixSize))
      if (key === 'restart-b.jpg') finishFallback = () => res.end(buf.subarray(prefixSize))
      return
    }
    if (key === 'slow-ok.jpg') {
      const timer = setTimeout(() => {
        if (!res.destroyed && !res.writableEnded) {
          hit.firstByteMs = performance.now() - hit.at
          res.writeHead(200, { ...baseHeaders, 'Content-Length': String(buf.length) })
          res.end(buf)
        }
      }, 2200)
      res.on('close', () => clearTimeout(timer))
      return
    }
    if (key === 'slow-cancel.jpg' || key === 'inflight-1.jpg' || key === 'inflight-2.jpg') {
      res.writeHead(200, { ...baseHeaders, 'Content-Length': String(buf.length) })
      res.write(buf.subarray(0, 65_536))
      const timer = setTimeout(() => {
        if (!res.destroyed && !res.writableEnded) res.end(buf.subarray(65_536))
      }, 25_000)
      activeSlowResponses.push({ res, timer })
      res.on('close', () => clearTimeout(timer))
      return
    }
    res.writeHead(200, { ...baseHeaders, 'Content-Length': String(buf.length) })
    res.end(buf)
  })
  await new Promise((resolve, reject) => cdnServer.once('error', reject).listen(0, '127.0.0.1', resolve))
  const cdnOrigin = `http://127.0.0.1:${cdnServer.address().port}`

  const catalogJson = await readFile(new URL('../frontend/src/generated/platform-catalog.json', import.meta.url))
  const makeImageItem = (id, index, title, key, includePreviewParam = false) => {
    const url = `${cdnOrigin}/media/${key}`
    const coverUrl = includePreviewParam ? `${url}?preview=1` : url
    return {
      id,
      index,
      type: 'image',
      state: 'ready',
      title,
      cover: { url: coverUrl },
      default: { variant_id: 'orig', source_id: `src-${id}`, url },
      variants: [{
        id: 'orig',
        label: '1724x1302',
        metadata: { width: 1724, height: 1302, extension: 'jpg', mime_type: 'image/jpeg' },
        delivery: { kind: 'file', sources: [{ id: `src-${id}`, url, size_bytes: fixturesByKey[key].length, browser_fetch: 'allowed' }] },
      }],
    }
  }

  const appServer = createServer(async (req, res) => {
    const u = new URL(req.url, 'http://localhost')
    if (u.pathname === '/api/parse') {
      const target = u.searchParams.get('url') || ''
      let contentId = '1001', title = 'Continuity Single 1', items = [makeImageItem('img-1', 1, 'Continuity Single 1', 'single-1.jpg')]
      if (target.includes('status/1002')) {
        contentId = '1002'; title = 'Continuity Single 2'
        items = [makeImageItem('img-2', 1, 'Continuity Single 2', 'single-2.jpg')]
      } else if (target.includes('status/2001')) {
        contentId = '2001'; title = 'Restart Batch Three'
        items = [
          makeImageItem('rst-1', 1, 'Restart Batch A', 'restart-a.jpg'),
          makeImageItem('rst-2', 2, 'Restart Batch B', 'restart-b.jpg'),
          makeImageItem('rst-3', 3, 'Restart Batch C', 'restart-c.jpg'),
        ]
      } else if (target.includes('status/3001')) {
        contentId = '3001'; title = 'Slow Complete Single'
        items = [makeImageItem('slow-1', 1, 'Slow Complete Single', 'slow-ok.jpg', true)]
      } else if (target.includes('status/3002')) {
        contentId = '3002'; title = 'Slow Cancel Single'
        items = [makeImageItem('slow-2', 1, 'Slow Cancel Single', 'slow-cancel.jpg', true)]
      } else if (target.includes('status/4001')) {
        contentId = '4001'; title = 'InFlight Kill Batch'
        items = [
          makeImageItem('inf-1', 1, 'InFlight One', 'inflight-1.jpg', true),
          makeImageItem('inf-2', 2, 'InFlight Two', 'inflight-2.jpg', true),
          makeImageItem('inf-3', 3, 'InFlight Three', 'inflight-3.jpg', true),
        ]
      }
      return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        schema_version: '1.0',
        code: 'OK',
        data: { platform: 'x', content_id: contentId, title, source_url: target, default_item_id: items[0].id, items },
      }))
    }
    if (u.pathname === '/api/platforms') return res.writeHead(200, { 'Content-Type': 'application/json' }).end(catalogJson)
    const file = path.resolve(distRoot, '.' + (u.pathname === '/' ? '/index.html' : u.pathname))
    if (!file.startsWith(distRoot + path.sep)) return res.writeHead(404).end()
    const type = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.json': 'application/json' }[path.extname(file)] || 'application/octet-stream'
    try {
      const body = await readFile(file)
      return res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' }).end(body)
    } catch (error) {
      if (error.code === 'ENOENT') return res.writeHead(404).end()
      throw error
    }
  })
  await new Promise((resolve, reject) => appServer.once('error', reject).listen(0, '127.0.0.1', resolve))
  const appOrigin = `http://127.0.0.1:${appServer.address().port}`

  const swVersions = new Map()
  const attachments = []
  const browser = await connect(profile, evt => {
    if (evt.method === 'Browser.downloadWillBegin') {
      const url = new URL(evt.params.url)
      if (url.origin === appOrigin && url.pathname.startsWith('/downloads/file/')) attachments.push(url.pathname.split('/')[3])
    }
    if (evt.method === 'ServiceWorker.workerVersionUpdated') {
      for (const v of evt.params.versions || []) swVersions.set(v.versionId, v)
    }
  })
  const { send } = browser
  const report = { browser: await send('Browser.getVersion'), appOrigin, cdnOrigin, scenarios: {} }
  let pageTargetId = null

  try {
    await send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads, eventsEnabled: true })
    const { targetId } = await send('Target.createTarget', { url: appOrigin + '/' })
    pageTargetId = targetId
    const { sessionId: page } = await send('Target.attachToTarget', { targetId, flatten: true })
    // Keep the floating panel clear of gallery buttons during real mouse input.
    await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 980, deviceScaleFactor: 1, mobile: false }, page)
    await send('ServiceWorker.enable', {}, page)

    const evalPage = async (expr, userGesture = false) => {
      const reply = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true, userGesture }, page)
      if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description || reply.exceptionDetails.text)
      return reply.result.value
    }

    await until(() => evalPage("!!document.querySelector('input[data-initial-url]')"), 'SPA form')
    await evalPage(`(() => {
      window.__swMsgs = [];
      navigator.serviceWorker.addEventListener('message', e => {
        if (e.data?.channel === 'dokitool-download') {
          window.__swMsgs.push({
            at: Date.now(),
            id: e.data.snapshot?.id,
            status: e.data.snapshot?.status,
            delivery: e.data.snapshot?.delivery,
            workerInstance: e.data.snapshot?.workerInstance,
            revision: e.data.snapshot?.revision,
            error: e.data.snapshot?.error,
          });
        }
      });
    })()`)

    const click = async (selector, index = 0) => {
      const point = await until(() => evalPage(`(() => {
        const button = document.querySelectorAll(${JSON.stringify(selector)})[${index}];
        if (!button || button.disabled) return null;
        button.scrollIntoView({ block: 'center', behavior: 'instant' });
        const rect = button.getBoundingClientRect();
        const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
        return button.contains(document.elementFromPoint(x, y)) ? { x, y } : null;
      })()`), `clickable ${selector} #${index}`)
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point }, page)
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point }, page)
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point }, page)
    }
    await evalPage(`window.trusted = []; document.addEventListener('click', e => {
      if (e.target.closest('[data-gallery-item-download]')) window.trusted.push(e.isTrusted);
    }, true)`)
    const parseUrl = async (url, expectedTitle) => {
      await evalPage(`(() => {
        const input = document.querySelector('input[data-initial-url]');
        input.value = ${JSON.stringify(url)};
        input.dispatchEvent(new Event('input', { bubbles: true }));
      })()`)
      await click('button.enterprise-btn')
      await until(() => evalPage(`document.body.innerText.includes(${JSON.stringify(expectedTitle)})`), `parsed ${expectedTitle}`)
    }

    const readCards = () => evalPage(`(() => [...document.querySelectorAll('[data-download-state]')].map(el => ({
      id: el.dataset.downloadId,
      taskId: el.dataset.taskId,
      instance: el.dataset.workerInstance,
      build: el.dataset.workerBuild,
      state: el.dataset.downloadState,
      transport: el.dataset.downloadTransport || null,
      text: el.innerText.replace(/\\s+/g, ' ').trim(),
    })))()`)

    const savedFiles = new Map()
    const verifySavedJpeg = async (filename, expectedBuf) => {
      const hash = sha256(expectedBuf)
      const data = await until(async () => {
        const bytes = await readFile(path.join(downloads, filename)).catch(() => null)
        return bytes?.length === expectedBuf.length && bytes
      }, `saved ${filename} (${expectedBuf.length} bytes)`)
      assert.equal(sha256(data), hash, filename)
      const savedAt = performance.now()
      savedFiles.set(filename, hash)
      const decoded = await evalPage(`(async () => {
        const b64 = ${JSON.stringify(data.toString('base64'))};
        const bin = atob(b64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        const bmp = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
        const dims = { width: bmp.width, height: bmp.height };
        bmp.close();
        return dims;
      })()`)
      assert.ok(decoded.width > 0 && decoded.height > 0, `decoded JPEG dimensions invalid: ${JSON.stringify(decoded)}`)
      return { filename, bytes: data.length, sha256: hash, decoded, savedAt }
    }

    const stopActiveDownloadWorker = async () => {
      const activeVer = [...swVersions.values()].find(v => v.status === 'activated' && v.scriptURL === appOrigin + '/downloads/worker.js')
      assert.ok(activeVer, 'activated download worker version must exist')
      assert.equal(activeVer.runningStatus, 'running')
      await send('ServiceWorker.stopWorker', { versionId: activeVer.versionId }, page)
      await until(() => swVersions.get(activeVer.versionId)?.runningStatus === 'stopped', 'download SW stopped')
      return activeVer.versionId
    }

    // Scenario 1: Same-page consecutive single-image downloads (real click -> real disk)
    await parseUrl('https://x.com/user/status/1001', 'Continuity Single 1')
    await click('[data-gallery-item-download]')
    const file1 = await verifySavedJpeg('Continuity Single 1.jpg', fixturesByKey['single-1.jpg'])
    await until(async () => (await readCards()).filter(c => c.state === 'completed').length === 1, 'card 1 completed')
    const card1 = (await readCards())[0]
    assert.equal(card1.transport, 'browser_streaming')

    await parseUrl('https://x.com/user/status/1002', 'Continuity Single 2')
    await click('[data-gallery-item-download]')
    const file2 = await verifySavedJpeg('Continuity Single 2.jpg', fixturesByKey['single-2.jpg'])
    await until(async () => (await readCards()).filter(c => c.state === 'completed').length === 2, 'card 2 completed')

    const instance1 = await evalPage(`(async () => {
      const reg = await navigator.serviceWorker.getRegistration('/downloads/');
      window.__savedActiveSw = reg.active;
      return document.querySelector('[data-worker-instance]')?.dataset.workerInstance;
    })()`)
    assert.ok(instance1, 'recorded initial SW workerInstance')
    report.scenarios.consecutive_same_page = { passed: true, instance1, files: [file1, file2] }

    // Scenario 2: Same-version SW restart (after 4.3s bridge release), 2 concurrent + 1 queued (including >2 MiB streaming file)
    await delay(4300)
    await stopActiveDownloadWorker()
    const swIdentityAfterStop = await evalPage(`(async () => {
      const reg = await navigator.serviceWorker.getRegistration('/downloads/');
      return { sameObject: reg.active === window.__savedActiveSw, state: reg.active?.state };
    })()`)
    assert.equal(swIdentityAfterStop.sameObject, true, 'ServiceWorker JS object identity must stay unchanged across same-version restart')
    assert.equal(swIdentityAfterStop.state, 'activated')

    await parseUrl('https://x.com/user/status/2001', 'Restart Batch Three')
    await delay(300)
    for (let i = 0; i < 3; i++) await click('[data-gallery-item-download]', i)

    const [fileA, fileB, fileC] = await Promise.all([
      verifySavedJpeg('Restart Batch A_P1.jpg', fixturesByKey['restart-a.jpg']),
      verifySavedJpeg('Restart Batch B_P2.jpg', fixturesByKey['restart-b.jpg']),
      verifySavedJpeg('Restart Batch C_P3.jpg', fixturesByKey['restart-c.jpg']),
    ])
    await until(async () => (await readCards()).filter(c => c.state === 'completed').length === 5, 'all 3 post-restart cards completed')
    const restarted = (await readCards()).filter(c => c.text.includes('Restart Batch'))
    assert.equal(restarted.length, 3)
    const instance2 = restarted[0].instance
    assert.ok(restarted.every(c => c.instance === instance2 && c.build === card1.build && c.transport === 'browser_streaming'))
    assert.ok(instance2 && instance2 !== instance1, `expected new workerInstance after restart, got ${instance2} vs ${instance1}`)
    const probe = `bytes=${prefixSize}-${prefixSize + 1024 * 1024 - 1}`
    const tail = `bytes=${prefixSize + 1024 * 1024}-${fileA.bytes - 1}`
    assert.deepEqual(rangeGets('restart-a.jpg'), [probe, tail])
    await until(() => fullGets('restart-a.jpg')[0]?.aborted, 'prefix-only initial stream cancelled')
    assert.deepEqual(rangeGets('restart-b.jpg'), [probe])
    report.scenarios.same_version_restart_three_tasks = {
      passed: true,
      instance1,
      instance2,
      sameWorkerObject: swIdentityAfterStop.sameObject,
      prefixBytes: prefixSize,
      initialStreamAborted: true,
      exposedContentRange: rangeGets('restart-a.jpg'),
      hiddenContentRangeFallback: rangeGets('restart-b.jpg'),
      files: [fileA, fileB, fileC],
    }

    // Scenario 3: Slow first-byte (2.2s) continues cleanly & Explicit UI Cancel never self-restarts
    await parseUrl('https://x.com/user/status/3001', 'Slow Complete Single')
    await click('[data-gallery-item-download]')
    const fileSlow = await verifySavedJpeg('Slow Complete Single.jpg', fixturesByKey['slow-ok.jpg'])
    await until(async () => (await readCards()).filter(c => c.state === 'completed').length === 6, 'slow card completed')

    const slowFirstByteMs = fullGets('slow-ok.jpg')[0]?.firstByteMs
    assert.ok(slowFirstByteMs >= 2000)
    const filesBeforeCancel = savedFiles.size
    await parseUrl('https://x.com/user/status/3002', 'Slow Cancel Single')
    await click('[data-gallery-item-download]')
    await until(async () => (await readCards()).some(c => c.state === 'downloading' && c.text.includes('Slow Cancel')), 'slow-cancel entered downloading')
    await evalPage(`(() => {
      const card = [...document.querySelectorAll('[data-download-state="downloading"]')].find(el => el.innerText.includes('Slow Cancel'));
      const btn = card && [...card.querySelectorAll('button')].find(b => /取消|Cancel/i.test(b.innerText || b.title || b.getAttribute('aria-label') || ''));
      if (!btn) throw new Error('missing cancel button on slow-cancel card');
      btn.setAttribute('data-fixture-cancel', '');
    })()`)
    await click('[data-fixture-cancel]')
    await until(async () => {
      const c = (await readCards()).find(x => x.text.includes('Slow Cancel'))
      return c && c.state === 'cancelled' && c
    }, 'slow-cancel confirmed cancelled')
    const cancelledCard = (await readCards()).find(x => x.text.includes('Slow Cancel'))
    assert.ok(!/排队中|Queued/i.test(cancelledCard.text), `cancelled card must not show stale queued text: ${cancelledCard.text}`)
    assert.ok(cancelledCard.taskId)
    await until(() => evalPage(`window.__swMsgs.some(m => m.id === ${JSON.stringify(cancelledCard.taskId)} && m.status === 'cancelled')`), 'Worker confirms cancellation')
    await until(() => fullGets('slow-cancel.jpg')[0]?.aborted, 'slow response aborted')
    assert.deepEqual(rangeGets('slow-cancel.jpg'), [])
    assert.equal((await readdir(downloads)).filter(n => !n.endsWith('.crdownload')).length, filesBeforeCancel, 'cancelled download must not produce a file')
    report.scenarios.slow_and_explicit_cancel = { passed: true, slowFile: fileSlow, slowFirstByteMs, cancelledCard, aborted: true }

    // Two active streams and one queued task. Measure from the actual stop,
    // separately from page parsing, the poll cadence and JPEG decoding.
    await parseUrl('https://x.com/user/status/4001', 'InFlight Kill Batch')
    await delay(300)
    for (let i = 0; i < 3; i++) await click('[data-gallery-item-download]', i)
    const before = await until(async () => {
      const cards = await readCards()
      const rows = ['One', 'Two', 'Three'].map(name => cards.find(c => c.text.includes('InFlight ' + name)))
      return rows[0]?.state === 'downloading' && rows[1]?.state === 'downloading' && rows[2]?.state === 'queued' && rows
    }, '2 active downloading + 1 queued before in-flight SW stop')
    assert.ok(before.slice(0, 2).every(c => c.taskId && c.instance === instance2 && c.build === card1.build))
    assert.equal(fullGets('inflight-3.jpg').length, 0)
    const requestedAt = performance.now()
    await stopActiveDownloadWorker()
    const stoppedAt = performance.now()
    const [fileInflight3, completedAt] = await Promise.all([
      verifySavedJpeg('InFlight Three_P3.jpg', fixturesByKey['inflight-3.jpg']),
      until(async () => (await readCards()).some(c => c.id === before[2].id && c.state === 'completed') && performance.now(),
        '3rd queued task completed after in-flight SW kill'),
    ])
    const finalCards = await readCards()
    const [first, second, third] = before.map(row => finalCards.find(c => c.id === row.id))
    for (const [index, card] of [first, second].entries()) {
      assert.ok(card, 'interrupted task must remain visible')
      assert.equal(card.taskId, before[index].taskId)
      assert.equal(card.state, 'unknown')
      assert.match(card.text, /暂时无法获取进度|Progress temporarily unavailable/)
      assert.equal(card.instance, instance2)
    }
    assert.equal(third.state, 'completed')
    assert.equal(third.build, card1.build)
    assert.ok(third.instance && third.instance !== instance2)
    assert.equal(await evalPage("(async () => (await navigator.serviceWorker.getRegistration('/downloads/')).active === window.__savedActiveSw)()"), true)
    report.scenarios.inflight_sw_termination_queue_recovery = {
      passed: true,
      previousInstance: instance2,
      recoveryInstance: third.instance,
      nominalPollMs: 5000,
      stopConfirmationMs: stoppedAt - requestedAt,
      stopToThirdGetMs: fullGets('inflight-3.jpg')[0].at - requestedAt,
      stopToCompletedCardMs: completedAt - requestedAt,
      stopToVerifiedFileMs: fileInflight3.savedAt - requestedAt,
      interruptedStates: [first.state, second.state],
      recoveredQueuedFile: fileInflight3,
    }

    // Compare the entire final inventory, including files that arrived after
    // the first successful match. Never rename or discard browser artifacts.
    const keys = Object.keys(fixturesByKey)
    assert.equal(finalCards.length, keys.length)
    assert.ok(finalCards.every(c => c.taskId && c.transport === 'browser_streaming'))
    for (const key of keys) assert.equal(fullGets(key).length, 1, `one initial media GET for ${key}`)
    assert.equal(new Set(attachments).size, attachments.length, 'no duplicate browser handoff for a task')
    const completed = finalCards.filter(c => c.state === 'completed')
    assert.equal(completed.length, 7)
    assert.ok(completed.every(c => attachments.includes(c.taskId)))
    assert.equal(savedFiles.size, completed.length)
    const names = await readdir(downloads)
    assert.deepEqual(names.filter(n => !n.endsWith('.crdownload')).sort(), [...savedFiles.keys()].sort())
    for (const [name, hash] of savedFiles) assert.equal(sha256(await readFile(path.join(downloads, name))), hash)
    report.inventory = {
      verifiedFiles: savedFiles.size,
      partialFiles: names.filter(n => n.endsWith('.crdownload')).length,
      initialRequests: keys.length,
      browserHandoffs: attachments.length,
    }

    assert.deepEqual(await evalPage('window.trusted'), Array(keys.length).fill(true))
    report.trustedGalleryClicks = keys.length
    report.passed = true
  } finally {
    for (const item of activeSlowResponses) {
      clearTimeout(item.timer)
      try { item.res.destroy() } catch {}
    }
    await writeFile(path.join(runDir, 'continuity-results.json'), JSON.stringify(report, null, 2) + '\n')
    if (pageTargetId) await send('Target.closeTarget', { targetId: pageTargetId }).catch(() => {})
    browser.close()
    cdnServer.closeAllConnections?.()
    appServer.closeAllConnections?.()
    cdnServer.close()
    appServer.close()
  }
  console.log('Download continuity browser fixtures passed:', Object.keys(report.scenarios).length)
}

if (command === 'serve' || (command === 'serve-ui' && profile)) await serve()
else if (command === 'check' && profile) {
  await check()
  if (!only) await checkContinuity()
}
else if (command === 'check-native' && profile) await checkNative()
else if (command === 'check-continuity' && profile) await checkContinuity()
else if (command === 'check-extension-e2e' && directory) {
  const { runExtensionE2E } = await import('./test-extension-e2e.mjs')
  await runExtensionE2E({
    runDir: directory,
    ...(profile ? { distDir: path.resolve(profile) } : {}),
    ...(only ? { extDir: path.resolve(only) } : {}),
  })
} else throw new Error('Expected serve <run-dir>, check <run-dir> <browser-profile> [case], check-native <run-dir> <browser-profile> [dist-dir], check-continuity <run-dir> <browser-profile> [dist-dir], or check-extension-e2e <run-dir> [dist-dir] [ext-dir]')
