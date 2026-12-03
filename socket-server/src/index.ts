import { Server, Socket } from "socket.io";
import { PrismaClient } from "@prisma/client";
import cron from "node-cron";
import { createHmac, timingSafeEqual } from "node:crypto";
import { purposeKey } from "./keys";
import { registerChatJump } from "./chat-jump";

const prisma = new PrismaClient(); // Initialize Prisma client for database operations

const io = new Server(Number(process.env.PORT || 6060), {
  cors: {
    origin: [process.env.NEXTAUTH_URL || "http://localhost:3000", process.env.SLIDEV_ORIGIN].filter(Boolean) as string[],
  },
  // A connection that has not joined with a valid ticket is dropped after 5 s.
  connectTimeout: 5000,
});

// Only the authenticated application can mint a short-lived socket ticket.
const roomKey = (courseId: string, classId: string) => courseId + ':' + classId;
// A ceiling on open sockets that passed the ticket check, so connections without a
// valid ticket cannot fill it and stop live updates for everyone.
const MAX_SOCKETS = Number(process.env.MAX_SOCKETS || 1000);
let ticketed = 0;
io.use(async (socket, next) => {
  if (ticketed >= MAX_SOCKETS) return next(new Error('Too many connections'));
  try {
    const ticket = socket.handshake.auth.ticket;
    const [payload, signature] = typeof ticket === 'string' ? ticket.split('.') : [];
    if (!payload || !signature) throw new Error('Missing socket ticket');
    // The ticket names its type; each type has its own key, so one cannot pass as another.
    const claimed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    const key = claimed?.typ === 'projection' ? purposeKey('projection-ticket')
      : claimed?.typ === 'socket' ? purposeKey('socket-ticket') : null;
    if (!key) throw new Error('Unknown ticket type');
    const expected = createHmac('sha256', key).update(payload).digest('base64url');
    const a = Buffer.from(signature);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !timingSafeEqual(a, b)) throw new Error('Invalid ticket');
    const data = claimed;
    if (typeof data.expires !== 'number' || data.expires < Date.now() ||
        typeof data.courseId !== 'string' || typeof data.classId !== 'string' ||
        (data.typ === 'projection' && data.projection !== true) ||
        (data.typ === 'socket' &&
          (typeof data.userId !== 'string' || typeof data.admin !== 'boolean'))) throw new Error('Expired ticket');
    const selected = await prisma.class.findFirst({
      where: { id: data.classId, courseId: data.courseId },
    });
    if (!selected) throw new Error('Unknown class session');
    if (data.typ === 'socket') {
      const user = await prisma.user.findUnique({ where: { id: data.userId } });
      if (!user) throw new Error('Unknown user');
      if (!data.admin) {
        const roster = await prisma.rosterEntry.findUnique({
          where: { courseId_userId: { courseId: data.courseId, userId: data.userId } },
        });
        if (!roster?.active) throw new Error('Inactive roster entry');
      }
    }
    socket.data.courseId = data.courseId;
    socket.data.classId = data.classId;
    // A projection socket only receives refresh notices; it is not an instructor.
    socket.data.projection = data.typ === 'projection';
    socket.data.userId = data.typ === 'socket' ? data.userId : undefined;
    socket.data.admin = data.typ === 'socket' && data.admin === true;
    next();
  } catch { next(new Error('Socket authentication failed')); }
});

// Auto-start scheduled classes every minute
cron.schedule("* * * * *", async () => {
  const secret = purposeKey("session-expiry");
  if (secret) {
    const body = JSON.stringify({ timestamp: Date.now() });
    const signature = createHmac('sha256', secret).update(body).digest('hex');
    try {
      await fetch(process.env.APP_INTERNAL_URL || 'http://app:3000/api/internal/expire-sessions', {
        method: 'POST', body, headers: { 'Content-Type': 'application/json',
          'X-CheckHen-Signature': signature }, signal: AbortSignal.timeout(10000),
      });
    } catch (error) { console.error('Session expiry request failed', error); }
  }
  // A demo has no schedule: its sessions come from the seed, and visitors must not be
  // able to make the server create sessions on its own.
  if (process.env.CHECKHEN_DEMO === "1" && process.env.CHECKHEN_MODE === "hosted") return;
  const now = new Date();
  const dayOfWeek = now.getDay();
  const hhmm = `${now.getHours().toString().padStart(2, "0")}:${now.getMinutes().toString().padStart(2, "0")}`;

  const templates = await prisma.classTemplate.findMany({
    where: { daysOfWeek: { has: dayOfWeek }, startTime: hhmm },
  });

  for (const t of templates) {
    // Avoid double-creating if one was already started in this minute window
    const recentClass = await prisma.class.findFirst({
      where: {
        templateId: t.id,
        createdAt: { gte: new Date(now.getTime() - 60000) },
      },
    });
    if (!recentClass) {
      await prisma.class.create({
        data: {
          name: t.name,
          duration: t.duration,
          color: t.color,
          templateId: t.id,
          courseId: t.courseId,
        },
      });
      console.log(`[cron] Auto-started class "${t.name}" from template ${t.id}`);
    }
  }
});

// Join only after scope and roster validation. Client messages cannot request broadcasts.
io.on("connection", socket => {
  ticketed += 1;
  socket.on("disconnect", () => { ticketed -= 1; });
  const room = roomKey(socket.data.courseId, socket.data.classId);
  socket.join(room);
  registerChatJump(socket, (event, payload) => io.to(room).emit(event, payload));
  if (!socket.data.admin && socket.data.userId) {
    socket.on("exam-heartbeat", async () => {
      const url = process.env.PORTAL_AGENT_URL;
      const secret = process.env.PORTAL_CONTROL_SECRET;
      if (!url || !secret) return;
      // The classroom proxy sets X-Real-IP; the agent credits the heartbeat to the
      // device bound to that address, so only the exam device's page counts.
      const header = socket.handshake.headers["x-real-ip"];
      const ip = Array.isArray(header) ? header[0] : header;
      if (!ip) return;
      // One forwarded heartbeat per device per interval, however many sockets it opens.
      const key = `${room}:${socket.data.userId}:${ip}`;
      const now = Date.now();
      if (now - (lastHeartbeat.get(key) ?? 0) < HEARTBEAT_INTERVAL_MS) return;
      lastHeartbeat.set(key, now);
      const body = JSON.stringify({ courseId: socket.data.courseId,
        classId: socket.data.classId, userId: socket.data.userId, ip, action: "exam-heartbeat",
        timestamp: now });
      const signature = createHmac("sha256", secret).update(body).digest("hex");
      try {
        await fetch(`${url.replace(/\/$/, "")}/exam-heartbeat`, { method: "POST", body,
          headers: { "Content-Type": "application/json", "X-CheckHen-Signature": signature },
          signal: AbortSignal.timeout(3000) });
      } catch { /* The AP station monitor remains independent of the socket. */ }
    });
  }
});

const HEARTBEAT_INTERVAL_MS = 4000;
const lastHeartbeat = new Map<string, number>();
setInterval(() => {
  const cutoff = Date.now() - HEARTBEAT_INTERVAL_MS;
  for (const [key, sent] of lastHeartbeat) if (sent < cutoff) lastHeartbeat.delete(key);
}, 60000);

const notifications: Record<string, string> = {
  HAND_RAISED: "user-hand-update", HAND_LOWERED: "user-hand-update",
  HAND_ACKNOWLEDGED: "check-raised-hands", HAND_RATED: "check-raised-hands",
  CHAT_MESSAGE: "fetch-messages", CHAT_HIDDEN: "fetch-messages", CHAT_NAME_CHANGED: "fetch-messages",
  PACE_SIGNAL: "pace-signal-update",
  PACE_RESET: "pace-signals-reset",
  EXAM_STARTED: "exam-status-update", EXAM_ENDED: "exam-status-update",
  EXAM_FAILED: "exam-status-update", EXAM_EXCUSED: "exam-status-update",
  // Answers only refresh the instructor's tally; students listen for open and close.
  CHECK_OPENED: "check-update", CHECK_CLOSED: "check-update", CHECK_ANSWERED: "check-answer",
};
let cursor = new Date();
let cursorId = "";
let polling = false;
setInterval(async () => {
  if (polling) return;
  polling = true;
  try {
    const events = await prisma.participationEvent.findMany({
      where: { OR: [{ createdAt: { gt: cursor } }, { createdAt: cursor, id: { gt: cursorId } }] },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }], take: 500,
    });
    for (const event of events) {
      cursor = event.createdAt;
      cursorId = event.id;
      const notification = notifications[event.kind];
      if (notification) io.to(roomKey(event.courseId, event.classId)).emit(notification, { classId: event.classId });
    }
  } catch (error) {
    console.error("Socket event polling failed", error);
  } finally {
    polling = false;
  }
}, 200);
