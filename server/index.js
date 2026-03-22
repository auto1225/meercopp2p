const { WebSocketServer } = require('ws');
const http = require('http');
const fs   = require('fs');
const path = require('path');
const os   = require('os');

const PORT       = process.env.PORT || 3001;
const CLIENT_DIR = path.join(__dirname, '..', 'client');

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };

const httpServer = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');

  if (req.url === '/favicon.ico') { res.writeHead(204); res.end(); return; }

  if (req.url === '/ip') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ip: LOCAL_IP }));
    return;
  }

  // 정적 파일 서빙
  const filePath = path.join(CLIENT_DIR, req.url === '/' ? 'index.html' : req.url);
  fs.readFile(filePath, (err, data) => {
    if (err) {
      console.error('파일 못 찾음:', filePath, err.message);
      res.writeHead(404); res.end('Not found'); return;
    }
    const ext  = path.extname(filePath);
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    res.end(data);
  });
});

const wss = new WebSocketServer({ server: httpServer });

function getLocalIP() {
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name]) {
      if (net.family === 'IPv4' && !net.internal) return net.address;
    }
  }
  return 'localhost';
}
const LOCAL_IP = getLocalIP();

// rooms: { roomId: [ws1, ws2] }
const rooms = new Map();

wss.on('connection', (ws) => {
  ws.roomId = null;

  ws.on('message', (data, isBinary) => {
    // 바이너리(파일 청크)는 그대로 릴레이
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
    try {
      msg = JSON.parse(data);
    } catch {
      return;
    }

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

      // 두 번째 사람이 들어오면 첫 번째에게 알림
      if (room.length === 2) {
        room[0].send(JSON.stringify({ type: 'peer_joined' }));
      }
      return;
    }

    // 같은 방 상대에게 신호 전달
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
  console.log(`서버 실행 중: http://localhost:${PORT}`);
  console.log(`클라이언트 폴더: ${CLIENT_DIR}`);
  console.log(`다른 컴퓨터 접속 주소: http://${LOCAL_IP}:${PORT}`);
});
