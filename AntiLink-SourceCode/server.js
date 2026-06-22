const fs = require('fs');
const path = require('path');
const dotenv = require('dotenv');

function loadEnv() {
  const possiblePaths = [
    path.join(process.cwd(), '.env'),
  ];
  const isPackaged = typeof process.pkg !== 'undefined';
  if (isPackaged) {
    const execDir = path.dirname(process.execPath);
    possiblePaths.push(path.join(execDir, '.env'));
    possiblePaths.push(path.join(path.dirname(execDir), '.env'));
  } else {
    possiblePaths.push(path.join(__dirname, '.env'));
    possiblePaths.push(path.join(path.dirname(__dirname), '.env'));
  }

  let loaded = false;
  for (const p of possiblePaths) {
    if (fs.existsSync(p)) {
      dotenv.config({ path: p });
      console.log(`[System] 成功从路径加载环境配置: ${p}`);
      loaded = true;
      break;
    }
  }
  if (!loaded) {
    dotenv.config();
  }
}
loadEnv();

const http = require('http');
const { WebSocketServer } = require('ws');
const os = require('os');
const crypto = require('crypto');

const network = require('./lib/network');
const rpc = require('./lib/antigravity-rpc');
const FileWatcher = require('./lib/file-watcher');

const PORT = 3000;
const BRAIN_DIR = path.join(os.homedir(), '.gemini', 'antigravity', 'brain');

// 1. 创建 HTTP 静态服务和 API 路由
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const pathname = url.pathname;

  // --- API 路由 ---
  
  // 上传媒体文件到 Antigravity Language Server Artifacts
  if (pathname === '/api/upload' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
    });
    req.on('end', async () => {
      try {
        const data = JSON.parse(body);
        if (!data.base64 || !data.mimeType || !data.filename) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          return res.end(JSON.stringify({ error: '参数缺失 (filename, mimeType, base64)' }));
        }

        const response = await rpc.saveMediaAsArtifact({
          mimeType: data.mimeType,
          description: data.filename,
          inlineData: data.base64
        });

        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ uri: response.uri }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  // 获取媒体文件内容 (局域网直连预览/下载接口)
  if (pathname === '/api/media' && req.method === 'GET') {
    const fileUri = url.searchParams.get('uri');
    if (!fileUri) {
      res.writeHead(400);
      return res.end('参数 uri 缺失');
    }

    let targetPath = fileUri;
    if (targetPath.startsWith('file:///')) {
      targetPath = decodeURIComponent(targetPath.slice(8));
    }
    
    if (fs.existsSync(targetPath)) {
      const ext = path.extname(targetPath).toLowerCase();
      const mimeTypes = {
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.gif': 'image/gif',
        '.svg': 'image/svg+xml',
        '.pdf': 'application/pdf',
        '.mp4': 'video/mp4',
        '.webm': 'video/webm'
      };
      const contentType = mimeTypes[ext] || 'application/octet-stream';
      
      res.writeHead(200, { 
        'Content-Type': contentType,
        'Access-Control-Allow-Origin': '*'
      });
      fs.createReadStream(targetPath).pipe(res);
    } else {
      res.writeHead(404);
      res.end('文件不存在');
    }
    return;
  }
  
  // 获取所有会话列表
  if (pathname === '/api/conversations') {
    try {
      if (!fs.existsSync(BRAIN_DIR)) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify([]));
      }
      
      const dirs = fs.readdirSync(BRAIN_DIR);
      const convos = [];
      
      for (const name of dirs) {
        const fullPath = path.join(BRAIN_DIR, name);
        const stat = fs.statSync(fullPath);
        if (stat.isDirectory()) {
          // 读取最新修改时间
          let mtime = stat.mtime;
          let lastMessage = '';
          let status = 'IDLE'; // IDLE, AWAITING_APPROVAL, RUNNING
          let topic = '新会话';
          let projectName = '未知项目';
          
          // 1. 调用 gRPC 接口尝试获取项目绝对路径
          try {
            const meta = await rpc.getConversationMetadata(name);
            if (meta?.metadata?.workspaces && meta.metadata.workspaces.length > 0) {
              const uri = meta.metadata.workspaces[0].workspaceFolderAbsoluteUri;
              if (uri) {
                const decoded = decodeURIComponent(uri);
                const parts = decoded.split(/[\\/]/).filter(p => p !== '');
                if (parts.length > 0) {
                  projectName = parts[parts.length - 1];
                }
              }
            }
          } catch (e) {
            // gRPC 失败或不可用时忽略，稍后尝试从日志做启发式提取
          }

          const transcriptPath = path.join(fullPath, '.system_generated', 'logs', 'transcript.jsonl');
          if (fs.existsSync(transcriptPath)) {
            const transcriptStat = fs.statSync(transcriptPath);
            mtime = transcriptStat.mtime;
            
            const logContent = fs.readFileSync(transcriptPath, 'utf8');
            const lines = logContent.split('\n').filter(l => l.trim() !== '');
            
            // 2. 启发式提取项目名称 (如果 gRPC 接口没返回)
            if (projectName === '未知项目') {
              const pathMatch = /"DirectoryPath":"\\"([^"]+)\\""/.exec(logContent) || /"TargetFile":"\\"([^"]+)\\""/.exec(logContent) || /"SearchPath":"\\"([^"]+)\\""/.exec(logContent);
              if (pathMatch) {
                const p = pathMatch[1].replace(/\\\\/g, '\\');
                const parts = p.split(/[\\/]/).filter(x => x);
                if (parts.length > 0) {
                  projectName = parts[parts.length - 1];
                }
              }
            }

            // 3. 从第一行 USER_INPUT 提取会话的主题
            for (const line of lines) {
              if (!line.trim()) continue;
              try {
                const obj = JSON.parse(line);
                if (obj.type === 'USER_INPUT' && obj.content) {
                  let text = obj.content;
                  const requestMatch = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/.exec(text);
                  if (requestMatch) {
                    text = requestMatch[1].trim();
                  }
                  text = text.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
                  if (text.length > 40) {
                    topic = text.slice(0, 40) + '...';
                  } else {
                    topic = text || '新会话';
                  }
                  break;
                }
              } catch (e) {}
            }

            // 读取最后几行以获取最新消息
            if (lines.length > 0) {
              try {
                const lastObj = JSON.parse(lines[lines.length - 1]);
                if (lastObj.content) {
                  lastMessage = lastObj.content.slice(0, 100);
                } else if (lastObj.tool_calls) {
                  lastMessage = `调用工具: ${lastObj.tool_calls[0].name}`;
                }
              } catch (e) {}
            }
          }
          
          convos.push({
            id: name,
            projectName: projectName,
            topic: topic,
            mtime: mtime,
            lastMessage: lastMessage,
            status: status
          });
        }
      }
      
      // 按最后修改时间倒序排序
      convos.sort((a, b) => new Date(b.mtime) - new Date(a.mtime));
      
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(convos));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  // 获取会话的完整轨迹 (从 gRPC 获取最新的状态)
  if (pathname.startsWith('/api/conversation/') && pathname.endsWith('/trajectory')) {
    const convoId = pathname.split('/')[3];
    try {
      const data = await rpc.getTrajectory(convoId);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(data));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  // 获取当前的 RPC 连接状态
  if (pathname === '/api/active-port-details') {
    try {
      const creds = await rpc.refreshCredentials();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(creds));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  // 获取所有可用模型及配额/额度信息
  if (pathname === '/api/models' && req.method === 'GET') {
    try {
      const modelsData = await rpc.makeRpcRequest('/exa.language_server_pb.LanguageServerService/GetAvailableModels', {});
      const quotaData = await rpc.makeRpcRequest('/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary', {});
      
      const response = modelsData.response || {};
      const configs = response.models || {};
      const agentModelSorts = response.agentModelSorts || [];
      const recommendedModelIds = (agentModelSorts.length > 0 && agentModelSorts[0].groups && agentModelSorts[0].groups.length > 0)
        ? (agentModelSorts[0].groups[0].modelIds || [])
        : [];
      
      const quotaGroups = quotaData.response?.groups || [];
      
      // 解析配额组用于快速和详细查找
      let geminiQuota = { weekly: null, fiveHour: null };
      let thirdPartyQuota = { weekly: null, fiveHour: null };
      
      quotaGroups.forEach(g => {
        const buckets = g.buckets || [];
        const weeklyBucket = buckets.find(b => b.window === 'weekly');
        const fiveHourBucket = buckets.find(b => b.window === '5h' || b.window === 'five_hour');
        
        const quotaObj = {
          weekly: weeklyBucket ? {
            remainingFraction: weeklyBucket.remainingFraction,
            resetTime: weeklyBucket.resetTime,
            description: weeklyBucket.description
          } : null,
          fiveHour: fiveHourBucket ? {
            remainingFraction: fiveHourBucket.remainingFraction,
            resetTime: fiveHourBucket.resetTime,
            description: fiveHourBucket.description,
            disabled: !!fiveHourBucket.disabled
          } : null
        };
        
        if (g.displayName && g.displayName.includes('Gemini')) {
          geminiQuota = quotaObj;
        } else {
          thirdPartyQuota = quotaObj;
        }
      });
      
      // 组装模型列表
      const models = recommendedModelIds.map(id => {
        const m = configs[id];
        if (!m) return null;
        
        const isGoogle = m.modelProvider === 'MODEL_PROVIDER_GOOGLE';
        const qGroup = isGoogle ? geminiQuota : thirdPartyQuota;
        
        const weeklyFraction = qGroup.weekly ? qGroup.weekly.remainingFraction : 1.0;
        const fiveHourFraction = (qGroup.fiveHour && !qGroup.fiveHour.disabled) ? qGroup.fiveHour.remainingFraction : 1.0;
        
        const isHitLimit = weeklyFraction <= 0 || (qGroup.fiveHour && !qGroup.fiveHour.disabled && fiveHourFraction <= 0);
        
        let quotaText = '额度充足';
        const pct = Math.round(weeklyFraction * 100);
        if (isGoogle) {
          quotaText = `额度剩余 ${pct}%`;
        } else {
          quotaText = weeklyFraction <= 0 ? '额度已达上限' : `额度剩余 ${pct}%`;
        }
        
        return {
          id: id,
          displayName: m.displayName || id,
          modelEnum: m.model,
          provider: m.modelProvider,
          quotaText: quotaText,
          quotaFraction: weeklyFraction,
          isHitLimit: isHitLimit,
          fiveHourLimit: qGroup.fiveHour,
          weeklyLimit: qGroup.weekly
        };
      }).filter(Boolean);
      
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ models, rawQuotas: quotaGroups }));
    } catch (err) {
      console.error('[API] 获取模型列表与额度失败:', err.message);
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  // 获取所有项目列表及默认路径提示
  if (pathname === '/api/projects' && req.method === 'GET') {
    try {
      if (!fs.existsSync(BRAIN_DIR)) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify({ projects: [], defaultParentPath: path.join(os.homedir(), 'Desktop') }));
      }
      
      const dirs = fs.readdirSync(BRAIN_DIR);
      const projectMap = new Map();
      
      // 并行拉取元数据
      const promises = dirs.map(async (name) => {
        const fullPath = path.join(BRAIN_DIR, name);
        const stat = fs.statSync(fullPath);
        if (!stat.isDirectory()) return;
        
        try {
          const meta = await rpc.getConversationMetadata(name);
          if (meta?.metadata?.workspaces && meta.metadata.workspaces.length > 0) {
            const uri = meta.metadata.workspaces[0].workspaceFolderAbsoluteUri;
            if (uri) {
              const decoded = decodeURIComponent(uri);
              let localPath = decoded;
              if (localPath.startsWith('file:///')) {
                localPath = localPath.slice(8);
              }
              // 根据系统规范化路径
              if (process.platform === 'win32') {
                localPath = localPath.replace(/\//g, '\\');
              } else {
                if (!localPath.startsWith('/')) {
                  localPath = '/' + localPath;
                }
              }
              localPath = path.normalize(localPath);
              
              const parts = localPath.split(path.sep).filter(p => p !== '');
              const projectName = parts.length > 0 ? parts[parts.length - 1] : 'unknown';
              projectMap.set(localPath, { name: projectName, path: localPath, uri });
            }
          }
        } catch (e) {
          // 忽略单次获取失败
        }
      });
      
      await Promise.all(promises);
      
      const projects = Array.from(projectMap.values());
      
      // 推断默认父目录路径
      let defaultParentPath = path.join(os.homedir(), 'Desktop');
      if (projects.length > 0) {
        defaultParentPath = path.dirname(projects[0].path);
      } else {
        // Windows 平台默认 fallback
        if (process.platform === 'win32') {
          defaultParentPath = 'a:\\Desktop';
        }
      }
      
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ projects, defaultParentPath }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  // 启动指定已有项目的新会话
  if (pathname === '/api/conversations/new' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', async () => {
      try {
        const data = JSON.parse(body);
        const workspaceUri = data.workspaceUri;
        const model = data.model || 'inherit';
        
        if (!workspaceUri) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          return res.end(JSON.stringify({ error: '参数 workspaceUri 缺失' }));
        }
        
        const cascadeId = crypto.randomUUID();
        
        console.log(`[API] 启动新会话: ID=${cascadeId}, workspace=${workspaceUri}, model=${model}`);
        await rpc.startConversation(cascadeId, workspaceUri, model);
        
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: true, cascadeId }));
      } catch (err) {
        console.error('[API] 启动新会话失败:', err.message);
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  // 创建物理路径文件夹并启动新会话
  if (pathname === '/api/projects/new' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', async () => {
      try {
        const data = JSON.parse(body);
        let projectPath = data.projectPath;
        const model = data.model || 'inherit';
        
        if (!projectPath) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          return res.end(JSON.stringify({ error: '参数 projectPath 缺失' }));
        }
        
        // 规范化与物理创建文件夹
        projectPath = path.resolve(projectPath);
        if (!fs.existsSync(projectPath)) {
          console.log(`[API] 正在物理创建文件夹: ${projectPath}`);
          fs.mkdirSync(projectPath, { recursive: true });
        }
        
        // 转换为 URI 格式
        let normalizedPath = projectPath.replace(/\\/g, '/');
        if (!normalizedPath.startsWith('/')) {
          normalizedPath = '/' + normalizedPath;
        }
        const workspaceUri = 'file://' + normalizedPath;
        
        const cascadeId = crypto.randomUUID();
        
        console.log(`[API] 创建物理工程并启动会话: ID=${cascadeId}, path=${projectPath}, URI=${workspaceUri}, model=${model}`);
        await rpc.startConversation(cascadeId, workspaceUri, model);
        
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: true, cascadeId }));
      } catch (err) {
        console.error('[API] 创建新工程失败:', err.message);
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  // --- 静态文件托管 ---
  let filePath;
  const isPackaged = typeof process.pkg !== 'undefined';
  const isQrCode = pathname === '/qrcode.png' || pathname === '/qrcode_stable.png';
  
  if (isPackaged && isQrCode) {
    filePath = path.join(path.dirname(process.execPath), pathname.slice(1));
  } else {
    filePath = path.join(__dirname, 'public', pathname === '/' ? 'index.html' : pathname);
  }

  // 防止路径穿越攻击
  const allowedPrefix = isPackaged && isQrCode
    ? path.dirname(process.execPath)
    : path.join(__dirname, 'public');

  if (!filePath.startsWith(allowedPrefix)) {
    res.writeHead(403);
    return res.end('Access Denied');
  }

  const ext = path.extname(filePath);
  const mimeTypes = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.gif': 'image/gif',
    '.svg': 'image/svg+xml'
  };

  fs.readFile(filePath, (err, content) => {
    if (err) {
      if (err.code === 'ENOENT') {
        res.writeHead(404);
        res.end('页面未找到 (404)');
      } else {
        res.writeHead(500);
        res.end(`服务器错误: ${err.code}`);
      }
      return;
    }
    res.writeHead(200, { 'Content-Type': mimeTypes[ext] || 'text/plain; charset=utf-8' });
    res.end(content);
  });
});

// 2. 初始化 WebSocket 服务
const wss = new WebSocketServer({ server });

// 存储客户端的订阅关系 (convoId -> Set of ws)
const subscriptions = new Map();

wss.on('connection', (ws) => {
  console.log('[WebSocket] 手机端已连接');
  
  let subscribedConvoId = null;

  ws.on('message', async (message) => {
    try {
      const msg = JSON.parse(message);
      
      // 客户端发起订阅
      if (msg.type === 'subscribe') {
        subscribedConvoId = msg.convoId;
        if (!subscriptions.has(subscribedConvoId)) {
          subscriptions.set(subscribedConvoId, new Set());
        }
        subscriptions.get(subscribedConvoId).add(ws);
        console.log(`[WebSocket] 客户端订阅了会话: ${subscribedConvoId}`);
        
        // 订阅成功后，立即把最新的轨迹推一次
        try {
          const data = await rpc.getTrajectory(subscribedConvoId);
          ws.send(JSON.stringify({ type: 'trajectory', data }));
        } catch (e) {
          console.error(`[WebSocket] 首次推送轨迹失败: ${e.message}`);
        }
      }

      // 客户端取消订阅
      if (msg.type === 'unsubscribe') {
        if (subscribedConvoId && subscriptions.has(subscribedConvoId)) {
          subscriptions.get(subscribedConvoId).delete(ws);
        }
        console.log(`[WebSocket] 客户端取消订阅会话: ${subscribedConvoId}`);
        subscribedConvoId = null;
      }

      // 统一的远程审批指令 (支持所有操作类型如 runCommand, filePermission)
      if (msg.type === 'approve-step') {
        const { convoId, trajectoryId, stepIndex, confirm } = msg;
        console.log(`[WebSocket] 收到审批反馈: 会话=${convoId}, 步骤=${stepIndex}, 确认=${confirm}`);
        try {
          await rpc.handleApproval(convoId, trajectoryId, stepIndex, confirm);
          ws.send(JSON.stringify({ type: 'approval-response', status: 'success', stepIndex }));
        } catch (err) {
          console.error(`[WebSocket] 审批失败: ${err.message}`);
          ws.send(JSON.stringify({ type: 'approval-response', status: 'error', error: err.message, stepIndex }));
        }
      }

      // 远程发送新指令到 AI 会话
      if (msg.type === 'send-chat-message') {
        const { convoId, text, media, model } = msg;
        console.log(`[WebSocket] 收到新指令: 会话=${convoId}, 内容="${text.slice(0, 20)}...", 附件数=${(media || []).length}, 使用模型=${model || '默认'}`);
        try {
          await rpc.sendUserCascadeMessage(convoId, text, media || [], model || null);
          ws.send(JSON.stringify({ type: 'send-message-response', status: 'success' }));
        } catch (err) {
          console.error(`[WebSocket] 发送消息失败: ${err.message}`);
          ws.send(JSON.stringify({ type: 'send-message-response', status: 'error', error: err.message }));
        }
      }
    } catch (err) {
      console.error('[WebSocket] 处理消息出错:', err.message);
    }
  });

  ws.on('close', () => {
    console.log('[WebSocket] 手机端连接断开');
    if (subscribedConvoId && subscriptions.has(subscribedConvoId)) {
      subscriptions.get(subscribedConvoId).delete(ws);
    }
  });
});

// 广播函数：发送增量更新给订阅了该会话的所有客户端
function broadcastUpdate(convoId, entries) {
  const clients = subscriptions.get(convoId);
  if (clients && clients.size > 0) {
    const data = JSON.stringify({ type: 'transcript-update', convoId, entries });
    for (const client of clients) {
      if (client.readyState === 1) { // 1 = OPEN
        client.send(data);
      }
    }
  }
}

// 3. 启动文件监控器
const watcher = new FileWatcher();
watcher.start();



watcher.on('transcript-update', ({ convoId, entries }) => {
  // 广播日志项给订阅者
  broadcastUpdate(convoId, entries);
  
  // 向所有在线客户端广播更新事件，保持全局数据同步与审批提示
  wss.clients.forEach(client => {
    if (client.readyState === 1) { // 1 = OPEN
      client.send(JSON.stringify({ type: 'conversations-updated', convoId }));
    }
  });
  
  // 检查是否有待审批的步骤
  const pendingApprovals = entries.filter(e => e.type === 'PLANNER_RESPONSE' && e.tool_calls);
  // 注意：因为是增量读取，日志里有工具调用时说明有新发起的请求，直接通过轨迹 API 拉取最新状态
  if (pendingApprovals.length > 0) {
    const clients = subscriptions.get(convoId);
    if (clients) {
      rpc.getTrajectory(convoId).then(data => {
        const dataMsg = JSON.stringify({ type: 'trajectory', data });
        for (const client of clients) {
          client.send(dataMsg);
        }
      }).catch(e => console.error('[Watcher] 推送最新轨迹失败:', e.message));
    }
  }
});

watcher.on('file-added', ({ convoId }) => {
  // 广播有新会话创建
  wss.clients.forEach(client => {
    if (client.readyState === 1) {
      client.send(JSON.stringify({ type: 'new-conversation', convoId }));
    }
  });
});

// 4. 启动服务
const DISABLE_WEB_SERVER = process.env.DISABLE_WEB_SERVER === 'true';

if (!DISABLE_WEB_SERVER) {
  server.listen(PORT, '0.0.0.0', async () => {
    const localIP = network.getLocalIP();
    const url = `http://${localIP}:${PORT}`;
    
    console.log('\n=========================================');
    console.log('🛡️   AntiLink 局域网控制服务已成功启动！');
    console.log('=========================================');
    
    network.printQRCode(url);
    
    // 启动时尝试预热获取一次凭证，以确认能够连通 Antigravity
    try {
      const creds = await rpc.refreshCredentials();
      console.log(`[System] 已成功握手 Antigravity 语言服务 (调试端口: ${creds.port})`);
    } catch (err) {
      console.warn(`[System] 警告：未能在此电脑发现活动的 Antigravity 语言服务。请确保在 IDE 中打开了项目并启用了 AI 助手。`);
    }
  });
} else {
  console.log('\n=========================================');
  console.log('🛡️   AntiLink Discord Bot 桥接服务启动成功！');
  console.log('⚠️   Web 局域网端已被配置为 [禁用]，将不占用 3000 端口。');
  console.log('=========================================');
  
  // 仅在后台预热连接验证
  rpc.refreshCredentials().then(creds => {
    console.log(`[System] 已成功握手 Antigravity 语言服务 (调试端口: ${creds.port})`);
  }).catch(err => {
    console.warn(`[System] 警告：未能在此电脑发现活动的 Antigravity 语言服务。`);
  });
}
