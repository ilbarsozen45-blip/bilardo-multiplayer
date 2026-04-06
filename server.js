const express = require("express");
const http = require("http");
const cors = require("cors");
const { Server } = require("socket.io");

const app = express();
app.use(cors());
app.use(express.json({ limit: "1mb" }));

const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: "*",
    methods: ["GET", "POST"]
  }
});

const PORT = process.env.PORT || 3000;
const MAX_PLAYERS = 6;
const TABLE_LIMIT = 300;
const CHAT_LIMIT = 140;
const SCORE_TO_WIN = 10;

const TABLE_W = 980;
const TABLE_H = 560;
const BALL_R = 12;
const FRICTION = 0.992;
const MIN_VEL = 0.028;
const BOUNCE = 0.96;
const COLLISION_DAMP = 0.998;
const SIM_MAX_STEPS = 3600;
const FRAME_EVERY = 4;

const tables = new Map();
const socketToPlayer = new Map();

function uid(prefix = "id") {
  return `${prefix}_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`;
}

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

function sanitizeName(name) {
  return String(name || "")
    .trim()
    .replace(/[<>]/g, "")
    .replace(/\s+/g, " ")
    .slice(0, 20);
}

function sanitizeText(text) {
  return String(text || "")
    .trim()
    .replace(/[<>]/g, "")
    .replace(/\s+/g, " ")
    .slice(0, 220);
}

function now() {
  return Date.now();
}

function baseBalls() {
  return [
    { id: "cue", color: "#ffffff", x: TABLE_W * 0.28, y: TABLE_H * 0.5, vx: 0, vy: 0 },
    { id: "red", color: "#ef4c5a", x: TABLE_W * 0.68, y: TABLE_H * 0.43, vx: 0, vy: 0 },
    { id: "yellow", color: "#ffd34f", x: TABLE_W * 0.74, y: TABLE_H * 0.57, vx: 0, vy: 0 }
  ];
}

function createTable(owner) {
  const id = uid("table");
  return {
    id,
    createdAt: now(),
    updatedAt: now(),
    status: "playing",
    targetScore: SCORE_TO_WIN,
    players: [owner],
    turnIndex: 0,
    phase: "aiming",
    shotLock: false,
    winnerId: null,
    lastAction: `${owner.nickname} masayı oluşturdu.`,
    game: {
      balls: baseBalls(),
      cushionCount: 0,
      hitRed: false,
      hitYellow: false,
      shotNo: 0
    },
    chat: []
  };
}

function serializeTable(table) {
  return {
    id: table.id,
    createdAt: table.createdAt,
    updatedAt: table.updatedAt,
    status: table.status,
    targetScore: table.targetScore,
    players: table.players.map(p => ({
      id: p.id,
      nickname: p.nickname,
      score: p.score,
      connected: p.connected,
      joinedAt: p.joinedAt
    })),
    turnIndex: table.turnIndex,
    turnPlayerId: table.players[table.turnIndex] ? table.players[table.turnIndex].id : null,
    phase: table.phase,
    winnerId: table.winnerId,
    lastAction: table.lastAction,
    game: {
      balls: table.game.balls.map(b => ({
        id: b.id,
        color: b.color,
        x: b.x,
        y: b.y,
        vx: b.vx,
        vy: b.vy
      })),
      cushionCount: table.game.cushionCount,
      hitRed: table.game.hitRed,
      hitYellow: table.game.hitYellow,
      shotNo: table.game.shotNo
    },
    chat: table.chat.slice(-CHAT_LIMIT)
  };
}

function lobbySnapshot() {
  const arr = [];
  for (const table of tables.values()) {
    arr.push({
      id: table.id,
      status: table.status,
      playerCount: table.players.length,
      targetScore: table.targetScore,
      players: table.players.map(p => ({ nickname: p.nickname, score: p.score, id: p.id })),
      turnPlayerId: table.players[table.turnIndex] ? table.players[table.turnIndex].id : null,
      updatedAt: table.updatedAt
    });
  }
  arr.sort((a, b) => b.updatedAt - a.updatedAt);
  return arr;
}

function emitLobby() {
  io.emit("lobbyUpdate", lobbySnapshot());
}

function getTable(tableId) {
  if (!tableId) return null;
  return tables.get(tableId) || null;
}

function findPlayer(table, playerId) {
  return table.players.find(p => p.id === playerId) || null;
}

function ensureTurnIndex(table) {
  if (!table.players.length) {
    table.turnIndex = 0;
    return;
  }
  if (table.turnIndex >= table.players.length) table.turnIndex = 0;
  if (table.turnIndex < 0) table.turnIndex = 0;
}

function allStopped(balls) {
  for (const b of balls) {
    if (Math.abs(b.vx) > MIN_VEL || Math.abs(b.vy) > MIN_VEL) return false;
  }
  return true;
}

function wallBounce(ball, out) {
  const left = BALL_R;
  const right = TABLE_W - BALL_R;
  const top = BALL_R;
  const bottom = TABLE_H - BALL_R;

  let wall = null;

  if (ball.x < left) {
    ball.x = left;
    ball.vx *= -BOUNCE;
    wall = "L";
  } else if (ball.x > right) {
    ball.x = right;
    ball.vx *= -BOUNCE;
    wall = "R";
  }

  if (ball.y < top) {
    ball.y = top;
    ball.vy *= -BOUNCE;
    wall = wall ? `${wall}T` : "T";
  } else if (ball.y > bottom) {
    ball.y = bottom;
    ball.vy *= -BOUNCE;
    wall = wall ? `${wall}B` : "B";
  }

  if (out && wall) {
    out.push(wall);
  }
}

function ballCollision(a, b) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const dist = Math.hypot(dx, dy);
  const minDist = BALL_R * 2;
  if (dist <= 0 || dist >= minDist) return false;

  const nx = dx / dist;
  const ny = dy / dist;
  const overlap = minDist - dist;

  a.x -= nx * overlap * 0.5;
  a.y -= ny * overlap * 0.5;
  b.x += nx * overlap * 0.5;
  b.y += ny * overlap * 0.5;

  const tx = -ny;
  const ty = nx;

  const dpTanA = a.vx * tx + a.vy * ty;
  const dpTanB = b.vx * tx + b.vy * ty;

  const dpNormA = a.vx * nx + a.vy * ny;
  const dpNormB = b.vx * nx + b.vy * ny;

  const m1 = dpNormB;
  const m2 = dpNormA;

  a.vx = (tx * dpTanA + nx * m1) * COLLISION_DAMP;
  a.vy = (ty * dpTanA + ny * m1) * COLLISION_DAMP;
  b.vx = (tx * dpTanB + nx * m2) * COLLISION_DAMP;
  b.vy = (ty * dpTanB + ny * m2) * COLLISION_DAMP;

  return true;
}

function copyBalls(balls) {
  return balls.map(b => ({ ...b }));
}

function runCaromSimulation(inputBalls, angle, power) {
  const balls = copyBalls(inputBalls);
  const cue = balls.find(b => b.id === "cue");
  const red = balls.find(b => b.id === "red");
  const yellow = balls.find(b => b.id === "yellow");

  const p = clamp(power, 0, 1);
  const speed = 23 * p;
  cue.vx = Math.cos(angle) * speed;
  cue.vy = Math.sin(angle) * speed;

  const frames = [];
  let cushionCount = 0;
  let hitRed = false;
  let hitYellow = false;
  let lastWallTag = "";

  for (let step = 0; step < SIM_MAX_STEPS; step++) {
    const cueWalls = [];

    for (const b of balls) {
      b.x += b.vx;
      b.y += b.vy;
      b.vx *= FRICTION;
      b.vy *= FRICTION;
      if (Math.abs(b.vx) < MIN_VEL) b.vx = 0;
      if (Math.abs(b.vy) < MIN_VEL) b.vy = 0;
    }

    wallBounce(cue, cueWalls);
    wallBounce(red);
    wallBounce(yellow);

    if (cueWalls.length) {
      const tag = cueWalls.join("+");
      if (tag !== lastWallTag) {
        cushionCount += 1;
      }
      lastWallTag = tag;
    } else {
      lastWallTag = "";
    }

    if (ballCollision(cue, red)) hitRed = true;
    if (ballCollision(cue, yellow)) hitYellow = true;
    ballCollision(red, yellow);

    if (step % FRAME_EVERY === 0) {
      frames.push({
        balls: balls.map(b => ({ id: b.id, x: b.x, y: b.y }))
      });
    }

    if (allStopped(balls)) break;
  }

  for (const b of balls) {
    b.vx = 0;
    b.vy = 0;
  }

  const valid = hitRed && hitYellow && cushionCount >= 3;

  return {
    valid,
    cushionCount,
    hitRed,
    hitYellow,
    frames,
    finalBalls: balls
  };
}

function advanceTurn(table) {
  if (!table.players.length) {
    table.turnIndex = 0;
    return;
  }
  table.turnIndex = (table.turnIndex + 1) % table.players.length;
}

function broadcastTable(table) {
  io.to(table.id).emit("tableUpdate", serializeTable(table));
  emitLobby();
}

function removePlayerFromTable(table, playerId, reason = "Ayrıldı") {
  const idx = table.players.findIndex(p => p.id === playerId);
  if (idx === -1) return;
  const nickname = table.players[idx].nickname;
  table.players.splice(idx, 1);

  if (!table.players.length) {
    tables.delete(table.id);
    emitLobby();
    return;
  }

  if (table.turnIndex >= idx && table.turnIndex > 0) {
    table.turnIndex -= 1;
  }
  ensureTurnIndex(table);

  if (table.winnerId && !table.players.find(p => p.id === table.winnerId)) {
    table.winnerId = null;
    table.status = "playing";
  }

  table.updatedAt = now();
  table.lastAction = `${nickname} ${reason}.`;
}

function attachApiRoutes() {
  app.get("/health", (_req, res) => {
    res.json({ ok: true, tables: tables.size, now: Date.now() });
  });

  app.get("/tables", (_req, res) => {
    res.json(lobbySnapshot());
  });
}

attachApiRoutes();

io.on("connection", socket => {
  socket.emit("connected", {
    socketId: socket.id,
    now: Date.now()
  });

  socket.emit("lobbyUpdate", lobbySnapshot());

  socket.on("createTable", (payload = {}, cb = () => {}) => {
    try {
      const nickname = sanitizeName(payload.nickname);
      if (nickname.length < 2) {
        cb({ ok: false, error: "Geçerli nickname gerekli." });
        return;
      }

      if (tables.size >= TABLE_LIMIT) {
        cb({ ok: false, error: "Sunucuda masa limiti dolu." });
        return;
      }

      const player = {
        id: uid("player"),
        socketId: socket.id,
        nickname,
        score: 0,
        joinedAt: now(),
        connected: true
      };

      const table = createTable(player);
      tables.set(table.id, table);

      socketToPlayer.set(socket.id, { tableId: table.id, playerId: player.id });
      socket.join(table.id);
      broadcastTable(table);

      cb({
        ok: true,
        tableId: table.id,
        playerId: player.id,
        table: serializeTable(table)
      });
    } catch (error) {
      cb({ ok: false, error: "Masa oluşturulamadı." });
    }
  });

  socket.on("joinTable", (payload = {}, cb = () => {}) => {
    try {
      const nickname = sanitizeName(payload.nickname);
      const tableId = String(payload.tableId || "").trim();

      if (nickname.length < 2) {
        cb({ ok: false, error: "Geçerli nickname gerekli." });
        return;
      }

      const table = getTable(tableId);
      if (!table) {
        cb({ ok: false, error: "Masa bulunamadı." });
        return;
      }

      if (table.players.length >= MAX_PLAYERS) {
        cb({ ok: false, error: "Masa dolu." });
        return;
      }

      const existingBySocket = table.players.find(p => p.socketId === socket.id);
      if (existingBySocket) {
        socketToPlayer.set(socket.id, { tableId: table.id, playerId: existingBySocket.id });
        socket.join(table.id);
        cb({ ok: true, tableId: table.id, playerId: existingBySocket.id, table: serializeTable(table) });
        return;
      }

      const player = {
        id: uid("player"),
        socketId: socket.id,
        nickname,
        score: 0,
        joinedAt: now(),
        connected: true
      };

      table.players.push(player);
      table.updatedAt = now();
      table.lastAction = `${nickname} masaya katıldı.`;
      ensureTurnIndex(table);

      socketToPlayer.set(socket.id, { tableId: table.id, playerId: player.id });
      socket.join(table.id);

      broadcastTable(table);

      cb({ ok: true, tableId: table.id, playerId: player.id, table: serializeTable(table) });
    } catch (error) {
      cb({ ok: false, error: "Masaya katılım hatası." });
    }
  });

  socket.on("leaveTable", (_payload = {}, cb = () => {}) => {
    try {
      const link = socketToPlayer.get(socket.id);
      if (!link) {
        cb({ ok: true });
        return;
      }

      const table = getTable(link.tableId);
      if (!table) {
        socketToPlayer.delete(socket.id);
        cb({ ok: true });
        return;
      }

      removePlayerFromTable(table, link.playerId, "masadan ayrıldı");
      socket.leave(link.tableId);
      socketToPlayer.delete(socket.id);

      if (tables.has(link.tableId)) {
        broadcastTable(table);
      }

      cb({ ok: true });
    } catch (error) {
      cb({ ok: false, error: "Masadan çıkış hatası." });
    }
  });

  socket.on("chat", (payload = {}, cb = () => {}) => {
    try {
      const link = socketToPlayer.get(socket.id);
      if (!link) {
        cb({ ok: false, error: "Masada değilsin." });
        return;
      }

      const table = getTable(link.tableId);
      if (!table) {
        cb({ ok: false, error: "Masa bulunamadı." });
        return;
      }

      const player = findPlayer(table, link.playerId);
      if (!player) {
        cb({ ok: false, error: "Oyuncu bulunamadı." });
        return;
      }

      const text = sanitizeText(payload.text);
      if (!text) {
        cb({ ok: false, error: "Boş mesaj gönderilemez." });
        return;
      }

      table.chat.push({
        id: uid("msg"),
        playerId: player.id,
        nickname: player.nickname,
        text,
        ts: now()
      });

      if (table.chat.length > CHAT_LIMIT) {
        table.chat.splice(0, table.chat.length - CHAT_LIMIT);
      }

      table.updatedAt = now();
      io.to(table.id).emit("chatUpdate", table.chat);
      cb({ ok: true });
    } catch (error) {
      cb({ ok: false, error: "Mesaj gönderilemedi." });
    }
  });

  socket.on("shot", (payload = {}, cb = () => {}) => {
    try {
      const link = socketToPlayer.get(socket.id);
      if (!link) {
        cb({ ok: false, error: "Masada değilsin." });
        return;
      }

      const table = getTable(link.tableId);
      if (!table) {
        cb({ ok: false, error: "Masa bulunamadı." });
        return;
      }

      if (table.status !== "playing") {
        cb({ ok: false, error: "Oyun bitmiş." });
        return;
      }

      if (table.shotLock) {
        cb({ ok: false, error: "Şu anda bir atış işleniyor." });
        return;
      }

      ensureTurnIndex(table);
      const turnPlayer = table.players[table.turnIndex];
      if (!turnPlayer || turnPlayer.id !== link.playerId) {
        cb({ ok: false, error: "Sıra sende değil." });
        return;
      }

      const angle = Number(payload.angle);
      const power = Number(payload.power);
      if (!Number.isFinite(angle) || !Number.isFinite(power)) {
        cb({ ok: false, error: "Geçersiz atış parametresi." });
        return;
      }

      table.shotLock = true;
      table.phase = "moving";
      table.game.shotNo += 1;
      table.updatedAt = now();
      table.lastAction = `${turnPlayer.nickname} atış yaptı.`;

      const result = runCaromSimulation(table.game.balls, angle, power);
      table.game.balls = result.finalBalls;
      table.game.cushionCount = result.cushionCount;
      table.game.hitRed = result.hitRed;
      table.game.hitYellow = result.hitYellow;

      if (result.valid) {
        turnPlayer.score += 1;
        table.lastAction = `${turnPlayer.nickname} geçerli 3 bant yaptı (+1).`;
      } else {
        advanceTurn(table);
        const next = table.players[table.turnIndex];
        table.lastAction = `${turnPlayer.nickname} geçersiz vuruş yaptı. Sıra: ${next ? next.nickname : "-"}.`;
      }

      let winner = null;
      for (const p of table.players) {
        if (p.score >= table.targetScore) {
          winner = p;
          break;
        }
      }

      if (winner) {
        table.status = "finished";
        table.phase = "finished";
        table.winnerId = winner.id;
        table.lastAction = `${winner.nickname} oyunu kazandı.`;
      } else {
        table.status = "playing";
        table.phase = "aiming";
      }

      table.updatedAt = now();
      table.shotLock = false;

      io.to(table.id).emit("shotAnimation", {
        shotNo: table.game.shotNo,
        tableId: table.id,
        frames: result.frames,
        result: {
          valid: result.valid,
          cushionCount: result.cushionCount,
          hitRed: result.hitRed,
          hitYellow: result.hitYellow,
          byPlayerId: turnPlayer.id
        }
      });

      broadcastTable(table);

      cb({ ok: true, result: { valid: result.valid, cushionCount: result.cushionCount, hitRed: result.hitRed, hitYellow: result.hitYellow } });
    } catch (error) {
      const link = socketToPlayer.get(socket.id);
      if (link) {
        const table = getTable(link.tableId);
        if (table) {
          table.shotLock = false;
          table.phase = "aiming";
          table.updatedAt = now();
          broadcastTable(table);
        }
      }
      cb({ ok: false, error: "Atış işleme hatası." });
    }
  });

  socket.on("requestTable", (payload = {}, cb = () => {}) => {
    const tableId = String(payload.tableId || "").trim();
    const table = getTable(tableId);
    if (!table) {
      cb({ ok: false, error: "Masa bulunamadı." });
      return;
    }
    cb({ ok: true, table: serializeTable(table) });
  });

  socket.on("disconnect", () => {
    const link = socketToPlayer.get(socket.id);
    if (!link) return;

    const table = getTable(link.tableId);
    socketToPlayer.delete(socket.id);

    if (!table) {
      emitLobby();
      return;
    }

    removePlayerFromTable(table, link.playerId, "bağlantısı koptu");
    if (tables.has(link.tableId)) {
      broadcastTable(table);
    }
  });
});

server.listen(PORT, () => {
  console.log(`Carom server running on port ${PORT}`);
});