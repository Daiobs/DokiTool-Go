import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { webcrypto } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { createServer as createHttpServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createServer, transformWithEsbuild } from 'vite';
import { parse, compileScript } from '@vue/compiler-sfc';
import { ref, computed, h, createSSRApp, createRenderer, nextTick, markRaw } from 'vue';
import { renderToString } from '@vue/server-renderer';
import JSZip from 'jszip';
import { loadSfc } from './helpers/loadSfc.mjs';

let vite, downloads, ResultSection, HeroSection, PlatformGrid, DownloadCard, platforms, parser, mediaSources, mediaContract, selectionModule, configuration, youtubeHelperCore;
let clicked, blobs, fetched, nativeFrames;
const originals = { fetch: globalThis.fetch, document: globalThis.document, window: globalThis.window, location: globalThis.location, cryptoDescriptor: Object.getOwnPropertyDescriptor(globalThis, 'crypto'), createObjectURL: URL.createObjectURL, revokeObjectURL: URL.revokeObjectURL };
before(async () => {
  vite = await createServer({
    server: { middlewareMode: true, ws: false, hmr: false, watch: null }, appType: 'custom',
    plugins: [{
      name: 'ui-download-acknowledgements',
      enforce: 'pre',
      transform(code, id) {
        if (/[\\/]composables[\\/]useMediaDownload\.ts$/.test(id)) return code.replaceAll('"../downloads/streaming"', '"virtual:ui-download-streaming"').replaceAll('"../downloads/manager"', '"virtual:ui-download-manager"');
      },
      resolveId(id) { if (id === 'virtual:ui-download-streaming') return '\0ui-download-streaming'; if (id === 'virtual:ui-download-manager') return '\0ui-download-manager'; },
      load(id) {
        if (id === '\0ui-download-manager') return `import { downloadManager as actual } from '/src/downloads/manager.ts';
          export const downloadManager = { run: (...args) => (globalThis.__uiDownloadManager || actual).run(...args) };`;
        if (id !== '\0ui-download-streaming') return;
        return `import * as actual from '/src/downloads/streaming.ts';
          export const cancelStreaming = (...args) => (globalThis.__uiDownloadStreaming?.cancelStreaming || actual.cancelStreaming)(...args);
          export const queryStreaming = (...args) => (globalThis.__uiDownloadStreaming?.queryStreaming || actual.queryStreaming)(...args);
          export const hasStreamingTask = (...args) => (globalThis.__uiDownloadStreaming?.hasStreamingTask || actual.hasStreamingTask)(...args);
          export const reconnectStreaming = (...args) => (globalThis.__uiDownloadStreaming?.reconnectStreaming || actual.reconnectStreaming)(...args);
          export const forgetStreaming = (...args) => (globalThis.__uiDownloadStreaming?.forgetStreaming || actual.forgetStreaming)(...args);`;
      },
    }],
  });
  downloads = await vite.ssrLoadModule('/src/composables/useMediaDownload.ts');
  // The production coordinator stays lazy; preload it here so assertions measure transfers, not Vite compilation.
  await vite.ssrLoadModule('/src/downloads/manager.ts');
  await vite.ssrLoadModule('/src/downloads/routeProbe.ts');
  await vite.ssrLoadModule('/src/utils/segmentDownload.ts');
  await vite.ssrLoadModule('/src/services/tbvideo.ts');
  await vite.ssrLoadModule('/src/services/secureApiClient.ts');
  await vite.ssrLoadModule('/src/utils/parseHelpers.ts');
  ResultSection = (await vite.ssrLoadModule('/src/components/ResultSection.vue')).default;
  HeroSection = (await vite.ssrLoadModule('/src/components/HeroSection.vue')).default;
  PlatformGrid = (await vite.ssrLoadModule('/src/components/PlatformGrid.vue')).default;
  DownloadCard = (await vite.ssrLoadModule('/src/components/DownloadCard.vue')).default;
  mediaContract = await vite.ssrLoadModule('/src/utils/mediaContract.ts');
  selectionModule = await vite.ssrLoadModule('/src/composables/useVideoSelection.ts');
  configuration = await vite.ssrLoadModule('/src/services/apiConfig.ts');
  mediaSources = await vite.ssrLoadModule('/src/utils/mediaSources.ts');
  youtubeHelperCore = await vite.ssrLoadModule('/src/utils/youtubeHelperCore.js');
  platforms = await vite.ssrLoadModule('/src/utils/platforms.ts');
  parser = await vite.ssrLoadModule('/src/composables/useVideoParser.ts');
  globalThis.window = { setTimeout, clearTimeout, addEventListener() {}, removeEventListener() {} };
  globalThis.location = { href: 'https://snap.dokitool.com/', origin: 'https://snap.dokitool.com' };
  Object.defineProperty(globalThis, 'crypto', { configurable: true, value: webcrypto });
  const docListeners = new Map();
  globalThis.document = {
    body: { appendChild(element) { if (element.tag === 'iframe') nativeFrames.push(element); }, style: {} },
    addEventListener(type, fn) { if (!docListeners.has(type)) docListeners.set(type, new Set()); docListeners.get(type).add(fn); },
    removeEventListener(type, fn) { docListeners.get(type)?.delete(fn); },
    createElement(tag) {
      const elListeners = new Map();
      return {
        tag,
        setAttribute(name, value) { this[name] = value; },
        addEventListener(type, fn) { if (!elListeners.has(type)) elListeners.set(type, new Set()); elListeners.get(type).add(fn); },
        removeEventListener(type, fn) { elListeners.get(type)?.delete(fn); },
        click() {
          const event = {
            type: 'click',
            target: this,
            currentTarget: this,
            bubbles: true,
            cancelable: true,
            defaultPrevented: false,
            preventDefault() { this.defaultPrevented = true; },
          };
          for (const fn of [...(elListeners.get('click') || [])]) {
            event.currentTarget = this;
            fn.call(this, event);
          }
          for (const fn of [...(docListeners.get('click') || [])]) {
            event.currentTarget = globalThis.document;
            fn.call(globalThis.document, event);
          }
          if (!event.defaultPrevented) {
            clicked.push({ href: this.href, filename: this.download, target: this.target, rel: this.rel, referrerPolicy: this.referrerPolicy });
          }
        },
        remove() {},
      };
    },
  };
  URL.createObjectURL = (blob) => { blobs.push(blob); return `blob:test-${blobs.length}`; };
  URL.revokeObjectURL = () => {};
});
beforeEach(() => {
  clicked = []; blobs = []; fetched = []; nativeFrames = [];
  globalThis.fetch = async (url) => { fetched.push(url); return new Response(new Uint8Array([1, 2, 3, 4]), { headers: { 'content-type': 'video/mp4', 'content-length': '4' } }); };
});
after(async () => {
  Object.assign(globalThis, { fetch: originals.fetch, document: originals.document, window: originals.window, location: originals.location });
  if (originals.cryptoDescriptor) Object.defineProperty(globalThis, 'crypto', originals.cryptoDescriptor);
  else delete globalThis.crypto;
  URL.createObjectURL = originals.createObjectURL; URL.revokeObjectURL = originals.revokeObjectURL;

  await vite?.close();
});

// These historical scenario inputs are test factories only. Production consumes
// exclusively the unified item contract; fixtures encode the server's decision.
function fixtureItem(input, index = 1, type = 'video') {
  if (input.variants || input.state) return input;
  const id = `item-${input.index || index}`;
  if (!input.url && (input._cid || input._bvid)) return { id, type, index:input.index || index, title:input.title, state:'deferred', default:null, default_unavailable_reason:'needs_resolve', resolve_url:`/api/resolve?token=${id}` };
  const candidates = [input, ...(input.video_backup || [])].filter(source => source.url);
  const groups = new Map();
  for (const source of candidates) {
    const key = JSON.stringify([source.width,source.height,source.bit_rate,source.codec,source.quality]);
    const variant = groups.get(key) || { id:`v${groups.size}`, metadata:{width:source.width,height:source.height,bitrate_bps:source.bit_rate,video_codec:source.codec,duration_ms:source.duration ? source.duration * 1000 : undefined,extension:type === 'image' ? 'jpg' : 'mp4'}, delivery:{kind:'file',sources:[]} };
    if (source.quality && source.quality !== 'original') variant.label = source.quality;
    variant.delivery.sources.push({id:`s${variant.delivery.sources.length}`,url:source.playback_url || source.url,...(source.playback_url || source.url.startsWith('/api/') ? {access:'relay'} : {}),...(source.size ? {size_bytes:source.size} : {})});
    groups.set(key,variant);
  }
  const variants = [...groups.values()];
  if (!variants.length) return {id,type,state:'unavailable',default:null,default_unavailable_reason:'unavailable',error:{code:'UNAVAILABLE',message:'资源不可用'}};
  const source = variants[0].delivery.sources[0];
  return {id,type,index:input.index || index,title:input.title,source_url:input._sourceUrl,variants,default:{variant_id:variants[0].id,source_id:source.id,url:source.url,...(source.access ? {access:source.access} : {})}};
}
function fixture(input) {
  if (input?.items) return input;
  const items = (input.videos?.length ? input.videos : input.url ? [input] : []).map((item,index)=>fixtureItem(item,index+1));
  const liveCovers = new Set((input.live_photo || []).map(item=>item.image));
  for (const [index,url] of (input.images || []).entries()) if (!liveCovers.has(url)) { const item=fixtureItem({url},index+1,'image'); item.id=`image-${index+1}`; items.push(item); }
  for (const [index,pair] of (input.live_photo || []).entries()) items.push({id:`live-${index+1}`,type:'live_photo',variants:[{id:'pair',delivery:{kind:'pair',resources:[{id:'image',role:'image',metadata:{extension:'jpg'},delivery:{kind:'file',sources:[{url:pair.image}]}},{id:'motion',role:'motion',metadata:{extension:'mp4'},delivery:{kind:'file',sources:[{url:pair.video}]}}]}}],default:null,default_unavailable_reason:'processing_required'});
  const statistics = Object.fromEntries(Object.entries(input.extra?.statistics || {}).map(([key,value])=>[({digg_count:'likes',play_count:'plays',comment_count:'comments',share_count:'shares',collect_count:'saves'})[key] || key,{value}]));
  return {platform:'fixture',title:input.title,source_url:input._sourceUrl,items,default_item_id:items[0]?.id,author:input.author ? {...input.author,avatar:input.author.avatar ? {url:input.author.avatar} : undefined} : undefined,published_at:input.extra?.create_time ? new Date(input.extra.create_time*1000).toISOString() : undefined,statistics,tags:(input.extra?.hashtags || []).map(tag=>tag.name)};
}
function harness(data, resolver, selectionFactory) {
  const result = ref(fixture(data)), toasts = [];
  const store = {
    get resultData() { return result.value; }, set resultData(value) { result.value = fixture(value); selection.syncResult(); }, resultVersion:1,downloads:[],
    addDownload(input) { const id=this.downloads.length+1;this.downloads.push({id,...input});return id; },
    updateDownload(id,changes) { Object.assign(this.downloads.find(item=>item.id===id),changes); },
    replaceItem(item) { result.value = {...result.value,items:result.value.items.map(old=>old.id===item.id?item:old)}; },
    cancelDownload(id) { const task=this.downloads.find(item=>item.id===id);task.abortController?.abort();task.status='cancelled'; },
    removeDownload(id) {this.downloads=this.downloads.filter(item=>item.id!==id);},
    clearCompletedDownloads() {this.downloads=this.downloads.filter(item=>!['completed','failed','cancelled','handed-off','interrupted'].includes(item.status));}
  };
  const selection = markRaw(selectionModule.useVideoSelection({videoStore:store})); selection.syncResult();
  if (selectionFactory) selection.selectIndex(selectionFactory(store).selectedIndex.value);
  const currentVideoUrl = computed({get:()=>selection.currentVideoUrl.value,set:url=>{
    if (!url) {selection.resetDefault();return;}
    const item=selection.currentVideo.value;
    for (const variant of item?.variants || []) if (variant.delivery.kind==='file') for (const source of variant.delivery.sources) if(mediaContract.sourceUrl(source)===url || source.url===url) {selection.choose({variant_id:variant.id,source_id:source.id});return;}
    throw new Error('Test must explicitly declare its selected source');
  }});
  const resolveItem = async (item,signal,options) => { const resolved=await resolver?.(item,signal,options); if (!resolved) throw new Error('解析失败'); return resolved.variants || resolved.state ? resolved : {...fixtureItem(resolved,item.index),id:item.id}; };
  const instance = downloads.useMediaDownload({videoStore:store,selection,resolveItem,showToast:(...args)=>toasts.push(args)});
  return {store,currentVideoUrl,instance,toasts,selection};
}
function resultProps(data, locale='zh-CN') { const context=harness(data);return {resultData:context.store.resultData,selection:context.selection,resultVersion:context.store.resultVersion,locale,formatNumber:String,formatDuration:String}; }
async function settled(task) {
  for (let i = 0; i < 300; i++) {
    if (['completed', 'failed', 'cancelled', 'handed-off', 'interrupted', 'manual'].includes(task.status)) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error('download did not settle');
}
async function waitUntil(predicate) {
  for (let i = 0; i < 300; i++) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 2));
  }
  throw new Error('expected asynchronous stage was not reached');
}
const base = { title: '示例', images: [], live_photo: [], video_backup: [], music: {}, extra: {}, url: 'https://media.test/main.mp4' };

test('all sixteen online catalog platforms are visible in Supported_Platforms while HeroSection renders fixed popular tabs; unsupported platform claims are absent', async () => {
  assert.deepEqual(platforms.supportedPlatforms.value.map((item) => item.id), [
    'douyin', 'kuaishou', 'bilibili', 'xiaohongshu', 'toutiao', 'weibo', 'pipixia', 'pipigx', 'zuiyou', 'pinterest', 'tiktok',
    'x', 'youtube', 'instagram', 'facebook', 'tumblr',
  ]);
  const heroHtml = await renderToString(createSSRApp({ render: () => h(HeroSection, { locale: 'zh-CN', currentPlatform: 'all' }) }));
  const gridHtml = await renderToString(createSSRApp({ render: () => h(PlatformGrid, { locale: 'zh-CN' }) }));
  for (const platform of platforms.supportedPlatforms.value) assert.ok(gridHtml.includes(platform.name));
  for (const name of ['微视', '西瓜视频', '好看视频', '火山小视频', 'Dailymotion']) {
    assert.ok(!heroHtml.includes(name));
    assert.ok(!gridHtml.includes(name));
  }
  // Issue #48 [P2-2]: English PlatformGrid & FaqSection render zero CJK characters (uses platformEnName)
  const enGridHtml = await renderToString(createSSRApp({ render: () => h(PlatformGrid, { locale: 'en' }) }));
  assert.equal(/[\u4e00-\u9fff]/.test(enGridHtml), false, `EN PlatformGrid must contain zero CJK characters, found: ${enGridHtml.match(/[\u4e00-\u9fff]+/g)}`);
  const FaqSection = (await vite.ssrLoadModule('/src/components/FaqSection.vue')).default;
  const enFaqHtml = await renderToString(createSSRApp({ render: () => h(FaqSection, { locale: 'en' }) }));
  assert.equal(/[\u4e00-\u9fff]/.test(enFaqHtml), false, `EN FaqSection must contain zero CJK characters, found: ${enFaqHtml.match(/[\u4e00-\u9fff]+/g)}`);
  assert.match(enFaqHtml, /aria-expanded="false"/);
  assert.ok(enFaqHtml.includes('No login or site cookies'), 'EN FaqSection must include zero-cookie privacy FAQ in SSR');

  const HeaderNav = (await vite.ssrLoadModule('/src/components/HeaderNav.vue')).default;
  const enHeaderHtml = await renderToString(createSSRApp({ render: () => h(HeaderNav, { locale: 'en', isDark: false }) }));
  assert.match(enHeaderHtml, /aria-label="DokiTool Video Parser"/, 'EN HeaderNav brand link must localize aria-label');
  assert.equal(/aria-label="[^"]*[\u4e00-\u9fff]/.test(enHeaderHtml), false, 'EN HeaderNav must not emit Chinese aria-label');

  const { createPinia, setActivePinia } = await import('pinia');
  const { useVideoStore } = await vite.ssrLoadModule('/src/stores/video.ts');
  const pinia = createPinia();
  setActivePinia(pinia);
  const store = useVideoStore(pinia);
  store.showProgress = true;
  store.progressText = '';
  store.progressPercent = 42;
  store.progressStatus = 'Downloading...';
  store.toasts = [{ id: 1, type: 'info', message: 'Ready' }];

  const ProgressModal = (await vite.ssrLoadModule('/src/components/ProgressModal.vue')).default;
  const progressCtx = {};
  const progressApp = createSSRApp({ render: () => h(ProgressModal, { locale: 'en' }) });
  progressApp.use(pinia);
  await renderToString(progressApp, progressCtx);
  const progressHtml = progressCtx.teleports?.body || '';
  assert.match(progressHtml, /role="dialog"[^>]*aria-modal="true"/);
  assert.match(progressHtml, /role="progressbar"[^>]*aria-valuenow="42"/);
  assert.ok(progressHtml.includes('Download Progress') && progressHtml.includes('Cancel Download'));
  assert.equal(/[\u4e00-\u9fff]/.test(progressHtml), false, 'EN ProgressModal must contain zero CJK characters');

  const ToastContainer = (await vite.ssrLoadModule('/src/components/ToastContainer.vue')).default;
  const toastApp = createSSRApp({ render: () => h(ToastContainer, { locale: 'en' }) });
  toastApp.use(pinia);
  const toastHtml = await renderToString(toastApp);
  assert.match(toastHtml, /aria-label="Dismiss notification"/);
  assert.equal(/[\u4e00-\u9fff]/.test(toastHtml), false, 'EN ToastContainer must contain zero CJK characters');
});

test('mixed live results retain the complete image gallery and honest metadata', async () => {
  const data = { ...base, type: 'live', author: { name: '作者' }, images: ['https://media.test/static.jpg', 'https://media.test/live.jpg'], live_photo: [{ image: 'https://media.test/live.jpg', video: 'https://media.test/live.mp4' }], extra: { create_time: 1786603757, statistics: { digg_count: 0 }, hashtags: [{ name: '测试话题' }] }, quality: 'original', width: 2160, height: 3840, codec: 'hevc' };
  const render = (value) => renderToString(createSSRApp({ render: () => h(ResultSection, resultProps(value)) }));
  const html = await render(data);
  assert.match(html, /rs-card--gallery/); assert.match(html, /rs-card--live/);
  assert.match(html, /https:\/\/media.test\/static.jpg/);
  assert.match(html, /获赞 0/); assert.match(html, /数据/); assert.match(html, /标签/); assert.match(html, /画质选项/);
  assert.doesNotMatch(html, /未知时间/);
  const unknown = await render({ ...data, extra: {} });
  assert.doesNotMatch(unknown, /获赞 0/);
  const videoHtml = await render({ ...data, type: 'video' });
  assert.match(videoHtml, /2160p/);
  assert.doesNotMatch(videoHtml, /原画/); // An unverified label must not imply original quality.
});

test('checkbox change toggles once and checkbox key events do not select the episode', async () => {
  const source = await readFile(new URL('../src/components/VideoPlaylist.vue', import.meta.url), 'utf8');
  const { descriptor } = parse(source);
  const script = compileScript(descriptor, { id: 'playlist-test', inlineTemplate: true });
  const code = await transformWithEsbuild(script.content, 'VideoPlaylist.ts', { loader: 'ts', format: 'cjs' });
  const module = { exports: {} };
  const require = createRequire(import.meta.url);
  new Function('require', 'module', 'exports', code.code)(
    (id) => id === './AppIcon.vue' ? { __esModule:true,default:{render:()=>h('i')} } : id === '../utils/mediaContract' ? mediaContract : id === '../utils/mediaSources' ? mediaSources : id === '../services/apiConfig' ? configuration : id === '../core/media' ? { isRefererBlockedWebImageUrl: () => false } : require(id),
    module, module.exports,
  );
  const element = (type) => ({ type, props: {}, children: [], parent: null });
  const renderer = createRenderer({
    createElement: element, createText: (text) => ({ type: '#text', text }), createComment: (text) => ({ type: '#comment', text }),
    setText(node, text) { node.text = text; }, setElementText(node, text) { node.text = text; },
    parentNode: (node) => node.parent, nextSibling: () => null,
    insert(node, parent) { node.parent = parent; parent.children.push(node); }, remove() {},
    patchProp(node, key, _, value) { node.props[key] = value; },
  });
  let toggles = 0, selections = 0;
  const root = element('root');
  renderer.createApp(module.exports.default, { videos: [fixtureItem({index:1,url:'https://media.test/video.mp4'})], currentIndex: 0, total: 2, onToggle: () => toggles++, onSelect: () => selections++ }).mount(root);
  await nextTick();
  const find = (node, type) => node.type === type ? node : node.children?.map((child) => find(child, type)).find(Boolean);
  const input = find(root, 'input'), label = input.parent;
  label.props.onClick({ stopPropagation() {} });
  input.props.onChange({ stopPropagation() {} });
  assert.equal(toggles, 1);
  const card = label.parent;
  card.props.onKeydown({ key: ' ', target: input, currentTarget: card, preventDefault() {} });
  assert.equal(selections, 0);
});

async function mountResultPlayer(data, locale = 'zh-CN') {
  const CompiledResultSection = await loadSfc(
    new URL('../src/components/ResultSection.vue', import.meta.url),
    {
      modules: {
        './AppIcon.vue': { default: { render: (_, { attrs }) => h('i', attrs) } },
        '../utils/mediaSources': mediaSources,
        '../utils/mediaContract': mediaContract,
        '../utils/youtubeHelperCore': youtubeHelperCore,
        '../services/apiConfig': configuration,
      },
    },
  );
  const element = (type, text = '') => markRaw({ type, text, props: {}, children: [], parent: null, style: {}, removeAttribute() {} });
  const portal = element('portal');
  const detach = (node) => {
    if (node.parent) node.parent.children = node.parent.children.filter((item) => item !== node);
    node.parent = null;
  };
  const renderer = createRenderer({
    querySelector: () => portal,
    createElement: element, createText: (text) => element('#text', text), createComment: (text) => element('#comment', text),
    setText(node, text) { node.text = text; }, setElementText(node, text) { node.text = text; node.children = []; },
    parentNode: (node) => node.parent,
    nextSibling: (node) => node.parent?.children[node.parent.children.indexOf(node) + 1] ?? null,
    insert(node, parent, anchor) { detach(node); node.parent = parent; const index = parent.children.indexOf(anchor); parent.children.splice(index < 0 ? parent.children.length : index, 0, node); },
    remove: detach,
    patchProp(node, key, _, value) { node.props[key] = value; if (key === 'src') node.src = value; },
  });
  const state = ref(resultProps(data,locale));
  state.value.onSwitchVideo = choice => state.value.selection.choose(choice);
  const root = element('root');
  const app = renderer.createApp({ render: () => h(CompiledResultSection, state.value) });
  app.mount(root); await nextTick();
  const find = (node, match) => match(node) ? node : node.children.map((child) => find(child, match)).find(Boolean);
  return { state, app, player: () => find(root, (node) => node.type === 'video'),
    copyButton: () => find(root, (node) => node.type === 'button' && node.children.some(child => String(child.props.class).includes('fa-copy'))),
    alert: () => find(root, (node) => node.props.role === 'alert'),
    link: () => find(root, (node) => node.type === 'a'),
    text: (node) => node ? [node.text, ...node.children.map((child) => [child.text, ...child.children.map((part) => part.text)].join(''))].join('') : '',
  };
}

test('media failure appears only after an active player error and recovers when switching or loading', async () => {
  const original = 'https://weibo.com/tv/show/1034:123';
  const view = await mountResultPlayer({ ...base, type:'video',_sourceUrl:original,video_backup:[{url:'https://media.test/backup.mp4',quality:'720p'}] });
  try {
    assert.equal(view.alert(), undefined);
    const firstPlayer = view.player(); firstPlayer.currentSrc = firstPlayer.src;
    firstPlayer.props.onError({ currentTarget: firstPlayer }); await nextTick();
    assert.match(view.text(view.alert()), /该视频源无法在本站直接播放/);
    assert.equal(view.link().props.href, original);
    assert.equal(view.link().props.rel, 'noopener noreferrer');
    view.state.value.selection.choose({variant_id:'v1',source_id:'s0'}); await nextTick();
    assert.equal(view.alert(), undefined);
    const secondPlayer = view.player(); assert.notEqual(firstPlayer, secondPlayer); secondPlayer.currentSrc = secondPlayer.src;
    firstPlayer.props.onError({ currentTarget: firstPlayer }); await nextTick();
    assert.equal(view.alert(), undefined, 'a removed player cannot show an error for its replacement');
    secondPlayer.props.onError({ currentTarget: secondPlayer }); await nextTick();
    assert.ok(view.alert());
    firstPlayer.props.onLoadeddata({ currentTarget: firstPlayer }); await nextTick();
    assert.ok(view.alert(), 'a stale success cannot hide the current failure');
    secondPlayer.props.onLoadeddata({ currentTarget: secondPlayer }); await nextTick();
    assert.equal(view.alert(), undefined);
  } finally { view.app.unmount(); }
});

test('multi-P media errors use stable work identity and never expose unsafe original links', async () => {
  const view = await mountResultPlayer({ ...base, type: 'video', _sourceUrl: 'https://www.bilibili.com/video/BV1234567890?p=2',
    videos: [{ index: 2, url: base.url }, { index: 3, url: 'https://media.test/p3.mp4' }] }, 'en');
  try {
    let player = view.player(); player.currentSrc = player.src;
    player.props.onError({ currentTarget: player }); await nextTick();
    assert.match(view.text(view.alert()), /This source cannot play directly here/);
    assert.equal(view.link().props.href, 'https://www.bilibili.com/video/BV1234567890?p=2');
    for (const unsafe of ['javascript:alert(1)', 'https://user:secret@example.com/', 'not a URL']) {
      view.state.value = {...view.state.value,resultVersion:(view.state.value.resultVersion||0)+1,resultData:{...view.state.value.resultData,source_url:unsafe}}; await nextTick();
      assert.equal(view.alert(), undefined, 'new work clears the old error even when its media URL matches');
      player = view.player(); player.currentSrc = player.src;
      player.props.onError({ currentTarget: player }); await nextTick();
      assert.ok(view.alert()); assert.equal(view.link(), undefined);
    }
  } finally { view.app.unmount(); }
});

test('download uses the same selected source as preview', async () => {
  const { instance, currentVideoUrl, store } = harness({ ...base, video_backup: [{ url: 'https://media.test/backup.mp4' }] });
  currentVideoUrl.value = 'https://media.test/backup.mp4';
  await instance.downloadMainVideo();
  await settled(store.downloads[0]);
  assert.equal(store.downloads[0].status, 'completed');
  assert.ok(fetched.length > 0); assert.ok(fetched.every((url) => url === currentVideoUrl.value));
});

test('relay preview, copy and download consume the identical signed source', async () => {
  const data=fixture({...base,playback_url:'/api/media/weibo?ticket=main.signature',video_backup:[{url:'https://cdn.test/other',playback_url:'/api/media/weibo?ticket=alternate.signature',quality:'720p'}]});
  const {instance,currentVideoUrl,store,selection}=harness(data); selection.choose({variant_id:'v1',source_id:'s0'});
  const html=await renderToString(createSSRApp({render:()=>h(ResultSection,{...resultProps(data),selection})}));
  assert.match(html,/当前通过本站媒体服务播放与下载/);assert.ok(html.includes('ticket=alternate.signature'));
  const view=await mountResultPlayer(data); let copied;
  try {view.state.value.selection.choose({variant_id:'v1',source_id:'s0'});view.state.value.onCopyUrl=url=>copied=url;await nextTick();assert.equal(view.player().src,currentVideoUrl.value);view.copyButton().props.onClick();assert.equal(copied,currentVideoUrl.value);}
  finally {view.app.unmount();}
  await instance.downloadMainVideo();await settled(store.downloads[0]);assert.equal(store.downloads[0].status,'completed');assert.ok(fetched.every(url=>url===currentVideoUrl.value));
});

test('a failed lazy episode never produces an empty ZIP; retry re-resolves it', async () => {
  let succeeds = false;
  const { instance, store } = harness(base, async () => succeeds ? { url: 'https://media.test/p2.mp4' } : null);
  await instance.downloadVideosAsZip([fixtureItem({index:2,url:'',_cid:'222'})]);
  assert.equal(store.downloads[0].status, 'failed'); assert.equal(clicked.length, 0);
  succeeds = true;
  instance.handleRetryDownload(store.downloads[0].id);
  await settled(store.downloads[0]);
  assert.equal(store.downloads.length, 1); assert.equal(store.downloads[0].status, 'completed');
  const zip = await JSZip.loadAsync(await blobs.at(-1).arrayBuffer());
  assert.equal(Object.keys(zip.files).length, 1);
});

test('ZIP cancellation aborts fetch; retry keeps the original resource snapshot', async () => {
  const oldUrl = 'https://media.test/old.jpg';
  const oldUrl2 = 'https://media.test/old-2.jpg';
  const { instance, store } = harness({ ...base, url: null, images: [oldUrl, oldUrl2] });
  let capturedSignal;
  globalThis.fetch = async (_, { signal }) => new Promise((resolve, reject) => {
    capturedSignal = signal;
    signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
  });
  const pending = instance.downloadAllMedia('images');
  await waitUntil(() => capturedSignal);
  instance.handleCancelDownload(store.downloads[0].id);
  await pending;
  assert.ok(capturedSignal.aborted); assert.equal(store.downloads[0].status, 'cancelled'); assert.equal(clicked.length, 0);
  store.resultData = { ...base, images: ['https://media.test/new.jpg', 'https://media.test/new-2.jpg'] };
  globalThis.fetch = async (url) => { fetched.push(url); return new Response(new Uint8Array([1, 2]), { headers: { 'content-type': 'image/webp' } }); };
  instance.handleRetryDownload(store.downloads[0].id);
  await settled(store.downloads[0]);
  assert.equal(store.downloads[0].status, 'completed'); assert.deepEqual(fetched, [oldUrl, oldUrl2]);
  const zip = await JSZip.loadAsync(await blobs.at(-1).arrayBuffer());
  assert.equal(Object.keys(zip.files).length,2);assert.match(Object.keys(zip.files)[0],/\.jpg$/);
});

test('all-media ZIP keeps distinct images and deduplicates live covers', async () => {
  const { instance, store } = harness({ ...base, url: null, images: ['https://one.test/a.jpg', 'https://two.test/a.jpg'], live_photo: [{ image: 'https://one.test/a.jpg', video: 'https://media.test/live.mp4' }] });
  await instance.downloadAllMedia();
  assert.equal(store.downloads[0].status, 'completed');
  const zip = await JSZip.loadAsync(await blobs.at(-1).arrayBuffer());
  assert.equal(Object.keys(zip.files).length,3);assert.equal(Object.keys(zip.files).filter(name=>name.endsWith('.jpg')).length,2);assert.equal(Object.keys(zip.files).filter(name=>name.endsWith('.mp4')).length,1);
  assert.equal(fetched.filter((url) => url === 'https://one.test/a.jpg').length, 1);
});


test('explicit variant switching preserves every original variant and its metadata', () => {
  const data=fixture({...base,width:2160,height:3840,bit_rate:3000000,codec:'hevc',video_backup:[{url:'https://media.test/lower.mp4',width:720,height:1280,codec:'h264'}]});
  const {store,selection}=harness(data);const before=JSON.stringify(store.resultData);
  selection.choose({variant_id:'v1'});assert.equal(selection.currentTarget.value.variant.metadata.width,720);assert.equal(selection.currentTarget.value.variant.metadata.bitrate_bps,undefined);
  selection.resetDefault();assert.equal(selection.currentTarget.value.variant.metadata.width,2160);assert.equal(JSON.stringify(store.resultData),before);
});

const sourceMetadata = { width: 2160, height: 3840, bit_rate: 5000000, codec: 'hevc', quality: '2160p' };
const retryData = () => ({ ...base, ...sourceMetadata, video_backup: [
  { ...sourceMetadata, url: 'https://media.test/same-1.mp4' },
  { ...sourceMetadata, url: 'https://media.test/same-2.mp4' },
  { ...sourceMetadata, url: 'https://media.test/same-3.mp4' },
  { url: 'https://media.test/lower.mp4', width: 720, height: 1280, bit_rate: 1000000, codec: 'h264', quality: '720p' },
] });
const sampleResponse = () => new Response(new Uint8Array([1, 2, 3, 4]), { headers: { 'content-type': 'video/mp4', 'content-length': '4' } });

/** One shared media/attachment probe precedes complete-file delivery. */
function mockFileTransfer(transfer) {
  const probes = [];
  globalThis.fetch = async (url, options = {}) => {
    if (!probes.length) { probes.push(url); return sampleResponse(); }
    return transfer(url, options);
  };
  return probes;
}

test('file download retries at most three matching-quality routes and synchronizes the successful selection', async () => {
  const { instance, store, currentVideoUrl } = harness(retryData());
  const transfers = [];
  const probes = mockFileTransfer(async (url) => {
    transfers.push(url);
    if (url !== 'https://media.test/same-2.mp4') throw new TypeError('unavailable');
    return sampleResponse();
  });
  await instance.downloadMainVideo(); await settled(store.downloads[0]);
  assert.deepEqual(probes, [base.url]);
  assert.deepEqual(transfers, [base.url, 'https://media.test/same-1.mp4', 'https://media.test/same-2.mp4']);
  assert.equal(store.downloads[0].status, 'completed');
  assert.equal(currentVideoUrl.value, 'https://media.test/same-2.mp4');
  assert.equal(store.downloads[0].url, currentVideoUrl.value);
  assert.equal(store.downloads[0].loaded, 4);
  assert.equal(store.downloads[0].speed, 0);
  assert.equal(clicked.length, 1); assert.match(clicked[0].href, /^blob:/);
});

test('each ordinary download checks its declared file bytes on the route actually read', async () => {
  const data = fixture(retryData());
  const sources = data.items[0].variants[0].delivery.sources;
  sources[0].size_bytes = 3;
  sources[1].size_bytes = 4;
  const transferred = [];
  mockFileTransfer(async url => {
    transferred.push(url);
    const response = new Response(new Uint8Array([1, 2, 3, 4]), {
      headers: { 'content-type': 'video/mp4', 'content-length': '2' },
    });
    Object.defineProperty(response, 'type', { value: 'cors' });
    return response;
  });
  const { instance, store } = harness(data);
  await instance.downloadMainVideo();
  await settled(store.downloads[0]);
  assert.deepEqual(transferred, [sources[0].url, sources[1].url]);
  assert.equal(store.downloads[0].status, 'completed');
  assert.equal(store.downloads[0].loaded, 4);
  assert.equal(store.downloads[0].total, 4);
});

test('failed routes do not open popups; a deliberate browser handoff stays distinct from completion', async () => {
  const { instance, store } = harness(retryData());
  const transfers = [];
  const probes = mockFileTransfer(async (url) => { transfers.push(url); throw new TypeError('CORS'); });
  await instance.downloadMainVideo(); await settled(store.downloads[0]);
  assert.equal(transfers.length, 3);
  assert.deepEqual(probes, [base.url]);
  assert.equal(store.downloads[0].status, 'failed');
  assert.equal(clicked.length, 0);
  instance.handleBrowserDownload(store.downloads[0].id);
  assert.equal(store.downloads[0].status, 'handed-off');
  assert.equal(store.downloads[0].percent, 0);
  assert.deepEqual(clicked.map(({ href, target }) => ({ href, target })), [{ href: 'https://media.test/same-2.mp4', target: '_blank' }]);
  const tasks = [store.downloads[0], { id: 2, status: 'completed', show: true }, { id: 3, status: 'cancelled' }, { id: 4, status: 'failed' }];
  const html = await renderToString(createSSRApp({ render: () => h(DownloadCard, { downloads: tasks }) }));
  assert.doesNotMatch(html, /全部完成/);
  assert.match(html, /浏览器处理 1/); assert.match(html, /完成 1/); assert.match(html, /失败 1/); assert.match(html, /取消 1/);
  assert.match(html, /本站无法追踪/);
  instance.handleClearCompleted('all'); assert.equal(store.downloads.length, 0);
});

test('the resolved file format reaches the download even when the CDN offers an MP4 filename', async () => {
  for (const [evidence, transport, suffix] of [['probe', 'browser_blob', 'mov'], ['unknown', 'browser_native', 'mp4']]) {
    const data = fixture(base);
    data.items[0].variants[0].metadata = { container: 'mov', extension: 'mov', mime_type: 'video/quicktime', evidence };
    const { instance, store } = harness(data);
    globalThis.fetch = async () => new Response(new Uint8Array([1, 2, 3, 4]), { headers: {
      'content-type': 'video/mp4', 'content-length': '4', 'content-disposition': 'attachment; filename="upstream.mp4"',
    } });
    await instance.downloadMainVideo(); await settled(store.downloads[0]);
    assert.equal(store.downloads[0].transport, transport);
    assert.ok(store.downloads[0].filename.endsWith('.' + suffix));
    if (evidence === 'probe') assert.equal(blobs.at(-1).type, 'video/quicktime');
  }
});

test('eligible native attachment hands off once without Blob progress or a false completed state', async () => {
  const { instance, store } = harness(base);
  let qualificationRequests = 0;
  globalThis.fetch = async (_url, options) => {
    qualificationRequests++;
    return new Response(new Uint8Array([1, 2, 3, 4]), { headers: { 'content-type': 'video/mp4', 'content-length': '4', 'content-disposition': 'attachment; filename="upstream.mp4"' } });
  };
  await instance.downloadMainVideo(); await settled(store.downloads[0]);
  assert.equal(qualificationRequests, 1); assert.equal(blobs.length, 0);
  assert.equal(store.downloads[0].transport, 'browser_native'); assert.equal(store.downloads[0].status, 'handed-off');
  assert.equal(store.downloads[0].percent, 0);
  assert.equal(clicked.length, 0);
  assert.equal(nativeFrames.length, 1); assert.equal(nativeFrames[0].src, base.url);
  assert.equal(nativeFrames[0].sandbox, 'allow-downloads');
  assert.equal(store.downloads[0].filename, 'upstream.mp4');
  const html = await renderToString(createSSRApp({ render: () => h(DownloadCard, { downloads: store.downloads }) }));
  assert.match(html, /本站无法追踪/); assert.doesNotMatch(html, /全部完成|100%/);
});

test('bulk history clearing removes only confirmed ended tasks while active and uncertain tasks remain', async () => {
  const { instance, store } = harness(base);
  const ids = {
    completed: store.addDownload({ status: 'completed', filename: 'done.mp4' }),
    cancelled: store.addDownload({ status: 'cancelled', filename: 'cancelled.mp4' }),
    failed: store.addDownload({ status: 'failed', filename: 'failed.mp4' }),
    active: store.addDownload({ status: 'downloading', filename: 'live.mp4', abortController: new AbortController() }),
    queued: store.addDownload({ status: 'queued', filename: 'queued.mp4' }),
    uncertain: store.addDownload({ status: 'cancelled', observation: 'unknown', filename: 'unconfirmed.mp4' }),
  };
  const activeSignal = store.downloads.find(task => task.id === ids.active).abortController.signal;
  await instance.handleClearCompleted('all');
  assert.deepEqual(store.downloads.map(task => task.id), [ids.active, ids.queued, ids.uncertain]);
  assert.equal(activeSignal.aborted, false);
  assert.equal(store.downloads.find(task => task.id === ids.uncertain).observation, 'unknown');
  assert.equal(fetched.length, 0);
});

test('queued cards remain cancellable and interrupted cards never claim completion or invent a retry URL', async () => {
  const render = downloads => renderToString(createSSRApp({ render: () => h(DownloadCard, { downloads }) }));
  const queued = await render([{ id: 1, status: 'queued', statusText: '排队中...', filename: 'queue.mp4', transport: 'browser_streaming' }]);
  assert.match(queued, /排队中|1 个进行中/); assert.match(queued, /title="取消"/);
  assert.doesNotMatch(queued, /清除已结束|全部完成|title="重试"/);
  const interrupted = { id: 2, deliveryId: 'lost-worker', transport: 'browser_streaming', status: 'interrupted', statusText: '下载连接已中断', filename: 'lost.mp4', url: '', error: '原任务失效，请重新解析' };
  const missing = await render([interrupted]);
  assert.match(missing, /连接中断 1|原任务失效，请重新解析/); assert.match(missing, /清除已结束/);
  assert.doesNotMatch(missing, /全部完成|title="重试"|title="取消"/);
  assert.match(await render([{ ...interrupted, url: base.url }]), /title="重试"/);
});

test('ordinary MP4 shares one preparation probe before its complete-file transfer', async () => {
  const { instance, store } = harness(base);
  await instance.downloadMainVideo(); await settled(store.downloads[0]);
  assert.deepEqual(fetched, [base.url, base.url]);
  assert.equal(blobs.length, 1); assert.equal(await blobs[0].arrayBuffer().then(value => value.byteLength), 4);
});

test('uncertain and stalled downloads preserve progress, allow cancellation, and hide source navigation', async () => {
  const render = item => renderToString(createSSRApp({ render: () => h(DownloadCard, { downloads: [item] }) }));
  const item = { id: 1, status: 'downloading', filename: 'sample.mp4', progressKind: 'bytes',
    loaded: 10 * 1024 ** 2, total: 100 * 1024 ** 2, percent: 10, transferred: 10 * 1024 ** 2,
    elapsed: 7, transferElapsed: 5, averageSpeed: 2 * 1024 ** 2, nativeAvailable: true, url: base.url, workerBuild: 'test-build' };
  for (const observation of [undefined, 'unknown', 'stalled']) {
    const html = await render({ ...item, observation });
    assert.match(html, /10 MB/); assert.match(html, /100 MB/); assert.match(html, /title="取消"/);
    assert.doesNotMatch(html, /打开源链接|title="重试"|清除已结束|下载连接已中断/);
    assert.match(html, /总用时 7.0 秒/); assert.match(html, /传输均速 2 MB\/s/);
    assert.match(html, /data-worker-build="test-build"/);
    if (observation === 'unknown') assert.match(html, /暂时无法获取进度/);
    if (observation === 'stalled') assert.match(html, /传输暂无进展/);
  }
  assert.match(await render({ ...item, status: 'failed' }), /打开源链接/);
  assert.match(await render({ ...item, status: 'cancelled' }), /打开源链接/);
});

test('an unconfirmed cancellation keeps progress and cannot open a second download', async (t) => {
  const { instance, store } = harness(base);
  const controller = new AbortController();
  const id = store.addDownload({ filename: 'sample.mp4', url: base.url, status: 'downloading', transport: 'browser_streaming',
    deliveryId: 'original-task', abortController: controller, nativeAvailable: true, loaded: 1024, total: 4096 });
  await mockStreamingCancellation(t, async () => { throw new Error('temporary communication failure'); });
  await instance.handleCancelDownload(id);
  assert.equal(store.downloads[0].observation, 'unknown');
  assert.equal(store.downloads[0].status, 'downloading'); assert.equal(store.downloads[0].loaded, 1024);
  instance.handleBrowserDownload(id);
  assert.equal(clicked.length, 0); assert.equal(controller.signal.aborted, false);
});

test('a late unknown-start error cannot erase the observed active transfer progress', async (t) => {
  const { instance, store } = harness(base);
  globalThis.__uiDownloadManager = { async run(request, _signal, observe) {
    observe({ id: request.id, transport: 'browser_streaming', status: 'downloading', url: base.url, filename: request.filename,
      loaded: 1024, total: 4096, elapsed: 6, transferElapsed: 4, speed: 256, averageSpeed: 256, observation: 'unknown' });
    const error = new Error('acknowledgement lost'); error.name = 'StreamingStateUnknownError'; throw error;
  } };
  t.after(() => { delete globalThis.__uiDownloadManager; });
  const id = store.addDownload({ filename: 'sample.mp4', url: base.url });
  await instance.downloadFile(base.url, 'sample.mp4', id);
  assert.equal(store.downloads[0].status, 'downloading'); assert.equal(store.downloads[0].observation, 'unknown');
  assert.equal(store.downloads[0].loaded, 1024); assert.equal(store.downloads[0].total, 4096);
});

test('a confirmed cancellation diagnostic survives the page download catch', async t => {
  const { instance, store } = harness(base);
  const reason = 'worker confirmed cancellation';
  globalThis.__uiDownloadManager = { async run(request, _signal, observe) {
    observe({ id: request.id, transport: 'browser_streaming', status: 'cancelled', url: base.url, filename: request.filename,
      loaded: 1024, total: 4096, elapsed: 6, speed: 0, averageSpeed: 256, error: reason });
    throw new DOMException('Aborted', 'AbortError');
  } };
  t.after(() => { delete globalThis.__uiDownloadManager; });
  const id = store.addDownload({ filename: 'sample.mp4', url: base.url });
  await instance.downloadFile(base.url, 'sample.mp4', id);
  assert.equal(store.downloads[0].status, 'cancelled');
  assert.equal(store.downloads[0].error, reason);
  assert.equal(store.downloads[0].observation, undefined);
  assert.equal(store.downloads[0].abortController, null);
});

test('local cancellation cannot reuse an earlier failure as a confirmed cancellation diagnostic', async t => {
  const { instance, store } = harness(base);
  globalThis.__uiDownloadManager = { async run(request, _signal, observe) {
    observe({ id: request.id, transport: 'browser_streaming', status: 'downloading', url: base.url, filename: request.filename,
      loaded: 1024, total: 4096, elapsed: 6, speed: 256, averageSpeed: 256, error: 'earlier failure' });
    store.cancelDownload(id);
    throw new DOMException('Aborted', 'AbortError');
  } };
  t.after(() => { delete globalThis.__uiDownloadManager; });
  const id = store.addDownload({ filename: 'sample.mp4', url: base.url });
  await instance.downloadFile(base.url, 'sample.mp4', id);
  assert.equal(store.downloads[0].status, 'cancelled');
  assert.equal(store.downloads[0].error, null);
});

test('confirmed loss of a Worker task wins over a late cancellation error', async (t) => {
  const { instance, store } = harness(base);
  const id = store.addDownload({ filename: 'sample.mp4', url: base.url, status: 'downloading', transport: 'browser_streaming',
    deliveryId: 'original-task', abortController: new AbortController(), loaded: 1024 });
  await mockStreamingCancellation(t, async () => {
    store.updateDownload(id, { status: 'interrupted', observation: undefined, error: '原任务已失效' });
    throw new Error('task missing');
  });
  await instance.handleCancelDownload(id);
  assert.equal(store.downloads[0].status, 'interrupted'); assert.equal(store.downloads[0].observation, undefined);
  assert.equal(store.downloads[0].error, '原任务已失效');
});

test('missing crypto.randomUUID still permits Blob downloads with distinct page task IDs', async () => {
  Object.defineProperty(globalThis, 'crypto', { configurable: true, value: { getRandomValues: webcrypto.getRandomValues.bind(webcrypto) } });
  try {
    const { instance, store } = harness(base);
    for (let i = 0; i < 2; i++) {
      const id = store.addDownload({ filename: `compat-${i}.mp4`, url: base.url });
      await instance.downloadFile(base.url, `compat-${i}.mp4`, id);
    }
    assert.equal(store.downloads.length, 2);
    assert.ok(store.downloads.every(task => task.status === 'completed' && task.transport === 'browser_blob'));
    assert.ok(store.downloads.every(task => typeof task.deliveryId === 'string' && task.deliveryId.length > 0));
    assert.notEqual(store.downloads[0].deliveryId, store.downloads[1].deliveryId);
    assert.equal(blobs.length, 2);
  } finally { Object.defineProperty(globalThis, 'crypto', { configurable: true, value: webcrypto }); }
});

test('cancelling preparation and queued delivery stops page work before any Worker task exists', async () => {
  const { instance, store } = harness(base);
  const signals = [], controllers = [], jobs = [];
  globalThis.fetch = async (_url, options) => {
    signals.push(options.signal);
    return new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true }));
  };
  try {
    for (let i = 0; i < 3; i++) {
      const controller = new AbortController(); controllers.push(controller);
      const url = `${base.url}?part=${i}`;
      const id = store.addDownload({ filename: `queued-${i}.mp4`, url });
      jobs.push(instance.downloadFile(url, `queued-${i}.mp4`, id, controller));
    }
    await waitUntil(() => signals.length === 2 && store.downloads[2].status === 'queued');
    await instance.handleCancelDownload(store.downloads[2].id);
    await jobs[2];
    assert.equal(store.downloads[2].status, 'cancelled'); assert.equal(controllers[2].signal.aborted, true);
    assert.equal(signals.length, 2, 'the cancelled queue entry must never start a probe or transfer');
    await instance.handleCancelDownload(store.downloads[0].id);
    await instance.handleCancelDownload(store.downloads[1].id);
    await Promise.all(jobs);
    assert.ok(signals.every(value => value.aborted));
    assert.ok(store.downloads.every(task => task.status === 'cancelled'));
    assert.equal(clicked.length, 0); assert.equal(blobs.length, 0); assert.equal(nativeFrames.length, 0);
  } finally {
    controllers.forEach(controller => controller.abort());
    await Promise.allSettled(jobs);
  }
});

test('double-clicking the same source keeps one active task and one delivery', async () => {
  const { instance, store } = harness(base);
  let resolveHeaders;
  const requests = [];
  mockFileTransfer((url) => {
    requests.push(url);
    return new Promise(resolve => { resolveHeaders = resolve; });
  });
  const firstId = store.addDownload({ filename: 'first.mp4', url: base.url });
  const first = instance.downloadFile(base.url, 'first.mp4', firstId);
  await waitUntil(() => resolveHeaders);
  const duplicateId = store.addDownload({ filename: 'second.mp4', url: base.url });
  await instance.downloadFile(base.url, 'second.mp4', duplicateId);
  assert.equal(store.downloads.length, 1);
  assert.equal(store.downloads[0].id, firstId);
  assert.deepEqual(requests, [base.url]);
  resolveHeaders(sampleResponse()); await first;
  assert.equal(store.downloads[0].status, 'completed');
  assert.equal(clicked.length, 1); assert.equal(blobs.length, 1);
});

async function mockStreamingCancellation(t, cancel) {
  globalThis.__uiDownloadStreaming = { hasStreamingTask: () => true, cancelStreaming: cancel };
  t.after(() => { delete globalThis.__uiDownloadStreaming; });
}

function retryRaceHarness(t) {
  const context = harness(base), acknowledgements = [], deliveries = [];
  // Match Pinia's real update behavior: captured task objects become stale.
  context.store.updateDownload = (id, changes) => {
    const index = context.store.downloads.findIndex(task => task.id === id);
    if (index >= 0) context.store.downloads[index] = { ...context.store.downloads[index], ...changes };
  };
  const id = context.store.addDownload({ filename: 'retry.mp4', url: base.url, status: 'failed',
    transport: 'browser_streaming', deliveryId: 'old-task', abortController: null });
  globalThis.__uiDownloadStreaming = { forgetStreaming: taskId => new Promise(resolve => {
    acknowledgements.push({ taskId, resolve });
  }) };
  globalThis.__uiDownloadManager = { run(request, _signal, observe) {
    const snapshot = { id: request.id, filename: request.filename, url: request.url, transport: 'browser_streaming',
      status: 'downloading', loaded: 0, total: 4, speed: 0, elapsed: 0, averageSpeed: 0 };
    observe(snapshot);
    return new Promise(resolve => deliveries.push({ request, finish() {
      const completed = { ...snapshot, status: 'completed', loaded: 4 };
      observe(completed); resolve(completed);
    } }));
  } };
  t.after(() => {
    deliveries.forEach(delivery => delivery.finish());
    delete globalThis.__uiDownloadStreaming; delete globalThis.__uiDownloadManager;
  });
  return { ...context, id, acknowledgements, deliveries };
}

test('expired unknown cleanup requires confirmed owner loss and preserves possibly live records', async t => {
  const { instance, store } = harness(base), forgotten = [];
  const common = { filename: 'old.mp4', status: 'downloading', observation: 'unknown', transport: 'browser_streaming', abortController: null };
  const safe = store.addDownload({ ...common, deliveryId: 'gone', ownerGone: true, recoveryExpired: true });
  const live = store.addDownload({ ...common, deliveryId: 'possible', recoveryExpired: true });
  const observing = store.addDownload({ ...common, deliveryId: 'observing', ownerGone: true });
  globalThis.__uiDownloadStreaming = { forgetStreaming: async id => { forgotten.push(id); } };
  t.after(() => { delete globalThis.__uiDownloadStreaming; });
  await instance.handleClearCompleted('all');
  assert.deepEqual(forgotten, ['gone']);
  assert.deepEqual(store.downloads.map(item => item.id), [live, observing]);
  assert.ok(!store.downloads.some(item => item.id === safe));
});

test('unknown cleanup cannot clear a task that regained authoritative activity during acknowledgement', async t => {
  const { instance, store } = harness(base); let resolveForget;
  const id = store.addDownload({ filename: 'old.mp4', status: 'downloading', observation: 'unknown', transport: 'browser_streaming', deliveryId: 'old', ownerGone: true, recoveryExpired: true });
  globalThis.__uiDownloadStreaming = { forgetStreaming: () => new Promise(resolve => { resolveForget = resolve; }) };
  t.after(() => { delete globalThis.__uiDownloadStreaming; });
  const clearing = instance.handleClearCompleted(id);
  await waitUntil(() => resolveForget);
  store.updateDownload(id, { observation: undefined, ownerGone: undefined, recoveryExpired: undefined });
  resolveForget(); await clearing;
  assert.equal(store.downloads.length, 1);
});

test('double retry clicks share one pending acknowledgement and start only one new delivery', async (t) => {
  const { instance, id, acknowledgements, deliveries } = retryRaceHarness(t);
  const first = instance.handleRetryDownload(id);
  await waitUntil(() => acknowledgements.length === 1);
  const second = instance.handleRetryDownload(id);
  await new Promise(resolve => setImmediate(resolve));
  acknowledgements[0].resolve();
  await waitUntil(() => deliveries.length === 1);
  acknowledgements.slice(1).forEach(ack => ack.resolve());
  deliveries.forEach(delivery => delivery.finish());
  await Promise.all([first, second]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(acknowledgements.length, 1);
  assert.equal(deliveries.length, 1);
});

test('clearing while retry awaits acknowledgement cannot remove the new delivery card', async (t) => {
  const { instance, store, id, acknowledgements, deliveries } = retryRaceHarness(t);
  const retry = instance.handleRetryDownload(id);
  await waitUntil(() => acknowledgements.length === 1);
  const clear = instance.handleClearCompleted('all');
  await new Promise(resolve => setImmediate(resolve));
  acknowledgements[0].resolve();
  await waitUntil(() => deliveries.length === 1);
  acknowledgements.slice(1).forEach(ack => ack.resolve());
  await clear;
  assert.equal(store.downloads.length, 1);
  assert.equal(store.downloads[0].deliveryId, deliveries[0].request.id);
  assert.equal(store.downloads[0].status, 'downloading');
  deliveries.forEach(delivery => delivery.finish());
  await retry;
});

test('retrying while clear awaits acknowledgement cannot start a delivery for a removed card', async (t) => {
  const { instance, store, id, acknowledgements, deliveries } = retryRaceHarness(t);
  const clear = instance.handleClearCompleted(id);
  await waitUntil(() => acknowledgements.length === 1);
  const retry = instance.handleRetryDownload(id);
  await new Promise(resolve => setImmediate(resolve));
  acknowledgements.slice(1).forEach(ack => ack.resolve());
  await new Promise(resolve => setImmediate(resolve));
  acknowledgements[0].resolve();
  await Promise.all([clear, retry]);
  assert.equal(store.downloads.length, 0);
  assert.equal(deliveries.length, 0);
});

test('retry stays exclusive while same-source recovery checks await the streaming module', async (t) => {
  const { instance, store, id, acknowledgements, deliveries } = retryRaceHarness(t);
  store.updateDownload(id, { nativeAvailable: true });
  store.addDownload({ filename: 'older.mp4', url: base.url, status: 'interrupted', deliveryId: 'older-task' });
  const concurrent = [];
  globalThis.__uiDownloadStreaming.hasStreamingTask = () => {
    if (!concurrent.length) {
      concurrent.push(instance.handleRetryDownload(id), instance.handleClearCompleted(id));
      instance.handleBrowserDownload(id);
    }
    return false;
  };
  let retrySettled = false;
  const retry = instance.handleRetryDownload(id).then(() => { retrySettled = true; });
  await waitUntil(() => acknowledgements.length === 1);
  acknowledgements[0].resolve();
  await waitUntil(() => deliveries.length === 1);
  await new Promise(resolve => setImmediate(resolve));
  const confirmationCount = acknowledgements.length;
  const finishedBeforeDelivery = retrySettled;
  acknowledgements.slice(1).forEach(ack => ack.resolve());
  deliveries.forEach(delivery => delivery.finish());
  await Promise.all([retry, ...concurrent]);
  assert.equal(finishedBeforeDelivery, false, 'retry must own its asynchronous delivery until it settles');
  assert.equal(confirmationCount, 1, 'retry must stay locked before downloadFile assigns the new attempt');
  assert.equal(clicked.length, 0, 'source recovery must not hand off a second download while retry owns this card');
  assert.equal(store.downloads.some(task => task.id === id), true);
});

test('clear all reserves legacy segment cards before awaiting the first Worker acknowledgement', async (t) => {
  const { instance, store, acknowledgements } = retryRaceHarness(t);
  const id = store.addDownload({ filename: 'segments.mp4', status: 'failed', abortController: null,
    segments: ['https://media.test/segment-1.mp4', 'https://media.test/segment-2.mp4'] });
  let requests = 0;
  globalThis.fetch = async () => { requests++; throw new Error('segment unavailable'); };
  const clear = instance.handleClearCompleted('all');
  await waitUntil(() => acknowledgements.length === 1);
  await instance.handleRetryDownload(id);
  const legacy = store.downloads.find(task => task.id === id);
  assert.equal(legacy.status, 'failed'); assert.equal(legacy.abortController, null);
  assert.equal(legacy.deliveryId, undefined); assert.equal(legacy.transport, undefined);
  acknowledgements[0].resolve(); await clear;
  assert.equal(requests, 0, 'a pending clear must reserve later cards before legacy retries can reuse their identity');
  assert.equal(store.downloads.length, 0);
});

for (const action of ['handleRetryDownload', 'handleClearCompleted']) {
  test(`${action} ignores a late acknowledgement after the card changes attempt`, async (t) => {
    const { instance, store, id, acknowledgements, deliveries } = retryRaceHarness(t);
    const pending = instance[action](id);
    await waitUntil(() => acknowledgements.length === 1);
    const controller = new AbortController();
    store.updateDownload(id, { deliveryId: 'new-task', abortController: controller, status: 'downloading' });
    acknowledgements[0].resolve(); await pending;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(store.downloads.length, 1);
    assert.equal(store.downloads[0].deliveryId, 'new-task');
    assert.equal(store.downloads[0].abortController, controller);
    assert.equal(deliveries.length, 0);
  });
}

test('a completed Worker acknowledgement wins over a pending page cancellation', async (t) => {
  const { instance, store } = harness(base);
  const controller = new AbortController();
  const id = store.addDownload({ filename: 'race.mp4', url: base.url, status: 'downloading', transport: 'browser_streaming', deliveryId: 'original-task', abortController: controller });
  let cancellations = 0;
  await mockStreamingCancellation(t, async taskId => {
    cancellations++; assert.equal(taskId, 'original-task');
    store.updateDownload(id, { status: 'completed', statusText: '传输完成', loaded: 4, total: 4 });
  });
  await instance.handleCancelDownload(id);
  assert.equal(cancellations, 1); assert.equal(store.downloads[0].status, 'completed');
  assert.equal(store.downloads[0].statusText, '传输完成'); assert.equal(controller.signal.aborted, false);
});

test('native handoff during the cancellation import is never overwritten or sent to the Worker', async (t) => {
  const { instance, store } = harness(base);
  const controller = new AbortController();
  const id = store.addDownload({ filename: 'race.mp4', url: base.url, status: 'preparing', transport: 'browser_streaming', deliveryId: 'original-task', abortController: controller });
  let cancellations = 0;
  await mockStreamingCancellation(t, async () => { cancellations++; });
  const pending = instance.handleCancelDownload(id);
  store.updateDownload(id, { status: 'handed-off', statusText: '已交给浏览器', transport: 'browser_native', abortController: null });
  await pending;
  assert.equal(cancellations, 0); assert.equal(store.downloads[0].status, 'handed-off');
  assert.equal(store.downloads[0].statusText, '已交给浏览器'); assert.equal(controller.signal.aborted, false);
});

test('late cancellation acknowledgements cannot cancel a new attempt reusing the same card', async (t) => {
  const { instance, store } = harness(base);
  const oldController = new AbortController(), newController = new AbortController();
  const id = store.addDownload({ filename: 'race.mp4', url: base.url, status: 'downloading', transport: 'browser_streaming', deliveryId: 'old-task', abortController: oldController });
  let acknowledge;
  await mockStreamingCancellation(t, () => new Promise(resolve => { acknowledge = resolve; }));
  const pending = instance.handleCancelDownload(id);
  await waitUntil(() => acknowledge);
  store.updateDownload(id, { status: 'downloading', statusText: '新任务下载中', deliveryId: 'new-task', abortController: newController });
  acknowledge(); await pending;
  assert.equal(store.downloads[0].status, 'downloading'); assert.equal(store.downloads[0].deliveryId, 'new-task');
  assert.equal(store.downloads[0].statusText, '新任务下载中'); assert.equal(newController.signal.aborted, false);
});

test('a lost cancel acknowledgement does not replace a completion already received', async (t) => {
  const { instance, store } = harness(base);
  const controller = new AbortController();
  const id = store.addDownload({ filename: 'race.mp4', url: base.url, status: 'downloading', transport: 'browser_streaming', deliveryId: 'original-task', abortController: controller });
  await mockStreamingCancellation(t, async () => {
    store.updateDownload(id, { status: 'completed', statusText: '传输完成' });
    throw new Error('acknowledgement lost');
  });
  await instance.handleCancelDownload(id);
  assert.equal(store.downloads[0].status, 'completed'); assert.equal(store.downloads[0].error, undefined);
  assert.equal(controller.signal.aborted, false);
});

test('an uncertain Worker task retains its source and blocks another download until absence is confirmed', async (t) => {
  const { instance, store } = harness(base);
  const storageDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: { getItem: () => '[]' } });
  t.after(() => {
    if (storageDescriptor) Object.defineProperty(globalThis, 'sessionStorage', storageDescriptor);
    else delete globalThis.sessionStorage;
  });
  let update, stillRunning = true;
  const snapshot = { id: 'uncertain-worker', transport: 'browser_streaming', status: 'downloading', filename: 'original.mp4', url: base.url, loaded: 2, total: 4, speed: 0, elapsed: 1, averageSpeed: 2 };
  await mockStreamingCancellation(t, async () => {});
  Object.assign(globalThis.__uiDownloadStreaming, {
    hasStreamingTask: () => stillRunning,
    reconnectStreaming: async observer => { update = observer; observer(snapshot); return [snapshot]; },
  });
  await instance.restoreDownloads();
  update({ ...snapshot, status: 'interrupted', url: '', error: '应答超时，状态未知' });
  assert.equal(store.downloads[0].url, base.url, 'status-only replies must not erase the original source identity');
  let id = store.addDownload({ filename: 'duplicate.mp4', url: base.url });
  await instance.downloadFile(base.url, 'duplicate.mp4', id);
  assert.equal(store.downloads.length, 1); assert.equal(fetched.length, 0); assert.equal(clicked.length, 0);
  stillRunning = false;
  update({ ...snapshot, status: 'interrupted', url: '', error: '原任务不存在' });
  id = store.addDownload({ filename: 'retry.mp4', url: base.url });
  await instance.downloadFile(base.url, 'retry.mp4', id);
  assert.equal(store.downloads.length, 2); assert.equal(store.downloads[1].status, 'completed');
  assert.equal(clicked.length, 1); assert.equal(blobs.length, 1);
});

test('truncated responses never create a complete file or start a native download', async () => {
  const { instance, store } = harness(base);
  globalThis.fetch = async () => new Response(new Uint8Array([1, 2, 3, 4]), { headers: { 'content-type': 'video/mp4', 'content-length': '8' } });
  await instance.downloadMainVideo(); await settled(store.downloads[0]);
  assert.equal(store.downloads[0].status, 'failed');
  assert.match(store.downloads[0].error, /下载不完整/);
  assert.equal(clicked.length, 0); assert.equal(blobs.length, 0);
});

test('download preparation is visible and cancellable before its first network response', async () => {
  const { instance, store } = harness(retryData());
  let probeSignal, requests = 0;
  globalThis.fetch = async (_, { signal }) => new Promise((resolve, reject) => {
    requests++; probeSignal = signal;
    signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
  });
  const pending = instance.downloadMainVideo();
  assert.equal(store.downloads.length, 1); assert.equal(store.downloads[0].status, 'preparing');
  await waitUntil(() => probeSignal);
  await instance.handleCancelDownload(store.downloads[0].id);
  await pending;
  assert.ok(probeSignal.aborted); assert.equal(requests, 1);
  assert.equal(store.downloads[0].status, 'cancelled'); assert.equal(clicked.length, 0);
});

test('an older download keeps its frozen routes after parsing another work without changing the new player', async () => {
  const { instance, store, currentVideoUrl } = harness(retryData());
  const transfers = [];
  mockFileTransfer(async (url) => {
    transfers.push(url);
    if (url === base.url) {
      store.resultVersion++;
      store.resultData = { ...base, url: 'https://new.test/work.mp4' };
      currentVideoUrl.value = 'https://new.test/work.mp4';
      throw new TypeError('unavailable');
    }
    return sampleResponse();
  });
  await instance.downloadMainVideo(); await settled(store.downloads[0]);
  assert.deepEqual(transfers, [base.url, 'https://media.test/same-1.mp4']);
  assert.equal(currentVideoUrl.value, 'https://new.test/work.mp4');
  assert.equal(store.downloads[0].status, 'completed');
  assert.equal(store.downloads[0].url, 'https://media.test/same-1.mp4');
});

test('waiting and stalled transfer speed use elapsed time and all timers stop at completion', async (t) => {
  let now = 1000, intervalId = 0, bodyController, resolveHeaders;
  const intervals = new Map();
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'setInterval', (callback) => { intervals.set(++intervalId, callback); return intervalId; });
  t.mock.method(globalThis, 'clearInterval', (id) => { intervals.delete(id); });
  const tick = (milliseconds) => { now += milliseconds; for (const callback of [...intervals.values()]) callback(); };
  const flush = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); };
  const body = new ReadableStream({ start(controller) { bodyController = controller; } });
  mockFileTransfer(() => new Promise(resolve => { resolveHeaders = resolve; }));
  const { instance, store } = harness(base);
  const id = store.addDownload({ filename: 'sample.mp4', url: base.url });
  const pending = instance.downloadFile(base.url, 'sample.mp4', id);
  await waitUntil(() => resolveHeaders);
  tick(4000);
  assert.equal(store.downloads[0].status, 'preparing'); assert.equal(store.downloads[0].speed, 0);
  resolveHeaders(new Response(body, { headers: { 'content-type': 'video/mp4', 'content-length': '4' } })); await flush();
  await waitUntil(() => store.downloads[0].status === 'downloading');
  bodyController.enqueue(new Uint8Array([1, 2, 3, 4])); await flush(); tick(1000);
  assert.equal(store.downloads[0].speed, 4);
  assert.equal(store.downloads[0].averageSpeed, 4);
  assert.equal(store.downloads[0].transferElapsed, 1, 'preparation waits are excluded from transfer speed');
  tick(4000);
  assert.equal(store.downloads[0].speed, 0); assert.equal(store.downloads[0].elapsed, 9);
  bodyController.close(); await pending;
  assert.equal(store.downloads[0].status, 'completed'); assert.equal(store.downloads[0].elapsed, 9);
  assert.equal(store.downloads[0].transferred, 4); assert.equal(store.downloads[0].speed, 0);
  assert.equal(intervals.size, 0);
});

test('a stale source-link click never aborts an active transfer; recovery is available after cancellation', async () => {
  const { instance, store } = harness(base);
  let signal;
  mockFileTransfer(async (_, options) => new Promise((resolve, reject) => {
    signal = options.signal;
    signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
  }));
  const id = store.addDownload({ filename: 'large.mp4', url: base.url });
  const pending = instance.downloadFile(base.url, 'large.mp4', id);
  await waitUntil(() => signal);
  instance.handleBrowserDownload(id);
  assert.equal(signal.aborted, false); assert.equal(clicked.length, 0);
  await instance.handleCancelDownload(id); await pending;
  assert.equal(store.downloads[0].status, 'cancelled');
  instance.handleBrowserDownload(id);
  assert.ok(signal.aborted); assert.equal(store.downloads[0].status, 'handed-off');
  assert.equal(clicked.length, 1);
});

test('unresponsive routes time out and exhaust only the three same-quality candidates', async (t) => {
  const deadlines = new Map(), transfers = [];
  const realTimeout = globalThis.setTimeout, realClear = globalThis.clearTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => {
    if (delay !== 30000) return realTimeout(callback, delay, ...args);
    const token = {}; deadlines.set(token, callback); return token;
  });
  t.mock.method(globalThis, 'clearTimeout', token => { if (!deadlines.delete(token)) realClear(token); });
  const probes = mockFileTransfer(async (url, options) => {
    transfers.push(url);
    return new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError'))));
  });
  const { instance, store } = harness(retryData());
  await instance.downloadMainVideo();
  for (let attempt = 0; attempt < 3; attempt++) {
    await waitUntil(() => transfers.length === attempt + 1 && deadlines.size === 1);
    [...deadlines.values()][0]();
  }
  await settled(store.downloads[0]);
  assert.deepEqual(probes, [base.url]);
  assert.deepEqual(transfers, [base.url, 'https://media.test/same-1.mp4', 'https://media.test/same-2.mp4']);
  assert.equal(store.downloads[0].status, 'failed');
  assert.match(store.downloads[0].error, /30 秒/);
  assert.equal(deadlines.size, 0); assert.equal(clicked.length, 0);
});

test('cancelling the current transfer does not trigger a same-quality retry', async () => {
  const transfers = [];
  mockFileTransfer(async (url, options) => {
    transfers.push(url);
    return new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError'))));
  });
  const { instance, store } = harness(retryData());
  await instance.downloadMainVideo();
  await waitUntil(() => transfers.length === 1);
  instance.handleCancelDownload(store.downloads[0].id);
  for (let i = 0; i < 10; i++) await Promise.resolve();
  assert.deepEqual(transfers, [base.url]);
  assert.equal(store.downloads[0].status, 'cancelled'); assert.equal(clicked.length, 0);
});

test('default selection with an empty override retains quality metadata and synchronizes failover', async () => {
  const { instance, store, currentVideoUrl } = harness(retryData());
  currentVideoUrl.value = '';
  const transfers = [];
  mockFileTransfer(async (url) => {
    transfers.push(url);
    if (url === base.url) throw new TypeError('unavailable');
    return sampleResponse();
  });
  await instance.downloadMainVideo(); await settled(store.downloads[0]);
  assert.deepEqual(transfers, [base.url, 'https://media.test/same-1.mp4']);
  assert.equal(store.downloads[0].status, 'completed');
  assert.equal(currentVideoUrl.value, 'https://media.test/same-1.mp4');
});

test('multi-P failover follows the effective selected episode instead of the global override', async () => {
  const first = { index: 1, url: 'https://media.test/p1.mp4' };
  const second = { ...retryData(), index: 2, url: 'https://media.test/p2.mp4' };
  const { instance, store, currentVideoUrl } = harness({ ...base, videos: [first, second] }, undefined, store => ({
    selectedIndex: ref(1), currentVideo: { get value() { return store.resultData.videos[1]; } },
  }));
  currentVideoUrl.value = '';
  const transfers = [];
  mockFileTransfer(async (url) => {
    transfers.push(url);
    if (url === second.url) throw new TypeError('unavailable');
    return sampleResponse();
  });
  await instance.downloadMainVideo(); await settled(store.downloads[0]);
  assert.deepEqual(transfers, [second.url, 'https://media.test/same-1.mp4']);
  assert.equal(store.resultData.items[0].default.url,first.url);
  assert.equal(store.resultData.items[1].default.url,second.url, 'server default is immutable; failover is selection state');
  assert.equal(currentVideoUrl.value, 'https://media.test/same-1.mp4');
});

test('a source-link click during failover is ignored and explicit cancellation preserves the recovery route', async () => {
  const { instance, store } = harness(retryData());
  let secondSignal;
  mockFileTransfer(async (url, options) => {
    if (url === base.url) throw new TypeError('unavailable');
    secondSignal = options.signal;
    return new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError'))));
  });
  await instance.downloadMainVideo();
  await waitUntil(() => secondSignal);
  assert.equal(store.downloads[0].url, 'https://media.test/same-1.mp4');
  instance.handleBrowserDownload(store.downloads[0].id);
  for (let i = 0; i < 10; i++) await Promise.resolve();
  assert.equal(secondSignal.aborted, false); assert.equal(clicked.length, 0);
  await instance.handleCancelDownload(store.downloads[0].id);
  await settled(store.downloads[0]);
  instance.handleBrowserDownload(store.downloads[0].id);
  assert.ok(secondSignal.aborted);
  assert.equal(clicked[0].href, 'https://media.test/same-1.mp4');
  assert.equal(store.downloads[0].status, 'handed-off');
});

test('lazy preparation timeout settles immediately and late resolver data cannot patch the store', { timeout: 3000 }, async (t) => {
  let expire;
  const realTimeout = globalThis.setTimeout, realClear = globalThis.clearTimeout;
  const fakeTimer = {};
  t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => delay === 30000 ? (expire = callback, fakeTimer) : realTimeout(callback, delay, ...args));
  t.mock.method(globalThis, 'clearTimeout', timer => { if (timer !== fakeTimer) realClear(timer); });
  const pendingResolvers = [], patches = [];
  const lazy = { index: 1, url: '', _cid: '111' };
  const { instance, store } = harness({ ...base, videos: [lazy, { index: 2, url: base.url }] }, (video, signal) =>
    new Promise(resolve => pendingResolvers.push({ resolve, signal })));
  store.patchVideo = (...args) => patches.push(args);
  const pending = instance.downloadMainVideo();
  assert.equal(pendingResolvers.length, 1);
  expire(); await pending;
  assert.ok(pendingResolvers[0].signal.aborted);
  assert.equal(store.downloads[0].status, 'failed'); assert.match(store.downloads[0].error, /30 秒/);
  pendingResolvers[0].resolve({ url: 'https://media.test/late.mp4' });
  for (let i = 0; i < 10; i++) await Promise.resolve();
  assert.equal(patches.length, 0); assert.equal(fetched.length, 0);
  Object.assign(store.downloads[0], { transferred: 123, progressKind: 'bytes' });
  instance.handleRetryDownload(store.downloads[0].id);
  assert.equal(store.downloads[0].transferred, 0); assert.equal(store.downloads[0].progressKind, undefined);
  instance.handleCancelDownload(store.downloads[0].id);
  for (let i = 0; i < 10; i++) await Promise.resolve();
  assert.ok(pendingResolvers[1].signal.aborted);
  assert.equal(store.downloads[0].status, 'cancelled');
});

test('ZIP cancellation aborts lazy resolution without waiting for its ignored signal', { timeout: 3000 }, async () => {
  let resolveLate, signal;
  const patches = [];
  const { instance, store } = harness(base, (video, abortSignal) => {
    signal = abortSignal;
    return new Promise(resolve => { resolveLate = resolve; });
  });
  store.patchVideo = (...args) => patches.push(args);
  const pending = instance.downloadVideosAsZip([fixtureItem({index:2,url:'',_cid:'222'})]);
  await waitUntil(() => signal);
  instance.handleCancelDownload(store.downloads[0].id);
  await pending;
  assert.ok(signal.aborted); assert.equal(store.downloads[0].status, 'cancelled');
  resolveLate({ url: 'https://media.test/late-zip.mp4' });
  for (let i = 0; i < 10; i++) await Promise.resolve();
  assert.equal(patches.length, 0); assert.equal(fetched.length, 0); assert.equal(clicked.length, 0);
});

test('cancelling during ZIP library preparation never starts media requests or saves a file', async () => {
  const { instance, store } = harness({ ...base, url: null, images: ['https://media.test/zip-preparation.jpg', 'https://media.test/zip-preparation-2.jpg'] });
  const pending = instance.downloadAllMedia('images');
  assert.equal(store.downloads[0].status, 'queued');
  await Promise.resolve(); // The uncontended buffered slot is acquired before library loading.
  assert.equal(store.downloads[0].status, 'preparing');
  instance.handleCancelDownload(store.downloads[0].id);
  await pending;
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(store.downloads[0].status, 'cancelled');
  assert.equal(fetched.length, 0);
  assert.equal(clicked.length, 0);
});

test('particles retain their appearance and speed while pausing offscreen and cleaning up', async () => {
  const source = await readFile(new URL('../src/components/ParticlesCanvas.vue', import.meta.url), 'utf8');
  const { descriptor } = parse(source);
  const script = compileScript(descriptor, { id: 'particles-test', inlineTemplate: true });
  const code = await transformWithEsbuild(script.content, 'ParticlesCanvas.js', { loader: 'js', format: 'cjs' });
  const module = { exports: {} };
  new Function('require', 'module', 'exports', code.code)(createRequire(import.meta.url), module, module.exports);
  const saved = { window: globalThis.window, document: globalThis.document, random: Math.random };
  const frames = new Map(), windowListeners = new Map(), documentListeners = new Map(), motionListeners = new Map();
  let sequence = 0, app;
  const paints = [];
  let dots = [];
  const context = {
    clearRect() { dots = []; paints.push(dots); }, beginPath() {},
    arc(x, y, radius) { dots.push({ x, y, radius }); },
    fill() { dots.at(-1).color = this.fillStyle; },
  };
  const motion = { matches: false, addEventListener(name, fn) { motionListeners.set(name, fn); }, removeEventListener(name) { motionListeners.delete(name); } };
  const step = time => {
    const pending = [...frames.values()]; frames.clear();
    for (const callback of pending) callback(time);
  };
  const element = type => ({ type, props: {}, children: [], parent: null, width: 0, height: 0, getContext: () => context });
  const renderer = createRenderer({
    createElement: element, createText: text => ({ type: '#text', text }), createComment: text => ({ type: '#comment', text }),
    setText(node, text) { node.text = text; }, setElementText(node, text) { node.text = text; },
    parentNode: node => node.parent, nextSibling: () => null,
    insert(node, parent) { node.parent = parent; parent.children.push(node); },
    remove(node) { if (node.parent) node.parent.children = node.parent.children.filter(child => child !== node); },
    patchProp(node, key, _, value) { node.props[key] = value; },
  });
  try {
    Math.random = () => 0.75;
    globalThis.window = {
      innerWidth: 400, innerHeight: 800, matchMedia: () => motion,
      requestAnimationFrame(callback) { frames.set(++sequence, callback); return sequence; },
      cancelAnimationFrame(id) { frames.delete(id); },
      addEventListener(name, fn) { windowListeners.set(name, fn); },
      removeEventListener(name) { windowListeners.delete(name); },
    };
    globalThis.document = {
      hidden: false,
      addEventListener(name, fn) { documentListeners.set(name, fn); },
      removeEventListener(name) { documentListeners.delete(name); },
    };
    app = renderer.createApp(module.exports.default);
    app.mount(element('root'));
    assert.equal(paints.length, 1, 'static particles appear with the first content');
    assert.equal(dots.length, 50);
    assert.deepEqual(dots[0], { x: 300, y: 600, radius: 2.5, color: 'rgba(99, 102, 241, 0.475)' });
    step(0);
    assert.equal(paints.length, 1, 'continuous drawing waits for a content paint opportunity');
    step(1000 / 60);
    step(2000 / 60);
    assert.ok(Math.abs(dots[0].x - 300.125) < 1e-8, 'original 60 Hz speed is unchanged');
    step(2500 / 60);
    assert.ok(Math.abs(dots[0].x - 300.1875) < 1e-8, 'a 120 Hz frame moves only half as far');
    const beforePause = dots[0].x, paintCount = paints.length;
    document.hidden = true; documentListeners.get('visibilitychange')();
    assert.equal(frames.size, 0);
    step(10000);
    assert.equal(paints.length, paintCount);
    document.hidden = false; documentListeners.get('visibilitychange')();
    step(10000); step(10016);
    assert.equal(dots[0].x, beforePause, 'returning from a background tab never jumps');
    motion.matches = true; motionListeners.get('change')();
    assert.equal(frames.size, 0);
    motion.matches = false; motionListeners.get('change')();
    assert.equal(frames.size, 1);
    app.unmount(); app = null;
    assert.equal(frames.size, 0);
    assert.equal(windowListeners.size, 0);
    assert.equal(documentListeners.size, 0);
    assert.equal(motionListeners.size, 0);
  } finally {
    app?.unmount();
    globalThis.window = saved.window; globalThis.document = saved.document; Math.random = saved.random;
  }
});


test('a ZIP uses the explicit source and does not reset to the first route', async () => {
  const data=fixture(retryData());const {instance,store,selection}=harness(data);
  selection.choose({variant_id:'v0',source_id:'s2'});
  await instance.downloadVideosAsZip(store.resultData.items);
  assert.equal(store.downloads[0].status,'completed');assert.deepEqual(fetched,['https://media.test/same-2.mp4']);
});

test('pending variants are visible but cannot call resolve or download a lower file under their name', async () => {
  const data=fixture(base);data.items[0].variants.push({id:'original-pending',state:'deferred',label:'原始入口（待解析）',provenance:'original_endpoint',reason:{code:'PENDING_CAPABILITY',message:'原始入口解析尚未接入'}});
  let resolves=0;const {instance,store,selection}=harness(data,async()=>{resolves++;return fixtureItem(base)});
  const html=await renderToString(createSSRApp({render:()=>h(ResultSection,{...resultProps(data),selection})}));
  assert.ok(html.includes('画质选项'));
  selection.choose({variant_id:'original-pending'});await instance.downloadMainVideo();
  assert.equal(store.downloads[0].status,'failed');assert.match(store.downloads[0].error,/待解析/);assert.equal(resolves,0);assert.equal(fetched.length,0);
});

test('a refreshed server default cannot overwrite the variant frozen when a task was created', async () => {
  const data=fixture({...base,video_backup:[{url:'https://media.test/lower.mp4',quality:'720p'}]});
  const item=data.items[0];item.resolve_url='/api/resolve?item_id='+item.id;
  item.variants[0].delivery.sources[0].expires_at='2020-01-01T00:00:00Z';item.default.expires_at='2020-01-01T00:00:00Z';
  let refreshes=0;const {instance,store}=harness(data,async()=>{
    refreshes++; const fresh=structuredClone(item);delete fresh.variants[0].delivery.sources[0].expires_at;
    fresh.default={variant_id:'v1',source_id:'s0',url:'https://media.test/lower.mp4'};return fresh;
  });
  await instance.downloadMainVideo();await settled(store.downloads[0]);
  assert.equal(refreshes,1);assert.equal(store.downloads[0].status,'completed');assert.ok(fetched.every(url=>url===base.url));
});

test('mixed albums keep their only video reachable after selecting an image',()=>{
  const data=fixture({...base,images:['https://media.test/picture.jpg']});const {selection}=harness(data);
  selection.selectItem('image-1');assert.equal(selection.currentVideo.value.type,'image');assert.equal(selection.isMulti.value,true);
  selection.selectIndex(0);assert.equal(selection.currentVideo.value.type,'video');assert.equal(selection.currentVideoUrl.value,base.url);
});
test('opaque item identifiers never collide with object prototype keys',()=>{
  for(const id of ['constructor','__proto__','toString']){
    const data=fixture(base);data.items[0].id=id;data.default_item_id=id;const {selection}=harness(data);
    assert.equal(selection.currentSelection.value,null);assert.equal(selection.currentTarget.value.kind,'file');selection.choose({variant_id:'v0',source_id:'s0'});assert.equal(selection.currentTarget.value.kind,'file');selection.resetDefault();assert.equal(selection.currentSelection.value,null);
  }
});

test('a disappeared explicit live-photo version cannot borrow a new pair for preview or download', async () => {
  const data = fixture({ ...base, url: null, live_photo: [{ image: 'https://media.test/old-live.jpg', video: 'https://media.test/old-live.mp4' }] });
  const { instance, store, selection, toasts } = harness(data);
  selection.choose({ variant_id: 'pair' });
  const refreshed = structuredClone(data.items[0]);
  refreshed.variants[0].id = 'replacement-pair';
  refreshed.variants[0].delivery.resources[0].delivery.sources[0].url = 'https://media.test/new-live.jpg';
  refreshed.variants[0].delivery.resources[1].delivery.sources[0].url = 'https://media.test/new-live.mp4';
  store.replaceItem(refreshed);
  const html = await renderToString(createSSRApp({ render: () => h(ResultSection, { ...resultProps(store.resultData), selection }) }));
  assert.doesNotMatch(html, /https:\/\/media.test\/new-live\.(?:mp4|jpg)/);
  instance.downloadLiveVideo(store.resultData.items[0]);
  instance.downloadLiveCover(store.resultData.items[0]);
  assert.equal(store.downloads.length, 0);
  assert.equal(fetched.length, 0);
  assert.equal(toasts.length, 2);
  assert.ok(toasts.every(([message]) => /所选实况版本已不可用/.test(message)));
  selection.resetDefault();
  instance.downloadLiveVideo(store.resultData.items[0]);
  await settled(store.downloads[0]);
  assert.equal(store.downloads[0].status, 'completed');
  assert.ok(fetched.every(url => url === 'https://media.test/new-live.mp4'));
});

test('live-photo ZIP rejects a short resource against its declared source size', async () => {
  for (const contentLength of [undefined, '4']) {
    const data = fixture({ ...base, url: null, live_photo: [{ image: 'https://media.test/live.jpg', video: 'https://media.test/live.mp4' }] });
    data.items[0].variants[0].delivery.resources[1].delivery.sources[0].size_bytes = 8;
    const { instance, store } = harness(data);
    globalThis.fetch = async () => new Response(new Uint8Array([1, 2, 3, 4]), {
      headers: { 'content-type': 'video/mp4', ...(contentLength ? { 'content-length': contentLength } : {}) },
    });
    await instance.downloadAllMedia();
    assert.equal(store.downloads[0].status, 'failed');
    assert.match(store.downloads[0].error, /不完整/);
    assert.equal(clicked.length, 0);
    assert.equal(blobs.length, 0);
  }
});

test('ZIP names use the received MIME only when declared media metadata is absent', async () => {
  const data = fixture({ ...base, url: null, images: ['https://media.test/opaque-static'], live_photo: [{ image: 'https://media.test/opaque-cover', video: 'https://media.test/opaque-motion' }] });
  delete data.items[0].variants[0].metadata;
  for (const resource of data.items[1].variants[0].delivery.resources) delete resource.metadata;
  globalThis.fetch = async url => new Response(new Uint8Array([1, 2, 3, 4]), {
    headers: { 'content-type': url.endsWith('static') ? 'image/png' : url.endsWith('cover') ? 'image/jpeg' : 'video/mp4' },
  });
  const { instance, store } = harness(data);
  await instance.downloadAllMedia();
  assert.equal(store.downloads[0].status, 'completed');
  const zip = await JSZip.loadAsync(await blobs.at(-1).arrayBuffer());
  const names = Object.keys(zip.files);
  assert.equal(names.length, 3);
  assert.ok(names.some(name => name.endsWith('.png')));
  assert.ok(names.some(name => name.endsWith('_image.jpg')));
  assert.ok(names.some(name => name.endsWith('_motion.mp4')));
  assert.ok(names.every(name => !name.endsWith('.bin')));
});

test('a resolved live-photo pair is reused for archive construction and retry', async () => {
  const data = fixture({ ...base, url: null, live_photo: [{ image: 'https://media.test/live.jpg', video: 'https://media.test/live.mp4' }] });
  const fresh = structuredClone(data.items[0]);
  data.items[0].resolve_url = '/api/resolve?item_id=live-1';
  for (const resource of data.items[0].variants[0].delivery.resources) resource.delivery.sources[0].expires_at = '2020-01-01T00:00:00Z';
  let resolves = 0;
  const { instance, store, selection } = harness(data, async () => {
    resolves++;
    assert.equal(resolves, 1, 'the resolved snapshot must not be discarded');
    return fresh;
  });
  selection.choose({ variant_id: 'pair' });
  globalThis.fetch = async () => { throw new Error('temporary resource failure'); };
  await instance.downloadMainVideo();
  assert.equal(store.downloads[0].status, 'failed');
  assert.equal(resolves, 1);
  globalThis.fetch = async () => new Response(new Uint8Array([1, 2, 3, 4]), { headers: { 'content-type': 'video/mp4' } });
  instance.handleRetryDownload(store.downloads[0].id);
  await settled(store.downloads[0]);
  assert.equal(store.downloads[0].status, 'completed');
  assert.equal(resolves, 1);
});

test('a deferred ZIP item keeps its resolved variant and source across retry', async () => {
  const lazy = { id: 'part-2', type: 'video', state: 'deferred', default: null, default_unavailable_reason: 'needs_resolve', resolve_url: '/api/resolve?item_id=part-2' };
  const resolved = fixtureItem({ ...base, video_backup: [{ url: 'https://media.test/lower.mp4', quality: '720p' }] });
  resolved.id = lazy.id;
  resolved.resolve_url = lazy.resolve_url;
  let resolves = 0;
  const { instance, store } = harness({ platform: 'fixture', items: [lazy] }, async () => {
    resolves++;
    const fresh = structuredClone(resolved);
    if (resolves > 1) fresh.default = { variant_id: 'v1', source_id: 's0', url: 'https://media.test/lower.mp4' };
    return fresh;
  });
  const domainBefore = JSON.stringify(store.resultData);
  globalThis.fetch = async url => { fetched.push(url); throw new Error('temporary CDN failure'); };
  await instance.downloadVideosAsZip(store.resultData.items);
  assert.equal(store.downloads[0].status, 'failed');
  assert.equal(resolves, 1);
  globalThis.fetch = async url => { fetched.push(url); return sampleResponse(); };
  instance.handleRetryDownload(store.downloads[0].id);
  await settled(store.downloads[0]);
  assert.equal(store.downloads[0].status, 'completed');
  assert.equal(resolves, 1, 'retry reuses the resolved private snapshot');
  assert.deepEqual(fetched, [base.url, base.url], 'retry must not switch to a new server default');
  assert.equal(JSON.stringify(store.resultData), domainBefore, 'a ZIP task never writes its resolved state into the result store');
});

for (const [action, role, extension] of [
  ['downloadLiveVideo', 'motion', 'mp4'],
  ['downloadLiveCover', 'image', 'jpg'],
]) test(`PR8 review: ${role} download refreshes the parent live-photo item`, async () => {
  const data = fixture({ ...base, url: null, live_photo: [{ image: 'https://media.test/old-cover.jpg', video: 'https://media.test/old-motion.mp4' }] });
  const parent = data.items[0];
  parent.resolve_url = '/api/resolve?item_id=live-1';
  for (const resource of parent.variants[0].delivery.resources) resource.delivery.sources[0].expires_at = '2020-01-01T00:00:00Z';
  const fresh = structuredClone(parent);
  for (const resource of fresh.variants[0].delivery.resources) {
    delete resource.delivery.sources[0].expires_at;
    resource.delivery.sources[0].url = `https://media.test/renewed-${resource.role}.${resource.role === 'image' ? 'jpg' : 'mp4'}`;
  }
  const resolves = [];
  const { instance, store, selection } = harness(data, async item => {
    resolves.push({ id: item.id, resolve_url: item.resolve_url });
    // Mirrors useVideoParser.resolveItem: a ready synthetic leaf without a
    // resolve_url is returned unchanged, while the real parent can refresh.
    return item.resolve_url === parent.resolve_url ? fresh : item;
  });
  selection.choose({ variant_id: 'pair' });
  const before = JSON.stringify(store.resultData);
  globalThis.fetch = async url => { fetched.push(url); return new Response(new Uint8Array([1, 2, 3, 4]), { headers: { 'content-type': role === 'image' ? 'image/jpeg' : 'video/mp4', 'content-length': '4' } }); };
  instance[action](store.resultData.items[0]);
  await settled(store.downloads[0]);
  assert.equal(store.downloads[0].status, 'completed', JSON.stringify({ resolves, error: store.downloads[0].error, fetched }));
  assert.deepEqual(resolves, [{ id: parent.id, resolve_url: parent.resolve_url }]);
  assert.ok(fetched.length > 0 && fetched.every(url => url === `https://media.test/renewed-${role}.${extension}`));
  assert.equal(JSON.stringify(store.resultData), before, 'the leaf task refresh stays private to the download');
});

test('PR8 review: live leaf renewal retains the selected parent version, resource and source line', async () => {
  const data = fixture({ ...base, url: null, live_photo: [{ image: 'https://media.test/old-cover.jpg', video: 'https://media.test/old-motion.mp4' }] });
  const parent = data.items[0]; parent.resolve_url = '/api/resolve?item_id=live-1';
  const motion = parent.variants[0].delivery.resources.find(resource => resource.role === 'motion');
  motion.delivery.sources = ['chosen', 'alternate'].map(id => ({ id, url: `https://media.test/old-${id}.mp4`, expires_at: '2020-01-01T00:00:00Z' }));
  const fresh = structuredClone(parent);
  const freshMotion = fresh.variants[0].delivery.resources.find(resource => resource.role === 'motion');
  freshMotion.delivery.sources = ['alternate', 'chosen'].map(id => ({ id, url: `https://media.test/new-${id}.mp4` }));
  const unrelated = structuredClone(fresh.variants[0]); unrelated.id = 'another-version';
  unrelated.delivery.resources.find(resource => resource.role === 'motion').delivery.sources = [{ id: 'chosen', url: 'https://media.test/wrong-version.mp4' }];
  fresh.variants.unshift(unrelated);
  const { instance, store, selection } = harness(data, async () => fresh);
  selection.choose({ variant_id: 'pair' });
  instance.downloadLiveVideo(store.resultData.items[0]); await settled(store.downloads[0]);
  assert.equal(store.downloads[0].status, 'completed');
  assert.ok(fetched.length > 0 && fetched.every(url => url === 'https://media.test/new-chosen.mp4'));
  assert.deepEqual(selection.currentSelection.value, { variant_id: 'pair' });
});

test('PR8 review: missing selected live source fails instead of borrowing another line', async () => {
  const data = fixture({ ...base, url: null, live_photo: [{ image: 'https://media.test/cover.jpg', video: 'https://media.test/motion.mp4' }] });
  const parent = data.items[0]; parent.resolve_url = '/api/resolve?item_id=live-1';
  const source = parent.variants[0].delivery.resources[1].delivery.sources[0];
  Object.assign(source, { id: 'chosen', expires_at: '2020-01-01T00:00:00Z' });
  const fresh = structuredClone(parent);
  fresh.variants[0].delivery.resources[1].delivery.sources = [{ id: 'different-source', url: 'https://media.test/wrong-source.mp4' }];
  const { instance, store } = harness(data, async () => fresh);
  instance.downloadLiveVideo(store.resultData.items[0]); await settled(store.downloads[0]);
  assert.equal(store.downloads[0].status, 'failed');
  assert.match(store.downloads[0].error, /已选来源不存在/);
  assert.equal(fetched.length, 0); assert.equal(clicked.length, 0);
});

test('PR8 review: cancelling parent live renewal prevents a late leaf transfer', async () => {
  const data = fixture({ ...base, url: null, live_photo: [{ image: 'https://media.test/cover.jpg', video: 'https://media.test/motion.mp4' }] });
  const parent = data.items[0]; parent.resolve_url = '/api/resolve?item_id=live-1';
  parent.variants[0].delivery.resources[1].delivery.sources[0].expires_at = '2020-01-01T00:00:00Z';
  const fresh = structuredClone(parent); delete fresh.variants[0].delivery.resources[1].delivery.sources[0].expires_at;
  let finish, capturedSignal;
  const { instance, store } = harness(data, async (item, signal) => {
    assert.equal(item.id, parent.id); capturedSignal = signal;
    return new Promise(resolve => { finish = resolve; });
  });
  instance.downloadLiveVideo(store.resultData.items[0]);
  await waitUntil(() => capturedSignal);
  await instance.handleCancelDownload(store.downloads[0].id);
  assert.ok(capturedSignal.aborted); assert.equal(store.downloads[0].status, 'cancelled');
  finish(fresh); await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(store.downloads[0].status, 'cancelled'); assert.equal(fetched.length, 0); assert.equal(clicked.length, 0);
});

test('PR8 review: ZIP compares decoded bytes to source size without treating gzip wire length as file size', async () => {
  const decoded = new Uint8Array(4096).fill(65), wire = gzipSync(decoded);
  assert.notEqual(wire.byteLength, decoded.byteLength);
  const server = createHttpServer((_, response) => {
    response.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Encoding': 'gzip', 'Content-Length': wire.byteLength });
    response.end(wire);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const source = `http://127.0.0.1:${server.address().port}/compressed-attachment`;
    const source2 = `http://127.0.0.1:${server.address().port}/compressed-attachment-2`;
    const data = fixture({ ...base, url: null, images: [source, source2] });
    data.items[0].variants[0].delivery.sources[0].size_bytes = decoded.byteLength;
    data.items[1].variants[0].delivery.sources[0].size_bytes = decoded.byteLength;
    const { instance, store } = harness(data);
    const observed = {};
    globalThis.fetch = async (url, options) => {
      fetched.push(url);
      const response = await originals.fetch(url, options);
      observed.wireHeader = Number(response.headers.get('content-length'));
      observed.decodedBody = (await response.clone().arrayBuffer()).byteLength;
      return response;
    };
    await instance.downloadAllMedia('images');
    assert.deepEqual(observed, { wireHeader: wire.byteLength, decodedBody: decoded.byteLength });
    assert.equal(store.downloads[0].status, 'completed', JSON.stringify({ ...observed, error: store.downloads[0].error }));
    const zip = await JSZip.loadAsync(await blobs.at(-1).arrayBuffer());
    const contents = await Object.values(zip.files)[0].async('uint8array');
    assert.deepEqual(contents, decoded);
    const invalid = fixture({ ...base, url: null, images: [source, source2] });
    invalid.items[0].variants[0].delivery.sources[0].size_bytes = decoded.byteLength + 1;
    const other = harness(invalid);
    await other.instance.downloadAllMedia('images');
    assert.equal(other.store.downloads[0].status, 'failed', 'declared media file size still protects decoded-body integrity');
    assert.match(other.store.downloads[0].error, /不完整/);
    assert.equal(blobs.length, 1, 'an incorrect decoded file size cannot create a second archive');
  } finally {
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  }
});

test('PR8 review: unexposed Content-Encoding on a CORS response is not proof of identity bytes', async () => {
  const decoded = new Uint8Array(4096).fill(65), wire = gzipSync(decoded);
  const data = fixture({ ...base, url: null, images: ['https://media.test/cors-compressed-image', 'https://media.test/cors-compressed-image-2'] });
  data.items[0].variants[0].delivery.sources[0].size_bytes = decoded.byteLength;
  data.items[1].variants[0].delivery.sources[0].size_bytes = decoded.byteLength;
  globalThis.fetch = async () => {
    // Content-Length is CORS-safelisted, Content-Encoding is not. This models
    // the browser-filtered response after the actual gzip decoding test above.
    const response = new Response(decoded, { headers: { 'content-type': 'image/jpeg', 'content-length': String(wire.byteLength) } });
    Object.defineProperty(response, 'type', { value: 'cors' });
    return response;
  };
  const { instance, store } = harness(data);
  await instance.downloadAllMedia('images');
  assert.equal(store.downloads[0].status, 'completed', store.downloads[0].error);
  const zip = await JSZip.loadAsync(await blobs.at(-1).arrayBuffer());
  assert.deepEqual(await Object.values(zip.files)[0].async('uint8array'), decoded);
});

// Only the transport bytes are synthetic; keep the exported source and its
// actual size contract intact when exercising the real renewal/download path.
function fixtureMediaFetch(source) {
  const bytes = new Uint8Array(source.size_bytes ?? 4);
  return async url => {
    fetched.push(url);
    return new Response(bytes, { headers: { 'content-type': 'video/mp4', 'content-length': String(bytes.length) } });
  };
}

// Explicit cross-language suite: ordinary npm test remains frontend-only.
if (process.env.DOKITOOL_MEDIA_INTEGRATION === '1') {
  const readRenewalEnvelopes = async () => {
    const exported = process.env.DOKITOOL_RENEWAL_FIXTURE
      ? await readFile(process.env.DOKITOOL_RENEWAL_FIXTURE, 'utf8')
      : execFileSync(process.env.DOKITOOL_PHP_BINARY || 'php', [fileURLToPath(new URL('../../backend/tests/unified-review-identity.php', import.meta.url)), '--export'], { encoding: 'utf8' });
    return JSON.parse(exported.replace(/^\uFEFF/, ''));
  };
  for (const scenario of ['play-endpoint', 'cdn']) for (const explicit of [false, true]) test(`PR8 integration: actual ${scenario} adapter renewal preserves ${explicit ? 'explicit' : 'default'} download identity`, async t => {
    const envelopes = await readRenewalEnvelopes();
    const pair = scenario === 'cdn' ? envelopes.cases.cdn : envelopes;
    assert.ok(pair?.before && pair?.after, `actual PHP export includes ${scenario} before/after responses`);
    const before = mediaContract.validateMediaEnvelope(pair.before);
    const after = mediaContract.validateMediaEnvelope(pair.after);
    const original = before.items[0], fresh = after.items.find(item => item.id === original.id);
    const chosen = original.variants.find(variant => variant.id === original.default.variant_id);
    const source = explicit
      ? chosen.delivery.sources.find(source => source.id !== original.default.source_id)
      : chosen.delivery.sources.find(source => source.id === original.default.source_id);
    assert.ok(source, 'fixture contains the selected primary or alternate source');
    // Fixture routes have distinct hosts for CDN URLs and explicit line queries
    // for play endpoints. Identify the expected renewed route independently of
    // the opaque production IDs whose stability this regression verifies.
    const route = value => scenario === 'cdn' ? new URL(value.url).hostname : new URL(value.url).searchParams.get('line');
    const renewed = fresh.variants.flatMap(variant => variant.delivery?.sources || []).find(candidate => route(candidate) === route(source));
    assert.ok(renewed, 'renewal contains the same fixture route');
    assert.notEqual(renewed.url, source.url, 'fixture actually renews the delivery credential');
    if (scenario === 'cdn') {
      assert.match(new URL(original.default.url).hostname, /\.douyinvod\.com$/);
      assert.notEqual(new URL(renewed.url).pathname, new URL(source.url).pathname, 'CDN signature path changes');
    }
    t.mock.method(Date, 'now', () => Date.parse(source.expires_at) + 1000);
    assert.ok(Date.parse(renewed.expires_at) > Date.now());
    let resolves = 0;
    const { instance, store, selection } = harness(before, async item => { resolves++; assert.equal(item.id, original.id); return fresh; });
    if (explicit) selection.choose({ variant_id: chosen.id, source_id: source.id });
    const selectedBefore = JSON.parse(JSON.stringify(selection.currentSelection.value));
    const domainBefore = JSON.stringify(store.resultData);
    globalThis.fetch = fixtureMediaFetch(renewed);
    await instance.downloadMainVideo(); await settled(store.downloads[0]);
    assert.equal(store.downloads[0].status, 'completed', JSON.stringify({ oldVariant: chosen.id, oldSource: source.id, error: store.downloads[0].error, fetched }));
    assert.equal(resolves, 1);
    assert.ok(fetched.length > 0 && fetched.every(url => url === renewed.url), 'renewal retains the exact source line even when server order changed');
    assert.deepEqual(selection.currentSelection.value, selectedBefore);
    assert.equal(JSON.stringify(store.resultData), domainBefore);
    if (explicit) {
      store.replaceItem(fresh);
      assert.equal(selection.currentTarget.value.url, renewed.url, 'refreshed UI resolves the same opaque selection');
    }
  });
  for (const scenario of ['play-endpoint', 'cdn']) test(`Renewal stability integration: actual ${scenario} pins variant-only source`, async t => {
    const envelopes = await readRenewalEnvelopes();
    const pair = scenario === 'cdn' ? envelopes.cases.cdn : envelopes;
    const before = mediaContract.validateMediaEnvelope(pair.before);
    const after = mediaContract.validateMediaEnvelope(pair.after);
    const original = before.items[0];
    const chosen = original.variants.find(variant => variant.id === original.default.variant_id);
    const source = chosen.delivery.sources[0];
    const fresh = after.items.find(item => item.id === original.id);
    const refreshedVariant = fresh.variants.find(variant => variant.id === chosen.id);
    const route = candidate => scenario === 'cdn' ? new URL(candidate.url).hostname : new URL(candidate.url).searchParams.get('line');
    const renewed = refreshedVariant.delivery.sources.find(candidate => route(candidate) === route(source));
    assert.ok(renewed, 'independent route evidence identifies the renewed source');
    assert.notEqual(renewed.url, source.url, 'credentials really changed');
    // The endpoint tape changes route order; the CDN tape renews only the
    // signature path. Keep both original tapes unmodified.
    if (scenario === 'play-endpoint') assert.notEqual(refreshedVariant.delivery.sources[0].id, source.id, 'endpoint fixture actually reorders the first source');
    assert.equal(renewed.id, source.id, 'the original adapter preserves this known route identity');
    t.mock.method(Date, 'now', () => Date.parse(source.expires_at) + 1000);
    assert.ok(Date.parse(renewed.expires_at) > Date.now());
    let resolves = 0;
    const { instance, store, selection } = harness(before, async item => {
      resolves++;
      assert.equal(item.id, original.id);
      return fresh;
    });
    selection.choose({ variant_id: chosen.id });
    const displayBefore = JSON.stringify(store.resultData);
    globalThis.fetch = fixtureMediaFetch(renewed);
    await instance.downloadMainVideo(); await settled(store.downloads[0]);
    assert.equal(store.downloads[0].status, 'completed', store.downloads[0].error);
    assert.equal(resolves, 1);
    assert.ok(fetched.length > 0 && fetched.every(url => url === renewed.url));
    assert.deepEqual(selection.currentSelection.value, { variant_id: chosen.id });
    assert.equal(JSON.stringify(store.resultData), displayBefore);
  });
  for (const scenario of ['play-endpoint', 'cdn']) for (const explicit of [false, true]) test(`Refresh recovery integration: actual ${scenario} ${explicit ? 'explicit' : 'default'} refreshes through resolveItem`, async t => {
    const envelopes = await readRenewalEnvelopes();
    const pair = scenario === 'cdn' ? envelopes.cases.cdn : envelopes;
    const before = mediaContract.validateMediaEnvelope(pair.before), after = mediaContract.validateMediaEnvelope(pair.after);
    const original = before.items[0], fresh = after.items.find(item => item.id === original.id);
    const variant = original.variants.find(value => value.id === original.default.variant_id);
    const source = variant.delivery.sources.find(value => explicit ? value.id !== original.default.source_id : value.id === original.default.source_id);
    const route = value => scenario === 'cdn' ? new URL(value.url).hostname : new URL(value.url).searchParams.get('line');
    const renewed = fresh.variants.flatMap(value => value.delivery?.sources || []).find(value => route(value) === route(source));
    assert.ok(renewed); assert.notEqual(renewed.url, source.url);
    const mediaBytes = renewed.size_bytes ?? 4; // CDN tape intentionally has unknown file size.
    t.mock.method(Date, 'now', () => Date.parse(source.expires_at) - 1000);
    let parserInstance; const requests = [];
    const { instance, store, selection } = harness(before, (item, signal) => parserInstance.resolveItem(item, signal));
    parserInstance = parser.useVideoParser({ videoStore: store, locale: ref('zh-CN'), showToast() {} });
    if (explicit) selection.choose({ variant_id: variant.id, source_id: source.id });
    const choice = JSON.stringify(selection.currentSelection.value), displayed = JSON.stringify(store.resultData);
    globalThis.fetch = async url => {
      const target = new URL(url, 'https://snap.dokitool.com');
      if (target.pathname === '/api/resolve') { requests.push(url); return new Response(JSON.stringify(pair.after), { headers: { 'content-type': 'application/json' } }); }
      fetched.push(url);
      return url === renewed.url ? new Response(new Uint8Array(mediaBytes), { headers: { 'content-type': 'video/mp4', 'content-length': String(mediaBytes) } }) : new Response('denied', { status: 403 });
    };
    await instance.downloadMainVideo(); await settled(store.downloads[0]);
    assert.equal(store.downloads[0].status, 'failed'); assert.equal(requests.length, 0);
    const firstRequests = fetched.length;
    await instance.handleRefreshDownload(store.downloads[0].id); await settled(store.downloads[0]);
    assert.equal(store.downloads[0].status, 'completed', JSON.stringify({ error: store.downloads[0].error, requests, fetched, expected: renewed.url }));
    assert.equal(requests.length, 1); assert.equal(requests[0], parser.resolveApiUrl(original.resolve_url));
    assert.ok(fetched.slice(firstRequests).length > 0 && fetched.slice(firstRequests).every(url => url === renewed.url));
    assert.equal(store.downloads[0].loaded, renewed.size_bytes);
    assert.equal(JSON.stringify(selection.currentSelection.value), choice); assert.equal(JSON.stringify(store.resultData), displayed);
  });
  for (const name of ['original', 'weibo']) test(`PR8 integration: actual ${name} refresh preserves explicit UI and download identity`, async t => {
    const exported = (await readRenewalEnvelopes()).cases[name];
    const before = mediaContract.validateMediaEnvelope(exported.before);
    const after = mediaContract.validateMediaEnvelope(exported.after);
    const original = before.items[0], fresh = after.items.find(item => item.id === original.id);
    const source = fresh.variants.find(variant => variant.id === fresh.default.variant_id).delivery.sources.find(source => source.id === fresh.default.source_id);
    if (source.expires_at) t.mock.method(Date, 'now', () => Date.parse(source.expires_at) - 1000);
    const { instance, store, selection } = harness(before);
    const choice = { variant_id: original.default.variant_id, source_id: original.default.source_id };
    selection.choose(choice);
    store.replaceItem(fresh);
    globalThis.fetch = fixtureMediaFetch(source);
    await instance.downloadMainVideo(); await settled(store.downloads[0]);
    assert.equal(store.downloads[0].status, 'completed', JSON.stringify({ oldChoice: choice, nextDefault: fresh.default, error: store.downloads[0].error, fetched }));
    assert.deepEqual(selection.currentSelection.value, choice);
    const url = mediaContract.sourceUrl(source, { apiOrigin: configuration.apiConfig.baseUrl });
    assert.equal(selection.currentTarget.value.url, url);
    assert.ok(fetched.length > 0 && fetched.every(value => value === url));
  });

  const readZuiyouResolveEnvelopes = async () => {
    const exported = process.env.DOKITOOL_ZUIYOU_FIXTURE
      ? await readFile(process.env.DOKITOOL_ZUIYOU_FIXTURE, 'utf8')
      : execFileSync(process.env.DOKITOOL_PHP_BINARY || 'php', [fileURLToPath(new URL('../../backend/tests/unified-review-platforms.php', import.meta.url)), '--export-zuiyou-resolve'], { encoding: 'utf8' });
    return JSON.parse(exported.replace(/^\uFEFF/, ''));
  };
  for (const missingSelected of [false, true]) test(`PR8 integration: actual Zuiyou resolve ${missingSelected ? 'rejects a missing selected item' : 'retains the selected item after an earlier entry disappears'}`, async () => {
    const envelopes = await readZuiyouResolveEnvelopes();
    const before = mediaContract.validateMediaEnvelope(envelopes.before);
    const selectedUrl = 'https://media.example.test/zuiyou-second.mp4';
    const original = before.items.find(item => item.default?.url === selectedUrl);
    assert.ok(original, 'fixture contains the selected second media resource');
    const { instance, store, selection } = harness(before);
    selection.selectItem(original.id);
    const choice = { variant_id: original.default.variant_id, source_id: original.default.source_id };
    selection.choose(choice);
    const domainBefore = JSON.stringify(store.resultData);
    const resolver = parser.useVideoParser({ videoStore: store, locale: ref('zh-CN'), showToast() {} });
    const mediaFetch = globalThis.fetch, resolveRequests = [];
    globalThis.fetch = async (url, options) => {
      if (new URL(url, 'https://snap.example.test').pathname === '/api/resolve') {
        resolveRequests.push(url);
        // This is the actual adapter's OK envelope. The real frontend resolver
        // must identify or reject the requested item; no simulated gateway 404.
        return Response.json(envelopes[missingSelected ? 'missing_selected' : 'missing_first']);
      }
      return mediaFetch(url, options);
    };
    if (missingSelected) {
      await assert.rejects(resolver.resolveItem(original), /解析响应缺少所请求条目/);
      assert.equal(JSON.stringify(store.resultData), domainBefore);
      assert.deepEqual(selection.currentSelection.value, choice);
      assert.deepEqual(fetched, [], 'a rejected resolve cannot request another media resource');
    } else {
      const resolved = await resolver.resolveItem(original);
      assert.equal(resolved.default.url, selectedUrl, 'the original opaque item ID still identifies the selected media');
      assert.equal(JSON.stringify(store.resultData), domainBefore, 'resolve remains pure until the UI applies its result');
      store.replaceItem(resolved);
      assert.deepEqual(selection.currentSelection.value, choice);
      assert.equal(selection.currentVideoUrl.value, selectedUrl);
      await instance.downloadMainVideo(); await settled(store.downloads[0]);
      assert.equal(store.downloads[0].status, 'manual', 'the frozen PHP envelope has no verified download candidate');
      assert.equal(store.downloads[0].url, selectedUrl);
      instance.handleBrowserDownload(store.downloads[0].id);
      assert.equal(clicked.at(-1).href, selectedUrl, 'manual fallback retains the resolved, explicitly selected media');
      assert.ok(!fetched.includes(selectedUrl), 'no CORS fetch to the original host');
    }
    assert.equal(resolveRequests.length, 1);
    assert.equal(new URL(resolveRequests[0], 'https://snap.example.test').searchParams.get('item_id'), original.id);
  });
}

if (process.env.DOKITOOL_MEDIA_INTEGRATION === '1') {
  const readPolicyEnvelopes = () => JSON.parse(execFileSync(
    process.env.DOKITOOL_PHP_BINARY || 'php',
    [fileURLToPath(new URL('../../backend/tests/media-policy-contract.php', import.meta.url)), '--export-integration'],
    { encoding: 'utf8' },
  ).replace(/^\uFEFF/, ''));

  test('PR9 integration: public policy views validate and preserve complete-file identities', () => {
    const exported = readPolicyEnvelopes();
    const views = Object.fromEntries(Object.entries(exported).map(([name, envelope]) => [name, mediaContract.validateMediaEnvelope(envelope)]));
    const normal = views.normal.items[0], debug = views.debug.items.find(item => item.id === normal.id);
    assert.ok(normal.variants.length < debug.variants.length, 'actual PHP public view removes eligible mux candidates');
    const complete = item => item.variants.filter(variant => variant.delivery?.kind === 'file');
    assert.deepEqual(complete(normal), complete(debug), 'every complete representation and source survives unchanged');
    assert.deepEqual(normal.default, debug.default, 'the frontend consumes the same server-selected file');
    const retained = views.protected.items[0];
    assert.ok(retained.variants.some(variant => variant.delivery?.kind === 'mux'), 'a protected processing version remains in the public contract');
    assert.equal(views.unavailable.items[0].default, null);
  });

  test('PR9 integration: actual public views and renewal preserve explicit selection and a frozen download plan', async t => {
    const exported = readPolicyEnvelopes();
    const debug = mediaContract.validateMediaEnvelope(exported.debug);
    const normal = mediaContract.validateMediaEnvelope(exported.normal);
    const renewed = mediaContract.validateMediaEnvelope(exported.renewed);
    const original = debug.items[0], fresh = renewed.items.find(item => item.id === original.id);
    const choice = { variant_id: original.default.variant_id, source_id: original.default.source_id };
    const { instance, store, selection } = harness(debug);
    selection.choose(choice);
    store.replaceItem(normal.items.find(item => item.id === original.id));
    assert.deepEqual(selection.currentSelection.value, choice);
    store.replaceItem(fresh);
    const expected = mediaContract.getDownloadTarget(fresh, choice, { apiOrigin: configuration.apiConfig.baseUrl });
    assert.equal(expected.kind, 'file');
    assert.notEqual(expected.url, original.default.url, 'the actual formatter fixture changes delivery credentials');
    const calls = [];
    globalThis.__uiDownloadManager = { async run(request, _signal, observe) {
      calls.push(structuredClone(request));
      // A later response must not rewrite a plan already delivered to the manager.
      store.replaceItem(original);
      const outcome = { id: request.id, transport: 'browser_streaming', status: 'completed', url: request.url,
        filename: request.filename, loaded: 4, total: 4, speed: 0, elapsed: 1, averageSpeed: 4 };
      observe(outcome); return outcome;
    } };
    t.after(() => { delete globalThis.__uiDownloadManager; });
    await instance.downloadMainVideo(); await settled(store.downloads[0]);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, expected.url);
    assert.equal(store.downloads[0].status, 'completed');
    assert.deepEqual(selection.currentSelection.value, choice, 'neither filtering nor renewal resets explicit identity');
  });

  test('PR9 integration: an explicitly selected version removed by the public view never borrows default', async () => {
    const exported = readPolicyEnvelopes();
    const debug = mediaContract.validateMediaEnvelope(exported.debug), normal = mediaContract.validateMediaEnvelope(exported.normal);
    const original = debug.items[0], visible = normal.items.find(item => item.id === original.id);
    const removed = original.variants.find(variant => !visible.variants.some(candidate => candidate.id === variant.id));
    assert.ok(removed, 'fixture contains a policy-filtered explicit candidate');
    const { instance, store, selection } = harness(debug);
    selection.choose({ variant_id: removed.id });
    store.replaceItem(visible);
    assert.equal(selection.currentTarget.value.kind, 'invalid');
    assert.match(selection.currentTarget.value.message, /已选版本不存在/);
    assert.deepEqual(selection.currentSelection.value, { variant_id: removed.id });
    await instance.downloadMainVideo();
    assert.equal(fetched.length, 0); assert.equal(clicked.length, 0);
  });

  for (const mode of ['normal', 'debug']) test(`PR9 integration: actual ${mode} resolve link preserves its candidate view`, async () => {
    const exported = readPolicyEnvelopes(), envelope = exported[mode];
    const data = mediaContract.validateMediaEnvelope(envelope), original = data.items[0];
    const { store } = harness(data), requests = [];
    const resolver = parser.useVideoParser({ videoStore: store, locale: ref('zh-CN'), showToast() {} });
    globalThis.fetch = async url => { requests.push(url); return Response.json(envelope); };
    const resolved = await resolver.resolveItem(original);
    assert.equal(resolved.id, original.id);
    assert.deepEqual(resolved.variants.map(variant => variant.id), original.variants.map(variant => variant.id));
    assert.equal(requests.length, 1);
    const resolveUrl = new URL(requests[0], 'https://snap.example.test');
    assert.equal(resolveUrl.searchParams.get('debug'), mode === 'debug' ? '1' : null);
  });
}

// Test-only extension. The validator, selection and download composables remain
// the existing PHP frontend product, and the envelopes come from Go's real
// signed HTTP boundary (which is independently compared to frozen PHP).
if (process.env.DOKITOOL_WEIBO_RENEWAL_FIXTURE) {
  for (const scenario of ['expired-renewal', 'applied-refresh']) for (const explicit of [false, true]) {
    test(`Go Weibo integration: ${scenario} preserves ${explicit ? 'explicit' : 'default'} signed download identity`, async t => {
      const pair = JSON.parse(await readFile(process.env.DOKITOOL_WEIBO_RENEWAL_FIXTURE, 'utf8'));
      const before = mediaContract.validateMediaEnvelope(pair.before);
      const after = mediaContract.validateMediaEnvelope(pair.after);
      assert.equal(before.items.length, 1, 'the compact single-item response needs no default_item_id');
      const original = before.items[0];
      const fresh = after.items.find(item => item.id === original.id);
      const chosen = original.variants.find(variant => explicit ? variant.metadata?.height === 1080 : variant.id === original.default.variant_id);
      assert.ok(chosen, 'fixture contains a complete alternate quality');
      assert.equal(chosen.delivery.kind, 'file');
      const source = chosen.delivery.sources[0];
      const renewed = fresh.variants.find(variant => variant.id === chosen.id)?.delivery.sources.find(candidate => candidate.id === source.id);
      assert.ok(renewed, 'renewal preserves the selected representation and source identity');
      assert.notEqual(renewed.url, source.url, 'signed ticket really changes');
      assert.equal(source.access, 'relay');
      assert.match(renewed.url, /^\/api\/media\/weibo\?ticket=/);
      const sourceURL = value => mediaContract.sourceUrl(value, { apiOrigin: configuration.apiConfig.baseUrl });
      const renewedURL = sourceURL(renewed);
      if (explicit) assert.notEqual(chosen.id, fresh.default.variant_id, 'explicit 1080p must not silently switch to server default 4K');
      t.mock.method(Date, 'now', () => scenario === 'expired-renewal' ? Date.parse(source.expires_at) + 1000 : Date.parse(renewed.expires_at) - 1000);
      assert.ok(Date.parse(renewed.expires_at) > Date.now());
      const mediaFetch = fixtureMediaFetch(renewed), resolveRequests = [];
      globalThis.fetch = async (url, options) => {
        const target = new URL(url, 'https://snap.dokitool.com');
        if (target.pathname === '/api/resolve') {
          resolveRequests.push(target);
          assert.equal(target.searchParams.get('item_id'), original.id);
          assert.equal(target.searchParams.get('schema_version'), '1.0');
          assert.equal(target.searchParams.get('url'), before.source_url);
          assert.equal(target.searchParams.get('debug'), null);
          return Response.json(pair.after);
        }
        return mediaFetch(url, options);
      };
      let resolver;
      const { instance, store, selection } = harness(before, (item, signal) => resolver.resolveItem(item, signal));
      resolver = parser.useVideoParser({ videoStore: store, locale: ref('zh-CN'), showToast() {} });
      if (explicit) selection.choose({ variant_id: chosen.id, source_id: source.id });
      const selectedBefore = JSON.parse(JSON.stringify(selection.currentSelection.value));
      if (scenario === 'applied-refresh') store.replaceItem(fresh);
      const domainBefore = JSON.stringify(store.resultData);
      await instance.downloadMainVideo();
      await settled(store.downloads[0]);
      assert.equal(store.downloads[0].status, 'completed', store.downloads[0].error);
      assert.equal(resolveRequests.length, scenario === 'expired-renewal' ? 1 : 0);
      assert.ok(fetched.length > 0 && fetched.every(url => url === renewedURL), 'every media request uses the same renewed signed source');
      assert.deepEqual(selection.currentSelection.value, selectedBefore);
      assert.equal(JSON.stringify(store.resultData), domainBefore, 'download renewal leaves the displayed response and explicit selection intact');
      store.replaceItem(fresh);
      assert.equal(selection.currentTarget.value.url, renewedURL);
      assert.deepEqual(selection.currentSelection.value, selectedBefore);
    });
  }
}

// A quality-only UI choice still resolves to one concrete source at the moment
// the task is created. Renewal must not reinterpret it as the new first route.
for (const mode of ['variant-only', 'default-without-source-ref']) {
  for (const renewedSource of ['retained', 'removed']) {
    test(`renewal snapshot: ${mode} keeps its original source when ${renewedSource}`, async () => {
      const original = fixtureItem(base);
      original.resolve_url = '/api/resolve?schema_version=1.0&item_id=item-1';
      original.variants[0].delivery.sources[0].expires_at = '2000-01-01T00:00:00Z';
      original.variants[0].delivery.sources[0].size_bytes = 4;
      original.default.expires_at = '2000-01-01T00:00:00Z';
      if (mode === 'default-without-source-ref') delete original.default.source_id;
      const renewed = structuredClone(original);
      const sameSource = { id: 's0', url: 'https://media.test/renewed.mp4?sig=a%2Bb&k=x+y', size_bytes: 7, expires_at: '2099-01-01T00:00:00Z' };
      const otherSource = { id: 's1', url: 'https://other.test/replacement.mp4', size_bytes: 11, expires_at: '2099-01-01T00:00:00Z' };
      renewed.variants[0].delivery.sources = renewedSource === 'retained' ? [otherSource, sameSource] : [otherSource];
      renewed.default = { variant_id: 'v0', source_id: 's1', url: otherSource.url, expires_at: otherSource.expires_at };
      let resolves = 0;
      const { instance, store, selection } = harness({ items: [original], default_item_id: original.id }, async item => {
        resolves++;
        assert.equal(item.id, original.id);
        return renewed;
      });
      if (mode === 'variant-only') selection.choose({ variant_id: 'v0' });
      const selectionBefore = JSON.parse(JSON.stringify(selection.currentSelection.value));
      const displayBefore = JSON.stringify(store.resultData);
      globalThis.fetch = async url => {
        fetched.push(url);
        const bytes = new Uint8Array(url === sameSource.url ? 7 : 11);
        return new Response(bytes, { headers: { 'content-type': 'video/mp4', 'content-length': String(bytes.length) } });
      };
      await instance.downloadMainVideo();
      await settled(store.downloads[0]);
      assert.equal(resolves, 1);
      assert.equal(JSON.stringify(store.resultData), displayBefore, 'renewal does not rewrite the displayed result');
      assert.deepEqual(selection.currentSelection.value, selectionBefore, 'task pinning does not overwrite the UI choice');
      if (renewedSource === 'removed') {
        assert.equal(store.downloads[0].status, 'failed', 'missing original source must not silently use the new first route');
        assert.match(store.downloads[0].error, /已选来源不存在/);
        assert.deepEqual(fetched, [], 'no media request is permitted after source identity disappeared');
      } else {
        assert.equal(store.downloads[0].status, 'completed', store.downloads[0].error);
        assert.ok(fetched.length > 0 && fetched.every(url => url === sameSource.url), 'use the original source ID and preserve renewed query bytes');
        assert.equal(store.downloads[0].loaded, 7, 'use the renewed source size, not the old or another route size');
        assert.equal(store.downloads[0].total, 7);
      }
    });
  }
}

// Regression supplied by dot's fixed-SHA investigation: an unknown expiry
// must not turn an explicit refresh action into another request to a stale URL.
function refreshFixture() {
  const original = fixtureItem(base);
  original.resolve_url = '/api/resolve?schema_version=1.0&item_id=item-1';
  original.variants[0].delivery.sources[0].size_bytes = 4;
  original.variants[0].metadata = { container: 'mov', extension: 'mov', mime_type: 'video/quicktime', evidence: 'probe' };
  const fresh = JSON.parse(JSON.stringify(original));
  const source = fresh.variants[0].delivery.sources[0];
  source.url = 'https://media.test/fresh.mov?sig=a%2Bb+z&part=1&part=2';
  source.size_bytes = 7;
  fresh.default = { ...fresh.default, url: source.url };
  return { original, fresh, freshURL: source.url };
}
for (const explicit of [false, true]) test(`refresh recovery: unknown expiry refreshes ${explicit ? 'explicit' : 'default'} once and keeps source facts`, async t => {
  if (explicit) {
    const descriptor = Object.getOwnPropertyDescriptor(AbortSignal, 'any');
    Object.defineProperty(AbortSignal, 'any', { configurable: true, value: undefined });
    t.after(() => Object.defineProperty(AbortSignal, 'any', descriptor));
  }
  const { original, fresh, freshURL } = refreshFixture();
  let resolves = 0;
  const { instance, store, selection } = harness({ items: [original], default_item_id: original.id }, async (item, signal) => {
    assert.equal(item.id, original.id); assert.equal(signal.aborted, false); resolves++;
    return fresh;
  });
  if (explicit) selection.choose({ variant_id: 'v0', source_id: 's0' });
  const choice = JSON.stringify(selection.currentSelection.value), displayed = JSON.stringify(store.resultData);
  globalThis.fetch = async url => {
    fetched.push(url);
    return url === base.url ? new Response('denied', { status: 403 }) : new Response(new Uint8Array(7), { headers: { 'content-type': 'video/mp4', 'content-length': '7' } });
  };
  await instance.downloadMainVideo(); await settled(store.downloads[0]);
  assert.equal(store.downloads[0].status, 'failed'); assert.equal(resolves, 0, '403 is not automatically diagnosed as expired');
  await instance.handleRetryDownload(store.downloads[0].id, true); await settled(store.downloads[0]);
  assert.equal(resolves, 1, 'one explicit refresh must call resolve despite unknown expiry');
  assert.equal(store.downloads[0].status, 'completed', store.downloads[0].error);
  assert.equal(store.downloads[0].loaded, 7); assert.equal(store.downloads[0].total, 7);
  assert.ok(store.downloads[0].filename.endsWith('.mov'));
  assert.equal(store.downloads.length, 1); assert.ok(fetched.includes(freshURL));
  assert.equal(fetched.filter(url => url === base.url).length, 2, 'initial HEAD and GET only; no stale requests after refresh');
  assert.equal(JSON.stringify(selection.currentSelection.value), choice);
  assert.equal(JSON.stringify(store.resultData), displayed);
});

for (const change of ['item', 'variant', 'source', 'expired', 'unavailable', 'kind', 'error']) test(`refresh recovery: rejects ${change} without borrowing the new default`, async () => {
  const { original, fresh } = refreshFixture();
  let resolves = 0;
  if (change === 'item') fresh.id = 'another-item';
  if (change === 'variant') { fresh.variants[0].id = 'new-variant'; fresh.default.variant_id = 'new-variant'; }
  if (change === 'source') { fresh.variants[0].delivery.sources[0].id = 'new-source'; fresh.default.source_id = 'new-source'; }
  if (change === 'expired') { fresh.variants[0].delivery.sources[0].expires_at = '2000-01-01T00:00:00Z'; fresh.default.expires_at = '2000-01-01T00:00:00Z'; }
  if (change === 'unavailable') fresh.variants[0].delivery.sources[0].availability = 'unavailable';
  if (change === 'kind') {
    fresh.variants[0].delivery = { kind: 'hls', scope: 'single', sources: fresh.variants[0].delivery.sources };
    fresh.default = null; fresh.default_unavailable_reason = 'processing_required';
  }
  const { instance, store, selection } = harness({ items: [original] }, async () => {
    resolves++; if (change === 'error') throw new Error('upstream unavailable'); return fresh;
  });
  selection.choose({ variant_id: 'v0', source_id: 's0' });
  globalThis.fetch = async url => { fetched.push(url); return new Response('denied', { status: 403 }); };
  await instance.downloadMainVideo(); await settled(store.downloads[0]);
  const count = fetched.length;
  await instance.handleRefreshDownload(store.downloads[0].id); await settled(store.downloads[0]);
  assert.equal(resolves, 1); assert.equal(store.downloads[0].status, 'failed');
  assert.equal(fetched.length, count, 'a rejected refresh must not fetch old or alternative media');
  assert.equal(store.downloads[0].nativeAvailable, false, 'a failed refresh must not expose the stale source link');
  assert.equal(store.downloads[0].url, undefined);
  assert.deepEqual(selection.currentSelection.value, { variant_id: 'v0', source_id: 's0' });
});

test('refresh recovery: ordinary retry remains ordinary; a failed fresh request cannot refresh itself', async () => {
  const { original, fresh, freshURL } = refreshFixture(); let resolves = 0;
  const { instance, store } = harness({ items: [original] }, async () => { resolves++; return fresh; });
  globalThis.fetch = async url => { fetched.push(url); return new Response('denied', { status: 403 }); };
  await instance.downloadMainVideo(); await settled(store.downloads[0]);
  await instance.handleRetryDownload(store.downloads[0].id); await settled(store.downloads[0]);
  assert.equal(resolves, 0);
  await instance.handleRefreshDownload(store.downloads[0].id); await settled(store.downloads[0]);
  assert.equal(resolves, 1); assert.equal(store.downloads[0].status, 'failed');
  assert.ok(fetched.includes(freshURL));
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(resolves, 1, 'no background resolve loop after failure');
});

for (const action of ['cancel', 'timeout']) test(`refresh recovery: ${action} prevents late resolver data and duplicate actions`, async t => {
  const { original, fresh } = refreshFixture(); let resolves = 0, finish, signal, expire;
  const { instance, store } = harness({ items: [original] }, async (_item, inputSignal) => {
    resolves++; signal = inputSignal; return new Promise(resolve => { finish = resolve; });
  });
  globalThis.fetch = async url => { fetched.push(url); return new Response('denied', { status: 403 }); };
  await instance.downloadMainVideo(); await settled(store.downloads[0]);
  const id = store.downloads[0].id, before = fetched.length;
  const timer = {}, realSet = globalThis.setTimeout, realClear = globalThis.clearTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => ms === 30000 ? (expire = callback, timer) : realSet(callback, ms, ...args));
  t.mock.method(globalThis, 'clearTimeout', value => { if (value !== timer) realClear(value); });
  const pending = instance.handleRefreshDownload(id);
  await waitUntil(() => resolves === 1);
  await Promise.all([instance.handleRefreshDownload(id), instance.handleRetryDownload(id), instance.handleClearCompleted(id)]);
  assert.equal(store.downloads.length, 1); assert.equal(resolves, 1);
  if (action === 'cancel') await instance.handleCancelDownload(id); else expire();
  await pending; await settled(store.downloads[0]);
  assert.equal(signal.aborted, true);
  assert.equal(store.downloads[0].status, action === 'cancel' ? 'cancelled' : 'failed');
  if (action === 'timeout') assert.match(store.downloads[0].error, /30 秒/);
  finish(fresh); await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(fetched.length, before); assert.equal(resolves, 1);
});

test('refresh recovery: late response does not change a newly selected work or its player', async () => {
  const { original, fresh, freshURL } = refreshFixture(); let finish;
  const { instance, store, selection } = harness({ items: [original] }, () => new Promise(resolve => { finish = resolve; }));
  globalThis.fetch = async url => { fetched.push(url); return url === base.url ? new Response('denied', { status: 403 }) : new Response(new Uint8Array(7), { headers: { 'content-type': 'video/mp4', 'content-length': '7' } }); };
  await instance.downloadMainVideo(); await settled(store.downloads[0]);
  const pending = instance.handleRefreshDownload(store.downloads[0].id);
  await waitUntil(() => finish);
  store.resultVersion++;
  store.resultData = fixture({ url: 'https://unrelated.test/next.mp4', title: 'next work' });
  const displayed = JSON.stringify(store.resultData), choice = JSON.stringify(selection.currentSelection.value);
  finish(fresh); await pending; await settled(store.downloads[0]);
  assert.equal(store.downloads[0].status, 'completed'); assert.ok(fetched.includes(freshURL));
  assert.equal(JSON.stringify(store.resultData), displayed); assert.equal(JSON.stringify(selection.currentSelection.value), choice);
});

for (const missing of ['source-id', 'resolve-url', 'owned-snapshot']) test(`refresh recovery: ${missing} cannot start a guessed refresh`, async () => {
  const { original } = refreshFixture(); let resolves = 0;
  if (missing === 'source-id') { delete original.variants[0].delivery.sources[0].id; delete original.default.source_id; }
  if (missing === 'resolve-url') delete original.resolve_url;
  const { instance, store } = harness({ items: [original] }, async () => { resolves++; return original; });
  globalThis.fetch = async url => { fetched.push(url); return new Response('denied', { status: 403 }); };
  if (missing === 'owned-snapshot') store.addDownload({ filename: 'restored.mov', url: base.url, status: 'failed', refreshAvailable: true });
  else { await instance.downloadMainVideo(); await settled(store.downloads[0]); assert.equal(store.downloads[0].refreshAvailable, false); }
  const count = fetched.length;
  await instance.handleRefreshDownload(store.downloads[0].id);
  assert.equal(resolves, 0); assert.equal(fetched.length, count); assert.equal(store.downloads[0].status, 'failed');
});

test('refresh recovery: button is only offered on settled owned file failures', async () => {
  for (const [status, observation, available, visible] of [
    ['failed', undefined, true, true], ['interrupted', undefined, true, true],
    ['completed', undefined, true, false], ['handed-off', undefined, true, false],
    ['cancelled', undefined, true, false], ['downloading', undefined, true, false],
    ['preparing', undefined, true, false], ['failed', 'unknown', true, false],
    ['failed', undefined, false, false],
  ]) {
    const html = await renderToString(createSSRApp({ render: () => h(DownloadCard, { downloads: [{ id: 1, filename: 'one.mov', status, observation, refreshAvailable: available }] }) }));
    assert.equal(html.includes('刷新链接并重试'), visible, `${status}/${observation}/${available}`);
  }
});

for (const acknowledgement of ['confirmed', 'rejected', 'reactivated']) test(`refresh recovery: Worker ${acknowledgement} acknowledgement is honored before resolve`, async t => {
  const { original, fresh, freshURL } = refreshFixture(); let resolves = 0, finish, reject, forgets = 0;
  const { instance, store } = harness({ items: [original] }, async () => { resolves++; return fresh; });
  store.updateDownload = (id, changes) => {
    const at = store.downloads.findIndex(task => task.id === id);
    if (at >= 0) store.downloads[at] = { ...store.downloads[at], ...changes };
  };
  const deliveries = [];
  globalThis.__uiDownloadManager = { async run(request, signal, observe) {
    deliveries.push(request);
    const success = request.url === freshURL;
    const result = { id: request.id, filename: request.filename, url: request.url, transport: 'browser_streaming', status: success ? 'completed' : 'failed', loaded: success ? 7 : 0, total: success ? 7 : 4, speed: 0, elapsed: 0, averageSpeed: 0 };
    observe(result);
    if (!success) throw new Error('HTTP 403');
    assert.equal(signal.aborted, false);
    return result;
  } };
  globalThis.__uiDownloadStreaming = { forgetStreaming: () => { forgets++; return new Promise((resolve, fail) => { finish = resolve; reject = fail; }); } };
  t.after(() => { delete globalThis.__uiDownloadManager; delete globalThis.__uiDownloadStreaming; });
  await instance.downloadMainVideo();
  // Observe the live Pinia row: updateDownload replaces its object.
  await waitUntil(() => store.downloads[0]?.status === 'failed');
  const id = store.downloads[0].id;
  const pending = instance.handleRefreshDownload(id);
  await waitUntil(() => forgets === 1);
  await Promise.all([instance.handleRefreshDownload(id), instance.handleRetryDownload(id), instance.handleClearCompleted(id)]);
  assert.equal(resolves, 0); assert.equal(deliveries.length, 1); assert.equal(forgets, 1);
  if (acknowledgement === 'rejected') reject(new Error('original Worker state is unknown'));
  else {
    if (acknowledgement === 'reactivated') store.updateDownload(id, { status: 'downloading' });
    finish();
  }
  await pending;
  if (acknowledgement === 'confirmed') {
    await waitUntil(() => store.downloads[0]?.status === 'completed');
    assert.equal(resolves, 1); assert.equal(deliveries.length, 2);
    assert.notEqual(deliveries[0].id, deliveries[1].id); assert.equal(deliveries[1].url, freshURL);
    assert.equal(deliveries[1].sourceSizes[freshURL], 7); assert.equal(deliveries[1].formatMime, 'video/quicktime');
    assert.equal(store.downloads[0].status, 'completed');
  } else { assert.equal(resolves, 0); assert.equal(deliveries.length, 1); }
});

test('Go public XHS live pairs reach individual and ZIP downloads', {
  skip: !process.env.DOKITOOL_XHS_PUBLIC_INTEGRATION_OUTPUT,
}, async () => {
  const outputs = JSON.parse(await readFile(process.env.DOKITOOL_XHS_PUBLIC_INTEGRATION_OUTPUT, 'utf8'));
  assert.equal(outputs.length, 4);
  for (const output of outputs) {
    const { instance, store, selection, toasts } = harness(output.data);
    const motions = store.resultData.items.map(item => item.variants[0].delivery.resources
      .find(resource => resource.role === 'motion').delivery.sources[0].url);
    assert.equal(new Set(motions).size, 2);
    assert.ok(motions.every(url => url.startsWith('https://')), 'new upstream hosts must reach both consumers over HTTPS');
    assert.equal(new URL(motions[0]).hostname, 'sns-v28.rednotecdn.com');
    assert.equal(new URL(motions[1]).hostname, 'media.next-provider.example.test');
    const covers = store.resultData.items.map(item => item.variants[0].delivery.resources
      .find(resource => resource.role === 'image').delivery.sources[0].url);
    for (let i = 0; i < 2; i++) {
      fetched = [];
      instance.downloadLiveVideo(store.resultData.items[i]);
      await settled(store.downloads.at(-1));
      assert.equal(store.downloads.at(-1).status, 'completed');
      assert.ok(fetched.length && fetched.every(url => url === motions[i]));
    }
    fetched = []; blobs = [];
    await instance.downloadAllMedia('live');
    assert.equal(store.downloads.at(-1).status, 'completed');
    assert.deepEqual(fetched.filter(url => !covers.includes(url)), motions, 'ZIP must use the same first motion sources as single saves, without a CDN-name filter');
    assert.ok(fetched.every(url => [...covers, ...motions].includes(url)), 'no undeclared or HTTP source is fetched');
    const zip = await JSZip.loadAsync(await blobs.at(-1).arrayBuffer());
    assert.equal(Object.keys(zip.files).length, 4);
    selection.selectItem(store.resultData.items[0].id);
    selection.choose({ variant_id: store.resultData.items[0].variants[0].id });
    const replacement = JSON.parse(JSON.stringify(store.resultData.items[0]));
    replacement.variants[0].id = 'replacement';
    store.replaceItem(replacement);
    const previous = store.downloads.length;
    fetched = [];
    instance.downloadLiveVideo(replacement);
    assert.equal(store.downloads.length, previous);
    assert.equal(fetched.length, 0);
    assert.ok(toasts.some(([message]) => message.includes('所选实况版本已不可用')));
  }
});

test('two page ZIP jobs serialize; cancelling the queued job fetches nothing and releases no extra slot', async () => {
  const first = harness({ ...base, url: null, images: ['https://media.test/queued-first.jpg', 'https://media.test/queued-first-b.jpg'] });
  const second = harness({ ...base, url: null, images: ['https://media.test/queued-second.jpg', 'https://media.test/queued-second-b.jpg'] });
  let finish;
  globalThis.fetch = async url => {
    fetched.push(url);
    if (url === 'https://media.test/queued-first.jpg') return new Promise(resolve => { finish = () => resolve(new Response(new Uint8Array([1, 2]), { headers: { 'Content-Type': 'image/jpeg', 'Content-Length': '2' } })); });
    return new Response(new Uint8Array([3, 4]), { headers: { 'Content-Type': 'image/jpeg', 'Content-Length': '2' } });
  };
  const running = first.instance.downloadAllMedia('images');
  await waitUntil(() => finish);
  const queued = second.instance.downloadAllMedia('images');
  assert.equal(second.store.downloads[0].status, 'queued');
  second.instance.handleCancelDownload(second.store.downloads[0].id);
  await queued;
  assert.equal(second.store.downloads[0].status, 'cancelled');
  assert.ok(fetched.includes('https://media.test/queued-first.jpg'));
  assert.ok(!fetched.some((u) => u.includes('queued-second')), 'cancelled queued ZIP job must fetch nothing');
  finish(); await running;
  assert.equal(first.store.downloads[0].status, 'completed');
  const third = harness({ ...base, url: null, images: ['https://media.test/queued-third.jpg', 'https://media.test/queued-third-b.jpg'] });
  await third.instance.downloadAllMedia('images');
  assert.equal(third.store.downloads[0].status, 'completed');
  assert.deepEqual(fetched, ['https://media.test/queued-first.jpg', 'https://media.test/queued-first-b.jpg', 'https://media.test/queued-third.jpg', 'https://media.test/queued-third-b.jpg']);
  assert.equal(clicked.length, 2);
});

test('googlevideo delivery uses isolated browsing context for attachment attempts, falls back to manual when popups are restricted, and preserves selection', async () => {
  const verifiedUrl = 'https://rr2---sn-a5mekn6s.googlevideo.com/videoplayback?expire=1762320000&itag=18&source=youtube&sparams=expire%2Citag%2Csource&sig=AAA&title=Sample_Video';
  const unverifiedSilentUrl = 'https://rr2---sn-a5mekn6s.googlevideo.com/videoplayback?expire=1762320000&itag=401&source=youtube&sparams=expire%2Citag%2Csource&sig=BBB';
  const item = {
    id: 'video-yt-1',
    type: 'video',
    state: 'ready',
    default: { variant_id: 'v-360p', source_id: 's-360p', url: verifiedUrl },
    variants: [
      {
        id: 'v-4k-silent',
        label: '2160p60 (4K · 仅视频无声)',
        metadata: { has_audio: false, container: 'mp4', extension: 'mp4', mime_type: 'video/mp4' },
        delivery: { kind: 'file', sources: [{ id: 's-4k', url: unverifiedSilentUrl, size_bytes: 712445280 }] },
      },
      {
        id: 'v-360p',
        label: '360p (含音频)',
        metadata: { width: 640, height: 360, has_audio: true, container: 'mp4', extension: 'mp4', mime_type: 'video/mp4' },
        delivery: { kind: 'file', sources: [{ id: 's-360p', url: verifiedUrl, size_bytes: 28523658 }] },
      },
    ],
  };

  // 1. Default eligible itag=18 attachment attempt -> isolated _blank context, opener & referrer protected
  clicked = []; fetched = [];
  const h1 = harness({ items: [item] });
  const initialSelection = JSON.stringify(h1.selection.currentSelection.value);
  await h1.instance.downloadMainVideo();
  assert.equal(h1.store.downloads.length, 1);
  assert.equal(h1.store.downloads[0].transport, 'browser_native');
  assert.equal(h1.store.downloads[0].status, 'handed-off');
  assert.equal(h1.store.downloads[0].statusText, '已交给浏览器');
  assert.equal(clicked.length, 1);
  assert.equal(clicked[0].href, verifiedUrl);
  assert.equal(clicked[0].target, '_blank', 'cross-origin native handoff must never navigate current tab');
  assert.equal(clicked[0].rel, 'noopener noreferrer');
  assert.equal(clicked[0].referrerPolicy, 'no-referrer');
  assert.equal(fetched.length, 0);
  assert.equal(globalThis.location.href, 'https://snap.dokitool.com/');
  assert.equal(JSON.stringify(h1.selection.currentSelection.value), initialSelection);

  // 1b. Popup-restricted environment on eligible itag=18 -> stays on page, lands in manual with explicit 打开源链接 action
  clicked = []; fetched = [];
  const origActivation = Object.getOwnPropertyDescriptor(globalThis.navigator || {}, 'userActivation');
  Object.defineProperty(globalThis.navigator, 'userActivation', { configurable: true, value: { isActive: false } });
  try {
    const hRestricted = harness({ items: [item] });
    await hRestricted.instance.downloadMainVideo();
    assert.equal(hRestricted.store.downloads.length, 1);
    assert.equal(hRestricted.store.downloads[0].status, 'manual');
    assert.equal(hRestricted.store.downloads[0].statusText, '打开源链接');
    assert.equal(hRestricted.store.downloads[0].nativeAvailable, true);
    assert.equal(clicked.length, 0, 'popup-restricted attempt must not fall back to current-tab navigation');
    assert.equal(globalThis.location.href, 'https://snap.dokitool.com/');
    assert.equal(JSON.stringify(hRestricted.selection.currentSelection.value), initialSelection);

    const restrictedCardHtml = await renderToString(createSSRApp({ render: () => h(DownloadCard, { downloads: hRestricted.store.downloads }) }));
    assert.ok(restrictedCardHtml.includes('打开源链接'), 'popup-restricted task must render explicit 打开源链接 action');

    // Clicking 打开源链接 while still restricted keeps manual state without navigating current tab
    hRestricted.instance.handleBrowserDownload(hRestricted.store.downloads[0].id);
    assert.equal(hRestricted.store.downloads[0].status, 'manual');
    assert.equal(clicked.length, 0);

    // Once user gesture / popup permission is active, clicking 打开源链接 opens isolated _blank context and hands off
    Object.defineProperty(globalThis.navigator, 'userActivation', { configurable: true, value: { isActive: true } });
    hRestricted.instance.handleBrowserDownload(hRestricted.store.downloads[0].id);
    assert.equal(hRestricted.store.downloads[0].status, 'handed-off');
    assert.equal(clicked.length, 1);
    assert.equal(clicked[0].href, verifiedUrl);
    assert.equal(clicked[0].target, '_blank');
    assert.equal(clicked[0].rel, 'noopener noreferrer');
    assert.equal(clicked[0].referrerPolicy, 'no-referrer');
  } finally {
    if (origActivation) Object.defineProperty(globalThis.navigator, 'userActivation', origActivation);
    else delete globalThis.navigator.userActivation;
  }

  // 1c. Document bubble-phase listener calling preventDefault() after anchor target listener -> no navigation, settles in manual, recovers after listener removal
  clicked = []; fetched = [];
  let bubbleObservedTargetPhaseUnprevented = false;
  const bubbleCancel = (event) => {
    if (event.target?.tag === 'a') {
      bubbleObservedTargetPhaseUnprevented = event.defaultPrevented === false;
      event.preventDefault();
    }
  };
  globalThis.document.addEventListener('click', bubbleCancel);
  try {
    const hBubble = harness({ items: [item] });
    await hBubble.instance.downloadMainVideo();
    assert.equal(bubbleObservedTargetPhaseUnprevented, true, 'anchor target phase must have run before document bubble listener called preventDefault()');
    assert.equal(hBubble.store.downloads.length, 1);
    assert.equal(hBubble.store.downloads[0].status, 'manual');
    assert.equal(hBubble.store.downloads[0].statusText, '打开源链接');
    assert.equal(hBubble.store.downloads[0].nativeAvailable, true);
    assert.equal(clicked.length, 0, 'document bubble preventDefault() must prevent navigation and avoid false handed-off');
    assert.equal(globalThis.location.href, 'https://snap.dokitool.com/');
    assert.equal(JSON.stringify(hBubble.selection.currentSelection.value), initialSelection);

    // While document bubble listener is still active, manual 打开源链接 click is also intercepted and remains manual
    hBubble.instance.handleBrowserDownload(hBubble.store.downloads[0].id);
    assert.equal(hBubble.store.downloads[0].status, 'manual');
    assert.equal(clicked.length, 0);

    // Removing the document bubble listener allows 打开源链接 to hand off normally
    globalThis.document.removeEventListener('click', bubbleCancel);
    hBubble.instance.handleBrowserDownload(hBubble.store.downloads[0].id);
    assert.equal(hBubble.store.downloads[0].status, 'handed-off');
    assert.equal(clicked.length, 1);
    assert.equal(clicked[0].href, verifiedUrl);
    assert.equal(clicked[0].target, '_blank');
    assert.equal(clicked[0].rel, 'noopener noreferrer');
    assert.equal(clicked[0].referrerPolicy, 'no-referrer');
    assert.equal(globalThis.location.href, 'https://snap.dokitool.com/');
    assert.equal(JSON.stringify(hBubble.selection.currentSelection.value), initialSelection);
  } finally {
    globalThis.document.removeEventListener('click', bubbleCancel);
  }

  // 2. Explicit selection of unverified 4K silent stream -> transport=undefined, status='manual', no auto-click
  clicked = []; fetched = [];
  const h2 = harness({ items: [item] });
  h2.selection.choose({ variant_id: 'v-4k-silent', source_id: 's-4k' });
  const chosen4K = JSON.stringify(h2.selection.currentSelection.value);
  await h2.instance.downloadMainVideo();
  assert.equal(h2.store.downloads.length, 1);
  assert.equal(h2.store.downloads[0].transport, undefined);
  assert.equal(h2.store.downloads[0].status, 'manual');
  assert.equal(h2.store.downloads[0].statusText, '打开源链接');
  assert.equal(h2.store.downloads[0].nativeAvailable, true);
  assert.equal(clicked.length, 0, 'unverified stream must not auto-open or claim handed-off');
  assert.equal(JSON.stringify(h2.selection.currentSelection.value), chosen4K);

  const cardHtml = await renderToString(createSSRApp({ render: () => h(DownloadCard, { downloads: h2.store.downloads }) }));
  assert.ok(cardHtml.includes('打开源链接'), 'manual task must render explicit 打开源链接 action');

  // 3. Duplicate click while manual card is present is deduplicated without creating a second card
  await h2.instance.downloadMainVideo();
  assert.equal(h2.store.downloads.length, 1);
  assert.ok(h2.toasts.some(([msg]) => msg.includes('该资源已有下载任务')));

  // 4. Explicit user click on 打开源链接 (handleBrowserDownload) transitions manual -> handed-off
  h2.instance.handleBrowserDownload(h2.store.downloads[0].id);
  assert.equal(h2.store.downloads[0].status, 'handed-off');
  assert.equal(clicked.length, 1);
  assert.equal(clicked[0].href, unverifiedSilentUrl);
  assert.equal(clicked[0].target, '_blank');
  assert.equal(clicked[0].rel, 'noopener noreferrer');
  assert.equal(clicked[0].referrerPolicy, 'no-referrer');
  assert.equal(JSON.stringify(h2.selection.currentSelection.value), chosen4K);

  // 5. Deferred item cancelled during resolve before googlevideo handoff never opens or hands off
  clicked = []; fetched = [];
  let finishDeferred;
  const deferredItem = {
    id: 'video-yt-deferred',
    type: 'video',
    state: 'deferred',
    resolve_url: '/api/resolve?schema_version=1.0&url=https%3A%2F%2Fwww.youtube.com%2Fwatch%3Fv%3Daqz-KE-bpKQ&item_id=video-yt-deferred',
    default: null,
    default_unavailable_reason: 'needs_resolve',
    variants: [],
  };
  const h3 = harness({ items: [deferredItem] }, () => new Promise(resolve => { finishDeferred = resolve; }));
  const pDownload = h3.instance.downloadMainVideo();
  await waitUntil(() => typeof finishDeferred === 'function');
  h3.instance.handleCancelDownload(h3.store.downloads[0].id);
  finishDeferred({ ...item, id: 'video-yt-deferred' });
  await pDownload;
  assert.equal(h3.store.downloads[0].status, 'cancelled');
  assert.equal(clicked.length, 0);
});

test('instagram Reel CTApqC8BGWd default selects unknown-audio MP4 while explicit silent variant selection survives renewal', async () => {
  const defaultProgUrl1 = 'https://scontent-nrt1-2.cdninstagram.com/o1/v/t16/f2/m69/progressive.mp4?oh=111&oe=6AF3C02E';
  const defaultProgUrl2 = 'https://scontent-sjc3-1.cdninstagram.com/o1/v/t16/f2/m69/progressive.mp4?oh=222&oe=6AF4D000';
  const silent720Url1 = 'https://scontent-nrt1-1.cdninstagram.com/o1/v/t2/f2/m86/dash720.mp4?oh=111&oe=6AEFD2C1';
  const silent720Url2 = 'https://scontent-sjc3-1.cdninstagram.com/o1/v/t2/f2/m86/dash720.mp4?oh=222&oe=6AF4D000';

  const makeIgItem = (progUrl, silentUrl) => ({
    id: 'video-effc0b9bf766e920467c46ad',
    type: 'video',
    index: 1,
    title: 'Video by mrcigar',
    resolve_url: '/api/resolve?schema_version=1.0&url=https%3A%2F%2Fwww.instagram.com%2Freel%2FCTApqC8BGWd%2F&item_id=video-effc0b9bf766e920467c46ad',
    default: {
      variant_id: 'v-a698ab6367a002b2ccbf3d6c',
      source_id: 's-c91288981d13aec803576095',
      url: progUrl,
    },
    variants: [
      {
        id: 'v-091f1be2ab5ae766f8148364',
        label: '720p (仅视频无声)',
        metadata: { width: 720, height: 1280, fps: 30, has_audio: false, hdr_type: 'sdr', container: 'mp4', extension: 'mp4', mime_type: 'video/mp4' },
        delivery: { kind: 'file', sources: [{ id: 's-2857907234c796d9a6ef9c64', url: silentUrl }] },
      },
      {
        id: 'v-a698ab6367a002b2ccbf3d6c',
        label: '默认画质',
        metadata: { container: 'mp4', extension: 'mp4', hdr_type: 'sdr', mime_type: 'video/mp4' },
        delivery: { kind: 'file', sources: [{ id: 's-c91288981d13aec803576095', size_bytes: 4, url: progUrl }] },
      },
      {
        id: 'v-32efb98f2fc1b1d67263d113',
        label: '仅音频 M4A (39 kbps)',
        metadata: { has_audio: true, container: 'mp4', extension: 'm4a', mime_type: 'audio/mp4' },
        delivery: { kind: 'file', sources: [{ id: 's-39962a259f58567d6c39058d', url: 'https://scontent-nrt1-1.cdninstagram.com/o1/v/t16/f2/m69/audio.mp4' }] },
      },
    ],
  });

  // 1. Default selection uses the unknown-audio progressive MP4, not 720p silent DASH.
  const hDefault = harness({ platform: 'instagram', items: [makeIgItem(defaultProgUrl1, silent720Url1)], default_item_id: 'video-effc0b9bf766e920467c46ad' });
  assert.equal(hDefault.currentVideoUrl.value, defaultProgUrl1);

  // 2. Explicit selection of 720p silent DASH variant survives source renewal without being overwritten by default.
  let failFirst = true;
  globalThis.__uiDownloadManager = {
    async run(req, _sig, observe) {
      if (failFirst) {
        failFirst = false;
        const snap = { id: req.id, transport: 'browser_streaming', status: 'failed', filename: req.filename, url: req.url, loaded: 0, total: 0, speed: 0, elapsed: 0.1, averageSpeed: 0, error: '连接中断' };
        observe(snap);
        throw new Error('连接中断');
      }
      const snap = { id: req.id, transport: 'browser_streaming', status: 'completed', filename: req.filename, url: req.url, loaded: 4, total: 4, speed: 4, elapsed: 0.1, averageSpeed: 4 };
      observe(snap);
      return snap;
    },
  };
  try {
    const hExplicit = harness(
      { platform: 'instagram', items: [makeIgItem(defaultProgUrl1, silent720Url1)], default_item_id: 'video-effc0b9bf766e920467c46ad' },
      async () => makeIgItem(defaultProgUrl2, silent720Url2),
    );
    hExplicit.selection.choose({ variant_id: 'v-091f1be2ab5ae766f8148364', source_id: 's-2857907234c796d9a6ef9c64' });
    assert.equal(hExplicit.currentVideoUrl.value, silent720Url1);

    await hExplicit.instance.downloadMainVideo();
    await settled(hExplicit.store.downloads[0]);
    assert.equal(hExplicit.store.downloads[0].status, 'failed');
    assert.equal(hExplicit.store.downloads[0].url, silent720Url1);
    assert.equal(hExplicit.store.downloads[0].refreshAvailable, true);

    await hExplicit.instance.handleRefreshDownload(hExplicit.store.downloads[0].id);
    await settled(hExplicit.store.downloads[0]);
    assert.equal(hExplicit.store.downloads[0].status, 'completed');
    assert.equal(hExplicit.store.downloads[0].url, silent720Url2, 'renewal must keep explicitly selected silent 720p source, not revert to unknown-audio default');
    assert.deepEqual(hExplicit.selection.currentSelection.value, { variant_id: 'v-091f1be2ab5ae766f8148364', source_id: 's-2857907234c796d9a6ef9c64' });
  } finally {
    delete globalThis.__uiDownloadManager;
  }
});

test('tbvideo manual fallback on pipigx and zuiyou allows a fresh main-button attempt while preserving card actions and googlevideo manual deduplication', async () => {
  for (const platform of ['pipigx', 'zuiyou']) {
    clicked = []; fetched = [];
    const tbUrl = `https://tbvideo.ixiaochuan.cn/${platform}-video.mp4`;
    const tbItem = {
      id: `${platform}-1`,
      type: 'video',
      state: 'ready',
      default: { variant_id: 'v0', source_id: 's0', url: tbUrl },
      variants: [
        {
          id: 'v0',
          metadata: { width: 720, height: 1280, container: 'mp4', extension: 'mp4', mime_type: 'video/mp4', evidence: 'upstream' },
          delivery: { kind: 'file', sources: [{ id: 's0', url: tbUrl }] },
        },
      ],
      tbvideo: { platform, pid: '1001', vid: '2002', sources: {} },
    };

    const hTb = harness({ platform, items: [tbItem], default_item_id: tbItem.id });

    // 1. First main-button click falls back to manual (no verified tbvideo candidate).
    await hTb.instance.downloadMainVideo();
    await settled(hTb.store.downloads[0]);
    assert.equal(hTb.store.downloads.length, 1);
    assert.equal(hTb.store.downloads[0].status, 'manual');
    assert.equal(hTb.store.downloads[0].url, tbUrl);

    // 2. Clicking the main download button again starts a new attempt instead of being blocked by manual deduplication.
    await hTb.instance.downloadMainVideo();
    await settled(hTb.store.downloads[1]);
    assert.equal(hTb.store.downloads.length, 2, `${platform}: second main-button click must create a new attempt`);
    assert.equal(hTb.store.downloads[1].status, 'manual');
    assert.ok(!hTb.toasts.some(([msg]) => msg.includes('该资源已有下载任务')), `${platform}: must not toast duplicate task on legacy manual fallback`);

    // 3. Existing card action (handleBrowserDownload) opens the source link and transitions that card to handed-off.
    hTb.instance.handleBrowserDownload(hTb.store.downloads[0].id);
    assert.equal(hTb.store.downloads[0].status, 'handed-off');
    assert.equal(clicked.length, 1);
    assert.equal(clicked[0].href, tbUrl);

    // 4. Existing card retry (handleRetryDownload) re-runs in place on the second card without adding a third card.
    await hTb.instance.handleRetryDownload(hTb.store.downloads[1].id);
    await settled(hTb.store.downloads[1]);
    assert.equal(hTb.store.downloads.length, 2);
    assert.equal(hTb.store.downloads[1].status, 'manual');
  }
});

test('toutiaovod delivery presents honest manual 打开源链接 state without fake handed-off or cross-origin fetch and names MP4s as .mp4', async () => {
  clicked = [];
  fetched = [];
  const toutiaoUrl =
    'https://v3-web.toutiaovod.com/11bf2e6d39c589275cf3cd937691188a/68eb15d2/video/tos/cn/tos-cn-v-0004c002-alinc2/oAPBf0iAn7t9hA9E3IiC0Az7EBBAvIQymKsxIo/?a=24&br=2092&ch=0&cr=0&cs=0&cv=1&dr=0&ds=4&er=0&l=20261110&lr=all&mime_type=video_mp4&net=0&pl=0&qs=0&rc=anY6cHM5cjN2MzMzNDczM0ApZTwzNWQ0Ozw6Nzw6Ozg1NGdfYGJfMmRzL25gLS1kLTBzczJgXy0yMzJiNS8tNTEuXmI6Yw%3D%3D';
  const toutiaoItem = {
    id: 'video-1',
    type: 'video',
    index: 1,
    state: 'ready',
    default: { variant_id: 'v-1080p', source_id: 's-0', url: toutiaoUrl, access: 'direct' },
    variants: [
      {
        id: 'v-1080p',
        label: '1080p',
        metadata: { width: 1920, height: 1080, fps: 30, bitrate_bps: 2142661, video_codec: 'h264', evidence: 'upstream' },
        delivery: { kind: 'file', sources: [{ id: 's-0', url: toutiaoUrl, access: 'direct', size_bytes: 25912280 }] },
      },
    ],
  };

  const hToutiao = harness({
    platform: 'toutiao',
    title: '南大光电重大突破',
    items: [toutiaoItem],
    default_item_id: toutiaoItem.id,
  });

  await hToutiao.instance.downloadMainVideo();
  await settled(hToutiao.store.downloads[0]);
  assert.equal(fetched.length, 0, 'toutiaovod must never trigger JS/SW cross-origin fetch');
  assert.equal(hToutiao.store.downloads.length, 1);
  assert.equal(hToutiao.store.downloads[0].status, 'manual');
  assert.equal(hToutiao.store.downloads[0].statusText, '打开源链接');
  assert.equal(hToutiao.store.downloads[0].transport, undefined);
  assert.equal(hToutiao.store.downloads[0].nativeAvailable, true);
  assert.equal(hToutiao.store.downloads[0].filename, '南大光电重大突破.mp4');
  assert.ok(
    hToutiao.toasts.some(([msg]) => msg.includes('因头条 CDN 限制跨域直下') && msg.includes('视频另存为')),
    'must toast clear right-click / long-press save guidance',
  );
  assert.equal(clicked.length, 1);
  assert.equal(clicked[0].href, toutiaoUrl);
  assert.equal(clicked[0].filename, '南大光电重大突破.mp4');
  assert.equal(clicked[0].target, '_blank');
  assert.equal(clicked[0].rel, 'noopener noreferrer');
  assert.equal(clicked[0].referrerPolicy, 'no-referrer');

  const cardHtml = await renderToString(createSSRApp({ render: () => h(DownloadCard, { downloads: hToutiao.store.downloads }) }));
  assert.ok(cardHtml.includes('打开源链接'), 'manual card must expose 打开源链接 action');
  assert.ok(!cardHtml.includes('已交给浏览器'), 'toutiaovod card must never falsely claim 已交给浏览器');

  // Clicking 打开源链接 on the card re-opens the isolated tab while keeping honest manual state
  hToutiao.instance.handleBrowserDownload(hToutiao.store.downloads[0].id);
  assert.equal(hToutiao.store.downloads[0].status, 'manual');
  assert.equal(hToutiao.store.downloads[0].statusText, '打开源链接');
  assert.equal(clicked.length, 2);
  assert.equal(clicked[1].href, toutiaoUrl);

  // Popup-blocked fallback also settles cleanly in manual ("打开源链接") while keeping .mp4 filename
  clicked = [];
  const blockClick = (e) => e.preventDefault();
  globalThis.document.addEventListener('click', blockClick);
  try {
    const hBlocked = harness({
      platform: 'toutiao',
      title: '南大光电重大突破',
      items: [toutiaoItem],
      default_item_id: toutiaoItem.id,
    });
    await hBlocked.instance.downloadMainVideo();
    await settled(hBlocked.store.downloads[0]);
    assert.equal(clicked.length, 0);
    assert.equal(hBlocked.store.downloads[0].status, 'manual');
    assert.equal(hBlocked.store.downloads[0].statusText, '打开源链接');
    assert.equal(hBlocked.store.downloads[0].filename, '南大光电重大突破.mp4');
    assert.ok(
      hBlocked.toasts.some(([msg]) => msg.includes('打开源链接') && msg.includes('视频另存为')),
    );
  } finally {
    globalThis.document.removeEventListener('click', blockClick);
  }
});

test('zuiyou and pipigx manual-entry filenames use .mp4 while genuinely unknown formats retain .bin', async () => {
  clicked = [];
  fetched = [];

  // 1. Zuiyou production shape (no metadata.extension/mime_type, opaque path on web-v01.izuiyou.com + tbvideo.vid)
  const zuiyouUrl = 'http://web-v01.izuiyou.com/zyvqwz/52/1a/afac-65fe-11eb-97df-00163e143aa6?auth_key=1794300000-0-0-test';
  const zuiyouItem = {
    id: 'video-1',
    type: 'video',
    index: 1,
    state: 'ready',
    default: { variant_id: 'v-0', source_id: 's-0', url: zuiyouUrl, access: 'direct' },
    variants: [
      {
        id: 'v-0',
        metadata: { duration_ms: 333000, evidence: 'upstream' },
        delivery: { kind: 'file', sources: [{ id: 's-0', url: zuiyouUrl, access: 'direct' }] },
      },
    ],
    tbvideo: { platform: 'zuiyou', pid: '163566379', vid: '1028117147', sources: {} },
  };
  const hZuiyou = harness({
    platform: 'zuiyou',
    title: '笑死了哈哈哈哈哈',
    items: [zuiyouItem],
    default_item_id: zuiyouItem.id,
  });
  await hZuiyou.instance.downloadMainVideo();
  await settled(hZuiyou.store.downloads[0]);
  assert.equal(hZuiyou.store.downloads[0].status, 'manual');
  assert.equal(hZuiyou.store.downloads[0].statusText, '打开源链接');
  assert.equal(hZuiyou.store.downloads[0].filename, '笑死了哈哈哈哈哈.mp4');

  // 2. Genuinely unknown format (no metadata, no mime_type param, no MP4 path/bucket) retains .bin
  const opaqueUrl = 'https://cdn.unknown-example.test/stream/opaque-object?token=abc';
  const unknownItem = {
    id: 'video-unknown',
    type: 'video',
    index: 1,
    state: 'ready',
    default: { variant_id: 'v-0', source_id: 's-0', url: opaqueUrl, access: 'direct' },
    variants: [
      {
        id: 'v-0',
        metadata: { evidence: 'upstream' },
        delivery: { kind: 'file', sources: [{ id: 's-0', url: opaqueUrl, access: 'direct' }] },
      },
    ],
  };
  const prevManager = globalThis.__uiDownloadManager;
  globalThis.__uiDownloadManager = {
    async run(request, _signal, observe) {
      const snap = {
        id: request.id,
        transport: 'browser_streaming',
        status: 'manual',
        filename: request.filename,
        url: request.url,
        loaded: 0,
        total: 0,
        speed: 0,
        elapsed: 0,
        averageSpeed: 0,
      };
      observe(snap);
      return snap;
    },
  };
  try {
    const hUnknown = harness({
      platform: 'douyin',
      title: '未知格式流',
      items: [unknownItem],
      default_item_id: unknownItem.id,
    });
    await hUnknown.instance.downloadMainVideo();
    await settled(hUnknown.store.downloads[0]);
    assert.equal(hUnknown.store.downloads[0].filename, '未知格式流.bin');
  } finally {
    globalThis.__uiDownloadManager = prevManager;
  }
});

test('homepage button row stays fixed to popular platforms without 更多平台 dropdown, disables popular tabs turned off in catalog, and keeps full platform list in Supported_Platforms', async () => {
  assert.deepEqual([...platforms.POPULAR_PLATFORM_IDS], [
    'douyin', 'kuaishou', 'bilibili', 'xiaohongshu', 'weibo', 'x', 'youtube', 'instagram', 'facebook',
  ]);
  assert.equal(platforms.groupedPlatformTabs, undefined);

  const expectedOrder = ['all', 'douyin', 'kuaishou', 'bilibili', 'xiaohongshu', 'weibo', 'x', 'youtube', 'instagram', 'facebook'];
  const expectedLabels = ['所有平台', '抖音', '快手', 'B站', '小红书', '微博', 'X', 'YouTube', 'Instagram', 'Facebook'];

  const snapshotCopy = platforms.supportedPlatforms.value;
  try {
    // 1. Default snapshot: exact 10 tabs, all enabled, no 更多平台
    const initialTabs = platforms.platformTabs('zh-CN');
    assert.deepEqual(initialTabs.map((t) => t.key), expectedOrder);
    assert.deepEqual(initialTabs.map((t) => t.label), expectedLabels);
    assert.ok(initialTabs.every((t) => !t.disabled));

    const ssrPreReady = await renderToString(
      createSSRApp({ render: () => h(HeroSection, { locale: 'zh-CN', currentPlatform: 'all', isReady: false }) }),
    );
    const ssrReady = await renderToString(
      createSSRApp({ render: () => h(HeroSection, { locale: 'zh-CN', currentPlatform: 'all', isReady: true }) }),
    );
    for (const html of [ssrPreReady, ssrReady]) {
      assert.deepEqual(
        [...html.matchAll(/data-platform-tab="([^"]+)"/g)].map((m) => m[1]),
        expectedOrder,
      );
      assert.ok(!html.includes('更多平台'));
      assert.doesNotMatch(html, /data-more-platforms-toggle|data-more-platform-tab/);
      for (const nonPopular of ['今日头条', '皮皮虾', '皮皮搞笑', '最右', 'Tumblr']) {
        assert.ok(!html.includes(nonPopular), `non-popular platform ${nonPopular} must not appear in HeroSection`);
      }
      assert.match(html, /data-reserve="正在准备…"[^>]*data-reserve-alt="开始解析"/);
    }

    // 2. Online catalog adds a new platform (threads): button row count & order unchanged, Supported_Platforms shows it
    platforms.supportedPlatforms.value = platforms.readPlatformCatalog({
      schema_version: '1.0',
      code: 'OK',
      data: {
        platforms: [
          ...snapshotCopy,
          { id: 'threads', name: 'Threads', site_url: 'https://www.threads.net/', icon: 'threads', capabilities: ['video'] },
        ],
      },
    });
    assert.deepEqual(platforms.platformTabs('zh-CN').map((t) => t.key), expectedOrder);
    const gridWithThreads = await renderToString(
      createSSRApp({ render: () => h(PlatformGrid, { locale: 'zh-CN' }) }),
    );
    for (const label of ['抖音', '今日头条', '皮皮虾', '皮皮搞笑', '最右', 'Tumblr', 'Threads']) {
      assert.ok(gridWithThreads.includes(label));
    }

    // 3. Online catalog disables a popular platform (facebook): button stays in exact position & order, marked disabled
    platforms.supportedPlatforms.value = platforms.readPlatformCatalog({
      schema_version: '1.0',
      code: 'OK',
      data: {
        platforms: snapshotCopy.filter((p) => p.id !== 'facebook'),
      },
    });
    const tabsWithoutFb = platforms.platformTabs('zh-CN');
    assert.deepEqual(tabsWithoutFb.map((t) => t.key), expectedOrder);
    assert.equal(tabsWithoutFb.find((t) => t.key === 'facebook')?.disabled, true);
    assert.equal(tabsWithoutFb.find((t) => t.key === 'douyin')?.disabled, false);

    const heroWithoutFb = await renderToString(
      createSSRApp({ render: () => h(HeroSection, { locale: 'zh-CN', currentPlatform: 'all', isReady: true }) }),
    );
    assert.deepEqual(
      [...heroWithoutFb.matchAll(/data-platform-tab="([^"]+)"/g)].map((m) => m[1]),
      expectedOrder,
    );
    assert.match(heroWithoutFb, /data-platform-tab="facebook"[^>]*disabled[^>]*aria-disabled="true"/);
  } finally {
    platforms.supportedPlatforms.value = snapshotCopy;
  }

  // 4. English mode uses capitalized English display names on platform buttons
  const enTabs = platforms.platformTabs('en');
  assert.deepEqual(enTabs.map((t) => t.key), expectedOrder);
  assert.deepEqual(enTabs.map((t) => t.label), [
    'All', 'Douyin', 'Kuaishou', 'Bilibili', 'Xiaohongshu', 'Weibo', 'X', 'YouTube', 'Instagram', 'Facebook',
  ]);
  const heroEn = await renderToString(
    createSSRApp({ render: () => h(HeroSection, { locale: 'en', currentPlatform: 'all', isReady: true }) }),
  );
  for (const enLabel of ['All', 'Douyin', 'Kuaishou', 'Bilibili', 'Xiaohongshu', 'Weibo', 'X', 'YouTube', 'Instagram', 'Facebook']) {
    assert.match(heroEn, new RegExp(`>${enLabel}</span>`), `English HeroSection must render ${enLabel}`);
  }

  // 5. While parsing (isLoading=true), the parse button stays clickable as a cancel trigger
  const heroLoading = await renderToString(
    createSSRApp({ render: () => h(HeroSection, { locale: 'zh-CN', currentPlatform: 'all', isReady: true, isLoading: true }) }),
  );
  assert.match(heroLoading, /data-cancel-parse/);
  assert.match(heroLoading, /取消解析/);

  // 6. HeaderNav uses Tailwind sm:block (never non-existent xs:block)
  const headerSource = await readFile(new URL('../src/components/HeaderNav.vue', import.meta.url), 'utf8');
  assert.doesNotMatch(headerSource, /\bxs:block\b/);
  assert.match(headerSource, /\bhidden sm:block\b/);
});

test('image parse results preserve original aspect ratio for single images, use contain grid for multi-image albums, and update aspect ratio smoothly on @load when metadata dimensions are absent', async () => {
  const singlePortrait = {
    platform: 'xiaohongshu',
    title: '单张竖图',
    default_item_id: 'img-1',
    items: [
      {
        id: 'img-1',
        type: 'image',
        state: 'ready',
        default: { variant_id: 'v0', source_id: 's0', url: 'https://media.test/portrait.jpg' },
        variants: [
          {
            id: 'v0',
            metadata: { width: 1080, height: 1620, extension: 'jpg' },
            delivery: { kind: 'file', sources: [{ id: 's0', url: 'https://media.test/portrait.jpg' }] },
          },
        ],
      },
    ],
  };
  const singleHtml = await renderToString(createSSRApp({ render: () => h(ResultSection, resultProps(singlePortrait)) }));
  assert.match(singleHtml, /rs-gallery--1/);
  assert.match(singleHtml, /data-gallery-single="true"/);
  assert.match(singleHtml, /--rs-single-img-ratio:1080 \/ 1620/);

  const multiMixed = {
    platform: 'x',
    title: '四宫格混合比例',
    default_item_id: 'img-1',
    items: [1, 2, 3, 4].map((idx) => ({
      id: `img-${idx}`,
      type: 'image',
      state: 'ready',
      default: { variant_id: 'v0', source_id: 's0', url: `https://media.test/mix-${idx}.jpg` },
      variants: [
        {
          id: 'v0',
          metadata: { extension: 'jpg' },
          delivery: { kind: 'file', sources: [{ id: 's0', url: `https://media.test/mix-${idx}.jpg` }] },
        },
      ],
    })),
  };
  const multiHtml = await renderToString(createSSRApp({ render: () => h(ResultSection, resultProps(multiMixed)) }));
  assert.match(multiHtml, /rs-gallery--2/);
  assert.doesNotMatch(multiHtml, /data-gallery-single/);

  // Single image without metadata width/height starts with 4 / 3 placeholder and updates on @load
  const unknownDimSingle = {
    platform: 'instagram',
    title: '无元数据尺寸单图',
    default_item_id: 'img-unknown',
    items: [
      {
        id: 'img-unknown',
        type: 'image',
        state: 'ready',
        default: { variant_id: 'v0', source_id: 's0', url: 'https://media.test/no-meta.jpg' },
        variants: [
          {
            id: 'v0',
            metadata: { extension: 'jpg' },
            delivery: { kind: 'file', sources: [{ id: 's0', url: 'https://media.test/no-meta.jpg' }] },
          },
        ],
      },
    ],
  };
  const view = await mountResultPlayer(unknownDimSingle);
  try {
    const findNode = (node, match) => match(node) ? node : node.children?.map((child) => findNode(child, match)).find(Boolean);
    const cardBtn = findNode(view.app._container, (n) => n.props?.['data-gallery-single'] === 'true');
    const imgEl = findNode(cardBtn, (n) => n.type === 'img');
    assert.ok(cardBtn && imgEl);
    assert.equal(cardBtn.props.style['--rs-single-img-ratio'], '4 / 3');
    imgEl.props.onLoad({ currentTarget: { naturalWidth: 900, naturalHeight: 1600 } });
    await nextTick();
    assert.equal(cardBtn.props.style['--rs-single-img-ratio'], '900 / 1600');
  } finally {
    view.app.unmount();
  }

  // Multi-image galleries (100 images) must ignore @load dimension tracking so galleryItems
  // never recomputes O(N^2) times as images finish loading.
  const largeGallery = {
    platform: 'x',
    title: '百图画廊',
    default_item_id: 'img-1',
    items: Array.from({ length: 100 }, (_, i) => ({
      id: `img-${i + 1}`,
      type: 'image',
      state: 'ready',
      default: { variant_id: 'v0', source_id: 's0', url: `https://media.test/large-${i + 1}.jpg` },
      variants: [
        {
          id: 'v0',
          metadata: { extension: 'jpg' },
          delivery: { kind: 'file', sources: [{ id: 's0', url: `https://media.test/large-${i + 1}.jpg` }] },
        },
      ],
    })),
  };
  let safeUrlCalls = 0;
  const ResultGalleryCard = await loadSfc(
    new URL('../src/components/result/ResultGalleryCard.vue', import.meta.url),
    {
      modules: {
        '../AppIcon.vue': { default: { render: (_, { attrs }) => h('i', attrs) } },
        '../../services/apiConfig': { apiConfig: { baseUrl: '' } },
      },
    },
  );
  const { createRenderer } = await import('vue');
  const elem = (type, text = '') => ({
    type,
    text,
    props: {},
    children: [],
    parent: null,
    style: {},
    addEventListener() {},
    removeEventListener() {},
    getAttribute(name) { return this.props[name]; },
  });
  const detachNode = (node) => {
    if (!node?.parent) return;
    node.parent.children = node.parent.children.filter((c) => c !== node);
    node.parent = null;
  };
  const galleryRenderer = createRenderer({
    querySelector: () => elem('portal'),
    createElement: elem,
    createText: (text) => elem('#text', text),
    createComment: (text) => elem('#comment', text),
    setText(node, text) { node.text = text; },
    setElementText(node, text) { node.text = text; node.children = []; },
    parentNode: (node) => node.parent,
    nextSibling: (node) => node.parent?.children[node.parent.children.indexOf(node) + 1] ?? null,
    insert(node, parent, anchor) {
      detachNode(node);
      node.parent = parent;
      const idx = parent.children.indexOf(anchor);
      parent.children.splice(idx < 0 ? parent.children.length : idx, 0, node);
    },
    remove: detachNode,
    patchProp(node, key, _, value) { node.props[key] = value; },
  });
  const rootEl = elem('root');
  const galleryApp = galleryRenderer.createApp({
    render: () => h(ResultGalleryCard, {
      imageItems: largeGallery.items,
      locale: 'zh-CN',
      resultVersion: 1,
      safeImageUrl: (url) => {
        safeUrlCalls += 1;
        return url;
      },
    }),
  });
  galleryApp.mount(rootEl);
  await nextTick();
  try {
    const collectNodes = (node, pred, out = []) => {
      if (pred(node)) out.push(node);
      for (const child of node.children || []) collectNodes(child, pred, out);
      return out;
    };
    const imgs = collectNodes(rootEl, (n) => n.type === 'img');
    assert.equal(imgs.length, 100);
    assert.equal(safeUrlCalls, 100, 'initial mount computes galleryItems once across all 100 images');
    for (let i = 0; i < imgs.length; i += 1) {
      imgs[i].props.onLoad({ currentTarget: { naturalWidth: 1080, naturalHeight: 1440 } });
    }
    await nextTick();
    assert.equal(
      safeUrlCalls,
      100,
      `multi-image @load must not trigger galleryItems recomputation (got ${safeUrlCalls} calls)`,
    );
  } finally {
    galleryApp.unmount();
  }
});

test('file download speed-probes browser_fetch=allowed sources before starting transfer unless user explicitly pins source_id', async () => {
  const slowUrl = 'https://v13-cold.douyinvod.com/61a60ed7/video/tos/cn/tos-cn-ve-15/oM0f/?a=1128';
  const fastUrl = 'https://v26-cold.douyinvod.com/ab9b7783/video/tos/cn/tos-cn-ve-15/oM0f/?a=1128';
  const backupUrl = 'https://v3-dy-o.zjcdn.com/9b433c9e/video/tos/cn/tos-cn-ve-15/oM0f/?a=1128';
  const item = {
    id: 'video',
    type: 'video',
    state: 'ready',
    default: { variant_id: 'v-4k', source_id: 's-slow', url: slowUrl, access: 'direct' },
    variants: [
      {
        id: 'v-4k',
        label: '2160p',
        metadata: { container: 'mp4', width: 3840, height: 2160, video_codec: 'hevc', has_audio: true, evidence: 'probed' },
        delivery: {
          kind: 'file',
          sources: [
            { id: 's-slow', url: slowUrl, access: 'direct', browser_fetch: 'allowed', size_bytes: 394316272 },
            { id: 's-fast', url: fastUrl, access: 'direct', browser_fetch: 'allowed', size_bytes: 394316272 },
            { id: 's-backup', url: backupUrl, access: 'direct', browser_fetch: 'allowed', size_bytes: 394316272 },
          ],
        },
      },
    ],
  };

  const rangeProbes = [];
  const launchedRequests = [];
  const prevManager = globalThis.__uiDownloadManager;
  globalThis.fetch = async (url, init = {}) => {
    rangeProbes.push({ url, range: init.headers?.Range });
    const ttfbMs = url === slowUrl ? 1 : url === backupUrl ? 8 : 20;
    const bodyDelayMs = url === fastUrl ? 2 : url === backupUrl ? 16 : 40;
    await new Promise(resolve => setTimeout(resolve, ttfbMs));
    const buf = new Uint8Array(64 * 1024);
    buf[3] = 0x18;
    let delivered = false;
    const body = new ReadableStream({
      async pull(controller) {
        if (delivered) {
          controller.close();
          return;
        }
        delivered = true;
        await new Promise(resolve => setTimeout(resolve, bodyDelayMs));
        controller.enqueue(buf);
      },
    });
    return new Response(body, {
      status: 206,
      headers: {
        'content-type': 'video/mp4',
        'content-range': `bytes 0-${buf.length - 1}/394316272`,
      },
    });
  };
  globalThis.__uiDownloadManager = {
    async run(request, _signal, observe) {
      launchedRequests.push(request);
      const snap = {
        id: request.id,
        transport: 'browser_streaming',
        status: 'completed',
        filename: request.filename,
        url: request.url,
        loaded: 394316272,
        total: 394316272,
        speed: 0,
        elapsed: 1,
        averageSpeed: 394316272,
      };
      observe(snap);
      return snap;
    },
  };

  try {
    const h = harness({
      platform: 'douyin',
      title: '4K 原画优选线路',
      items: [item],
      default_item_id: item.id,
    });
    await h.instance.downloadMainVideo();
    await settled(h.store.downloads[0]);

    assert.equal(rangeProbes.length, 3);
    assert.ok(rangeProbes.every(p => p.range === 'bytes=0-2097151'), 'large file (> 50 MiB) must probe 2 MiB window');
    assert.equal(launchedRequests.length, 1);
    assert.equal(launchedRequests[0].url, fastUrl);
    assert.deepEqual(launchedRequests[0].routes, [fastUrl, backupUrl, slowUrl]);
    assert.equal(h.store.downloads[0].url, fastUrl);

    // Explicit source_id pin honors the user's chosen source without probing.
    rangeProbes.length = 0;
    launchedRequests.length = 0;
    h.selection.choose({ variant_id: 'v-4k', source_id: 's-slow' }, 'video');
    await h.instance.downloadMainVideo();
    await settled(h.store.downloads[1]);
    assert.equal(rangeProbes.length, 0);
    assert.equal(launchedRequests[0].url, slowUrl);
  } finally {
    globalThis.__uiDownloadManager = prevManager;
  }
});

test('#91 PR1 item 1: clicking quality card emits variant_id only so download runs routeProbe; player error fallback still pins source_id', async () => {
  const slowUrl = 'https://v13-cold.douyinvod.com/qswitch-slow.mp4';
  const fastUrl = 'https://v26-cold.douyinvod.com/qswitch-fast.mp4';
  const midUrl = 'https://v3-dy-o.zjcdn.com/qswitch-mid.mp4';
  const data = {
    platform: 'douyin',
    title: '画质切换测速',
    source_url: 'https://www.douyin.com/video/91001',
    items: [{
      id: 'video-q1',
      type: 'video',
      state: 'ready',
      default: { variant_id: 'v-720p', source_id: 's-720', url: 'https://v3-dy-o.zjcdn.com/720.mp4' },
      variants: [
        {
          id: 'v-720p',
          label: '720p',
          metadata: { width: 720, height: 1280, extension: 'mp4', mime_type: 'video/mp4' },
          delivery: { kind: 'file', sources: [{ id: 's-720', url: 'https://v3-dy-o.zjcdn.com/720.mp4', browser_fetch: 'allowed' }] },
        },
        {
          id: 'v-4k',
          label: '2160p',
          metadata: { width: 2160, height: 3840, extension: 'mp4', mime_type: 'video/mp4' },
          delivery: {
            kind: 'file',
            sources: [
              { id: 's-slow', url: slowUrl, size_bytes: 10 * 1024 * 1024, browser_fetch: 'allowed' },
              { id: 's-fast', url: fastUrl, size_bytes: 10 * 1024 * 1024, browser_fetch: 'allowed' },
              { id: 's-mid', url: midUrl, size_bytes: 10 * 1024 * 1024, browser_fetch: 'allowed' },
            ],
          },
        },
      ],
    }],
    default_item_id: 'video-q1',
  };

  const rangeProbes = [];
  const launchedRequests = [];
  const switchedChoices = [];
  const prevManager = globalThis.__uiDownloadManager;
  globalThis.fetch = async (url, init) => {
    rangeProbes.push({ url, range: init?.headers?.Range });
    const bodyDelayMs = url === fastUrl ? 2 : url === midUrl ? 16 : 40;
    const buf = new Uint8Array(512 * 1024);
    buf[3] = 0x18;
    let delivered = false;
    const body = new ReadableStream({
      async pull(controller) {
        if (delivered) {
          controller.close();
          return;
        }
        delivered = true;
        await new Promise(r => setTimeout(r, bodyDelayMs));
        controller.enqueue(buf);
      },
    });
    return new Response(body, {
      status: 206,
      headers: { 'content-type': 'video/mp4', 'content-range': `bytes 0-${buf.length - 1}/10485760` },
    });
  };
  globalThis.__uiDownloadManager = {
    async run(request, _signal, observe) {
      launchedRequests.push(request);
      const snap = { id: request.id, transport: 'browser_streaming', status: 'completed', filename: request.filename, url: request.url, loaded: 1024, total: 1024, speed: 0, elapsed: 1, averageSpeed: 1024 };
      observe(snap);
      return snap;
    },
  };

  const view = await mountResultPlayer(data);
  try {
    const h = harness(data);
    view.state.value.selection = h.selection;
    view.state.value.onSwitchVideo = choice => {
      switchedChoices.push(choice);
      h.selection.choose(choice);
    };
    await nextTick();

    const findAll = (node, match, acc = []) => {
      if (match(node)) acc.push(node);
      for (const child of node.children || []) findAll(child, match, acc);
      return acc;
    };
    const rootNode = view.player().parent.parent.parent.parent.parent;
    const backupTab = findAll(rootNode, n => n.type === 'button' && view.text(n).includes('画质选项'))[0];
    backupTab.props.onClick();
    await nextTick();

    const qualityCards = findAll(rootNode, n => n.type === 'button' && String(n.props.class || '').includes('rs-backup-item'));
    const card4k = qualityCards.find(n => view.text(n).includes('2160p'));
    assert.ok(card4k, '2160p quality card must render');
    card4k.props.onClick();
    await nextTick();

    assert.deepEqual(switchedChoices, [{ variant_id: 'v-4k' }], 'quality card click must emit variant_id only (no source_id)');

    await h.instance.downloadMainVideo();
    await settled(h.store.downloads[0]);
    assert.equal(rangeProbes.length, 3, 'routeProbe must run across 3 allowed routes after quality switch');
    assert.ok(rangeProbes.every(p => p.range === 'bytes=0-524287'), 'small file (<= 50 MiB) must keep 512 KiB probe window');
    assert.equal(launchedRequests[0].url, fastUrl, 'fastest probed route must win');

    // Player playback error fallback MUST still pin source_id
    switchedChoices.length = 0;
    rangeProbes.length = 0;
    launchedRequests.length = 0;
    const playerEl = view.player();
    playerEl.currentSrc = playerEl.src;
    playerEl.props.onError({ currentTarget: playerEl });
    await nextTick();
    assert.deepEqual(switchedChoices, [{ variant_id: 'v-4k', source_id: 's-fast' }], 'player error fallback must still pass source_id');
    await h.instance.downloadMainVideo();
    await settled(h.store.downloads[1]);
    assert.equal(rangeProbes.length, 0, 'pinned fallback source_id skips routeProbe');
    assert.equal(launchedRequests[0].url, fastUrl);
  } finally {
    view.app.unmount();
    globalThis.__uiDownloadManager = prevManager;
  }
});

test('#91 PR1 item 2: single-image downloadAllMedia saves directly without .zip; multi-item archives use meaningful names across platforms', async () => {
  const prevManager = globalThis.__uiDownloadManager;
  const savedFiles = [];
  globalThis.__uiDownloadManager = {
    async run(request, _signal, observe) {
      savedFiles.push({ url: request.url, filename: request.filename });
      const snap = { id: request.id, transport: 'browser_streaming', status: 'completed', filename: request.filename, url: request.url, loaded: 4, total: 4, speed: 0, elapsed: 1, averageSpeed: 4 };
      observe(snap);
      return snap;
    },
  };
  try {
    const singleData = fixture({ ...base, url: null, title: '单张风景照', images: ['https://media.test/only-one.jpg'] });
    singleData.platform = 'xiaohongshu';
    const single = harness(singleData);
    single.instance.downloadImage(single.store.resultData.items[0]);
    await settled(single.store.downloads[0]);
    await single.instance.downloadAllMedia('images');
    await settled(single.store.downloads[1]);

    assert.equal(blobs.length, 0, 'single-image downloadAllMedia must NOT build a .zip Blob');
    assert.equal(savedFiles.length, 2);
    assert.equal(savedFiles[1].filename, savedFiles[0].filename, 'single-image downloadAllMedia filename must match single downloadImage');
    assert.equal(savedFiles[1].filename, '单张风景照.jpg');
  } finally {
    globalThis.__uiDownloadManager = prevManager;
  }

  globalThis.fetch = async () => new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'image/jpeg', 'content-length': '3' } });
  for (const platform of ['douyin', 'xiaohongshu', 'weibo', 'x', 'instagram']) {
    clicked = [];
    const withTitle = fixture({ ...base, url: null, title: '春日出游图集', author: { name: '阿星' }, images: ['https://media.test/1.jpg', 'https://media.test/2.jpg', 'https://media.test/3.jpg'] });
    withTitle.platform = platform;
    const hTitle = harness(withTitle);
    await hTitle.instance.downloadAllMedia('images');
    assert.equal(clicked.at(-1).filename, '春日出游图集_3P.zip', `${platform}: title + count .zip`);
    assert.doesNotMatch(clicked.at(-1).filename, /^media_\d+\.zip$/);

    clicked = [];
    const withAuthor = fixture({ ...base, url: null, title: '   ', author: { name: '摄影师小王' }, images: ['https://media.test/1.jpg', 'https://media.test/2.jpg'] });
    withAuthor.platform = platform;
    const hAuthor = harness(withAuthor);
    await hAuthor.instance.downloadAllMedia('images');
    assert.equal(clicked.at(-1).filename, '摄影师小王_2P.zip', `${platform}: author + count .zip when title empty`);

    clicked = [];
    const emptyBoth = fixture({ ...base, url: null, title: '', images: ['https://media.test/1.jpg', 'https://media.test/2.jpg', 'https://media.test/3.jpg', 'https://media.test/4.jpg'] });
    emptyBoth.platform = platform;
    emptyBoth.content_id = `${platform}-98765`;
    const hFallback = harness(emptyBoth);
    await hFallback.instance.downloadAllMedia('images');
    assert.match(clicked.at(-1).filename, /^[0-9a-f]{16}_4P\.zip$/, `${platform}: deterministic hash + count fallback when title and author empty`);
  }
});

test('#91 PR1 item 3: 5-item batch archive hitting 429 on items 4 & 5 shows wait seconds on panel, retries (<=15s, max 2), and handles >15s / >2 retries', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const make5PartData = () => ({
    platform: 'bilibili',
    title: '五分P合集',
    content_id: 'BV1test91',
    items: [1, 2, 3, 4, 5].map(i => ({
      id: `part-${i}`,
      type: 'video',
      index: i,
      title: `第${i}话`,
      state: 'deferred',
      default: null,
      default_unavailable_reason: 'needs_resolve',
      resolve_url: `/api/resolve?schema_version=1.0&item_id=part-${i}`,
    })),
    default_item_id: 'part-1',
  });

  const resultRef = ref(make5PartData());
  const store = {
    get resultData() { return resultRef.value; },
    set resultData(v) { resultRef.value = v; },
    resultVersion: 1,
    downloads: [],
    clearResult() { resultRef.value = null; },
    setResult(v) { resultRef.value = v; },
    replaceItem() {},
    addDownload(input) { const id = this.downloads.length + 1; this.downloads.push({ id, ...input }); return id; },
    updateDownload(id, changes) {
      const target = this.downloads.find(d => d.id === id);
      if (target) {
        Object.assign(target, changes);
        if (changes.statusText) observedStatuses.push(changes.statusText);
      }
    },
    removeDownload(id) { this.downloads = this.downloads.filter(d => d.id !== id); },
  };
  const observedStatuses = [];
  const vp = parser.useVideoParser({ videoStore: store, locale: ref('zh-CN'), showToast() {} });
  const sel = markRaw(selectionModule.useVideoSelection({ videoStore: store }));
  sel.syncResult();
  const dl = downloads.useMediaDownload({ videoStore: store, selection: sel, resolveItem: vp.resolveItem, showToast() {} });

  const resolveCounts = new Map();
  globalThis.fetch = async (url) => {
    const str = String(url);
    if (str.includes('/api/resolve')) {
      const itemId = new URL(str, 'https://snap.dokitool.com').searchParams.get('item_id');
      const attempt = (resolveCounts.get(itemId) || 0) + 1;
      resolveCounts.set(itemId, attempt);
      if (itemId === 'part-4' && attempt === 1) {
        return new Response(JSON.stringify({ schema_version: '1.0', code: 'RATE_LIMITED', error: { code: 'RATE_LIMITED', message: '请求过于频繁', retryable: true, retry_after_seconds: 2 } }), { status: 429, headers: { 'content-type': 'application/json' } });
      }
      if (itemId === 'part-5' && attempt <= 2) {
        return new Response(JSON.stringify({ schema_version: '1.0', code: 'RATE_LIMITED', error: { code: 'RATE_LIMITED', message: '请求过于频繁', retryable: true, retry_after_seconds: 3 } }), { status: 429, headers: { 'content-type': 'application/json' } });
      }
      return Response.json({
        schema_version: '1.0',
        code: 'OK',
        data: {
          platform: 'bilibili',
          items: [{
            id: itemId,
            type: 'video',
            index: Number(itemId.split('-')[1]),
            variants: [{ id: 'v0', metadata: { extension: 'mp4' }, delivery: { kind: 'file', sources: [{ id: 's0', url: `https://media.test/${itemId}.mp4`, size_bytes: 4 }] } }],
            default: { variant_id: 'v0', source_id: 's0', url: `https://media.test/${itemId}.mp4` },
          }],
        },
      });
    }
    return new Response(new Uint8Array([1, 2, 3, 4]), { headers: { 'content-type': 'video/mp4', 'content-length': '4' } });
  };

  const archivePromise = dl.downloadVideosAsZip(store.resultData.items);
  for (let tick = 0; tick < 20; tick++) {
    for (let m = 0; m < 200; m++) {
      await new Promise(r => setImmediate(r));
      const cur = store.downloads[0];
      if (cur?.status === 'completed' || cur?.status === 'failed' || cur?.statusText?.includes('秒')) break;
    }
    for (let m = 0; m < 4; m++) await new Promise(r => setImmediate(r));
    if (store.downloads[0]?.status === 'completed' || store.downloads[0]?.status === 'failed') break;
    // Render DownloadCard while waiting to confirm wait seconds render on the panel
    if (store.downloads[0]?.statusText?.includes('秒')) {
      const panelHtml = await renderToString(createSSRApp({ render: () => h(DownloadCard, { downloads: store.downloads }) }));
      assert.match(panelHtml, /\d+\s*秒/);
    }
    t.mock.timers.tick(1000);
  }
  await archivePromise;
  assert.equal(store.downloads[0].status, 'completed', store.downloads[0].error || '');
  assert.equal(resolveCounts.get('part-4'), 2);
  assert.equal(resolveCounts.get('part-5'), 3);
  assert.ok(observedStatuses.some(s => s.includes('2 秒')), `expected 2s countdown in ${JSON.stringify(observedStatuses)}`);
  assert.ok(observedStatuses.some(s => s.includes('3 秒')), `expected 3s countdown in ${JSON.stringify(observedStatuses)}`);
  const zip = await JSZip.loadAsync(await blobs.at(-1).arrayBuffer());
  assert.equal(Object.keys(zip.files).length, 5);
});

test('#91 PR1 item 4: useMediaDownload archive object URL revokes at 45s instead of 4s', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const revokedUrls = [];
  const prevRevoke = URL.revokeObjectURL;
  URL.revokeObjectURL = (u) => revokedUrls.push(u);
  try {
    globalThis.fetch = async () => new Response(new Uint8Array([9, 8, 7]), { headers: { 'content-type': 'image/jpeg', 'content-length': '3' } });
    const h = harness({ ...base, url: null, title: '两张图', images: ['https://media.test/a.jpg', 'https://media.test/b.jpg'] });
    await h.instance.downloadAllMedia('images');
    assert.equal(h.store.downloads[0].status, 'completed');
    assert.equal(revokedUrls.length, 0);
    t.mock.timers.tick(4000);
    assert.equal(revokedUrls.length, 0, 'must NOT revoke archive blob URL at 4s');
    t.mock.timers.tick(40999);
    assert.equal(revokedUrls.length, 0, 'must NOT revoke archive blob URL at 44,999ms');
    t.mock.timers.tick(1);
    assert.equal(revokedUrls.length, 1, 'revokes archive blob URL at 45,000ms');
  } finally {
    URL.revokeObjectURL = prevRevoke;
  }
});

test('#91 PR1 item 5: App.vue renders top open-in-system-browser banner only for WeChat/QQ/Douyin/Weibo UAs', async () => {
  const vueMod = await import('vue');
  const { createPinia, setActivePinia } = await import('pinia');
  const storeMod = await vite.ssrLoadModule('/src/stores/video.ts');
  const ytMod = await vite.ssrLoadModule('/src/utils/youtubeHelperCore.js');
  const stateMod = await vite.ssrLoadModule('/src/ssr/initialState.ts');
  const routesMod = await vite.ssrLoadModule('/src/seo/routes.ts');
  const headMetaMod = await vite.ssrLoadModule('/src/seo/headMeta.ts');
  const landingLoaderMod = await vite.ssrLoadModule('/src/seo/platformLandingLoader.ts');
  const appSource = await readFile(new URL('../src/App.vue', import.meta.url), 'utf8');
  const { descriptor } = parse(appSource);
  const script = compileScript(descriptor, {
    id: 'app-inapp-banner-test',
    inlineTemplate: true,
    templateOptions: { compilerOptions: { hoistStatic: false } },
  });
  const compiled = await transformWithEsbuild(script.content, 'App.js', { loader: 'js', format: 'cjs', supported: { 'dynamic-import': false } });
  const mod = { exports: {} };
  const req = createRequire(import.meta.url);
  const stubComponent = { __esModule: true, default: { render: () => vueMod.h('div') } };
  new Function('require', 'module', 'exports', compiled.code)((id) => {
    if (id === 'vue') return vueMod;
    if (id.startsWith('./components/')) return stubComponent;
    if (id === './stores/video') return storeMod;
    if (id === './composables/useVideoParser') return parser;
    if (id === './composables/useExtensionRuntime') {
      return {
        MODAL_VERSION_CHECK_COOLDOWN_MS: 60_000,
        VISIBILITY_VERSION_CHECK_COOLDOWN_MS: 300_000,
        useExtensionRuntime: () => ({
          extensionState: vueMod.ref({ connected: false, version: '', extensionId: '', capabilities: [], useSaveFilePicker: false }),
          latestExtensionVersion: vueMod.ref('4.5.0'),
          probeExtension: async () => ({ connected: false, version: '', extensionId: '', capabilities: [], useSaveFilePicker: false }),
          refreshLatestExtensionVersion: async () => '4.5.0',
          scheduleIdleVersionCheck: () => {},
          dispose: () => {},
        }),
      };
    }
    if (id === './composables/useMediaDownload') return downloads;
    if (id === './composables/useVideoSelection') return selectionModule;
    if (id === './utils/platforms') return platforms;
    if (id === './utils/youtubeHelperCore') return ytMod;
    if (id === './ssr/initialState') return stateMod;
    if (id === './seo/routes') return routesMod;
    if (id === './seo/headMeta') return headMetaMod;
    if (id === './seo/platformLandingLoader') return landingLoaderMod;
    return req(id);
  }, mod, mod.exports);
  const App = mod.exports.default;
  const prevNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

  async function mountAppWithUA(ua) {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { userAgent: ua, language: 'zh-CN' },
    });
    const prevDocEl = globalThis.document.documentElement;
    globalThis.document.documentElement = {
      lang: 'zh-CN',
      style: {},
      classList: { toggle() {} },
    };
    const element = (type, text = '') => vueMod.markRaw({
      type, text, props: {}, children: [], parent: null, style: {}, width: 0, height: 0,
      getContext: () => ({ clearRect() {}, beginPath() {}, arc() {}, fill() {} }),
      removeAttribute() {},
    });
    const portal = element('portal');
    const detach = (n) => { if (n.parent) n.parent.children = n.parent.children.filter(c => c !== n); n.parent = null; };
    const renderer = vueMod.createRenderer({
      querySelector: () => portal,
      createElement: element,
      createText: (txt) => element('#text', txt),
      createComment: (txt) => element('#comment', txt),
      setText(n, txt) { n.text = txt; },
      setElementText(n, txt) { n.text = txt; n.children = []; },
      parentNode: (n) => n.parent,
      nextSibling: () => null,
      insert(n, parent) { detach(n); n.parent = parent; parent.children.push(n); },
      remove: detach,
      patchProp(n, k, _, v) { n.props[k] = v; },
    });
    const prevWin = globalThis.window;
    globalThis.window = {
      ...prevWin,
      innerWidth: 390,
      innerHeight: 844,
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
      requestAnimationFrame: () => 1,
      cancelAnimationFrame() {},
      addEventListener() {},
      removeEventListener() {},
      localStorage: { getItem: () => null, setItem() {} },
    };
    const root = element('root');
    const app = renderer.createApp(App);
    const pinia = createPinia();
    setActivePinia(pinia);
    app.use(pinia);
    try {
      app.mount(root);
      await vueMod.nextTick();
      await vueMod.nextTick();
      const collectText = (n) => [n.text || '', ...(n.children || []).map(collectText)].join('');
      const find = (n, pred) => pred(n) ? n : (n.children || []).map(c => find(c, pred)).find(Boolean);
      const banner = find(root, n => Object.hasOwn(n.props || {}, 'data-in-app-browser-banner'));
      return { bannerFound: Boolean(banner), bannerText: banner ? collectText(banner) : '' };
    } finally {
      app.unmount();
      globalThis.window = prevWin;
      globalThis.document.documentElement = prevDocEl;
    }
  }

  try {
    globalThis.fetch = async () => Response.json({ schema_version: '1.0', code: 'OK', data: { platforms: [] } });
    for (const ua of [
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) Mobile/15E148 MicroMessenger/8.0.50',
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) Mobile/15E148 QQ/9.0.70.631',
      'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 AppName/aweme BytedanceWebview/d8a21c6',
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) Mobile/15E148 Weibo (iPhone15,2__weibo__14.6.2)',
    ]) {
      const res = await mountAppWithUA(ua);
      assert.equal(res.bannerFound, true, `expected banner for UA: ${ua}`);
      assert.match(res.bannerText, /请在系统浏览器中打开/);
    }

    for (const ua of [
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36',
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) Version/17.5 Mobile/15E148 Safari/604.1',
      'Mozilla/5.0 (Linux; U; Android 13; zh-cn) AppleWebKit/537.36 MQQBrowser/15.3 Mobile Safari/537.36',
    ]) {
      const res = await mountAppWithUA(ua);
      assert.equal(res.bannerFound, false, `must NOT show banner for UA: ${ua}`);
    }
  } finally {
    if (prevNav) Object.defineProperty(globalThis, 'navigator', prevNav);
    else delete globalThis.navigator;
  }
});

test('App.vue lazy-loads youtubeHelperCore, useMediaDownload, and DownloadCard while preserving synchronous userActivation once initialized', async () => {
  const vueMod = await import('vue');
  const { createPinia, setActivePinia } = await import('pinia');
  const storeMod = await vite.ssrLoadModule('/src/stores/video.ts');
  const stateMod = await vite.ssrLoadModule('/src/ssr/initialState.ts');
  const routesMod = await vite.ssrLoadModule('/src/seo/routes.ts');
  const headMetaMod = await vite.ssrLoadModule('/src/seo/headMeta.ts');
  const landingLoaderMod = await vite.ssrLoadModule('/src/seo/platformLandingLoader.ts');
  const appSource = await readFile(new URL('../src/App.vue', import.meta.url), 'utf8');
  const { descriptor } = parse(appSource);
  const script = compileScript(descriptor, {
    id: 'app-lazy-budget-test',
    inlineTemplate: true,
    templateOptions: { compilerOptions: { hoistStatic: false } },
  });
  const compiled = await transformWithEsbuild(script.content, 'App.js', { loader: 'js', format: 'cjs', supported: { 'dynamic-import': false } });
  const req = createRequire(import.meta.url);

  function buildApp(hooks) {
    const mod = { exports: {} };
    const stubComponent = { __esModule: true, default: { render: () => vueMod.h('div') } };
    const resultStub = {
      __esModule: true,
      default: {
        props: ['resultData', 'selection'],
        emits: ['download-main'],
        setup(_props, { emit }) {
          hooks.triggerDownloadMain = () => emit('download-main');
          return () => vueMod.h('div', { 'data-result-stub': 'true' });
        },
      },
    };
    const cardStub = {
      __esModule: true,
      default: {
        props: ['downloads'],
        emits: ['handoff'],
        setup(_props, { emit }) {
          hooks.triggerHandoff = (id) => emit('handoff', id);
          return () => vueMod.h('div', { 'data-download-card-stub': 'true' });
        },
      },
    };
    new Function('require', 'module', 'exports', compiled.code)((id) => {
      hooks.loaded.push(id);
      if (id === 'vue') return vueMod;
      if (id === './components/ResultSection.vue') return resultStub;
      if (id === './components/DownloadCard.vue') return cardStub;
      if (id.startsWith('./components/')) return stubComponent;
      if (id === './stores/video') return storeMod;
      if (id === './composables/useVideoParser') return parser;
      if (id === './composables/useExtensionRuntime') {
        return {
          MODAL_VERSION_CHECK_COOLDOWN_MS: 60_000,
          VISIBILITY_VERSION_CHECK_COOLDOWN_MS: 300_000,
          useExtensionRuntime: () => ({
            extensionState: vueMod.ref({ connected: false, version: '', extensionId: '', capabilities: [], useSaveFilePicker: false }),
            latestExtensionVersion: vueMod.ref('4.5.0'),
            probeExtension: async () => ({ connected: false, version: '', extensionId: '', capabilities: [], useSaveFilePicker: false }),
            refreshLatestExtensionVersion: async () => '4.5.0',
            scheduleIdleVersionCheck: () => {},
            dispose: () => {},
          }),
        };
      }
      if (id === './composables/useVideoSelection') return selectionModule;
      if (id === './composables/useMediaDownload') {
        return {
          __esModule: true,
          useMediaDownload: () => hooks.mediaDownloadFactory(),
        };
      }
      if (id === './utils/platforms') return platforms;
      if (id === './utils/youtubeHelperCore') {
        return {
          __esModule: true,
          cleanupLeftoverYouTubeOpfsTempFiles: () => hooks.cleanupOpfs(),
        };
      }
      if (id === './ssr/initialState') return stateMod;
      if (id === './seo/routes') return routesMod;
      if (id === './seo/headMeta') return headMetaMod;
      if (id === './seo/platformLandingLoader') return landingLoaderMod;
      return req(id);
    }, mod, mod.exports);
    return mod.exports.default;
  }

  const prevNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const prevSession = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  const prevDocEl = globalThis.document.documentElement;
  const prevWin = globalThis.window;

  const makeRenderer = () => {
    const element = (type, text = '') => vueMod.markRaw({
      type, text, props: {}, children: [], parent: null, style: {}, width: 0, height: 0,
      getContext: () => ({ clearRect() {}, beginPath() {}, arc() {}, fill() {} }),
      removeAttribute() {},
    });
    const portal = element('portal');
    const detach = (n) => { if (n.parent) n.parent.children = n.parent.children.filter(c => c !== n); n.parent = null; };
    const renderer = vueMod.createRenderer({
      querySelector: () => portal,
      createElement: element,
      createText: (txt) => element('#text', txt),
      createComment: (txt) => element('#comment', txt),
      setText(n, txt) { n.text = txt; },
      setElementText(n, txt) { n.text = txt; n.children = []; },
      parentNode: (n) => n.parent,
      nextSibling: () => null,
      insert(n, parent) { detach(n); n.parent = parent; parent.children.push(n); },
      remove: detach,
      patchProp(n, k, _, v) { n.props[k] = v; },
    });
    return { element, renderer };
  };

  try {
    globalThis.fetch = async () => Response.json({ schema_version: '1.0', code: 'OK', data: { platforms: [] } });
    globalThis.document.documentElement = { lang: 'zh-CN', style: {}, classList: { toggle() {} } };
    globalThis.window = {
      ...prevWin,
      innerWidth: 1280,
      innerHeight: 800,
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
      requestAnimationFrame: () => 1,
      cancelAnimationFrame() {},
      addEventListener() {},
      removeEventListener() {},
      localStorage: { getItem: () => null, setItem() {} },
    };

    // 1) Initial visit with throwing sessionStorage and no OPFS getDirectory loads none of the 3 lazy modules
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { userAgent: 'Mozilla/5.0 Chrome/126.0.0.0', language: 'zh-CN' },
    });
    Object.defineProperty(globalThis, 'sessionStorage', {
      configurable: true,
      value: { getItem() { throw new Error('SecurityError'); } },
    });
    const hooksCold = {
      loaded: [],
      cleanupOpfs: async () => 0,
      mediaDownloadFactory: () => ({}),
    };
    const ColdApp = buildApp(hooksCold);
    const { element: coldEl, renderer: coldRenderer } = makeRenderer();
    const coldRoot = coldEl('root');
    const coldApp = coldRenderer.createApp(ColdApp);
    const coldPinia = createPinia();
    setActivePinia(coldPinia);
    coldApp.use(coldPinia);
    coldApp.mount(coldRoot);
    await vueMod.nextTick();
    await new Promise(r => setTimeout(r, 5));
    assert.equal(hooksCold.loaded.includes('./composables/useMediaDownload'), false);
    assert.equal(hooksCold.loaded.includes('./utils/youtubeHelperCore'), false);
    assert.equal(hooksCold.loaded.includes('./components/DownloadCard.vue'), false);
    storeMod.useVideoStore(coldPinia).setResult(fixture(base));
    await vueMod.nextTick();
    await new Promise(r => setTimeout(r, 5));
    assert.equal(hooksCold.loaded.includes('./components/DownloadCard.vue'), true);
    coldApp.unmount();

    // 2) Saved downloads + OPFS support loads both modules cleanly and preserves synchronous userActivation on callbacks
    let restoreCalls = 0;
    let opfsCalls = 0;
    let activationActive = false;
    const syncActivations = [];
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        userAgent: 'Mozilla/5.0 Chrome/126.0.0.0',
        language: 'zh-CN',
        storage: { getDirectory: async () => ({}) },
        get userActivation() { return { isActive: activationActive }; },
      },
    });
    Object.defineProperty(globalThis, 'sessionStorage', {
      configurable: true,
      value: { getItem: (k) => (k === 'dokitool-downloads-v1' ? '[{"id":"1"}]' : null) },
    });
    const noop = () => {};
    const hooksWarm = {
      loaded: [],
      cleanupOpfs: async () => { opfsCalls++; throw new Error('opfs denied'); },
      mediaDownloadFactory: () => ({
        restoreDownloads: async () => { restoreCalls++; },
        downloadMainVideo: () => { syncActivations.push(['main', globalThis.navigator.userActivation.isActive]); },
        downloadBackupVideo: noop,
        downloadYouTubeSeparate: noop,
        downloadVideoByIndex: noop,
        downloadSelected: noop,
        downloadAllVideos: noop,
        downloadVideosAsZip: noop,
        downloadAllMedia: noop,
        downloadMusic: noop,
        downloadLiveVideo: noop,
        downloadLiveCover: noop,
        downloadImage: noop,
        handleCancelDownload: noop,
        handleRetryDownload: noop,
        handleRefreshDownload: noop,
        handleQueryDownload: noop,
        handleBrowserDownload: (id) => { syncActivations.push([`handoff:${id}`, globalThis.navigator.userActivation.isActive]); },
        handleClearCompleted: noop,
      }),
    };
    const WarmApp = buildApp(hooksWarm);
    const { element: warmEl, renderer: warmRenderer } = makeRenderer();
    const warmRoot = warmEl('root');
    const warmApp = warmRenderer.createApp(WarmApp);
    const warmPinia = createPinia();
    setActivePinia(warmPinia);
    warmApp.use(warmPinia);
    warmApp.mount(warmRoot);
    await new Promise(r => setTimeout(r, 10));
    assert.equal(restoreCalls, 1);
    // Web SPA homepage must NEVER eagerly import youtubeHelperCore even when navigator.storage.getDirectory exists
    // (YouTube OPFS muxing runs exclusively in the MV3 extension's Offscreen document).
    assert.equal(opfsCalls, 0);
    assert.equal(hooksWarm.loaded.includes('./utils/youtubeHelperCore'), false);

    const store = storeMod.useVideoStore(warmPinia);
    store.setResult(fixture(base));
    store.addDownload({ filename: 'manual.mp4', status: 'manual', url: 'https://media.test/manual.mp4', nativeAvailable: true });
    await new Promise(r => setTimeout(r, 10));
    await vueMod.nextTick();

    // Simulate transient user gesture that expires immediately after synchronous call stack unwinds
    activationActive = true;
    hooksWarm.triggerDownloadMain();
    hooksWarm.triggerHandoff(store.downloads[0].id);
    activationActive = false;
    assert.deepEqual(syncActivations, [
      ['main', true],
      [`handoff:${store.downloads[0].id}`, true],
    ]);
    warmApp.unmount();
  } finally {
    globalThis.window = prevWin;
    globalThis.document.documentElement = prevDocEl;
    if (prevNav) Object.defineProperty(globalThis, 'navigator', prevNav);
    else delete globalThis.navigator;
    if (prevSession) Object.defineProperty(globalThis, 'sessionStorage', prevSession);
    else delete globalThis.sessionStorage;
  }
});

test('#91 PR1 item 6: archive enforces total byte cap (declared & streaming) and filename truncation preserves Unicode code points', async () => {
  const filenameMod = await vite.ssrLoadModule('/src/utils/videoFilename.ts');
  // 63 ASCII chars + '😀' (2 UTF-16 code units at index 63..64) + '🎉'
  const boundaryTitle = `${'a'.repeat(63)}😀🎉`;
  const sanitized = filenameMod.sanitizeFilename(`${boundaryTitle}.mp4`);
  assert.equal(sanitized.isWellFormed(), true, 'sanitizeFilename must never produce lone surrogates');
  assert.equal(sanitized, `${'a'.repeat(63)}😀.mp4`);

  const built = filenameMod.buildMediaFilename({
    title: boundaryTitle,
    index: 2,
    total: 3,
    fallback: 'item-2',
    extension: 'mp4',
  });
  assert.equal(built.isWellFormed(), true, 'buildMediaFilename must never produce lone surrogates');
  assert.equal(built, `${'a'.repeat(63)}😀_P2.mp4`);

  // Upfront declared size > MAX_ARCHIVE_BYTES (500 MiB) aborts before fetching overflowing item
  const cap = downloads.MAX_ARCHIVE_BYTES;
  assert.equal(cap, 500 * 1024 * 1024);
  const twoHundredMiB = 200 * 1024 * 1024;
  const upfrontData = {
    platform: 'bilibili',
    title: '超大容量合集',
    items: [1, 2, 3].map(i => ({
      id: `big-${i}`,
      type: 'video',
      index: i,
      variants: [{ id: 'v0', metadata: { extension: 'mp4' }, delivery: { kind: 'file', sources: [{ id: 's0', url: `https://media.test/big-${i}.mp4`, size_bytes: twoHundredMiB }] } }],
      default: { variant_id: 'v0', source_id: 's0', url: `https://media.test/big-${i}.mp4` },
    })),
    default_item_id: 'big-1',
  };
  const fetchedBig = [];
  globalThis.fetch = async (url) => {
    fetchedBig.push(url);
    return new Response(new Uint8Array(4), { headers: { 'content-type': 'video/mp4', 'content-length': '4' } });
  };
  const hUpfront = harness(upfrontData);
  await hUpfront.instance.downloadVideosAsZip(hUpfront.store.resultData.items);
  assert.equal(hUpfront.store.downloads[0].status, 'failed');
  assert.match(hUpfront.store.downloads[0].error, /500\s*MB/);
  assert.equal(fetchedBig.length, 0, 'upfront declared total > 500 MiB must fail before fetching');

  // Streaming chunked response without size_bytes or Content-Length exceeding remaining cap aborts mid-stream
  let streamCancelled = false;
  let chunksEmitted = 0;
  const chunkSize = 64 * 1024 * 1024; // 64 MiB chunks -> 8th chunk = 512 MiB > 500 MiB
  const streamData = {
    platform: 'douyin',
    title: '未知长度流式超限',
    items: [1, 2].map(i => ({
      id: `stream-${i}`,
      type: 'image',
      index: i,
      variants: [{ id: 'v0', metadata: { extension: 'jpg' }, delivery: { kind: 'file', sources: [{ id: 's0', url: `https://media.test/stream-${i}.jpg` }] } }],
      default: { variant_id: 'v0', source_id: 's0', url: `https://media.test/stream-${i}.jpg` },
    })),
    default_item_id: 'stream-1',
  };
  globalThis.fetch = async () => new Response(new ReadableStream({
    pull(controller) {
      chunksEmitted++;
      controller.enqueue(new Uint8Array(chunkSize));
    },
    cancel() {
      streamCancelled = true;
    },
  }, { highWaterMark: 0 }), { headers: { 'content-type': 'image/jpeg' } });
  const hStream = harness(streamData);
  await hStream.instance.downloadAllMedia('images');
  assert.equal(hStream.store.downloads[0].status, 'failed');
  assert.match(hStream.store.downloads[0].error, /500\s*MB/);
  assert.equal(streamCancelled, true, 'streaming reader must be cancelled as soon as cumulative bytes exceed 500 MiB');
  assert.equal(chunksEmitted, 8, 'stops immediately on the chunk that crosses 500 MiB');
});

test('codec humanization contract: formatCodecLabel maps raw codecs to readable names while ResultSection preserves raw codec in title attribute', () => {
  assert.equal(mediaSources.formatCodecLabel('av01.0.13M.08'), 'AV1');
  assert.equal(mediaSources.formatCodecLabel('av1'), 'AV1');
  assert.equal(mediaSources.formatCodecLabel('avc1.64002A'), 'H.264');
  assert.equal(mediaSources.formatCodecLabel('h264'), 'H.264');
  assert.equal(mediaSources.formatCodecLabel('vp09.00.51.08'), 'VP9');
  assert.equal(mediaSources.formatCodecLabel('vp9'), 'VP9');
  assert.equal(mediaSources.formatCodecLabel('hev1.1.6.L93.B0'), 'HEVC');
  assert.equal(mediaSources.formatCodecLabel('hvc1.1.6.L120.90'), 'HEVC');
  assert.equal(mediaSources.formatCodecLabel('hevc'), 'HEVC');
  assert.equal(mediaSources.formatCodecLabel('h265'), 'HEVC');
  assert.equal(mediaSources.formatCodecLabel('mp4a.40.2'), 'AAC');
  assert.equal(mediaSources.formatCodecLabel('opus'), 'Opus');
  assert.equal(mediaSources.formatCodecLabel('vp8'), 'vp8');
});

test('copy-url button remains enabled and emits exact activeVideoUrl on YouTube split high-res stream in both zh-CN and en', async () => {
  const split4kUrl = 'https://rr4---sn-ajoguc-5t.googlevideo.com/videoplayback?expire=1794238131&itag=401&id=o-split4k';
  const prog360Url = 'https://rr4---sn-ajoguc-5t.googlevideo.com/videoplayback?expire=1794238131&itag=18&id=o-prog360&title=Sample_360p';
  const audioM4aUrl = 'https://rr4---sn-ajoguc-5t.googlevideo.com/videoplayback?expire=1794238131&itag=140&id=o-audiom4a';
  const ytData = {
    platform: 'youtube',
    title: 'Sample YouTube Split Copy Test',
    source_url: 'https://www.youtube.com/watch?v=I9JvDaciaFk',
    default_item_id: 'yt-item-1',
    extra: {
      youtube_helper: { status: 'ready', provider: 'extension', version: '4.5.0' },
    },
    items: [
      {
        id: 'yt-item-1',
        type: 'video',
        state: 'ready',
        default: { variant_id: 'v-360', source_id: 's-360', url: prog360Url },
        variants: [
          {
            id: 'v-4k',
            label: '2026p60 (4K · 仅视频无声)',
            metadata: { width: 3840, height: 2026, fps: 60, has_audio: false, video_codec: 'av01.0.13M.08', container: 'mp4', extension: 'mp4', mime_type: 'video/mp4', evidence: 'upstream' },
            delivery: { kind: 'file', sources: [{ id: 's-4k', url: split4kUrl, size_bytes: 90000000 }] },
          },
          {
            id: 'v-360',
            label: '360p (含音频)',
            metadata: { width: 640, height: 360, has_audio: true, video_codec: 'avc1.42001E', container: 'mp4', extension: 'mp4', mime_type: 'video/mp4', evidence: 'upstream' },
            delivery: { kind: 'file', sources: [{ id: 's-360', url: prog360Url, size_bytes: 12000000 }] },
          },
          {
            id: 'v-m4a',
            label: '仅音频 M4A (128 kbps)',
            metadata: { has_audio: true, audio_codec: 'mp4a.40.2', container: 'm4a', extension: 'm4a', mime_type: 'audio/mp4', evidence: 'upstream' },
            delivery: { kind: 'file', sources: [{ id: 's-m4a', url: audioM4aUrl, size_bytes: 7000000 }] },
          },
        ],
      },
    ],
  };

  for (const [locale, expectedCopyLabel] of [['zh-CN', '复制链接'], ['en', 'Copy URL']]) {
    const view = await mountResultPlayer(ytData, locale);
    const copied = [];
    view.state.value.onCopyUrl = (url) => copied.push(url);
    try {
      view.state.value.selection.choose({ variant_id: 'v-4k', source_id: 's-4k' });
      await nextTick();
      const copyBtn = view.copyButton();
      assert.ok(copyBtn, `${locale}: copy button must exist on YouTube split stream`);
      assert.equal(Boolean(copyBtn.props.disabled), false, `${locale}: copy button must stay enabled on YouTube split stream`);
      assert.equal(view.text(copyBtn), expectedCopyLabel);
      copyBtn.props.onClick();
      assert.deepEqual(copied, [split4kUrl], `${locale}: clicking copy button must emit copy-url with activeVideoUrl`);
    } finally {
      view.app.unmount();
    }
  }
});

test('PR 1 single-video filename priority: Bilibili single-P with mmexport item.title stays single-video and uses media.title with clean fallback chain', async () => {
  const singlePBili = {
    platform: 'bilibili',
    content_id: 'BV1SinglePWeb99',
    title: 'B站单P视频主标题',
    author: { name: '测试UP主' },
    default_item_id: 'p1',
    groups: [
      { id: 'parts', kind: 'multipart', title: '分P', total_count: 1, item_ids: ['p1'] },
    ],
    items: [
      {
        id: 'p1',
        type: 'video',
        index: 1,
        title: 'mmexport1794208831102.mp4',
        state: 'ready',
        default: { variant_id: 'v720', source_id: 's720', url: 'https://upos-sz-mirrorcos.bilivideo.com/single-720.mp4' },
        variants: [
          {
            id: 'v720',
            label: '720P',
            metadata: { width: 1280, height: 720, has_audio: true, container: 'mp4', extension: 'mp4' },
            delivery: { kind: 'file', sources: [{ id: 's720', url: 'https://upos-sz-mirrorcos.bilivideo.com/single-720.mp4', size_bytes: 4 }] },
          },
        ],
      },
    ],
  };

  const { instance, store, selection } = harness(singlePBili);
  assert.equal(selection.hasCollections.value, false, 'single-P group total_count=1 must not activate hasCollections');
  assert.equal(selection.isMulti.value, false, 'single-P Bilibili must remain pure single-video');

  await instance.downloadMainVideo();
  await settled(store.downloads[0]);
  assert.equal(store.downloads[0].status, 'completed');
  assert.equal(store.downloads[0].filename, 'B站单P视频主标题.mp4');
  assert.equal(store.downloads[0].filename.includes('mmexport'), false);
  assert.equal(store.downloads[0].filename.includes('_P1'), false);

  // Fallback chain when media.title is empty: item.title (stripped of redundant .mp4) -> author -> platform_contentId
  const noMainTitle = { ...singlePBili, title: '' };
  const hFallbackItem = harness(noMainTitle);
  await hFallbackItem.instance.downloadMainVideo();
  await settled(hFallbackItem.store.downloads[0]);
  assert.equal(hFallbackItem.store.downloads[0].filename, 'mmexport1794208831102.mp4');
  assert.equal(hFallbackItem.store.downloads[0].filename.endsWith('.mp4.mp4'), false);

  const onlyAuthor = {
    ...singlePBili,
    title: '',
    items: [{ ...singlePBili.items[0], title: '' }],
  };
  const hFallbackAuthor = harness(onlyAuthor);
  await hFallbackAuthor.instance.downloadMainVideo();
  await settled(hFallbackAuthor.store.downloads[0]);
  assert.equal(hFallbackAuthor.store.downloads[0].filename, '测试UP主.mp4');

  const onlyPlatformId = {
    ...onlyAuthor,
    author: undefined,
  };
  const hFallbackId = harness(onlyPlatformId);
  await hFallbackId.instance.downloadMainVideo();
  await settled(hFallbackId.store.downloads[0]);
  assert.equal(hFallbackId.store.downloads[0].filename, 'bilibili_BV1SinglePWeb99.mp4');
});

test('PR 1 Web <-> Extension bridge download flow: Bilibili 1080p DASH mux & M4A audio handoff, status polling, retry, and cancel', async () => {
  const prevChrome = globalThis.chrome;
  const biliDashData = {
    platform: 'bilibili',
    content_id: 'BV1BridgeTest1',
    title: 'B站联动无损合流测试',
    default_item_id: 'p1',
    groups: [
      { id: 'parts', kind: 'multipart', title: '分P', total_count: 1, item_ids: ['p1'] },
    ],
    items: [
      {
        id: 'p1',
        type: 'video',
        index: 1,
        title: 'mmexport999999999.mp4',
        state: 'ready',
        default: { variant_id: 'durl-720', source_id: 's-720', url: 'https://upos-sz-mirrorcos.bilivideo.com/durl-720.mp4' },
        variants: [
          {
            id: 'dash-1080',
            label: '1080P 高清',
            metadata: { width: 1920, height: 1080, has_audio: true, video_codec: 'avc1.640032', bitrate_bps: 3_000_000, container: 'mp4', extension: 'mp4' },
            delivery: {
              kind: 'mux',
              output: { container: 'mp4', extension: 'mp4' },
              resources: [
                {
                  id: 'v-1080',
                  role: 'video',
                  metadata: { width: 1920, height: 1080, video_codec: 'avc1.640032' },
                  delivery: {
                    kind: 'file',
                    sources: [
                      { id: 's-1080', url: 'https://upos-sz-mirrorcos.bilivideo.com/dash-1080.m4s', access: 'direct', size_bytes: 20_000_000 },
                    ],
                  },
                },
                {
                  id: 'a-30280',
                  role: 'audio',
                  metadata: { audio_codec: 'mp4a.40.2' },
                  delivery: {
                    kind: 'file',
                    sources: [
                      { id: 's-audio', url: 'https://upos-sz-mirrorcos.bilivideo.com/dash-audio.m4s', access: 'direct', size_bytes: 3_000_000 },
                    ],
                  },
                },
              ],
            },
          },
          {
            id: 'durl-720',
            label: '720P 高清',
            metadata: { width: 1280, height: 720, has_audio: true, video_codec: 'avc1.64001F', container: 'mp4', extension: 'mp4' },
            delivery: {
              kind: 'file',
              sources: [
                { id: 's-720', url: 'https://upos-sz-mirrorcos.bilivideo.com/durl-720.mp4', size_bytes: 8_000_000 },
              ],
            },
          },
        ],
        attachments: [
          {
            id: 'dash-audio-30280',
            kind: 'background_audio',
            title: '原声音频',
            resource: {
              id: 'r-audio-30280',
              role: 'audio',
              metadata: { audio_codec: 'mp4a.40.2', bitrate_bps: 192_000, container: 'm4a', extension: 'm4a' },
              delivery: {
                kind: 'file',
                sources: [
                  { id: 's-audio', url: 'https://upos-sz-mirrorcos.bilivideo.com/dash-audio.m4s', access: 'direct', size_bytes: 3_000_000 },
                ],
              },
            },
          },
        ],
      },
    ],
  };

  const sentMessages = [];
  let pollCounter = 0;
  let shouldFailFirstMux = true;
  let nextTaskSeq = 1;
  const taskPollCounts = new Map();
  const taskMeta = new Map();

  globalThis.chrome = {
    runtime: {
      sendMessage(extId, msg, cb) {
        sentMessages.push({ extId, msg });
        if (msg.type === 'WEB_EXT_PING') {
          cb({
            ok: true,
            data: {
              version: '1.2.3',
              extensionId: 'ihamkldlkdibleacagiejklpfofapkpo',
              capabilities: ['dash_mux', 'direct_download'],
            },
          });
          return;
        }
        if (msg.type === 'WEB_EXT_ENQUEUE_MEDIA') {
          const taskId = `ext-task-${nextTaskSeq++}`;
          taskPollCounts.set(taskId, 0);
          taskMeta.set(taskId, {
            kind: msg.payload.kind,
            filename: msg.payload.filename,
            fail: msg.payload.kind === 'dash_mux' && shouldFailFirstMux,
          });
          if (msg.payload.kind === 'dash_mux' && shouldFailFirstMux) {
            shouldFailFirstMux = false;
          }
          cb({ ok: true, data: { taskId, status: 'queued' } });
          return;
        }
        if (msg.type === 'WEB_EXT_GET_TASK_STATUS') {
          pollCounter++;
          const n = (taskPollCounts.get(msg.taskId) || 0) + 1;
          taskPollCounts.set(msg.taskId, n);
          const meta = taskMeta.get(msg.taskId);
          if (meta.fail) {
            cb({
              ok: true,
              data: {
                taskId: msg.taskId,
                status: 'failed',
                phase: 'failed',
                progress: 12,
                loadedBytes: 1_000_000,
                totalBytes: 23_000_000,
                speedBytesPerSec: 0,
                filename: meta.filename,
                error: '模拟 CDN 临时中断',
              },
            });
            return;
          }
          if (n === 1) {
            cb({
              ok: true,
              data: {
                taskId: msg.taskId,
                status: 'muxing',
                phase: 'muxing',
                progress: 82,
                loadedBytes: 20_000_000,
                totalBytes: 23_000_000,
                speedBytesPerSec: 4_000_000,
                filename: meta.filename,
              },
            });
            return;
          }
          cb({
            ok: true,
            data: {
              taskId: msg.taskId,
              status: 'completed',
              phase: 'completed',
              progress: 100,
              loadedBytes: 23_000_000,
              totalBytes: 23_000_000,
              speedBytesPerSec: 0,
              filename: meta.filename,
            },
          });
        }
      },
    },
  };

  try {
    const { instance, store, selection, toasts } = harness(biliDashData);
    selection.choose({ variant_id: 'dash-1080', source_id: 's-1080' });

    // 1) First attempt fails via extension status -> user retries -> completes cleanly!
    await instance.downloadMainVideo();
    await settled(store.downloads[0]);
    assert.equal(store.downloads[0].status, 'failed');
    assert.equal(store.downloads[0].filename, 'B站联动无损合流测试.mp4');
    assert.match(store.downloads[0].error, /模拟 CDN 临时中断/);

    const firstEnqueue = sentMessages.find((m) => m.msg.type === 'WEB_EXT_ENQUEUE_MEDIA');
    assert.equal(firstEnqueue.extId, 'ihamkldlkdibleacagiejklpfofapkpo');
    assert.equal(firstEnqueue.msg.payload.kind, 'dash_mux');
    assert.equal(firstEnqueue.msg.payload.filename, 'B站联动无损合流测试.mp4');
    assert.deepEqual(firstEnqueue.msg.payload.dashMux.videoRoutes, [
      'https://upos-sz-mirrorcos.bilivideo.com/dash-1080.m4s',
    ]);
    assert.deepEqual(firstEnqueue.msg.payload.dashMux.audioRoutes, [
      'https://upos-sz-mirrorcos.bilivideo.com/dash-audio.m4s',
    ]);

    // Retry re-runs extension bridge handoff and succeeds through muxing -> completed
    instance.handleRetryDownload(store.downloads[0].id);
    await waitUntil(() => store.downloads[0].status === 'completed');
    assert.equal(store.downloads[0].percent, 100);
    assert.equal(store.downloads[0].statusText, '已通过扩展保存');
    assert.ok(pollCounter >= 2);
    assert.ok(toasts.some((t) => String(t[0]).includes('已通过 Chrome 扩展保存')));

    // 2) Protected Bilibili DASH M4A audio attachment hands off via direct_download
    const audioAttachment = biliDashData.items[0].attachments[0];
    await instance.downloadMusic(audioAttachment);
    const audioTask = store.downloads.at(-1);
    await settled(audioTask);
    assert.equal(audioTask.status, 'completed');
    assert.equal(audioTask.filename, 'B站联动无损合流测试.m4a');
    const audioEnqueue = sentMessages
      .filter((m) => m.msg.type === 'WEB_EXT_ENQUEUE_MEDIA')
      .at(-1);
    assert.equal(audioEnqueue.msg.payload.kind, 'direct_download');
    assert.deepEqual(audioEnqueue.msg.payload.routes, [
      'https://upos-sz-mirrorcos.bilivideo.com/dash-audio.m4s',
    ]);
  } finally {
    if (prevChrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = prevChrome;
  }
});

test('PR #34 Round 2: WEB_EXT_ENQUEUE_MEDIA strips unwhitelisted fallback routes on mux & protected audio and never enqueues purely unwhitelisted targets', async () => {
  const prevChrome = globalThis.chrome;
  const enqueuedPayloads = [];
  let seq = 1;
  globalThis.chrome = {
    runtime: {
      sendMessage(_extId, msg, cb) {
        if (msg.type === 'WEB_EXT_PING') {
          cb({
            ok: true,
            data: {
              version: '4.1.0',
              extensionId: 'ihamkldlkdibleacagiejklpfofapkpo',
              capabilities: ['dash_mux', 'direct_download'],
            },
          });
          return;
        }
        if (msg.type === 'WEB_EXT_ENQUEUE_MEDIA') {
          enqueuedPayloads.push(msg.payload);
          cb({ ok: true, data: { taskId: `r2-task-${seq++}`, status: 'queued' } });
          return;
        }
        if (msg.type === 'WEB_EXT_GET_TASK_STATUS') {
          cb({
            ok: true,
            data: {
              taskId: msg.taskId,
              status: 'completed',
              phase: 'completed',
              progress: 100,
              loadedBytes: 1024,
              totalBytes: 1024,
              speedBytesPerSec: 0,
              filename: 'done',
            },
          });
        }
      },
    },
  };

  const mixedData = {
    platform: 'vimeo',
    content_id: 'mixed-routes-1',
    title: '混排线路过滤实测',
    source_url: 'https://vimeo.com/123456',
    default_item_id: 'mix-item-1',
    items: [
      {
        id: 'mix-item-1',
        type: 'video',
        state: 'ready',
        default: { variant_id: 'mux-mixed', source_id: 's-v1', url: 'https://vod-progressive.akamaized.net/v1080.m4s' },
        variants: [
          {
            id: 'mux-mixed',
            label: '1080p',
            state: 'ready',
            metadata: { width: 1920, height: 1080, video_codec: 'avc1.640028', container: 'mp4', extension: 'mp4', mime_type: 'video/mp4' },
            delivery: {
              kind: 'mux',
              output: { container: 'mp4', extension: 'mp4', mime_type: 'video/mp4' },
              resources: [
                {
                  id: 'video',
                  role: 'video',
                  delivery: {
                    kind: 'file',
                    sources: [
                      {
                        id: 'v-1',
                        url: 'https://upos-sz-mirrorcos.bilivideo.com/v1080.m4s',
                        fallback_urls: ['https://upos-sz-mirrorcos.bilivideo.com/v1080.m4s?cred=alt'],
                        size_bytes: 12_000_000,
                      },
                      {
                        id: 'v-2',
                        url: 'https://cdn-unwhitelisted.example.org/v-secondary.m4s',
                      },
                    ],
                  },
                },
                {
                  id: 'audio',
                  role: 'audio',
                  delivery: {
                    kind: 'file',
                    sources: [
                      {
                        id: 'a-1',
                        url: 'https://upos-sz-mirrorcos.bilivideo.com/a128.m4s',
                        size_bytes: 1_500_000,
                      },
                      {
                        id: 'a-2',
                        url: 'https://cdn-unwhitelisted.example.org/a-mirror.m4s',
                      },
                    ],
                  },
                },
              ],
            },
          },
          {
            id: 'mux-unwhitelisted',
            label: '1080p',
            state: 'ready',
            metadata: { width: 1920, height: 1080, container: 'mp4', extension: 'mp4', mime_type: 'video/mp4' },
            delivery: {
              kind: 'mux',
              output: { container: 'mp4', extension: 'mp4', mime_type: 'video/mp4' },
              resources: [
                { id: 'vu', role: 'video', delivery: { kind: 'file', sources: [{ id: 'svu', url: 'https://cdn-unwhitelisted.example.org/v.m4s' }] } },
                { id: 'au', role: 'audio', delivery: { kind: 'file', sources: [{ id: 'sau', url: 'https://cdn-unwhitelisted.example.org/a.m4s' }] } },
              ],
            },
          },
        ],
      },
    ],
    attachments: [
      {
        id: 'mux-audio-mix-item-1',
        role: 'background_audio',
        title: '原声音频 (M4A)',
        resource: {
          id: 'res-mixed-audio',
          role: 'audio',
          metadata: { audio_codec: 'mp4a.40.2', container: 'm4a', extension: 'm4a', mime_type: 'audio/mp4' },
          delivery: {
            kind: 'file',
            sources: [
              {
                id: 'sa-0',
                url: 'https://vod-progressive.akamaized.net/audio-primary.m4a',
                fallback_urls: ['https://vod-progressive.akamaized.net/audio-primary.m4a?cred=alt'],
                size_bytes: 2_000_000,
              },
              {
                id: 'sa-unwhitelisted',
                url: 'https://cdn-unwhitelisted.example.org/audio-fallback.m4a',
              },
              {
                id: 'sa-1',
                url: 'https://upos-sz-mirrorcos.bilivideo.com/audio-protected.m4s',
                browser_fetch: 'blocked',
                size_bytes: 2_200_000,
              },
            ],
          },
        },
      },
      {
        id: 'blocked-unwhitelisted-audio',
        role: 'background_audio',
        title: '未收录受限音轨',
        resource: {
          id: 'res-blocked-audio',
          role: 'audio',
          metadata: { audio_codec: 'mp4a.40.2', container: 'm4a', extension: 'm4a', mime_type: 'audio/mp4' },
          delivery: {
            kind: 'file',
            sources: [
              {
                id: 'sb-0',
                url: 'https://cdn-unwhitelisted.example.org/blocked.m4s',
                browser_fetch: 'blocked',
              },
            ],
          },
        },
      },
    ],
  };

  try {
    const { instance, store, selection } = harness(mixedData);
    selection.choose({ variant_id: 'mux-mixed' });
    await instance.downloadMainVideo();
    await settled(store.downloads[0]);
    assert.equal(store.downloads[0].status, 'completed');
    assert.equal(enqueuedPayloads.length, 1);
    assert.equal(enqueuedPayloads[0].kind, 'dash_mux');
    assert.deepEqual(enqueuedPayloads[0].dashMux.videoRoutes, [
      'https://upos-sz-mirrorcos.bilivideo.com/v1080.m4s',
      'https://upos-sz-mirrorcos.bilivideo.com/v1080.m4s?cred=alt',
    ]);
    assert.deepEqual(enqueuedPayloads[0].dashMux.audioRoutes, [
      'https://upos-sz-mirrorcos.bilivideo.com/a128.m4s',
    ]);

    // Protected audio with fallback_urls index shift strips unwhitelisted mirror and succeeds via extension
    await instance.downloadMusic(mixedData.attachments[0]);
    const audioTask = store.downloads.at(-1);
    await settled(audioTask);
    assert.equal(audioTask.status, 'completed');
    assert.equal(enqueuedPayloads.length, 2);
    assert.equal(enqueuedPayloads[1].kind, 'direct_download');
    assert.deepEqual(enqueuedPayloads[1].routes, [
      'https://vod-progressive.akamaized.net/audio-primary.m4a',
      'https://vod-progressive.akamaized.net/audio-primary.m4a?cred=alt',
      'https://upos-sz-mirrorcos.bilivideo.com/audio-protected.m4s',
    ]);

    // Purely unwhitelisted mux MUST NOT call WEB_EXT_ENQUEUE_MEDIA
    selection.choose({ variant_id: 'mux-unwhitelisted' });
    await instance.downloadMainVideo();
    assert.equal(enqueuedPayloads.length, 2, 'purely unwhitelisted mux must never enqueue to extension');

    // Purely unwhitelisted browser_fetch="blocked" audio MUST NOT call WEB_EXT_ENQUEUE_MEDIA
    await instance.downloadMusic(mixedData.attachments[1]);
    assert.equal(enqueuedPayloads.length, 2, 'purely unwhitelisted blocked audio must never enqueue to extension');
  } finally {
    if (prevChrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = prevChrome;
  }
});

test('P1 (PR-2) Web <-> Extension YouTube single-path parsing: uses WEB_EXT_PARSE_YOUTUBE, handles LOGIN_REQUIRED & transport error fallback with zero /api/parse calls', async () => {
  const prevChrome = globalThis.chrome;
  const sentMessages = [];
  let extParseMode = 'ok';
  let extConnected = true;

  const makeYouTubeMedia = (title = 'Extension Parsed 4K60 Video') => ({
    platform: 'youtube',
    content_id: 'I9JvDaciaFk',
    source_url: 'https://www.youtube.com/watch?v=I9JvDaciaFk',
    title,
    default_item_id: 'yt-1',
    items: [
      {
        id: 'yt-1',
        type: 'video',
        state: 'ready',
        default: {
          variant_id: 'v-360',
          source_id: 's-360',
          url: 'https://rr4---sn-test.googlevideo.com/videoplayback?expire=1794238131&itag=18&id=o-p360',
        },
        variants: [
          {
            id: 'v-360',
            label: '360p',
            metadata: { width: 640, height: 360, has_audio: true, video_codec: 'avc1.42001E', container: 'mp4', extension: 'mp4', mime_type: 'video/mp4' },
            delivery: { kind: 'file', sources: [{ id: 's-360', url: 'https://rr4---sn-test.googlevideo.com/videoplayback?expire=1794238131&itag=18&id=o-p360', size_bytes: 5_000_000 }] },
          },
        ],
      },
    ],
    extra: {
      youtube_helper: { status: 'ready', provider: 'extension', version: '4.5.0' },
    },
  });

  globalThis.chrome = {
    runtime: {
      sendMessage(extId, msg, cb) {
        sentMessages.push({ extId, msg });
        if (msg.type === 'WEB_EXT_PING') {
          if (!extConnected) {
            cb({ ok: false, error: 'not installed', code: 'EXTENSION_UNAVAILABLE' });
            return;
          }
          cb({
            ok: true,
            data: {
              version: '4.5.0',
              extensionId: 'ihamkldlkdibleacagiejklpfofapkpo',
              capabilities: ['dash_mux', 'direct_download', 'youtube_parse', 'youtube_mux'],
            },
          });
          return;
        }
        if (msg.type === 'WEB_EXT_PARSE_YOUTUBE') {
          if (extParseMode === 'ok') {
            cb({ ok: true, data: { media: makeYouTubeMedia() } });
            return;
          }
          if (extParseMode === 'login_required') {
            cb({ ok: false, code: 'LOGIN_REQUIRED', error: '当前出口 IP 需要验证，请切换节点后重试' });
            return;
          }
          if (extParseMode === 'transport_timeout') {
            cb({ ok: false, code: 'BRIDGE_TIMEOUT', error: '连接 Chrome 扩展超时' });
            return;
          }
          if (extParseMode === 'extension_unavailable') {
            cb({ ok: false, code: 'EXTENSION_UNAVAILABLE', error: 'extension disconnected' });
            return;
          }
          cb({ ok: false, code: 'UNAVAILABLE', error: '视频不可播放' });
        }
      },
    },
  };

  try {
    const createParserEnv = (opts = {}) => {
      const store = {
        resultData: null,
        resultVersion: 0,
        clearResult() { this.resultData = null; this.resultVersion++; },
        setResult(d) { this.resultData = d; this.resultVersion++; },
      };
      const toasts = [];
      const inst = parser.useVideoParser({
        videoStore: store,
        locale: ref(opts.locale || 'zh-CN'),
        showToast: (...args) => toasts.push(args),
      });
      return { store, toasts, inst };
    };

    // 1) Extension connected with `youtube_parse`: parses via WEB_EXT_PARSE_YOUTUBE, sets provider="extension"
    const envOk = createParserEnv();
    envOk.inst.inputUrl.value = 'https://www.youtube.com/watch?v=I9JvDaciaFk';
    await envOk.inst.parseVideo();

    assert.equal(envOk.inst.parseError.value, '');
    assert.equal(envOk.store.resultData?.title, 'Extension Parsed 4K60 Video');
    assert.equal(envOk.store.resultData?.extra?.youtube_helper?.status, 'ready');
    assert.equal(envOk.store.resultData?.extra?.youtube_helper?.provider, 'extension');
    assert.equal(envOk.store.resultData?.extra?.youtube_helper?.version, '4.5.0');
    assert.equal(envOk.store.resultData?.extra?.youtube_helper?.extensionVersion, '4.5.0');
    const parseCall = sentMessages.find((m) => m.msg.type === 'WEB_EXT_PARSE_YOUTUBE');
    assert.ok(parseCall);
    assert.equal(parseCall.extId, 'ihamkldlkdibleacagiejklpfofapkpo');
    assert.equal(parseCall.msg.videoId, 'I9JvDaciaFk');
    assert.equal(parseCall.msg.locale, 'zh-CN');

    // 2) Extension returns LOGIN_REQUIRED -> sets login_required with provider="extension"
    extParseMode = 'login_required';
    const envLogin = createParserEnv();
    envLogin.inst.inputUrl.value = 'https://youtu.be/I9JvDaciaFk';
    await envLogin.inst.parseVideo();
    assert.equal(envLogin.store.resultData?.extra?.youtube_helper?.status, 'login_required');
    assert.equal(envLogin.store.resultData?.extra?.youtube_helper?.provider, 'extension');
    assert.equal(envLogin.store.resultData?.extra?.youtube_helper?.extensionVersion, '4.5.0');
    assert.match(envLogin.inst.parseError.value, /需要验证/);
    assert.equal(envLogin.toasts.at(-1)?.[1], 'error');

    // 3) Extension already connected & capable, but parse returns BRIDGE_TIMEOUT -> reports timeout error instead of false status="missing", with ZERO /api/parse calls
    extParseMode = 'transport_timeout';
    let fallbackStandardParseCalls = 0;
    globalThis.fetch = async () => {
      fallbackStandardParseCalls += 1;
      return Response.json({
        schema_version: '1.0',
        code: 'OK',
        data: makeYouTubeMedia('Server Redacted Preview'),
      });
    };
    const envTimeout = createParserEnv();
    envTimeout.inst.inputUrl.value = 'https://www.youtube.com/watch?v=I9JvDaciaFk';
    await envTimeout.inst.parseVideo();
    assert.equal(fallbackStandardParseCalls, 0, 'extension parse timeout must NOT call /api/parse');
    assert.equal(envTimeout.store.resultData, null, 'extension parse timeout must NOT fabricate HELPER_REQUIRED/missing fallback');
    assert.match(envTimeout.inst.parseError.value, /扩展解析 YouTube 超时.*重试|刷新/);
    assert.equal(envTimeout.toasts.at(-1)?.[1], 'error');

    // 4) Extension becomes EXTENSION_UNAVAILABLE after ping -> renders extension missing fallback with ZERO /api/parse calls
    extParseMode = 'extension_unavailable';
    const envFallback = createParserEnv();
    envFallback.inst.inputUrl.value = 'https://www.youtube.com/watch?v=I9JvDaciaFk';
    await envFallback.inst.parseVideo();
    assert.equal(fallbackStandardParseCalls, 0, 'fallback when extension disappears must NOT call /api/parse');
    assert.equal(envFallback.store.resultData?.extra?.youtube_helper?.status, 'missing');
    assert.equal(envFallback.store.resultData?.extra?.youtube_helper?.provider, 'extension');
  } finally {
    if (prevChrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = prevChrome;
  }
});

test('P1 (PR-2) Web <-> Extension YouTube zero-userscript downloads: 4K60/1080p youtube_mux, standalone M4A youtube_direct, and WEB_EXT_CANCEL_TASK on card cancel', async () => {
  const prevChrome = globalThis.chrome;
  const url4kVp9 = 'https://rr4---sn-test.googlevideo.com/videoplayback?expire=1794238131&itag=315&id=o-4k60vp9';
  const url1080Avc = 'https://rr4---sn-test.googlevideo.com/videoplayback?expire=1794238131&itag=137&id=o-1080avc';
  const urlOpus = 'https://rr4---sn-test.googlevideo.com/videoplayback?expire=1794238131&itag=251&id=o-opus';
  const urlM4a = 'https://rr4---sn-test.googlevideo.com/videoplayback?expire=1794238131&itag=140&id=o-m4a';

  const ytExtData = {
    platform: 'youtube',
    content_id: 'I9JvDaciaFk',
    title: 'Zero Userscript 4K60 Demo',
    source_url: 'https://www.youtube.com/watch?v=I9JvDaciaFk',
    default_item_id: 'yt-item-1',
    extra: {
      youtube_helper: {
        status: 'ready',
        provider: 'extension',
        version: '4.5.0',
        extensionVersion: '4.5.0',
      },
    },
    items: [
      {
        id: 'yt-item-1',
        type: 'video',
        state: 'ready',
        default: { variant_id: 'v-4k60', source_id: 's-4k60', url: url4kVp9 },
        variants: [
          {
            id: 'v-4k60',
            label: '2160p60 (4K · 仅视频无声)',
            metadata: { width: 3840, height: 2160, fps: 60, has_audio: false, video_codec: 'vp09.00.51.08', container: 'webm', extension: 'webm', mime_type: 'video/webm', evidence: 'upstream' },
            delivery: { kind: 'file', sources: [{ id: 's-4k60', url: url4kVp9, size_bytes: 120_000_000 }] },
          },
          {
            id: 'v-1080',
            label: '1080p (仅视频无声)',
            metadata: { width: 1920, height: 1080, fps: 30, has_audio: false, video_codec: 'avc1.640028', container: 'mp4', extension: 'mp4', mime_type: 'video/mp4', evidence: 'upstream' },
            delivery: { kind: 'file', sources: [{ id: 's-1080', url: url1080Avc, size_bytes: 40_000_000 }] },
          },
          {
            id: 'v-opus',
            label: '仅音频 Opus (160 kbps)',
            metadata: { has_audio: true, audio_codec: 'opus', bitrate_bps: 160_000, container: 'webm', extension: 'webm', mime_type: 'audio/webm', evidence: 'upstream' },
            delivery: { kind: 'file', sources: [{ id: 's-opus', url: urlOpus, size_bytes: 6_000_000 }] },
          },
          {
            id: 'v-m4a',
            label: '仅音频 M4A (128 kbps)',
            metadata: { has_audio: true, audio_codec: 'mp4a.40.2', bitrate_bps: 128_000, container: 'm4a', extension: 'm4a', mime_type: 'audio/mp4', evidence: 'upstream' },
            delivery: { kind: 'file', sources: [{ id: 's-m4a', url: urlM4a, size_bytes: 5_000_000 }] },
          },
        ],
      },
    ],
    attachments: [
      {
        id: 'yt-audio-m4a',
        role: 'background_audio',
        title: '原声音频 (M4A)',
        resource: {
          id: 'res-yt-m4a',
          role: 'audio',
          metadata: { has_audio: true, audio_codec: 'mp4a.40.2', bitrate_bps: 128_000, container: 'm4a', extension: 'm4a', mime_type: 'audio/mp4', evidence: 'probe' },
          delivery: { kind: 'file', sources: [{ id: 's-att-m4a', url: urlM4a, size_bytes: 5_000_000 }] },
        },
      },
    ],
  };

  const enqueuedPayloads = [];
  const cancelledTaskIds = [];
  let seq = 1;
  const taskState = new Map();
  let holdTaskId = null;

  globalThis.chrome = {
    runtime: {
      sendMessage(_extId, msg, cb) {
        if (msg.type === 'WEB_EXT_ENQUEUE_MEDIA') {
          const taskId = `yt-ext-task-${seq++}`;
          enqueuedPayloads.push({ taskId, payload: msg.payload });
          taskState.set(taskId, {
            filename: msg.payload.filename,
            totalBytes: msg.payload.sizeBytes || 10_000_000,
            polls: 0,
            cancelled: false,
          });
          if (msg.payload.kind === 'youtube_mux' && msg.payload.youtubeMux?.outputContainer === 'mp4') {
            holdTaskId = taskId;
          }
          cb({ ok: true, data: { taskId, status: 'queued' } });
          return;
        }
        if (msg.type === 'WEB_EXT_GET_TASK_STATUS') {
          const st = taskState.get(msg.taskId);
          st.polls++;
          if (st.cancelled) {
            cb({
              ok: true,
              data: {
                taskId: msg.taskId,
                status: 'cancelled',
                phase: 'cancelled',
                progress: 15,
                loadedBytes: 1_000_000,
                totalBytes: st.totalBytes,
                speedBytesPerSec: 0,
                filename: st.filename,
              },
            });
            return;
          }
          if (msg.taskId === holdTaskId || st.polls === 1) {
            cb({
              ok: true,
              data: {
                taskId: msg.taskId,
                status: 'muxing',
                phase: 'muxing',
                progress: 45,
                loadedBytes: Math.round(st.totalBytes * 0.45),
                totalBytes: st.totalBytes,
                speedBytesPerSec: 8_000_000,
                filename: st.filename,
              },
            });
            return;
          }
          cb({
            ok: true,
            data: {
              taskId: msg.taskId,
              status: 'completed',
              phase: 'completed',
              progress: 100,
              loadedBytes: st.totalBytes,
              totalBytes: st.totalBytes,
              speedBytesPerSec: 0,
              filename: st.filename,
            },
          });
          return;
        }
        if (msg.type === 'WEB_EXT_CANCEL_TASK') {
          cancelledTaskIds.push(msg.taskId);
          const st = taskState.get(msg.taskId);
          if (st) st.cancelled = true;
          cb({ ok: true, data: { taskId: msg.taskId, cancelled: true } });
        }
      },
    },
  };

  try {
    const { instance, store, selection } = harness(ytExtData);

    // 1) 4K60 VP9 split video -> WEB_EXT_ENQUEUE_MEDIA { kind: "youtube_mux" } (webm)
    selection.choose({ variant_id: 'v-4k60', source_id: 's-4k60' });
    await instance.downloadMainVideo();
    await settled(store.downloads[0]);
    assert.equal(store.downloads[0].status, 'completed');
    assert.equal(store.downloads[0].savePath, 'extension');
    assert.equal(store.downloads[0].savePathLabel, '保存路径：Chrome 扩展后台无损合流');
    assert.equal(enqueuedPayloads.length, 1);
    assert.equal(enqueuedPayloads[0].payload.kind, 'youtube_mux');
    assert.equal(enqueuedPayloads[0].payload.mimeType, 'video/webm');
    assert.equal(enqueuedPayloads[0].payload.sizeBytes, 126_000_000);
    assert.deepEqual(enqueuedPayloads[0].payload.youtubeMux, {
      videoUrl: url4kVp9,
      audioUrl: urlOpus,
      videoSize: 120_000_000,
      audioSize: 6_000_000,
      outputContainer: 'webm',
    });

    // 2) Standalone M4A audio attachment -> WEB_EXT_ENQUEUE_MEDIA { kind: "youtube_direct" } reusing downloadId (no false duplicate rejection)
    instance.downloadMusic(ytExtData.attachments[0]);
    await waitUntil(() => store.downloads.length === 2);
    const audioTask = store.downloads[1];
    await settled(audioTask);
    assert.equal(audioTask.status, 'completed');
    assert.equal(audioTask.savePath, 'extension');
    assert.equal(audioTask.savePathLabel, '保存路径：Chrome 扩展后台下载');
    assert.equal(enqueuedPayloads.length, 2);
    assert.equal(enqueuedPayloads[1].payload.kind, 'youtube_direct');
    assert.equal(enqueuedPayloads[1].payload.url, urlM4a);
    assert.equal(enqueuedPayloads[1].payload.sizeBytes, 5_000_000);
    assert.equal(enqueuedPayloads[1].payload.mimeType, 'audio/mp4');

    // 3) 1080p AVC split video -> active youtube_mux cancelled by user -> immediately sends WEB_EXT_CANCEL_TASK
    selection.choose({ variant_id: 'v-1080', source_id: 's-1080' });
    const pendingCancel = instance.downloadMainVideo();
    await waitUntil(() => store.downloads.length === 3 && store.downloads[2].status === 'downloading' && holdTaskId !== null);
    assert.equal(enqueuedPayloads.length, 3);
    assert.equal(enqueuedPayloads[2].payload.kind, 'youtube_mux');
    assert.equal(enqueuedPayloads[2].payload.mimeType, 'video/mp4');
    assert.equal(enqueuedPayloads[2].payload.youtubeMux.outputContainer, 'mp4');
    assert.equal(enqueuedPayloads[2].payload.youtubeMux.videoUrl, url1080Avc);
    assert.equal(enqueuedPayloads[2].payload.youtubeMux.audioUrl, urlM4a);

    await instance.handleCancelDownload(store.downloads[2].id);
    await pendingCancel;
    assert.equal(store.downloads[2].status, 'cancelled');
    assert.deepEqual(cancelledTaskIds, [holdTaskId], 'cancelling active Web download card must immediately send WEB_EXT_CANCEL_TASK');
  } finally {
    if (prevChrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = prevChrome;
  }
});

test('P2: connected extension accelerates whitelisted slow progressive direct files via direct_download and falls back cleanly to Web SW when disconnected or unavailable', async () => {
  const prevChrome = globalThis.chrome;
  const bili720Primary = 'https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/720p-slow.mp4';
  const bili720Mirror = 'https://upos-hz-mirrorakam.akamaized.net/upgcxcode/720p-slow.mp4';
  const biliData = {
    platform: 'bilibili',
    content_id: 'BV1P2AccelTest',
    title: 'B站720P慢速直链提速测试',
    source_url: 'https://www.bilibili.com/video/BV1P2AccelTest',
    default_item_id: 'p1',
    items: [
      {
        id: 'p1',
        type: 'video',
        state: 'ready',
        default: { variant_id: 'v-720', source_id: 's-720', url: bili720Primary },
        variants: [
          {
            id: 'v-720',
            label: '720p',
            metadata: { width: 1280, height: 720, has_audio: true, video_codec: 'avc1.64001f', container: 'mp4', extension: 'mp4', mime_type: 'video/mp4', evidence: 'upstream' },
            delivery: {
              kind: 'file',
              sources: [
                {
                  id: 's-720',
                  url: bili720Primary,
                  size_bytes: 18_500_000,
                },
                {
                  id: 's-720-mirror',
                  url: bili720Mirror,
                  size_bytes: 18_500_000,
                },
                {
                  id: 's-720-skip',
                  url: 'https://unwhitelisted.example/skip.mp4',
                  size_bytes: 18_500_000,
                },
              ],
            },
          },
        ],
      },
    ],
  };

  // Case 1: Connected extension with `direct_download` accelerates via WEB_EXT_ENQUEUE_MEDIA { kind: "direct_download" }
  const enqueued = [];
  const cancelled = [];
  let seq = 1;
  let holdNext = false;
  let heldTaskId = null;
  const taskMap = new Map();

  globalThis.chrome = {
    runtime: {
      sendMessage(_extId, msg, cb) {
        if (msg.type === 'WEB_EXT_PING') {
          cb({
            ok: true,
            data: {
              version: '4.2.0',
              extensionId: 'ihamkldlkdibleacagiejklpfofapkpo',
              capabilities: ['dash_mux', 'direct_download', 'youtube_parse', 'youtube_mux'],
            },
          });
          return;
        }
        if (msg.type === 'WEB_EXT_ENQUEUE_MEDIA') {
          const taskId = `p2-direct-${seq++}`;
          enqueued.push({ taskId, payload: msg.payload });
          taskMap.set(taskId, { filename: msg.payload.filename, totalBytes: msg.payload.sizeBytes || 18_500_000, polls: 0, cancelled: false, hold: holdNext });
          if (holdNext) heldTaskId = taskId;
          cb({ ok: true, data: { taskId, status: 'queued' } });
          return;
        }
        if (msg.type === 'WEB_EXT_GET_TASK_STATUS') {
          const st = taskMap.get(msg.taskId);
          st.polls++;
          if (st.cancelled) {
            cb({ ok: true, data: { taskId: msg.taskId, status: 'cancelled', phase: 'cancelled', progress: 20, loadedBytes: 2_000_000, totalBytes: st.totalBytes, speedBytesPerSec: 0, filename: st.filename } });
            return;
          }
          if (st.hold || st.polls === 1) {
            cb({ ok: true, data: { taskId: msg.taskId, status: 'downloading', phase: 'downloading', progress: 50, loadedBytes: Math.round(st.totalBytes * 0.5), totalBytes: st.totalBytes, speedBytesPerSec: 4_200_000, filename: st.filename } });
            return;
          }
          cb({ ok: true, data: { taskId: msg.taskId, status: 'completed', phase: 'completed', progress: 100, loadedBytes: st.totalBytes, totalBytes: st.totalBytes, speedBytesPerSec: 0, filename: st.filename } });
          return;
        }
        if (msg.type === 'WEB_EXT_CANCEL_TASK') {
          cancelled.push(msg.taskId);
          const st = taskMap.get(msg.taskId);
          if (st) st.cancelled = true;
          cb({ ok: true, data: { taskId: msg.taskId, cancelled: true } });
        }
      },
    },
  };

  const prevManager = globalThis.__uiDownloadManager;
  try {
    let webManagerCalls = 0;
    globalThis.__uiDownloadManager = {
      async run(req, _signal, onUpdate) {
        webManagerCalls++;
        const snap = { id: req.id, transport: 'browser_streaming', status: 'completed', filename: req.filename, url: req.url, loaded: 18_500_000, total: 18_500_000, speed: 0, elapsed: 1, averageSpeed: 18_500_000 };
        onUpdate(snap);
        return snap;
      },
    };

    const h1 = harness(biliData);
    await h1.instance.downloadMainVideo();
    await settled(h1.store.downloads[0]);
    assert.equal(webManagerCalls, 0, 'connected extension must handle slow progressive bilivideo MP4 without Web SW');
    assert.equal(h1.store.downloads[0].status, 'completed');
    assert.equal(h1.store.downloads[0].savePath, 'extension');
    assert.equal(h1.store.downloads[0].savePathLabel, '保存路径：Chrome 扩展后台加速下载');
    assert.equal(enqueued.length, 1);
    assert.equal(enqueued[0].payload.kind, 'direct_download');
    assert.deepEqual(enqueued[0].payload.routes, [bili720Primary, bili720Mirror]);
    assert.equal(enqueued[0].payload.sizeBytes, 18_500_000);
    assert.equal(enqueued[0].payload.mimeType, 'video/mp4');

    // Cancel active accelerated direct_download -> forwards WEB_EXT_CANCEL_TASK
    holdNext = true;
    const hCancel = harness(biliData);
    const pending = hCancel.instance.downloadMainVideo();
    await waitUntil(() => hCancel.store.downloads.length === 1 && hCancel.store.downloads[0].status === 'downloading' && heldTaskId !== null);
    await hCancel.instance.handleCancelDownload(hCancel.store.downloads[0].id);
    await pending;
    assert.equal(hCancel.store.downloads[0].status, 'cancelled');
    assert.deepEqual(cancelled, [heldTaskId]);
    holdNext = false;

    // Case 2: Extension disconnects between WEB_EXT_PING and WEB_EXT_ENQUEUE_MEDIA -> falls back smoothly to Web SW!
    globalThis.chrome = {
      runtime: {
        sendMessage(_extId, msg, cb) {
          if (msg.type === 'WEB_EXT_PING') {
            cb({
              ok: true,
              data: {
                version: '4.2.0',
                extensionId: 'ihamkldlkdibleacagiejklpfofapkpo',
                capabilities: ['dash_mux', 'direct_download'],
              },
            });
            return;
          }
          cb({ ok: false, code: 'EXTENSION_UNAVAILABLE', error: 'Extension context invalidated' });
        },
      },
    };
    webManagerCalls = 0;
    const hFallback = harness(biliData);
    await hFallback.instance.downloadMainVideo();
    await waitUntil(() => hFallback.store.downloads[0]?.status === 'completed');
    assert.equal(webManagerCalls, 1, 'must seamlessly fall back to Web SW when extension disappears on enqueue');
    assert.equal(hFallback.store.downloads[0].savePath, undefined, 'savePath must be cleared on fallback to Web SW');
    assert.equal(hFallback.toasts.some((t) => t[1] === 'error'), false, 'seamless fallback must not show an error toast');

    // Case 3: No extension installed -> straight to Web SW with zero error
    delete globalThis.chrome;
    webManagerCalls = 0;
    const hNoExt = harness(biliData);
    await hNoExt.instance.downloadMainVideo();
    await waitUntil(() => hNoExt.store.downloads[0]?.status === 'completed');
    assert.equal(webManagerCalls, 1);
    assert.equal(hNoExt.toasts.some((t) => t[1] === 'error'), false);

    // Case 4: Failed refreshable extension direct_download preserves refreshAvailable=true, forwards forceRefresh=true on handleRefreshDownload, and caps >8 routes to <=8
    const tenBiliSources = Array.from({ length: 10 }, (_, idx) => ({
      id: `s-720-${idx}`,
      url: `https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/720p-old-${idx}.mp4`,
      size_bytes: 18_500_000,
    }));
    const refreshedUrl = 'https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/720p-refreshed.mp4';
    const makeBiliRefreshItem = (sources) => ({
      id: 'p1',
      type: 'video',
      state: 'ready',
      resolve_url: '/api/resolve?schema_version=1.0&url=https%3A%2F%2Fwww.bilibili.com%2Fvideo%2FBV1P2AccelTest&item_id=p1',
      default: { variant_id: 'v-720', source_id: sources[0].id, url: sources[0].url },
      variants: [
        {
          id: 'v-720',
          label: '720p',
          metadata: { width: 1280, height: 720, has_audio: true, video_codec: 'avc1.64001f', container: 'mp4', extension: 'mp4', mime_type: 'video/mp4', evidence: 'upstream' },
          delivery: { kind: 'file', sources },
        },
      ],
    });
    const refreshEnqueued = [];
    let failFirstTask = true;
    globalThis.chrome = {
      runtime: {
        sendMessage(_extId, msg, cb) {
          if (msg.type === 'WEB_EXT_PING') {
            cb({
              ok: true,
              data: {
                version: '4.2.0',
                extensionId: 'ihamkldlkdibleacagiejklpfofapkpo',
                capabilities: ['dash_mux', 'direct_download', 'youtube_parse', 'youtube_mux'],
              },
            });
            return;
          }
          if (msg.type === 'WEB_EXT_ENQUEUE_MEDIA') {
            const taskId = `p2-refresh-${refreshEnqueued.length + 1}`;
            refreshEnqueued.push({ taskId, payload: msg.payload });
            cb({ ok: true, data: { taskId, status: 'queued' } });
            return;
          }
          if (msg.type === 'WEB_EXT_GET_TASK_STATUS') {
            if (failFirstTask && msg.taskId === 'p2-refresh-1') {
              failFirstTask = false;
              cb({ ok: true, data: { taskId: msg.taskId, status: 'failed', phase: 'failed', progress: 0, loadedBytes: 0, totalBytes: 18_500_000, speedBytesPerSec: 0, error: '链接签名已过期', filename: 'test.mp4' } });
              return;
            }
            cb({ ok: true, data: { taskId: msg.taskId, status: 'completed', phase: 'completed', progress: 100, loadedBytes: 18_500_000, totalBytes: 18_500_000, speedBytesPerSec: 0, filename: 'test.mp4' } });
          }
        },
      },
    };
    let resolveCalls = 0;
    const hRefresh = harness(
      { ...biliData, items: [makeBiliRefreshItem(tenBiliSources)] },
      async () => {
        resolveCalls++;
        return makeBiliRefreshItem([{ id: 's-720-0', url: refreshedUrl, size_bytes: 18_500_000 }]);
      },
    );
    await hRefresh.instance.downloadMainVideo();
    await settled(hRefresh.store.downloads[0]);
    assert.equal(hRefresh.store.downloads[0].status, 'failed');
    assert.equal(hRefresh.store.downloads[0].refreshAvailable, true, 'runExtensionBridgeDownload must preserve refreshAvailable from snapshot');
    assert.equal(refreshEnqueued.length, 1);
    assert.equal(refreshEnqueued[0].payload.routes.length, 8, 'extension bridge routes must be capped at 8');

    await hRefresh.instance.handleRefreshDownload(hRefresh.store.downloads[0].id);
    await settled(hRefresh.store.downloads[0]);
    assert.equal(resolveCalls, 1, 'handleRefreshDownload must forward forceRefresh=true through videoRetries to resolve fresh URLs');
    assert.equal(hRefresh.store.downloads[0].status, 'completed');
    assert.equal(refreshEnqueued.length, 2);
    assert.deepEqual(refreshEnqueued[1].payload.routes, [refreshedUrl]);
  } finally {
    if (prevManager === undefined) delete globalThis.__uiDownloadManager;
    else globalThis.__uiDownloadManager = prevManager;
    if (prevChrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = prevChrome;
  }
});

test('Issue #48 Batch 1: [P1-3] M2 YouTube 360p delegates to extension before attachment handoff, [P1-4] M2 Toutiao/tbvideo delegate to extension, and [P0-1] SW StreamingUnavailableError falls back to extension for whitelisted CDNs only', async () => {
  const prevManager = globalThis.__uiDownloadManager;
  const prevChrome = globalThis.chrome;

  const enqueued = [];
  const mockConnectedExtension = () => {
    globalThis.chrome = {
      runtime: {
        sendMessage(_extId, msg, cb) {
          if (msg.type === 'WEB_EXT_PING') {
            cb({
              ok: true,
              data: {
                version: '4.2.0',
                extensionId: 'ihamkldlkdibleacagiejklpfofapkpo',
                capabilities: ['dash_mux', 'direct_download', 'youtube_parse', 'youtube_mux'],
              },
            });
            return;
          }
          if (msg.type === 'WEB_EXT_ENQUEUE_MEDIA') {
            const taskId = `b1-ext-${enqueued.length + 1}`;
            enqueued.push({ taskId, payload: msg.payload });
            cb({ ok: true, data: { taskId, status: 'queued' } });
            return;
          }
          if (msg.type === 'WEB_EXT_GET_TASK_STATUS') {
            const rec = enqueued.find((e) => e.taskId === msg.taskId);
            cb({
              ok: true,
              data: {
                taskId: msg.taskId,
                status: 'completed',
                phase: 'completed',
                statusText: '已完成',
                progress: 100,
                loadedBytes: 4_000_000,
                totalBytes: 4_000_000,
                speedBytesPerSec: 0,
                filename: rec?.payload?.filename || 'out.mp4',
              },
            });
          }
        },
      },
    };
  };

  try {
    // 1. [P1-3] M2 YouTube 360p itag=18 with &title= MUST delegate to extension youtube_direct instead of opening a browser tab
    mockConnectedExtension();
    const yt360Url = 'https://rr1---sn-a5mekn6s.googlevideo.com/videoplayback?itag=18&expire=9999999999&title=Demo+Title';
    const yt360Data = {
      platform: 'youtube',
      title: 'Demo Title',
      default_item_id: 'yt-1',
      items: [
        {
          id: 'yt-1',
          type: 'video',
          state: 'ready',
          default: { variant_id: 'v-18', source_id: 's-18', url: yt360Url },
          variants: [
            {
              id: 'v-18',
              label: '360p (含音频)',
              metadata: { width: 640, height: 360, has_audio: true, container: 'mp4', extension: 'mp4', mime_type: 'video/mp4' },
              delivery: { kind: 'file', sources: [{ id: 's-18', url: yt360Url, size_bytes: 4_000_000 }] },
            },
          ],
        },
      ],
      extra: {
        youtube_helper: { status: 'ready', provider: 'extension', version: '4.2.0', extensionVersion: '4.2.0' },
      },
    };
    const hYt360 = harness(yt360Data);
    await hYt360.instance.downloadMainVideo();
    await waitUntil(() => hYt360.store.downloads[0]?.status === 'completed');
    assert.equal(enqueued.length, 1);
    assert.equal(enqueued[0].payload.kind, 'youtube_direct');
    assert.equal(enqueued[0].payload.url, yt360Url);
    assert.equal(clicked.length, 0, 'M2 YouTube 360p must NOT open a new browser tab');

    // 2. [P1-4] M2 Toutiao (*.toutiaovod.com) delegates to extension direct_download with real Chinese filename
    const toutiaoUrl = 'https://v3-default.toutiaovod.com/abc123/video/tos/cn/stream';
    const toutiaoData = {
      platform: 'toutiao',
      title: '今日头条高清实测视频',
      default_item_id: 'tt-1',
      items: [
        {
          id: 'tt-1',
          type: 'video',
          state: 'ready',
          default: { variant_id: 'v-tt', source_id: 's-tt', url: toutiaoUrl },
          variants: [
            {
              id: 'v-tt',
              label: '1080p',
              metadata: { width: 1920, height: 1080, has_audio: true, container: 'mp4', extension: 'mp4', mime_type: 'video/mp4' },
              delivery: { kind: 'file', sources: [{ id: 's-tt', url: toutiaoUrl, size_bytes: 6_000_000 }] },
            },
          ],
        },
      ],
    };
    const hToutiao = harness(toutiaoData);
    await hToutiao.instance.downloadMainVideo();
    await waitUntil(() => hToutiao.store.downloads[0]?.status === 'completed');
    assert.equal(enqueued.length, 2);
    assert.equal(enqueued[1].payload.kind, 'direct_download');
    assert.equal(enqueued[1].payload.filename, '今日头条高清实测视频.mp4');
    assert.deepEqual(enqueued[1].payload.routes, [toutiaoUrl]);
    assert.equal(clicked.length, 0, 'M2 Toutiao must NOT fall back to opening raw tab');

    // 3. [P1-4] M2 pipigx/zuiyou (item.tbvideo) delegates to extension direct_download with tbvideo candidate route
    const tbPrimary = 'https://media.ippzone.com/video/primary.mp4';
    const tbCandidate = 'https://tbvideo.ixiaochuan.cn/video/candidate.mp4';
    const pipigxData = {
      platform: 'pipigx',
      title: '皮皮搞笑实测作品',
      default_item_id: 'pg-1',
      items: [
        {
          id: 'pg-1',
          type: 'video',
          state: 'ready',
          tbvideo: { platform: 'pipigx', pid: '11', vid: '22', sources: { 's-pg': tbCandidate } },
          default: { variant_id: 'v-pg', source_id: 's-pg', url: tbPrimary },
          variants: [
            {
              id: 'v-pg',
              label: '720p',
              metadata: { width: 1280, height: 720, has_audio: true, container: 'mp4', extension: 'mp4', mime_type: 'video/mp4' },
              delivery: { kind: 'file', sources: [{ id: 's-pg', url: tbPrimary, size_bytes: 5_000_000 }] },
            },
          ],
        },
      ],
    };
    const hPipigx = harness(pipigxData);
    await hPipigx.instance.downloadMainVideo();
    await waitUntil(() => hPipigx.store.downloads[0]?.status === 'completed');
    assert.equal(enqueued.length, 3);
    assert.equal(enqueued[2].payload.kind, 'direct_download');
    assert.equal(enqueued[2].payload.filename, '皮皮搞笑实测作品.mp4');
    assert.deepEqual(enqueued[2].payload.routes, [tbPrimary, tbCandidate]);

    // 4. [P0-1] Web SW StreamingUnavailableError delegates whitelisted Kuaishou stream to connected extension,
    //    while NEVER delegating an unwhitelisted generic domain to extension
    let blobFallbackCalls = 0;
    globalThis.__uiDownloadManager = {
      async run(req, _signal, observe, opts) {
        if (opts?.onStreamingUnavailable) {
          const delegated = await opts.onStreamingUnavailable();
          if (delegated) {
            return {
              id: req.id,
              transport: 'browser_streaming',
              status: 'handed-off',
              filename: req.filename,
              url: req.url,
              loaded: 0,
              total: 0,
              speed: 0,
              elapsed: 0.1,
              averageSpeed: 0,
            };
          }
        }
        blobFallbackCalls++;
        const doneSnap = {
          id: req.id,
          transport: 'blob',
          status: 'completed',
          filename: req.filename,
          url: req.url,
          loaded: 1024,
          total: 1024,
          speed: 0,
          elapsed: 0.1,
          averageSpeed: 10240,
        };
        observe(doneSnap);
        return doneSnap;
      },
    };
    const ksUrl = 'https://txmov2.a.kwimgs.com/upic/2026/demo.mp4';
    const ksData = {
      platform: 'kuaishou',
      title: '快手SW降级测试',
      default_item_id: 'ks-1',
      items: [
        {
          id: 'ks-1',
          type: 'video',
          state: 'ready',
          default: { variant_id: 'v-ks', source_id: 's-ks', url: ksUrl },
          variants: [
            {
              id: 'v-ks',
              label: '1080p',
              metadata: { width: 1920, height: 1080, has_audio: true, container: 'mp4', extension: 'mp4', mime_type: 'video/mp4' },
              delivery: { kind: 'file', sources: [{ id: 's-ks', url: ksUrl, size_bytes: 3_000_000 }] },
            },
          ],
        },
      ],
    };
    const hKs = harness(ksData);
    await hKs.instance.downloadMainVideo();
    await waitUntil(() => hKs.store.downloads[0]?.status === 'completed');
    assert.equal(enqueued.length, 4, 'whitelisted Kuaishou must fall back to extension direct_download when SW is unavailable');
    assert.equal(enqueued[3].payload.kind, 'direct_download');
    assert.deepEqual(enqueued[3].payload.routes, [ksUrl]);
    assert.equal(blobFallbackCalls, 0);

    const genericUrl = 'https://cdn.unwhitelisted-generic.example/video.mp4';
    const genericData = {
      platform: 'vimeo',
      title: 'Generic Unwhitelisted Clip',
      default_item_id: 'g-1',
      items: [
        {
          id: 'g-1',
          type: 'video',
          state: 'ready',
          default: { variant_id: 'v-g', source_id: 's-g', url: genericUrl },
          variants: [
            {
              id: 'v-g',
              label: '1080p',
              metadata: { width: 1920, height: 1080, has_audio: true, container: 'mp4', extension: 'mp4', mime_type: 'video/mp4' },
              delivery: { kind: 'file', sources: [{ id: 's-g', url: genericUrl, size_bytes: 3_000_000 }] },
            },
          ],
        },
      ],
    };
    const hGeneric = harness(genericData);
    await hGeneric.instance.downloadMainVideo();
    await waitUntil(() => hGeneric.store.downloads[0]?.status === 'completed');
    assert.equal(enqueued.length, 4, 'unwhitelisted generic domain must NEVER leak to extension on SW fallback');
    assert.equal(blobFallbackCalls, 1, 'unwhitelisted generic domain must fall back to Web Blob');
  } finally {
    if (prevManager === undefined) delete globalThis.__uiDownloadManager;
    else globalThis.__uiDownloadManager = prevManager;
    if (prevChrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = prevChrome;
  }
});

test('Issue #48 [B2-Polish-1] & [P2-5f]: extension bridge preserves refreshAvailable and placeholder filename infers extension by item.type', async () => {
  const prevChrome = globalThis.chrome;
  const prevManager = globalThis.__uiDownloadManager;
  try {
    let pollStage = 0;
    globalThis.chrome = {
      runtime: {
        sendMessage(_extId, msg, cb) {
          if (msg?.type === 'WEB_EXT_PING') {
            cb({
              ok: true,
              data: {
                version: '4.4.1',
                extensionId: 'ihamkldlkdibleacagiejklpfofapkpo',
                capabilities: ['dash_mux', 'direct_download', 'youtube_parse', 'youtube_mux'],
              },
            });
            return;
          }
          if (msg?.type === 'WEB_EXT_ENQUEUE_MEDIA') {
            cb({ ok: true, data: { taskId: 'ext-polish-1', filename: msg.payload.filename } });
            return;
          }
          if (msg?.type === 'WEB_EXT_GET_TASK_STATUS') {
            pollStage++;
            if (pollStage === 1) {
              cb({
                ok: true,
                data: {
                  taskId: 'ext-polish-1',
                  status: 'failed',
                  phase: 'failed',
                  progress: 0,
                  loadedBytes: 0,
                  totalBytes: 0,
                  speedBytesPerSec: 0,
                  filename: '保留刷新状态测试.mp4',
                  statusText: 'CDN 403',
                },
              });
              return;
            }
          }
          cb({ ok: true, data: {} });
        },
      },
    };

    const biliData = {
      platform: 'bilibili',
      title: '保留刷新状态测试',
      source_url: 'https://www.bilibili.com/video/BV1Refresh01',
      default_item_id: 'v1',
      items: [
        {
          id: 'v1',
          type: 'video',
          state: 'ready',
          resolve_url: '/api/resolve?id=v1',
          default: { variant_id: 'hd', source_id: 's1', url: 'https://upos-sz-mirrorcos.bilivideo.com/v1.mp4' },
          variants: [
            {
              id: 'hd',
              label: '1080p',
              metadata: { width: 1920, height: 1080, has_audio: true, container: 'mp4', extension: 'mp4', mime_type: 'video/mp4' },
              delivery: { kind: 'file', sources: [{ id: 's1', url: 'https://upos-sz-mirrorcos.bilivideo.com/v1.mp4', size_bytes: 2_000_000 }] },
            },
          ],
        },
      ],
    };
    const hBili = harness(biliData, async () => biliData.items[0]);
    await hBili.instance.downloadMainVideo();
    await waitUntil(() => hBili.store.downloads[0]?.status === 'failed');
    assert.equal(hBili.store.downloads[0]?.refreshAvailable, true, 'extension bridge task failure must preserve refreshAvailable when canRefresh');

    // [P2-5f] Initial placeholder filename uses .jpg for image and .m4a for audio when title/filename missing
    let seenPlaceholderFilenames = [];
    delete globalThis.chrome;
    globalThis.__uiDownloadManager = {
      async run(req, _signal, observe) {
        seenPlaceholderFilenames.push(req.filename);
        const snap = {
          id: req.id,
          transport: 'browser_streaming',
          status: 'completed',
          filename: req.filename,
          url: req.url,
          loaded: 100,
          total: 100,
          speed: 0,
          elapsed: 0.1,
          averageSpeed: 1000,
        };
        observe(snap);
        return snap;
      },
    };
    const imgOnly = {
      platform: 'instagram',
      title: '',
      default_item_id: 'img-1',
      items: [
        {
          id: 'img-1',
          type: 'image',
          state: 'ready',
          default: { variant_id: 'orig', source_id: 's1', url: 'https://cdn.example.test/no-ext-image' },
          variants: [
            {
              id: 'orig',
              metadata: { mime_type: 'image/jpeg' },
              delivery: { kind: 'file', sources: [{ id: 's1', url: 'https://cdn.example.test/no-ext-image' }] },
            },
          ],
        },
      ],
    };
    const hImg = harness(imgOnly);
    await hImg.instance.downloadImage(imgOnly.items[0]);
    await waitUntil(() => hImg.store.downloads[0]?.status === 'completed');
    assert.ok(seenPlaceholderFilenames[0].endsWith('.jpg'), `expected image download filename to end with .jpg, got ${seenPlaceholderFilenames[0]}`);
  } finally {
    if (prevManager === undefined) delete globalThis.__uiDownloadManager;
    else globalThis.__uiDownloadManager = prevManager;
    if (prevChrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = prevChrome;
  }
});

test('PR-B1 [G4 + CORS guidance]: Tier-2 refresh_url enables handleRefreshDownload without item.resolve_url, and non-Toutiao CORS manual fallback enriches guidance', async () => {
  // 1) Tier-2 item omitting item.resolve_url but providing top-level data.refresh_url
  const staleUrl = 'https://cdn.vimeo.test/old-signed.mp4';
  const freshUrl = 'https://cdn.vimeo.test/new-signed.mp4';
  const tier2Item = {
    id: 'vimeo-1',
    type: 'video',
    variants: [
      {
        id: 'hd',
        metadata: { extension: 'mp4', mime_type: 'video/mp4', has_audio: true },
        delivery: { kind: 'file', sources: [{ id: 's1', url: staleUrl }] },
      },
    ],
    default: { variant_id: 'hd', source_id: 's1', url: staleUrl },
  };
  const freshItem = {
    ...tier2Item,
    variants: [
      {
        ...tier2Item.variants[0],
        delivery: { kind: 'file', sources: [{ id: 's1', url: freshUrl }] },
      },
    ],
    default: { variant_id: 'hd', source_id: 's1', url: freshUrl },
  };
  const seenResolveOptions = [];
  const fetchedUrls = [];
  const hRefresh = harness(
    {
      platform: 'vimeo',
      title: 'Vimeo Refresh',
      refresh_url: '/api/parse?schema_version=1.0&url=https%3A%2F%2Fvimeo.com%2F123',
      items: [tier2Item],
    },
    async (_item, _signal, opts) => {
      seenResolveOptions.push(opts);
      return freshItem;
    },
  );
  globalThis.fetch = async (url) => {
    fetchedUrls.push(String(url));
    if (String(url) === staleUrl) return new Response('expired', { status: 403 });
    return new Response(new Uint8Array(12), {
      headers: { 'content-type': 'video/mp4', 'content-length': '12' },
    });
  };
  await hRefresh.instance.downloadMainVideo();
  await settled(hRefresh.store.downloads[0]);
  assert.equal(hRefresh.store.downloads[0].status, 'failed');
  assert.equal(hRefresh.store.downloads[0].refreshAvailable, true, 'data.refresh_url must enable refreshAvailable when item.resolve_url is omitted');

  await hRefresh.instance.handleRefreshDownload(hRefresh.store.downloads[0].id);
  await settled(hRefresh.store.downloads[0]);
  assert.equal(hRefresh.store.downloads[0].status, 'completed');
  assert.equal(seenResolveOptions.length, 1);
  assert.equal(
    seenResolveOptions[0]?.refreshUrl,
    '/api/parse?schema_version=1.0&url=https%3A%2F%2Fvimeo.com%2F123',
  );
  assert.ok(fetchedUrls.includes(freshUrl));

  // 1b) End-to-end with real useVideoParser.resolveItem when Tier-2 backend rotates item.id on /api/parse refresh
  const { useVideoParser } = await vite.ssrLoadModule('/src/composables/useVideoParser.ts');
  const rotatedFreshUrl = 'https://cdn.vimeo.test/rotated-fresh.mp4';
  const rotatedFetched = [];
  const parserStore = {
    resultData: null,
    resultVersion: 0,
    clearResult() { this.resultData = null; this.resultVersion++; },
    setResult(d) { this.resultData = d; this.resultVersion++; },
    replaceItem(item, ver) {
      if (ver !== this.resultVersion || !this.resultData || !this.resultData.items.some((e) => e.id === item.id)) return false;
      this.resultData = { ...this.resultData, items: this.resultData.items.map((e) => (e.id === item.id ? item : e)) };
      return true;
    },
  };
  const realParser = useVideoParser({ videoStore: parserStore, locale: ref('zh-CN'), showToast: () => {} });
  const hRotated = harness(
    {
      platform: 'vimeo',
      title: 'Vimeo Rotated ID Refresh',
      refresh_url: '/api/parse?schema_version=1.0&url=https%3A%2F%2Fvimeo.com%2F999',
      items: [tier2Item],
    },
    (item, signal, opts) => realParser.resolveItem(item, signal, opts),
  );
  globalThis.fetch = async (url) => {
    const u = String(url);
    rotatedFetched.push(u);
    if (u.startsWith('/api/parse?')) {
      return Response.json({
        schema_version: '1.0',
        code: 'OK',
        data: {
          platform: 'vimeo',
          items: [
            {
              ...tier2Item,
              id: 'vimeo-rotated-id-2',
              variants: [
                {
                  ...tier2Item.variants[0],
                  delivery: { kind: 'file', sources: [{ id: 's1', url: rotatedFreshUrl }] },
                },
              ],
              default: { variant_id: 'hd', source_id: 's1', url: rotatedFreshUrl },
            },
          ],
        },
      });
    }
    if (u === staleUrl) return new Response('expired', { status: 403 });
    return new Response(new Uint8Array(12), {
      headers: { 'content-type': 'video/mp4', 'content-length': '12' },
    });
  };
  await hRotated.instance.downloadMainVideo();
  await settled(hRotated.store.downloads[0]);
  assert.equal(hRotated.store.downloads[0].status, 'failed');
  assert.equal(hRotated.store.downloads[0].refreshAvailable, true);
  await hRotated.instance.handleRefreshDownload(hRotated.store.downloads[0].id);
  await settled(hRotated.store.downloads[0]);
  assert.equal(hRotated.store.downloads[0].status, 'completed', 'rotated Tier-2 item.id refresh must preserve slot identity and complete download');
  assert.ok(rotatedFetched.some((u) => u.startsWith('/api/parse?')));
  assert.ok(rotatedFetched.includes(rotatedFreshUrl));

  // 2) Non-Toutiao CORS-blocked manual fallback keeps statusText="打开源链接" while providing enriched CORS + 视频另存为 + Chrome 扩展 guidance
  const corsUrl = 'https://rr1---sn-test.googlevideo.com/videoplayback?itag=137';
  const corsItem = {
    id: 'yt-cors',
    type: 'video',
    variants: [
      {
        id: 'v1080',
        metadata: { width: 1920, height: 1080, extension: 'mp4', mime_type: 'video/mp4' },
        delivery: { kind: 'file', sources: [{ id: 's1', url: corsUrl }] },
      },
    ],
    default: { variant_id: 'v1080', source_id: 's1', url: corsUrl },
  };
  const hCors = harness({ platform: 'youtube', title: 'CORS Manual', items: [corsItem] });
  await hCors.instance.downloadMainVideo();
  assert.equal(hCors.store.downloads[0].status, 'manual');
  assert.equal(hCors.store.downloads[0].statusText, '打开源链接');
  assert.match(hCors.store.downloads[0].fallbackReason || '', /CORS/);
  assert.match(hCors.store.downloads[0].fallbackReason || '', /视频另存为/);
  assert.match(hCors.store.downloads[0].fallbackReason || '', /Chrome 扩展/);
  assert.ok(
    hCors.toasts.some(([msg]) => msg.includes('CORS') && msg.includes('视频另存为') && msg.includes('Chrome 扩展')),
  );
});

test('Post-#68 Batch 1A: WEB_EXT_PING syncs in-memory useSaveFilePicker, disconnected orphan localStorage never triggers SaveFilePicker, and DownloadCard renders bilingual filenameWarning remediation without permanent toggle', async () => {
  const [extensionBridge, saveFilePicker] = await Promise.all([
    vite.ssrLoadModule('/src/services/extensionBridge.ts'),
    vite.ssrLoadModule('/src/downloads/saveFilePicker.ts'),
  ]);
  const prevChrome = globalThis.chrome;
  const prevPicker = globalThis.showSaveFilePicker;
  const prevLocalStorage = globalThis.window.localStorage;
  const storageMap = new Map();
  const mockLocalStorage = {
    getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => { storageMap.set(k, String(v)); },
    removeItem: (k) => { storageMap.delete(k); },
  };
  let pickerCalls = 0;

  try {
    globalThis.window.localStorage = mockLocalStorage;
    globalThis.showSaveFilePicker = async () => {
      pickerCalls++;
      return { createWritable: async () => ({ write() {}, close() {} }) };
    };

    // (a) Disconnected with legacy localStorage["dokitool:save-file-picker"] = "1" residue
    delete globalThis.chrome;
    mockLocalStorage.setItem(saveFilePicker.WEB_SAVE_FILE_PICKER_PREF_KEY, '1');
    const disconnectedState = await extensionBridge.pingInstalledExtension();
    assert.equal(disconnectedState.connected, false);
    assert.equal(disconnectedState.useSaveFilePicker, false);
    assert.equal(saveFilePicker.readWebSaveFilePickerPreference(), false);
    assert.equal(
      mockLocalStorage.getItem(saveFilePicker.WEB_SAVE_FILE_PICKER_PREF_KEY),
      null,
      'disconnected probe/read must clear legacy localStorage dokitool:save-file-picker residue',
    );

    // Even if legacy key is re-injected while disconnected, a normal download must NEVER invoke showSaveFilePicker
    mockLocalStorage.setItem(saveFilePicker.WEB_SAVE_FILE_PICKER_PREF_KEY, '1');
    const hPlain = harness(base);
    await hPlain.instance.downloadMainVideo();
    await settled(hPlain.store.downloads[0]);
    assert.equal(hPlain.store.downloads[0].status, 'completed');
    assert.equal(pickerCalls, 0, 'legacy localStorage residue must never trigger showSaveFilePicker when disconnected');
    assert.equal(saveFilePicker.readWebSaveFilePickerPreference(), false);
    assert.equal(mockLocalStorage.getItem(saveFilePicker.WEB_SAVE_FILE_PICKER_PREF_KEY), null);

    // (b) WEB_EXT_PING returning useSaveFilePicker: true -> syncs true; false or disconnect -> immediately resets to false
    let extPickerEnabled = true;
    globalThis.chrome = {
      runtime: {
        sendMessage(_extId, msg, cb) {
          if (msg?.type === 'WEB_EXT_PING') {
            cb({
              ok: true,
              data: {
                version: '4.4.1',
                extensionId: 'ihamkldlkdibleacagiejklpfofapkpo',
                capabilities: ['dash_mux', 'direct_download', 'youtube_parse', 'youtube_mux'],
                useSaveFilePicker: extPickerEnabled,
              },
            });
          }
        },
      },
    };
    const enabledState = await extensionBridge.pingInstalledExtension();
    assert.equal(enabledState.connected, true);
    assert.equal(enabledState.useSaveFilePicker, true);
    assert.equal(saveFilePicker.readWebSaveFilePickerPreference(), true);
    assert.equal(mockLocalStorage.getItem(saveFilePicker.WEB_SAVE_FILE_PICKER_PREF_KEY), null);

    extPickerEnabled = false;
    const disabledState = await extensionBridge.pingInstalledExtension();
    assert.equal(disabledState.connected, true);
    assert.equal(disabledState.useSaveFilePicker, false);
    assert.equal(saveFilePicker.readWebSaveFilePickerPreference(), false);

    extPickerEnabled = true;
    await extensionBridge.pingInstalledExtension();
    assert.equal(saveFilePicker.readWebSaveFilePickerPreference(), true);

    delete globalThis.chrome;
    const afterDisconnect = await extensionBridge.pingInstalledExtension();
    assert.equal(afterDisconnect.connected, false);
    assert.equal(afterDisconnect.useSaveFilePicker, false);
    assert.equal(saveFilePicker.readWebSaveFilePickerPreference(), false);

    // (c) DownloadCard omits web-save-file-picker-toggle and renders bilingual filenameWarning conflict remediation
    const warningTask = [
      {
        id: 'warn-1',
        status: 'completed',
        filename: 'demo.mp4',
        filenameWarning: '检测到其他下载插件修改了文件名',
      },
    ];
    const zhCardHtml = await renderToString(
      createSSRApp({ render: () => h(DownloadCard, { downloads: warningTask, locale: 'zh-CN' }) }),
    );
    assert.doesNotMatch(zhCardHtml, /web-save-file-picker-toggle/);
    assert.match(zhCardHtml, /检测到其他下载插件修改了文件名/);
    assert.match(zhCardHtml, /下载时询问保存位置/);

    const enCardHtml = await renderToString(
      createSSRApp({ render: () => h(DownloadCard, { downloads: warningTask, locale: 'en' }) }),
    );
    assert.doesNotMatch(enCardHtml, /web-save-file-picker-toggle/);
    assert.match(enCardHtml, /检测到其他下载插件修改了文件名/);
    assert.match(enCardHtml, /Ask where to save each file/);

    // (d) App.vue wires extension props to ExtensionDownloadModal and locale to DownloadCard without static saveFilePicker/extensionBridge imports
    const appSource = await readFile(new URL('../src/App.vue', import.meta.url), 'utf8');
    const modalTag = appSource.match(/<ExtensionDownloadModal[\s\S]*?\/>/)?.[0] || '';
    assert.match(modalTag, /:extension-connected="extensionConnected"/);
    assert.match(modalTag, /:extension-version="extensionVersion"/);
    const cardTag = appSource.match(/<DownloadCard[\s\S]*?\/>/)?.[0] || '';
    assert.match(cardTag, /:locale="locale"/);
    assert.doesNotMatch(appSource, /^import\s+.*from\s+["']\.\/(?:downloads\/saveFilePicker|services\/extensionBridge)["']/m);
  } finally {
    saveFilePicker.syncWebSaveFilePickerPreference(false);
    globalThis.window.localStorage = prevLocalStorage;
    if (prevPicker === undefined) delete globalThis.showSaveFilePicker;
    else globalThis.showSaveFilePicker = prevPicker;
    if (prevChrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = prevChrome;
  }
});

test('Phase 2: pure-contract browser_fetch=blocked video renders extension guide, suppresses <video src>, and retains poster + copy CTA', async () => {
  const blockedVideoData = {
    schema_version: '1.0',
    platform: 'tiktok',
    title: 'TikTok Blocked Video Demo',
    default_item_id: 'item-1',
    items: [
      {
        id: 'item-1',
        type: 'video',
        title: 'TikTok Blocked Video Demo',
        cover: { url: 'https://p16-sign-sg.tiktokcdn.com/poster.jpg', browser_fetch: 'blocked' },
        variants: [
          {
            id: 'v-1',
            label: '1080p',
            metadata: { width: 1080, height: 1920, extension: 'mp4' },
            delivery: {
              kind: 'file',
              sources: [
                {
                  id: 's-1',
                  url: 'https://v16-webapp-prime.tiktok.com/video/tos/demo.mp4',
                  access: 'direct',
                  browser_fetch: 'blocked',
                  recommended_referer: 'https://www.tiktok.com/',
                  cors_blocked: true,
                },
              ],
            },
          },
        ],
        default: {
          variant_id: 'v-1',
          source_id: 's-1',
          url: 'https://v16-webapp-prime.tiktok.com/video/tos/demo.mp4',
          access: 'direct',
        },
      },
    ],
  };

  // Disconnected: suppresses <video src=...>, renders extension installation stage overlay & CTA, keeps copy-link button & poster
  const disconnectedHtml = await renderToString(
    createSSRApp({
      render: () => h(ResultSection, {
        ...resultProps(blockedVideoData),
        extensionState: { connected: false, version: '', extensionId: '', capabilities: [] },
        locale: 'zh-CN',
      }),
    }),
  );
  assert.doesNotMatch(disconnectedHtml, /<video[^>]*\ssrc=/);
  assert.match(disconnectedHtml, /data-ext-direct-install-cta/);
  assert.match(disconnectedHtml, /data-extension-direct-video="true"/);
  assert.match(disconnectedHtml, /安装扩展直下/);
  assert.match(disconnectedHtml, /复制链接/);
  assert.match(disconnectedHtml, /https:\/\/p16-sign-sg\.tiktokcdn\.com\/poster\.jpg/);
  assert.doesNotMatch(disconnectedHtml, /data-ext-direct-download-cta/);

  // Connected: still suppresses <video src=...>, renders connected direct-download stage CTA & suppresses install CTA
  const connectedHtml = await renderToString(
    createSSRApp({
      render: () => h(ResultSection, {
        ...resultProps(blockedVideoData),
        extensionState: {
          connected: true,
          version: '0.1.0',
          extensionId: 'ihamkldlkdibleacagiejklpfofapkpo',
          capabilities: ['direct_download'],
        },
        locale: 'zh-CN',
      }),
    }),
  );
  assert.doesNotMatch(connectedHtml, /<video[^>]*\ssrc=/);
  assert.match(connectedHtml, /data-ext-direct-download-cta/);
  assert.match(connectedHtml, /data-extension-direct-video="true"/);
  assert.match(connectedHtml, /通过扩展下载/);
  assert.doesNotMatch(connectedHtml, /data-ext-direct-install-cta/);
});
