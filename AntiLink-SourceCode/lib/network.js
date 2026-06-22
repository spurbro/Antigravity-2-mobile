const os = require('os');
const QRCode = require('qrcode');
const path = require('path');
const fs = require('fs');

/**
 * 获取 Windows 本机局域网 IP 地址
 */
function getLocalIP() {
  const interfaces = os.networkInterfaces();
  
  // 优先匹配常见的物理网卡名字
  const priority = ['Wi-Fi', 'Ethernet', 'WLAN', '无线网络', '以太网'];
  
  for (const name of priority) {
    if (interfaces[name]) {
      const found = interfaces[name].find(net =>
        (net.family === 4 || net.family === 'IPv4') && !net.internal
      );
      if (found) return found.address;
    }
  }

  // 备用方案：首个非虚拟、非环回的 IPv4 地址
  for (const [name, nets] of Object.entries(interfaces)) {
    if (/virtual|vmware|docker|vethernet|wsl/i.test(name)) continue;
    const found = nets.find(net =>
      (net.family === 4 || net.family === 'IPv4') && !net.internal
    );
    if (found) return found.address;
  }
  
  return '127.0.0.1';
}

/**
 * 自动寻找最接近当前时间的活跃会话的脑部 artifacts 目录
 */
function getLatestArtifactsDir() {
  const brainDir = path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
  if (!fs.existsSync(brainDir)) return null;
  
  try {
    const dirs = fs.readdirSync(brainDir);
    if (dirs.length === 0) return null;
    
    const sorted = dirs.map(name => {
      const p = path.join(brainDir, name);
      try {
        const stat = fs.statSync(p);
        if (stat.isDirectory()) {
          return { path: p, mtime: stat.mtime };
        }
      } catch (e) {}
      return null;
    }).filter(Boolean).sort((a, b) => b.mtime - a.mtime);
    
    return sorted.length > 0 ? sorted[0].path : null;
  } catch (e) {
    console.error('[Network] 扫描活跃会话目录失败:', e.message);
    return null;
  }
}

/**
 * 终端打印二维码并保存为图片
 */
function printQRCode(ipUrl) {
  const hostname = os.hostname();
  const port = ipUrl.split(':').pop().replace('/', '');
  const stableUrl = `http://${hostname}.local:${port}`;

  // 1. 终端打印 (展示扫码直连 IP)
  QRCode.toString(ipUrl, { type: 'terminal', small: true }, (err, str) => {
    if (!err) {
      console.log(str);
      console.log(`\n请扫描上方二维码进行局域网直连：`);
      console.log(`🔗  局域网当前 IP: ${ipUrl}  (💥 扫码直连，推荐使用)`);
      console.log(`🔗  稳定主机域名: ${stableUrl}  (备选，即使电脑 IP 变动依然有效)\n`);
    }
  });

  const isPackaged = typeof process.pkg !== 'undefined';
  const publicDir = isPackaged
    ? path.dirname(process.execPath)
    : path.join(__dirname, '..', 'public');
  const artifactsDir = getLatestArtifactsDir();

  // 2. 保存 IP-based 二维码 (最可靠，直接通过 IP 访问，任何网络环境都支持)
  QRCode.toFile(path.join(publicDir, 'qrcode.png'), ipUrl, { width: 300, margin: 2 }, (err) => {
    if (err) console.error('[Network] 保存公共目录 IP 二维码失败:', err.message);
  });
  if (artifactsDir && fs.existsSync(artifactsDir)) {
    QRCode.toFile(path.join(artifactsDir, 'qrcode.png'), ipUrl, { width: 300, margin: 2 }, (err) => {
      if (err) console.error('[Network] 保存 Artifacts IP 二维码失败:', err.message);
    });
  }

  // 3. 保存 Hostname-based 二维码 (稳定版，支持 mDNS 的网络使用)
  QRCode.toFile(path.join(publicDir, 'qrcode_stable.png'), stableUrl, { width: 300, margin: 2 }, (err) => {
    if (err) console.error('[Network] 保存公共目录域名二维码失败:', err.message);
  });
  if (artifactsDir && fs.existsSync(artifactsDir)) {
    QRCode.toFile(path.join(artifactsDir, 'qrcode_stable.png'), stableUrl, { width: 300, margin: 2 }, (err) => {
      if (err) console.error('[Network] 保存 Artifacts 域名二维码失败:', err.message);
    });
  }
}

module.exports = { getLocalIP, printQRCode };
