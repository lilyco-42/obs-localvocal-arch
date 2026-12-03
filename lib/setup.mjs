// Idempotently create/update the LocalVocal filter and bottom caption text source.
// No npm dependencies: uses ./obs-ws.mjs and Node's built-in WebSocket.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { connect } from './obs-ws.mjs';
import { resolveCaptionLanguage, isKnownCaptionLanguage } from './lang.mjs';

const verifyOnly = process.argv.includes('--verify');
const home = os.homedir();
const cfgHome = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
const dataHome = process.env.XDG_DATA_HOME || path.join(home, '.local', 'share');
const wsCfgPath = path.join(cfgHome, 'obs-studio', 'plugin_config', 'obs-websocket', 'config.json');
const pluginSo = path.join(cfgHome, 'obs-studio', 'plugins', 'obs-localvocal', 'bin', '64bit', 'obs-localvocal.so');
const pluginLibDir = path.join(cfgHome, 'obs-studio', 'plugins', 'obs-localvocal', 'bin', '64bit', 'obs-localvocal');
const modelPath = process.env.CAPTION_MODEL || path.join(dataHome, 'obs-localvocal', 'models', 'ggml-small-q5_1.bin');

const filterName = 'LocalVocal Transcription';
const filterKind = 'transcription_filter_audio_filter';
const textName = 'LocalVocal Subtitles';
const rawLang = process.env.CAPTION_LANG ?? 'zh';
const lang = resolveCaptionLanguage(rawLang);
if (lang && !isKnownCaptionLanguage(rawLang)) {
  console.log('WARN 未识别的语言名：' + rawLang + ' → ' + lang + '（原样传给 whisper.cpp）');
}
const translate = process.env.CAPTION_TRANSLATE === '1';
const fontFace = process.env.CAPTION_FONT || 'Noto Sans CJK SC';
const backendPref = process.env.CAPTION_BACKEND || 'auto'; // auto | cpu | 0..N
const threads = Number(process.env.CAPTION_THREADS || 4);
const logDir = path.join(cfgHome, 'obs-studio', 'logs');

const rd = (r) => (r && r.responseData) || {};
const code = (r) => r && r.requestStatus && r.requestStatus.code;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(c, type, data = {}) {
  const r = await c.req(type, data);
  const c0 = code(r);
  if (c0 !== undefined && c0 !== 100) throw new Error(type + ' failed: ' + JSON.stringify(r.requestStatus));
  return rd(r);
}

function readWsConfig() {
  let cfg;
  try { cfg = JSON.parse(fs.readFileSync(wsCfgPath, 'utf8')); }
  catch (e) { throw new Error('读不到 obs-websocket 配置：' + wsCfgPath + '（先运行 install.sh）'); }
  if (!cfg.server_enabled) throw new Error('obs-websocket 未启用：' + wsCfgPath);
  return { port: Number(cfg.server_port || 4455), password: cfg.server_password || '' };
}

// ggml 后端按注册顺序编号：Bundled libggml-blas（我们的 OpenBLAS）→ Vulkan → CPU。
// 插件在创建滤镜时会把真实列表写进 OBS 日志，日志比猜测可靠，优先读日志。
function newestLogFile() {
  try {
    const names = fs.readdirSync(logDir).filter((n) => n.endsWith('.txt')).sort();
    return names.length ? path.join(logDir, names[names.length - 1]) : null;
  } catch (e) { return null; }
}

function backendFromLog() {
  const f = newestLogFile();
  if (!f) return null;
  let txt = '';
  try { txt = fs.readFileSync(f, 'utf8'); } catch (e) { return null; }
  const re = /Backend device (\d+) \((IGPU|GPU|ACCEL|CPU)\): (.+)/g;
  let m, best = null;
  while ((m = re.exec(txt)) !== null) {
    const idx = Number(m[1]);
    const kind = m[2];
    const name = m[3].trim();
    if (kind === 'IGPU' || kind === 'GPU') {
      if (!best || idx < best.device) best = { device: idx, kind, name };
    }
  }
  return best;
}

function hasVulkan() {
  const icdDirs = ['/usr/share/vulkan/icd.d', '/etc/vulkan/icd.d'];
  for (const d of icdDirs) {
    try { if (fs.readdirSync(d).some((n) => n.endsWith('.json'))) return true; } catch (e) { /* ignore */ }
  }
  for (const p of ['/usr/lib/libvulkan.so.1', '/usr/lib64/libvulkan.so.1', '/usr/lib/x86_64-linux-gnu/libvulkan.so.1']) {
    if (fs.existsSync(p)) return true;
  }
  return false;
}

function resolveBackend() {
  if (/^\d+$/.test(backendPref)) return { device: Number(backendPref), name: 'manual', source: 'env' };
  if (backendPref === 'cpu') return { device: -1, name: 'cpu', source: 'env' };
  const fromLog = backendFromLog();
  if (fromLog) return { device: fromLog.device, name: fromLog.name, source: 'log' };
  if (!hasVulkan()) return { device: -1, name: 'cpu', source: 'no-vulkan' };
  const hasBlas = fs.existsSync(path.join(pluginLibDir, 'libopenblas.so.0'));
  return { device: hasBlas ? 1 : 0, name: 'Vulkan (assumed)', source: 'assume' };
}

function logSize(f) { try { return f ? fs.statSync(f).size : 0; } catch (e) { return 0; } }
function readFrom(f, offset) {
  try {
    const buf = fs.readFileSync(f);
    return buf.subarray(Math.min(offset, buf.length)).toString('utf8');
  } catch (e) { return ''; }
}

async function main() {
  if (!fs.existsSync(pluginSo)) throw new Error('未找到插件：' + pluginSo + '（先运行 install.sh）');
  if (!fs.existsSync(modelPath)) throw new Error('未找到语音模型：' + modelPath + '（先运行 install.sh，或用 CAPTION_MODEL 指定）');

  const backend = resolveBackend();
  const useGpu = backend.device >= 0;
  const flashAttn = useGpu && process.env.CAPTION_FLASH_ATTN !== '0';

  const ws = readWsConfig();
  let c = null;
  let lastErr = null;
  for (let i = 0; i < 40; i++) {
    try { c = await connect(ws.password, ws.port); break; }
    catch (e) { lastErr = e; await sleep(1000); }
  }
  if (!c) throw new Error('连不上 OBS WebSocket 127.0.0.1:' + ws.port + '（OBS 是否已用 obs-captions 重启？）' + (lastErr ? ' ' + lastErr.message : ''));

  try {
    const version = await call(c, 'GetVersion');
    if (!String(version.obsVersion || '').startsWith('33.')) {
      console.log('WARN obsVersion=' + version.obsVersion + ' (tested on OBS 33.x / libobs.so.30)');
    }

    const special = await call(c, 'GetSpecialInputs');
    const inputs = await call(c, 'GetInputList');
    let micName = special.mic1 || null;
    if (!micName) {
      for (const it of (inputs.inputs || [])) {
        if (it.inputKind === 'pulse_input_capture' || /mic|麦克风/i.test(it.inputName || '')) { micName = it.inputName; break; }
      }
    }
    if (!micName) throw new Error('找不到麦克风/辅助音频输入；请在 OBS 设置→音频里启用麦克风');

    const scenes = await call(c, 'GetSceneList');
    const sceneName = scenes.currentProgramSceneName || (scenes.scenes && scenes.scenes[0] && scenes.scenes[0].sceneName);
    if (!sceneName) throw new Error('没有可用场景；请先在 OBS 里建一个场景');

    const video = await call(c, 'GetVideoSettings');
    const W = Number(video.baseWidth || 1920);
    const H = Number(video.baseHeight || 1080);
    const fontSize = Number(process.env.CAPTION_SIZE || Math.max(36, Math.round(72 * H / 1080)));
    const outlineSize = Math.max(3, Math.round(7 * H / 1080));
    const boundsWidth = Math.min(1500, Math.round(W * 0.9));
    const boundsHeight = Math.min(230, Math.round(H * 0.22));
    const positionX = Math.round(W / 2);
    const positionY = Math.round(H - H * 0.148148);

    const filterSettings = {
      whisper_model_path: '!!!external!!!',
      whisper_model_path_external: modelPath,
      whisper_language_select: lang,
      subtitle_sources: textName,
      partial_group: true,
      partial_latency: 700,
      buffered_output: false,
      buffer_num_lines: 2,
      buffer_num_chars_per_line: 30,
      log_level: 400,
      caption_to_stream: false,
      translate: translate,
      process_while_muted: false,
      subtitle_save_srt: false,
      backend_device: backend.device,
      enable_flash_attn: flashAttn,
      segment_duration: 3000,
      vad_threshold: 0.65,
      n_threads: threads
    };
    const textSettings = {
      text: '',
      word_wrap: true,
      extents: true,
      extents_cx: boundsWidth,
      extents_cy: boundsHeight,
      outline: true,
      outline_color: 4278190080,
      outline_size: outlineSize,
      color: 4294967295,
      font: { face: fontFace, style: 'Regular', size: fontSize, flags: 0 }
    };
    const transform = {
      positionX: positionX,
      positionY: positionY,
      alignment: 5,
      rotation: 0,
      scaleX: 1,
      scaleY: 1,
      boundsType: 'OBS_BOUNDS_NONE',
      boundsAlignment: 5,
      boundsWidth: boundsWidth,
      boundsHeight: boundsHeight,
      cropToBounds: false
    };

    const filterList = await call(c, 'GetSourceFilterList', { sourceName: micName });
    const filter = (filterList.filters || []).find((x) => x.filterName === filterName && x.filterKind === filterKind);
    const inputList = await call(c, 'GetInputList');
    const input = (inputList.inputs || []).find((x) => x.inputName === textName);
    const itemList = await call(c, 'GetSceneItemList', { sceneName: sceneName });
    const item = (itemList.sceneItems || []).find((x) => x.sourceName === textName);

    if (verifyOnly) {
      const missing = [];
      const warns = [];
      if (!filter || !filter.filterEnabled) missing.push('filter');
      if (!input) missing.push('text_source');
      if (!item || !item.sceneItemEnabled) missing.push('scene_item');
      if (item && item.sceneItemIndex !== 0) missing.push('scene_item_index');
      const fs2 = (filter && filter.filterSettings) || {};
      const dev = fs2.backend_device;
      const gpuBackendAvailable = !!backendFromLog();
      if (gpuBackendAvailable && !(Number(dev) >= 0)) warns.push('filter_runs_on_cpu');
      if (Number(dev) >= 0 && !fs2.enable_flash_attn) warns.push('flash_attn_off');
      const summary = {
        obsVersion: version.obsVersion,
        scene: sceneName,
        mic: micName,
        model: modelPath,
        language: lang,
        backend: { device: dev, name: backend.name, source: backend.source },
        filter: filter ? { enabled: filter.filterEnabled, settings: filter.filterSettings } : null,
        textSource: input ? input.inputName : null,
        sceneItem: item ? { id: item.sceneItemId, index: item.sceneItemIndex, enabled: item.sceneItemEnabled } : null,
        text: input ? String((input.inputSettings || {}).text || '').slice(0, 120) : null
      };
      console.log(JSON.stringify(summary, null, 2));
      for (const w of warns) console.log('VERIFY_WARN ' + w);
      console.log(missing.length ? 'VERIFY_FAIL missing=' + missing.join(',') : 'VERIFY_OK');
      process.exitCode = missing.length ? 1 : 0;
      return;
    }

    // 上游 bug：SetSourceFilterSettings 改 backend_device / 外部模型路径时不会真正重建
    // whisper 线程（transcription-filter.cpp 的比较写反，且 model-utils 见同路径直接 return）。
    // 所以凡是影响推理的设置变了，就 Remove + Create 重建滤镜。
    const old = (filter && filter.filterSettings) || null;
    const needRebuild = !filter || !old ||
      Number(old.backend_device) !== Number(backend.device) ||
      Boolean(old.enable_flash_attn) !== Boolean(flashAttn) ||
      String(old.whisper_model_path_external || '') !== String(modelPath) ||
      String(old.whisper_language_select || '') !== String(lang || '') ||
      Number(old.n_threads || 0) !== Number(threads) ||
      String(old.whisper_model_path || '') !== '!!!external!!!';

    const activeLog = newestLogFile();
    const logOffset = logSize(activeLog);

    if (!filter) {
      const r = await c.req('CreateSourceFilter', { sourceName: micName, filterName: filterName, filterKind: filterKind, filterSettings: filterSettings });
      console.log('CREATE_FILTER ' + JSON.stringify(r.requestStatus));
    } else if (needRebuild) {
      const rr = await c.req('RemoveSourceFilter', { sourceName: micName, filterName: filterName });
      console.log('REMOVE_FILTER ' + JSON.stringify(rr.requestStatus));
      const r = await c.req('CreateSourceFilter', { sourceName: micName, filterName: filterName, filterKind: filterKind, filterSettings: filterSettings });
      console.log('RECREATE_FILTER ' + JSON.stringify(r.requestStatus));
    } else {
      const r = await c.req('SetSourceFilterSettings', { sourceName: micName, filterName: filterName, filterSettings: filterSettings, overlay: false });
      console.log('UPDATE_FILTER ' + JSON.stringify(r.requestStatus));
    }
    if (needRebuild) {
      // 等插件打印「Loading whisper model」/「Using GPU device」
      for (let i = 0; i < 30; i++) {
        if (/Using (GPU device|CPU for inference)/.test(readFrom(activeLog, logOffset))) break;
        await sleep(200);
      }
      const fresh = readFrom(activeLog, logOffset);
      const gpuLine = (fresh.match(/.*Using GPU device.*/) || [])[0];
      const cpuLine = (fresh.match(/.*Using CPU for inference.*/) || [])[0];
      console.log('BACKEND ' + JSON.stringify({ requested: backend.device, name: backend.name, source: backend.source, flash_attn: flashAttn, running: gpuLine ? 'gpu' : (cpuLine ? 'cpu' : 'unknown') }));
      if (useGpu && !gpuLine) console.log('WARN 已请求 GPU 但日志里没有 “Using GPU device”；查 <' + activeLog + '>，或 CAPTION_BACKEND=cpu 退回 CPU');
    }
    console.log('ENABLE_FILTER ' + JSON.stringify((await c.req('SetSourceFilterEnabled', { sourceName: micName, filterName: filterName, filterEnabled: true })).requestStatus));

    if (!input) {
      const r = await c.req('CreateInput', { inputName: textName, inputKind: 'text_ft2_source_v2', sceneName: sceneName, sceneItemEnabled: true, inputSettings: textSettings });
      console.log('CREATE_TEXT ' + JSON.stringify(r.requestStatus));
    } else {
      console.log('TEXT_EXISTS ' + textName);
    }

    const items2 = await call(c, 'GetSceneItemList', { sceneName: sceneName });
    const item2 = (items2.sceneItems || []).find((x) => x.sourceName === textName);
    if (item2) {
      const r = await c.req('SetSceneItemTransform', { sceneName: sceneName, sceneItemId: item2.sceneItemId, sceneItemTransform: transform });
      console.log('SET_TRANSFORM ' + JSON.stringify(r.requestStatus));
      const rz = await c.req('SetSceneItemIndex', { sceneName: sceneName, sceneItemId: item2.sceneItemId, sceneItemIndex: 0 });
      const items3 = await call(c, 'GetSceneItemList', { sceneName: sceneName });
      const item3 = (items3.sceneItems || []).find((x) => x.sourceName === textName);
      console.log('SET_Z_ORDER ' + JSON.stringify({ status: rz.requestStatus, index: item3 ? item3.sceneItemIndex : -1 }));
      if (!item3 || item3.sceneItemIndex !== 0) console.log('WARN 字幕源未置顶；请手动把 ' + textName + ' 拖到来源列表顶部');
    } else {
      console.log('WARN 文本源没有加入场景；请在 OBS 里手动把 ' + textName + ' 拖到 ' + sceneName);
    }
    console.log('SETUP_OK ' + JSON.stringify({ scene: sceneName, mic: micName, model: modelPath, language: lang, backend: backend.device >= 0 ? 'gpu' : 'cpu', flash_attn: flashAttn, font: fontFace, size: fontSize, position: [positionX, positionY] }));
  } finally {
    c.close();
  }
}

const isDirect = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirect) main().catch((e) => { console.error('SETUP_FAIL ' + (e && e.message || e)); process.exitCode = 1; });
