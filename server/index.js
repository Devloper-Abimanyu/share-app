import "dotenv/config";
import bcrypt from "bcryptjs";
import cookieParser from "cookie-parser";
import cors from "cors";
import express from "express";
import { rateLimit } from "express-rate-limit";
import helmet from "helmet";
import jwt from "jsonwebtoken";
import pg from "pg";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { Server } from "socket.io";

const { Pool } = pg;
const port = Number(process.env.PORT ?? 3001);
const maxAttachmentBytes = 50 * 1024 * 1024;
const maxCallParticipants = 6;
const supportInviteLifetimeMs = 10 * 60 * 1000;
const jwtSecret = process.env.JWT_SECRET;
const cookieName = "orbit_session";
const tokenLifetime = "7d";

if (!jwtSecret || jwtSecret.length < 32) {
  throw new Error("JWT_SECRET must be set to a random value of at least 32 characters.");
}

const pool = new Pool(process.env.DATABASE_URL
  ? { connectionString: process.env.DATABASE_URL }
  : {
      host: process.env.PGHOST ?? "localhost",
      port: Number(process.env.PGPORT ?? 5433),
      database: process.env.PGDATABASE ?? "chatapp",
      user: process.env.PGUSER ?? "chat",
      password: process.env.PGPASSWORD ?? "chat",
    });
pool.on("error", (error) => console.error("Unexpected PostgreSQL pool error:", error));
const app = express();
const httpServer = createServer(app);

const clientOrigins = new Set([
  ...(process.env.CLIENT_ORIGIN ?? "https://orbit-chat.ibotsdeveloper.workers.dev")
    .split(",")
    .map((origin) => origin.trim().replace(/\/+$/, ""))
    .filter(Boolean),
  "https://orbit-chat.ibotsdeveloper.workers.dev",
  "http://localhost:5173" // Local development
]);
const cookieSameSite = process.env.COOKIE_SAME_SITE ?? "lax";
if (!["lax", "none", "strict"].includes(cookieSameSite)) {
  throw new Error("COOKIE_SAME_SITE must be lax, none, or strict.");
}
const io = new Server(httpServer, {
  cors: { origin: [...clientOrigins], credentials: true },
  allowRequest: (request, callback) => {
    const origin = request.headers.origin;
    callback(null, !origin || clientOrigins.has(origin));
  },
});

app.use(helmet());
app.use(cors({ origin: [...clientOrigins], credentials: true }));
app.use(express.json({ limit: "32kb" }));
app.use(cookieParser());

const attachmentBodyParser = express.raw({
  type: "application/octet-stream",
  limit: maxAttachmentBytes,
});

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: "draft-8",
  legacyHeaders: false,
});
const supportInviteLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: "draft-8",
  legacyHeaders: false,
});
const supportConnectLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: "draft-8",
  legacyHeaders: false,
});

const asyncRoute = (handler) => (req, res, next) =>
  Promise.resolve(handler(req, res, next)).catch(next);

const issueToken = (user) =>
  jwt.sign(
    {
      sub: user.id,
      username: user.username,
      displayName: user.display_name,
      ver: user.auth_version ?? 0,
    },
    jwtSecret,
    { expiresIn: tokenLifetime },
  );

const publicUser = (user) => ({
  id: user.id,
  username: user.username,
  displayName: user.display_name,
  role: user.role,
});

const cookieOptions = {
  httpOnly: true,
  sameSite: cookieSameSite,
  secure: process.env.NODE_ENV === "production",
  maxAge: 7 * 24 * 60 * 60 * 1000,
  path: "/",
};

async function authenticate(req, res, next) {
  const token = req.cookies[cookieName];
  if (!token) return res.status(401).json({ error: "Please sign in to continue." });

  try {
    const payload = jwt.verify(token, jwtSecret);
    let result;
    try {
      result = await pool.query(
        "SELECT id, username, display_name, role, auth_version FROM users WHERE id = $1",
        [payload.sub],
      );
    } catch (error) {
      console.error("Could not authenticate socket connection:", error);
      return next(new Error("Chat service is unavailable."));
    }
    if (!result.rowCount) return res.status(401).json({ error: "Your session has expired." });
    if ((payload.ver ?? 0) !== result.rows[0].auth_version) {
      return res.status(401).json({ error: "Your session has expired." });
    }
    req.user = result.rows[0];
    next();
  } catch (error) {
    if (error instanceof jwt.JsonWebTokenError || error instanceof jwt.TokenExpiredError) {
      return res.status(401).json({ error: "Your session has expired." });
    }
    next(error);
  }
}

function requireAdmin(req, res, next) {
  if (req.user.role !== "admin") {
    return res.status(403).json({ error: "Administrator access is required." });
  }
  next();
}

async function withTransaction(work) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const value = await work(client);
    await client.query("COMMIT");
    return value;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function hasChatAccess(chatId, userId) {
  const result = await pool.query(
    "SELECT 1 FROM chat_members WHERE chat_id = $1 AND user_id = $2",
    [chatId, userId],
  );
  return result.rowCount > 0;
}

app.get("/api/health", asyncRoute(async (_req, res) => {
  await pool.query("SELECT 1");
  res.json({ status: "ok" });
}));

app.post("/api/auth/register", (_req, res) => {
  res.status(403).json({ error: "Account creation is restricted to administrators." });
});

app.post("/api/auth/login", authLimiter, asyncRoute(async (req, res) => {
  const username = String(req.body.username ?? "").trim().toLowerCase();
  const password = String(req.body.password ?? "");
  const result = await pool.query(
    "SELECT id, username, display_name, role, auth_version, password_hash FROM users WHERE username = $1",
    [username],
  );
  const user = result.rows[0];
  if (!user || !(await bcrypt.compare(password, user.password_hash))) {
    return res.status(401).json({ error: "Username or password is incorrect." });
  }
  res.cookie(cookieName, issueToken(user), cookieOptions).json({ user: publicUser(user) });
}));

app.post("/api/auth/logout", (_req, res) => {
  res.clearCookie(cookieName, { ...cookieOptions, maxAge: undefined }).status(204).end();
});

app.get("/api/me", authenticate, (req, res) => {
  res.json({ user: publicUser(req.user) });
});

app.get("/api/admin/users", authenticate, requireAdmin, asyncRoute(async (_req, res) => {
  const result = await pool.query(
    "SELECT id, username, display_name, role, created_at FROM users ORDER BY created_at",
  );
  res.json({ users: result.rows.map(publicUser) });
}));

app.post("/api/admin/users", authenticate, requireAdmin, asyncRoute(async (req, res) => {
  const username = String(req.body.username ?? "").trim().toLowerCase();
  const displayName = String(req.body.displayName ?? "").trim();
  const password = String(req.body.password ?? "");
  if (!/^[a-z0-9_]{3,24}$/.test(username)) {
    return res.status(400).json({ error: "Username must be 3–24 letters, numbers, or underscores." });
  }
  if (displayName.length < 1 || displayName.length > 48) {
    return res.status(400).json({ error: "Display name must be between 1 and 48 characters." });
  }
  if (password.length < 8 || password.length > 72) {
    return res.status(400).json({ error: "Password must be between 8 and 72 characters." });
  }
  try {
    const passwordHash = await bcrypt.hash(password, 12);
    const result = await pool.query(
      `INSERT INTO users (username, display_name, password_hash)
       VALUES ($1, $2, $3)
       RETURNING id, username, display_name, role, created_at`,
      [username, displayName, passwordHash],
    );
    res.status(201).json({ user: publicUser(result.rows[0]) });
  } catch (error) {
    if (error.code === "23505") return res.status(409).json({ error: "That username is already taken." });
    throw error;
  }
}));

app.patch("/api/admin/users/:userId", authenticate, requireAdmin, asyncRoute(async (req, res) => {
  const username = String(req.body.username ?? "").trim().toLowerCase();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(req.params.userId)) {
    return res.status(400).json({ error: "Choose a valid account." });
  }
  if (!/^[a-z0-9_]{3,24}$/.test(username)) {
    return res.status(400).json({ error: "Username must be 3–24 letters, numbers, or underscores." });
  }
  try {
    const result = await pool.query(
      `UPDATE users SET username = $1
       WHERE id = $2
       RETURNING id, username, display_name, role, created_at`,
      [username, req.params.userId],
    );
    if (!result.rowCount) return res.status(404).json({ error: "That account could not be found." });
    res.json({ user: publicUser(result.rows[0]) });
  } catch (error) {
    if (error.code === "23505") return res.status(409).json({ error: "That username is already taken." });
    throw error;
  }
}));

app.put("/api/admin/users/:userId/password", authenticate, requireAdmin, asyncRoute(async (req, res) => {
  const password = String(req.body.password ?? "");
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(req.params.userId)) {
    return res.status(400).json({ error: "Choose a valid account." });
  }
  if (password.length < 8 || password.length > 72) {
    return res.status(400).json({ error: "Passwords must be between 8 and 72 characters." });
  }
  const passwordHash = await bcrypt.hash(password, 12);
  const result = await pool.query(
    `UPDATE users SET password_hash = $1, auth_version = auth_version + 1
     WHERE id = $2
     RETURNING id, auth_version`,
    [passwordHash, req.params.userId],
  );
  if (!result.rowCount) return res.status(404).json({ error: "That account could not be found." });
  if (req.params.userId === req.user.id) {
    res.cookie(cookieName, issueToken({ ...req.user, auth_version: result.rows[0].auth_version }), cookieOptions);
  }
  res.json({ updated: true });
}));

app.get("/api/users", authenticate, asyncRoute(async (req, res) => {
  const search = String(req.query.search ?? "").trim().slice(0, 60);
  const result = await pool.query(
    `SELECT id, username, display_name
     FROM users
     WHERE id <> $1 AND ($2 = '' OR username ILIKE $3 OR display_name ILIKE $3)
     ORDER BY display_name
     LIMIT 100`,
    [req.user.id, search, `%${search}%`],
  );
  res.json({ users: result.rows.map(publicUser) });
}));

const meetingSelect = `SELECT m.id, m.title, m.kind, m.starts_at, m.created_at,
  EXISTS (SELECT 1 FROM support_invites si WHERE si.meeting_id = m.id) AS is_support,
  json_build_object(
    'id', host.id, 'username', host.username,
    'displayName', host.display_name, 'role', host.role
  ) AS host,
  COALESCE((
    SELECT json_agg(json_build_object(
      'id', invitee.id, 'username', invitee.username,
      'displayName', invitee.display_name, 'role', invitee.role
    ) ORDER BY invitee.display_name)
    FROM meeting_invitees mi
    JOIN users invitee ON invitee.id = mi.user_id
    WHERE mi.meeting_id = m.id
  ), '[]'::json) AS invitees
  FROM meetings m
  JOIN users host ON host.id = m.host_id`;

async function getMeeting(meetingId, database = pool) {
  const result = await database.query(`${meetingSelect} WHERE m.id = $1`, [meetingId]);
  return result.rows[0] ?? null;
}

app.get("/api/meetings", authenticate, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `${meetingSelect}
     WHERE m.host_id = $1 OR EXISTS (
       SELECT 1 FROM meeting_invitees mi
       WHERE mi.meeting_id = m.id AND mi.user_id = $1
     )
     ORDER BY m.starts_at`,
    [req.user.id],
  );
  res.json({ meetings: result.rows });
}));

app.get("/api/meetings/:meetingId", authenticate, asyncRoute(async (req, res) => {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(req.params.meetingId)) {
    return res.status(404).json({ error: "Meeting not found." });
  }
  const meeting = await getMeeting(req.params.meetingId);
  if (!meeting) return res.status(404).json({ error: "Meeting not found." });
  res.json({ meeting });
}));

app.post("/api/meetings", authenticate, asyncRoute(async (req, res) => {
  const title = String(req.body.title ?? "").trim();
  const instant = req.body.instant === true;
  const inviteeIds = req.body.inviteeIds;
  if (title.length < 1 || title.length > 80) {
    return res.status(400).json({ error: "Meeting name must be between 1 and 80 characters." });
  }
  if (!Array.isArray(inviteeIds) || inviteeIds.length > maxCallParticipants - 1 ||
      inviteeIds.some((id) => typeof id !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) ||
      new Set(inviteeIds).size !== inviteeIds.length || inviteeIds.includes(req.user.id)) {
    return res.status(400).json({ error: `Choose up to ${maxCallParticipants - 1} valid invitees.` });
  }
  let startsAt;
  if (instant) {
    startsAt = new Date();
  } else {
    startsAt = new Date(req.body.startsAt);
    if (typeof req.body.startsAt !== "string" || Number.isNaN(startsAt.getTime()) || startsAt <= new Date()) {
      return res.status(400).json({ error: "Choose a future meeting date and time." });
    }
  }

  const invitees = await pool.query(
    "SELECT id FROM users WHERE id = ANY($1::uuid[])",
    [inviteeIds],
  );
  if (invitees.rowCount !== inviteeIds.length) {
    return res.status(400).json({ error: "One or more selected invitees are unavailable." });
  }
  const meetingId = await withTransaction(async (client) => {
    const created = await client.query(
      `INSERT INTO meetings (host_id, title, starts_at, kind)
       VALUES ($1, $2, $3, $4)
       RETURNING id`,
      [req.user.id, title, startsAt, instant ? "instant" : "scheduled"],
    );
    if (inviteeIds.length) {
      await client.query(
        `INSERT INTO meeting_invitees (meeting_id, user_id)
         SELECT $1, unnest($2::uuid[])`,
        [created.rows[0].id, inviteeIds],
      );
    }
    return created.rows[0].id;
  });
  res.status(201).json({ meeting: await getMeeting(meetingId) });
}));

function hashSupportToken(token) {
  return createHash("sha256").update(token).digest("hex");
}

async function addSupportInvitee(client, meetingId, userId) {
  const alreadyAccepted = await client.query(
    `SELECT 1 FROM support_invitees
     WHERE meeting_id = $1 AND user_id = $2`,
    [meetingId, userId],
  );
  if (alreadyAccepted.rowCount) return;

  const acceptedCount = await client.query(
    "SELECT count(*) FROM support_invitees WHERE meeting_id = $1",
    [meetingId],
  );
  if (Number(acceptedCount.rows[0].count) >= maxCallParticipants - 1) {
    const error = new Error("This support session has reached its six-person limit.");
    error.status = 409;
    throw error;
  }
  await client.query(
    `INSERT INTO support_invitees (meeting_id, user_id)
     VALUES ($1, $2)`,
    [meetingId, userId],
  );
  await client.query(
    `INSERT INTO meeting_invitees (meeting_id, user_id)
     VALUES ($1, $2)`,
    [meetingId, userId],
  );
}

app.post("/api/support-sessions", authenticate, supportInviteLimiter, asyncRoute(async (req, res) => {
  const tokenHash = hashSupportToken(randomBytes(32).toString("base64url"));
  const sessionId = randomBytes(6).toString("hex").toUpperCase();
  const password = randomBytes(12).toString("base64url");
  const passwordHash = await bcrypt.hash(password, 12);
  const expiresAt = new Date(Date.now() + supportInviteLifetimeMs);
  const meetingId = await withTransaction(async (client) => {
    const created = await client.query(
      `INSERT INTO meetings (host_id, title, starts_at, kind)
       VALUES ($1, 'Orbit support session', now(), 'instant')
       RETURNING id`,
      [req.user.id],
    );
    const id = created.rows[0].id;
    await client.query(
      `INSERT INTO support_invites (token_hash, meeting_id, expires_at, session_id, password_hash)
       VALUES ($1, $2, $3, $4, $5)`,
      [tokenHash, id, expiresAt, sessionId, passwordHash],
    );
    return id;
  });
  res.status(201).json({
    sessionId,
    password,
    expiresAt,
    meeting: await getMeeting(meetingId),
  });
}));

app.post("/api/support-sessions/connect", authenticate, supportConnectLimiter, asyncRoute(async (req, res) => {
  const sessionId = String(req.body.sessionId ?? "").trim().toUpperCase();
  const password = String(req.body.password ?? "");
  if (!/^[0-9A-F]{12}$/.test(sessionId) || password.length < 1 || password.length > 128) {
    return res.status(401).json({ error: "The support ID or password is incorrect." });
  }

  const meetingId = await withTransaction(async (client) => {
    const result = await client.query(
      `SELECT si.meeting_id, si.expires_at, si.password_hash, m.host_id
       FROM support_invites si
       JOIN meetings m ON m.id = si.meeting_id
       WHERE si.session_id = $1
       FOR UPDATE OF si`,
      [sessionId],
    );
    const invite = result.rows[0];
    if (!invite || !invite.password_hash || !(await bcrypt.compare(password, invite.password_hash))) {
      const error = new Error("The support ID or password is incorrect.");
      error.status = 401;
      throw error;
    }
    if (new Date(invite.expires_at) <= new Date()) {
      const error = new Error("This support session has expired.");
      error.status = 410;
      throw error;
    }
    if (invite.host_id === req.user.id) {
      const error = new Error("You cannot connect to your own support session.");
      error.status = 400;
      throw error;
    }
    await addSupportInvitee(client, invite.meeting_id, req.user.id);
    return invite.meeting_id;
  });
  res.json({ meeting: await getMeeting(meetingId) });
}));

app.get("/api/chats", authenticate, asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT c.id, c.name, c.kind, c.created_at,
       (SELECT COALESCE(m.text, '[File] ' || a.file_name)
        FROM messages m
        LEFT JOIN message_attachments a ON a.message_id = m.id
        WHERE m.chat_id = c.id
        ORDER BY m.created_at DESC LIMIT 1) AS last_message,
       (SELECT m.created_at FROM messages m WHERE m.chat_id = c.id ORDER BY m.created_at DESC LIMIT 1) AS last_message_at,
       COALESCE((
         SELECT json_agg(json_build_object(
           'id', u.id, 'username', u.username, 'displayName', u.display_name
         ) ORDER BY u.display_name)
         FROM chat_members cm
         JOIN users u ON u.id = cm.user_id
         WHERE cm.chat_id = c.id AND cm.user_id <> $1
       ), '[]'::json) AS members
     FROM chats c
     JOIN chat_members mine ON mine.chat_id = c.id AND mine.user_id = $1
     ORDER BY COALESCE(
       (SELECT m.created_at FROM messages m WHERE m.chat_id = c.id ORDER BY m.created_at DESC LIMIT 1),
       c.created_at
     ) DESC`,
    [req.user.id],
  );
  res.json({ chats: result.rows });
}));

app.post("/api/chats/direct", authenticate, asyncRoute(async (req, res) => {
  const otherUserId = String(req.body.userId ?? "");
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(otherUserId)) {
    return res.status(400).json({ error: "Choose a valid person to message." });
  }
  if (otherUserId === req.user.id) return res.status(400).json({ error: "You cannot message yourself." });
  const target = await pool.query("SELECT id FROM users WHERE id = $1", [otherUserId]);
  if (!target.rowCount) return res.status(404).json({ error: "That account could not be found." });

  const existing = await pool.query(
    `SELECT c.id
     FROM chats c
     JOIN chat_members cm ON cm.chat_id = c.id
     WHERE c.kind = 'direct'
     GROUP BY c.id
     HAVING count(*) = 2
       AND array_agg(cm.user_id ORDER BY cm.user_id) =
           ARRAY[LEAST($1::uuid, $2::uuid), GREATEST($1::uuid, $2::uuid)]
     LIMIT 1`,
    [req.user.id, otherUserId],
  );
  if (existing.rowCount) return res.json({ chatId: existing.rows[0].id });

  const chatId = await withTransaction(async (client) => {
    const created = await client.query(
      "INSERT INTO chats (kind) VALUES ('direct') RETURNING id",
    );
    await client.query(
      "INSERT INTO chat_members (chat_id, user_id) VALUES ($1, $2), ($1, $3)",
      [created.rows[0].id, req.user.id, otherUserId],
    );
    return created.rows[0].id;
  });
  for (const userId of [req.user.id, otherUserId]) {
    io.in(`user:${userId}`).socketsJoin(chatId);
    io.to(`user:${userId}`).emit("chat:added", { chatId });
  }
  res.status(201).json({ chatId });
}));

app.post("/api/chats/group", authenticate, asyncRoute(async (req, res) => {
  const name = String(req.body.name ?? "").trim();
  const memberIds = [...new Set(
    Array.isArray(req.body.memberIds) ? req.body.memberIds.map(String) : [],
  )].filter((id) => id !== req.user.id);
  if (name.length < 2 || name.length > 60) {
    return res.status(400).json({ error: "Group name must be between 2 and 60 characters." });
  }
  if (memberIds.length < 1 || memberIds.length > 49 ||
      memberIds.some((id) => !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id))) {
    return res.status(400).json({ error: "Choose between 1 and 49 valid people for your group." });
  }
  const memberCheck = await pool.query(
    "SELECT count(*)::int AS count FROM users WHERE id = ANY($1::uuid[])",
    [memberIds],
  );
  if (memberCheck.rows[0].count !== memberIds.length) {
    return res.status(400).json({ error: "One or more selected accounts could not be found." });
  }

  const chatId = await withTransaction(async (client) => {
    const created = await client.query(
      "INSERT INTO chats (kind, name) VALUES ('group', $1) RETURNING id",
      [name],
    );
    const allMembers = [req.user.id, ...memberIds];
    const values = allMembers.map((_, index) => `($1, $${index + 2})`).join(", ");
    await client.query(
      `INSERT INTO chat_members (chat_id, user_id) VALUES ${values}`,
      [created.rows[0].id, ...allMembers],
    );
    return created.rows[0].id;
  });
  for (const userId of [req.user.id, ...memberIds]) {
    io.in(`user:${userId}`).socketsJoin(chatId);
    io.to(`user:${userId}`).emit("chat:added", { chatId });
  }
  res.status(201).json({ chatId });
}));

app.get("/api/chats/:chatId/messages", authenticate, asyncRoute(async (req, res) => {
  if (!(await hasChatAccess(req.params.chatId, req.user.id))) {
    return res.status(404).json({ error: "Conversation not found." });
  }
  const result = await pool.query(
    `SELECT m.id, m.chat_id, m.text, m.created_at,
       CASE WHEN a.message_id IS NULL THEN NULL
         ELSE json_build_object('name', a.file_name, 'size', a.file_size)
       END AS attachment,
       json_build_object(
         'id', u.id, 'username', u.username, 'displayName', u.display_name
       ) AS sender
     FROM (
       SELECT * FROM messages WHERE chat_id = $1
       ORDER BY created_at DESC LIMIT 100
     ) m
     JOIN users u ON u.id = m.sender_id
     LEFT JOIN message_attachments a ON a.message_id = m.id
     ORDER BY m.created_at ASC`,
    [req.params.chatId],
  );
  res.json({ messages: result.rows });
}));

app.post("/api/chats/:chatId/messages", authenticate, asyncRoute(async (req, res) => {
  const text = String(req.body.text ?? "").trim();
  if (!text || text.length > 4000) {
    return res.status(400).json({ error: "Messages must be between 1 and 4,000 characters." });
  }
  if (!(await hasChatAccess(req.params.chatId, req.user.id))) {
    return res.status(404).json({ error: "Conversation not found." });
  }
  const result = await pool.query(
    `INSERT INTO messages (chat_id, sender_id, text)
     VALUES ($1, $2, $3)
     RETURNING id, chat_id, text, created_at`,
    [req.params.chatId, req.user.id, text],
  );
  const message = { ...result.rows[0], sender: publicUser(req.user) };
  io.to(req.params.chatId).emit("message:new", message);
  res.status(201).json({ message });
}));

app.post(
  "/api/chats/:chatId/attachments",
  authenticate,
  asyncRoute(async (req, res, next) => {
    if (!(await hasChatAccess(req.params.chatId, req.user.id))) {
      return res.status(404).json({ error: "Conversation not found." });
    }
    next();
  }),
  attachmentBodyParser,
  asyncRoute(async (req, res) => {
    if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
      return res.status(400).json({ error: "Choose a non-empty file to send." });
    }

    let fileName;
    try {
      fileName = decodeURIComponent(req.get("x-file-name") ?? "");
    } catch {
      return res.status(400).json({ error: "The file name is invalid." });
    }
    fileName = fileName
      .replace(/\\/g, "/")
      .split("/")
      .pop()
      .replace(/[\u0000-\u001f\u007f]/g, "")
      .trim();
    if (!fileName || fileName.length > 255) {
      return res.status(400).json({ error: "File names must be between 1 and 255 characters." });
    }

    const message = await withTransaction(async (client) => {
      const result = await client.query(
        `INSERT INTO messages (chat_id, sender_id, text)
         VALUES ($1, $2, NULL)
         RETURNING id, chat_id, text, created_at`,
        [req.params.chatId, req.user.id],
      );
      const row = result.rows[0];
      await client.query(
        `INSERT INTO message_attachments (message_id, file_name, file_size, data)
         VALUES ($1, $2, $3, $4)`,
        [row.id, fileName, req.body.length, req.body],
      );
      return {
        ...row,
        attachment: { name: fileName, size: req.body.length },
        sender: publicUser(req.user),
      };
    });
    io.to(req.params.chatId).emit("message:new", message);
    res.status(201).json({ message });
  }),
);

app.get("/api/chats/:chatId/messages/:messageId/file", authenticate, asyncRoute(async (req, res) => {
  if (!(await hasChatAccess(req.params.chatId, req.user.id))) {
    return res.status(404).json({ error: "Conversation not found." });
  }
  const result = await pool.query(
    `SELECT a.file_name, a.data
     FROM message_attachments a
     JOIN messages m ON m.id = a.message_id
     WHERE m.id = $1 AND m.chat_id = $2`,
    [req.params.messageId, req.params.chatId],
  );
  if (!result.rowCount) return res.status(404).json({ error: "File not found." });

  res.attachment(result.rows[0].file_name);
  res.type("application/octet-stream");
  res.set("X-Content-Type-Options", "nosniff");
  res.send(result.rows[0].data);
}));

app.use((req, res) => {
  res.status(404).json({ error: "Not found." });
});

app.use((error, _req, res, _next) => {
  if (error.status === 413 && error.type === "entity.too.large") {
    return res.status(413).json({ error: "Files must be 50 MB or smaller." });
  }
  if (error.status >= 400 && error.status < 500) {
    return res.status(error.status).json({ error: error.message });
  }
  console.error(error);
  if (error.type === "entity.too.large") {
    return res.status(413).json({ error: "Files must be 50 MB or smaller." });
  }
  res.status(500).json({ error: "Something went wrong. Please try again." });
});

const onlineCounts = new Map();
const activeCalls = new Map();

function emitCallError(socket, acknowledge, message) {
  const response = { error: message };
  if (typeof acknowledge === "function") acknowledge(response);
  else socket.emit("call:error", response);
}

function finishCall(call, reason) {
  if (!activeCalls.has(call.id)) return;
  activeCalls.delete(call.id);
  clearTimeout(call.timeout);
  const users = new Set([...call.participants.keys(), ...call.invited]);
  for (const userId of users) {
    io.to(`user:${userId}`).emit("call:ended", { callId: call.id, reason });
  }
}

io.use(async (socket, next) => {
  const token = socket.request.headers.cookie
    ?.split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${cookieName}=`))
    ?.slice(cookieName.length + 1);
  if (!token) return next(new Error("Authentication required."));
  let payload;
  try {
    payload = jwt.verify(decodeURIComponent(token), jwtSecret);
  } catch (error) {
    if (error instanceof jwt.JsonWebTokenError || error instanceof jwt.TokenExpiredError) {
      return next(new Error("Authentication required."));
    }
    return next(error);
  }
  const result = await pool.query(
    "SELECT id, username, display_name, role, auth_version FROM users WHERE id = $1",
    [payload.sub],
  );
  if (!result.rowCount || (payload.ver ?? 0) !== result.rows[0].auth_version) {
    return next(new Error("Authentication required."));
  }
  socket.data.user = result.rows[0];
  next();
});

io.on("connection", async (socket) => {
  const user = socket.data.user;
  const firstConnection = !onlineCounts.has(user.id);
  onlineCounts.set(user.id, (onlineCounts.get(user.id) ?? 0) + 1);
  let memberships;
  try {
    memberships = await pool.query(
      "SELECT chat_id FROM chat_members WHERE user_id = $1",
      [user.id],
    );
  } catch (error) {
    console.error("Could not load socket chat memberships:", error);
    const remaining = (onlineCounts.get(user.id) ?? 1) - 1;
    if (remaining <= 0) onlineCounts.delete(user.id);
    else onlineCounts.set(user.id, remaining);
    socket.disconnect(true);
    return;
  }
  for (const membership of memberships.rows) socket.join(membership.chat_id);
  socket.join(`user:${user.id}`);
  socket.emit("presence:snapshot", [...onlineCounts.keys()]);
  if (firstConnection) io.emit("presence:update", { userId: user.id, online: true });

  socket.on("chat:join", async ({ chatId } = {}) => {
    try {
      if (typeof chatId !== "string" || !(await hasChatAccess(chatId, user.id))) {
        socket.emit("chat:error", { error: "Conversation not found." });
        return;
      }
      socket.join(chatId);
    } catch (error) {
      console.error("Could not join chat room:", error);
      socket.emit("chat:error", { error: "Could not join conversation. Try reconnecting." });
    }
  });

  socket.on("call:start", async ({ chatId, meetingId, mode } = {}, acknowledge) => {
    try {
      const validId = (value) => typeof value === "string" &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
      if (!["audio", "video", "screen"].includes(mode) ||
          (Boolean(chatId) === Boolean(meetingId)) ||
          (mode === "screen" && !meetingId) ||
          (chatId && !validId(chatId)) || (meetingId && !validId(meetingId))) {
        return emitCallError(socket, acknowledge, "Choose a valid conversation or meeting and call type.");
      }

      if ([...activeCalls.values()].some((call) =>
        (call.participants.has(user.id) || call.invited.has(user.id)) && call.meetingId !== meetingId)) {
        return emitCallError(socket, acknowledge, "You are already in another call.");
      }

      let chatName = null;
      let supportHostId = null;
      let invitedMembers;
      if (meetingId) {
        const meetingResult = await pool.query(
          `SELECT m.title, m.host_id, u.id, u.username, u.display_name, u.role,
             (si.meeting_id IS NOT NULL) AS is_support,
             si.expires_at AS support_expires_at,
             EXISTS (
               SELECT 1 FROM support_invitees accepted
               WHERE accepted.meeting_id = m.id AND accepted.user_id = $2
             ) AS is_support_invited
           FROM meetings m
           JOIN users u ON u.id = m.host_id
           LEFT JOIN support_invites si ON si.meeting_id = m.id
           WHERE m.id = $1`,
          [meetingId, user.id],
        );
        if (!meetingResult.rowCount) return emitCallError(socket, acknowledge, "Meeting not found.");
        const meeting = meetingResult.rows[0];
        chatName = meeting.title;
        if (meeting.is_support) supportHostId = meeting.host_id;
        if (meeting.is_support && new Date(meeting.support_expires_at) <= new Date()) {
          return emitCallError(socket, acknowledge, "This support session has expired.");
        }
        if ((meeting.is_support && mode !== "screen") || (!meeting.is_support && mode === "screen")) {
          return emitCallError(socket, acknowledge, "Choose the call type for this meeting.");
        }
        if (meeting.is_support && user.id !== meeting.host_id && !meeting.is_support_invited) {
          return emitCallError(socket, acknowledge, "Connect to the support session before joining.");
        }

        const existingMeetingCall = [...activeCalls.values()].find((call) => call.meetingId === meetingId);
        if (existingMeetingCall) {
          if (existingMeetingCall.mode !== mode) {
            return emitCallError(socket, acknowledge, "This meeting is already using a different call type.");
          }
          if (existingMeetingCall.participants.has(user.id)) {
            return emitCallError(socket, acknowledge, "You are already in this meeting.");
          }
          if (existingMeetingCall.participants.size >= maxCallParticipants) {
            return emitCallError(socket, acknowledge, "This meeting is full.");
          }
          existingMeetingCall.invited.add(user.id);
          if (typeof acknowledge === "function") {
            acknowledge({
              callId: existingMeetingCall.id,
              meetingId,
              chatName,
              mode,
              supportHostId,
              participants: [...existingMeetingCall.participants.values()],
              joinExisting: true,
            });
          }
          return;
        }

        const invitees = await pool.query(
          `SELECT u.id, u.username, u.display_name, u.role
           FROM meeting_invitees mi
           JOIN users u ON u.id = mi.user_id
           WHERE mi.meeting_id = $1
           ORDER BY u.display_name`,
          [meetingId],
        );
        const invitedIds = [...new Set([meeting.host_id, ...invitees.rows.map((member) => member.id)])]
          .filter((id) => id !== user.id)
          .slice(0, maxCallParticipants - 1);
        const invitedUsers = new Map([
          [meeting.host_id, meeting],
          ...invitees.rows.map((member) => [member.id, member]),
        ]);
        invitedMembers = invitedIds.map((id) => invitedUsers.get(id)).filter(Boolean);
      } else {
        const membership = await pool.query(
          `SELECT c.kind, c.name, u.id, u.username, u.display_name, u.role
           FROM chats c
           JOIN chat_members cm ON cm.chat_id = c.id
           JOIN users u ON u.id = cm.user_id
           WHERE c.id = $1
           ORDER BY u.display_name`,
          [chatId],
        );
        if (!membership.rowCount || !membership.rows.some((member) => member.id === user.id)) {
          return emitCallError(socket, acknowledge, "You are not a member of this conversation.");
        }
        if (membership.rowCount > maxCallParticipants) {
          return emitCallError(socket, acknowledge, `Calls currently support up to ${maxCallParticipants} people.`);
        }
        chatName = membership.rows[0].kind === "group" ? membership.rows[0].name : null;
        invitedMembers = membership.rows.filter((member) => member.id !== user.id);
      }

      const callId = randomUUID();
      const participants = new Map([[user.id, publicUser(user)]]);
      const call = {
        id: callId,
        chatId: chatId ?? null,
        meetingId: meetingId ?? null,
        chatName,
        mode,
        supportHostId,
        callerId: user.id,
        participants,
        invited: new Set(invitedMembers.map((member) => member.id)),
        timeout: null,
      };
      activeCalls.set(callId, call);
      if (!meetingId) call.timeout = setTimeout(() => finishCall(call, "no-answer"), 45_000);

      const caller = publicUser(user);
      for (const member of invitedMembers) {
        io.to(`user:${member.id}`).emit("call:incoming", {
          callId,
          chatId,
          meetingId: meetingId ?? null,
          chatName: call.chatName,
          meetingTitle: meetingId ? call.chatName : null,
          mode,
          supportHostId,
          caller,
        });
      }
      if (typeof acknowledge === "function") {
        acknowledge({
          callId,
          chatId: chatId ?? null,
          meetingId: meetingId ?? null,
          chatName: call.chatName,
          meetingTitle: meetingId ? call.chatName : null,
          mode,
          supportHostId,
          participants: invitedMembers.map(publicUser),
        });
      }
    } catch (error) {
      console.error("Could not start call:", error);
      emitCallError(socket, acknowledge, "Could not start the call. Please try again.");
    }
  });

  socket.on("call:join", ({ callId } = {}, acknowledge) => {
    const call = activeCalls.get(callId);
    if (!call) return emitCallError(socket, acknowledge, "This call has ended.");
    if (!call.invited.has(user.id) && !call.participants.has(user.id)) {
      return emitCallError(socket, acknowledge, "You were not invited to this call.");
    }
    if (call.participants.has(user.id)) {
      if (typeof acknowledge === "function") {
        acknowledge({
          callId,
          participants: [...call.participants.values()].filter((member) => member.id !== user.id),
        });
      }
      return;
    }
    if (call.participants.size >= maxCallParticipants) {
      return emitCallError(socket, acknowledge, `Calls currently support up to ${maxCallParticipants} people.`);
    }
    call.invited.delete(user.id);
    call.participants.set(user.id, publicUser(user));
    clearTimeout(call.timeout);
    socket.join(call.id);

    const otherParticipants = [...call.participants.values()].filter((member) => member.id !== user.id);
    for (const peer of otherParticipants) {
      io.to(`user:${peer.id}`).emit("call:peer-joined", { callId, peer: publicUser(user) });
      io.to(`user:${user.id}`).emit("call:peer-joined", { callId, peer });
    }
    if (typeof acknowledge === "function") acknowledge({ callId, participants: otherParticipants });
  });

  socket.on("call:reject", ({ callId } = {}, acknowledge) => {
    const call = activeCalls.get(callId);
    if (!call || !call.invited.has(user.id)) {
      return emitCallError(socket, acknowledge, "This call invitation has expired.");
    }
    call.invited.delete(user.id);
    io.to(`user:${call.callerId}`).emit("call:peer-rejected", {
      callId,
      peer: publicUser(user),
    });
    if (call.invited.size === 0 && call.participants.size === 1) finishCall(call, "no-answer");
    if (typeof acknowledge === "function") acknowledge({ ok: true });
  });

  socket.on("call:signal", ({ callId, to, signal } = {}, acknowledge) => {
    const call = activeCalls.get(callId);
    if (!call || !call.participants.has(user.id) || !call.participants.has(to) || user.id === to) {
      return emitCallError(socket, acknowledge, "This call connection is no longer available.");
    }
    const description = signal?.description;
    const candidate = signal?.candidate;
    const validDescription = description &&
      ["offer", "answer"].includes(description.type) &&
      typeof description.sdp === "string" &&
      description.sdp.length <= 100_000;
    const validCandidate = candidate === null || (
      candidate &&
      typeof candidate.candidate === "string" &&
      candidate.candidate.length <= 5_000
    );
    if ((!validDescription && !validCandidate) || (description && candidate !== undefined)) {
      return emitCallError(socket, acknowledge, "Invalid call connection data.");
    }
    io.to(`user:${to}`).emit("call:signal", {
      callId,
      from: publicUser(user),
      signal: validDescription ? { description } : { candidate },
    });
    if (typeof acknowledge === "function") acknowledge({ ok: true });
  });

  socket.on("call:leave", ({ callId } = {}, acknowledge) => {
    const call = activeCalls.get(callId);
    if (!call || (!call.participants.has(user.id) && !call.invited.has(user.id))) {
      if (typeof acknowledge === "function") acknowledge({ ok: true });
      return;
    }
    const wasCaller = call.callerId === user.id;
    const wasInvited = call.invited.delete(user.id);
    const wasParticipant = call.participants.delete(user.id);
    if (wasParticipant || wasInvited) {
      for (const participantId of call.participants.keys()) {
        io.to(`user:${participantId}`).emit("call:peer-left", {
          callId,
          userId: user.id,
        });
      }
    }
    if (wasCaller || call.participants.size === 0) finishCall(call, "ended");
    if (typeof acknowledge === "function") acknowledge({ ok: true });
  });

  socket.on("disconnect", async () => {
    const remaining = (onlineCounts.get(user.id) ?? 1) - 1;
    if (remaining <= 0) {
      onlineCounts.delete(user.id);
      io.emit("presence:update", { userId: user.id, online: false });
    } else {
      onlineCounts.set(user.id, remaining);
    }

    try {
      if ((await io.in(`user:${user.id}`).fetchSockets()).length === 0) {
        for (const call of activeCalls.values()) {
          if (!call.participants.has(user.id) && !call.invited.has(user.id)) continue;
          if (call.callerId === user.id) finishCall(call, "ended");
          else {
            call.invited.delete(user.id);
            call.participants.delete(user.id);
            for (const participantId of call.participants.keys()) {
              io.to(`user:${participantId}`).emit("call:peer-left", {
                callId: call.id,
                userId: user.id,
              });
            }
            if (call.participants.size === 0) finishCall(call, "ended");
          }
        }
      }
    } catch (error) {
      console.error("Could not clean up disconnected call participant:", error);
    }
  });
});

async function start() {
  await pool.query(`
    CREATE EXTENSION IF NOT EXISTS pgcrypto;
    CREATE TABLE IF NOT EXISTS users (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      username varchar(24) NOT NULL UNIQUE,
      display_name varchar(48) NOT NULL,
      password_hash text NOT NULL,
      role text NOT NULL DEFAULT 'user' CHECK (role IN ('admin', 'user')),
      auth_version integer NOT NULL DEFAULT 0,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    ALTER TABLE users ADD COLUMN IF NOT EXISTS role text NOT NULL DEFAULT 'user'
      CHECK (role IN ('admin', 'user'));
    ALTER TABLE users ADD COLUMN IF NOT EXISTS auth_version integer NOT NULL DEFAULT 0;
    CREATE TABLE IF NOT EXISTS chats (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      kind text NOT NULL CHECK (kind IN ('direct', 'group')),
      name varchar(60),
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS chat_members (
      chat_id uuid NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      joined_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (chat_id, user_id)
    );
    CREATE TABLE IF NOT EXISTS meetings (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      host_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      title varchar(80) NOT NULL,
      starts_at timestamptz NOT NULL,
      kind text NOT NULL DEFAULT 'scheduled' CHECK (kind IN ('instant', 'scheduled')),
      created_at timestamptz NOT NULL DEFAULT now()
    );
    ALTER TABLE meetings ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'scheduled'
      CHECK (kind IN ('instant', 'scheduled'));
    CREATE TABLE IF NOT EXISTS meeting_invitees (
      meeting_id uuid NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
      user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      PRIMARY KEY (meeting_id, user_id)
    );
    CREATE TABLE IF NOT EXISTS support_invites (
      token_hash text PRIMARY KEY,
      meeting_id uuid NOT NULL UNIQUE REFERENCES meetings(id) ON DELETE CASCADE,
      expires_at timestamptz NOT NULL,
      session_id text,
      password_hash text,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    ALTER TABLE support_invites ADD COLUMN IF NOT EXISTS session_id text;
    ALTER TABLE support_invites ADD COLUMN IF NOT EXISTS password_hash text;
    CREATE UNIQUE INDEX IF NOT EXISTS support_invites_session_id_idx
      ON support_invites(session_id) WHERE session_id IS NOT NULL;
    CREATE TABLE IF NOT EXISTS support_invitees (
      meeting_id uuid NOT NULL REFERENCES support_invites(meeting_id) ON DELETE CASCADE,
      user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      accepted_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (meeting_id, user_id)
    );
    CREATE INDEX IF NOT EXISTS meeting_invitees_user_idx
      ON meeting_invitees(user_id, meeting_id);
    CREATE TABLE IF NOT EXISTS messages (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      chat_id uuid NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      sender_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      text varchar(4000) NOT NULL CHECK (length(trim(text)) > 0),
      created_at timestamptz NOT NULL DEFAULT now()
    );
    ALTER TABLE messages ALTER COLUMN text DROP NOT NULL;
    CREATE TABLE IF NOT EXISTS message_attachments (
      message_id uuid PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
      file_name varchar(255) NOT NULL,
      file_size integer NOT NULL CHECK (file_size > 0 AND file_size <= 52428800),
      data bytea NOT NULL
    );
    CREATE INDEX IF NOT EXISTS messages_chat_created_idx
      ON messages(chat_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS chat_members_user_idx
      ON chat_members(user_id, chat_id);
  `);
  const adminUsername = String(process.env.ADMIN_USERNAME ?? "").trim().toLowerCase();
  const adminPassword = String(process.env.ADMIN_PASSWORD ?? "");
  if (Boolean(adminUsername) !== Boolean(adminPassword)) {
    throw new Error("Set both ADMIN_USERNAME and ADMIN_PASSWORD to bootstrap the first admin.");
  }
  if (!adminUsername) {
    if (process.env.NODE_ENV === "production") {
      throw new Error("ADMIN_USERNAME and ADMIN_PASSWORD are required in production.");
    }
    console.warn("No admin bootstrap configured; set ADMIN_USERNAME and ADMIN_PASSWORD to manage accounts.");
  } else {
    if (!/^[a-z0-9_]{3,24}$/.test(adminUsername) || adminPassword.length < 12 || adminPassword.length > 72) {
      throw new Error("ADMIN_USERNAME must be valid and ADMIN_PASSWORD must be 12–72 characters.");
    }
    const existing = await pool.query(
      "SELECT role, password_hash FROM users WHERE username = $1",
      [adminUsername],
    );
    if (!existing.rowCount) {
      const passwordHash = await bcrypt.hash(adminPassword, 12);
      await pool.query(
        `INSERT INTO users (username, display_name, password_hash, role)
         VALUES ($1, $1, $2, 'admin')`,
        [adminUsername, passwordHash],
      );
      console.log(`Bootstrapped administrator account "${adminUsername}".`);
    } else {
      if (existing.rows[0].role !== "admin") {
        throw new Error("ADMIN_USERNAME belongs to a non-admin account; choose a different username.");
      }
      const passwordMatches = await bcrypt.compare(adminPassword, existing.rows[0].password_hash);
      if (!passwordMatches) {
        const passwordHash = await bcrypt.hash(adminPassword, 12);
        await pool.query(
          `UPDATE users
           SET password_hash = $1, auth_version = auth_version + 1
           WHERE username = $2`,
          [passwordHash, adminUsername],
        );
        console.log(`Updated administrator password for "${adminUsername}" from deployment configuration.`);
      }
    }
  }
  httpServer.listen(port, "0.0.0.0", () => {
    console.log(`Orbit server listening on http://localhost:${port}`);
  });
}

start().catch((error) => {
  console.error("Unable to start Orbit server:", error);
  process.exitCode = 1;
});
