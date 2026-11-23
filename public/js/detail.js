/*
 * ArkOnlyMap —— 舟友同好集会地图
 * Copyright © 2026 Booker786
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * 本文件由 app.js 拆分而来（2026.8.8），为经典脚本：
 * 依赖更早加载的 js/core.js 提供的全局绑定（state / esc / api 等）。
 */
'use strict';

/* ---------------- 活动详情卡 ---------------- */
/* ---------------- 详情 ---------------- */
// 列表接口已瘦列：描述、海报、来源链接、认领状态、提交者等由详情接口按需补齐。
// 打开时先用列表数据立即渲染（无网络等待），再拉完整记录合并重绘一次。
// 同一活动只请求一次；in-flight promise 复用，快速连点不会重复发请求。
let _detailSeq = 0;
function fetchEventDetail(ev) {
  if (!ev || ev.__detailLoaded) return Promise.resolve(ev);
  if (ev.__detailPromise) return ev.__detailPromise;
  ev.__detailPromise = api(`/api/events/${ev.id}`)
    .then((r) => (r.ok ? r.json() : null))
    .then((full) => {
      if (full && typeof full === 'object' && full.id != null) {
        // status 由浏览器当天日期推算，不能被服务端按 UTC 算的值覆盖
        const localStatus = ev.status;
        Object.assign(ev, full);
        ev.status = localStatus;
      }
      ev.__detailLoaded = true;
      ev.__detailPromise = null;
      return ev;
    })
    .catch(() => { ev.__detailPromise = null; return ev; });
  return ev.__detailPromise;
}

function openDetail(ev) {
  state.selectedId = ev.id;
  applyFilters(); // 同步刷新列表激活态与标记层级
  renderDetailPanel(ev);
  const seq = ++_detailSeq;
  if (!ev.__detailLoaded) {
    fetchEventDetail(ev).then((full) => {
      // 快速切换活动时，只重绘当前仍选中的那条
      if (seq === _detailSeq && state.selectedId === ev.id) renderDetailPanel(full);
    });
  }
}

function renderDetailPanel(ev) {
  // B站图床(i0/i1/i2.hdslb.com)有 Referer 防盗链，no-referrer 才能正常显示
  const p = ev.poster_url ? `<img class="detail-poster" src="${esc(safeUrl(ev.poster_url))}" referrerpolicy="no-referrer" loading="lazy" onerror="this.style.display='none'"/>` : '';
  const link = safeUrl(ev.source_url) ? `<a class="detail-link" href="${esc(ev.source_url)}" target="_blank" rel="noopener">查看官方信息 ↗</a>` : '';
  const tags = Array.isArray(ev.tags) ? ev.tags : [];
  const u = state.user;
  const isAdmin = u && (u.role === 'admin' || u.role === 'site_admin');
  const isPending = ev.review_status === 'pending';
  const actions = [];
  if (link) actions.push(link);
  // 活动详情页（/event/<id>）：可被搜索引擎索引的独立页面，也方便分享单个集会
  actions.push(`<a class="detail-link" href="/event/${ev.id}" target="_blank" rel="noopener">活动详情页 ↗</a>`);
  if (canEdit(ev)) actions.push(`<button class="ak-btn ak-btn--sm" data-act="edit">编辑</button>`);
  if (canDelete(ev)) actions.push(`<button class="ak-btn ak-btn--sm ak-btn--danger" data-act="delete">删除</button>`);
  if (u && ev.review_status !== 'merged') actions.push(`<button class="ak-btn ak-btn--sm ak-btn--ghost" data-act="supplement">补充信息</button>`);
  if (u && ev.organizer_claim_status === 'none' && !(ev.organizer_user_id === u.id && ev.organizer_claim_status === 'approved')) {
    actions.push(`<button class="ak-btn ak-btn--sm ak-btn--ghost" data-act="claim">认领此集会</button>`);
  }
  if (isAdmin && ev.organizer_claim_status === 'pending') {
    actions.push(`<button class="ak-btn ak-btn--sm" data-act="approve-claim">通过认领</button>`);
  }
  const reviewTag = isPending
    ? `<span class="badge badge--pending">${ev.submission_type === 'supplement' ? '未确认·补充' : '未确认'}</span>`
    : '';
  const panel = document.getElementById('detail-panel');
  panel.innerHTML = `
    <button class="detail-close">×</button>
    ${p}
    <div class="detail-body">
      <h2 class="detail-title">${esc(ev.title)}</h2>
      <p class="detail-sub">${STATUS_TEXT[ev.status] || '待定'} · ${esc(fmtDate(ev))} ${reviewTag}</p>
      <div class="detail-rows">
        ${ev.city ? row('城市', ev.city + (isChina(ev.country) ? (ev.province ? ' / ' + ev.province : '') : (ev.country ? ' / ' + ev.country : ''))) : ''}
        ${ev.venue ? row('场馆', ev.venue) : ''}
        ${ev.address ? row('地址', ev.address) : ''}
        ${organizerRow(ev)}
        ${tags.length ? row('标签', tags.join('、')) : ''}
        ${ev.submitted_by_name ? `<div class="row"><span class="k">提交者</span><span class="v">${ev.submitted_by_amid ? `<a href="/account/${esc(ev.submitted_by_amid)}" style="color:var(--ak-primary);text-decoration:none;">${esc(ev.submitted_by_name)}</a>` : esc(ev.submitted_by_name)}</span></div>` : ''}
        ${isPending ? row('审核', ev.submission_type === 'supplement' ? '补充待合并' : '待管理员确认') : ''}
        ${ev.organizer_claim_status === 'pending' ? row('认领', '待管理员确认') : ''}
        ${ev.verified ? row('核实', '✓ 已核实') : ''}
      </div>
      ${ev.description ? `<div class="detail-desc">${esc(ev.description)}</div>` : ''}
      <div class="detail-actions">${actions.join('')}</div>
    </div>`;
  panel.querySelector('.detail-close').addEventListener('click', closeDetail);
  // 操作按钮直接闭包绑定当前活动，无需内联 onclick 与全局导出
  const actHandlers = {
    edit: () => openEdit(ev.id),
    delete: () => deleteEvent(ev.id),
    supplement: () => openSupplement(ev),
    claim: () => claimEvent(ev.id),
    'approve-claim': () => approveClaim(ev.id),
  };
  panel.querySelectorAll('button[data-act]').forEach((b) => {
    b.addEventListener('click', actHandlers[b.dataset.act]);
  });
  panel.classList.remove('hidden');
  panel.inert = false;
}
function row(k, v) { return `<div class="row"><span class="k">${esc(k)}</span><span class="v">${esc(v)}</span></div>`; }
// 主办行：认领通过后渲染为站内主页链接（与「提交者」一致），点击跳转到该主办的主页；
// 源资料里的主办名（organizer 文本）与账号昵称不一致时，作为原名附注保留。
function organizerRow(ev) {
  if (ev.organizer_claim_status === 'approved' && ev.organizer_user_amid) {
    const origin = ev.organizer && ev.organizer !== ev.organizer_user_name ? `（${esc(ev.organizer)}）` : '';
    return `<div class="row"><span class="k">主办</span><span class="v">` +
      `<a href="/account/${esc(ev.organizer_user_amid)}" style="color:var(--ak-primary);text-decoration:none;">${esc(ev.organizer_user_name || '本站同好')}</a>` +
      ` <span style="color:var(--text-mute);font-size:12px;">已认领</span>${origin}</span></div>`;
  }
  if (ev.organizer) return row('主办', ev.organizer);
  // 兜底：认领通过但账号异常（如用户被删）时，保持旧的「已认领」展示
  return ev.organizer_claim_status === 'approved' ? row('主办', '已认领') : '';
}
function closeDetail() {
  state.selectedId = null;
  const panel = document.getElementById('detail-panel');
  panel.classList.add('hidden');
  // 收起态用 translateX 移出屏幕但仍在 DOM 中，不加 inert 会被 Tab 聚焦到屏幕外
  panel.inert = true;
  applyFilters();
}
function canEdit(ev) {
  const u = state.user;
  if (!u || !ev) return false;
  if (u.role === 'admin' || u.role === 'site_admin') return true;
  // 列表已不含 submitted_by / organizer_user_id，权限结论改由详情接口给出
  // （服务端只回布尔值，不暴露内部用户 ID）；详情未到位时保守地不显示按钮。
  return !!(ev.permissions && ev.permissions.can_edit);
}
function canDelete(ev) {
  const u = state.user;
  if (!u || !ev) return false;
  if (u.role === 'admin' || u.role === 'site_admin') return true;
  return !!(ev.permissions && ev.permissions.can_delete);
}

async function claimEvent(id) {
  const r = await api(`/api/events/${id}/claim`, { method: 'POST' });
  if (!r.ok) { const d = await r.json().catch(() => ({})); toast(d.error || '认领失败'); return; }
  toast('已提交认领，等待管理员审核');
  const d = await r.json();
  const ev = state.events.find((e) => e.id === id);
  // 认领状态变了，详情缓存里的 permissions / 认领展示需重新拉取
  if (ev) { ev.__detailLoaded = false; Object.assign(ev, d); openDetail(ev); }
  else loadEvents({ fresh: true });
}

async function approveClaim(id) {
  const r = await api(`/api/events/${id}/claim/approve`, { method: 'POST' });
  if (!r.ok) { const d = await r.json().catch(() => ({})); toast(d.error || '操作失败'); return; }
  toast('已通过认领');
  const d = await r.json();
  const ev = state.events.find((e) => e.id === id);
  if (ev) { ev.__detailLoaded = false; Object.assign(ev, d); }
  openDetail(ev || d);
}
