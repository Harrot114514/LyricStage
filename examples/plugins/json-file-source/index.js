'use strict';

// LyricStage 示例播放源插件：轮询 data/now-playing.json。
// 这是本地受信代码，可执行任意 Node.js 操作；只安装你信任的插件。
const fs = require('node:fs');
const path = require('node:path');

module.exports = {
  setup(api) {
    const nowPlayingFile = path.join(api.dataDir, 'now-playing.json');

    api.registerSource({
      id: 'json-file',
      name: 'JSON 文件桥接',
      description: '读取 data/now-playing.json，适合与脚本、AutoHotkey、Streamer.bot 或自研播放器对接',
      priority: 60,
      async poll() {
        let raw;
        try {
          raw = fs.readFileSync(nowPlayingFile, 'utf8');
        } catch {
          return null; // 文件不存在 → 当前没有来自该源的内容
        }
        let data;
        try {
          data = JSON.parse(raw);
        } catch (err) {
          api.log('warn', `now-playing.json 解析失败：${err.message}`);
          return null;
        }
        if (!data || typeof data !== 'object' || !String(data.title || '').trim()) return null;

        const now = Date.now();
        const status = ['playing', 'paused', 'stopped'].includes(data.status) ? data.status : 'playing';
        const basePosition = Math.max(0, Number(data.positionMs) || 0);
        const updatedAt = Number(data.updatedAt) || now;
        const elapsed = status === 'playing' ? Math.max(0, now - updatedAt) : 0;

        return {
          status,
          positionMs: basePosition + elapsed,
          durationMs: Math.max(0, Number(data.durationMs) || 0),
          track: {
            title: String(data.title).slice(0, 200),
            artist: String(data.artist || '').slice(0, 200),
            album: String(data.album || '').slice(0, 200),
            albumArt: String(data.albumArt || '').slice(0, 2000),
            providerHint: typeof data.providerHint === 'string' ? data.providerHint : null,
          },
        };
      },
    });

    api.log('info', `JSON 文件桥接已就绪，监听 ${nowPlayingFile}`);
  },
};
