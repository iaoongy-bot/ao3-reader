/* ================================================================
   AO3 读后感 - 数据层 & 全局状态
   ================================================================ */

const STORAGE_KEY = 'ao3_reading_notes';
const PENDING_SYNC_KEY = 'ao3_pending_sync_operations';
const DRAFT_KEY = 'ao3_note_draft';
let notes = [];
let currentView = 'bookshelf';
let editingId = null;
let currentDetailId = null;
let ocrWorker = null;
let activeFandom = '';
let activeCp = 'all';
let cloud = null;
let currentUser = null;
let syncInProgress = false;

// ========== Supabase 云端同步 ==========

function getPendingOperations() {
  try {
    const value = JSON.parse(localStorage.getItem(PENDING_SYNC_KEY) || '[]');
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

function setPendingOperations(operations) {
  localStorage.setItem(PENDING_SYNC_KEY, JSON.stringify(operations));
}

function queueSyncOperation(operation) {
  const pending = getPendingOperations().filter(item => item.id !== operation.id);
  pending.push(operation);
  setPendingOperations(pending);
  updateSyncStatus(navigator.onLine ? '等待同步' : '离线保存');
}

function initCloudClient() {
  const config = window.AO3_CLOUD_CONFIG || {};
  if (!config.supabaseUrl || !config.supabaseAnonKey || !window.supabase) return false;
  cloud = window.supabase.createClient(config.supabaseUrl, config.supabaseAnonKey, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
  });
  return true;
}

async function flushPendingOperations() {
  if (!cloud || !currentUser || !navigator.onLine) return false;
  const pending = getPendingOperations();
  if (pending.length === 0) return true;

  for (let i = 0; i < pending.length; i++) {
    const item = pending[i];
    const { data: existing, error: readError } = await cloud
      .from('ao3_notes')
      .select('updated_at')
      .eq('id', item.id)
      .maybeSingle();
    if (readError) throw readError;
    if (existing && new Date(existing.updated_at).getTime() > new Date(item.updatedAt).getTime()) {
      setPendingOperations(pending.slice(i + 1));
      continue;
    }
    const row = item.type === 'delete'
      ? { user_id: currentUser.id, id: item.id, data: {}, updated_at: item.updatedAt, deleted_at: item.updatedAt }
      : { user_id: currentUser.id, id: item.id, data: item.note, updated_at: item.updatedAt, deleted_at: null };
    const { error } = await cloud.from('ao3_notes').upsert(row, { onConflict: 'user_id,id' });
    if (error) throw error;
    setPendingOperations(pending.slice(i + 1));
  }
  return true;
}

// ========== 数据读写 ==========

function loadNotes() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    notes = raw ? JSON.parse(raw) : [];
  } catch (e) {
    notes = [];
  }
}

async function syncWithCloud() {
  if (!cloud || !currentUser || syncInProgress) return;
  syncInProgress = true;
  updateSyncStatus('同步中…');
  try {
    await flushPendingOperations();
    const { data: rows, error } = await cloud
      .from('ao3_notes')
      .select('id,data,updated_at,deleted_at');
    if (error) throw error;

    const localMap = new Map(notes.map(note => [note.id, note]));
    const remoteIds = new Set();
    for (const row of rows || []) {
      remoteIds.add(row.id);
      const local = localMap.get(row.id);
      const localTime = new Date(local?.updatedAt || 0).getTime();
      const remoteTime = new Date(row.updated_at || 0).getTime();
      if (row.deleted_at && remoteTime >= localTime) {
        localMap.delete(row.id);
      } else if (!row.deleted_at && (!local || remoteTime >= localTime)) {
        localMap.set(row.id, { ...row.data, id: row.id, updatedAt: row.updated_at });
      } else if (local && localTime > remoteTime) {
        queueSyncOperation({ type: 'upsert', id: local.id, note: local, updatedAt: local.updatedAt });
      }
    }

    for (const local of localMap.values()) {
      if (!remoteIds.has(local.id)) {
        queueSyncOperation({ type: 'upsert', id: local.id, note: local, updatedAt: local.updatedAt || new Date().toISOString() });
      }
    }

    notes = Array.from(localMap.values());
    saveNotes();
    await flushPendingOperations();
    renderBookshelf();
    updateSyncStatus('已同步');
  } catch (error) {
    console.warn('Cloud sync failed:', error);
    updateSyncStatus(navigator.onLine ? '同步失败' : '离线保存', true);
  } finally {
    syncInProgress = false;
  }
}

function saveNotes() {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(notes));
}

// 保存并同步到后端
function saveAndSync(note) {
  saveNotes();
  queueSyncOperation({ type: 'upsert', id: note.id, note, updatedAt: note.updatedAt });
  syncWithCloud();
}

// 删除并同步到后端
function deleteAndSync(id) {
  notes = notes.filter(n => n.id !== id);
  saveNotes();
  const updatedAt = new Date().toISOString();
  queueSyncOperation({ type: 'delete', id, updatedAt });
  syncWithCloud();
}

function generateId() {
  return Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
}

function findNoteById(id) {
  return notes.find(n => n.id === id);
}

function findNoteIndex(id) {
  return notes.findIndex(n => n.id === id);
}

// ========== 预置标签 ==========

const PRESET_TAGS = ['甜文', '虐心', 'HE', 'BE', '长草', '慢热', '神作', '文笔好', '设定绝', '待追更'];
const READING_STATUSES = ['追更中', '阅读中', '已读完', '已弃'];

function getReadingStatus(note) {
  return READING_STATUSES.includes(note?.readingStatus) ? note.readingStatus : '已读完';
}

// ========== 视图切换 ==========

const $bookshelfView = document.getElementById('bookshelf-view');
const $formView = document.getElementById('form-view');
const $detailView = document.getElementById('detail-view');
const $loginView = document.getElementById('login-view');
const $passwordResetView = document.getElementById('password-reset-view');
const $headerTitle = document.getElementById('header-title');
const $headerSubtitle = document.getElementById('header-subtitle');
const $btnBack = document.getElementById('btn-back');
const $headerActions = document.getElementById('header-actions');

function showView(view) {
  currentView = view;
  $loginView.style.display = view === 'login' ? 'flex' : 'none';
  $passwordResetView.style.display = view === 'password-reset' ? 'flex' : 'none';
  $bookshelfView.style.display = view === 'bookshelf' ? '' : 'none';
  $formView.style.display = view === 'form' ? '' : 'none';
  $detailView.style.display = view === 'detail' ? '' : 'none';

  if (view === 'login' || view === 'password-reset') {
    $headerTitle.textContent = '📖 AO3 读后感';
    $headerSubtitle.style.display = 'none';
    $btnBack.style.display = 'none';
    $headerActions.innerHTML = '';
    $btnAdd.style.display = 'none';
  } else if (view === 'bookshelf') {
    $headerTitle.textContent = '我的阅读手账';
    $headerSubtitle.style.display = '';
    $btnBack.style.display = 'none';
    renderHeaderActions();
    $btnAdd.style.display = '';
  } else if (view === 'form') {
    $headerTitle.textContent = editingId ? '编辑记录' : '添加记录';
    $headerSubtitle.style.display = 'none';
    $btnBack.style.display = '';
    renderHeaderActions();
    $btnAdd.style.display = 'none';
  } else if (view === 'detail') {
    $headerTitle.textContent = '文章详情';
    $headerSubtitle.style.display = 'none';
    $btnBack.style.display = '';
    renderHeaderActions();
    $btnAdd.style.display = 'none';
  }
}

function renderHeaderActions() {
  $headerActions.innerHTML = '<button id="sync-status" class="sync-status" type="button" title="点击立即同步" aria-live="polite">云端</button>';
  document.getElementById('sync-status').addEventListener('click', syncWithCloud);
}

function updateSyncStatus(text, isError = false) {
  const status = document.getElementById('sync-status');
  if (!status) return;
  status.textContent = text;
  status.classList.toggle('error', isError);
}

$btnBack.addEventListener('click', () => {
  if (currentView === 'form') {
    if (!confirmLeaveForm()) return;
    returnToBookshelf();
  } else if (currentView === 'detail') {
    returnToBookshelf();
  }
});

// ========== 书架页 ==========

let viewMode = 'card';
let activeTagFilter = null;
let searchQuery = '';
let bookshelfReturnPosition = null;

const $booksContainer = document.getElementById('books-container');
const EMPTY_STATE_HTML = `<div class="empty-state">
  <div class="empty-icon">📚</div>
  <p>还没有记录</p>
  <p class="empty-hint">点击下方 + 按钮添加第一条读后感吧</p>
</div>`;
const $searchInput = document.getElementById('search-input');
const $btnSearchClear = document.getElementById('btn-search-clear');
const $fandomTabs = document.getElementById('fandom-tabs');
const $cpTabs = document.getElementById('cp-tabs');
const $filterRating = document.getElementById('filter-rating');
const $filterBar = document.getElementById('filter-bar');
const $btnFilterToggle = document.getElementById('btn-filter-toggle');
const $filterReadingStatus = document.getElementById('filter-reading-status');
const $filterCompletionStatus = document.getElementById('filter-completion-status');
const $filterCp = document.getElementById('filter-cp');
const $sortBy = document.getElementById('sort-by');
const $resultCount = document.getElementById('result-count');
const $btnViewCard = document.getElementById('btn-view-card');
const $btnViewList = document.getElementById('btn-view-list');
const $activeTagFilters = document.getElementById('active-tag-filters');
const $activeFilterTags = document.getElementById('active-filter-tags');
const $btnClearTagFilter = document.getElementById('btn-clear-tag-filter');
const $btnExport = document.getElementById('btn-export');
const $btnImport = document.getElementById('btn-import');
const $inputImportFile = document.getElementById('input-import-file');
const $btnAdd = document.getElementById('btn-add');

function rememberBookshelfPosition(cardId = null, cardElement = null) {
  bookshelfReturnPosition = {
    cardId,
    viewportTop: cardElement ? cardElement.getBoundingClientRect().top : null,
    scrollY: window.scrollY,
  };
}

function restoreBookshelfPosition() {
  const position = bookshelfReturnPosition;
  if (!position) return;
  requestAnimationFrame(() => {
    const card = position.cardId
      ? [...$booksContainer.querySelectorAll('.book-card')].find(item => item.dataset.noteId === position.cardId)
      : null;
    if (card && Number.isFinite(position.viewportTop)) {
      const offset = card.getBoundingClientRect().top - position.viewportTop;
      window.scrollTo({ top: Math.max(0, window.scrollY + offset), behavior: 'auto' });
      card.focus({ preventScroll: true });
    } else {
      window.scrollTo({ top: position.scrollY, behavior: 'auto' });
    }
    bookshelfReturnPosition = null;
  });
}

function returnToBookshelf() {
  showView('bookshelf');
  renderBookshelf();
  restoreBookshelfPosition();
}

function getFilteredNotes() {
  let result = [...notes];

  // Fandom 筛选
  if (activeFandom) {
    result = result.filter(n => n.fandom === activeFandom);
  }

  // CP 筛选
  if (activeCp !== 'all') {
    result = result.filter(n => getCps(n.cp).includes(activeCp));
  }

  // 搜索
  if (searchQuery) {
    const q = searchQuery.toLowerCase();
    result = result.filter(n => [
      n.title, n.author, n.fandom, n.cp, n.summary, n.notes, n.workId,
      getReadingStatus(n), n.completionStatus,
      ...(Array.isArray(n.ao3Tags) ? n.ao3Tags : []),
      ...(Array.isArray(n.privateTags) ? n.privateTags : []),
    ].some(value => String(value || '').toLowerCase().includes(q)));
  }

  // 喜欢程度筛选
  const ratingFilter = $filterRating.value;
  if (ratingFilter !== 'all') {
    const r = parseInt(ratingFilter);
    result = result.filter(n => n.rating === r);
  }

  // 阅读状态筛选
  const statusFilter = $filterReadingStatus.value;
  if (statusFilter !== 'all') {
    result = result.filter(n => getReadingStatus(n) === statusFilter);
  }

  // AO3 文章完结状态筛选
  const completionStatusFilter = $filterCompletionStatus.value;
  if (completionStatusFilter !== 'all') {
    result = result.filter(n => n.completionStatus === completionStatusFilter);
  }

  // 标签筛选
  if (activeTagFilter) {
    result = result.filter(n =>
      (Array.isArray(n.ao3Tags) && n.ao3Tags.includes(activeTagFilter)) ||
      (Array.isArray(n.privateTags) && n.privateTags.includes(activeTagFilter))
    );
  }

  // 排序
  const sortVal = $sortBy.value;
  switch (sortVal) {
    case 'added-desc':
      result.sort((a, b) => getAddedTimestamp(b) - getAddedTimestamp(a));
      break;
    case 'added-asc':
      result.sort((a, b) => getAddedTimestamp(a) - getAddedTimestamp(b));
      break;
    case 'rating-desc':
      result.sort((a, b) => b.rating - a.rating);
      break;
    case 'rating-asc':
      result.sort((a, b) => a.rating - b.rating);
      break;
  }

  return result;
}

function getAddedTimestamp(note) {
  const createdTime = Date.parse(note.createdAt || '');
  if (Number.isFinite(createdTime)) return createdTime;
  const readingTime = Date.parse(note.readingDate || '');
  return Number.isFinite(readingTime) ? readingTime : 0;
}

function getUniqueFandoms() {
  const set = new Set();
  notes.forEach(n => {
    if (n.fandom) set.add(n.fandom);
  });
  return [...set];
}

function getCps(cpValue) {
  return String(cpValue || '')
    .split(/[,，;；\n]/)
    .map(value => value.trim())
    .filter(value => /[\/／]/.test(value) && !/[&＆]/.test(value));
}

function getCpStats(fandom) {
  const counts = new Map();
  notes.forEach(n => {
    if (fandom && n.fandom !== fandom) return;
    new Set(getCps(n.cp)).forEach(cp => {
      counts.set(cp, (counts.get(cp) || 0) + 1);
    });
  });
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh-CN'))
    .map(([cp, count]) => ({ cp, count }));
}

function buildFandomTabs() {
  const fandoms = getUniqueFandoms();

  // 如果当前选中的 fandom 已经没有记录了，重置为全部
  if (activeFandom && !fandoms.includes(activeFandom)) {
    activeFandom = '';
    activeCp = 'all';
  }

  let html = `<button class="fandom-tab${activeFandom === '' ? ' active' : ''}" data-fandom="">📚 全部</button>`;

  fandoms.forEach(f => {
    const active = activeFandom === f ? ' active' : '';
    html += `<button class="fandom-tab${active}" data-fandom="${escapeAttribute(f)}">${escapeHtml(f)}</button>`;
  });

  $fandomTabs.innerHTML = html;

  // 绑定事件
  $fandomTabs.querySelectorAll('.fandom-tab').forEach(tab => {
    tab.addEventListener('click', () => {
      const fandom = tab.dataset.fandom;
      activeFandom = fandom;
      activeCp = 'all';
      updateCpFilter();
      buildFandomTabs();
      renderBookshelf();
    });
  });
}

function updateCpFilter() {
  const cpStats = getCpStats(activeFandom);
  const cps = cpStats.map(item => item.cp);
  if (activeCp !== 'all' && !cps.includes(activeCp)) activeCp = 'all';

  $cpTabs.style.display = activeFandom ? 'flex' : 'none';
  let html = `<button class="cp-tab${activeCp === 'all' ? ' active' : ''}" data-cp="all">全部 CP</button>`;
  cpStats.forEach(({ cp }) => {
    const active = activeCp === cp ? ' active' : '';
    html += `<button class="cp-tab${active}" data-cp="${escapeAttribute(cp)}" title="${escapeAttribute(cp)}">${escapeHtml(cp)}</button>`;
  });
  $cpTabs.innerHTML = html;
  $cpTabs.querySelectorAll('.cp-tab').forEach(tab => {
    const cp = tab.dataset.cp;
    if (cp !== 'all') {
      const color = getCpAccentColor(cp);
      tab.style.setProperty('--cp-accent', color);
    }
    tab.addEventListener('click', () => {
      activeCp = cp;
      renderBookshelf();
    });
  });

  let selectHtml = '<option value="all">全部 CP</option>';
  cpStats.forEach(({ cp, count }) => {
    selectHtml += `<option value="${escapeAttribute(cp)}">${escapeHtml(cp)}（${count}篇）</option>`;
  });
  $filterCp.innerHTML = selectHtml;
  $filterCp.value = activeCp;
}

function renderHeartIcons(rating) {
  const count = Math.round(Math.min(5, Math.max(0, Number(rating) || 0)));
  return count > 0 ? '♥'.repeat(count) : '';
}

function truncateText(text, maxLen) {
  if (text.length <= maxLen) return text;
  return text.slice(0, maxLen) + '...';
}

function getPrimaryCp(cpValue) {
  return String(cpValue || '')
    .split(/[,，;；\n]/)[0]
    .trim()
    .toLocaleLowerCase('zh-CN')
    .replace(/\s+/g, ' ');
}

// 32 色中饱和书签调色板：暖白卡片不变，用更清晰的冷暖差异区分 CP。
const CP_ACCENT_PALETTE = [
  '#c04f68', '#278b91', '#b5842f', '#456fb0',
  '#5d9443', '#7a58ae', '#d16a45', '#347fa0',
  '#b06a34', '#3f9470', '#b44783', '#6655a5',
  '#c1762f', '#2b9a84', '#c45158', '#4d78b9',
  '#8a8f32', '#6b58b2', '#d15b4f', '#2c929d',
  '#a65b3c', '#4b9652', '#ad4c96', '#3d86ac',
  '#c58a2c', '#398d64', '#c14771', '#5967b2',
  '#9c9632', '#518f42', '#944f9f', '#238ba6',
];

function hashCpName(value) {
  // FNV-1a 比旧的逐字乘法更能打散只有少数字符不同的 CP 名称。
  let hash = 2166136261;
  for (const char of value) {
    hash ^= char.codePointAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function hexToOklab(hex) {
  const channels = [1, 3, 5].map(offset => parseInt(hex.slice(offset, offset + 2), 16) / 255)
    .map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
  const [r, g, b] = channels;
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

const CP_ACCENT_OKLAB = CP_ACCENT_PALETTE.map(hexToOklab);

function cpColorDistance(slotA, slotB) {
  const a = CP_ACCENT_OKLAB[slotA];
  const b = CP_ACCENT_OKLAB[slotB];
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

function buildCpColorMap() {
  const firstSeen = new Map();
  notes.forEach((note, index) => {
    const cp = getPrimaryCp(note.cp);
    if (!cp || firstSeen.has(cp)) return;
    const time = Date.parse(note.createdAt || '') || index;
    firstSeen.set(cp, time);
  });

  const orderedCps = [...firstSeen.keys()].sort((a, b) =>
    firstSeen.get(a) - firstSeen.get(b) || a.localeCompare(b, 'zh-CN')
  );
  const assignments = new Map();
  const usedSlots = [];

  orderedCps.forEach(cp => {
    const preferred = hashCpName(cp) % CP_ACCENT_PALETTE.length;
    let slot = preferred;
    if (usedSlots.length < CP_ACCENT_PALETTE.length) {
      const available = CP_ACCENT_PALETTE.map((_, index) => index)
        .filter(index => !usedSlots.includes(index));
      if (usedSlots.length > 0) {
        slot = available.reduce((best, candidate) => {
          const candidateDistance = Math.min(...usedSlots.map(used => cpColorDistance(candidate, used)));
          const bestDistance = Math.min(...usedSlots.map(used => cpColorDistance(best, used)));
          if (candidateDistance !== bestDistance) return candidateDistance > bestDistance ? candidate : best;
          const candidateTie = (candidate - preferred + CP_ACCENT_PALETTE.length) % CP_ACCENT_PALETTE.length;
          const bestTie = (best - preferred + CP_ACCENT_PALETTE.length) % CP_ACCENT_PALETTE.length;
          return candidateTie < bestTie ? candidate : best;
        }, available[0]);
      }
      usedSlots.push(slot);
    }
    assignments.set(cp, CP_ACCENT_PALETTE[slot]);
  });
  return assignments;
}

function getCpAccentColor(cpValue) {
  const primaryCp = getPrimaryCp(cpValue);
  if (!primaryCp) return '';
  return buildCpColorMap().get(primaryCp)
    || CP_ACCENT_PALETTE[hashCpName(primaryCp) % CP_ACCENT_PALETTE.length];
}

function renderBookshelf() {
  buildFandomTabs();
  updateCpFilter();
  const filtered = getFilteredNotes();
  $resultCount.textContent = `共 ${filtered.length} 篇阅读记录`;

  if (filtered.length === 0) {
    $booksContainer.innerHTML = EMPTY_STATE_HTML;
  } else {
    $booksContainer.innerHTML = '';
    filtered.forEach(note => {
      $booksContainer.appendChild(createBookCard(note));
    });
  }

  updateActiveTagFilterUI();
}

function createBookCard(note) {
  const card = document.createElement('div');
  card.className = `book-card rating-${note.rating}`;
  card.dataset.noteId = note.id;
  const cpAccentColor = getCpAccentColor(note.cp);
  if (cpAccentColor) card.style.borderLeftColor = cpAccentColor;
  else card.classList.add('no-cp');
  card.tabIndex = 0;
  card.setAttribute('role', 'button');
  card.setAttribute('aria-label', `打开《${note.title || '未命名'}》详情`);
  card.addEventListener('click', () => {
    rememberBookshelfPosition(note.id, card);
    openDetail(note.id);
  });
  card.addEventListener('keydown', event => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      rememberBookshelfPosition(note.id, card);
      openDetail(note.id);
    }
  });

  const heartCount = Math.round(Math.min(5, Math.max(0, Number(note.rating) || 0)));
  const heartsHtml = renderHeartIcons(heartCount);
  const readingStatus = getReadingStatus(note);

  const privateTagsHtml = (note.privateTags || []).map(t =>
    `<span class="card-tag private" data-tag="${escapeAttribute(t)}">${escapeHtml(t)}</span>`
  ).join('');

  card.innerHTML = `
    <div class="card-header">
      <div class="card-title">${escapeHtml(note.title || '未命名')}</div>
      <div class="card-side-meta">
        <span class="reading-status reading-status-${escapeAttribute(readingStatus)}">${escapeHtml(readingStatus)}</span>
        ${heartsHtml ? `<div class="card-stars" aria-label="喜欢程度 ${heartCount} 颗心">${heartsHtml}</div>` : ''}
      </div>
    </div>
    <div class="card-meta">
      <span>${escapeHtml(note.author || '未知作者')}</span>
    </div>
    ${note.fandom ? `<div class="card-meta card-fandom"><span>${escapeHtml(note.fandom)}</span></div>` : ''}
    ${note.cp ? `<div class="card-meta card-cp"><span>${escapeHtml(note.cp)}</span></div>` : ''}
    ${note.workId ? `<div class="card-meta card-workid"><span>${escapeHtml(note.workId)}</span></div>` : ''}
    ${privateTagsHtml ? `<div class="card-tags">${privateTagsHtml}</div>` : ''}
    ${note.notes ? `<div class="card-notes-preview">${escapeHtml(note.notes)}</div>` : ''}
  `;

  // 标签点击筛选（阻止冒泡）
  card.querySelectorAll('.card-tag').forEach(tagEl => {
    tagEl.addEventListener('click', e => {
      e.stopPropagation();
      const tagText = tagEl.dataset.tag;
      setTagFilter(tagText);
    });
  });

  return card;
}

function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = String(str ?? '');
  return div.innerHTML;
}

function escapeAttribute(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function safeAo3Url(value) {
  try {
    const url = new URL(value);
    const validHost = url.hostname === 'archiveofourown.org' || url.hostname === 'www.archiveofourown.org';
    return url.protocol === 'https:' && validHost && /^\/works\/\d+/.test(url.pathname) ? url.href : '';
  } catch {
    return '';
  }
}

function setTagFilter(tag) {
  activeTagFilter = tag;
  updateActiveTagFilterUI();
  renderBookshelf();
}

function clearTagFilter() {
  activeTagFilter = null;
  updateActiveTagFilterUI();
  renderBookshelf();
}

function updateActiveTagFilterUI() {
  if (activeTagFilter) {
    $activeTagFilters.style.display = 'flex';
    $activeFilterTags.innerHTML = `<span class="active-filter-tag">${escapeHtml(activeTagFilter)}</span>`;
    $activeFilterTags.querySelector('.active-filter-tag').addEventListener('click', clearTagFilter);
  } else {
    $activeTagFilters.style.display = 'none';
    $activeFilterTags.innerHTML = '';
  }
}

// 搜索事件
$searchInput.addEventListener('input', () => {
  searchQuery = $searchInput.value.trim();
  $btnSearchClear.style.display = searchQuery ? '' : 'none';
  renderBookshelf();
});

$btnSearchClear.addEventListener('click', () => {
  $searchInput.value = '';
  searchQuery = '';
  $btnSearchClear.style.display = 'none';
  renderBookshelf();
});

// 筛选事件
$filterRating.addEventListener('change', () => renderBookshelf());
$filterReadingStatus.addEventListener('change', () => renderBookshelf());
$filterCompletionStatus.addEventListener('change', () => renderBookshelf());
$filterCp.addEventListener('change', () => {
  activeCp = $filterCp.value;
  renderBookshelf();
});
$sortBy.addEventListener('change', () => renderBookshelf());

$btnFilterToggle.addEventListener('click', () => {
  const isOpen = $filterBar.classList.toggle('open');
  $btnFilterToggle.setAttribute('aria-expanded', String(isOpen));
});

// 视图切换
$btnViewCard.addEventListener('click', () => {
  viewMode = 'card';
  $btnViewCard.classList.add('active');
  $btnViewList.classList.remove('active');
  $booksContainer.classList.remove('list-view');
  $booksContainer.classList.add('card-view');
});

$btnViewList.addEventListener('click', () => {
  viewMode = 'list';
  $btnViewList.classList.add('active');
  $btnViewCard.classList.remove('active');
  $booksContainer.classList.add('list-view');
  $booksContainer.classList.remove('card-view');
});

$btnClearTagFilter.addEventListener('click', clearTagFilter);

// 导出
$btnExport.addEventListener('click', () => {
  const blob = new Blob([JSON.stringify(notes, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `ao3-notes-backup-${new Date().toISOString().split('T')[0]}.json`;
  a.click();
  URL.revokeObjectURL(url);
});

// 导入
$btnImport.addEventListener('click', () => $inputImportFile.click());

$inputImportFile.addEventListener('change', () => {
  const file = $inputImportFile.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    try {
      const imported = JSON.parse(reader.result);
      if (!Array.isArray(imported)) throw new Error('格式错误');
      const validNotes = imported.map(normalizeImportedNote).filter(Boolean);
      if (validNotes.length === 0 && imported.length > 0) throw new Error('没有有效记录');
      // 合并：以 id 去重，导入的覆盖已有
      const map = new Map(notes.map(n => [n.id, n]));
      validNotes.forEach(n => map.set(n.id, n));
      notes = Array.from(map.values());
      saveNotes();
      // 加入云端同步队列
      validNotes.forEach(n => {
        const updatedAt = n.updatedAt || new Date().toISOString();
        n.updatedAt = updatedAt;
        queueSyncOperation({ type: 'upsert', id: n.id, note: n, updatedAt });
      });
      syncWithCloud();
      renderBookshelf();
      const skipped = imported.length - validNotes.length;
      alert(`成功导入 ${validNotes.length} 条记录${skipped ? `，跳过 ${skipped} 条无效数据` : ''}`);
    } catch (e) {
      alert('导入失败：文件格式不正确');
    }
  };
  reader.readAsText(file);
  $inputImportFile.value = '';
});

function normalizeImportedNote(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const title = typeof value.title === 'string' ? value.title.trim().slice(0, 500) : '';
  const author = typeof value.author === 'string' ? value.author.trim().slice(0, 300) : '';
  if (!title || !author) return null;
  const stringValue = (key, max = 5000) => typeof value[key] === 'string' ? value[key].slice(0, max) : '';
  const tagList = key => Array.isArray(value[key])
    ? value[key].filter(tag => typeof tag === 'string').map(tag => tag.trim().slice(0, 200)).filter(Boolean).slice(0, 200)
    : [];
  const updatedAt = Number.isFinite(Date.parse(value.updatedAt)) ? value.updatedAt : new Date().toISOString();
  return {
    id: typeof value.id === 'string' && value.id ? value.id.slice(0, 200) : generateId(),
    ao3Url: safeAo3Url(value.ao3Url), title, author,
    fandom: stringValue('fandom', 500), cp: stringValue('cp', 500),
    wordCount: stringValue('wordCount', 100), completionStatus: stringValue('completionStatus', 30),
    readingStatus: READING_STATUSES.includes(value.readingStatus) ? value.readingStatus : '已读完',
    workId: stringValue('workId', 100), rating: Math.min(5, Math.max(0, Number(value.rating) || 0)),
    ao3Tags: tagList('ao3Tags'), privateTags: tagList('privateTags'),
    notes: stringValue('notes', 100000), readingDate: stringValue('readingDate', 20),
    summary: stringValue('summary', 50000),
    createdAt: Number.isFinite(Date.parse(value.createdAt)) ? value.createdAt : updatedAt,
    updatedAt,
  };
}

// 添加按钮
$btnAdd.addEventListener('click', () => {
  rememberBookshelfPosition();
  editingId = null;
  resetForm();
  restoreDraft();
  showView('form');
  window.scrollTo({ top: 0, behavior: 'auto' });
});

// ========== 添加/编辑表单 ==========

const $inputAo3Url = document.getElementById('input-ao3-url');
const $btnAutoFetch = document.getElementById('btn-auto-fetch');
const $fetchStatus = document.getElementById('fetch-status');
const $ocrSection = document.getElementById('ocr-section');
const $inputScreenshot = document.getElementById('input-screenshot');
const $btnUploadScreenshot = document.getElementById('btn-upload-screenshot');
const $btnStartOcr = document.getElementById('btn-start-ocr');
const $ocrPreview = document.getElementById('ocr-preview');
const $ocrEngine = document.getElementById('ocr-engine');
const $ocrProgress = document.getElementById('ocr-progress');
const $ocrProgressBar = document.getElementById('ocr-progress-bar');
const $ocrProgressText = document.getElementById('ocr-progress-text');
const $ocrReviewDialog = document.getElementById('ocr-review-dialog');
const $ocrReviewTitle = document.getElementById('ocr-review-title-input');
const $ocrReviewAuthor = document.getElementById('ocr-review-author');
const $ocrReviewFandom = document.getElementById('ocr-review-fandom');
const $ocrReviewCp = document.getElementById('ocr-review-cp');
const $ocrReviewWordcount = document.getElementById('ocr-review-wordcount');
const $ocrReviewStatus = document.getElementById('ocr-review-status');
const $ocrReviewSummary = document.getElementById('ocr-review-summary');
const $ocrReviewTags = document.getElementById('ocr-review-tags');
const $btnApplyOcr = document.getElementById('btn-apply-ocr');
const $btnCancelOcr = document.getElementById('btn-cancel-ocr');
const $inputTitle = document.getElementById('input-title');
const $inputAuthor = document.getElementById('input-author');
const $inputFandom = document.getElementById('input-fandom');
const $inputCp = document.getElementById('input-cp');
const $inputWordcount = document.getElementById('input-wordcount');
const $inputStatus = document.getElementById('input-status');
const $inputReadingStatus = document.getElementById('input-reading-status');
const $inputWorkId = document.getElementById('input-workid');
const $inputSummary = document.getElementById('input-summary');
const $inputDate = document.getElementById('input-date');
const $inputNotes = document.getElementById('input-notes');
const $starRating = document.getElementById('star-rating');
const $ao3TagsContainer = document.getElementById('ao3-tags-container');
const $inputAo3Tag = document.getElementById('input-ao3-tag');
const $privateTagsContainer = document.getElementById('private-tags-container');
const $inputPrivateTag = document.getElementById('input-private-tag');
const $presetTags = document.getElementById('preset-tags');
const $btnSave = document.getElementById('btn-save');
const $btnCancelForm = document.getElementById('btn-cancel-form');

let formRating = 0;
let formAo3Tags = [];
let formPrivateTags = [];
let formBaseline = '';
let draftTimer = null;

function captureFormState() {
  return {
    editingId,
    ao3Url: $inputAo3Url.value,
    title: $inputTitle.value,
    author: $inputAuthor.value,
    fandom: $inputFandom.value,
    cp: $inputCp.value,
    wordCount: $inputWordcount.value,
    completionStatus: $inputStatus.value,
    readingStatus: $inputReadingStatus.value,
    workId: $inputWorkId.value,
    summary: $inputSummary.value,
    readingDate: $inputDate.value,
    notes: $inputNotes.value,
    rating: formRating,
    ao3Tags: [...formAo3Tags],
    privateTags: [...formPrivateTags],
  };
}

function markFormBaseline() {
  formBaseline = JSON.stringify(captureFormState());
}

function isFormDirty() {
  return currentView === 'form' && JSON.stringify(captureFormState()) !== formBaseline;
}

function saveDraftSoon() {
  if (currentView !== 'form') return;
  clearTimeout(draftTimer);
  draftTimer = setTimeout(() => {
    localStorage.setItem(DRAFT_KEY, JSON.stringify(captureFormState()));
  }, 250);
}

function clearDraft() {
  clearTimeout(draftTimer);
  localStorage.removeItem(DRAFT_KEY);
}

function restoreDraft(expectedEditingId = null) {
  try {
    const draft = JSON.parse(localStorage.getItem(DRAFT_KEY) || 'null');
    if (!draft || (draft.editingId || null) !== expectedEditingId) return;
    $inputAo3Url.value = draft.ao3Url || '';
    $inputTitle.value = draft.title || '';
    $inputAuthor.value = draft.author || '';
    $inputFandom.value = draft.fandom || '';
    $inputCp.value = draft.cp || '';
    $inputWordcount.value = draft.wordCount || '';
    $inputStatus.value = draft.completionStatus || '';
    $inputReadingStatus.value = READING_STATUSES.includes(draft.readingStatus) ? draft.readingStatus : '已读完';
    $inputWorkId.value = draft.workId || '';
    $inputSummary.value = draft.summary || '';
    $inputDate.value = draft.readingDate || new Date().toISOString().split('T')[0];
    $inputNotes.value = draft.notes || '';
    formRating = Number(draft.rating) || 0;
    formAo3Tags = Array.isArray(draft.ao3Tags) ? draft.ao3Tags : [];
    formPrivateTags = Array.isArray(draft.privateTags) ? draft.privateTags : [];
    renderStars();
    renderTags($ao3TagsContainer, formAo3Tags, 'ao3');
    renderTags($privateTagsContainer, formPrivateTags, 'private');
    updatePresetTagState();
  } catch {
    clearDraft();
  }
}

function confirmLeaveForm() {
  if (!isFormDirty()) return true;
  if (!window.confirm('这次填写还没有保存，确定要离开吗？')) return false;
  clearDraft();
  return true;
}

function resetForm() {
  $inputAo3Url.value = '';
  $inputTitle.value = '';
  $inputAuthor.value = '';
  $inputFandom.value = '';
  $inputCp.value = '';
  $inputWordcount.value = '';
  $inputStatus.value = '';
  $inputReadingStatus.value = '已读完';
  $inputWorkId.value = '';
  $inputSummary.value = '';
  $inputDate.value = new Date().toISOString().split('T')[0];
  $inputNotes.value = '';
  formRating = 0;
  formAo3Tags = [];
  formPrivateTags = [];
  renderStars();
  renderTags($ao3TagsContainer, formAo3Tags, 'ao3');
  renderTags($privateTagsContainer, formPrivateTags, 'private');
  updatePresetTagState();
  $fetchStatus.style.display = 'none';
  $fetchStatus.textContent = '';
  $ocrSection.style.display = 'none';
  $ocrPreview.style.display = 'none';
  $ocrProgress.style.display = 'none';
  resetOcrButton();
  markFormBaseline();
}

function fillForm(note) {
  $inputAo3Url.value = note.ao3Url || '';
  $inputTitle.value = note.title || '';
  $inputAuthor.value = note.author || '';
  $inputFandom.value = note.fandom || '';
  $inputCp.value = note.cp || '';
  $inputWordcount.value = note.wordCount || '';
  $inputStatus.value = note.completionStatus || '';
  $inputReadingStatus.value = getReadingStatus(note);
  $inputWorkId.value = note.workId || '';
  $inputSummary.value = note.summary || '';
  $inputDate.value = note.readingDate || new Date().toISOString().split('T')[0];
  $inputNotes.value = note.notes || '';
  formRating = note.rating || 0;
  formAo3Tags = [...(note.ao3Tags || [])];
  formPrivateTags = [...(note.privateTags || [])];
  renderStars();
  renderTags($ao3TagsContainer, formAo3Tags, 'ao3');
  renderTags($privateTagsContainer, formPrivateTags, 'private');
  updatePresetTagState();
  markFormBaseline();
}

function formToNote() {
  const now = new Date().toISOString();
  const note = {
    id: editingId || generateId(),
    ao3Url: $inputAo3Url.value.trim(),
    title: $inputTitle.value.trim(),
    author: $inputAuthor.value.trim(),
    fandom: $inputFandom.value.trim(),
    cp: $inputCp.value.trim(),
    wordCount: $inputWordcount.value.trim(),
    completionStatus: $inputStatus.value,
    readingStatus: $inputReadingStatus.value,
    workId: $inputWorkId.value.trim(),
    summary: $inputSummary.value.trim(),
    rating: formRating,
    ao3Tags: [...formAo3Tags],
    privateTags: [...formPrivateTags],
    notes: $inputNotes.value.trim(),
    readingDate: $inputDate.value,
    updatedAt: now,
  };
  if (!editingId) {
    note.createdAt = now;
  } else {
    const existing = findNoteById(editingId);
    if (existing) note.createdAt = existing.createdAt;
  }
  return note;
}

// 喜欢程度组件
function renderStars() {
  const stars = $starRating.querySelectorAll('.star');
  stars.forEach(star => {
    const r = parseInt(star.dataset.rating);
    star.textContent = r <= formRating ? '♥' : '♡';
    star.classList.toggle('active', r <= formRating);
  });
}

$starRating.addEventListener('click', (e) => {
  const star = e.target.closest('.star');
  if (!star) return;
  const newRating = parseInt(star.dataset.rating);
  formRating = formRating === newRating ? 0 : newRating;
  renderStars();
  saveDraftSoon();
});

// 标签组件
function renderTags(container, tags, type) {
  container.innerHTML = tags.map(t =>
    `<span class="tag-item ${type}">
      ${escapeHtml(t)}
      <button type="button" class="tag-remove" aria-label="移除标签 ${escapeAttribute(t)}" data-tag="${escapeAttribute(t)}" data-type="${type}">×</button>
    </span>`
  ).join('');

  container.querySelectorAll('.tag-remove').forEach(btn => {
    btn.addEventListener('click', () => {
      const tag = btn.dataset.tag;
      const tagsArr = getTagArray(btn.dataset.type);
      const idx = tagsArr.indexOf(tag);
      if (idx >= 0) {
        tagsArr.splice(idx, 1);
        renderTags(container, tagsArr, type);
        if (btn.dataset.type === 'private') updatePresetTagState();
        saveDraftSoon();
      }
    });
  });
}

function getTagArray(type) {
  return type === 'ao3' ? formAo3Tags : formPrivateTags;
}

function addTagInputHandler(inputEl, container, type) {
  inputEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      const val = inputEl.value.trim();
      const tagsArr = getTagArray(type);
      if (val && !tagsArr.includes(val)) {
        tagsArr.push(val);
        renderTags(container, tagsArr, type);
        if (type === 'private') updatePresetTagState();
      }
      inputEl.value = '';
      saveDraftSoon();
    }
  });
}

addTagInputHandler($inputAo3Tag, $ao3TagsContainer, 'ao3');
addTagInputHandler($inputPrivateTag, $privateTagsContainer, 'private');

// 预置标签
function updatePresetTagState() {
  $presetTags.querySelectorAll('.preset-tag').forEach(btn => {
    btn.classList.toggle('added', formPrivateTags.includes(btn.dataset.tag));
  });
}

$presetTags.addEventListener('click', (e) => {
  const btn = e.target.closest('.preset-tag');
  if (!btn) return;
  const tag = btn.dataset.tag;
  const idx = formPrivateTags.indexOf(tag);
  if (idx >= 0) {
    formPrivateTags.splice(idx, 1);
  } else {
    formPrivateTags.push(tag);
  }
  renderTags($privateTagsContainer, formPrivateTags, 'private');
  updatePresetTagState();
  saveDraftSoon();
});

// 保存
$btnSave.addEventListener('click', () => {
  const note = formToNote();
  if (!note.title) {
    shakeElement($inputTitle);
    return;
  }
  if (!note.author) {
    shakeElement($inputAuthor);
    return;
  }

  if (editingId) {
    const idx = findNoteIndex(editingId);
    if (idx >= 0) notes[idx] = note;
  } else {
    notes.push(note);
  }
  saveAndSync(note);
  clearDraft();
  returnToBookshelf();
});

$btnCancelForm.addEventListener('click', () => {
  if (!confirmLeaveForm()) return;
  returnToBookshelf();
});

$formView.addEventListener('input', saveDraftSoon);
$formView.addEventListener('change', saveDraftSoon);

function shakeElement(el) {
  el.style.borderColor = '#c0392b';
  el.style.animation = 'none';
  el.offsetHeight;
  el.style.animation = 'shake 0.4s ease';
  setTimeout(() => { el.style.borderColor = ''; el.style.animation = ''; }, 400);
}

// ========== 详情页 ==========

const $detailContent = document.getElementById('detail-content');
const $btnEdit = document.getElementById('btn-edit');
const $btnDelete = document.getElementById('btn-delete');
const $confirmDialog = document.getElementById('confirm-dialog');
const $btnConfirmDelete = document.getElementById('btn-confirm-delete');
const $btnCancelDelete = document.getElementById('btn-cancel-delete');

let pendingDeleteId = null;
let dialogReturnFocus = null;

function openDetail(id) {
  currentDetailId = id;
  const note = findNoteById(id);
  if (!note) return;

  const heartCount = Math.round(Math.min(5, Math.max(0, Number(note.rating) || 0)));
  const heartsHtml = renderHeartIcons(heartCount);
  const ao3Link = safeAo3Url(note.ao3Url);
  const ao3TagsHtml = (note.ao3Tags || []).map(t =>
    `<span class="tag-item ao3">${escapeHtml(t)}</span>`
  ).join('');
  const privateTagsHtml = (note.privateTags || []).map(t =>
    `<span class="tag-item private">${escapeHtml(t)}</span>`
  ).join('');

  $detailContent.innerHTML = `
    <div class="detail-title">${escapeHtml(note.title || '未命名')}</div>
    <div class="detail-author">
      ${ao3Link ? `<a href="${escapeAttribute(ao3Link)}" target="_blank" rel="noopener">🔗</a> ` : ''}
      ${escapeHtml(note.author || '未知作者')}
    </div>
    ${heartsHtml ? `<div class="detail-stars" aria-label="喜欢程度 ${heartCount} 颗心">${heartsHtml}</div>` : ''}
    ${note.fandom ? `<div class="detail-field"><div class="detail-field-label">Fandom</div><div class="detail-field-value">${escapeHtml(note.fandom)}</div></div>` : ''}
    ${note.cp ? `<div class="detail-field"><div class="detail-field-label">CP</div><div class="detail-field-value">${escapeHtml(note.cp)}</div></div>` : ''}
    ${note.wordCount ? `<div class="detail-field"><div class="detail-field-label">字数</div><div class="detail-field-value">${escapeHtml(note.wordCount)}</div></div>` : ''}
    <div class="detail-field"><div class="detail-field-label">阅读状态</div><div class="detail-field-value"><span class="reading-status reading-status-${escapeAttribute(getReadingStatus(note))}">${escapeHtml(getReadingStatus(note))}</span></div></div>
    ${note.completionStatus ? `<div class="detail-field"><div class="detail-field-label">完结状态</div><div class="detail-field-value">${escapeHtml(note.completionStatus)}</div></div>` : ''}
    ${note.workId ? `<div class="detail-field"><div class="detail-field-label">门牌号</div><div class="detail-field-value">${escapeHtml(note.workId)}</div></div>` : ''}
    ${note.summary ? `<div class="detail-field"><div class="detail-field-label">文章简介</div><div class="detail-summary">${escapeHtml(note.summary)}</div></div>` : ''}
    ${ao3TagsHtml ? `<div class="detail-field"><div class="detail-field-label">AO3 标签</div><div class="detail-tags">${ao3TagsHtml}</div></div>` : ''}
    ${privateTagsHtml ? `<div class="detail-field"><div class="detail-field-label">私人 Tag</div><div class="detail-tags">${privateTagsHtml}</div></div>` : ''}
    ${note.readingDate ? `<div class="detail-field"><div class="detail-field-label">阅读日期</div><div class="detail-field-value">${note.readingDate}</div></div>` : ''}
    ${note.notes ? `<div class="detail-notes">${escapeHtml(note.notes)}</div>` : ''}
    ${note.createdAt ? `<div class="detail-date">创建于 ${new Date(note.createdAt).toLocaleDateString('zh-CN')}</div>` : ''}
  `;

  showView('detail');
  window.scrollTo({ top: 0, behavior: 'auto' });
}

$btnEdit.addEventListener('click', () => {
  const note = findNoteById(currentDetailId);
  if (!note) return;
  editingId = note.id;
  fillForm(note);
  restoreDraft(editingId);
  showView('form');
  window.scrollTo({ top: 0, behavior: 'auto' });
});

$btnDelete.addEventListener('click', () => {
  pendingDeleteId = currentDetailId;
  dialogReturnFocus = document.activeElement;
  $confirmDialog.style.display = '';
  $btnCancelDelete.focus();
});

function closeDeleteDialog() {
  pendingDeleteId = null;
  $confirmDialog.style.display = 'none';
  if (dialogReturnFocus) dialogReturnFocus.focus();
}

$btnCancelDelete.addEventListener('click', closeDeleteDialog);
$confirmDialog.addEventListener('click', event => {
  if (event.target === $confirmDialog) closeDeleteDialog();
});
$confirmDialog.addEventListener('keydown', event => {
  if (event.key === 'Escape') closeDeleteDialog();
  if (event.key === 'Tab') {
    const buttons = [$btnConfirmDelete, $btnCancelDelete];
    const current = buttons.indexOf(document.activeElement);
    event.preventDefault();
    buttons[(current + (event.shiftKey ? -1 : 1) + buttons.length) % buttons.length].focus();
  }
});

$btnConfirmDelete.addEventListener('click', () => {
  if (pendingDeleteId) {
    deleteAndSync(pendingDeleteId);
    pendingDeleteId = null;
  }
  $confirmDialog.style.display = 'none';
  returnToBookshelf();
});

// ================================================================
// AO3 自动获取（方案一：后端 API，方案二：OCR 截图识别）
// ================================================================

// 🔧 部署后请将此地址替换为你的 Render.com 后端地址
const BACKEND_URL = 'https://ao3-reader.onrender.com';

async function fetchAO3FromBackend(url) {
  // 云端 Render 免费档可能冷启动（30~60s），AO3 反爬也会偶尔失败，自动重试一次。
  const maxAttempts = 2;
  let lastError = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const resp = await fetch(`${BACKEND_URL}/api/fetch?url=${encodeURIComponent(url)}`, {
        signal: AbortSignal.timeout(90000),
      });
      const json = await resp.json();
      if (json.ok) return json.data;
      // 链接不合法 / 作品不存在这类明确错误不重试
      if (resp.status === 400 || resp.status === 404) {
        throw new Error(json.error || '后端获取失败');
      }
      throw new Error(json.error || `HTTP ${resp.status}`);
    } catch (err) {
      lastError = err;
      if (attempt < maxAttempts) {
        await new Promise(resolve => setTimeout(resolve, 1500));
      }
    }
  }
  throw lastError;
}

function extractWorkIdFromAo3Url(value) {
  try {
    const url = new URL(String(value || '').trim());
    const validHost = url.hostname === 'archiveofourown.org' || url.hostname === 'www.archiveofourown.org';
    if (!validHost) return '';
    return url.pathname.match(/^\/works\/(\d+)/)?.[1] || '';
  } catch {
    return '';
  }
}

function fillWorkIdFromUrl() {
  const workId = extractWorkIdFromAo3Url($inputAo3Url.value);
  if (workId) $inputWorkId.value = workId;
  return workId;
}

$inputAo3Url.addEventListener('input', fillWorkIdFromUrl);

function fillFormFromAO3Data(data) {
  if (data.title) $inputTitle.value = data.title;
  if (data.author) $inputAuthor.value = data.author;

  // Fandom
  if (data.fandom.length > 0) {
    $inputFandom.value = data.fandom.join(', ');
  }

  // CP (从 relationships 取第一个)
  if (data.relationships.length > 0) {
    $inputCp.value = data.relationships.join(', ');
  }

  // 字数
  if (data.wordCount) $inputWordcount.value = data.wordCount;

  // 完结状态推断
  if (data.chapters) {
    const parts = data.chapters.split('/');
    if (parts.length === 2 && parts[0] === parts[1]) {
      if (parts[0] === '1') $inputStatus.value = '一发完';
      else $inputStatus.value = '已完结';
    } else if (parts.length === 2 && parts[0] !== parts[1]) {
      $inputStatus.value = '连载中';
    }
  }

  // 门牌号（从链接提取 work ID）
  if (data.workId) $inputWorkId.value = data.workId;

  // AO3 标签
  const allTags = [...data.fandom, ...data.relationships, ...data.characters, ...data.freeformTags];
  formAo3Tags = [...new Set(allTags)]; // 去重
  renderTags($ao3TagsContainer, formAo3Tags, 'ao3');

  // AO3 Summary 独立保存为文章简介，不混入个人读后感
  if (data.summary) $inputSummary.value = data.summary;
  saveDraftSoon();
}

$btnAutoFetch.addEventListener('click', async () => {
  const url = $inputAo3Url.value.trim();
  const workId = fillWorkIdFromUrl();
  if (!url) {
    showFetchStatus('请先粘贴 AO3 链接', 'error');
    return;
  }

  if (!workId) {
    showFetchStatus('请输入有效的 AO3 作品链接', 'error');
    return;
  }

  showFetchStatus('正在从后端获取信息...', 'loading');
  $btnAutoFetch.disabled = true;

  try {
    const data = await fetchAO3FromBackend(url);

    if (!data.title && !data.author) {
      throw new Error('未能解析到有效信息');
    }

    fillFormFromAO3Data(data);
    showFetchStatus('✅ 信息获取成功！请核对并补充', 'success');
    $ocrSection.style.display = 'none';
  } catch (e) {
    console.error('AO3 fetch failed:', e);
    showFetchStatus('❌ 自动获取失败，试试上传截图识别？', 'error');
    $ocrSection.style.display = '';
  } finally {
    $btnAutoFetch.disabled = false;
  }
});

function showFetchStatus(msg, type) {
  $fetchStatus.style.display = '';
  $fetchStatus.textContent = msg;
  $fetchStatus.className = 'fetch-status ' + type;
}

// ================================================================
// 截图 OCR 识别（方案二：Tesseract.js）
// ================================================================

function resetOcrButton() {
  pendingOcrFiles = [];
  $btnUploadScreenshot.textContent = '📷 添加截图';
  $btnUploadScreenshot.style.display = '';
  $btnUploadScreenshot.disabled = false;
  $btnStartOcr.style.display = 'none';
  $ocrPreview.style.display = 'none';
  $ocrPreview.innerHTML = '';
  $ocrProgress.style.display = 'none';
}

$btnUploadScreenshot.addEventListener('click', () => {
  if (pendingOcrFiles.length >= 3) return;
  $inputScreenshot.value = '';
  $inputScreenshot.click();
});

let pendingOcrFiles = [];

$inputScreenshot.addEventListener('change', (e) => {
  const selected = Array.from(e.target.files || []);
  if (selected.length === 0) return;
  pendingOcrFiles = pendingOcrFiles.concat(selected).slice(0, 3);
  $ocrPreview.innerHTML = '';
  pendingOcrFiles.forEach((file, index) => {
    const img = document.createElement('img');
    img.alt = `截图 ${index + 1} 预览`;
    img.src = URL.createObjectURL(file);
    img.addEventListener('load', () => URL.revokeObjectURL(img.src), { once: true });
    $ocrPreview.appendChild(img);
  });
  $ocrPreview.style.display = 'grid';
  $btnStartOcr.style.display = '';
  $btnStartOcr.textContent = `识别这 ${pendingOcrFiles.length} 张`;
  $btnUploadScreenshot.textContent = pendingOcrFiles.length < 3 ? '＋ 继续添加' : '已添加 3 张';
  $btnUploadScreenshot.disabled = pendingOcrFiles.length >= 3;
  $inputScreenshot.value = '';
});

$btnStartOcr.addEventListener('click', async () => {
  const files = [...pendingOcrFiles];
  if (files.length === 0) return;

  $btnUploadScreenshot.style.display = 'none';
  $btnStartOcr.style.display = 'none';
  $ocrProgress.style.display = '';
  $ocrProgressText.textContent = '正在处理截图...';
  $ocrProgressBar.value = 0;
  let worker = null;

  try {
    // 统一预处理：限制尺寸并保留彩色（RapidOCR 自带版面处理，无需手动灰度化）
    const prepared = [];
    for (let i = 0; i < files.length; i++) {
      $ocrProgressText.textContent = `正在处理第 ${i + 1}/${files.length} 张截图...`;
      prepared.push(await prepareUploadImage(files[i]));
    }

    const engineMode = $ocrEngine.value || 'auto';
    const recognizedTexts = [];
    const lockTitleCandidates = [];
    const pagesLines = [];                 // 每张图的行级 text+bbox（布局检测用）
    let backendPages = null;
    let backendCompact = false;            // 云端压缩图模式：bbox 坐标系与画布不一致

    // 方案一：本地/云端后端 RapidOCR（中文准确率高、速度快）
    if (engineMode !== 'browser') {
      try {
        $ocrProgressText.textContent = `正在通过本地 AI 识别 ${files.length} 张截图...`;
        const result = await ocrViaBackends(prepared);
        backendPages = result.pages;
        backendCompact = result.compact;
        const failedPages = backendPages.filter(page => !page.ok).length;
        if (failedPages >= backendPages.length) {
          throw new Error(backendPages[0]?.error || '后端识别失败');
        }
      } catch (err) {
        console.warn('本地 AI 识别不可用，降级浏览器识别:', err);
        backendPages = null;
        if (engineMode !== 'auto') throw err;
        $ocrProgressText.textContent = '本地 AI 不可用，正在降级浏览器识别...';
      }
    }

    if (backendPages) {
      // 后端路径：按阅读顺序拼行；bbox 适配成 Tesseract 行结构以复用蓝色锁标题定位。
      backendPages.forEach((page, index) => {
        const lines = sortLinesReadingOrder(page.ok ? page.lines : []);
        recognizedTexts.push(lines.map(line => line.text).join('\n'));
        pagesLines.push(lines.map(line => ({ text: line.text, bbox: line.bbox })));
        if (!backendCompact) {
          const lockTitle = extractTitleBesideBlueLock(
            { blocks: [{ paragraphs: [{ lines: lines.map(line => ({ text: line.text, bbox: line.bbox })) }] }] },
            prepared[index].canvas,
          );
          if (lockTitle) lockTitleCandidates.push(lockTitle);
        }
      });
    } else {
      // 方案二：Tesseract.js 浏览器兜底
      if (typeof Tesseract === 'undefined') {
        await loadTesseract();
      }
      let currentFileIndex = 0;
      worker = await Tesseract.createWorker('chi_sim+eng', 1, {
        logger: (m) => {
          if (m.status === 'recognizing text') {
            const totalProgress = ((currentFileIndex + m.progress) / prepared.length) * 100;
            $ocrProgressBar.value = Math.round(totalProgress);
            $ocrProgressText.textContent = `正在识别第 ${currentFileIndex + 1}/${prepared.length} 张... ${Math.round(totalProgress)}%`;
          }
        },
      });
      await worker.setParameters({ preserve_interword_spaces: '0' });

      for (currentFileIndex = 0; currentFileIndex < prepared.length; currentFileIndex++) {
        const { data } = await worker.recognize(prepared[currentFileIndex].blob, {}, { blocks: true });
        recognizedTexts.push(data.text || '');
        pagesLines.push(collectLinesFromTesseractData(data));
        const lockTitle = extractTitleBesideBlueLock(data, prepared[currentFileIndex].canvas);
        if (lockTitle) lockTitleCandidates.push(lockTitle);
      }
      await worker.terminate();
      worker = null;
    }

    $ocrProgressBar.value = 100;
    $ocrProgressText.textContent = '识别完成，正在提取信息...';

    // 明确分隔每张截图，防止上一张末尾内容串入下一张字段。
    const extracted = extractFieldsFromOCR(recognizedTexts.join('\nIMAGE_BREAK_BOUNDARY\n'));
    // 布局级检测（全页最大字号+换行合并）比蓝锁定位更完整，优先采用；蓝锁仅作兜底。
    const layoutGA = extractTitleAuthorFromLayout(pagesLines);
    if (layoutGA.title) {
      extracted.title = layoutGA.title;
    } else if (lockTitleCandidates.length > 0) {
      extracted.title = lockTitleCandidates[0];
    }
    if (layoutGA.author) extracted.author = layoutGA.author;

    // GLM 结构化字段（云端视觉大模型直接理解页面结构）最优先；空字段保留文本提取兜底值。
    const glmPage = backendPages && backendPages.find(page => page.ok && page.fields);
    if (glmPage) {
      const f = glmPage.fields;
      const pick = (glmVal, fallback) => (glmVal ? glmVal : (fallback || ''));
      extracted.title = pick(f.title, extracted.title);
      extracted.author = pick(f.author, extracted.author);
      extracted.fandom = pick(f.fandom, extracted.fandom);
      extracted.cp = pick(f.relationship, extracted.cp);
      extracted.wordCount = pick(f.words, extracted.wordCount);
      extracted.chapters = pick(f.chapters, extracted.chapters);
      const statusMap = { completed: '已完结', 'in progress': '连载中', ongoing: '连载中' };
      const st = String(f.completion_status || '').trim().toLowerCase();
      extracted.completionStatus = statusMap[st] || pick(f.completion_status, extracted.completionStatus);
      extracted.summary = pick(f.summary, extracted.summary);
      if (Array.isArray(f.additional_tags) && f.additional_tags.length) {
        extracted.ao3Tags = f.additional_tags;
      }
    }
    showOcrReview(extracted);

    $ocrProgressText.textContent = '✅ 识别完成，请核对结果';
    setTimeout(() => { $ocrProgress.style.display = 'none'; resetOcrButton(); }, 2000);
  } catch (err) {
    console.error('OCR error:', err);
    $ocrProgressText.textContent = `❌ 识别失败：${err.message || '请手动填写'}`;
    setTimeout(() => { $ocrProgress.style.display = 'none'; resetOcrButton(); }, 3000);
  } finally {
    if (worker) await worker.terminate().catch(() => {});
    $inputScreenshot.value = '';
  }
});

// 识别前统一预处理：限制尺寸、保留彩色（RapidOCR 自带版面处理，无需手动灰度化）。
async function prepareUploadImage(file) {
  const bitmap = typeof createImageBitmap === 'function'
    ? await createImageBitmap(file)
    : await loadImageForOcr(file);
  const maxPixels = 8_000_000;
  const scale = Math.min(2, 2200 / bitmap.width, Math.sqrt(maxPixels / (bitmap.width * bitmap.height)));
  const width = Math.max(1, Math.round(bitmap.width * scale));
  const height = Math.max(1, Math.round(bitmap.height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { alpha: false });
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, width, height);
  ctx.drawImage(bitmap, 0, 0, width, height);
  if (typeof bitmap.close === 'function') bitmap.close();
  return new Promise((resolve, reject) => {
    canvas.toBlob(blob => blob
      ? resolve({ blob, canvas })
      : reject(new Error('图片处理失败')), 'image/png');
  });
}

function blobToDataURL(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('图片读取失败'));
    reader.readAsDataURL(blob);
  });
}

// 云端上传用的压缩图（长边 ≤1600 的 JPEG）：手机网络上传体积从数 MB 降到几百 KB。
function compactCanvasToDataURL(srcCanvas, maxSide = 1600, quality = 0.85) {
  const scale = Math.min(1, maxSide / Math.max(srcCanvas.width, srcCanvas.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(srcCanvas.width * scale));
  canvas.height = Math.max(1, Math.round(srcCanvas.height * scale));
  const ctx = canvas.getContext('2d', { alpha: false });
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(srcCanvas, 0, 0, canvas.width, canvas.height);
  return new Promise((resolve, reject) => {
    canvas.toBlob(blob => {
      if (!blob) { reject(new Error('图片压缩失败')); return; }
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(new Error('图片读取失败'));
      reader.readAsDataURL(blob);
    }, 'image/jpeg', quality);
  });
}

function fetchWithTimeout(url, options = {}, timeoutMs = 120000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(url, { ...options, signal: controller.signal }).finally(() => clearTimeout(timer));
}

// 按阅读顺序排序 OCR 行：先按 y 聚成"视觉行"，行内按 x 从左到右。
// 防止同行的 label/value 因 y0 差几像素而颠倒（如 "45,200" 跑到 "Words:" 前面）。
function sortLinesReadingOrder(lines) {
  const sorted = lines.slice().sort((a, b) => (a.bbox.y0 - b.bbox.y0) || (a.bbox.x0 - b.bbox.x0));
  const out = [];
  let group = [];
  const flush = () => {
    out.push(...group.slice().sort((a, b) => a.bbox.x0 - b.bbox.x0));
    group = [];
  };
  for (const line of sorted) {
    if (group.length === 0) { group.push(line); continue; }
    const ref = group[0];
    const tol = Math.max(8, Math.min(ref.bbox.y1 - ref.bbox.y0, line.bbox.y1 - line.bbox.y0) * 0.5);
    if (line.bbox.y0 - ref.bbox.y0 <= tol) group.push(line);
    else { flush(); group.push(line); }
  }
  if (group.length) flush();
  return out;
}

// OCR 后端候选：本地开发优先，其次云端部署；全部失败由调用方降级 Tesseract。
// 本地端口为 5002（macOS 的 5000 被 AirPlay 占用，5001 也可能被遗留服务占用）。
const OCR_BACKEND_URLS = ['http://localhost:5002', BACKEND_URL];

async function ocrViaBackends(prepared) {
  let lastError = null;
  for (const base of OCR_BACKEND_URLS) {
    try {
      const isLocal = /^https?:\/\/(?:localhost|127\.0\.0\.1)(?::|\/|$)/.test(base);
      const dataUrls = [];
      for (const item of prepared) {
        // 本地后端传全尺寸原图（坐标与画布对齐，可做蓝锁像素定位）；
        // 云端传压缩图节省手机上传流量（坐标尺度不同，调用方会跳过蓝锁定位）。
        dataUrls.push(isLocal
          ? await blobToDataURL(item.blob)
          : await compactCanvasToDataURL(item.canvas));
      }
      const resp = await fetchWithTimeout(`${base}/api/ocr`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ images: dataUrls }),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const json = await resp.json();
      if (!json.ok) throw new Error(json.error || '后端识别异常');
      return { pages: json.pages, compact: !isLocal };
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError || new Error('OCR 后端均不可用');
}

function extractTitleBesideBlueLock(ocrData, colorCanvas) {
  const lines = [];
  for (const block of ocrData.blocks || []) {
    for (const paragraph of block.paragraphs || []) {
      for (const line of paragraph.lines || []) {
        if (line?.text?.trim() && line.bbox) lines.push(line);
      }
    }
  }
  if (lines.length === 0) return '';
  lines.sort((a, b) => a.bbox.y0 - b.bbox.y0 || a.bbox.x0 - b.bbox.x0);

  const ctx = colorCanvas.getContext('2d', { willReadFrequently: true });
  const candidates = lines.map((line, index) => {
    const box = line.bbox;
    const lineHeight = Math.max(1, box.y1 - box.y0);
    const left = Math.max(0, Math.floor(box.x0 - lineHeight * 2.8));
    const top = Math.max(0, Math.floor(box.y0 - lineHeight * 0.45));
    const right = Math.min(colorCanvas.width, Math.ceil(box.x0 + lineHeight * 1.2));
    const bottom = Math.min(colorCanvas.height, Math.ceil(box.y1 + lineHeight * 0.45));
    if (right <= left || bottom <= top) return null;

    const pixels = ctx.getImageData(left, top, right - left, bottom - top).data;
    let bluePixels = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      const r = pixels[i];
      const g = pixels[i + 1];
      const b = pixels[i + 2];
      if (b >= 95 && b - r >= 28 && b > r * 1.18 && b >= g * 1.04) bluePixels++;
    }

    const text = cleanLockTitleLine(line.text);
    const looksLikeUi = /^(?:archiveofourown\.org|https?:|www\.|\d{1,2}:\d{2}|Log In|Sign Up|Search|Menu|Home)$/i.test(text);
    const minimumBluePixels = Math.max(6, Math.round(lineHeight * 0.35));
    if (!text || looksLikeUi || bluePixels < minimumBluePixels) return null;
    return { index, bluePixels, lineHeight, text };
  }).filter(Boolean);

  if (candidates.length === 0) return '';
  candidates.sort((a, b) => b.bluePixels - a.bluePixels || a.index - b.index);
  const best = candidates[0];
  const titleParts = [best.text];
  const firstBox = lines[best.index].bbox;
  let previousBox = firstBox;

  for (let i = best.index + 1; i < lines.length && titleParts.length < 3; i++) {
    const line = lines[i];
    const text = cleanLockTitleLine(line.text);
    const height = Math.max(1, line.bbox.y1 - line.bbox.y0);
    // 字号骤降说明已离开标题区（进入作者行等），停止收集。
    if (height < best.lineHeight * 0.75) break;
    const verticalGap = line.bbox.y0 - previousBox.y1;
    const aligned = Math.abs(line.bbox.x0 - firstBox.x0) <= Math.max(best.lineHeight, height) * 1.6;
    if (verticalGap > Math.max(best.lineHeight, height) * 1.15 || !aligned) break;
    if (/^(?:by\s+|Summary|Rating|Warnings?|Fandoms?|Relationships?|Characters?|Additional Tags?|Language|Stats)\b/i.test(text)) break;
    titleParts.push(text);
    previousBox = line.bbox;
  }

  return titleParts.join(' ')
    .replace(/\s+by\s+.+$/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanLockTitleLine(value) {
  return String(value || '')
    .replace(/^[^\p{L}\p{N}\[【《（(]+/u, '')
    .replace(/[|{}~`^<>«»“”‘’]/g, '')
    .trim();
}

// 从 Tesseract 结构化数据中提取行级 text+bbox（与 RapidOCR 行数据同构）。
function collectLinesFromTesseractData(data) {
  const lines = [];
  for (const block of data.blocks || []) {
    for (const paragraph of block.paragraphs || []) {
      for (const line of paragraph.lines || []) {
        if (line?.text?.trim() && line.bbox) {
          lines.push({ text: line.text.trim(), bbox: line.bbox });
        }
      }
    }
  }
  return lines;
}

// 标题换行拼接：中文行尾/行首直接拼不插空格（"拉塞"+"尔"→"拉塞尔"），英文之间补空格。
function joinTitleLines(parts) {
  const cjk = /[\u3400-\u9fff\u3000-\u303f\uff00-\uffef]/;
  return parts.reduce((acc, cur) => {
    if (!acc) return cur;
    const glue = cjk.test(acc.slice(-1)) || cjk.test(cur.slice(0, 1)) ? '' : ' ';
    return acc + glue + cur;
  }, '');
}

// 布局级标题/作者检测：AO3 页面中作品标题是全页字号最大的文本行，
// 作者名紧随标题下方。对「meta 在上、标题在下」的手机截图同样成立。
// 标题可能换行成多行大字（如"如何玩弄乔治·拉塞"+"尔"），按字号+居中间隔合并。
function extractTitleAuthorFromLayout(pagesLines) {
  const labelLike = /^(?:Rating|Archive Warnings?|Warnings?|Category|Fandoms?|Relationships?|Characters?|Additional Tags?|Freeform Tags?|Language|Series|Stats|Summary|Notes?|Chapter\b|Words|Chapters|Published|Updated|Completed|Comments|Kudos|Bookmarks|Hits|Back|Next|Previous)\b/i;
  const valueLike = /^(?:General Audiences|Teen And Up Audiences|Mature|Explicit|Not Rated|No Archive Warnings Apply|Creator Chose Not To Use Archive Warnings|F\/F|M\/M|F\/M|Gen|Multi|Other)$/i;
  const noiseLike = (t) =>
    !t ||
    /^[\d,./:\s\-→←●·•|]+$/.test(t) ||
    /^\d{1,2}:\d{2}/.test(t) ||
    /archiveofourown\.org/i.test(t) ||
    labelLike.test(t) ||
    valueLike.test(t);

  let bestTitle = '';
  let bestAuthor = '';
  let bestHeight = 0;
  let bestTitleLineCount = 0;
  for (const lines of pagesLines) {
    if (!lines || lines.length === 0) continue;
    const pageHeight = Math.max(...lines.map(l => l.bbox.y1));
    const valid = lines.filter(l =>
      l.bbox.y0 > pageHeight * 0.05 &&
      !noiseLike(l.text) &&
      l.text.length >= 1 && l.text.length <= 60
    );
    if (valid.length < 2) continue;
    const heights = valid.map(l => l.bbox.y1 - l.bbox.y0).sort((a, b) => a - b);
    const median = heights[Math.floor(heights.length / 2)];
    for (const line of valid) {
      const h = line.bbox.y1 - line.bbox.y0;
      if (h <= median * 1.4) continue;                  // 至少明显大于正文字号
      if (bestTitle && h <= bestHeight * 0.9) continue; // 字号明显小于已有候选则跳过

      // 标题首行：合并同一视觉行内的碎片框（如蓝锁干扰把首行切成两段）。
      const firstRow = valid
        .filter(l => l === line ||
          (Math.abs(l.bbox.y0 - line.bbox.y0) <= h * 0.35 &&
           (l.bbox.y1 - l.bbox.y0) >= h * 0.6 &&
           l.bbox.x0 > line.bbox.x0))
        .sort((a, b) => a.bbox.x0 - b.bbox.x0);
      const titleLines = firstRow.slice();
      let cursor = titleLines[titleLines.length - 1];

      // 向下合并同级字号（>= 0.75h）且水平居中的换行标题行，最多 4 行。
      for (let guard = 0; guard < 3; guard++) {
        const cursorCenter = (cursor.bbox.x0 + cursor.bbox.x1) / 2;
        const next = valid
          .filter(l =>
            !titleLines.includes(l) &&
            l.bbox.y0 > cursor.bbox.y0 + h * 0.3 &&
            l.bbox.y0 - cursor.bbox.y1 < h * 1.5 &&
            (l.bbox.y1 - l.bbox.y0) >= h * 0.75 &&
            Math.abs((l.bbox.x0 + l.bbox.x1) / 2 - cursorCenter) < h * 4
          )
          .sort((a, b) => a.bbox.y0 - b.bbox.y0)[0];
        if (!next) break;
        titleLines.push(next);
        cursor = next;
      }

      // 作者 = 标题块（最后一行大字）正下方最近的有效行。
      const titleBottom = Math.max(...titleLines.map(l => l.bbox.y1));
      const titleCenter = (line.bbox.x0 + line.bbox.x1) / 2;
      const below = valid
        .filter(l =>
          !titleLines.includes(l) &&
          l.text.length >= 2 &&
          l.bbox.y0 >= titleBottom - 4 &&
          l.bbox.y0 - titleBottom < h * 3 &&   // 标题与作者间可能隔未被检出的图形行（如星级）
          Math.abs((l.bbox.x0 + l.bbox.x1) / 2 - titleCenter) < h * 4
        )
        .sort((a, b) => a.bbox.y0 - b.bbox.y0)[0];
      if (!below) continue;

      const candidateTitle = joinTitleLines(titleLines.map(l => l.text));
      if (bestTitle) {
        const sizeRatio = h / bestHeight;
        // 字号明显更大（>1.1x）才允许替换，且候选不能是极短碎片（bbox 抖动会虚高行高）；
        // 字号相当（±15%）时：文本更长者胜，长度打平选合并行数（碎片）更少者。
        const isMuchLarger = sizeRatio > 1.1 && candidateTitle.length >= 4 && candidateTitle.length >= bestTitle.length * 0.5;
        const comparable = sizeRatio >= 0.85 && sizeRatio <= 1.1;
        const better = isMuchLarger ||
          (comparable && (
            candidateTitle.length > bestTitle.length ||
            (candidateTitle.length === bestTitle.length && titleLines.length < bestTitleLineCount)
          ));
        if (!better) continue;
      }
      bestTitle = candidateTitle;
      bestAuthor = below.text;
      bestHeight = h;
      bestTitleLineCount = titleLines.length;
    }
  }
  return { title: bestTitle, author: bestAuthor };
}

function loadImageForOcr(file) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('无法读取截图'));
    };
    img.src = url;
  });
}

function showOcrReview(data) {
  $ocrReviewTitle.value = data.title || '';
  $ocrReviewAuthor.value = data.author || '';
  $ocrReviewFandom.value = data.fandom || '';
  $ocrReviewCp.value = data.cp || '';
  $ocrReviewWordcount.value = data.wordCount || '';
  $ocrReviewStatus.value = data.completionStatus || '';
  $ocrReviewSummary.value = data.summary || '';
  $ocrReviewTags.value = (data.ao3Tags || []).join('\n');
  $ocrReviewDialog.style.display = 'flex';
  $ocrReviewTitle.focus();
}

$btnApplyOcr.addEventListener('click', () => {
  fillFormFromOCRData({
    title: $ocrReviewTitle.value.trim(),
    author: $ocrReviewAuthor.value.trim(),
    fandom: $ocrReviewFandom.value.trim(),
    cp: $ocrReviewCp.value.trim(),
    wordCount: $ocrReviewWordcount.value.trim(),
    completionStatus: $ocrReviewStatus.value,
    summary: $ocrReviewSummary.value.trim(),
    ao3Tags: $ocrReviewTags.value.split('\n').map(value => value.trim()).filter(Boolean),
  });
  $ocrReviewDialog.style.display = 'none';
});

$btnCancelOcr.addEventListener('click', () => {
  $ocrReviewDialog.style.display = 'none';
});

function loadTesseract() {
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js';
    script.onload = resolve;
    script.onerror = reject;
    document.head.appendChild(script);
  });
}

function extractFieldsFromOCR(text) {
  const result = {
    title: '',
    author: '',
    fandom: '',
    cp: '',
    wordCount: '',
    chapters: '',
    completionStatus: '',
    summary: '',
    ao3Tags: [],
  };

  // 清洗 OCR 文本：去除明显噪声
  const rawLines = text.split('\n').map(l => l.trim()).filter(Boolean);
  // 保留标题中的方括号（如 [554]），它属于标题而不是门牌号。
  const lines = rawLines.map(l => l.replace(/[|{}~`^<>«»""''…]/g, '').trim()).filter(Boolean);

  const imageBreak = /^IMAGE_BREAK_BOUNDARY$/;
  const fieldLabel = /^(Rating|Archive Warnings?|Warnings?|Category|Fandoms?|Relationships?|Characters?|Additional Tags?|Freeform Tags?|Language|Stats|Words|Chapters|Published|Updated|Completed|Summary)\s*[:：]?/i;
  const screenshotNoise = /^(?:\d{1,2}:\d{2}|archiveofourown\.org|Subscribe|Download|Delete from History|Last visited|Visited \d+ times?|Share|Report|Menu|Home)$/i;

  function normalizeChineseSpacing(value) {
    let normalized = String(value || '');
    let previous;
    // OCR 常在每个汉字之间插入空格；循环处理，避免正则非重叠匹配留下隔字空格。
    do {
      previous = normalized;
      normalized = normalized.replace(/([\u3400-\u9fff])\s+([\u3400-\u9fff])/g, '$1$2');
    } while (normalized !== previous);
    return normalized
      .replace(/\s+([，。！？；：、）】》”’])/g, '$1')
      .replace(/([（【《“‘])\s+/g, '$1')
      .replace(/\s+/g, ' ')
      .trim();
  }

  // AO3 详情页经常把一个字段拆成多行。按标签区块合并，适配连续截图。
  // 若某处区块为空（如截图恰好截断在 "Summary:" 之后），继续寻找下一个同名区块。
  function captureSection(labelPattern, stopPattern = fieldLabel) {
    for (let i = 0; i < lines.length; i++) {
      const match = lines[i].match(labelPattern);
      if (!match) continue;
      const values = [];
      if (match[1]?.trim()) values.push(match[1].trim());
      for (let j = i + 1; j < lines.length; j++) {
        if (imageBreak.test(lines[j]) || stopPattern.test(lines[j])) break;
        if (screenshotNoise.test(lines[j])) continue;
        values.push(lines[j]);
      }
      const merged = values.join(' ').replace(/\s+/g, ' ').trim();
      if (merged) return merged;
    }
    return '';
  }

  // 行级版本：保留区块内每一行（AO3 的 Additional Tags 每个标签独立成条）。
  function captureSectionLines(labelPattern, stopPattern = fieldLabel) {
    for (let i = 0; i < lines.length; i++) {
      const match = lines[i].match(labelPattern);
      if (!match) continue;
      const values = [];
      if (match[1]?.trim()) values.push(match[1].trim());
      for (let j = i + 1; j < lines.length; j++) {
        if (imageBreak.test(lines[j]) || stopPattern.test(lines[j])) break;
        if (screenshotNoise.test(lines[j])) continue;
        values.push(lines[j]);
      }
      if (values.length > 0) return values;
    }
    return [];
  }

  const sectionFandom = captureSection(/^(?:Fandoms?|原作)\s*[:：]?\s*(.*)$/i);
  const sectionCp = captureSection(/^(?:Relationships?|关系|CP)\s*[:：]?\s*(.*)$/i);
  const sectionCharacters = captureSection(/^(?:Characters?|角色)\s*[:：]?\s*(.*)$/i);
  const sectionLanguage = captureSection(/^(?:Language|语言)\s*[:：]?\s*(.*)$/i);
  const sectionSummary = captureSection(/^(?:Summary|简介)\s*[:：]?\s*(.*)$/i,
    /^(?:Notes?|Chapter|Language|Stats|Published|Updated|Words|Chapters|Comments|Kudos|Bookmarks|Hits)\s*[:：]?|^(?:已完结|完结|End Notes?|IMAGE_BREAK_BOUNDARY)$/i);

  if (sectionFandom) result.fandom = sectionFandom;
  if (sectionCp) result.cp = sectionCp;
  result.summary = normalizeChineseSpacing(sectionSummary)
    .replace(/\s+([,.!?])/g, '$1');

  // AO3 已知值（用于分类）
  const knownRatings = /^(General Audiences|Teen And Up Audiences|Mature|Explicit|Not Rated|普遍级|辅导级|限制级|成人级|未分级)$/i;
  const knownWarnings = /^(No Archive Warnings Apply|Creator Chose Not To Use Archive Warnings|Graphic Depictions Of Violence|Major Character Death|Rape\/Non-Con|Underage)$/i;
  const knownCategories = /^(F\/F|M\/M|F\/M|Gen|Multi|Other)$/i;
  const knownStatus = /^(Completed|In Progress|Work In Progress|WIP|Ongoing|已完结|连载中|进行中|一发完)$/i;
  const ao3NavNoise  = /^(AO3|Archive of Our Own|Log In|Sign Up|Search|Works|Bookmarks|People|About|Contact|Terms|Privacy|DMCA|Top|Bottom|Previous|Next|Chapter|Entire Work|Download|Comment|Kudos|Bookmark|Mark|Subscribe|Share|Report|Menu|Home)$/i;

  // 预处理：标记已知的 Rating / Warning / Category 行
  const knownLines = new Set();
  const ratingIdx = lines.findIndex(l => knownRatings.test(l));
  const warningIdx = lines.findIndex(l => knownWarnings.test(l));
  const categoryIdx = lines.findIndex(l => knownCategories.test(l));
  if (ratingIdx >= 0) knownLines.add(ratingIdx);
  if (warningIdx >= 0) knownLines.add(warningIdx);
  if (categoryIdx >= 0) knownLines.add(categoryIdx);

  // 优先按 AO3 字段标签提取，避免依赖截图中的行位置
  function captureLabeledValue(labelPattern) {
    for (let i = 0; i < lines.length; i++) {
      const match = lines[i].match(labelPattern);
      if (!match) continue;
      knownLines.add(i);
      if (match[1]?.trim()) return match[1].trim();
      const next = lines[i + 1];
      if (next && !/^(Rating|Warnings?|Categories?|Fandoms?|Relationships?|Characters?|Additional Tags?|Language|Words|Chapters|Published|Updated|Stats)\s*[:：]?$/i.test(next)) {
        knownLines.add(i + 1);
        return next;
      }
    }
    return '';
  }

  result.fandom ||= captureLabeledValue(/^(?:Fandoms?|原作)\s*[:：]?\s*(.*)$/i);
  result.cp ||= captureLabeledValue(/^(?:Relationships?|关系|CP)\s*[:：]?\s*(.*)$/i);
  const labeledTags = captureLabeledValue(/^(?:Additional Tags?|Freeform Tags?|附加标签)\s*[:：]?\s*(.*)$/i);

  // 收集候选
  const cpCandidates = [];
  const nameCandidates = [];    // 看起来像人名的行
  const tagCandidates = [];
  // 标签只接受带明确 AO3 标题的区块（Additional Tags），识别不到宁可留空；
  // Characters 是"角色"不是标签，不进入 ao3Tags。
  const sectionTagLines = captureSectionLines(/^(?:Additional Tags?|Freeform Tags?|附加标签)\s*[:：]?\s*(.*)$/i);
  const sectionTags = sectionTagLines.join(' ').replace(/\s+/g, ' ').trim();
  if (sectionTagLines.length) {
    tagCandidates.push(...sectionTagLines
      .flatMap(value => value.split(/[,，;；]/))
      .map(value => value.trim())
      .filter(Boolean));
  }

  // 标题页布局（作品详情页）：作者行位于标题之下、首个字段区块（Fandoms）之上。
  const fandomLineIdx = lines.findIndex(line => /^(?:Fandoms?|原作)\s*[:：]?/i.test(line));
  if (fandomLineIdx >= 1) {
    const possibleAuthor = lines[fandomLineIdx - 1];
    if (
      !fieldLabel.test(possibleAuthor) &&
      !knownRatings.test(possibleAuthor) &&
      !knownWarnings.test(possibleAuthor) &&
      !knownCategories.test(possibleAuthor) &&
      !imageBreak.test(possibleAuthor) &&
      !screenshotNoise.test(possibleAuthor) &&
      !/^[\d,./:\s-]+$/.test(possibleAuthor) &&
      possibleAuthor.length >= 2 && possibleAuthor.length <= 60
    ) {
      result.author = possibleAuthor;
    }
  }

  // 备用布局：Summary 前一行通常是作者，再往前的连续大字行组成标题。
  const summaryIndex = lines.findIndex(line => /^Summary\s*[:：]?/i.test(line));
  if (!result.author && summaryIndex >= 2) {
    const possibleAuthor = lines[summaryIndex - 1];
    if (/^[\p{L}\p{N}_-]{2,50}$/u.test(possibleAuthor)) {
      result.author = possibleAuthor;
      const titleParts = [];
      for (let i = summaryIndex - 2; i >= 0 && titleParts.length < 5; i--) {
        const line = lines[i];
        if (imageBreak.test(line)) break;
        if (fieldLabel.test(line) || /^(Stats|Language)\s*[:：]?/i.test(line)) break;
        if (/^(?:Comments|Kudos|Bookmarks|Hits|Words|Chapters|Published|Completed)\s*[:：]?/i.test(line)) break;
        if (/^[\d,./:\s-]+$/.test(line)) break;
        if (/^(\d{1,2}:\d{2}|archiveofourown\.org)$/i.test(line)) continue;
        if (line.length > 1 && line.length < 100) titleParts.unshift(line);
      }
      if (titleParts.length) result.title = titleParts.join(' ').replace(/\s+/g, ' ').trim();
    }
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (imageBreak.test(line)) continue;
    if (knownLines.has(i)) continue;

    // 跳过 AO3 导航/UI 噪声
    if (ao3NavNoise.test(line) && line.length < 20) continue;
    if (/^(Share|Report)$/i.test(line)) continue;

    // 跳过纯数字或纯符号行
    if (/^[\d.,/+\-\s×·•]+$/.test(line)) continue;

    // 提取 Words / 字数
    const wordsMatch = line.match(/(?:Words|字数)\s*[:：]?\s*([\d,]+)/i);
    if (wordsMatch) { result.wordCount = wordsMatch[1]; continue; }
    if (/^(?:Words|字数)\s*[:：]?$/i.test(line) && /^[\d,]+$/.test(lines[i + 1] || '')) {
      result.wordCount = lines[i + 1]; continue;
    }

    // 提取 Chapters / 章节
    const chMatch = line.match(/(?:Chapters|章节)\s*[:：]?\s*([\d/]+)/i);
    if (chMatch) { result.chapters = chMatch[1]; continue; }

    // 提取 Language（跳过，不作为 tag）
    if (/^(Language|语言)\s*[:：]/i.test(line)) continue;

    // 提取 Published / Updated
    if (/^(Published|Updated|发布|更新)\s*[:：]/i.test(line)) continue;

    // 检测完结状态
    if (knownStatus.test(line)) {
      if (/已完结|Completed/i.test(line)) result.completionStatus = '已完结';
      else if (/连载中|进行中|WIP|In Progress/i.test(line)) result.completionStatus = '连载中';
      else if (/一发完|One.?Shot/i.test(line)) result.completionStatus = '一发完';
      continue;
    }

    // 检测 CP / Relationship（含 "/" 且像人名）
    if (line.includes('/') && !/^\d+\/\d+$/.test(line) && !/^\d{4}\/\d{2}\/\d{2}$/.test(line)) {
      // 排除像 URL 或纯数字的
      if (!/^(https?|www)/i.test(line)) {
        cpCandidates.push(line);
        continue;
      }
    }

    // 检测作者行：以 "by " 开头，或 "by " 出现在行中
    const byMatch = line.match(/^by\s+(.+)/i);
    const inlineByMatch = line.match(/\s+by\s+(.+)$/i);
    if (byMatch) {
      result.author = byMatch[1].trim();
      // 标题 = by 前面那行
      const prevLine = lines[i - 1];
      if (prevLine && !knownRatings.test(prevLine) && !knownWarnings.test(prevLine) && !knownCategories.test(prevLine)) {
        result.title = prevLine;
      }
      continue;
    }
    if (inlineByMatch) {
      // "Title by Author" 在同一行 — OCR 把标题和作者合并了
      const titlePart = line.slice(0, line.lastIndexOf(inlineByMatch[0])).trim();
      result.author = inlineByMatch[1].trim();
      if (titlePart && !knownRatings.test(titlePart)) {
        result.title = titlePart;
      }
      continue;
    }

    // 检测下划线词（AO3 标签特征）
    if (/[A-Za-z0-9]+_[A-Za-z0-9]+/.test(line)) {
      continue;
    }

    // 检测纯英文用户名（无空格、3-30 字符）
    if (/^[A-Za-z0-9_]{3,30}$/.test(line) && !/^(the|and|for|not|are|you|all|can|has|had|was|see|did|its|his|her)$/i.test(line)) {
      if (!result.author && i < 8) {
        result.author = line;
        continue;
      }
    }

    // 不再把其他普通文字猜成标签，避免 CP、简介和页面文字混入。
  }

  // ====== 第二轮：从候选中提取结果 ======

  // Title 兜底：如果第一轮没通过 "by" 找到，从最前面的候选行中选
  if (!result.title) {
    const topCandidates = lines.slice(0, Math.min(6, lines.length)).filter(l =>
      l.length > 2 && l.length < 200 &&
      !knownRatings.test(l) && !knownWarnings.test(l) && !knownCategories.test(l) &&
      !screenshotNoise.test(l) && !ao3NavNoise.test(l) &&
      !/^\d{1,2}:\d{2}/.test(l) && !/^\d{4}-\d{2}-\d{2}$/.test(l) &&
      !knownLines.has(lines.indexOf(l)) && !cpCandidates.includes(l) && l !== result.author
    );
    if (topCandidates.length > 0) {
      result.title = topCandidates[0];
    }
  }

  // 从 tagCandidates 中移除已作为 title 的行
  const ti = tagCandidates.indexOf(result.title);
  if (ti >= 0) tagCandidates.splice(ti, 1);

  // Fandom: 取前几行中像 fandom 的（含关键词 RPF, TV, Movies, Books, 或含 "&"）
  const fandomFromAmpersand = lines.find(l => /&/.test(l) && l.length > 5 && l.length < 60);

  if (result.fandom) {
    // 已通过字段标签识别
  } else if (fandomFromAmpersand && !fandomFromAmpersand.includes('/')) {
    result.fandom = fandomFromAmpersand.replace(/_/g, ' ');
  }

  // CP: 取含 "/" 的最佳候选（优先选包含已知角色的）
  if (!result.cp && cpCandidates.length > 0) {
    // 优先选含下划线的（AO3 标签格式），其次选第一个
    const bestCp = cpCandidates.find(c => /_/.test(c)) || cpCandidates[0];
    result.cp = bestCp.replace(/_/g, ' ');
  }

  // AO3 原生标签：清除掉已识别的字段
  const usedFields = new Set([result.title, result.author, result.fandom, result.cp]);
  result.ao3Tags = [...new Set(tagCandidates
    .filter(t => !usedFields.has(t))
    .filter(t => !fieldLabel.test(t))
    .filter(t => !/^(?:Comments|Kudos|Bookmarks|Hits|Words|Chapters|Published|Completed)\s*[:：]?/i.test(t))
    .filter(t => !result.title.includes(t))
    .filter(t => !result.summary.includes(t.replace(/\s+/g, '')) && !result.summary.includes(t))
    // 角色区块整串不算标签；标签区块整串（无分隔符的单标签）需保留。
    .filter(t => t !== sectionCharacters)
    .filter(t => t !== sectionFandom && t !== sectionCp)
    .filter(t => t !== sectionLanguage)
    .filter(t => t !== result.cp)
    .filter(t => !result.summary.includes(normalizeChineseSpacing(t)))
    .filter(t => t.length > 2)
    .map(t => t.replace(/_/g, ' ')))];

  // 全文兜底搜索 Words / Chapters / Status
  if (!result.wordCount) {
    const wm = text.match(/(?:Words|字数)\s*[:：]?\s*\n?\s*([\d,]+)/i);
    if (wm) result.wordCount = wm[1];
  }
  if (!result.chapters) {
    const cm = text.match(/(?:Chapters|章节)\s*[:：]?\s*([\d/]+)/i);
    if (cm) result.chapters = cm[1];
  }
  if (!result.completionStatus && result.chapters) {
    const parts = result.chapters.split('/');
    if (parts.length === 2) {
      result.completionStatus = parts[0] === parts[1] ? (parts[0] === '1' ? '一发完' : '已完结') : '连载中';
    }
  }

  // 如果还没状态，全文搜
  if (!result.completionStatus) {
    if (/Completed|已完结/i.test(text)) result.completionStatus = '已完结';
    else if (/In Progress|WIP|连载中|进行中/i.test(text)) result.completionStatus = '连载中';
    else if (/One.?Shot|一发完/i.test(text)) result.completionStatus = '一发完';
  }

  // 合并因页面折行被切断的标签片段：前片以悬空词（and/of/vs/they...）结尾且无标点收尾，
  // 如 "Didn't Know They" + "Were Dating" → "Didn't Know They Were Dating"。
  function mergeWrappedTags(tags) {
    const dangling = /\b(?:a|an|the|of|and|or|vs\.?|to|in|on|with|for|they|he|she|it|his|her|their|was|were|is|are|as|by|at|from|that)$/i;
    const merged = [];
    for (let i = 0; i < tags.length; i++) {
      let cur = tags[i];
      while (i + 1 < tags.length && dangling.test(cur) && !/[,，;；]$/.test(cur)) {
        cur = cur + ' ' + tags[i + 1];
        i++;
      }
      merged.push(cur);
    }
    return merged;
  }

  result.title = normalizeChineseSpacing(result.title);
  result.author = normalizeChineseSpacing(result.author);
  result.fandom = normalizeChineseSpacing(result.fandom);
  result.cp = normalizeChineseSpacing(result.cp);
  result.ao3Tags = mergeWrappedTags(result.ao3Tags.map(normalizeChineseSpacing).filter(Boolean));

  return result;
}

function fillFormFromOCRData(data) {
  if (data.title && !$inputTitle.value) $inputTitle.value = data.title;
  if (data.author && !$inputAuthor.value) $inputAuthor.value = data.author;
  if (data.fandom && !$inputFandom.value) $inputFandom.value = data.fandom;
  if (data.cp && !$inputCp.value) $inputCp.value = data.cp;
  if (data.wordCount && !$inputWordcount.value) $inputWordcount.value = data.wordCount;
  if (data.completionStatus && !$inputStatus.value) $inputStatus.value = data.completionStatus;
  if (data.summary && !$inputSummary.value) $inputSummary.value = data.summary;

  // AO3 原生标签
  if (data.ao3Tags && data.ao3Tags.length > 0) {
    const existing = new Set(formAo3Tags);
    data.ao3Tags.forEach(t => {
      if (!existing.has(t)) {
        formAo3Tags.push(t);
        existing.add(t);
      }
    });
    renderTags($ao3TagsContainer, formAo3Tags, 'ao3');
  }
  saveDraftSoon();
}

// ================================================================
// 初始化
// ================================================================

const $loginEmail = document.getElementById('login-email');
const $loginPassword = document.getElementById('login-password');
const $loginStatus = document.getElementById('login-status');
const $btnLogin = document.getElementById('btn-login');
const $btnForgotPassword = document.getElementById('btn-forgot-password');
const $resetPassword = document.getElementById('reset-password');
const $resetPasswordConfirm = document.getElementById('reset-password-confirm');
const $resetPasswordStatus = document.getElementById('reset-password-status');
const $btnUpdatePassword = document.getElementById('btn-update-password');

function showLoginStatus(message, type = 'error') {
  $loginStatus.style.display = '';
  $loginStatus.textContent = message;
  $loginStatus.className = `fetch-status ${type}`;
}

function showResetPasswordStatus(message, type = 'error') {
  $resetPasswordStatus.style.display = '';
  $resetPasswordStatus.textContent = message;
  $resetPasswordStatus.className = `fetch-status ${type}`;
}

function getPasswordRecoveryRedirectUrl() {
  if (!['http:', 'https:'].includes(window.location.protocol)) return '';
  return `${window.location.origin}${window.location.pathname}`;
}

async function handleForgotPassword() {
  const email = $loginEmail.value.trim();
  if (!email) {
    showLoginStatus('请先输入你的登录邮箱');
    $loginEmail.focus();
    return;
  }
  const redirectTo = getPasswordRecoveryRedirectUrl();
  if (!redirectTo) {
    showLoginStatus('请通过线上网站打开书架后再重设密码，本地文件地址无法接收恢复链接');
    return;
  }

  $btnForgotPassword.disabled = true;
  showLoginStatus('正在发送密码恢复邮件…', 'loading');
  const { error } = await cloud.auth.resetPasswordForEmail(email, { redirectTo });
  $btnForgotPassword.disabled = false;
  if (error) {
    showLoginStatus('恢复邮件发送失败，请稍后重试');
    return;
  }
  showLoginStatus('恢复邮件已发送，请打开邮件中的链接设置新密码', 'success');
}

async function handleUpdatePassword() {
  const password = $resetPassword.value;
  const confirmation = $resetPasswordConfirm.value;
  if (password.length < 8) {
    showResetPasswordStatus('新密码至少需要 8 个字符');
    $resetPassword.focus();
    return;
  }
  if (password !== confirmation) {
    showResetPasswordStatus('两次输入的密码不一致');
    $resetPasswordConfirm.focus();
    return;
  }

  $btnUpdatePassword.disabled = true;
  showResetPasswordStatus('正在保存新密码…', 'loading');
  const email = currentUser?.email || '';
  const { error } = await cloud.auth.updateUser({ password });
  $btnUpdatePassword.disabled = false;
  if (error) {
    showResetPasswordStatus('新密码设置失败，请重新发送恢复邮件后再试');
    return;
  }

  $resetPassword.value = '';
  $resetPasswordConfirm.value = '';
  if (window.history.replaceState) {
    window.history.replaceState({}, document.title, getPasswordRecoveryRedirectUrl());
  }
  await cloud.auth.signOut();
  $loginEmail.value = email;
  $loginPassword.value = '';
  showView('login');
  showLoginStatus('密码已更新，请使用新密码登录', 'success');
}

async function handleLogin() {
  const email = $loginEmail.value.trim();
  const password = $loginPassword.value;
  if (!email || !password) {
    showLoginStatus('请输入邮箱和密码');
    return;
  }
  $btnLogin.disabled = true;
  showLoginStatus('正在登录…', 'loading');
  const { data, error } = await cloud.auth.signInWithPassword({ email, password });
  $btnLogin.disabled = false;
  if (error) {
    showLoginStatus('登录失败，请检查邮箱或密码');
    return;
  }
  currentUser = data.user;
  $loginPassword.value = '';
  $loginStatus.style.display = 'none';
  showView('bookshelf');
  renderBookshelf();
  syncWithCloud();
}

$btnLogin.addEventListener('click', handleLogin);
$btnForgotPassword.addEventListener('click', handleForgotPassword);
$btnUpdatePassword.addEventListener('click', handleUpdatePassword);
$loginPassword.addEventListener('keydown', event => {
  if (event.key === 'Enter') handleLogin();
});
$resetPasswordConfirm.addEventListener('keydown', event => {
  if (event.key === 'Enter') handleUpdatePassword();
});

async function init() {
  // 即时从 localStorage 加载并渲染
  loadNotes();

  // 设置默认日期
  $inputDate.value = new Date().toISOString().split('T')[0];

  // 添加 shake 动画
  const style = document.createElement('style');
  style.textContent = `
    @keyframes shake {
      0%, 100% { transform: translateX(0); }
      25% { transform: translateX(-6px); }
      50% { transform: translateX(6px); }
      75% { transform: translateX(-4px); }
    }
  `;
  document.head.appendChild(style);

  if (!initCloudClient()) {
    showView('login');
    showLoginStatus('云端尚未配置，请先填写 config.js');
    $btnLogin.disabled = true;
    $btnForgotPassword.disabled = true;
    return;
  }

  let passwordRecoveryActive = false;
  cloud.auth.onAuthStateChange((event, sessionValue) => {
    currentUser = sessionValue?.user || null;
    if (event === 'PASSWORD_RECOVERY') {
      passwordRecoveryActive = true;
      $resetPasswordStatus.style.display = 'none';
      showView('password-reset');
      $resetPassword.focus();
      return;
    }
    if (!currentUser && !passwordRecoveryActive) showView('login');
  });

  const { data: { session } } = await cloud.auth.getSession();
  currentUser = session?.user || null;
  if (passwordRecoveryActive) {
    return;
  } else if (currentUser) {
    showView('bookshelf');
    renderBookshelf();
    syncWithCloud();
  } else {
    showView('login');
  }

}

init();

window.addEventListener('online', () => syncWithCloud());
window.addEventListener('beforeunload', event => {
  if (!isFormDirty()) return;
  event.preventDefault();
  event.returnValue = '';
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') syncWithCloud();
});

// iOS 主屏 Web App 有时会在输入框失焦后保留焦点缩放。
// 输入期间临时锁定比例，失焦后恢复正常缩放能力。
const viewportMeta = document.querySelector('meta[name="viewport"]');
const normalViewport = 'width=device-width, initial-scale=1.0';
const lockedViewport = 'width=device-width, initial-scale=1.0, maximum-scale=1.0';
const isStandaloneWebApp = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;

if (viewportMeta && isStandaloneWebApp) {
  document.addEventListener('focusin', event => {
    if (event.target.matches('input, textarea, select')) {
      viewportMeta.setAttribute('content', lockedViewport);
    }
  });

  document.addEventListener('focusout', event => {
    if (!event.target.matches('input, textarea, select')) return;
    viewportMeta.setAttribute('content', lockedViewport);
    setTimeout(() => {
      viewportMeta.setAttribute('content', normalViewport);
      window.scrollTo({ left: 0, top: window.scrollY, behavior: 'auto' });
    }, 350);
  });
}
