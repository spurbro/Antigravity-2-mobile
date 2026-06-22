// ==========================================================================
// AntiLink 前端主逻辑 (SPA App)
// ==========================================================================

let ws = null;
let currentView = 'dashboard';
let currentDetailSubview = 'chat';
let activeConvoId = null;
let activeTrajectoryId = null;
let activeSteps = [];
let conversationsList = [];
let pendingApprovals = [];
let lastTrajectoryJson = null;
let selectedModelOverride = null;
let chatModelRefreshInterval = null;

// ============================================================
// 乐观消息队列及 AI 思考/轮询状态
// ============================================================
let optimisticMessages = [];
let isAiThinking = false;
let activePollingInterval = null;

// 附件状态 [{ file, thumbEl, isImage, uploadedUri, mimeType, uploading, error }]
let pendingAttachments = [];

// DOM 元素缓存
const views = {
  dashboard: document.getElementById('view-dashboard'),
  conversations: document.getElementById('view-conversations'),
  convoDetail: document.getElementById('view-convo-detail'),
  settings: document.getElementById('view-settings')
};

const navItems = document.querySelectorAll('.nav-item');
const toastEl = document.getElementById('connection-toast');
const lsPortBadge = document.getElementById('ls-port-badge');

const pendingCard = document.getElementById('pending-actions-card');
const pendingList = document.getElementById('pending-actions-list');
const statConvoCount = document.getElementById('stat-convo-count');
const statPendingCount = document.getElementById('stat-pending-count');
const recentConvosList = document.getElementById('recent-convos-list');
const allConvosList = document.getElementById('all-convos-list');

const messageFlow = document.getElementById('message-flow');
const actionFlow = document.getElementById('action-flow');
const detailPendingBadge = document.getElementById('detail-pending-badge');
const detailConvoId = document.getElementById('detail-convo-id');
const detailConvoStatus = document.getElementById('detail-convo-status');
const btnBackToList = document.getElementById('btn-back-to-list');

const headerModelBadge = document.getElementById('header-model-badge');
const headerModelName = document.getElementById('header-model-name');
const headerModelQuota = document.getElementById('header-model-quota');
const convoModelModal = document.getElementById('convo-model-modal');
const modalActiveModelName = document.getElementById('modal-active-model-name');
const modal5hPercent = document.getElementById('modal-5h-percent');
const modal5hDesc = document.getElementById('modal-5h-desc');
const modal5hReset = document.getElementById('modal-5h-reset');
const modalWeeklyPercent = document.getElementById('modal-weekly-percent');
const modalWeeklyDesc = document.getElementById('modal-weekly-desc');
const modalWeeklyReset = document.getElementById('modal-weekly-reset');
const convoModelSelectDropdown = document.getElementById('convo-model-select-dropdown');
const btnCloseConvoModel = document.getElementById('btn-close-convo-model');

const chatInputContainer = document.getElementById('chat-input-container');
const chatInputField = document.getElementById('chat-input-field');
const btnSendMessage = document.getElementById('btn-send-message');
const btnAttachFile = document.getElementById('btn-attach-file');
const chatFileInput = document.getElementById('chat-file-input');
const attachmentPreviewArea = document.getElementById('attachment-preview-container');

const setLocalIp = document.getElementById('set-local-ip');
const setLsPort = document.getElementById('set-ls-port');
const setCsrfToken = document.getElementById('set-csrf-token');

// ============================================================
// 轨迹轮询控制
// ============================================================
function startPollingTrajectory() {
  if (activePollingInterval) return;
  console.log('[Polling] 开始轮询最新轨迹数据...');
  
  // 立即请求一次
  if (activeConvoId) {
    sendWsMessage({ type: 'subscribe', convoId: activeConvoId });
  }
  
  activePollingInterval = setInterval(() => {
    if (activeConvoId) {
      sendWsMessage({ type: 'subscribe', convoId: activeConvoId });
    } else {
      stopPollingTrajectory();
    }
  }, 1500); // 1.5 秒高频轮询保证绝对实时性
}

function stopPollingTrajectory() {
  if (activePollingInterval) {
    console.log('[Polling] 停止轮询。');
    clearInterval(activePollingInterval);
    activePollingInterval = null;
  }
}

// 判断 AI 是否处于执行或思考状态 (区分是否已经完成对话)
function isAiActive(steps) {
  if (!steps || steps.length === 0) return false;
  const lastStep = steps[steps.length - 1];
  
  // 1. 如果最后一步是执行错误，说明 Cascade 执行链已经终结，AI 停止活跃
  if (lastStep.type === 'CORTEX_STEP_TYPE_ERROR_MESSAGE') {
    return false;
  }
  
  // 2. 如果最后一步是最终的 AI 会话文本回复 (PLANNER_RESPONSE)
  if (lastStep.type === 'CORTEX_STEP_TYPE_PLANNER_RESPONSE') {
    // 还没生成完毕，依然是活跃的
    if (lastStep.status !== 'CORTEX_STEP_STATUS_DONE') {
      return true;
    }
    // 如果生成完毕，但它带有工具调用 (说明后续要加载执行工具)，依然是活跃的
    const hasTools = lastStep.plannerResponse && 
                     lastStep.plannerResponse.toolCalls && 
                     lastStep.plannerResponse.toolCalls.length > 0;
    if (hasTools) {
      return true;
    }
    // 确实完成了，且没工具，代表最终的文本对话，AI 变为空闲 (IDLE)
    return false;
  }
  
  // 3. 所有其他步骤（包括 USER_INPUT, CONVERSATION_HISTORY, CHECKPOINT, 以及各种工具运行结果）
  // 只要不是最终完成的对话回复，均代表 AI 还在 Cascade 全链路执行周期内
  return true;
}

// 判断步骤是否处于等待审批状态
function isStepPending(step) {
  if (!step) return false;
  return step.status === 'CORTEX_STEP_STATUS_WAITING' || 
         step.status === 'CORTEX_STEP_STATUS_AWAITING_USER_APPROVAL' ||
         (step.requestedInteraction && (!step.completedInteractions || step.completedInteractions.length === 0));
}

// ==========================================================================
// 1. 初始化与导航路由
// ==========================================================================
document.addEventListener('DOMContentLoaded', () => {
  setupNavigation();
  setupDetailTabs();
  initWebSocket();
  loadDashboardData();

  btnBackToList.addEventListener('click', () => {
    if (activeConvoId) sendWsMessage({ type: 'unsubscribe' });
    activeConvoId = null;
    activeTrajectoryId = null;
    activeSteps = [];
    optimisticMessages = [];
    clearAttachments();
    stopPollingTrajectory();
    isAiThinking = false;
    lastTrajectoryJson = null;
    selectedModelOverride = null;
    if (chatModelRefreshInterval) {
      clearInterval(chatModelRefreshInterval);
      chatModelRefreshInterval = null;
    }
    switchView('conversations');
  });

  btnSendMessage.addEventListener('click', handleSendChatMessage);
  chatInputField.addEventListener('keypress', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); handleSendChatMessage(); }
  });

  btnAttachFile.addEventListener('click', () => chatFileInput.click());

  chatFileInput.addEventListener('change', (e) => {
    Array.from(e.target.files).forEach(f => addAttachment(f));
    chatFileInput.value = '';
  });

  const modalBtnReject = document.getElementById('modal-btn-reject');
  const modalBtnApprove = document.getElementById('modal-btn-approve');
  if (modalBtnReject) {
    modalBtnReject.addEventListener('click', () => {
      if (currentModalItem) submitGlobalApproval(false);
    });
  }
  if (modalBtnApprove) {
    modalBtnApprove.addEventListener('click', () => {
      if (currentModalItem) submitGlobalApproval(true);
    });
  }

  // 绑定新会话弹窗的触发按钮（支持委托以兼容动态渲染元素）
  document.addEventListener('click', (e) => {
    if (e.target.closest('.btn-new-convo')) {
      openNewConvoModal();
    }
  });

  const btnCloseNewConvo = document.getElementById('btn-close-new-convo');
  if (btnCloseNewConvo) {
    btnCloseNewConvo.addEventListener('click', closeNewConvoModal);
  }

  const btnSubmitNewConvo = document.getElementById('btn-submit-new-convo');
  if (btnSubmitNewConvo) {
    btnSubmitNewConvo.addEventListener('click', submitNewConvo);
  }

  // 模式切换事件绑定
  document.querySelectorAll('#new-convo-modal .segment-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      document.querySelectorAll('#new-convo-modal .segment-btn').forEach(b => b.classList.remove('active'));
      e.target.classList.add('active');
      const mode = e.target.getAttribute('data-mode');
      
      const groupExisting = document.getElementById('group-existing-project');
      const groupNew = document.getElementById('group-new-project');
      if (mode === 'existing') {
        groupExisting.classList.remove('hidden');
        groupNew.classList.add('hidden');
      } else {
        groupExisting.classList.add('hidden');
        groupNew.classList.remove('hidden');
      }
    });
  });

  if (headerModelBadge) {
    headerModelBadge.addEventListener('click', () => {
      loadChatModels();
      if (convoModelModal) convoModelModal.classList.remove('hidden');
    });
  }

  if (btnCloseConvoModel) {
    btnCloseConvoModel.addEventListener('click', () => {
      if (convoModelModal) convoModelModal.classList.add('hidden');
    });
  }

  if (convoModelSelectDropdown) {
    convoModelSelectDropdown.addEventListener('change', (e) => {
      selectedModelOverride = e.target.value;
      console.log('[Model] 详情页手动切换模型为:', selectedModelOverride);
    });
  }

  fetchSettingsInfo();
});

function setupNavigation() {
  navItems.forEach(item => {
    item.addEventListener('click', () => {
      const targetView = item.getAttribute('data-view');
      if (activeConvoId && targetView !== 'convoDetail') {
        sendWsMessage({ type: 'unsubscribe' });
        activeConvoId = null;
        activeTrajectoryId = null;
        activeSteps = [];
        optimisticMessages = [];
        clearAttachments();
        stopPollingTrajectory();
        isAiThinking = false;
        lastTrajectoryJson = null;
        selectedModelOverride = null;
        if (chatModelRefreshInterval) {
          clearInterval(chatModelRefreshInterval);
          chatModelRefreshInterval = null;
        }
      }
      navItems.forEach(n => n.classList.remove('active'));
      item.classList.add('active');
      switchView(targetView);
    });
  });
}

function setupDetailTabs() {
  const detailTabItems = document.querySelectorAll('.detail-tab-item');
  detailTabItems.forEach(item => {
    item.addEventListener('click', () => {
      const targetSubview = item.getAttribute('data-subview');
      currentDetailSubview = targetSubview;
      detailTabItems.forEach(n => n.classList.remove('active'));
      item.classList.add('active');
      if (targetSubview === 'chat') {
        messageFlow.classList.remove('hidden');
        chatInputContainer.classList.remove('hidden');
        actionFlow.classList.add('hidden');
      } else {
        messageFlow.classList.add('hidden');
        chatInputContainer.classList.add('hidden');
        actionFlow.classList.remove('hidden');
      }
    });
  });
}

function switchView(viewName) {
  currentView = viewName;
  
  // 切换详情页的布局类名以控制滚动与Padding
  const appContainer = document.getElementById('app-container');
  if (appContainer) {
    if (viewName === 'convoDetail') {
      appContainer.classList.add('view-convo-detail-active');
    } else {
      appContainer.classList.remove('view-convo-detail-active');
    }
  }

  Object.keys(views).forEach(key => {
    views[key].classList[key === viewName ? 'remove' : 'add']('hidden');
  });
  if (viewName === 'dashboard') loadDashboardData();
  else if (viewName === 'conversations') loadConversationsData();
  else if (viewName === 'settings') fetchSettingsInfo();
}

// ==========================================================================
// 2. WebSocket 网络处理
// ==========================================================================
function initWebSocket() {
  const wsUrl = `ws://${window.location.host}`;
  ws = new WebSocket(wsUrl);

  ws.onopen = () => {
    console.log('[WebSocket] 已成功连接到控制服务端');
    toastEl.classList.add('hidden');
    if (activeConvoId) sendWsMessage({ type: 'subscribe', convoId: activeConvoId });
    fetchSettingsInfo();
  };

  ws.onclose = () => {
    console.warn('[WebSocket] 服务端连接已断开，3秒后重连...');
    toastEl.classList.remove('hidden');
    setTimeout(initWebSocket, 3000);
  };

  ws.onmessage = (event) => {
    try {
      const msg = JSON.parse(event.data);
      if (msg.type === 'trajectory') handleTrajectoryData(msg.data);
      if (msg.type === 'transcript-update' && activeConvoId === msg.convoId) appendIncrementalLogs(msg.entries);
      if (msg.type === 'new-conversation') loadDashboardData();
      if (msg.type === 'conversations-updated') {
        if (currentView === 'dashboard') {
          loadDashboardData();
        } else if (activeConvoId === msg.convoId) {
          sendWsMessage({ type: 'subscribe', convoId: activeConvoId });
        } else {
          handleGlobalPendingApproval(msg.convoId);
        }
      }
      if (msg.type === 'approval-response') {
        if (msg.status === 'success') {
          showActionStatus(msg.stepIndex, '已批准，正在发送到 IDE 执行...');
          isAiThinking = true;
          startPollingTrajectory();
        } else {
          showActionStatus(msg.stepIndex, `审批失败: ${msg.error}`, true);
        }
      }
      if (msg.type === 'send-message-response') {
        chatInputField.disabled = false;
        btnSendMessage.disabled = false;
        btnSendMessage.innerHTML = '<span class="material-symbols-rounded">arrow_upward</span>';
        if (msg.status !== 'success') {
          alert('发送消息失败: ' + msg.error);
          if (optimisticMessages.length > 0) {
            const last = optimisticMessages[optimisticMessages.length - 1];
            if (last && last.element && last.element.parentNode) last.element.parentNode.removeChild(last.element);
            optimisticMessages.pop();
          }
        }
      }
    } catch (err) { console.error('[WebSocket] 解析消息失败:', err); }
  };
}

function sendWsMessage(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
}

// ==========================================================================
// 3. 附件管理（图片自动压缩）
// ==========================================================================
const MAX_IMG_DIMENSION = 1920;
const COMPRESS_QUALITY = 0.85;

function compressImage(file) {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = (e) => {
      const img = new Image();
      img.onload = () => {
        let { width, height } = img;
        if (width > MAX_IMG_DIMENSION || height > MAX_IMG_DIMENSION) {
          const ratio = Math.min(MAX_IMG_DIMENSION / width, MAX_IMG_DIMENSION / height);
          width = Math.round(width * ratio);
          height = Math.round(height * ratio);
        }
        const canvas = document.createElement('canvas');
        canvas.width = width; canvas.height = height;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, width, height);
        const outMime = (file.type === 'image/png' || file.type === 'image/gif') ? 'image/png' : 'image/jpeg';
        const base64 = canvas.toDataURL(outMime, COMPRESS_QUALITY).split(',')[1];
        resolve({ base64, mimeType: outMime });
      };
      img.src = e.target.result;
    };
    reader.readAsDataURL(file);
  });
}

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = (e) => resolve({ base64: e.target.result.split(',')[1], mimeType: file.type || 'application/octet-stream' });
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

async function addAttachment(file) {
  const isImage = file.type.startsWith('image/');
  const thumbEl = document.createElement('div');
  thumbEl.className = 'attachment-thumb uploading';

  if (isImage) {
    const previewUrl = URL.createObjectURL(file);
    thumbEl.innerHTML = `<img src="${previewUrl}" alt="${escapeHtml(file.name)}"/>`;
  } else {
    thumbEl.innerHTML = `<div class="file-thumb-icon">
      <span class="material-symbols-rounded">${getFileIcon(file.name)}</span>
      <span>${escapeHtml(file.name.slice(-12))}</span>
    </div>`;
  }

  const idx = pendingAttachments.length;
  const removeBtn = document.createElement('button');
  removeBtn.className = 'attachment-remove-btn';
  removeBtn.innerHTML = '✕';
  removeBtn.addEventListener('click', () => removeAttachment(idx));
  thumbEl.appendChild(removeBtn);

  attachmentPreviewArea.classList.remove('hidden');
  attachmentPreviewArea.appendChild(thumbEl);

  const record = { file, thumbEl, isImage, uploadedUri: null, mimeType: file.type, uploading: true, error: false };
  pendingAttachments.push(record);
  btnAttachFile.classList.add('has-files');

  try {
    let base64, mimeType;
    if (isImage) {
      ({ base64, mimeType } = await compressImage(file));
    } else {
      ({ base64, mimeType } = await fileToBase64(file));
    }
    const res = await fetch('/api/upload', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filename: file.name, mimeType, base64 })
    });
    const data = await res.json();
    if (!res.ok || !data.uri) throw new Error(data.error || '上传失败');
    record.uploadedUri = data.uri;
    record.mimeType = mimeType;
    record.uploading = false;
    thumbEl.classList.remove('uploading');
  } catch (err) {
    console.error('[Upload] 上传失败:', err);
    record.uploading = false;
    record.error = true;
    thumbEl.classList.remove('uploading');
    thumbEl.style.borderColor = 'rgba(239, 68, 68, 0.5)';
    thumbEl.title = '上传失败: ' + err.message;
  }
}

function removeAttachment(idx) {
  const record = pendingAttachments[idx];
  if (!record) return;
  if (record.thumbEl && record.thumbEl.parentNode) record.thumbEl.parentNode.removeChild(record.thumbEl);
  pendingAttachments[idx] = null;
  if (pendingAttachments.every(a => a === null)) clearAttachments();
}

function clearAttachments() {
  pendingAttachments = [];
  attachmentPreviewArea.innerHTML = '';
  attachmentPreviewArea.classList.add('hidden');
  btnAttachFile.classList.remove('has-files');
}

// ==========================================================================
// 4. 发送聊天指令
// ==========================================================================
async function handleSendChatMessage() {
  const text = chatInputField.value.trim();
  const validAttachments = pendingAttachments.filter(a => a !== null && !a.error);
  if (!text && validAttachments.length === 0) return;
  if (!activeConvoId) return;

  if (validAttachments.some(a => a.uploading)) {
    alert('附件仍在上传中，请稍候...');
    return;
  }

  chatInputField.value = '';
  chatInputField.disabled = true;
  btnSendMessage.disabled = true;
  btnSendMessage.innerHTML = '<span class="material-symbols-rounded" style="font-size:1.15rem;">hourglass_top</span>';

  const mediaArr = validAttachments.filter(a => a.uploadedUri).map(a => ({
    mimeType: a.mimeType, description: a.file.name, uri: a.uploadedUri
  }));

  // 乐观渲染
  const optimisticEl = document.createElement('div');
  optimisticEl.className = 'bubble bubble-user bubble-sending';
  let bubbleContent = '';
  if (text) bubbleContent += `<div class="bubble-text">${escapeHtml(text).replace(/\n/g, '<br/>')}</div>`;
  if (mediaArr.length > 0) {
    bubbleContent += '<div class="bubble-media-list">';
    mediaArr.forEach(m => {
      if (m.mimeType.startsWith('image/')) {
        bubbleContent += `<img class="bubble-media-img" src="/api/media?uri=${encodeURIComponent(m.uri)}" alt="${escapeHtml(m.description)}" onclick="openLightbox(this.src)"/>`;
      } else {
        bubbleContent += `<a class="bubble-media-file" href="/api/media?uri=${encodeURIComponent(m.uri)}" target="_blank">
          <span class="material-symbols-rounded">${getFileIcon(m.description)}</span>${escapeHtml(m.description)}</a>`;
      }
    });
    bubbleContent += '</div>';
  }
  optimisticEl.innerHTML = bubbleContent;
  messageFlow.appendChild(optimisticEl);
  messageFlow.scrollTop = messageFlow.scrollHeight;

  const stepCount = activeSteps.filter(s => s.type === 'CORTEX_STEP_TYPE_USER_INPUT').length;
  optimisticMessages.push({ id: Date.now(), text, mediaArr, element: optimisticEl, stepCount });
  clearAttachments();

  // 设置 AI 正在思考，并启动轮询
  isAiThinking = true;
  lastTrajectoryJson = null; // 强制下一次轮询立即重渲染
  messageFlow.dataset.userSent = "true"; // 标记用户已发送消息，必须滚动到底部
  startPollingTrajectory();

  sendWsMessage({ 
    type: 'send-chat-message', 
    convoId: activeConvoId, 
    text: text || '', 
    media: mediaArr,
    model: selectedModelOverride === 'inherit' ? null : selectedModelOverride
  });

  selectedModelOverride = null; // 重置覆盖值
  setTimeout(loadChatModels, 1000); // 1秒后刷新额度
}

// ==========================================================================
// 5. 数据拉取与渲染
// ==========================================================================
async function loadDashboardData() {
  try {
    const res = await fetch('/api/conversations');
    const data = await res.json();
    conversationsList = data;
    statConvoCount.textContent = data.length;
    renderRecentConvos(data.slice(0, 5));
    checkPendingApprovalsAcrossAll();
  } catch (err) { console.error('加载 Dashboard 数据失败:', err); }
}

async function loadConversationsData() {
  try {
    const res = await fetch('/api/conversations');
    const data = await res.json();
    conversationsList = data;
    renderAllConvos(data);
  } catch (err) { console.error('加载会话列表失败:', err); }
}

async function fetchSettingsInfo() {
  try {
    const res = await fetch('/api/active-port-details');
    const data = await res.json();
    setLocalIp.textContent = window.location.hostname;
    setLsPort.textContent = `${data.port} (HTTPS/gRPC)`;
    setCsrfToken.textContent = `${data.csrfToken.slice(0, 18)}...`;
    lsPortBadge.textContent = `LS: ${data.port}`;
    lsPortBadge.classList.add('active');
  } catch (err) {
    setLsPort.textContent = '未检测到运行中的服务';
    setCsrfToken.textContent = '无法获取';
    lsPortBadge.textContent = '未连接 LS';
    lsPortBadge.classList.remove('active');
  }
}

function getActiveModelId() {
  let activeModel = null;
  if (activeSteps && activeSteps.length > 0) {
    for (let i = activeSteps.length - 1; i >= 0; i--) {
      const step = activeSteps[i];
      if (step.type === 'CORTEX_STEP_TYPE_PLANNER_RESPONSE' && step.plannerResponse) {
        activeModel = step.plannerResponse.planModel;
        if (activeModel) break;
      }
    }
  }
  return activeModel;
}

function getModelShortName(name) {
  if (!name) return '-';
  if (name.includes('Flash')) return 'Gemini Flash';
  if (name.includes('Pro')) return 'Gemini Pro';
  if (name.includes('Sonnet')) return 'Claude Sonnet';
  if (name.includes('Opus')) return 'Claude Opus';
  return name.split(' ')[0];
}

function formatResetTime(isoStr) {
  if (!isoStr) return '-';
  try {
    const date = new Date(isoStr);
    const pad = n => String(n).padStart(2, '0');
    return `${date.getMonth() + 1}月${date.getDate()}日 ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  } catch (e) {
    return isoStr;
  }
}

async function loadChatModels() {
  if (!convoModelSelectDropdown) return;
  try {
    const res = await fetch('/api/models');
    const data = await res.json();
    if (data.models && data.models.length > 0) {
      let options = '<option value="inherit">继承最近使用的模型 (默认)</option>';
      data.models.forEach(m => {
        const warningSymbol = m.isHitLimit ? '⚠️ ' : '';
        options += `<option value="${escapeHtml(m.modelEnum)}">${warningSymbol}${escapeHtml(m.displayName)} (${escapeHtml(m.quotaText)})</option>`;
      });
      convoModelSelectDropdown.innerHTML = options;
      
      // 同步顶部 Badge 数据与弹窗详细额度数据
      const activeModelId = getActiveModelId();
      const modelInfo = data.models.find(m => m.modelEnum === (selectedModelOverride || activeModelId)) 
        || data.models.find(m => m.modelEnum === activeModelId)
        || data.models[0];
      
      if (modelInfo) {
        if (headerModelName) headerModelName.textContent = getModelShortName(modelInfo.displayName);
        
        const has5h = modelInfo.fiveHourLimit && !modelInfo.fiveHourLimit.disabled;
        const fraction = has5h ? modelInfo.fiveHourLimit.remainingFraction : modelInfo.weeklyLimit.remainingFraction;
        const label = has5h ? '5H' : 'WK';
        if (headerModelQuota) headerModelQuota.textContent = `${label}: ${Math.round(fraction * 100)}%`;
        if (headerModelBadge) headerModelBadge.classList.remove('hidden');
        
        // 更新 Modal 中的详细信息
        if (modalActiveModelName) modalActiveModelName.textContent = modelInfo.displayName;
        
        if (modelInfo.fiveHourLimit) {
          if (modal5hPercent) {
            modal5hPercent.textContent = `${Math.round(modelInfo.fiveHourLimit.remainingFraction * 100)}%`;
            modal5hPercent.className = `quota-card-badge ${modelInfo.fiveHourLimit.remainingFraction <= 0.1 ? 'text-danger' : 'text-secondary'}`;
          }
          if (modal5hDesc) modal5hDesc.textContent = modelInfo.fiveHourLimit.description || '无';
          if (modal5hReset) modal5hReset.textContent = formatResetTime(modelInfo.fiveHourLimit.resetTime);
        } else {
          if (modal5hPercent) modal5hPercent.textContent = '-';
          if (modal5hDesc) modal5hDesc.textContent = '暂无 5 小时额度限制信息';
          if (modal5hReset) modal5hReset.textContent = '-';
        }
        
        if (modelInfo.weeklyLimit) {
          if (modalWeeklyPercent) {
            modalWeeklyPercent.textContent = `${Math.round(modelInfo.weeklyLimit.remainingFraction * 100)}%`;
            modalWeeklyPercent.className = `quota-card-badge ${modelInfo.weeklyLimit.remainingFraction <= 0.1 ? 'text-danger' : 'text-secondary'}`;
          }
          if (modalWeeklyDesc) modalWeeklyDesc.textContent = modelInfo.weeklyLimit.description || '无';
          if (modalWeeklyReset) modalWeeklyReset.textContent = formatResetTime(modelInfo.weeklyLimit.resetTime);
        } else {
          if (modalWeeklyPercent) modalWeeklyPercent.textContent = '-';
          if (modalWeeklyDesc) modalWeeklyDesc.textContent = '暂无周额度限制信息';
          if (modalWeeklyReset) modalWeeklyReset.textContent = '-';
        }
      }
      
      // 保持当前显示选项跟 selectedModelOverride 或活跃轨迹匹配
      if (selectedModelOverride) {
        convoModelSelectDropdown.value = selectedModelOverride;
      } else if (activeModelId) {
        convoModelSelectDropdown.value = activeModelId;
      } else {
        convoModelSelectDropdown.value = 'inherit';
      }
    } else {
      convoModelSelectDropdown.innerHTML = '<option value="inherit">无可用模型配额</option>';
      if (headerModelBadge) headerModelBadge.classList.add('hidden');
    }
  } catch (err) {
    console.error('加载详情页模型及配额失败:', err);
    convoModelSelectDropdown.innerHTML = '<option value="inherit">加载模型列表失败</option>';
  }
}

function syncActiveModelSelection() {
  if (!convoModelSelectDropdown || selectedModelOverride) return;
  const activeModelId = getActiveModelId();
  if (activeModelId) {
    const exists = Array.from(convoModelSelectDropdown.options).some(opt => opt.value === activeModelId);
    if (exists) {
      convoModelSelectDropdown.value = activeModelId;
    }
  } else {
    convoModelSelectDropdown.value = 'inherit';
  }
}

// ==========================================================================
// 6. 列表组件渲染
// ==========================================================================
function renderRecentConvos(list) {
  if (list.length === 0) {
    recentConvosList.innerHTML = '<div class="empty-state"><span class="material-symbols-rounded">folder_open</span><p>暂无活跃会话</p></div>';
    return;
  }

  // 区分项目会话和独立会话
  const projectGroups = {};
  const independentConvos = [];

  list.forEach(convo => {
    if (!convo.projectName || convo.projectName === '未知项目') {
      independentConvos.push(convo);
    } else {
      if (!projectGroups[convo.projectName]) {
        projectGroups[convo.projectName] = [];
      }
      projectGroups[convo.projectName].push(convo);
    }
  });

  let html = '';

  // 1. 渲染项目组文件夹
  Object.keys(projectGroups).forEach((projName, pIdx) => {
    const convos = projectGroups[projName];
    // 默认展开第一个项目
    const isCollapsed = pIdx > 0;
    
    html += `
      <div class="project-group">
        <div class="project-header" onclick="toggleProjectGroup(this)">
          <span class="project-title-wrap">
            <span class="material-symbols-rounded text-indigo-400">folder</span>
            <span class="project-name">${escapeHtml(projName)}</span>
            <span class="project-count">(最近活动 ${convos.length})</span>
          </span>
          <span class="material-symbols-rounded project-arrow ${isCollapsed ? '' : 'rotated'}">expand_more</span>
        </div>
        <div class="project-body ${isCollapsed ? 'collapsed' : ''}" style="${isCollapsed ? 'max-height: 0px; padding-top: 0px; padding-bottom: 0px; opacity: 0;' : ''}">
          ${convos.map(convo => `
            <div class="convo-card sub-card" onclick="openConversationDetail('${convo.id}')">
              <div class="convo-left">
                <span class="convo-name">${escapeHtml(convo.topic)}</span>
                <span class="convo-msg">${escapeHtml(convo.lastMessage) || '无最近消息'}</span>
                <span class="convo-time" style="font-size:0.65rem;color:var(--text-muted);margin-top:2px;">ID: ${convo.id.slice(0, 8)}...</span>
              </div>
              <div class="convo-right">
                <span class="convo-time">${formatTime(convo.mtime)}</span>
                <span class="badge ${convo.status === 'PENDING' ? 'active' : ''}">${convo.status === 'PENDING' ? '待审批' : '空闲'}</span>
              </div>
            </div>
          `).join('')}
        </div>
      </div>
    `;
  });

  // 2. 渲染历史独立会话
  if (independentConvos.length > 0) {
    html += `
      <div class="section-title-wrap mt-6">
        <h3 class="subsection-title">最新独立会话</h3>
      </div>
      <div class="convo-grid">
        ${independentConvos.map(convo => `
          <div class="convo-card" onclick="openConversationDetail('${convo.id}')">
            <div class="convo-left">
              <span class="convo-name">${escapeHtml(convo.topic)}</span>
              <span class="convo-msg">${escapeHtml(convo.lastMessage) || '无最近消息'}</span>
              <span class="convo-time" style="font-size:0.65rem;color:var(--text-muted);margin-top:2px;">ID: ${convo.id.slice(0, 8)}...</span>
            </div>
            <div class="convo-right">
              <span class="convo-time">${formatTime(convo.mtime)}</span>
              <span class="badge ${convo.status === 'PENDING' ? 'active' : ''}">${convo.status === 'PENDING' ? '待审批' : '空闲'}</span>
            </div>
          </div>
        `).join('')}
      </div>
    `;
  }

  recentConvosList.innerHTML = html;
}

function renderAllConvos(list) {
  if (list.length === 0) {
    allConvosList.innerHTML = '<div class="empty-state"><span class="material-symbols-rounded">folder_open</span><p>没有任何历史会话</p></div>';
    return;
  }

  // 区分项目会话和独立会话
  const projectGroups = {};
  const independentConvos = [];

  list.forEach(convo => {
    if (!convo.projectName || convo.projectName === '未知项目') {
      independentConvos.push(convo);
    } else {
      if (!projectGroups[convo.projectName]) {
        projectGroups[convo.projectName] = [];
      }
      projectGroups[convo.projectName].push(convo);
    }
  });

  let html = '';

  // 1. 渲染项目组文件夹
  Object.keys(projectGroups).forEach((projName, pIdx) => {
    const convos = projectGroups[projName];
    // 默认展开第一个项目，折叠其他项目以保持界面整洁
    const isCollapsed = pIdx > 0;
    
    html += `
      <div class="project-group">
        <div class="project-header" onclick="toggleProjectGroup(this)">
          <span class="project-title-wrap">
            <span class="material-symbols-rounded text-indigo-400">folder</span>
            <span class="project-name">${escapeHtml(projName)}</span>
            <span class="project-count">(${convos.length})</span>
          </span>
          <span class="material-symbols-rounded project-arrow ${isCollapsed ? '' : 'rotated'}">expand_more</span>
        </div>
        <div class="project-body ${isCollapsed ? 'collapsed' : ''}" style="${isCollapsed ? 'max-height: 0px; padding-top: 0px; padding-bottom: 0px; opacity: 0;' : ''}">
          ${convos.map(convo => `
            <div class="convo-card sub-card" onclick="openConversationDetail('${convo.id}')">
              <div class="convo-left">
                <span class="convo-name">${escapeHtml(convo.topic)}</span>
                <span class="convo-msg">${escapeHtml(convo.lastMessage) || '无消息记录'}</span>
                <span class="convo-time" style="font-size:0.65rem;color:var(--text-muted);margin-top:2px;">ID: ${convo.id.slice(0, 8)}...</span>
              </div>
              <div class="convo-right">
                <span class="convo-time">${formatTime(convo.mtime)}</span>
                <span class="badge ${convo.status === 'PENDING' ? 'active' : ''}">${convo.status === 'PENDING' ? '待审批' : '空闲'}</span>
              </div>
            </div>
          `).join('')}
        </div>
      </div>
    `;
  });

  // 2. 渲染历史独立会话
  if (independentConvos.length > 0) {
    html += `
      <div class="section-title-wrap mt-6">
        <h3 class="subsection-title">历史会话 (独立)</h3>
      </div>
      <div class="convo-grid">
        ${independentConvos.map(convo => `
          <div class="convo-card" onclick="openConversationDetail('${convo.id}')">
            <div class="convo-left">
              <span class="convo-name">${escapeHtml(convo.topic)}</span>
              <span class="convo-msg">${escapeHtml(convo.lastMessage) || '无消息记录'}</span>
              <span class="convo-time" style="font-size:0.65rem;color:var(--text-muted);margin-top:2px;">ID: ${convo.id.slice(0, 8)}...</span>
            </div>
            <div class="convo-right">
              <span class="convo-time">${formatTime(convo.mtime)}</span>
              <span class="badge ${convo.status === 'PENDING' ? 'active' : ''}">${convo.status === 'PENDING' ? '待审批' : '空闲'}</span>
            </div>
          </div>
        `).join('')}
      </div>
    `;
  }

  allConvosList.innerHTML = html;
}

window.toggleProjectGroup = function(headerEl) {
  const body = headerEl.nextElementSibling;
  const arrow = headerEl.querySelector('.project-arrow');
  
  if (body.transitionTimeout) {
    clearTimeout(body.transitionTimeout);
  }

  if (body.classList.contains('collapsed')) {
    body.classList.remove('collapsed');
    arrow.classList.add('rotated');
    
    body.style.maxHeight = '0px';
    body.style.paddingTop = '0px';
    body.style.paddingBottom = '0px';
    body.style.opacity = '0';
    
    body.offsetHeight; // trigger reflow
    
    const targetHeight = body.scrollHeight;
    body.style.maxHeight = targetHeight + 'px';
    body.style.paddingTop = '8px';
    body.style.paddingBottom = '10px';
    body.style.opacity = '1';
    
    body.transitionTimeout = setTimeout(() => {
      if (!body.classList.contains('collapsed')) {
        body.style.maxHeight = 'none';
        body.style.paddingTop = '';
        body.style.paddingBottom = '';
        body.style.opacity = '';
      }
      body.transitionTimeout = null;
    }, 300);
  } else {
    arrow.classList.remove('rotated');
    
    body.style.maxHeight = body.scrollHeight + 'px';
    body.style.paddingTop = '8px';
    body.style.paddingBottom = '10px';
    body.style.opacity = '1';
    
    body.offsetHeight; // trigger reflow
    
    body.style.maxHeight = '0px';
    body.style.paddingTop = '0px';
    body.style.paddingBottom = '0px';
    body.style.opacity = '0';
    
    body.transitionTimeout = setTimeout(() => {
      if (!arrow.classList.contains('rotated')) {
        body.classList.add('collapsed');
        body.style.maxHeight = '';
        body.style.paddingTop = '';
        body.style.paddingBottom = '';
        body.style.opacity = '';
      }
      body.transitionTimeout = null;
    }, 300);
  }
};

// ==========================================================================
// 7. 对话详情渲染与审批逻辑
// ==========================================================================
function openConversationDetail(convoId) {
  activeConvoId = convoId;
  optimisticMessages = [];
  clearAttachments();
  lastTrajectoryJson = null; // 重置轨迹缓存，强制重新渲染新会话
  messageFlow.dataset.firstLoad = "true"; // 标记首次加载，强制滚动到底部
  selectedModelOverride = null;

  // 首次拉取可用模型与额度，并开启 15 秒定时刷新
  loadChatModels();
  if (chatModelRefreshInterval) clearInterval(chatModelRefreshInterval);
  chatModelRefreshInterval = setInterval(loadChatModels, 15000);

  const convo = conversationsList.find(c => c.id === convoId);
  const projectName = convo ? convo.projectName : '未知项目';
  const topic = convo ? convo.topic : '新会话';

  detailConvoId.textContent = projectName !== '未知项目' ? `项目: ${projectName}` : '会话详情';
  detailConvoStatus.textContent = topic;

  messageFlow.innerHTML = '<div class="empty-state"><p>正在加载会话轨迹数据...</p></div>';
  actionFlow.innerHTML = '<div class="empty-state"><p>正在加载操作数据...</p></div>';

  currentDetailSubview = 'chat';
  document.querySelectorAll('.detail-tab-item').forEach(n => {
    n.classList[n.getAttribute('data-subview') === 'chat' ? 'add' : 'remove']('active');
  });
  messageFlow.classList.remove('hidden');
  chatInputContainer.classList.remove('hidden');
  actionFlow.classList.add('hidden');

  switchView('convoDetail');
  startPollingTrajectory();
}

function buildMediaHtml(mediaList) {
  if (!mediaList || mediaList.length === 0) return '';
  let html = '<div class="bubble-media-list">';
  mediaList.forEach(m => {
    const uri = m.uri || '';
    const desc = m.description || '附件';
    const mime = m.mimeType || '';
    if (mime.startsWith('image/') && uri) {
      html += `<img class="bubble-media-img" src="/api/media?uri=${encodeURIComponent(uri)}" alt="${escapeHtml(desc)}" onclick="openLightbox(this.src)"/>`;
    } else if (uri) {
      html += `<a class="bubble-media-file" href="/api/media?uri=${encodeURIComponent(uri)}" target="_blank">
        <span class="material-symbols-rounded">${getFileIcon(desc)}</span>${escapeHtml(desc)}</a>`;
    }
  });
  html += '</div>';
  return html;
}
function handleTrajectoryData(data) {
  const prevScrollTop = messageFlow.scrollTop;
  const isNearBottom = messageFlow.scrollHeight - prevScrollTop - messageFlow.clientHeight < 100;
  const isFirstLoad = messageFlow.dataset.firstLoad === "true";
  const isUserSent = messageFlow.dataset.userSent === "true";

  if (!data || !data.trajectory) {
    messageFlow.innerHTML = '<div class="empty-state"><p>会话数据为空</p></div>';
    actionFlow.innerHTML = '<div class="empty-state"><p>无数据</p></div>';
    detailConvoStatus.textContent = '无轨迹信息';
    lastTrajectoryJson = null;
    return;
  }

  const trajectory = data.trajectory;

  // 检查轨迹是否改变，如果完全没变，直接返回，避免频繁重建 DOM 导致滑动跳跃
  const currentTrajectoryJson = JSON.stringify(trajectory);
  if (currentTrajectoryJson === lastTrajectoryJson) {
    return;
  }
  lastTrajectoryJson = currentTrajectoryJson;

  activeTrajectoryId = trajectory.trajectoryId;
  const steps = trajectory.steps || [];
  activeSteps = steps;

  // 同步下拉框的选中模型
  syncActiveModelSelection();

  if (trajectory.cascadeId !== activeConvoId) return;

  // 提取思考过程 (从 generatorMetadata 中提取 messageId 到 thinking 的映射)
  const thinkingMap = {};
  if (trajectory.generatorMetadata) {
    Object.keys(trajectory.generatorMetadata).forEach(key => {
      const meta = trajectory.generatorMetadata[key];
      if (meta.chatModel && meta.chatModel.messagePrompts) {
        meta.chatModel.messagePrompts.forEach(p => {
          if (p.messageId && p.thinking) {
            thinkingMap[p.messageId] = p.thinking;
          }
        });
      }
    });
  }

  const convo = conversationsList.find(c => c.id === activeConvoId);
  detailConvoStatus.textContent = convo ? convo.topic : `包含 ${steps.length} 个步骤`;

  if (steps.length === 0) {
    messageFlow.innerHTML = '<div class="empty-state"><p>会话中尚无任何步骤记录</p></div>';
    actionFlow.innerHTML = '<div class="empty-state"><p>暂无工具执行</p></div>';
    return;
  }

  let chatHtml = '';
  pendingApprovals = [];
  let detailHasPending = false;
  const trajectoryUserTexts = new Set();

  steps.forEach((step, index) => {
    const isPending = isStepPending(step);
    let toolName = 'unknown';
    let cmdLine = '';
    let filePath = '';
    
    if (isPending) {
      detailHasPending = true;
      
      if (step.type === 'CORTEX_STEP_TYPE_RUN_COMMAND' && step.runCommand) {
        toolName = 'run_command';
        cmdLine = step.runCommand.proposedCommandLine || step.runCommand.commandLine || '';
      } else if (step.type === 'CORTEX_STEP_TYPE_VIEW_FILE' && step.viewFile) {
        toolName = 'view_file';
        filePath = step.viewFile.absolutePathUri || '';
        cmdLine = filePath;
      } else if (step.requestedInteraction) {
        const req = step.requestedInteraction;
        if (req.permission) {
          const perm = req.permission.resource || {};
          toolName = perm.action || 'ask_permission';
          cmdLine = perm.target || '';
        } else if (req.runCommand) {
          toolName = 'run_command';
          cmdLine = req.runCommand.proposedCommandLine || '';
        } else if (req.filePermission) {
          toolName = 'file_permission';
          cmdLine = req.filePermission.absolutePathUri || '';
        }
      }
      
      pendingApprovals.push({
        convoId: activeConvoId,
        trajectoryId: activeTrajectoryId,
        stepIndex: index,
        toolName,
        commandLine: cmdLine,
        filePath
      });

      // 直接在此处将等待审批渲染成特殊的 AI 审批气泡，滑出在聊天对话的末尾位置
      chatHtml += `
        <div class="bubble-approval" id="tool-step-${index}">
          <div class="approval-header">
            <span class="material-symbols-rounded">security</span> 申请敏感权限审批
          </div>
          <div class="approval-desc">
            AI 助理正在申请执行以下操作 [${getToolDisplayName(toolName)}]：
          </div>
          <div class="approval-content">${escapeHtml(cmdLine)}</div>
          <div class="approval-actions" id="actions-step-${index}">
            <button class="btn btn-danger" onclick="submitApprovalByIndex(${index}, false)">
              <span class="material-symbols-rounded">close</span> 拒绝
            </button>
            <button class="btn btn-success" onclick="submitApprovalByIndex(${index}, true)">
              <span class="material-symbols-rounded">done</span> 批准
            </button>
          </div>
          <div id="status-step-${index}" class="text-xs text-muted text-right mt-2 hidden" style="font-size: 0.75rem;"></div>
        </div>
      `;
    } else {
      // 1. 用户输入
      if (step.type === 'CORTEX_STEP_TYPE_USER_INPUT' && step.userInput) {
        const userText = step.userInput.userResponse || '';
        trajectoryUserTexts.add(userText.trim());

        let userContent = '';
        if (userText) userContent += `<div class="bubble-text">${escapeHtml(userText).replace(/\n/g, '<br/>')}</div>`;
        userContent += buildMediaHtml(step.userInput.media || []);

        if (userContent) chatHtml += `<div class="bubble bubble-user">${userContent}</div>`;
      }

      // 2. AI 回复
      if (step.type === 'CORTEX_STEP_TYPE_PLANNER_RESPONSE' && step.plannerResponse) {
        const aiText = step.plannerResponse.modifiedResponse || step.plannerResponse.responseText;
        const hasTools = step.plannerResponse.toolCalls && step.plannerResponse.toolCalls.length > 0;
        const messageId = step.plannerResponse.messageId;
        const thinkingText = thinkingMap[messageId] || '';

        if (aiText || hasTools || thinkingText) {
          let contentHtml = '';
          if (thinkingText) {
            const isLastStep = index === steps.length - 1;
            const active = isAiActive(steps);
            const showPulsingThinking = isLastStep && active;
            const pulsingClass = showPulsingThinking ? 'thinking-active-pulse' : '';
            const summaryText = showPulsingThinking ? '正在思考中...' : '思考过程 (已完成)';
            const summaryIcon = showPulsingThinking ? 'settings_accessibility' : 'psychology';
            const iconClass = showPulsingThinking ? 'spin-icon' : '';
            
            contentHtml += `
              <details class="thinking-details ${pulsingClass}" open>
                <summary class="thinking-summary">
                  <span class="material-symbols-rounded ${iconClass}">${summaryIcon}</span> ${summaryText}
                </summary>
                <div class="thinking-content">${formatThinkingText(thinkingText)}</div>
              </details>
            `;
          }
          if (aiText) {
            contentHtml += formatAiText(aiText);
          } else if (hasTools) {
            contentHtml += '<span class="text-muted"><i>[执行了工具操作]</i></span>';
          }
          const btnHtml = hasTools ? `<br/><button class="btn-detail-link" onclick="scrollToToolStep(${index})"><span class="material-symbols-rounded">build</span>查看关联操作</button>` : '';
          chatHtml += `<div class="bubble bubble-ai">${contentHtml}${btnHtml}</div>`;
        }
      }

      // 3. 工具调用参数记录 (已完成态)
      if (step.type === 'CORTEX_STEP_TYPE_PLANNER_RESPONSE' && step.plannerResponse && step.plannerResponse.toolCalls) {
        step.plannerResponse.toolCalls.forEach((toolCall, tcIdx) => {
          const toolName = toolCall.name;
          let argumentsText = toolCall.argumentsJson || '';
          let cmdLine = '', filePath = '';
          try {
            const args = JSON.parse(toolCall.argumentsJson);
            if (args.CommandLine) cmdLine = args.CommandLine;
            if (args.TargetFile) filePath = args.TargetFile;
            if (args.AbsolutePath) filePath = args.AbsolutePath;
          } catch (e) {}
          let parsedArgs = argumentsText;
          try { parsedArgs = JSON.stringify(JSON.parse(argumentsText), null, 2); } catch (e) {}

          chatHtml += `
            <div class="bubble bubble-tool" ${tcIdx === 0 ? `id="tool-step-${index}"` : ''} style="width:100%;margin-bottom:12px;">
              <div class="tool-header" onclick="toggleToolBody(this)">
                <span class="flex items-center gap-1">
                  <span class="material-symbols-rounded text-xs">${getToolIcon(toolName)}</span>
                  ${getToolDisplayName(toolName)}
                </span>
                <span class="material-symbols-rounded text-xs">expand_more</span>
              </div>
              <div class="tool-body">
                ${cmdLine ? `命令: <code>${escapeHtml(cmdLine)}</code>` : `参数: <pre>${escapeHtml(parsedArgs)}</pre>`}
              </div>
            </div>`;
        });
      }

    if (step.type === 'CORTEX_STEP_TYPE_SEARCH_WEB' && step.searchWeb) {
      const sw = step.searchWeb;
      chatHtml += `<div class="bubble bubble-tool" style="width:100%;margin-bottom:12px;border-left-color:var(--success);">
        <div class="tool-header" onclick="toggleToolBody(this)">
          <span class="flex items-center gap-1"><span class="material-symbols-rounded text-xs">search</span>网页搜索: "${escapeHtml(sw.query)}"</span>
          <span class="material-symbols-rounded text-xs">expand_more</span>
        </div>
        <div class="tool-body"><p>${escapeHtml(sw.summary)}</p></div>
      </div>`;
    }

    if (step.type === 'CORTEX_STEP_TYPE_ERROR_MESSAGE' && step.errorMessage) {
      const em = step.errorMessage;
      chatHtml += `<div class="bubble bubble-tool" style="width:100%;margin-bottom:12px;border-left-color:var(--danger);">
        <div class="tool-header" onclick="toggleToolBody(this)">
          <span class="flex items-center gap-1 text-danger"><span class="material-symbols-rounded text-xs">error</span>执行出错</span>
          <span class="material-symbols-rounded text-xs">expand_more</span>
        </div>
        <div class="tool-body" style="color:var(--danger);"><pre>${escapeHtml(em.message||JSON.stringify(em))}</pre></div>
      </div>`;
    }
  }
});

  // 乐观消息处理：如果轨迹中的用户输入步骤数大发送时的步骤数，说明该乐观消息已入轨迹，将其过滤掉
  const currentStepCount = steps.filter(s => s.type === 'CORTEX_STEP_TYPE_USER_INPUT').length;
  optimisticMessages = optimisticMessages.filter(om => {
    return currentStepCount <= om.stepCount;
  });

  // 判断并显示正在输入中/思考中状态
  const active = isAiActive(steps);
  let showTyping = active;
  
  if (active) {
    isAiThinking = true;
    
    // 如果有待审批的操作，AI 其实处于等待中，此时不显示跳动的三点
    if (detailHasPending) {
      showTyping = false;
    }
  } else {
    isAiThinking = false;
  }

  // 根据 AI 活跃状态锁定或解锁输入框，并切换发送按钮图标为旋转 Loading
  chatInputField.disabled = active;
  btnSendMessage.disabled = active;
  if (active) {
    btnSendMessage.innerHTML = '<span class="material-symbols-rounded spin-icon">progress_activity</span>';
  } else {
    btnSendMessage.innerHTML = '<span class="material-symbols-rounded">arrow_upward</span>';
  }

  if (showTyping || isAiThinking) {
    chatHtml += `
      <div class="bubble bubble-ai bubble-typing" style="align-self: flex-start; margin-bottom: 8px;">
        <div class="typing-dots">
          <span></span>
          <span></span>
          <span></span>
        </div>
      </div>
    `;
  }

  detailPendingBadge.classList[detailHasPending ? 'remove' : 'add']('hidden');

  messageFlow.innerHTML = chatHtml || '<div class="empty-state"><p>本会话尚无任何消息</p></div>';

  // 追加未被确认的乐观气泡
  optimisticMessages.forEach(om => {
    messageFlow.appendChild(om.element);
    om.element.classList.add('bubble-sending');
  });

  if (isFirstLoad) delete messageFlow.dataset.firstLoad;
  if (isUserSent) delete messageFlow.dataset.userSent;

  setTimeout(() => {
    if (isNearBottom || isFirstLoad || isUserSent) {
      messageFlow.scrollTop = messageFlow.scrollHeight;
    } else {
      messageFlow.scrollTop = prevScrollTop;
    }
  }, 50);

  updateDashboardPendingList();

  if (detailHasPending && pendingApprovals.length > 0) {
    // 只有当用户不在当前聊天详情页时，才弹出全局模态框（避免打扰聊天）
    if (currentView !== 'convoDetail') {
      showGlobalApprovalModal(pendingApprovals[0]);
    } else {
      // 在详情页中，我们已经直接内联显示了审批按钮，因此需要隐藏全局模态框
      hideGlobalApprovalModal();
    }
  } else {
    if (getGlobalApprovalModalConvoId() === activeConvoId) {
      hideGlobalApprovalModal();
    }
  }
}

function appendIncrementalLogs(entries) {
  if (activeConvoId) sendWsMessage({ type: 'subscribe', convoId: activeConvoId });
}

// ==========================================================================
// 8. 远程审批
// ==========================================================================
window.submitApprovalByIndex = function(stepIndex, confirm) {
  showActionStatus(stepIndex, confirm ? '正在批准...' : '正在拒绝...');
  sendWsMessage({ type: 'approve-step', convoId: activeConvoId, trajectoryId: activeTrajectoryId, stepIndex, confirm });
};

window.submitDashboardApprovalByIndex = function(pendingIndex, confirm) {
  const item = pendingApprovals[pendingIndex];
  if (!item) return;
  showActionStatus(item.stepIndex, confirm ? '正在批准...' : '正在拒绝...');
  sendWsMessage({ type: 'approve-step', convoId: item.convoId, trajectoryId: item.trajectoryId, stepIndex: item.stepIndex, confirm });
};

function showActionStatus(stepIndex, text, isError = false) {
  const actionsEl = document.getElementById(`actions-step-${stepIndex}`);
  const statusEl = document.getElementById(`status-step-${stepIndex}`);
  if (actionsEl) actionsEl.classList.add('hidden');
  if (statusEl) {
    statusEl.classList.remove('hidden');
    statusEl.textContent = text;
    statusEl.style.color = isError ? 'var(--danger)' : 'var(--success)';
  }
}

// ==========================================================================
// 9. 仪表板全局审批检查
// ==========================================================================
async function checkPendingApprovalsAcrossAll() {
  pendingApprovals = [];
  let pendingCount = 0;
  for (const convo of conversationsList) {
    try {
      const res = await fetch(`/api/conversation/${convo.id}/trajectory`);
      const trajectoryData = await res.json();
      if (trajectoryData && trajectoryData.trajectory) {
        const steps = trajectoryData.trajectory.steps || [];
        const isPending = steps.some(s => isStepPending(s));
        if (isPending) {
          convo.status = 'PENDING';
          pendingCount++;
          steps.forEach((step, idx) => {
            if (isStepPending(step)) {
              let toolName = 'unknown';
              let cmd = '';
              if (step.type === 'CORTEX_STEP_TYPE_RUN_COMMAND' && step.runCommand) {
                toolName = 'run_command';
                cmd = step.runCommand.proposedCommandLine || step.runCommand.commandLine || '';
              } else if (step.type === 'CORTEX_STEP_TYPE_VIEW_FILE' && step.viewFile) {
                toolName = 'view_file';
                cmd = step.viewFile.absolutePathUri || '';
              } else if (step.requestedInteraction && step.requestedInteraction.permission) {
                const perm = step.requestedInteraction.permission.resource || {};
                toolName = perm.action || 'ask_permission';
                cmd = perm.target || '';
              } else if (step.requestedInteraction && step.requestedInteraction.runCommand) {
                toolName = 'run_command';
                cmd = step.requestedInteraction.runCommand.proposedCommandLine || '';
              }
              
              if (!pendingApprovals.some(pa => pa.stepIndex === idx && pa.convoId === convo.id)) {
                pendingApprovals.push({
                  convoId: convo.id,
                  trajectoryId: trajectoryData.trajectory.trajectoryId,
                  stepIndex: idx,
                  toolName,
                  commandLine: cmd
                });
              }
            }
          });
        }
      }
    } catch (e) {}
  }
  statPendingCount.textContent = pendingCount;
  renderRecentConvos(conversationsList.slice(0, 5));
  updateDashboardPendingList();

  if (pendingApprovals.length > 0) {
    showGlobalApprovalModal(pendingApprovals[0]);
  } else {
    hideGlobalApprovalModal();
  }
}

function updateDashboardPendingList() {
  if (pendingApprovals.length === 0) { pendingCard.classList.add('hidden'); return; }
  pendingCard.classList.remove('hidden');
  pendingList.innerHTML = pendingApprovals.map((item, paIdx) => `
    <div class="pending-item">
      <div class="pending-type"><span class="material-symbols-rounded text-xs">${getToolIcon(item.toolName)}</span>待审批操作: 会话 ${escapeHtml(item.convoId.slice(0,8))}...</div>
      <div class="pending-content">${escapeHtml(item.commandLine)}</div>
      <div class="pending-actions" id="actions-step-${item.stepIndex}">
        <button class="btn btn-danger" onclick="submitDashboardApprovalByIndex(${paIdx}, false)">拒绝</button>
        <button class="btn btn-success" onclick="submitDashboardApprovalByIndex(${paIdx}, true)">批准执行</button>
      </div>
      <div id="status-step-${item.stepIndex}" class="text-xs text-muted text-right mt-2 hidden"></div>
    </div>
  `).join('');
}

// ==========================================================================
// 10. 图片灯箱
// ==========================================================================
window.openLightbox = function(src) {
  const existing = document.getElementById('img-lightbox-modal');
  if (existing) existing.remove();
  const modal = document.createElement('div');
  modal.id = 'img-lightbox-modal';
  modal.className = 'img-lightbox';
  modal.innerHTML = `
    <button class="img-lightbox-close" onclick="document.getElementById('img-lightbox-modal').remove()">
      <span class="material-symbols-rounded">close</span>
    </button>
    <img src="${src}" alt="预览图片"/>
  `;
  modal.addEventListener('click', (e) => { if (e.target === modal) modal.remove(); });
  document.body.appendChild(modal);
};

// ==========================================================================
// 11. 辅助函数
// ==========================================================================
function formatTime(mtime) {
  const date = new Date(mtime), now = new Date();
  const pad = n => String(n).padStart(2,'0');
  return date.toDateString() === now.toDateString()
    ? `今天 ${pad(date.getHours())}:${pad(date.getMinutes())}`
    : `${date.getMonth()+1}/${date.getDate()} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function toggleToolBody(headerEl) {
  const body = headerEl.nextElementSibling;
  const icon = headerEl.querySelector('span:last-child');
  if (body.classList.contains('hidden')) { body.classList.remove('hidden'); icon.textContent = 'expand_less'; }
  else { body.classList.add('hidden'); icon.textContent = 'expand_more'; }
}

function getToolIcon(name) {
  const map = { run_command:'terminal', write_to_file:'edit_note', replace_file_content:'edit_note', multi_replace_file_content:'edit_note', list_dir:'folder', view_file:'visibility', ask_permission:'security', search_web:'search', generate_image:'image' };
  return map[name] || 'build';
}

function getToolDisplayName(name) {
  const map = { run_command:'运行终端命令', write_to_file:'创建新文件', replace_file_content:'编辑修改文件', multi_replace_file_content:'批量编辑文件', list_dir:'遍历文件夹目录', view_file:'阅读查看文件', ask_permission:'申请扩展权限', search_web:'网页搜索', generate_image:'生成图片' };
  return map[name] || name;
}

function getFileIcon(filename) {
  const ext = (filename||'').split('.').pop().toLowerCase();
  const map = { pdf:'picture_as_pdf', js:'code', ts:'code', py:'code', go:'code', java:'code', cpp:'code', c:'code', json:'data_object', yaml:'data_object', yml:'data_object', md:'description', txt:'description', csv:'table_chart', mp4:'videocam', webm:'videocam', mov:'videocam' };
  return map[ext] || 'attach_file';
}

function formatAiText(text) {
  return escapeHtml(text)
    .replace(/\n/g, '<br/>')
    .replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>')
    .replace(/`(.*?)`/g, '<code class="inline-code">$1</code>');
}

function formatThinkingText(text) {
  return escapeHtml(text)
    .replace(/\n/g, '<br/>')
    .replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>')
    .replace(/`(.*?)`/g, '<code class="inline-code">$1</code>');
}

function escapeHtml(str) {
  if (!str) return '';
  return str.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#039;');
}

window.scrollToToolStep = (index) => {
  const tabBtn = document.querySelector('.detail-tab-item[data-subview="actions"]');
  if (tabBtn) tabBtn.click();
  setTimeout(() => {
    const el = index === -1 
      ? document.querySelector('.bubble-tool.pending-item') 
      : document.getElementById(`tool-step-${index}`);
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      el.classList.add('highlight-flash');
      setTimeout(() => el.classList.remove('highlight-flash'), 2500);
    }
  }, 150);
};

// ==========================================================================
// 12. 全局审批弹窗逻辑与状态刷新
// ==========================================================================
let currentModalItem = null;

function showGlobalApprovalModal(item) {
  if (currentView === 'convoDetail') {
    hideGlobalApprovalModal();
    return;
  }
  currentModalItem = item;
  
  const modal = document.getElementById('global-approval-modal');
  const toolIcon = document.getElementById('modal-tool-icon');
  const toolName = document.getElementById('modal-tool-name');
  const toolContent = document.getElementById('modal-tool-content');
  const convoIdText = document.getElementById('modal-convo-id-text');
  
  if (!modal || !toolIcon || !toolName || !toolContent || !convoIdText) return;
  
  toolIcon.textContent = getToolIcon(item.toolName);
  toolName.textContent = getToolDisplayName(item.toolName);
  
  let formattedContent = item.commandLine;
  try {
    const parsed = JSON.parse(item.commandLine);
    formattedContent = JSON.stringify(parsed, null, 2);
  } catch (e) {}
  
  toolContent.innerHTML = `<pre style="margin: 0; white-space: pre-wrap; word-break: break-all;">${escapeHtml(formattedContent)}</pre>`;
  convoIdText.textContent = `${item.convoId.slice(0, 8)}...`;
  
  modal.classList.remove('hidden');
}

function hideGlobalApprovalModal() {
  currentModalItem = null;
  const modal = document.getElementById('global-approval-modal');
  if (modal) {
    modal.classList.add('hidden');
  }
}

function getGlobalApprovalModalConvoId() {
  return currentModalItem ? currentModalItem.convoId : null;
}

function submitGlobalApproval(confirm) {
  if (!currentModalItem) return;
  const { convoId, trajectoryId, stepIndex } = currentModalItem;
  
  const toolContent = document.getElementById('modal-tool-content');
  if (toolContent) {
    toolContent.innerHTML = `<div class="text-center p-4" style="color: var(--text-secondary);">${confirm ? '正在批准执行...' : '正在拒绝操作...'}</div>`;
  }
  
  sendWsMessage({
    type: 'approve-step',
    convoId,
    trajectoryId,
    stepIndex,
    confirm
  });
  
  hideGlobalApprovalModal();
}

async function handleGlobalPendingApproval(convoId) {
  try {
    const res = await fetch(`/api/conversation/${convoId}/trajectory`);
    const trajectoryData = await res.json();
    if (trajectoryData && trajectoryData.trajectory) {
      const steps = trajectoryData.trajectory.steps || [];
      const pendingStepIdx = steps.findIndex(s => isStepPending(s));
      if (pendingStepIdx !== -1) {
        const step = steps[pendingStepIdx];
        let toolName = 'unknown';
        let cmd = '';
        if (step.type === 'CORTEX_STEP_TYPE_RUN_COMMAND' && step.runCommand) {
          toolName = 'run_command';
          cmd = step.runCommand.proposedCommandLine || step.runCommand.commandLine || '';
        } else if (step.type === 'CORTEX_STEP_TYPE_VIEW_FILE' && step.viewFile) {
          toolName = 'view_file';
          cmd = step.viewFile.absolutePathUri || '';
        } else if (step.requestedInteraction && step.requestedInteraction.permission) {
          const perm = step.requestedInteraction.permission.resource || {};
          toolName = perm.action || 'ask_permission';
          cmd = perm.target || '';
        } else if (step.requestedInteraction && step.requestedInteraction.runCommand) {
          toolName = 'run_command';
          cmd = step.requestedInteraction.runCommand.proposedCommandLine || '';
        }
        
        const approvalItem = {
          convoId,
          trajectoryId: trajectoryData.trajectory.trajectoryId,
          stepIndex: pendingStepIdx,
          toolName,
          commandLine: cmd
        };
        
        showGlobalApprovalModal(approvalItem);
      }
    }
  } catch (e) {
    console.error('获取跨会话审批详情失败:', e);
  }
}

// ==========================================================================
// 13. 开始新会话 / 创建物理工程交互逻辑
// ==========================================================================
function openNewConvoModal() {
  const modal = document.getElementById('new-convo-modal');
  if (!modal) return;

  // 重置表单状态为默认
  document.querySelectorAll('#new-convo-modal .segment-btn').forEach(b => {
    b.classList.toggle('active', b.getAttribute('data-mode') === 'existing');
  });
  document.getElementById('group-existing-project').classList.remove('hidden');
  document.getElementById('group-new-project').classList.add('hidden');
  
  const modelSelect = document.getElementById('new-convo-model-select');
  modelSelect.innerHTML = '<option value="inherit" selected>继承最近使用的模型 (默认)</option><option value="" disabled>正在加载模型列表...</option>';

  const select = document.getElementById('new-convo-project-select');
  select.innerHTML = '<option value="" disabled selected>正在加载项目列表...</option>';

  modal.classList.remove('hidden');

  // 并行获取项目列表与可用模型列表
  Promise.all([
    fetch('/api/projects').then(res => res.json()),
    fetch('/api/models').then(res => res.json())
  ])
    .then(([projectsData, modelsData]) => {
      // 1. 填充项目下拉选项
      if (projectsData.projects && projectsData.projects.length > 0) {
        select.innerHTML = projectsData.projects.map(p => 
          `<option value="${escapeHtml(p.uri)}">${escapeHtml(p.name)} [${escapeHtml(p.path)}]</option>`
        ).join('');
      } else {
        select.innerHTML = '<option value="" disabled selected>未检测到已有项目</option>';
      }

      // 预填自定义工程路径
      const customPathInput = document.getElementById('new-convo-custom-path');
      if (customPathInput) {
        const parentPath = projectsData.defaultParentPath || 'a:\\Desktop';
        const separator = parentPath.includes('\\') ? '\\' : '/';
        customPathInput.value = parentPath + separator + 'new-project';
      }

      // 2. 填充模型下拉选项
      let modelOptions = '<option value="inherit" selected>继承最近使用的模型 (默认)</option>';
      if (modelsData.models && modelsData.models.length > 0) {
        modelOptions += modelsData.models.map(m => {
          const warningSymbol = m.isHitLimit ? '⚠️ ' : '';
          return `<option value="${escapeHtml(m.modelEnum)}">${warningSymbol}${escapeHtml(m.displayName)} (${escapeHtml(m.quotaText)})</option>`;
        }).join('');
      } else {
        modelOptions += '<option value="" disabled>未获取到可用模型</option>';
      }
      modelSelect.innerHTML = modelOptions;
    })
    .catch(err => {
      console.error('获取初始化数据失败:', err);
      select.innerHTML = '<option value="" disabled selected>获取项目列表失败</option>';
      modelSelect.innerHTML = '<option value="inherit" selected>继承最近使用的模型 (默认)</option><option value="" disabled>获取模型列表失败</option>';
    });
}

function closeNewConvoModal() {
  const modal = document.getElementById('new-convo-modal');
  if (modal) {
    modal.classList.add('hidden');
  }
}

async function submitNewConvo() {
  const btnSubmit = document.getElementById('btn-submit-new-convo');
  const activeSegment = document.querySelector('#new-convo-modal .segment-btn.active');
  if (!activeSegment || !btnSubmit) return;

  const mode = activeSegment.getAttribute('data-mode');
  const model = document.getElementById('new-convo-model-select').value;

  btnSubmit.disabled = true;
  const originalText = btnSubmit.textContent;
  btnSubmit.textContent = '提交中...';

  try {
    let res, data;
    if (mode === 'existing') {
      const select = document.getElementById('new-convo-project-select');
      const workspaceUri = select.value;
      if (!workspaceUri) {
        alert('请选择一个已有项目');
        btnSubmit.disabled = false;
        btnSubmit.textContent = originalText;
        return;
      }

      res = await fetch('/api/conversations/new', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspaceUri, model })
      });
    } else {
      const customPathInput = document.getElementById('new-convo-custom-path');
      const projectPath = customPathInput ? customPathInput.value.trim() : '';
      if (!projectPath) {
        alert('请输入电脑端的绝对路径');
        btnSubmit.disabled = false;
        btnSubmit.textContent = originalText;
        return;
      }

      res = await fetch('/api/projects/new', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectPath, model })
      });
    }

    data = await res.json();
    if (!res.ok || data.error) {
      throw new Error(data.error || '创建会话失败');
    }

    // 成功处理：关闭弹窗，重载列表并切入新会话详情
    closeNewConvoModal();
    
    // 重新加载数据并打开对话详情
    await loadDashboardData();
    openConversationDetail(data.cascadeId);

  } catch (err) {
    alert('操作失败: ' + err.message);
  } finally {
    btnSubmit.disabled = false;
    btnSubmit.textContent = originalText;
  }
}
