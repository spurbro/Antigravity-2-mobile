const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');

// 创建忽略自签名证书错误的 HTTPS Agent
const agent = new https.Agent({
  rejectUnauthorized: false
});

function getLogPath() {
  const home = os.homedir();
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    return path.join(appData, 'antigravity', 'logs', 'language_server.log');
  } else if (process.platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'antigravity', 'logs', 'language_server.log');
  } else {
    return path.join(home, '.config', 'antigravity', 'logs', 'language_server.log');
  }
}
const LOG_PATH = getLogPath();

let cachedPort = null;
let cachedCsrfToken = null;

/**
 * 递归或增量解析日志，寻找最近启动的 HTTPS 端口
 */
function findActivePort() {
  if (!fs.existsSync(LOG_PATH)) {
    throw new Error(`找不到 Antigravity 日志文件: ${LOG_PATH}，请确保 Antigravity 已启动`);
  }

  const content = fs.readFileSync(LOG_PATH, 'utf8');
  const lines = content.split('\n');
  const PORT_PATTERN = /listening on \w+ port at (\d+) for HTTPS\b/i;

  for (let i = lines.length - 1; i >= 0; i--) {
    const match = PORT_PATTERN.exec(lines[i]);
    if (match) {
      const port = parseInt(match[1], 10);
      return port;
    }
  }

  throw new Error('在日志中未找到处于活动状态的 HTTPS (gRPC) 端口');
}

/**
 * 请求 HTTPS 主页，抓取动态生成的 CSRF 令牌
 */
function fetchCsrfToken(port) {
  return new Promise((resolve, reject) => {
    https.get(`https://127.0.0.1:${port}/`, { agent }, (res) => {
      let body = '';
      res.on('data', chunk => body += chunk);
      res.on('end', () => {
        const match = /"csrfToken":"([^"]+)"/.exec(body);
        if (match) {
          resolve(match[1]);
        } else {
          reject(new Error('未在 HTML 主页中提取到 CSRF 令牌'));
        }
      });
    }).on('error', (err) => {
      reject(new Error(`无法连接到 Antigravity 语言服务 (端口: ${port}): ${err.message}`));
    });
  });
}

/**
 * 确保端口和 CSRF 令牌是最新的
 */
async function refreshCredentials(force = false) {
  if (!cachedPort || force) {
    try {
      cachedPort = findActivePort();
      console.log(`[RPC] 自动定位到 Antigravity 端口: ${cachedPort}`);
    } catch (err) {
      console.error(`[RPC] 获取端口失败: ${err.message}`);
      throw err;
    }
  }

  if (!cachedCsrfToken || force) {
    try {
      cachedCsrfToken = await fetchCsrfToken(cachedPort);
      console.log(`[RPC] 成功抓取 CSRF 令牌: ${cachedCsrfToken.slice(0, 8)}...`);
    } catch (err) {
      if (!force) {
        console.warn(`[RPC] 使用缓存端口 ${cachedPort} 获取 Token 失败，正在尝试强制重新读取日志...`);
        return refreshCredentials(true);
      }
      console.error(`[RPC] 获取 CSRF 令牌失败: ${err.message}`);
      throw err;
    }
  }

  return { port: cachedPort, csrfToken: cachedCsrfToken };
}

/**
 * 通用 Connect RPC 发送器
 */
function makeRpcRequest(path, payload, attempt = 1) {
  return new Promise(async (resolve, reject) => {
    let creds;
    try {
      creds = await refreshCredentials(attempt > 1);
    } catch (err) {
      return reject(err);
    }

    const postData = JSON.stringify(payload);
    const options = {
      hostname: '127.0.0.1',
      port: creds.port,
      path: path,
      method: 'POST',
      agent: agent,
      headers: {
        'Content-Type': 'application/json',
        'x-codeium-csrf-token': creds.csrfToken,
        'Content-Length': Buffer.byteLength(postData)
      }
    };

    const req = https.request(options, (res) => {
      let body = '';
      res.on('data', chunk => body += chunk);
      res.on('end', () => {
        if (res.statusCode === 200) {
          try {
            resolve(JSON.parse(body));
          } catch (e) {
            resolve(body);
          }
        } else if (res.statusCode === 403 && attempt === 1) {
          // Token 过期，尝试强制刷新重试一次
          console.warn('[RPC] 权限失效 (403)，尝试重新刷新证书和 Token 并重试...');
          resolve(makeRpcRequest(path, payload, attempt + 1));
        } else {
          reject(new Error(`RPC 返回错误状态码 ${res.statusCode}: ${body}`));
        }
      });
    });

    req.on('error', (err) => {
      if (attempt === 1) {
        console.warn('[RPC] 连接异常，尝试重新发现端口并重试...');
        resolve(makeRpcRequest(path, payload, attempt + 1));
      } else {
        reject(err);
      }
    });

    req.write(postData);
    req.end();
  });
}

/**
 * 获取指定对话的完整轨迹数据
 */
async function getTrajectory(cascadeId) {
  return makeRpcRequest('/exa.language_server_pb.LanguageServerService/GetCascadeTrajectory', {
    cascadeId: cascadeId,
    trajectoryVerbosity: 1
  });
}

/**
 * 远程远程决策审批 (允许 / 拒绝)
 */
async function handleUserInteraction(cascadeId, trajectoryId, stepIndex, interactionCase, interactionValue) {
  const payload = {
    cascadeId: cascadeId,
    interaction: {
      trajectoryId: trajectoryId,
      stepIndex: stepIndex,
      interaction: {
        case: interactionCase, // 例如 "runCommand", "filePermission", "browserAction"
        value: interactionValue
      }
    }
  };

  return makeRpcRequest('/exa.language_server_pb.LanguageServerService/HandleCascadeUserInteraction', payload);
}

/**
 * 快速批准命令执行
 */
async function approveCommand(cascadeId, trajectoryId, stepIndex, commandLine) {
  return handleUserInteraction(
    cascadeId,
    trajectoryId,
    stepIndex,
    'runCommand',
    {
      confirm: true,
      proposedCommandLine: commandLine,
      submittedCommandLine: commandLine
    }
  );
}

/**
 * 快速拒绝命令执行
 */
async function rejectCommand(cascadeId, trajectoryId, stepIndex, commandLine) {
  return handleUserInteraction(
    cascadeId,
    trajectoryId,
    stepIndex,
    'runCommand',
    {
      confirm: false,
      proposedCommandLine: commandLine,
      submittedCommandLine: commandLine
    }
  );
}

/**
 * 快速批准文件访问权限
 */
async function approveFilePermission(cascadeId, trajectoryId, stepIndex, absolutePathUri, allow = true) {
  return handleUserInteraction(
    cascadeId,
    trajectoryId,
    stepIndex,
    'filePermission',
    {
      allow: allow,
      scope: 1, // 1 表示 Allow Once
      absolutePathUri: absolutePathUri
    }
  );
}

/**
 * 获取会话元数据 (包括 workspace 绝对路径等)
 */
async function getConversationMetadata(conversationId) {
  return makeRpcRequest('/exa.language_server_pb.LanguageServerService/GetConversationMetadata', {
    conversationId: conversationId
  });
}

/**
 * 向当前会话发送用户指令 (自动附带正确的 model 字段)
 */
async function sendUserCascadeMessage(cascadeId, text, media = [], selectedModel = null) {
  const traj = await getTrajectory(cascadeId);
  let planModel = selectedModel;
  let requestedModel = selectedModel ? { model: selectedModel } : null;

  if (!planModel) {
    const executorMetadatas = traj?.trajectory?.executorMetadatas || [];
    if (executorMetadatas.length > 0) {
      const lastExecutor = executorMetadatas[executorMetadatas.length - 1];
      if (lastExecutor?.cascadeConfig?.plannerConfig) {
        planModel = lastExecutor.cascadeConfig.plannerConfig.planModel;
        requestedModel = lastExecutor.cascadeConfig.plannerConfig.requestedModel;
      }
    }

    if (!planModel && traj?.trajectory?.generatorMetadata) {
      for (const meta of Object.values(traj.trajectory.generatorMetadata)) {
        if (meta?.plannerConfig) {
          planModel = meta.plannerConfig.planModel;
          requestedModel = meta.plannerConfig.requestedModel;
          break;
        }
      }
    }
  }

  if (!planModel) {
    planModel = 'MODEL_PLACEHOLDER_M132';
    requestedModel = { model: 'MODEL_PLACEHOLDER_M132' };
  }

  const payload = {
    cascadeId: cascadeId,
    items: [
      {
        text: text
      }
    ],
    media: media,
    cascadeConfig: {
      plannerConfig: {
        planModel: planModel,
        requestedModel: requestedModel
      }
    }
  };

  return makeRpcRequest('/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage', payload);
}

/**
 * 将媒体文件保存为 Language Server Artifact
 */
async function saveMediaAsArtifact(media) {
  return makeRpcRequest('/exa.language_server_pb.LanguageServerService/SaveMediaAsArtifact', { media });
}

/**
 * 统一的步骤审批处理函数 (智能适应 runCommand, filePermission 等场景)
 */
async function handleApproval(cascadeId, trajectoryId, stepIndex, confirm) {
  const trajData = await getTrajectory(cascadeId);
  const steps = trajData?.trajectory?.steps || [];
  const step = steps[stepIndex];
  if (!step) {
    throw new Error(`找不到步骤 ${stepIndex}`);
  }

  let interactionCase = 'runCommand';
  let interactionValue = {};

  const reqInt = step.requestedInteraction;
  if (reqInt) {
    if (reqInt.permission) {
      interactionCase = 'permission';
      interactionValue = {
        allow: confirm,
        scope: 1 // ALLOW_ONCE
      };
    } else if (reqInt.runCommand) {
      interactionCase = 'runCommand';
      const val = reqInt.runCommand || {};
      const cmd = val.proposedCommandLine || '';
      interactionValue = {
        confirm: confirm,
        proposedCommandLine: cmd,
        submittedCommandLine: cmd
      };
    } else if (reqInt.filePermission) {
      interactionCase = 'filePermission';
      const val = reqInt.filePermission || {};
      interactionValue = {
        allow: confirm,
        scope: 1,
        absolutePathUri: val.absolutePathUri
      };
    } else if (reqInt.interaction) {
      // 兼容非扁平的原始格式
      interactionCase = reqInt.interaction.case;
      const val = reqInt.interaction.value || {};
      if (interactionCase === 'permission') {
        interactionValue = {
          allow: confirm,
          scope: 1
        };
      } else if (interactionCase === 'runCommand') {
        const cmd = val.proposedCommandLine || '';
        interactionValue = {
          confirm: confirm,
          proposedCommandLine: cmd,
          submittedCommandLine: cmd
        };
      } else if (interactionCase === 'filePermission') {
        interactionValue = {
          allow: confirm,
          scope: 1,
          absolutePathUri: val.absolutePathUri
        };
      }
    }
  } else {
    // 降级处理
    let cmdLine = '';
    if (step.plannerResponse && step.plannerResponse.toolCalls) {
      const toolCall = step.plannerResponse.toolCalls[0];
      if (toolCall) {
        try {
          const args = JSON.parse(toolCall.argumentsJson);
          cmdLine = args.CommandLine || '';
        } catch (e) {}
      }
    }
    interactionValue = {
      confirm: confirm,
      proposedCommandLine: cmdLine,
      submittedCommandLine: cmdLine
    };
  }

  return handleUserInteraction(cascadeId, trajectoryId, stepIndex, interactionCase, interactionValue);
}

/**
 * 启动一个全新的 AI 会话，支持指定模型或继承最近的模型
 */
async function startConversation(cascadeId, workspaceUri, modelChoice = 'inherit') {
  let modelStr = 'MODEL_PLACEHOLDER_M20'; // 默认深度版 Gemini Pro
  
  if (modelChoice === 'MODEL_PLACEHOLDER_M132' || modelChoice === 'MODEL_PLACEHOLDER_M20') {
    modelStr = modelChoice;
  } else {
    // 继承最近会话模型
    try {
      const BRAIN_DIR = path.join(require('os').homedir(), '.gemini', 'antigravity', 'brain');
      if (fs.existsSync(BRAIN_DIR)) {
        const dirs = fs.readdirSync(BRAIN_DIR);
        if (dirs.length > 0) {
          const sorted = dirs.map(name => {
            const p = path.join(BRAIN_DIR, name);
            return { name, mtime: fs.statSync(p).mtime };
          }).sort((a, b) => b.mtime - a.mtime);
          
          const latestConvoId = sorted[0].name;
          const trajData = await getTrajectory(latestConvoId);
          if (trajData?.trajectory?.generatorMetadata) {
            for (const meta of Object.values(trajData.trajectory.generatorMetadata)) {
              if (meta?.plannerConfig?.planModel) {
                modelStr = meta.plannerConfig.planModel;
                break;
              }
            }
          }
        }
      }
    } catch (e) {
      console.warn('[RPC] 自动继承最新会话模型失败，使用默认模型:', e.message);
    }
  }

  const payload = {
    source: 1,
    cascadeId: cascadeId,
    workspaceUris: [workspaceUri],
    overrideWorkspaceUris: [workspaceUri],
    requestedModel: modelStr
  };

  return makeRpcRequest('/exa.language_server_pb.LanguageServerService/StartCascade', payload);
}

module.exports = {
  getTrajectory,
  handleUserInteraction,
  approveCommand,
  rejectCommand,
  approveFilePermission,
  getConversationMetadata,
  sendUserCascadeMessage,
  saveMediaAsArtifact,
  handleApproval,
  refreshCredentials,
  makeRpcRequest,
  startConversation
};

