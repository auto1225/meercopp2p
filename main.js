const { app, BrowserWindow, Tray, Menu, nativeImage, shell, dialog } = require('electron');
const path = require('path');
const http = require('http');
const fs = require('fs');
const os = require('os');

// ws 모듈 경로 (패키지 내장)
const { WebSocketServer } = require('ws');

// 자동 업데이트
const { autoUpdater } = require('electron-updater');
autoUpdater.autoDownload = true;
autoUpdater.autoInstallOnAppQuit = true;

function setupAutoUpdater() {
  if (!app.isPackaged) return; // 개발 중엔 비활성

  autoUpdater.on('update-available', (info) => {
    if (mainWindow) {
      mainWindow.webContents.executeJavaScript(
        `if(window.showUpdateBanner) window.showUpdateBanner('${info.version}')`
      ).catch(() => {});
    }
  });

  autoUpdater.on('update-downloaded', () => {
    dialog.showMessageBox(mainWindow, {
      type: 'info',
      title: 'MeercopP2P 업데이트',
      message: '새 버전이 다운로드됐어요!\n앱을 재시작하면 업데이트가 적용돼요.',
      buttons: ['지금 재시작', '나중에'],
      defaultId: 0,
    }).then(({ response }) => {
      if (response === 0) autoUpdater.quitAndInstall();
    });
  });

  autoUpdater.on('error', (err) => {
    console.log('업데이트 에러:', err.message);
  });

  // 앱 시작 후 10초 뒤 업데이트 체크 (서버 준비 대기)
  setTimeout(() => {
    autoUpdater.checkForUpdatesAndNotify().catch(() => {});
  }, 10000);
}

const PORT = 3001;

let mainWindow = null;
let tray = null;
let httpServer = null;
let wss = null;

// ─── 리소스 경로 ───────────────────────────────────────────────
function getResourcePath(...parts) {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, ...parts);
  }
  return path.join(__dirname, ...parts);
}

const CLIENT_DIR = getResourcePath('client');
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.ico': 'image/x-icon' };

// ─── 로컬 IP ─────────────────────────────────────────────────
function getLocalIP() {
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name]) {
      if (net.family === 'IPv4' && !net.internal) return net.address;
    }
  }
  return 'localhost';
}

// ─── 서버 시작 ────────────────────────────────────────────────
function startServer() {
  const LOCAL_IP = getLocalIP();
  const rooms = new Map();

  httpServer = http.createServer((req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');

    if (req.url === '/favicon.ico') { res.writeHead(204); res.end(); return; }

    if (req.url === '/ip') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ip: LOCAL_IP }));
      return;
    }

    const filePath = path.join(CLIENT_DIR, req.url === '/' ? 'index.html' : req.url);
    fs.readFile(filePath, (err, data) => {
      if (err) {
        res.writeHead(404); res.end('Not found'); return;
      }
      const ext = path.extname(filePath);
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
      res.end(data);
    });
  });

  wss = new WebSocketServer({ server: httpServer });

  wss.on('connection', (ws) => {
    ws.roomId = null;

    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        if (ws.roomId) {
          const room = rooms.get(ws.roomId) || [];
          for (const peer of room) {
            if (peer !== ws && peer.readyState === 1) peer.send(data, { binary: true });
          }
        }
        return;
      }

      let msg;
      try { msg = JSON.parse(data); } catch { return; }

      if (msg.type === 'join') {
        const roomId = msg.roomId;
        if (!rooms.has(roomId)) rooms.set(roomId, []);
        const room = rooms.get(roomId);

        if (room.length >= 2) {
          ws.send(JSON.stringify({ type: 'error', message: '방이 꽉 찼어요 (최대 2명)' }));
          return;
        }

        room.push(ws);
        ws.roomId = roomId;
        ws.send(JSON.stringify({ type: 'joined', roomId, peers: room.length, serverIP: LOCAL_IP }));

        if (room.length === 2) {
          room[0].send(JSON.stringify({ type: 'peer_joined' }));
        }
        return;
      }

      if (ws.roomId) {
        const room = rooms.get(ws.roomId) || [];
        for (const peer of room) {
          if (peer !== ws && peer.readyState === 1) {
            peer.send(JSON.stringify(msg));
          }
        }
      }
    });

    ws.on('close', () => {
      if (!ws.roomId) return;
      const room = rooms.get(ws.roomId);
      if (!room) return;
      const remaining = room.filter(p => p !== ws);
      if (remaining.length === 0) {
        rooms.delete(ws.roomId);
      } else {
        rooms.set(ws.roomId, remaining);
        remaining[0].send(JSON.stringify({ type: 'peer_left' }));
      }
    });
  });

  httpServer.listen(PORT, () => {
    console.log(`MeercopP2P 서버 실행 중: http://localhost:${PORT}`);
    console.log(`다른 컴퓨터 접속: http://${LOCAL_IP}:${PORT}`);
  });
}

// ─── BrowserWindow 생성 ───────────────────────────────────────
function createWindow() {
  mainWindow = new BrowserWindow({
    width: 960,
    height: 780,
    minWidth: 480,
    minHeight: 500,
    title: 'MeercopP2P',
    icon: getIconPath(),
    backgroundColor: '#1a1a2e',
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
    },
    show: false,
  });

  mainWindow.loadURL(`http://localhost:${PORT}`);

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
  });

  // 외부 링크는 브라우저에서 열기
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });

  mainWindow.on('close', (e) => {
    if (!app.isQuitting) {
      e.preventDefault();
      mainWindow.hide();
    }
  });
}

// ─── 아이콘 경로 ──────────────────────────────────────────────
function getIconPath() {
  const ico = getResourcePath('client', 'icon.ico');
  const jpg = getResourcePath('client', 'meercat.jpg');
  const svg = getResourcePath('client', 'favicon.svg');
  if (fs.existsSync(ico)) return ico;
  if (fs.existsSync(jpg)) return jpg;
  return svg;
}

// ─── 트레이 ──────────────────────────────────────────────────
function createTray() {
  const iconPath = getIconPath();
  let trayIcon;

  try {
    trayIcon = nativeImage.createFromPath(iconPath);
    if (trayIcon.isEmpty()) throw new Error('empty');
    trayIcon = trayIcon.resize({ width: 16, height: 16 });
  } catch {
    trayIcon = nativeImage.createEmpty();
  }

  tray = new Tray(trayIcon);
  tray.setToolTip('MeercopP2P');

  const menu = Menu.buildFromTemplate([
    {
      label: 'MeercopP2P 열기',
      click: () => {
        if (mainWindow) { mainWindow.show(); mainWindow.focus(); }
      }
    },
    {
      label: '업데이트 확인',
      click: () => {
        if (app.isPackaged) {
          autoUpdater.checkForUpdatesAndNotify().catch(() => {});
        } else {
          dialog.showMessageBox({ message: '개발 모드에서는 업데이트를 확인할 수 없어요.' });
        }
      }
    },
    { type: 'separator' },
    {
      label: '종료',
      click: () => {
        app.isQuitting = true;
        app.quit();
      }
    }
  ]);

  tray.setContextMenu(menu);

  tray.on('double-click', () => {
    if (mainWindow) { mainWindow.show(); mainWindow.focus(); }
  });
}

// ─── 앱 생명주기 ──────────────────────────────────────────────
app.whenReady().then(() => {
  startServer();

  // 서버가 준비될 때까지 잠깐 대기 후 창 열기
  setTimeout(() => {
    createWindow();
    createTray();
    setupAutoUpdater();
  }, 500);
});

app.on('window-all-closed', () => {
  // 트레이에 남기므로 macOS 외에도 종료 안 함
  // app.quit() 은 트레이 메뉴에서만
});

app.on('activate', () => {
  if (mainWindow) { mainWindow.show(); mainWindow.focus(); }
});

app.on('before-quit', () => {
  app.isQuitting = true;
  if (httpServer) httpServer.close();
});
