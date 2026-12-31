'use strict';

const { OBSWebSocket } = require('obs-websocket-js');

class ObsError extends Error {
  constructor(message, { status = 502, code = null } = {}) {
    super(message);
    this.name = 'ObsError';
    this.status = status;
    this.code = code;
  }
}

function normalizeObs(obsConfig) {
  const host = String(obsConfig?.host || '127.0.0.1').trim();
  const port = Number(obsConfig?.port || 4455);
  if (!host || !/^[a-zA-Z0-9._-]{1,120}$/.test(host)) throw new ObsError('OBS 主机地址无效', { status: 400 });
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ObsError('OBS 端口无效', { status: 400 });
  const password = typeof obsConfig?.password === 'string' ? obsConfig.password : '';
  return { host, port, password, url: `ws://${host}:${port}` };
}

function describeObsError(err, { phase = 'call', wsUrl = '' } = {}) {
  const raw = String(err?.message || err || '未知错误');
  const code = err?.code ?? null;
  const lower = raw.toLowerCase();
  if (phase === 'connect') {
    if (code === 4009 || /auth/i.test(raw) || lower.includes('authentication')) {
      return new ObsError('OBS WebSocket 认证失败，请检查密码（首选项 → 工具 → WebSocket 服务器设置）。', { code });
    }
    if (code === 4008 || /rpc version/i.test(raw)) {
      return new ObsError('OBS WebSocket 协议版本不兼容，请将 OBS 更新到 28 或更高版本。', { code });
    }
    if (/econnrefused|refused|connect|timeout|timed out|unreachable|socket|closed|reset/i.test(raw)) {
      return new ObsError(`无法连接 OBS WebSocket（${wsUrl || 'ws://127.0.0.1:4455'}）。请确认 OBS 已启动，且已在「工具 → WebSocket 服务器设置」开启服务器并核对端口。`, { code });
    }
    return new ObsError(`连接 OBS 失败：${raw}`, { code });
  }
  if (lower.includes('already exists') || /exists/i.test(raw)) {
    return new ObsError('OBS 中已存在同名来源，请更换一个浏览器源名称后重试。', { status: 409, code });
  }
  if (lower.includes('requested resource was not found') || lower.includes('not found') || code === 600) {
    return new ObsError('OBS 中找不到目标场景或来源，请刷新场景列表后重试。', { status: 404, code });
  }
  if (code === 4009 || /auth/i.test(raw)) {
    return new ObsError('OBS WebSocket 认证失败，请检查密码。', { code });
  }
  if (code === 204 || /not ready|not identified/i.test(raw)) {
    return new ObsError('OBS WebSocket 尚未就绪，请稍后重试。', { code });
  }
  return new ObsError(`OBS 操作失败：${raw}`, { code });
}

async function withObs(obsConfig, fn, { timeoutMs = 8000 } = {}) {
  const norm = normalizeObs(obsConfig);
  const obs = new OBSWebSocket();
  let connected = false;
  let timer = null;
  let timedOut = false;
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        reject(new ObsError('连接 OBS 超时（8 秒）。请确认 OBS 正在运行且 WebSocket 服务器已开启。', { code: 'TIMEOUT' }));
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
    });
    try {
      await Promise.race([
        obs.connect(norm.url, norm.password || undefined, { rpcVersion: 1 }).then(() => { connected = true; }),
        timeout,
      ]);
    } catch (err) {
      if (timedOut) throw err;
      throw describeObsError(err, { phase: 'connect', wsUrl: norm.url });
    }
    try {
      return await fn(obs, norm);
    } catch (err) {
      if (err instanceof ObsError) throw err;
      throw describeObsError(err, { phase: 'call', wsUrl: norm.url });
    }
  } finally {
    if (timer) clearTimeout(timer);
    if (connected) {
      try { await obs.disconnect(); } catch {}
    } else {
      try { obs.disconnect(); } catch {}
    }
  }
}

async function getScenes(obs) {
  let current = null;
  try {
    const cur = await obs.call('GetCurrentProgramScene');
    current = cur?.currentProgramSceneName ?? null;
  } catch {}
  const res = await obs.call('GetSceneList');
  let scenes = Array.isArray(res?.scenes) ? res.scenes.map((s) => s.sceneName).filter(Boolean) : [];
  // OBS 返回顺序为顶层在前；UI 按节目单更直观的顺序展示（如果接口未给 current，则使用字段）
  if (!current && res?.currentProgramSceneName) current = res.currentProgramSceneName;
  return { scenes, currentScene: current || scenes[0] || null };
}

async function testConnection({ obsConfig }) {
  return withObs(obsConfig, async (obs) => {
    const version = await obs.call('GetVersion');
    const { scenes, currentScene } = await getScenes(obs);
    return {
      ok: true,
      obsVersion: version.obsVersion || null,
      obsWebSocketVersion: version.obsWebSocketVersion || null,
      rpcVersion: version.rpcVersion ?? null,
      currentScene,
      scenes,
    };
  });
}

async function addBrowserSource({
  obsConfig,
  url,
  scene: sceneArg = '',
  sourceName: sourceNameArg = '',
  width,
  height,
}) {
  const sceneNameWanted = String(sceneArg || '').trim();
  const inputName = String(sourceNameArg || obsConfig?.sourceName || 'LyricStage 歌词').trim().slice(0, 120);
  if (!inputName) throw new ObsError('浏览器源名称不能为空', { status: 400 });

  return withObs(obsConfig, async (obs) => {
    const version = await obs.call('GetVersion');
    let video = null;
    try { video = await obs.call('GetVideoSettings'); } catch {}
    // 未显式指定宽高时，跟随 OBS 当前画布尺寸（1920×1080、2560×1440、竖屏等都能铺满），
    // 叠加层运行时会把 1920×1080 设计稿等比适配到浏览器源视口。
    const canvasWidth = Number(video?.baseWidth) > 0 ? Number(video.baseWidth) : 1920;
    const canvasHeight = Number(video?.baseHeight) > 0 ? Number(video.baseHeight) : 1080;
    const wantedWidth = width === undefined || width === null || width === '' ? canvasWidth : Number(width);
    const wantedHeight = height === undefined || height === null || height === '' ? canvasHeight : Number(height);
    const safeWidth = Math.max(64, Math.min(7680, Math.round(Number.isFinite(wantedWidth) && wantedWidth > 0 ? wantedWidth : canvasWidth)));
    const safeHeight = Math.max(64, Math.min(4320, Math.round(Number.isFinite(wantedHeight) && wantedHeight > 0 ? wantedHeight : canvasHeight)));
    const { scenes, currentScene } = await getScenes(obs);
    const scene = sceneNameWanted || String(obsConfig?.scene || '').trim() || currentScene;
    if (!scene) throw new ObsError('OBS 中还没有可用的场景，请先新建一个场景。', { status: 400 });
    if (!scenes.includes(scene)) {
      throw new ObsError(`OBS 中找不到场景「${scene}」。当前场景：${scenes.join('、') || '无'}`, { status: 400 });
    }
    if (!url) throw new ObsError('叠加层地址为空', { status: 400 });

    let result;
    try {
      result = await obs.call('CreateInput', {
        sceneName: scene,
        inputName,
        inputKind: 'browser_source',
        inputSettings: {
          url,
          width: safeWidth,
          height: safeHeight,
          shutdown: false,
          restart_when_active: false,
          fps: 60,
          fps_custom: false,
          css: '',
        },
        sceneItemEnabled: true,
      });
    } catch (err) {
      throw describeObsError(err, { phase: 'call' });
    }
    return {
      ok: true,
      scene,
      sourceName: inputName,
      sceneItemId: result?.sceneItemId ?? null,
      inputUuid: result?.inputUuid ?? null,
      url,
      width: safeWidth,
      height: safeHeight,
      canvas: { width: canvasWidth, height: canvasHeight },
      obsVersion: version.obsVersion || null,
    };
  });
}

module.exports = {
  ObsError,
  normalizeObs,
  describeObsError,
  testConnection,
  addBrowserSource,
};
