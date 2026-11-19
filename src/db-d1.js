/*
 * ArkOnlyMap —— 舟友同好集会地图
 * Copyright © 2026 Booker786
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU Affero General Public License for more details.
 *
 * You should have received a copy of the GNU Affero General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 */
/**
 * 数据库层（Cloudflare D1 / serverless SQLite，异步）
 *
 * 与旧版 better-sqlite3 结构保持一致：
 *  - users（账户）、conventions（漫展活动）
 *  - 活动状态(status) 由起止日期相对今天动态计算，便于筛选
 *
 * 所有函数第一个参数都是 D1Database 实例（运行时由 c.env.DB 提供）。
 */

const STATUS_SQL = `CASE
  WHEN c.start_date IS NULL THEN 'unknown'
  WHEN COALESCE(c.end_date, c.start_date) < date('now') THEN 'past'
  WHEN c.start_date > date('now') THEN 'upcoming'
  ELSE 'ongoing'
END`;

const BASE_SELECT = `SELECT c.*, ${STATUS_SQL} AS status,
  u.username AS submitted_by_name, u.amid AS submitted_by_amid,
  ou.username AS organizer_user_name, ou.amid AS organizer_user_amid
  FROM conventions c
  LEFT JOIN users u ON u.id = c.submitted_by
  LEFT JOIN users ou ON ou.id = c.organizer_user_id`;

// 全量列表（地图 / 卡片 / 筛选）真正需要的字段。详情信息（description、poster_url、
// source_url、tags、提交者与认领人、行政编码等）由 GET /api/events/:id 按需补齐，
// 不再随 382 条记录重复下发：实测响应 436 KB → 约 140 KB。
// 口径：province / city / district / country 是地点名称的事实来源，不能用编码列替代；
// 这里保留 city / country（卡片、城市与国家下拉），province / district 走详情补齐。
// address 必须保留：地图端补坐标时用它拼地理编码入参（map.js geocodeClient）。
const LIST_EVENT_FIELDS = [
  'id', 'title', 'start_date', 'end_date', 'city', 'country', 'venue', 'address',
  'organizer', 'longitude', 'latitude', 'review_status', 'submission_type',
];
const LIST_SELECT = `SELECT ${LIST_EVENT_FIELDS.map((f) => `c.${f}`).join(', ')},
  ${STATUS_SQL} AS status FROM conventions c`;

// 建表（D1 不支持 IF NOT EXISTS 一次多语句的差异，逐条执行更稳妥）
export async function initSchema(db) {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'user',
      token_version INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS conventions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      start_date TEXT,
      end_date TEXT,
      province TEXT,
      city TEXT,
      venue TEXT,
      address TEXT,
      longitude REAL,
      latitude REAL,
      description TEXT,
      organizer TEXT,
      source_url TEXT,
      poster_url TEXT,
      verified INTEGER NOT NULL DEFAULT 0,
      tags TEXT,
      submitted_by INTEGER REFERENCES users(id),
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_conv_city ON conventions(city);
    CREATE INDEX IF NOT EXISTS idx_conv_start ON conventions(start_date);
  `);
  // idx_conv_title 对 LIKE '%q%' 无效，已在 0010 迁移中删除；新索引由迁移统一建，
  // 这里只建最小骨架，避免重建库时又把空转索引建回来。
}

// ---------------- users ----------------
export async function createUser(db, { username, passwordHash, role = 'user', email = null, displayName = null, amid = null }) {
  if (!amid) amid = await generateUniqueAmid(db);
  const info = await db
    .prepare('INSERT INTO users (username, password_hash, role, email, display_name, amid) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(username, passwordHash, role, email || null, displayName || username, amid)
    .run();
  return getUserById(db, Number(info.meta.last_row_id));
}

export async function getUserByName(db, username) {
  return db.prepare('SELECT * FROM users WHERE username = ?').bind(username).first();
}

export async function getUserById(db, id) {
  return db
    .prepare('SELECT id, username, amid, email, display_name, role, email_verified, created_at, avatar_url, token_version FROM users WHERE id = ?')
    .bind(id)
    .first();
}

// 改密码专用：getUserById 只投影公开字段（它被 attachUser 用于每个请求，
// 不能让 password_hash 进入 c.get('user')），所以校验旧密码必须单独查哈希。
export async function getPasswordHashById(db, id) {
  const r = await db.prepare('SELECT password_hash FROM users WHERE id = ?').bind(id).first();
  return r ? r.password_hash : null;
}

// 改密码：换哈希的同时把会话版本 +1，令此前签发的所有 token（含其它设备）立即失效。
// 单独拆成函数，避免将来新增「管理员重置密码」入口时漏掉版本递增。
export async function changePassword(db, id, passwordHash) {
  await db
    .prepare('UPDATE users SET password_hash = ?, token_version = token_version + 1 WHERE id = ?')
    .bind(passwordHash, id)
    .run();
}

export async function getUserByEmail(db, email) {
  if (!email) return null;
  return db.prepare('SELECT * FROM users WHERE email = ?').bind(email).first();
}

// 按 AMID 查公开字段（个人主页用，不含密码/邮箱等敏感信息）
export async function getUserByAmid(db, amid) {
  if (!amid) return null;
  return db
    .prepare('SELECT id, username, amid, display_name, role, avatar_url, email, created_at FROM users WHERE amid = ?')
    .bind(amid)
    .first();
}

export async function countUsers(db) {
  const r = await db.prepare('SELECT COUNT(*) AS n FROM users').first();
  return r ? r.n : 0;
}

// 是否存在任何用户（注册时判断「首位注册者成为站长」）。
// LIMIT 1 只读 1 行；不要用 countUsers 的 COUNT(*) 全表扫——
// users 表随注册增长，全表扫会让每次注册烧掉 N 行 D1 读额度。
export async function hasAnyUser(db) {
  const r = await db.prepare('SELECT 1 AS x FROM users LIMIT 1').first();
  return !!r;
}

// 生成「AM-」+ 8 位唯一数字（与现有 amid 不冲突）。
// amid 有 UNIQUE 索引（idx_users_amid）：逐条走索引探测，每次仅 ~1 行读。
// 旧实现 SELECT 全表 amid 进内存去重——900 用户时每次注册烧 900 行读，
// 是 D1 免费额度（500 万行/天）的主要耗源之一。碰撞概率 ~用户数/1e8，可忽略。
export async function generateUniqueAmid(db) {
  for (let i = 0; i < 32; i++) {
    const amid = 'AM-' + String(Math.floor(Math.random() * 100000000)).padStart(8, '0');
    const hit = await db.prepare('SELECT 1 AS x FROM users WHERE amid = ?').bind(amid).first();
    if (!hit) return amid;
  }
  throw new Error('生成 AMID 失败：随机碰撞过多');
}

// ---------------- auth_identities（多登录方式） ----------------
export async function createIdentity(db, userId, provider, providerAccountId, providerUsername = null, verified = 0) {
  await db
    .prepare(
      `INSERT OR IGNORE INTO auth_identities (user_id, provider, provider_account_id, provider_username, verified)
       VALUES (?, ?, ?, ?, ?)`
    )
    .bind(userId, provider, String(providerAccountId), providerUsername, verified)
    .run();
}

export async function getIdentities(db, userId) {
  const r = await db.prepare('SELECT provider, provider_account_id, provider_username, verified FROM auth_identities WHERE user_id = ?').bind(userId).all();
  return r.results || [];
}

export async function getIdentity(db, provider, providerAccountId) {
  return db
    .prepare('SELECT * FROM auth_identities WHERE provider = ? AND provider_account_id = ?')
    .bind(provider, String(providerAccountId))
    .first();
}

export async function deleteIdentity(db, userId, provider) {
  await db.prepare('DELETE FROM auth_identities WHERE user_id = ? AND provider = ?').bind(userId, provider).run();
}

// 更新用户资料（display_name / email）
export async function updateUser(db, id, { displayName, email, avatarUrl }) {
  const sets = [];
  const vals = [];
  if (displayName !== undefined) { sets.push('display_name = ?'); vals.push(displayName); }
  if (email !== undefined) { sets.push('email = ?'); sets.push('email_verified = 0'); vals.push(email || null); }
  if (avatarUrl !== undefined) { sets.push('avatar_url = ?'); vals.push(avatarUrl); }
  if (!sets.length) return getUserById(db, id);
  sets.push("updated_at = datetime('now')");
  vals.push(id);
  await db.prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`).bind(...vals).run();
  return getUserById(db, id);
}

export async function setUserRole(db, id, role) {
  await db.prepare('UPDATE users SET role = ? WHERE id = ?').bind(role, id).run();
  return getUserById(db, id);
}

export const USER_ROLES = ['user', 'organizer', 'admin', 'site_admin'];

// 排序白名单：值全部是硬编码 SQL 片段，不接受请求参数拼接，避免 ORDER BY 注入。
const USER_SORTS = {
  newest: 'u.id DESC',
  oldest: 'u.id ASC',
  role: "CASE u.role WHEN 'site_admin' THEN 3 WHEN 'admin' THEN 2 WHEN 'organizer' THEN 1 ELSE 0 END DESC, u.id ASC",
  username: 'u.username COLLATE NOCASE ASC',
};

// 用户列表基础字段。业务统计不再用每行 3 个相关子查询（实测 20 行用户会读
// 15,500 行：每行都把 387 行活动表扫一遍），改为分页后一次批量聚合，见 listUsers。
const USER_SELECT = `u.id, u.username, u.amid, u.email, u.display_name, u.role,
  u.avatar_url, u.email_verified, u.created_at`;

function likePattern(s) {
  // LIKE 里的 % / _ / \ 必须转义，否则用户输入 '%' 会命中全部用户。
  return '%' + String(s).replace(/[\\%_]/g, (ch) => '\\' + ch) + '%';
}

/**
 * 管理后台用户列表：支持关键词、角色筛选、排序与分页。
 * 返回 { items, total, page, limit, pages }，items 附带活动/待审/认领统计。
 */
export async function listUsers(db, { q, role, sort = 'newest', page = 1, limit = 20 } = {}) {
  const where = [];
  const bindVals = [];
  if (q) {
    where.push("(u.username LIKE ? ESCAPE '\\' OR u.display_name LIKE ? ESCAPE '\\' OR u.amid LIKE ? ESCAPE '\\' OR u.email LIKE ? ESCAPE '\\')");
    const like = likePattern(q);
    bindVals.push(like, like, like, like);
  }
  if (USER_ROLES.includes(role)) {
    where.push('u.role = ?');
    bindVals.push(role);
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const orderSql = USER_SORTS[sort] || USER_SORTS.newest;
  const safePage = Number.isFinite(page) ? Math.max(1, Math.floor(page)) : 1;
  const safeLimit = Number.isFinite(limit) ? Math.min(200, Math.max(1, Math.floor(limit))) : 20;
  const offset = (safePage - 1) * safeLimit;

  const totalRow = await db
    .prepare(`SELECT COUNT(*) AS n FROM users u ${whereSql}`)
    .bind(...bindVals)
    .first();
  const total = totalRow ? totalRow.n : 0;
  const rows = await db
    .prepare(`SELECT ${USER_SELECT} FROM users u ${whereSql} ORDER BY ${orderSql} LIMIT ? OFFSET ?`)
    .bind(...bindVals, safeLimit, offset)
    .all();
  const items = rows.results || [];
  // 只对本页用户做一次批量聚合：用一条 UNION ALL 同时取「提交数/待审数」与「认领数」。
  // 配合 0010 的 submitted_by / organizer_claim_user_id 索引，行读从万级降到几十。
  if (items.length) {
    const ids = items.map((u) => u.id);
    const marks = ids.map(() => '?').join(', ');
    const stats = await db
      .prepare(`SELECT 'sub' AS kind, submitted_by AS uid, COUNT(*) AS n,
          SUM(CASE WHEN review_status = 'pending' THEN 1 ELSE 0 END) AS p
        FROM conventions WHERE submitted_by IN (${marks}) GROUP BY submitted_by
        UNION ALL
        SELECT 'claim' AS kind, organizer_claim_user_id AS uid, COUNT(*) AS n, 0 AS p
        FROM conventions WHERE organizer_claim_user_id IN (${marks}) GROUP BY organizer_claim_user_id`)
      .bind(...ids, ...ids)
      .all();
    const byId = new Map(items.map((u) => [u.id, u]));
    for (const u of byId.values()) {
      u.event_count = 0; u.pending_count = 0; u.claim_count = 0;
    }
    for (const s of stats.results || []) {
      const u = byId.get(s.uid);
      if (!u) continue;
      if (s.kind === 'sub') { u.event_count = s.n; u.pending_count = s.p; }
      else u.claim_count = s.n;
    }
  }
  return {
    items,
    total,
    page: safePage,
    limit: safeLimit,
    pages: Math.max(1, Math.ceil(total / safeLimit)),
  };
}

// 用户详情面板：该用户最近提交的活动（含补充情报），管理端只读。
export async function listUserEvents(db, userId, limit = 20) {
  const rows = await db
    .prepare(`SELECT id, title, city, start_date, review_status, submission_type, created_at
      FROM conventions WHERE submitted_by = ? ORDER BY id DESC LIMIT ?`)
    .bind(userId, Math.min(50, Math.max(1, Math.floor(limit))))
    .all();
  return rows.results || [];
}

// ---------------- conventions ----------------
export async function listEvents(db, { q, city, status, province, page = 1, limit = 200, withCoordsOnly = false, review = 'public', userId = null } = {}) {
  const where = [];
  const bindVals = []; // 与 where 顺序一一对应的位置参数值
  if (q) {
    where.push('(c.title LIKE ? OR c.city LIKE ? OR c.venue LIKE ? OR c.organizer LIKE ?)');
    const like = `%${q}%`;
    bindVals.push(like, like, like, like);
  }
  if (city) {
    where.push('c.city = ?');
    bindVals.push(city);
  }
  if (province) {
    where.push('c.province = ?');
    bindVals.push(province);
  }
  if (userId) {
    where.push('(c.submitted_by = ? OR c.organizer_user_id = ?)');
    bindVals.push(userId, userId);
  }
  if (status) {
    where.push(`(${STATUS_SQL}) = ?`);
    bindVals.push(status);
  }
  if (withCoordsOnly) {
    where.push('c.longitude IS NOT NULL AND c.latitude IS NOT NULL');
  }
  // 审核状态过滤：默认仅返回「已确认 + 未确认（公开）」，不返回 merged（已合并）/ rejected（驳回）
  if (review === 'all') {
    where.push("c.review_status IN ('approved', 'pending', 'rejected')");
  } else {
    where.push("c.review_status IN ('approved', 'pending')");
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const totalRow = await db
    .prepare(`SELECT COUNT(*) AS n FROM conventions c ${whereSql}`)
    .bind(...bindVals)
    .first();
  const total = totalRow ? totalRow.n : 0;
  const offset = (Math.max(1, page) - 1) * limit;
  const rows = await db
    .prepare(
      `${LIST_SELECT} ${whereSql} ORDER BY
        CASE WHEN c.start_date IS NULL THEN 1 ELSE 0 END,
        c.start_date DESC
        LIMIT ? OFFSET ?`
    )
    .bind(...bindVals, limit, offset)
    .all();
  const items = (rows.results || []).map(parseRow);
  return { total, page, limit, items };
}

// sitemap / 站点索引类消费者只需要 id + 时间戳。单独走窄查询，
// 免得为了 lastmod 把全量列表文本都查出来（原先复用 listEvents）。
export async function listEventRefs(db, { page = 1, limit = 500 } = {}) {
  const safePage = Number.isFinite(page) ? Math.max(1, Math.floor(page)) : 1;
  const safeLimit = Number.isFinite(limit) ? Math.min(500, Math.max(1, Math.floor(limit))) : 500;
  const where = "WHERE c.review_status IN ('approved', 'pending')";
  const totalRow = await db.prepare(`SELECT COUNT(*) AS n FROM conventions c ${where}`).first();
  const rows = await db
    .prepare(`SELECT c.id, c.created_at, c.updated_at FROM conventions c ${where}
      ORDER BY CASE WHEN c.start_date IS NULL THEN 1 ELSE 0 END, c.start_date DESC
      LIMIT ? OFFSET ?`)
    .bind(safeLimit, (safePage - 1) * safeLimit)
    .all();
  return { total: totalRow ? totalRow.n : 0, items: rows.results || [] };
}

// 「TA 的集会」：该用户认领主办且认领已通过的活动。
// review='public' 时仅返回已确认(review_status='approved')；'all' 时返回全部（自己看自己用）。
export async function getHostedEvents(db, userId, review = 'public') {
  const where = ['c.organizer_user_id = ?', "c.organizer_claim_status = 'approved'"];
  const binds = [userId];
  if (review === 'public') where.push("c.review_status = 'approved'");
  const rows = await db
    .prepare(
      `${BASE_SELECT} WHERE ${where.join(' AND ')} ORDER BY
        CASE WHEN c.start_date IS NULL THEN 1 ELSE 0 END,
        c.start_date DESC LIMIT 200`
    )
    .bind(...binds)
    .all();
  return (rows.results || []).map(parseRow);
}

// 「TA 分享的集会情报」：该用户提交(submitted_by)的所有活动（含补充情报）。
// review='public' 时仅返回 approved+pending；'all' 时返回全部（自己看自己用）。
export async function getContributedEvents(db, userId, review = 'public') {
  const where = ['c.submitted_by = ?'];
  const binds = [userId];
  if (review === 'public') where.push("c.review_status IN ('approved', 'pending')");
  const rows = await db
    .prepare(
      `${BASE_SELECT} WHERE ${where.join(' AND ')} ORDER BY
        CASE WHEN c.start_date IS NULL THEN 1 ELSE 0 END,
        c.start_date DESC LIMIT 200`
    )
    .bind(...binds)
    .all();
  return (rows.results || []).map(parseRow);
}

export async function getEvent(db, id) {
  const r = await db.prepare(`${BASE_SELECT} WHERE c.id = ?`).bind(id).first();
  return r ? parseRow(r) : null;
}

// tags 字段以 JSON 字符串存储，统一解析成数组返回，便于前端直接渲染
function parseRow(r) {
  if (!r) return r;
  // 列表行不含 tags 列，不要凭空补一个空数组键（会让瘦身白做一部分）。
  if (!('tags' in r)) return r;
  let tags = [];
  if (typeof r.tags === 'string' && r.tags) {
    try { tags = JSON.parse(r.tags); } catch { tags = []; }
  } else if (Array.isArray(r.tags)) {
    tags = r.tags;
  }
  return { ...r, tags: Array.isArray(tags) ? tags : [] };
}

export async function createEvent(db, data) {
  // 补齐全部列，避免部分提交（如仅填 title/city）时个别列值为 undefined，
  // 导致 D1 bind 报 D1_TYPE_ERROR（undefined 不被支持）。
  const EVENT_COLS = [
    'title', 'start_date', 'end_date', 'province', 'city', 'district', 'country', 'venue',
    'address', 'longitude', 'latitude', 'description', 'organizer', 'source_url', 'poster_url',
    'verified', 'tags', 'submitted_by', 'review_status', 'submission_type', 'parent_event_id',
    'organizer_user_id', 'organizer_claim_status', 'country_code', 'province_code', 'city_code',
    'district_code', 'source', 'source_id', 'imported_at',
  ];
  const full = { ...Object.fromEntries(EVENT_COLS.map((c) => [c, null])), ...data };
  const n = normalizeEvent(full);
  // 审核 / 认领等敏感列一律由服务端决定，绝不采信调用方传入的值。
  // API 层已有字段白名单，这里做第二道保险，防止将来新增调用点漏掉。
  n.review_status = data.review_status || 'pending'; // 默认待审，避免漏设时直接公开
  n.submission_type = data.submission_type || 'new';
  n.parent_event_id = data.parent_event_id != null ? Number(data.parent_event_id) : null;
  n.submitted_by = data.submitted_by != null ? Number(data.submitted_by) : null;
  // 认领 / 核实 / 溯源会影响 canEditEvent 的权限判断与数据来源可信度
  n.organizer_user_id = null;
  n.organizer_claim_status = 'none';
  n.verified = 0;
  n.source_id = null;
  n.imported_at = null;
  // 0004/0005 新增列：用户提交时多为 null，采集管道会填入编码与溯源
  n.district = data.district || null;
  n.country_code = data.country_code || null;
  n.province_code = data.province_code || null;
  n.city_code = data.city_code || null;
  n.district_code = data.district_code || null;
  n.source = data.source || 'user';
  const cols = EVENT_COLS;
  const placeholders = cols.map(() => '?').join(', ');
  const values = cols.map((c) => n[c]);
  const info = await db
    .prepare(`INSERT INTO conventions (${cols.join(', ')}) VALUES (${placeholders})`)
    .bind(...values)
    .run();
  return getEvent(db, Number(info.meta.last_row_id));
}

// 批量幂等写入（采集管道用）。同一 (source, source_id) 重复时更新，不重复插。
// 用 db.batch 一次性提交，减少往返。列集合与 run.mjs 的 COLS 保持一致。
const UPSERT_COLS = [
  'title', 'start_date', 'end_date', 'province', 'city', 'district', 'venue', 'address',
  'longitude', 'latitude', 'description', 'organizer', 'source_url', 'poster_url', 'verified', 'tags',
  'country', 'country_code', 'province_code', 'city_code', 'district_code',
  'source', 'source_id', 'imported_at', 'review_status', 'submitted_by',
];

export async function upsertEvents(db, records) {
  const safe = (records || []).filter(Boolean);
  if (!safe.length) return 0;
  const stmts = safe.map((r) => {
    const cols = UPSERT_COLS;
    const placeholders = cols.map(() => '?').join(', ');
    const update = cols
      .filter((c) => !['source', 'source_id', 'submitted_by'].includes(c))
      .map((c) => `${c}=excluded.${c}`)
      .join(', ');
    const vals = cols.map((c) => {
      const v = r[c];
      if (c === 'verified') return v ? 1 : 0;
      if (c === 'country') return v ?? '中国'; // 归一化：采集缺省视为中国
      if (v === undefined) return null;
      return v;
    });
    return db
      .prepare(`INSERT INTO conventions (${cols.join(', ')}) VALUES (${placeholders}) ON CONFLICT(source, source_id) DO UPDATE SET ${update}`)
      .bind(...vals);
  });
  await db.batch(stmts);
  return safe.length;
}

// ---------------- 审核 / 认领 ----------------
export async function listPendingEvents(db) {
  const r = await db
    .prepare(
      `${BASE_SELECT} WHERE c.review_status = 'pending' ORDER BY c.created_at ASC`
    )
    .all();
  return (r.results || []).map(parseRow);
}

// 审核通过「新建」：转 approved
export async function approveNewEvent(db, id) {
  await db.prepare("UPDATE conventions SET review_status = 'approved' WHERE id = ? AND review_status = 'pending'").bind(id).run();
  return getEvent(db, id);
}

// 审核驳回：转 rejected（仅管理员可见）
export async function rejectEvent(db, id) {
  await db.prepare("UPDATE conventions SET review_status = 'rejected' WHERE id = ? AND review_status = 'pending'").bind(id).run();
  return getEvent(db, id);
}

// 审核通过「补充」：把补充行的非空字段合并进原活动，补充行标记 merged
export async function mergeSupplement(db, supplementId) {
  const sup = await getEvent(db, supplementId);
  if (!sup || sup.submission_type !== 'supplement' || !sup.parent_event_id) return null;
  const parent = await getEvent(db, sup.parent_event_id);
  if (!parent) return null;

  const SCALAR = ['title', 'start_date', 'end_date', 'province', 'city', 'district', 'country', 'venue', 'address', 'longitude', 'latitude', 'organizer', 'source_url', 'poster_url', 'tags',
    'country_code', 'province_code', 'city_code', 'district_code', 'source', 'source_id', 'imported_at'];
  const merged = { ...parent };
  for (const k of SCALAR) {
    if (sup[k] != null && sup[k] !== '') merged[k] = sup[k];
  }
  // 描述类字段：补充内容追加到原活动
  if (sup.description != null && sup.description !== '') {
    merged.description = (parent.description ? parent.description + '\n\n' : '') + '【信息补充】\n' + sup.description;
  }
  await updateEvent(db, parent.id, merged);
  // 补充行标记 merged（不再单独展示）
  await db.prepare("UPDATE conventions SET review_status = 'merged' WHERE id = ?").bind(supplementId).run();
  return getEvent(db, parent.id);
}

export async function requestClaim(db, id, userId) {
  await db
    .prepare("UPDATE conventions SET organizer_claim_status = 'pending', organizer_claim_user_id = ? WHERE id = ? AND organizer_claim_status = 'none'")
    .bind(userId, id)
    .run();
  return getEvent(db, id);
}

// 通过认领：把活动归给「发起认领的用户」（organizer_claim_user_id），而非审核管理员。
// 同时把认领人升级为「主办」角色——只从 user 提升，已是主办/管理员/站长则不动。
export async function approveClaim(db, id) {
  const ev = await getEvent(db, id);
  if (!ev || ev.organizer_claim_status !== 'pending') return ev;
  const claimer = ev.organizer_claim_user_id != null ? ev.organizer_claim_user_id : null;
  await db
    .prepare("UPDATE conventions SET organizer_claim_status = 'approved', organizer_user_id = ? WHERE id = ? AND organizer_claim_status = 'pending'")
    .bind(claimer, id)
    .run();
  if (claimer != null) {
    const u = await db.prepare('SELECT id, role FROM users WHERE id = ?').bind(claimer).first();
    if (u && u.role === 'user') {
      await db.prepare('UPDATE users SET role = ? WHERE id = ?').bind('organizer', claimer).run();
    }
  }
  return getEvent(db, id);
}

// 驳回认领：回到未认领状态，清空申请人，允许重新申请。
// 若被驳回者因此不再拥有任何已通过的认领活动，且当前角色就是主办，则降回舟友，
// 避免「主办」身份只增不减；管理员/站长及手动任命的主办不受影响（只降 role='organizer' 且无残余认领的）。
export async function rejectClaim(db, id) {
  const ev = await getEvent(db, id);
  const claimer = ev && ev.organizer_claim_user_id != null ? ev.organizer_claim_user_id : null;
  await db
    .prepare("UPDATE conventions SET organizer_claim_status = 'none', organizer_claim_user_id = NULL WHERE id = ? AND organizer_claim_status = 'pending'")
    .bind(id)
    .run();
  if (claimer != null) {
    const u = await db.prepare('SELECT id, role FROM users WHERE id = ?').bind(claimer).first();
    if (u && u.role === 'organizer') {
      const left = await db
        .prepare("SELECT COUNT(*) AS n FROM conventions WHERE organizer_user_id = ? AND organizer_claim_status = 'approved'")
        .bind(claimer)
        .first();
      if (!left || Number(left.n) === 0) {
        await db.prepare('UPDATE users SET role = ? WHERE id = ?').bind('user', claimer).run();
      }
    }
  }
  return getEvent(db, id);
}

// 撤销已通过的认领（管理员专用）：清空活动上的认领关联，并在认领人不再持有
// 任何已通过认领且角色为 organizer 时降回 user。与 rejectClaim 的区别是只处理
// approved 状态；pending 的认领仍走 rejectClaim。清空 organizer_user_id 会让
// canEditEvent 立即失去主办权限。
export async function revokeClaim(db, id) {
  const ev = await getEvent(db, id);
  if (!ev || ev.organizer_claim_status !== 'approved') return ev;
  const claimer = ev.organizer_user_id != null ? ev.organizer_user_id : ev.organizer_claim_user_id;
  await db
    .prepare("UPDATE conventions SET organizer_claim_status = 'none', organizer_claim_user_id = NULL, organizer_user_id = NULL WHERE id = ? AND organizer_claim_status = 'approved'")
    .bind(id)
    .run();
  if (claimer != null) {
    const u = await db.prepare('SELECT id, role FROM users WHERE id = ?').bind(claimer).first();
    if (u && u.role === 'organizer') {
      const left = await db
        .prepare("SELECT COUNT(*) AS n FROM conventions WHERE organizer_user_id = ? AND organizer_claim_status = 'approved'")
        .bind(claimer)
        .first();
      if (!left || Number(left.n) === 0) {
        await db.prepare('UPDATE users SET role = ? WHERE id = ?').bind('user', claimer).run();
      }
    }
  }
  return getEvent(db, id);
}

// 已通过的认领列表（后台撤销用）：只取展示所需列，避免全字段 JOIN。
export async function listApprovedClaims(db) {
  const r = await db
    .prepare(
      `SELECT c.id, c.title, c.city, c.start_date, c.organizer,
        u.id AS claim_user_id, u.username AS claim_user_name, u.amid AS claim_user_amid, u.role AS claim_user_role
        FROM conventions c
        LEFT JOIN users u ON u.id = c.organizer_user_id
        WHERE c.organizer_claim_status = 'approved'
        ORDER BY c.updated_at DESC`
    )
    .all();
  return r.results || [];
}

// 待审认领列表：organizer_claim_status = 'pending' 的活动，附带认领申请人信息。
export async function listPendingClaims(db) {
  const r = await db
    .prepare(
      `SELECT c.*, ${STATUS_SQL} AS status,
        u.username AS submitted_by_name, u.amid AS submitted_by_amid,
        cu.username AS claim_user_name, cu.amid AS claim_user_amid
        FROM conventions c
        LEFT JOIN users u ON u.id = c.submitted_by
        LEFT JOIN users cu ON cu.id = c.organizer_claim_user_id
        WHERE c.organizer_claim_status = 'pending'
        ORDER BY c.updated_at ASC`
    )
    .all();
  return (r.results || []).map(parseRow);
}

// 内部列：任何调用方（含 mergeSupplement）都不允许覆盖，一律沿用库中现值
const EVENT_PROTECTED_COLS = [
  'submitted_by', 'verified', 'source', 'source_id', 'imported_at',
  'review_status', 'submission_type', 'parent_event_id',
  'organizer_user_id', 'organizer_claim_status', 'organizer_claim_user_id',
];
export async function updateEvent(db, id, data) {
  const existing = await getEvent(db, id);
  if (!existing) return null;
  const merged = normalizeEvent({ ...existing, ...data });
  for (const k of EVENT_PROTECTED_COLS) merged[k] = existing[k];
  await db
    .prepare(
      `UPDATE conventions SET
        title=?, start_date=?, end_date=?, province=?,
        city=?, district=?, country=?, venue=?, address=?, longitude=?, latitude=?,
        description=?, organizer=?, source_url=?,
        poster_url=?, verified=?, tags=?,
        country_code=?, province_code=?, city_code=?, district_code=?,
        source=?, source_id=?, imported_at=?,
        submitted_by=?, updated_at=datetime('now')
      WHERE id=?`
    )
    .bind(
      merged.title, merged.start_date, merged.end_date, merged.province,
      merged.city, merged.district, merged.country, merged.venue, merged.address, merged.longitude, merged.latitude,
      merged.description, merged.organizer, merged.source_url,
      merged.poster_url, merged.verified, merged.tags,
      merged.country_code, merged.province_code, merged.city_code, merged.district_code,
      merged.source, merged.source_id, merged.imported_at,
      merged.submitted_by, id
    )
    .run();
  return getEvent(db, id);
}

export async function deleteEvent(db, id) {
  const r = await db.prepare('DELETE FROM conventions WHERE id = ?').bind(id).run();
  return (r.meta && r.meta.changes > 0) || (r.changes && r.changes > 0);
}

export async function countEvents(db) {
  const r = await db.prepare('SELECT COUNT(*) AS n FROM conventions').first();
  return r ? r.n : 0;
}

export async function allCities(db) {
  const r = await db
    .prepare(
      `SELECT city, COUNT(*) AS n FROM conventions WHERE city IS NOT NULL GROUP BY city ORDER BY n DESC, city`
    )
    .all();
  return r.results || [];
}

// 仅更新坐标
export async function saveCoords(db, id, lng, lat) {
  await db
    .prepare('UPDATE conventions SET longitude=?, latitude=? WHERE id=?')
    .bind(lng, lat, id)
    .run();
}

// 取缺坐标的活动（管理员一键补全）
export async function getMissingCoords(db) {
  const r = await db
    .prepare('SELECT * FROM conventions WHERE longitude IS NULL AND address IS NOT NULL')
    .all();
  return r.results || [];
}

// ---------------- 日期解析 / 归一化 ----------------
function pad2(n) { return String(n).padStart(2, '0'); }
function isValidMD(mo, d) { return mo >= 1 && mo <= 12 && d >= 1 && d <= 31; }

function parseDateRange(raw) {
  if (raw == null) return { start: null, end: null };
  const s = String(raw).replace(/\n/g, ' ').trim();
  const found = [];
  const re = /(\d{4})[/-](\d{1,2})[/-](\d{1,2})|(\d{1,2})[/-](\d{1,2})/g;
  let m;
  while ((m = re.exec(s))) {
    if (m[1]) {
      const y = +m[1], mo = +m[2], d = +m[3];
      if (isValidMD(mo, d)) found.push(`${y}-${pad2(mo)}-${pad2(d)}`);
    } else {
      const mo = +m[4], d = +m[5];
      if (isValidMD(mo, d)) found.push(`${new Date().getFullYear()}-${pad2(mo)}-${pad2(d)}`);
    }
  }
  if (!found.length) return { start: null, end: null };
  if (found.length === 1) return { start: found[0], end: found[0] };
  return { start: found[0], end: found[found.length - 1] };
}

function normalizeEvent(d) {
  const out = { ...d };
  for (const k of Object.keys(out)) {
    if (out[k] === undefined) out[k] = null;
  }
  if (out.start_date != null) {
    const r = parseDateRange(out.start_date);
    out.start_date = r.start;
    if (out.end_date == null && r.end && r.end !== r.start) out.end_date = r.end;
  }
  if (out.end_date != null) {
    const r = parseDateRange(out.end_date);
    out.end_date = r.end || r.start || null;
  }
  if (Array.isArray(out.tags)) out.tags = JSON.stringify(out.tags);
  else if (typeof out.tags === 'string') {
    try {
      const arr = JSON.parse(out.tags);
      out.tags = Array.isArray(arr) ? out.tags : JSON.stringify([]);
    } catch {
      out.tags = JSON.stringify([]);
    }
  } else if (out.tags == null) {
    out.tags = JSON.stringify([]);
  }
  if (out.longitude !== null && out.longitude !== undefined) out.longitude = Number(out.longitude);
  if (out.latitude !== null && out.latitude !== undefined) out.latitude = Number(out.latitude);
  if (out.country == null) out.country = '中国'; // 本站以国内活动为主，缺省归一为中国
  out.verified = out.verified ? 1 : 0;
  return out;
}

/* ---------------- 登录限流 ---------------- */
// 读限流记录
export async function getLoginThrottle(db, key) {
  return db.prepare('SELECT key, fails, locked_until FROM login_throttle WHERE key = ?').bind(key).first();
}

// 记录一次失败；达到上限则锁定 lockMinutes 分钟。返回当前失败次数。
export async function recordLoginFail(db, key, maxFails = 10, lockMinutes = 15) {
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  await db.prepare(
    `INSERT INTO login_throttle (key, fails, updated_at) VALUES (?, 1, ?)
     ON CONFLICT(key) DO UPDATE SET fails = fails + 1, updated_at = ?`
  ).bind(key, nowIso, nowIso).run();
  const row = await getLoginThrottle(db, key);
  const fails = row ? row.fails : 1;
  if (fails >= maxFails) {
    const until = new Date(now + lockMinutes * 60 * 1000).toISOString();
    await db.prepare('UPDATE login_throttle SET locked_until = ? WHERE key = ?').bind(until, key).run();
  }
  // 清理陈旧记录：只删「当前未锁定」且「24h 内没有失败活动」的行。
  // 旧条件 (locked_until IS NULL AND fails = 0) OR locked_until < cutoff 漏掉了
  // 「失败过但没到锁定上限、之后再没登录」的行，这类行永远删不掉、会无限堆积
  // （线上实测已有 192 行）。updated_at 为 NULL 的是 0011 之前的遗留行，无时间
  // 信息，只要当前没在锁定中就直接淘汰；正在锁定的行一律保留，避免提前解锁。
  await db.prepare(
    `DELETE FROM login_throttle
     WHERE (locked_until IS NULL OR locked_until < ?)
       AND (updated_at IS NULL OR updated_at < ?)`
  ).bind(nowIso, new Date(now - 24 * 60 * 60 * 1000).toISOString()).run();
  return fails;
}

// 登录成功：清除该 key 的失败记录
export async function clearLoginThrottle(db, key) {
  await db.prepare('DELETE FROM login_throttle WHERE key = ?').bind(key).run();
}

/* ---------------- 订阅源 ---------------- */
// RSS / 日历订阅用：已审核且未结束的活动，按收录时间倒序
export async function listFeedEvents(db, limit = 30) {
  const today = new Date().toISOString().slice(0, 10);
  const r = await db
    .prepare(
      `SELECT id, title, start_date, end_date, province, city, venue, address, description, created_at
       FROM conventions
       WHERE review_status = 'approved' AND COALESCE(end_date, start_date) >= ?
       ORDER BY created_at DESC LIMIT ?`
    )
    .bind(today, limit)
    .all();
  return r.results || [];
}
