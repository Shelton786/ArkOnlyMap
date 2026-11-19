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
// 本地集成测试：用真实 Hono 应用 + 内存 SQLite 充当 D1，验证路由与 SQL。
// 无需 Cloudflare 账号即可运行： npm run test:local
import Database from 'better-sqlite3';
import { createApp } from '../src/app.js';
import { listEventRefs, recordLoginFail } from '../src/db-d1.js';
import { readFileSync, readdirSync } from 'node:fs';

const bs = new Database(':memory:');
bs.pragma('journal_mode = WAL');

class FakeStmt {
  constructor(sql) { this._sql = sql; this._vals = []; }
  bind(...vals) { this._vals = vals; return this; }
  async all() { return { results: bs.prepare(this._sql).all(...this._vals) }; }
  async first() { return bs.prepare(this._sql).get(...this._vals) ?? null; }
  async run() {
    const r = bs.prepare(this._sql).run(...this._vals);
    return { meta: { last_row_id: Number(r.lastInsertRowid), changes: r.changes } };
  }
}
class FakeD1 { prepare(sql) { return new FakeStmt(sql); } async exec(sql) { bs.exec(sql); return {}; } }

const env = {
  DB: new FakeD1(),
  AMAP_KEY: 'test_js_key', AMAP_SECURITY_CODE: 'test_sec',
  AMAP_WEB_KEY: 'test_web_key', AMAP_WEB_SECRET: '',
  SESSION_SECRET: 'test-secret-for-local',
};
// Node 环境没有 Cloudflare Cache API：给空实现，让边缘缓存分支直接走 MISS。
globalThis.caches = { default: { match: async () => undefined, put: async () => {}, delete: async () => true } };

// 按文件名顺序应用全部迁移：登录限流、认领人等表在 0003+ 才出现，只跑前两个会缺表。
const migrationDir = new URL('../migrations/', import.meta.url);
for (const f of readdirSync(migrationDir).filter((x) => x.endsWith('.sql')).sort()) {
  await env.DB.exec(readFileSync(new URL(f, migrationDir), 'utf8'));
}
const app = createApp();
// 双提交 CSRF：写请求须把登录时下发的 ark_csrf 同时放进 Cookie 与 X-CSRF-Token。
// 统一在此注入，避免每个用例重复拼头；顺带记录新签发会话对应的 token。
const csrfBySession = {};
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const req = async (p, init = {}) => {
  const method = (init.method || 'GET').toUpperCase();
  let options = init;
  if (!SAFE_METHODS.has(method)) {
    const headers = new Headers(init.headers || {});
    const cookie = headers.get('Cookie') || '';
    const sess = cookie.match(/ark_session=([^;]+)/)?.[1];
    const csrf = sess ? csrfBySession[sess] : null;
    if (csrf) {
      headers.set('X-CSRF-Token', csrf);
      headers.set('Cookie', `${cookie}; ark_csrf=${csrf}`);
      options = { ...init, headers };
    }
  }
  const res = await app.request(p, options, env);
  const raw = res.headers.get('set-cookie') || '';
  const sess = raw.match(/ark_session=([^;]+)/)?.[1];
  const csrf = raw.match(/ark_csrf=([^;]+)/)?.[1];
  if (sess && csrf) csrfBySession[sess] = csrf;
  return res;
};

let pass = 0, fail = 0;
const check = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('  ✅', name); }
  else { fail++; console.log('  ❌', name, extra); }
};

const run = async () => {
  let j = await (await req('/api/config')).json();
  check('config.amapKey', j.amapKey === 'test_js_key');
  check('config.geocodeEnabled', j.geocodeEnabled === true);

  let r = await req('/api/auth/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: '博士', password: 'arknights' }) });
  j = await r.json();
  check('register 返回 user', j.user?.username === '博士');
  check('首位用户为 site_admin', j.user?.role === 'site_admin', `got ${j.user?.role}`);
  const token = (r.headers.get('set-cookie') || '').split('ark_session=')[1]?.split(';')[0];
  check('register 写入 Set-Cookie', !!token);

  j = await (await req('/api/auth/me', { headers: { Cookie: `ark_session=${token}` } })).json();
  check('me 返回当前用户', j.user?.username === '博士');

  r = await req('/api/events', { method: 'POST', headers: { 'content-type': 'application/json', Cookie: `ark_session=${token}` }, body: JSON.stringify({ title: '测试集会', city: '上海市', province: '上海市', address: '某地', start_date: '2030-01-01', end_date: '2030-01-02' }) });
  j = await r.json();
  check('createEvent 201+id', r.status === 201 && j.id > 0, `status=${r.status}`);
  const id = j.id;

  j = await (await req('/api/events?limit=100')).json();
  check('listEvents 含新建', Array.isArray(j.items) && j.items.some((e) => e.id === id));

  // P1 列表瘦列：全量列表只下发首屏必需字段，详情由 /api/events/:id 按需补齐
  const LIST_FIELDS = ['id', 'title', 'start_date', 'end_date', 'city', 'country', 'venue',
    'address', 'organizer', 'longitude', 'latitude', 'review_status', 'submission_type', 'status'];
  const listItem = j.items.find((e) => e.id === id) || {};
  check('P1 列表字段集恰好 14 个', Object.keys(listItem).length === LIST_FIELDS.length,
    `got ${Object.keys(listItem).length}: ${Object.keys(listItem).join(',')}`);
  check('P1 列表字段与白名单一致', LIST_FIELDS.every((k) => k in listItem));
  check('P1 列表不含详情大字段', !('description' in listItem) && !('poster_url' in listItem)
    && !('source_url' in listItem) && !('tags' in listItem));
  check('P1 列表不含内部 ID / 行政编码', !('submitted_by' in listItem)
    && !('organizer_user_id' in listItem) && !('city_code' in listItem));
  check('P1 列表保留地点名称与补坐标入参',
    listItem.city === '上海市' && listItem.country === '中国' && listItem.address === '某地');

  j = await (await req(`/api/events/${id}`)).json();
  check('getEvent 正常', j.id === id);
  check('P1 详情补齐展示字段但不泄露内部 ID',
    'description' in j && 'poster_url' in j && 'tags' in j
    && !('submitted_by' in j) && !('organizer_user_id' in j) && !('source_id' in j));
  check('P1 匿名详情权限布尔为 false',
    j.permissions?.can_edit === false && j.permissions?.can_delete === false);
  check('日期归一化 ISO', j.start_date === '2030-01-01' && j.end_date === '2030-01-02', `${j.start_date}/${j.end_date}`);
  check('status=upcoming(2030)', j.status === 'upcoming', `got ${j.status}`);

  r = await req('/api/events', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: '未授权' }) });
  // CSRF 中间件先于鉴权执行：未登录且无 ark_csrf 的写请求会先被 403 拦下。
  check('未登录创建被拒绝', r.status === 401 || r.status === 403, `status=${r.status}`);

  r = await req(`/api/events/${id}/coords`, { method: 'POST', headers: { 'content-type': 'application/json', Cookie: `ark_session=${token}` }, body: JSON.stringify({ longitude: 121.4, latitude: 31.2 }) });
  check('saveCoords ok', r.status === 200);
  j = await (await req(`/api/events/${id}`)).json();
  check('坐标已写入', Number(j.longitude) === 121.4 && Number(j.latitude) === 31.2, `${j.longitude}/${j.latitude}`);

  j = await (await req('/api/stats')).json();
  check('stats.events>=1', j.events >= 1, `events=${j.events}`);
  j = await (await req('/api/events/cities')).json();
  check('cities 含上海市', Array.isArray(j) && j.some((c) => c.city === '上海市'));

  // ---------------- 阶段 A：账户系统 / 审核流 ----------------
  // 首位用户应为 site_admin 且带 AMID
  const meDoc = await (await req('/api/auth/me', { headers: { Cookie: `ark_session=${token}` } })).json();
  check('me 含 AMID', /^AM-\d{8}$/.test(meDoc.user?.amid || ''), meDoc.user?.amid);

  // 注册第二位用户（舟友）→ role=user
  let r2 = await req('/api/auth/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: '舟友A', password: 'arknights', email: 'a@example.com' }) });
  let d2 = await r2.json();
  check('第二位用户 role=user', d2.user?.role === 'user', `got ${d2.user?.role}`);
  check('第二位用户有 AMID', /^AM-\d{8}$/.test(d2.user?.amid || ''), d2.user?.amid);
  const tokenUser = (r2.headers.get('set-cookie') || '').split('ark_session=')[1]?.split(';')[0];

  // 舟友用邮箱登录
  let rlogin = await req('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'a@example.com', password: 'arknights' }) });
  check('邮箱登录成功', rlogin.status === 200, `status=${rlogin.status}`);

  // 舟友提交新活动 → pending
  let rSub = await req('/api/events', { method: 'POST', headers: { 'content-type': 'application/json', Cookie: `ark_session=${tokenUser}` }, body: JSON.stringify({ title: '待审集会', city: '杭州市', start_date: '2030-05-01' }) });
  let dSub = await rSub.json();
  check('舟友提交→pending', dSub.pending === true && dSub.review_status === 'pending', JSON.stringify(dSub).slice(0, 80));
  const pendingId = dSub.id;

  // 公开列表应包含 pending（approved+pending）
  let listPub = await (await req('/api/events?limit=100')).json();
  check('公开列表含 pending', listPub.items.some((e) => e.id === pendingId));

  // 管理员审核队列可见 pending
  let review = await (await req('/api/admin/review', { headers: { Cookie: `ark_session=${token}` } })).json();
  check('审核队列含 pending', Array.isArray(review) && review.some((e) => e.id === pendingId));

  // 管理员通过 → approved
  await req(`/api/admin/review/${pendingId}`, { method: 'POST', headers: { 'content-type': 'application/json', Cookie: `ark_session=${token}` }, body: JSON.stringify({ action: 'approve' }) });
  let approvedEv = await (await req(`/api/events/${pendingId}`)).json();
  check('审核通过→approved', approvedEv.review_status === 'approved', approvedEv.review_status);

  // 舟友补充该活动（supplement）
  let rSup = await req('/api/events', { method: 'POST', headers: { 'content-type': 'application/json', Cookie: `ark_session=${tokenUser}` }, body: JSON.stringify({ title: '待审集会', city: '杭州市', venue: '补充场馆', start_date: '2030-05-01', submission_type: 'supplement', parent_event_id: pendingId }) });
  let dSup = await rSup.json();
  check('补充提交→pending+supplement', dSup.review_status === 'pending' && dSup.submission_type === 'supplement', JSON.stringify(dSup).slice(0, 80));
  const supId = dSup.id;

  // 管理员通过补充 → 合并进原活动，补充行 merged
  await req(`/api/admin/review/${supId}`, { method: 'POST', headers: { 'content-type': 'application/json', Cookie: `ark_session=${token}` }, body: JSON.stringify({ action: 'approve' }) });
  let mergedParent = await (await req(`/api/events/${pendingId}`)).json();
  // merged 行对普通访客返回 404（安全修复后），且内部字段仅管理员可见
  let mergedSup = await (await req(`/api/events/${supId}`, { headers: { Cookie: `ark_session=${token}` } })).json();
  check('合并后原活动 venue 更新', mergedParent.venue === '补充场馆', mergedParent.venue);
  check('补充行标记 merged', mergedSup.review_status === 'merged', mergedSup.review_status);

  // 认领流程
  let rClaim = await req(`/api/events/${pendingId}/claim`, { method: 'POST', headers: { Cookie: `ark_session=${tokenUser}` } });
  check('认领请求 pending', (await rClaim.json()).organizer_claim_status === 'pending');
  await req(`/api/events/${pendingId}/claim/approve`, { method: 'POST', headers: { Cookie: `ark_session=${token}` } });
  // organizer_user_id 属内部字段，公开投影不再返回，需用管理员身份查看
  let claimed = await (await req(`/api/events/${pendingId}`, { headers: { Cookie: `ark_session=${token}` } })).json();
  check('认领通过→approved+organizer_user_id', claimed.organizer_claim_status === 'approved' && claimed.organizer_user_id != null);

  // 用户管理
  let usersDoc = await (await req('/api/admin/users', { headers: { Cookie: `ark_session=${token}` } })).json();
  let users = usersDoc.items || [];
  check('用户列表含舟友A', Array.isArray(users) && users.some((u) => u.username === '舟友A'));
  check('用户列表返回分页元信息', usersDoc.total >= 2 && usersDoc.page === 1 && usersDoc.limit === 20,
    JSON.stringify(usersDoc).slice(0, 120));
  check('用户列表附带业务统计', 'event_count' in (users[0] || {}) && 'claim_count' in (users[0] || {}));
  let found = await (await req('/api/admin/users?q=' + encodeURIComponent('舟友A'), { headers: { Cookie: `ark_session=${token}` } })).json();
  check('用户列表搜索命中', found.total === 1 && found.items[0].username === '舟友A', JSON.stringify(found.total));
  // site_admin 把舟友A 提为 organizer
  let target = users.find((u) => u.username === '舟友A');
  let roleRes = await req(`/api/admin/users/${target.id}/role`, { method: 'POST', headers: { 'content-type': 'application/json', Cookie: `ark_session=${token}` }, body: JSON.stringify({ role: 'organizer' }) });
  check('提为 organizer 成功', roleRes.status === 200, `status=${roleRes.status}`);

  // 造一个 admin（非 site_admin）来验证权限收敛
  let rB = await req('/api/auth/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: '管理员B', password: 'arknights' }) });
  let dB = await rB.json();
  await req(`/api/admin/users/${dB.user.id}/role`, { method: 'POST', headers: { 'content-type': 'application/json', Cookie: `ark_session=${token}` }, body: JSON.stringify({ role: 'admin' }) });
  const tokenAdmin = (rB.headers.get('set-cookie') || '').split('ark_session=')[1]?.split(';')[0];

  // admin 不能提 admin（仅 site_admin 可）
  let forbid = await req(`/api/admin/users/${target.id}/role`, { method: 'POST', headers: { 'content-type': 'application/json', Cookie: `ark_session=${tokenAdmin}` }, body: JSON.stringify({ role: 'admin' }) });
  check('admin 不可提 admin(403)', forbid.status === 403, `status=${forbid.status}`);
  // admin 可把他人设为 user
  let demote = await req(`/api/admin/users/${target.id}/role`, { method: 'POST', headers: { 'content-type': 'application/json', Cookie: `ark_session=${tokenAdmin}` }, body: JSON.stringify({ role: 'user' }) });
  check('admin 可设 user(200)', demote.status === 200, `status=${demote.status}`);

  // 批量改角色：部分成功也逐条返回原因
  let batch = await req('/api/admin/users/roles', {
    method: 'POST', headers: { 'content-type': 'application/json', Cookie: `ark_session=${token}` },
    body: JSON.stringify({ ids: [target.id, 99999], role: 'organizer' }),
  });
  let batchDoc = await batch.json();
  check('批量改角色部分成功', batch.status === 200 && batchDoc.updated?.length === 1 && batchDoc.failed?.length === 1,
    JSON.stringify(batchDoc));
  let detail = await req(`/api/admin/users/${target.id}/events`, { headers: { Cookie: `ark_session=${token}` } });
  check('用户活动详情接口', detail.status === 200 && Array.isArray((await detail.json()).items));

  // ---------------- 修改密码回归 ----------------
  // 曾因改密接口复用 getUserById（不投影 password_hash）而全量失效；
  // 这组用例锁住「输对当前密码必须能改」这一行为。
  const changePwd = (old_password, new_password) => req('/api/auth/password', {
    method: 'POST',
    headers: { 'content-type': 'application/json', Cookie: `ark_session=${token}` },
    body: JSON.stringify({ old_password, new_password }),
  });
  const tryLogin = (username, password) => req('/api/auth/login', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });

  // 第二台设备：改密前用同一密码再登录一次，用来验证「踢掉所有设备」
  let dev2 = await tryLogin('博士', 'arknights');
  const dev2Token = (dev2.headers.get('set-cookie') || '').split('ark_session=')[1]?.split(';')[0];
  check('改密：第二设备登录成功', dev2.status === 200 && !!dev2Token);
  let meDev2 = await (await req('/api/auth/me', { headers: { Cookie: `ark_session=${dev2Token}` } })).json();
  check('改密：改密前第二设备会话有效', meDev2.user?.username === '博士');

  let pw = await changePwd('not-the-password', 'newarknights');
  check('改密：旧密码错误→401', pw.status === 401, `status=${pw.status}`);
  check('改密：错误旧密码不改库', (await tryLogin('博士', 'arknights')).status === 200);
  pw = await changePwd('arknights', '12345');
  check('改密：新密码过短→400', pw.status === 400, `status=${pw.status}`);
  pw = await changePwd('arknights', 'x'.repeat(129));
  check('改密：新密码过长→400', pw.status === 400, `status=${pw.status}`);
  // 绕过 req() 的自动 CSRF 注入，验证双提交校验仍然生效
  const noCsrf = await app.request('/api/auth/password', {
    method: 'POST',
    headers: { 'content-type': 'application/json', Cookie: `ark_session=${token}` },
    body: JSON.stringify({ old_password: 'arknights', new_password: 'newarknights' }),
  }, env);
  check('改密：缺 CSRF→403', noCsrf.status === 403, `status=${noCsrf.status}`);

  pw = await changePwd('arknights', 'newarknights');
  check('改密：正确旧密码→200', pw.status === 200, `status=${pw.status}`);
  const cleared = pw.headers.get('set-cookie') || '';
  check('改密：注销当前会话 Cookie', /ark_session=;/.test(cleared) && /Max-Age=0/.test(cleared), cleared.slice(0, 140));
  check('改密：旧密码登录失败', (await tryLogin('博士', 'arknights')).status === 401);
  let relog = await tryLogin('博士', 'newarknights');
  check('改密：新密码登录成功', relog.status === 200, `status=${relog.status}`);
  check('改密：角色保持不变', (await relog.json()).user?.role === 'site_admin');

  // 会话版本号：改密码会让此前签发的所有 token（含其它设备）立即失效
  const meOld1 = await (await req('/api/auth/me', { headers: { Cookie: `ark_session=${token}` } })).json();
  check('改密：发起改密的设备被踢下线', meOld1.user === null, JSON.stringify(meOld1).slice(0, 80));
  const meOld2 = await (await req('/api/auth/me', { headers: { Cookie: `ark_session=${dev2Token}` } })).json();
  check('改密：第二设备被踢下线', meOld2.user === null, JSON.stringify(meOld2).slice(0, 80));
  const adminWithOld = await req('/api/admin/users', { headers: { Cookie: `ark_session=${dev2Token}` } });
  check('改密：旧 token 访问管理接口→401', adminWithOld.status === 401, `status=${adminWithOld.status}`);
  const freshToken = (relog.headers.get('set-cookie') || '').split('ark_session=')[1]?.split(';')[0];
  const freshVer = JSON.parse(Buffer.from(freshToken.split('.')[0], 'base64url').toString('utf8')).ver;
  check('改密：新 token 带会话版本 ver=1', freshVer === 1, `ver=${freshVer}`);
  const meFresh = await (await req('/api/auth/me', { headers: { Cookie: `ark_session=${freshToken}` } })).json();
  check('改密：新会话有效', meFresh.user?.username === '博士');
  const meOther = await (await req('/api/auth/me', { headers: { Cookie: `ark_session=${tokenUser}` } })).json();
  check('改密：其他用户会话不受影响', meOther.user?.username === '舟友A');

  // ---------------- 阶段 B：P1 重构回归 ----------------
  const detailAdmin2 = await (await req(`/api/events/${id}`, { headers: { Cookie: `ark_session=${freshToken}` } })).json();
  check('P1 管理员详情权限布尔为 true',
    detailAdmin2.permissions?.can_edit === true && detailAdmin2.permissions?.can_delete === true);
  const detailOther2 = await (await req(`/api/events/${id}`, { headers: { Cookie: `ark_session=${tokenUser}` } })).json();
  check('P1 他人活动权限布尔为 false', detailOther2.permissions?.can_edit === false);
  const detailMine2 = await (await req(`/api/events/${pendingId}`, { headers: { Cookie: `ark_session=${tokenUser}` } })).json();
  check('P1 本人提交活动权限布尔为 true', detailMine2.permissions?.can_edit === true,
    JSON.stringify(detailMine2.permissions));

  const refs = await listEventRefs(env.DB, { page: 1, limit: 100 });
  check('P1 sitemap 窄查询只回 id + 时间戳',
    refs.total >= 1 && Object.keys(refs.items[0]).sort().join(',') === 'created_at,id,updated_at');

  const usersPaged = await (await req('/api/admin/users?q=' + encodeURIComponent('舟友A') + '&limit=1',
    { headers: { Cookie: `ark_session=${freshToken}` } })).json();
  check('P1 用户列表筛选分页后统计仍正确',
    usersPaged.items.length === 1 && usersPaged.items[0].event_count >= 1
      && typeof usersPaged.items[0].claim_count === 'number',
    JSON.stringify(usersPaged.items[0]));

  // 0011 加列后的限流清理：遗留行清掉、锁定中的行保留、新行带时间戳
  bs.prepare('INSERT OR REPLACE INTO login_throttle (key, fails, locked_until, updated_at) VALUES (?, ?, NULL, NULL)')
    .run('legacy-key', 5);  bs.prepare('INSERT OR REPLACE INTO login_throttle (key, fails, locked_until, updated_at) VALUES (?, ?, ?, NULL)')
    .run('locked-key', 10, new Date(Date.now() + 600000).toISOString());
  await recordLoginFail(env.DB, 'probe-key');
  check('P1 限流：迁移前遗留行被清理',
    !bs.prepare('SELECT 1 FROM login_throttle WHERE key = ?').get('legacy-key'));
  check('P1 限流：锁定中的行保留',
    !!bs.prepare('SELECT 1 FROM login_throttle WHERE key = ?').get('locked-key'));
  check('P1 限流：新写入行带 updated_at',
    !!bs.prepare('SELECT updated_at FROM login_throttle WHERE key = ?').get('probe-key')?.updated_at);

  // ---------------- 管理员撤销认领 ----------------
  const deniedRevoke = await req(`/api/events/${pendingId}/claim/revoke`,
    { method: 'POST', headers: { Cookie: `ark_session=${tokenUser}` } });
  check('普通用户无权撤销认领', deniedRevoke.status === 403, `status=${deniedRevoke.status}`);
  const approvedClaims = await (await req('/api/admin/claims/approved',
    { headers: { Cookie: `ark_session=${freshToken}` } })).json();
  check('已通过认领列表含目标活动', Array.isArray(approvedClaims)
    && approvedClaims.some((e) => e.id === pendingId));
  const revoked = await req(`/api/events/${pendingId}/claim/revoke`,
    { method: 'POST', headers: { Cookie: `ark_session=${freshToken}` } });
  check('管理员撤销认领成功', revoked.ok, `status=${revoked.status}`);
  const afterRevoke = await (await req(`/api/events/${pendingId}`,
    { headers: { Cookie: `ark_session=${freshToken}` } })).json();
  check('撤销后认领关联全部清空',
    afterRevoke.organizer_claim_status === 'none' && afterRevoke.organizer_user_id == null
      && afterRevoke.organizer_claim_user_id == null);
  const againRevoke = await req(`/api/events/${pendingId}/claim/revoke`,
    { method: 'POST', headers: { Cookie: `ark_session=${freshToken}` } });
  check('重复撤销返回 409', againRevoke.status === 409, `status=${againRevoke.status}`);

  console.log(`\n结果：通过 ${pass} / 失败 ${fail}`);
  process.exit(fail ? 1 : 0);
};
run().catch((e) => { console.error('测试异常:', e); process.exit(1); });
