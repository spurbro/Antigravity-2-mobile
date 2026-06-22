const chokidar = require('chokidar');
const fs = require('fs');
const path = require('path');
const EventEmitter = require('events');
const os = require('os');

const BRAIN_DIR = path.join(os.homedir(), '.gemini', 'antigravity', 'brain');

class FileWatcher extends EventEmitter {
  constructor() {
    super();
    this.sizes = new Map();
    this.watcher = null;
  }

  /**
   * 启动监控
   */
  start() {
    console.log(`[Watcher] 开始监控根目录: ${BRAIN_DIR}`);

    this.watcher = chokidar.watch(BRAIN_DIR, {
      persistent: true,
      usePolling: false, // 优先使用原生 OS 事件进行高效监听
      depth: 4, // 限制递归深度以提升性能 (brain/{convoId}/.system_generated/logs/transcript.jsonl 为 4 层)
      awaitWriteFinish: {
        stabilityThreshold: 100, // 等待文件写入稳定 100ms
        pollInterval: 50
      }
    });

    const isTranscriptFile = (filePath) => {
      const normalized = filePath.replace(/\\/g, '/');
      return normalized.endsWith('/.system_generated/logs/transcript.jsonl');
    };

    this.watcher.on('add', (filePath) => {
      if (!isTranscriptFile(filePath)) return;
      try {
        const size = fs.statSync(filePath).size;
        this.sizes.set(filePath, size);
        const convoId = this.getConvoId(filePath);
        console.log(`[Watcher] 发现对话日志: ${convoId} (${size} 字节)`);
        this.emit('file-added', { convoId, filePath });
      } catch (err) {
        console.error(`[Watcher] 获取新增文件状态失败: ${filePath}`, err);
      }
    });

    this.watcher.on('change', (filePath, stats) => {
      if (!isTranscriptFile(filePath)) return;
      const prevSize = this.sizes.get(filePath) || 0;
      const newSize = stats ? stats.size : fs.statSync(filePath).size;
      
      if (newSize > prevSize) {
        // 仅读取新增增量部分 (tail)
        const stream = fs.createReadStream(filePath, {
          start: prevSize,
          end: newSize - 1,
          encoding: 'utf8'
        });
        
        let data = '';
        stream.on('data', chunk => data += chunk);
        stream.on('end', () => {
          this.sizes.set(filePath, newSize);
          const convoId = this.getConvoId(filePath);
          
          // 解析新增行
          const lines = data.split('\n').filter(l => l.trim() !== '');
          const entries = [];
          for (const line of lines) {
            try {
              entries.push(JSON.parse(line));
            } catch (e) {
              // 忽略解析错误（可能为不完整行）
            }
          }
          if (entries.length > 0) {
            console.log(`[Watcher] 对话 ${convoId} 新增 ${entries.length} 条记录`);
            this.emit('transcript-update', { convoId, entries });
          }
        });
      } else if (newSize < prevSize) {
        // 文件被截断或重置了
        console.log(`[Watcher] 对话 ${this.getConvoId(filePath)} 的日志已被重置`);
        this.sizes.set(filePath, newSize);
      }
    });

    this.watcher.on('unlink', (filePath) => {
      if (!isTranscriptFile(filePath)) return;
      const convoId = this.getConvoId(filePath);
      console.log(`[Watcher] 对话日志被删除: ${convoId}`);
      this.sizes.delete(filePath);
      this.emit('file-removed', { convoId });
    });
  }

  /**
   * 从文件路径提取对话 ID (即 brain 下的第一级子目录名)
   */
  getConvoId(filePath) {
    const normalized = filePath.replace(/\\/g, '/');
    const parts = normalized.split('/');
    // 结构：.../brain/{convoId}/.system_generated/logs/transcript.jsonl
    return parts[parts.length - 4];
  }

  /**
   * 关闭监控器
   */
  close() {
    if (this.watcher) {
      this.watcher.close();
      console.log('[Watcher] 监控器已关闭');
    }
  }
}

module.exports = FileWatcher;

