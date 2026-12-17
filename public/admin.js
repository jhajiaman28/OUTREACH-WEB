const PIN_KEY = 'outreach_admin_pin';
let adminPin = localStorage.getItem(PIN_KEY) || '';
let dashboard = null;
let lastImportPayload = null;
const activeOutcomes = new Set();
let filterInterested = false;
let filterRemoveGroup = false;
let filterPriority = false;
let filterAssigned = false;
let filterArchived = false;
const selectedContactIds = new Set();
let activeBulkSub = null;
let viewingSelectedOnly = false;

const $ = (id) => document.getElementById(id);

function showToast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => t.classList.add('hidden'), 2800);
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function adminApi(url, opts = {}) {
  const res = await fetch(url, {
    headers: {
      'Content-Type': 'application/json',
      'x-admin-pin': adminPin,
      ...(opts.headers || {}),
    },
    ...opts,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) {
    localStorage.removeItem(PIN_KEY);
    adminPin = '';
    $('adminMain').classList.add('hidden');
    $('pinGate').classList.remove('hidden');
    $('lockBtn').classList.add('hidden');
    $('pauseSiteBtn').classList.add('hidden');
    throw new Error('Invalid Admin PIN.');
  }
  if (!res.ok) throw new Error(data.error || 'Request failed');
  return data;
}

async function unlock(pin) {
  adminPin = String(pin || '').trim();
  if (!adminPin) return showToast('Enter your Admin PIN.');
  try {
    await adminApi('/api/admin/verify', { method: 'POST' });
    localStorage.setItem(PIN_KEY, adminPin);
    $('pinGate').classList.add('hidden');
    $('adminMain').classList.remove('hidden');
    $('lockBtn').classList.remove('hidden');
    $('pauseSiteBtn').classList.remove('hidden');
    await loadDashboard();
  } catch (err) {
    showToast(err.message);
  }
}

async function loadDashboard() {
  try {
    const params = new URLSearchParams();
    if ($('filterEvent').value) params.set('eventId', $('filterEvent').value);
    params.set('outcome', activeOutcomes.size ? [...activeOutcomes].join(',') : 'ALL');
    params.set('segment', $('filterSegment').value);
    params.set('batch', $('filterBatch').value);
    params.set('gender', $('filterGender').value);
    params.set('interested', String(filterInterested));
    params.set('removeGroup', String(filterRemoveGroup));
    params.set('priority', String(filterPriority));
    params.set('assignedOnly', String(filterAssigned));
    params.set('showArchived', String(filterArchived));
    params.set('search', $('filterSearch').value.trim());
    if (viewingSelectedOnly && selectedContactIds.size > 0) params.set('selectedIds', [...selectedContactIds].join(','));

    dashboard = await adminApi(`/api/admin/dashboard?${params.toString()}`);
    $('adminEventBadge').textContent = dashboard.sitePaused
      ? 'SITE PAUSED'
      : (dashboard.activeEvent?.name || 'Active');
    const pBtn = $('pauseSiteBtn');
    pBtn.textContent = dashboard.sitePaused ? 'Resume Site' : 'Pause Site';
    pBtn.classList.toggle('btn-danger', !dashboard.sitePaused);
    pBtn.classList.toggle('btn-green', Boolean(dashboard.sitePaused));

    const evSel = $('filterEvent');
    const prevEv = evSel.value || String(dashboard.selectedEventId);
    evSel.innerHTML = dashboard.events
      .map((e) => `<option value="${e.id}">${escapeHtml(e.name)}${e.is_active ? ' ★' : ''}</option>`)
      .join('');
    evSel.value = prevEv;

    const segSel = $('filterSegment');
    const prevSeg = segSel.value || 'ALL';
    segSel.innerHTML =
      '<option value="ALL">All Segments</option>' +
      dashboard.segments.map((s) => `<option value="${escapeHtml(s)}">${escapeHtml(s)}</option>`).join('');
    segSel.value = prevSeg;

    $('bulkCallerSelect').innerHTML =
      '<option value="">Assign to caller...</option>' +
      dashboard.callers
        .filter((c) => c.is_active)
        .map((c) => `<option value="${c.id}">${escapeHtml(c.name)}</option>`)
        .join('');

    populateBatchDropdowns(dashboard.batches || ['P2', 'Q2', 'R2', 'S2', 'T2', 'U2', 'HBTU', 'LAW', 'PHARMA']);

    renderStats();
    renderContacts();
    renderCallers();
    renderEvents();
  } catch (err) {
    showToast(err.message);
  }
}

function populateBatchDropdowns(batches) {
  const opts = batches.map((b) => `<option value="${escapeHtml(b)}">${escapeHtml(b)}</option>`).join('');
  const setKeep = (id, html) => {
    const el = $(id);
    if (!el) return;
    const prev = el.value;
    el.innerHTML = html;
    if ([...el.options].some((o) => o.value === prev)) el.value = prev;
  };
  setKeep('filterBatch', '<option value="ALL">All Batches / Tags</option>' + opts + '<option value="NONE">No Tag</option>');
  setKeep('bulkBatchSelect', '<option value="">Set Batch / Tag...</option>' + opts + '<option value="__NEW__">+ New Tag...</option><option value="__CLEAR__">Clear Tag</option>');
  setKeep('adminEditBatch', '<option value="">None</option>' + opts + '<option value="__NEW__">+ New Tag...</option>');
  setKeep(
    'prioAddSelect',
    '<option value="">Select outcome / tag / segment...</option>' +
      '<optgroup label="Outcomes">' +
      '<option value="Not Called">Not Called</option>' +
      '<option value="No Answer">No Answer</option>' +
      '<option value="Maybe">Maybe</option>' +
      '<option value="Busy/Outstation">Busy / Outstation</option>' +
      '</optgroup>' +
      '<optgroup label="Batches / Tags">' + opts + '</optgroup>' +
      '<optgroup label="Segments"><option value="GSVM">GSVM (All)</option><option value="General">General</option></optgroup>'
  );
  setKeep('ruleBatchSelect', '<option value="ALL">All Batches / Tags</option>' + opts + '<option value="GSVM">GSVM (All)</option><option value="General">General</option>');
}

function handleNewTagSelect(selectEl) {
  if (selectEl.value !== '__NEW__') return;
  const raw = prompt('Enter new tag name (e.g. LAW, PHARMA, SANJAY VAN, IITK):');
  const tag = String(raw || '').trim().toUpperCase().slice(0, 28);
  if (!tag) {
    selectEl.value = '';
    return;
  }
  if (![...selectEl.options].some((o) => o.value === tag)) {
    const opt = document.createElement('option');
    opt.value = tag;
    opt.textContent = tag;
    selectEl.insertBefore(opt, selectEl.querySelector('option[value="__NEW__"]'));
  }
  selectEl.value = tag;
}

function renderStats() {
  const s = dashboard.stats;
  const items = [
    { key: 'NOT_CALLED', type: 'outcome', label: 'Not Called', val: s.notCalled },
    { key: 'Confirmed', type: 'outcome', label: 'Confirmed', val: s.Confirmed },
    { key: 'Maybe', type: 'outcome', label: 'Maybe', val: s.Maybe },
    { key: 'Busy/Outstation', type: 'outcome', label: 'Busy', val: s['Busy/Outstation'] },
    { key: 'No Answer', type: 'outcome', label: 'No Answer', val: s['No Answer'] },
    { key: 'Not Interested', type: 'outcome', label: 'Not Interested', val: s['Not Interested'] },
    { key: 'INTERESTED', type: 'flag', label: 'Interested Tag', val: s.interestedTag },
    { key: 'REMOVE_GROUP', type: 'flag', label: 'WA Remove', val: s.removeGroupTag },
  ];
  $('statsGrid').innerHTML = items
    .map((it) => {
      const isActive =
        it.type === 'outcome'
          ? activeOutcomes.has(it.key)
          : it.key === 'INTERESTED'
            ? filterInterested
            : filterRemoveGroup;
      return `
      <div class="stat-card clickable ${isActive ? 'active' : ''}" onclick="toggleStatFilter('${it.type}', '${it.key}')">
        <div class="stat-num">${it.val}</div>
        <div class="stat-label">${it.label}</div>
      </div>`;
    })
    .join('');
}

window.toggleStatFilter = function (type, key) {
  if (type === 'outcome') {
    if (activeOutcomes.has(key)) activeOutcomes.delete(key);
    else activeOutcomes.add(key);
  } else if (key === 'INTERESTED') {
    filterInterested = !filterInterested;
  } else if (key === 'REMOVE_GROUP') {
    filterRemoveGroup = !filterRemoveGroup;
  }
  loadDashboard();
};

function renderContacts() {
  const rows = dashboard.contacts || [];
  if (!rows.length) {
    $('selectAllChk').checked = false;
    $('contactsTbody').innerHTML = '<tr><td colspan="6" class="center-box muted">No contacts match these filters.</td></tr>';
    updateStickyBulkBar();
    return;
  }
  $('contactsTbody').innerHTML = rows
    .map((c) => {
      const tags = [];
      if (c.is_priority) tags.push('<span class="badge badge-priority">★ Priority</span>');
      if (c.is_archived) tags.push('<span class="badge badge-red">Archived</span>');
      if (c.event_interested) tags.push('<span class="badge badge-green">Interested</span>');
      if (c.event_not_interested || c.event_outcome === 'Not Interested') tags.push('<span class="badge badge-red">Not Int.</span>');
      if (c.event_remove_group) tags.push('<span class="badge badge-red">Remove Group</span>');
      const segCls = String(c.segment || '').toLowerCase() === 'gsvm' ? 'badge badge-gsvm' : 'badge';

      return `
        <tr>
          <td><input type="checkbox" class="row-chk" value="${c.id}" ${selectedContactIds.has(c.id) ? 'checked' : ''} onchange="toggleRowSelection(${c.id}, this.checked)" /></td>
          <td>
            <strong style="display:block; line-height:1.25;">${escapeHtml(c.name)}</strong>
            <div class="contact-meta-inline">
              <span class="contact-phone">${escapeHtml(c.phone)}</span>
              <button class="row-mini-btn" onclick="editAdminContact(${c.id})">Edit</button>
              <button class="row-mini-btn" onclick="openAdminLogModal(${c.id})">Log</button>
            </div>
            ${tags.length ? `<div style="margin-top:3px; display:flex; gap:4px; flex-wrap:wrap;">${tags.join('')}</div>` : ''}
          </td>
          <td>${escapeHtml(c.gender)}<br /><span class="${segCls}">${escapeHtml(c.batch ? `${c.segment} · ${c.batch}` : c.segment)}</span></td>
          <td class="admin-outcome-cell"><strong>${escapeHtml(c.event_outcome || 'Not Called')}</strong></td>
          <td style="font-size:12px;">
            ${c.assigned_caller_name ? `<span class="badge badge-blue">Today: ${escapeHtml(c.assigned_caller_name)}</span><br/>` : ''}
            ${c.last_caller_name ? `Last: ${escapeHtml(c.last_caller_name)}` : '<span class="muted">—</span>'}
          </td>
          <td style="max-width:220px; font-size:12px;">
            ${(() => {
              const fullNote = String(c.event_note || c.imported_history || '').trim();
              if (!fullNote) return '<span class="muted">—</span>';
              const needsMore = fullNote.length > 55 || fullNote.includes('\n');
              return `<div class="admin-note-clamp" id="adminNote_${c.id}">${escapeHtml(fullNote)}</div>${
                needsMore ? `<button class="link-btn" style="font-size:11px; margin-top:2px;" onclick="toggleAdminNote(${c.id}, this)">Read more</button>` : ''
              }`;
            })()}
          </td>
        </tr>
      `;
    })
    .join('');
  syncSelectAllCheckbox();
  updateStickyBulkBar();
}

function syncSelectAllCheckbox() {
  const rows = dashboard?.contacts || [];
  $('selectAllChk').checked = rows.length > 0 && rows.every((c) => selectedContactIds.has(c.id));
}

window.toggleRowSelection = function (id, checked) {
  if (checked) selectedContactIds.add(id);
  else selectedContactIds.delete(id);
  syncSelectAllCheckbox();
  updateStickyBulkBar();
};

function getHiddenSelectedCount() {
  const visible = new Set((dashboard?.contacts || []).map((c) => c.id));
  let hidden = 0;
  for (const id of selectedContactIds) {
    if (!visible.has(id)) hidden += 1;
  }
  return hidden;
}

function closeBulkSubs() {
  activeBulkSub = null;
  ['bulkSubAssign', 'bulkSubBatch', 'bulkSubMore'].forEach((id) => {
    if ($(id)) $(id).classList.add('hidden');
  });
}

function toggleBulkSub(panelId) {
  const same = activeBulkSub === panelId;
  closeBulkSubs();
  if (!same && $(panelId)) {
    $(panelId).classList.remove('hidden');
    activeBulkSub = panelId;
  }
}

function updateStickyBulkBar() {
  const bar = $('stickyBulkBar');
  const panel = $('panel_contacts');
  if (!bar) return;
  const total = selectedContactIds.size;
  if (total === 0) {
    bar.classList.add('hidden');
    if (panel) panel.classList.remove('has-sticky-bar');
    closeBulkSubs();
    return;
  }
  const hidden = getHiddenSelectedCount();
  $('bulkCountText').textContent =
    viewingSelectedOnly
      ? `Viewing ${total} selected`
      : hidden > 0
        ? `${total} selected (${hidden} outside view)`
        : `${total} selected`;
  const vBtn = $('toggleViewSelectedBtn');
  if (vBtn) {
    vBtn.textContent = viewingSelectedOnly ? 'Back to List' : 'View Selected';
    vBtn.classList.toggle('active', viewingSelectedOnly);
  }
  bar.classList.remove('hidden');
  if (panel) panel.classList.add('has-sticky-bar');
}

let activeAdminEditContactId = null;

window.editAdminContact = function (id) {
  const c = (dashboard?.contacts || []).find((x) => x.id === id);
  if (!c) return;
  activeAdminEditContactId = id;
  $('adminEditTitle').textContent = 'Edit Contact';
  $('adminEditSub').textContent = `+91 ${c.phone}`;
  $('adminEditName').value = c.name || '';
  $('adminEditGender').value = c.gender || 'Unknown';
  $('adminEditSegment').value = c.segment || 'General';
  $('adminEditBatch').value = c.batch || '';
  $('adminEditPriority').checked = Boolean(c.is_priority);
  $('adminEditModalBackdrop').classList.remove('hidden');
};

let priorityDraft = [];

function renderPriorityChips() {
  const wrap = $('priorityChips');
  if (!wrap) return;
  if (!priorityDraft.length) {
    wrap.innerHTML = '<span class="muted" style="font-size:12px;">Add batches/segments in order (1st, 2nd, 3rd...) then tap Save Priority.</span>';
    return;
  }
  wrap.innerHTML = priorityDraft
    .map(
      (item, idx) =>
        `<span class="badge badge-blue" style="display:inline-flex; align-items:center; gap:5px; padding:4px 8px; font-size:12px;">
          ${idx + 1}. ${escapeHtml(item)}
          <button type="button" onclick="removePrioChip(${idx})" style="border:none; background:none; color:inherit; font-weight:700; cursor:pointer; padding:0 2px; line-height:1;">×</button>
        </span>`
    )
    .join('');
}

window.removePrioChip = function (idx) {
  priorityDraft.splice(idx, 1);
  renderPriorityChips();
};

function renderCallers() {
  const po = dashboard.priorityOrder || [];
  priorityDraft = [...po];
  renderPriorityChips();
  if ($('priorityActiveBanner')) {
    $('priorityActiveBanner').innerHTML = po.length
      ? `<strong style="color:#1d4ed8;">Active: ${po.map((x, i) => `${i + 1}. ${escapeHtml(x)}`).join(' → ')}</strong>`
      : 'No custom priority order active (uses ★ Priority only).';
  }
  const btn = $('urgentToggleBtn');
  btn.textContent = dashboard.urgentMode ? 'ON (Urgent)' : 'OFF (Normal)';
  btn.className = dashboard.urgentMode ? 'btn btn-sm btn-danger' : 'btn btn-sm';

  $('callersTbody').innerHTML = (dashboard.callers || [])
    .map(
      (c) => `
      <tr>
        <td>${c.is_active ? `<input type="checkbox" class="caller-chk" value="${c.id}" />` : ''}</td>
        <td style="white-space:nowrap;"><strong>${escapeHtml(c.name)}</strong> ${c.is_active ? '' : '<span class="badge badge-red">Inactive</span>'}</td>
        <td style="white-space:nowrap;">${escapeHtml(c.gender)}</td>
        <td style="white-space:nowrap;">${escapeHtml((c.segments || []).join(', '))}</td>
        <td style="white-space:nowrap;"><strong>${c.done_today}</strong> done / <strong>${c.pending_today}</strong> pending</td>
        <td style="white-space:nowrap;">
          <div style="display:inline-flex; gap:6px; flex-wrap:nowrap; align-items:center;">
            ${
              c.is_active
                ? `<input type="number" id="assignQty_${c.id}" min="1" max="100" value="10" style="width:58px; padding:4px 6px; text-align:center;" />
                   <button class="btn btn-sm btn-primary" onclick="autoAssignCaller(${c.id}, '${escapeHtml(c.name)}')">+ Assign</button>`
                : ''
            }
            ${c.pending_today > 0 ? `<button class="btn btn-sm" onclick="releaseCaller(${c.id}, ${c.pending_today})">Release (${c.pending_today})</button>` : ''}
            <button class="btn btn-sm" onclick="toggleCallerActive(${c.id}, ${!c.is_active})">${c.is_active ? 'Deactivate' : 'Activate'}</button>
          </div>
        </td>
      </tr>`
    )
    .join('');
}

function renderEvents() {
  $('eventsList').innerHTML = (dashboard.events || [])
    .map(
      (e) => `
      <div style="display:flex; justify-content:space-between; align-items:center; padding:8px 0; border-bottom:1px solid var(--border);">
        <div>
          <strong>${escapeHtml(e.name)}</strong>
          ${e.is_active ? '<span class="badge badge-green" style="margin-left:6px;">Active</span>' : ''}
        </div>
        <div style="display:flex; gap:6px;">
          <button class="btn btn-sm" onclick="renameEvent(${e.id}, '${escapeHtml(e.name).replace(/'/g, "\'")}')">Rename</button>
          <button class="btn btn-sm" onclick="viewEvent(${e.id})">View Results</button>
        </div>
      </div>`
    )
    .join('');
}

window.viewEvent = function (id) {
  $('filterEvent').value = String(id);
  switchTab('contacts');
  loadDashboard();
};

window.releaseCaller = async function (id, totalPending) {
  const raw = prompt(
    `Release how many latest pending contacts? (1 to ${totalPending}, leave ${totalPending} for all):`,
    String(totalPending)
  );
  if (raw === null) return;
  const count = Math.min(Math.max(Math.floor(Number(raw)) || totalPending, 1), totalPending);
  try {
    const res = await adminApi(`/api/admin/callers/${id}/release`, {
      method: 'POST',
      body: JSON.stringify({ count }),
    });
    showToast(`Released ${res.releasedCount} latest pending contact(s).`);
    await loadDashboard();
  } catch (err) {
    showToast(err.message);
  }
};

window.toggleCallerActive = async function (id, nextState) {
  try {
    await adminApi(`/api/admin/callers/${id}`, {
      method: 'PUT',
      body: JSON.stringify({ is_active: nextState }),
    });
    showToast(nextState ? 'Caller activated.' : 'Caller deactivated.');
    await loadDashboard();
  } catch (err) {
    showToast(err.message);
  }
};

function getSelectedIds() {
  return [...selectedContactIds];
}

async function runBulk(action, extra = {}) {
  const contactIds = getSelectedIds();
  if (!contactIds.length) return showToast('Select at least one contact first.');
  const hidden = getHiddenSelectedCount();
  if (hidden > 0 && action !== 'archive' && action !== 'delete_permanent') {
    if (!confirm(`Apply this action to ${contactIds.length} selected contact(s), including ${hidden} hidden by your current filter?`)) {
      return;
    }
  }
  try {
    const res = await adminApi('/api/admin/contacts/bulk', {
      method: 'POST',
      body: JSON.stringify({ contactIds, action, ...extra }),
    });
    selectedContactIds.clear();
    viewingSelectedOnly = false;
    closeBulkSubs();
    updateStickyBulkBar();
    showToast(`Updated ${res.affected} contact(s).`);
    await loadDashboard();
  } catch (err) {
    showToast(err.message);
  }
}

function switchTab(tabName) {
  document.querySelectorAll('#adminMain .tab-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.tab === tabName);
  });
  ['contacts', 'callers', 'events', 'io'].forEach((t) => {
    $(`panel_${t}`).classList.toggle('hidden', t !== tabName);
  });
}

document.querySelectorAll('#adminMain .tab-btn').forEach((btn) => {
  btn.addEventListener('click', () => switchTab(btn.dataset.tab));
});

$('unlockBtn').addEventListener('click', () => unlock($('pinInput').value));
$('pinInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') unlock($('pinInput').value); });
$('lockBtn').addEventListener('click', () => {
  localStorage.removeItem(PIN_KEY);
  location.reload();
});

function syncFilterPills() {
  $('pillPriority').classList.toggle('active', filterPriority);
  $('pillAssigned').classList.toggle('active', filterAssigned);
  $('pillArchived').classList.toggle('active', filterArchived);
}

['filterEvent', 'filterSegment', 'filterBatch', 'filterGender'].forEach((id) => {
  $(id).addEventListener('change', loadDashboard);
});

let searchDebounceTimer = null;
$('filterSearch').addEventListener('input', () => {
  clearTimeout(searchDebounceTimer);
  searchDebounceTimer = setTimeout(loadDashboard, 350);
});
$('filterSearch').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    clearTimeout(searchDebounceTimer);
    loadDashboard();
  }
});

$('pillPriority').addEventListener('click', () => {
  filterPriority = !filterPriority;
  syncFilterPills();
  loadDashboard();
});
$('pillAssigned').addEventListener('click', () => {
  filterAssigned = !filterAssigned;
  syncFilterPills();
  loadDashboard();
});
$('pillArchived').addEventListener('click', () => {
  filterArchived = !filterArchived;
  syncFilterPills();
  loadDashboard();
});
$('resetFiltersBtn').addEventListener('click', () => {
  viewingSelectedOnly = false;
  activeOutcomes.clear();
  filterInterested = false;
  filterRemoveGroup = false;
  filterPriority = false;
  filterAssigned = false;
  filterArchived = false;
  $('filterSegment').value = 'ALL';
  $('filterBatch').value = 'ALL';
  $('filterGender').value = 'ALL';
  $('filterSearch').value = '';
  syncFilterPills();
  loadDashboard();
});

$('selectAllChk').addEventListener('change', (e) => {
  const checked = e.target.checked;
  (dashboard?.contacts || []).forEach((c) => {
    if (checked) selectedContactIds.add(c.id);
    else selectedContactIds.delete(c.id);
  });
  document.querySelectorAll('.row-chk').forEach((chk) => { chk.checked = checked; });
  updateStickyBulkBar();
});

$('clearSelectionBtn').addEventListener('click', () => {
  selectedContactIds.clear();
  const wasViewing = viewingSelectedOnly;
  viewingSelectedOnly = false;
  document.querySelectorAll('.row-chk').forEach((chk) => { chk.checked = false; });
  $('selectAllChk').checked = false;
  updateStickyBulkBar();
  if (wasViewing) loadDashboard();
});

$('toggleViewSelectedBtn').addEventListener('click', () => {
  if (!selectedContactIds.size) return;
  viewingSelectedOnly = !viewingSelectedOnly;
  loadDashboard();
});

$('bulkBatchSelect').addEventListener('change', (e) => handleNewTagSelect(e.target));
$('adminEditBatch').addEventListener('change', (e) => handleNewTagSelect(e.target));

$('bulkDeleteForeverBtn').addEventListener('click', () => {
  const total = selectedContactIds.size;
  const hidden = getHiddenSelectedCount();
  const extra = hidden > 0 ? ` (including ${hidden} outside your current view)` : '';
  const msg =
    `PERMANENTLY DELETE ${total} contact(s)${extra} and all their call logs from the server?\n\n` +
    `This CANNOT be undone.\n` +
    `Tip: Use "Archive" instead if you want to keep their number blocked from accidental re-import later.`;
  if (confirm(msg)) {
    runBulk('delete_permanent');
  }
});

$('openBulkAssignBtn').addEventListener('click', () => toggleBulkSub('bulkSubAssign'));
$('openBulkBatchBtn').addEventListener('click', () => toggleBulkSub('bulkSubBatch'));
$('openBulkMoreBtn').addEventListener('click', () => toggleBulkSub('bulkSubMore'));

$('bulkPriorityBtn').addEventListener('click', () => runBulk('mark_priority'));
$('bulkUnpriorityBtn').addEventListener('click', () => runBulk('unmark_priority'));
$('bulkArchiveBtn').addEventListener('click', () => {
  const total = selectedContactIds.size;
  const hidden = getHiddenSelectedCount();
  const extra = hidden > 0 ? ` (including ${hidden} hidden by current filter)` : '';
  if (confirm(`Archive ${total} selected contact(s)${extra}? They will be hidden from future events.`)) {
    runBulk('archive');
  }
});
$('bulkAssignBtn').addEventListener('click', () => {
  const callerId = $('bulkCallerSelect').value;
  if (!callerId) return showToast('Choose a caller from the dropdown.');
  runBulk('assign_caller', { callerId });
});
$('bulkUnassignBtn').addEventListener('click', () => runBulk('unassign'));

$('addContactBtn').addEventListener('click', async () => {
  try {
    await adminApi('/api/admin/contacts', {
      method: 'POST',
      body: JSON.stringify({
        name: $('newCName').value,
        phone: $('newCPhone').value,
        gender: $('newCGender').value,
        segment: $('newCSegment').value,
      }),
    });
    $('newCName').value = '';
    $('newCPhone').value = '';
    showToast('Contact added.');
    await loadDashboard();
  } catch (err) {
    showToast(err.message);
  }
});

$('urgentToggleBtn').addEventListener('click', async () => {
  try {
    await adminApi('/api/admin/settings/urgent-mode', {
      method: 'POST',
      body: JSON.stringify({ enabled: !dashboard.urgentMode }),
    });
    await loadDashboard();
  } catch (err) {
    showToast(err.message);
  }
});

$('addCallerBtn').addEventListener('click', async () => {
  try {
    await adminApi('/api/admin/callers', {
      method: 'POST',
      body: JSON.stringify({
        name: $('newCallerName').value,
        gender: $('newCallerGender').value,
        segments: $('newCallerSegments').value,
      }),
    });
    $('newCallerName').value = '';
    showToast('Caller added.');
    await loadDashboard();
  } catch (err) {
    showToast(err.message);
  }
});

$('startEventBtn').addEventListener('click', async () => {
  const name = $('newEventName').value.trim();
  if (!name) return showToast('Enter a new Event Name first.');
  const confirmedCount = dashboard?.stats?.Confirmed || 0;
  const ok = confirm(
    `Start "${name}"?\n\nCurrent event has ${confirmedCount} Confirmed contact(s) — they will stay saved under Past Events. All non-archived contacts will reset to Not Called for the new event.`
  );
  if (!ok) return;
  try {
    await adminApi('/api/admin/events/start', {
      method: 'POST',
      body: JSON.stringify({ name }),
    });
    $('newEventName').value = '';
    $('filterEvent').value = '';
    showToast(`Started new event: ${name}`);
    await loadDashboard();
  } catch (err) {
    showToast(err.message);
  }
});

function getTodayISTClient() {
  return new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
}

(function initExportDates() {
  const today = getTodayISTClient();
  const minDate = '2026-12-16';
  const def = today < minDate ? minDate : today;
  if ($('exportFromDate')) $('exportFromDate').value = def;
  if ($('exportToDate')) $('exportToDate').value = def;
})();

$('exportModeSelect').addEventListener('change', (e) => {
  $('exportDateRangeWrap').classList.toggle('hidden', e.target.value !== 'range');
});

function buildExportQueryParams() {
  const evId = $('filterEvent').value || dashboard?.selectedEventId || '';
  const mode = $('exportModeSelect').value || 'today';
  const qs = new URLSearchParams({ eventId: String(evId), mode });
  if (mode === 'range') {
    qs.set('from', $('exportFromDate').value || getTodayISTClient());
    qs.set('to', $('exportToDate').value || getTodayISTClient());
  }
  return qs;
}

$('exportBtn').addEventListener('click', () => {
  const qs = buildExportQueryParams();
  qs.set('pin', adminPin);
  window.location.href = `/api/admin/export?${qs.toString()}`;
});

$('copySummaryBtn').addEventListener('click', async () => {
  const btn = $('copySummaryBtn');
  btn.disabled = true;
  btn.textContent = 'Building...';
  try {
    const qs = buildExportQueryParams();
    const res = await adminApi(`/api/admin/report-summary?${qs.toString()}`);
    $('waSummaryText').value = res.whatsappText || '';
    $('waSummaryPreviewBox').classList.remove('hidden');
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(res.whatsappText || '');
      showToast('WhatsApp summary copied!');
    } else {
      showToast('Summary ready below — tap to copy.');
    }
  } catch (err) {
    showToast(err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Copy WhatsApp Summary';
  }
});

async function buildImportPayload() {
  const file = $('importFile').files[0];
  if (file) {
    if (file.name.toLowerCase().endsWith('.xlsx')) {
      const buf = await file.arrayBuffer();
      const bytes = new Uint8Array(buf);
      let bin = '';
      for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
      return { xlsxBase64: btoa(bin) };
    }
    const text = await file.text();
    return { text };
  }
  return { text: $('importText').value };
}

$('previewImportBtn').addEventListener('click', async () => {
  try {
    lastImportPayload = await buildImportPayload();
    const p = await adminApi('/api/admin/import/preview', {
      method: 'POST',
      body: JSON.stringify(lastImportPayload),
    });
    $('importPreviewBox').classList.remove('hidden');
    $('importPreviewBox').innerHTML = `
      <div class="history-box">
        <strong>Import Preview (${p.totalRows} rows found)</strong>
        <div style="margin-top:6px; display:flex; gap:8px; flex-wrap:wrap;">
          <span class="badge badge-green">Ready to import: ${p.validCount}</span>
          <span class="badge">Duplicates skipped: ${p.duplicatesSkipped}</span>
          <span class="badge badge-priority">Missing gender (Unknown): ${p.missingGender}</span>
          <span class="badge badge-red">Invalid phones skipped: ${p.invalidPhones}</span>
        </div>
        ${
          p.sampleValid.length
            ? `<div style="margin-top:8px; font-size:12px;">
                <strong>First ${p.sampleValid.length} valid rows:</strong><br/>
                ${p.sampleValid.map((r) => `${escapeHtml(r.name)} • ${r.phone} • ${r.gender} • ${escapeHtml(r.segment)}`).join('<br/>')}
               </div>`
            : ''
        }
      </div>
    `;
    $('commitImportBtn').classList.toggle('hidden', p.validCount === 0);
  } catch (err) {
    showToast(err.message);
  }
});

$('commitImportBtn').addEventListener('click', async () => {
  if (!lastImportPayload) return;
  const btn = $('commitImportBtn');
  btn.disabled = true;
  btn.textContent = 'Importing contacts...';
  try {
    const res = await adminApi('/api/admin/import/commit', {
      method: 'POST',
      body: JSON.stringify(lastImportPayload),
    });
    showToast(`Imported ${res.inserted} new contact(s).`);
    $('importPreviewBox').classList.remove('hidden');
    $('importPreviewBox').innerHTML = `
      <div class="history-box" style="border-left:4px solid #15803d; background:#f0fdf4;">
        <strong style="color:#15803d;">✓ Import Complete!</strong>
        <div style="margin-top:6px; font-size:13px;">
          Added <strong>${res.inserted}</strong> new contact(s) • Duplicates skipped: <strong>${res.duplicatesSkipped || 0}</strong>
        </div>
      </div>
    `;
    btn.classList.add('hidden');
    $('importText').value = '';
    $('importFile').value = '';
    lastImportPayload = null;
    await loadDashboard();
  } catch (err) {
    showToast(err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Commit Import';
  }
});

if (adminPin) {
  unlock(adminPin);
}

$('pauseSiteBtn').addEventListener('click', async () => {
  const nextPaused = !dashboard?.sitePaused;
  const msg = nextPaused
    ? 'Pause the Caller site immediately? Callers will be blocked until you resume.'
    : 'Resume the Caller site so callers can access it again?';
  if (!confirm(msg)) return;
  try {
    await adminApi('/api/admin/settings/site-paused', {
      method: 'POST',
      body: JSON.stringify({ paused: nextPaused }),
    });
    showToast(nextPaused ? 'Caller site paused.' : 'Caller site resumed.');
    await loadDashboard();
  } catch (err) {
    showToast(err.message);
  }
});

window.autoAssignCaller = async function (id, name) {
  const input = document.getElementById(`assignQty_${id}`);
  const raw = Number(input?.value);
  const count = Math.min(Math.max(Number.isFinite(raw) ? Math.floor(raw) : 10, 1), 100);
  if (input) input.value = String(count);
  try {
    const res = await adminApi(`/api/admin/callers/${id}/assign-auto`, {
      method: 'POST',
      body: JSON.stringify({ count }),
    });
    if (res.assignedCount === 0) {
      showToast(`No eligible contacts available for ${name}.`);
    } else {
      showToast(`Assigned ${res.assignedCount} contact(s) to ${name}.`);
    }
    await loadDashboard();
  } catch (err) {
    showToast(err.message);
  }
};

$('selectAllCallersChk').addEventListener('change', (e) => {
  document.querySelectorAll('.caller-chk').forEach((chk) => {
    chk.checked = e.target.checked;
  });
});

let distRules = [];

function renderDistRuleChips() {
  const wrap = $('distRuleChips');
  if (!wrap) return;
  if (!distRules.length) {
    wrap.innerHTML = '<span class="muted" style="font-size:11px;">No combo added — applies to all matching contacts (or current dropdown if selected).</span>';
    return;
  }
  wrap.innerHTML = distRules
    .map((r, i) => {
      const gLbl = r.gender === 'Male' ? 'Boys' : r.gender === 'Female' ? 'Girls' : 'All';
      const bLbl = r.batch === 'ALL' ? 'All Batches' : r.batch;
      return `<span class="badge badge-blue" style="display:inline-flex; align-items:center; gap:5px; padding:4px 8px;">${escapeHtml(bLbl)} · ${gLbl} <button style="border:none; background:none; color:#1d4ed8; font-weight:700; cursor:pointer; padding:0;" onclick="removeDistRule(${i})">×</button></span>`;
    })
    .join('');
}

window.removeDistRule = function (idx) {
  distRules.splice(idx, 1);
  renderDistRuleChips();
};

$('addDistRuleBtn').addEventListener('click', () => {
  const batch = $('ruleBatchSelect').value || 'ALL';
  const gender = $('ruleGenderSelect').value || 'All';
  if (batch === 'ALL' && gender === 'All') return showToast('Pick a Batch or Gender first.');
  if (!distRules.some((r) => r.batch === batch && r.gender === gender)) {
    distRules.push({ batch, gender });
  }
  $('ruleBatchSelect').value = 'ALL';
  $('ruleGenderSelect').value = 'All';
  renderDistRuleChips();
});
renderDistRuleChips();


$('rearrangeBtn').addEventListener('click', async () => {
  const callerIds = Array.from(document.querySelectorAll('.caller-chk:checked')).map((el) => Number(el.value));
  if (!callerIds.length) return showToast('Tick the present caller(s) below first.');
  if (!confirm(`Reclaim today's uncalled pending contacts back to their previous caller(s) among the ${callerIds.length} ticked caller(s)?`)) {
    return;
  }
  const btn = $('rearrangeBtn');
  btn.disabled = true;
  btn.textContent = 'Rearranging...';
  try {
    const res = await adminApi('/api/admin/callers/rearrange', {
      method: 'POST',
      body: JSON.stringify({ callerIds }),
    });
    if (!res.movedCount) {
      showToast('No pending contacts needed rearranging.');
    } else {
      const summary = (res.breakdown || []).map((b) => `${b.name} +${b.count}`).join(', ');
      showToast(`Rearranged ${res.movedCount} contact(s): ${summary}`);
    }
    await loadDashboard();
  } catch (err) {
    showToast(err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Rearrange Calls';
  }
});

$('distributeBtn').addEventListener('click', async () => {
  const callerIds = [...document.querySelectorAll('.caller-chk:checked')].map((c) => Number(c.value));
  if (!callerIds.length) return showToast('Tick at least one active caller first.');
  const outcomes = [...document.querySelectorAll('.dist-outcome-chk:checked')].map((c) => c.value);
  if (!outcomes.length) return showToast('Tick at least one outcome category first.');

  const effectiveRules = [...distRules];
  if (!effectiveRules.length) {
    const b = $('ruleBatchSelect').value || 'ALL';
    const g = $('ruleGenderSelect').value || 'All';
    if (b !== 'ALL' || g !== 'All') effectiveRules.push({ batch: b, gender: g });
  }

  const ruleText = effectiveRules.length
    ? effectiveRules.map((r) => `${r.batch} (${r.gender === 'Male' ? 'Boys' : r.gender === 'Female' ? 'Girls' : 'All'})`).join(' + ')
    : 'All Batches & Genders';

  if (!confirm(`Distribute [${outcomes.join(', ')}] for [${ruleText}] evenly across ${callerIds.length} caller(s)?`)) {
    return;
  }
  const btn = $('distributeBtn');
  btn.disabled = true;
  btn.textContent = 'Distributing...';
  try {
    const res = await adminApi('/api/admin/callers/distribute', {
      method: 'POST',
      body: JSON.stringify({ callerIds, outcomes, rules: effectiveRules }),
    });
    const parts = (res.breakdown || []).map((b) => `${escapeHtml(b.name)}: <strong>${b.count}</strong>`).join(' • ');
    $('distributeResultBox').classList.remove('hidden');
    $('distributeResultBox').innerHTML = `
      <div class="history-box" style="border-left:4px solid #15803d; background:#f0fdf4;">
        <strong style="color:#15803d;">✓ Distributed ${res.totalAssigned} contact(s)</strong>
        <div style="margin-top:4px; font-size:13px;">${parts}</div>
      </div>
    `;
    showToast(`Distributed ${res.totalAssigned} contact(s).`);
    $('selectAllCallersChk').checked = false;
    await loadDashboard();
  } catch (err) {
    showToast(err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Distribute Evenly';
  }
});

$('closeAdminEditModal').addEventListener('click', () => {
  $('adminEditModalBackdrop').classList.add('hidden');
  activeAdminEditContactId = null;
});

$('saveAdminEditBtn').addEventListener('click', async () => {
  if (!activeAdminEditContactId) return;
  const name = $('adminEditName').value.trim();
  if (!name) return showToast('Name cannot be empty.');
  try {
    await fetch(`/api/contacts/${activeAdminEditContactId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name,
        gender: $('adminEditGender').value,
        segment: $('adminEditSegment').value.trim() || 'General',
        batch: $('adminEditBatch').value,
        isPriority: $('adminEditPriority').checked,
      }),
    });
    $('adminEditModalBackdrop').classList.add('hidden');
    activeAdminEditContactId = null;
    showToast('Contact updated.');
    await loadDashboard();
  } catch (err) {
    showToast(err.message);
  }
});

$('bulkBatchBtn').addEventListener('click', async () => {
  const val = $('bulkBatchSelect').value;
  if (!val) return showToast('Pick a batch first.');
  const ids = getSelectedIds();
  if (!ids.length) return showToast('Select at least one contact first.');
  const batch = val === '__CLEAR__' ? '' : val;
  try {
    await adminApi('/api/admin/contacts/bulk', {
      method: 'POST',
      body: JSON.stringify({ contactIds: ids, action: 'set_batch', batch }),
    });
    selectedContactIds.clear();
    viewingSelectedOnly = false;
    closeBulkSubs();
    updateStickyBulkBar();
    showToast(batch ? `Tagged ${ids.length} contact(s) as ${batch}.` : `Cleared batch on ${ids.length} contact(s).`);
    $('bulkBatchSelect').value = '';
    await loadDashboard();
  } catch (err) {
    showToast(err.message);
  }
});

$('addPrioItemBtn').addEventListener('click', () => {
  const val = $('prioAddSelect').value;
  if (!val) return showToast('Select a batch or segment first.');
  if (priorityDraft.includes(val)) return showToast(`${val} is already in the priority list.`);
  priorityDraft.push(val);
  $('prioAddSelect').value = '';
  renderPriorityChips();
});

$('savePriorityOrderBtn').addEventListener('click', async () => {
  const pendingVal = $('prioAddSelect').value;
  if (pendingVal && !priorityDraft.includes(pendingVal)) {
    priorityDraft.push(pendingVal);
    $('prioAddSelect').value = '';
  }
  try {
    await adminApi('/api/admin/settings/priority-order', {
      method: 'POST',
      body: JSON.stringify({ priorityOrder: priorityDraft }),
    });
    showToast('Priority order saved.');
    await loadDashboard();
  } catch (err) {
    showToast(err.message);
  }
});

$('clearPriorityOrderBtn').addEventListener('click', async () => {
  priorityDraft = [];
  renderPriorityChips();
  try {
    await adminApi('/api/admin/settings/priority-order', {
      method: 'POST',
      body: JSON.stringify({ priorityOrder: [] }),
    });
    showToast('Priority order cleared.');
    await loadDashboard();
  } catch (err) {
    showToast(err.message);
  }
});


window.renameEvent = async function (id, currentName) {
  const next = prompt('Rename event:', currentName);
  if (next === null || !next.trim() || next.trim() === currentName) return;
  try {
    await adminApi(`/api/admin/events/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ name: next.trim() }),
    });
    showToast(`Event renamed to "${next.trim()}".`);
    await loadDashboard();
  } catch (err) {
    showToast(err.message);
  }
};


// --- Admin Note Expand + Response Override / Disregard Modal (v1.3.3) ---
window.toggleAdminNote = function (id, btn) {
  const el = document.getElementById(`adminNote_${id}`);
  if (!el) return;
  const expanded = el.classList.toggle('expanded');
  if (btn) btn.textContent = expanded ? 'Show less' : 'Read more';
};

let activeAdminLogContactId = null;

window.openAdminLogModal = function (id) {
  const c = (dashboard?.contacts || []).find((x) => x.id === id);
  if (!c) return;
  activeAdminLogContactId = id;
  $('adminLogTitle').textContent = `Manage Response: ${c.name}`;
  $('adminLogSub').textContent = `${c.phone} • Current: ${c.event_outcome || 'Not Called'}`;

  const histParts = [];
  if (c.event_note) histParts.push(`Latest Note: ${c.event_note}`);
  if (c.imported_history && c.imported_history !== c.event_note) histParts.push(`History: ${c.imported_history}`);
  if (histParts.length) {
    $('adminLogHistoryBox').textContent = histParts.join('\n');
    $('adminLogHistoryBox').classList.remove('hidden');
  } else {
    $('adminLogHistoryBox').classList.add('hidden');
  }

  const validOpts = ['Confirmed', 'Maybe', 'Busy/Outstation', 'No Answer'];
  $('adminLogOutcome').value = validOpts.includes(c.event_outcome) ? c.event_outcome : 'No Answer';
  $('adminLogInt').checked = Boolean(c.event_interested);
  $('adminLogNotInt').checked = Boolean(c.event_not_interested || c.event_outcome === 'Not Interested');
  $('adminLogRemove').checked = Boolean(c.event_remove_group);
  $('adminLogNote').value = c.event_note || '';
  $('disregardAdminLogBtn').disabled = !c.event_outcome;
  $('adminLogModalBackdrop').classList.remove('hidden');
};

$('closeAdminLogModal').addEventListener('click', () => {
  $('adminLogModalBackdrop').classList.add('hidden');
  activeAdminLogContactId = null;
});

$('adminLogInt').addEventListener('change', (e) => {
  if (e.target.checked) {
    $('adminLogNotInt').checked = false;
    $('adminLogRemove').checked = false;
  }
});

$('adminLogNotInt').addEventListener('change', (e) => {
  if (e.target.checked) $('adminLogInt').checked = false;
});

$('adminLogRemove').addEventListener('change', (e) => {
  if (e.target.checked) {
    $('adminLogNotInt').checked = true;
    $('adminLogInt').checked = false;
  }
});

$('saveAdminLogBtn').addEventListener('click', async () => {
  if (!activeAdminLogContactId) return;
  const eventId = $('filterEvent').value || dashboard?.selectedEvent?.id || '';
  try {
    await adminApi(`/api/admin/contacts/${activeAdminLogContactId}/override-log`, {
      method: 'POST',
      body: JSON.stringify({
        eventId: eventId ? Number(eventId) : undefined,
        outcome: $('adminLogOutcome').value,
        isInterested: $('adminLogInt').checked,
        notInterested: $('adminLogNotInt').checked,
        removeFromGroup: $('adminLogRemove').checked,
        note: $('adminLogNote').value,
      }),
    });
    $('adminLogModalBackdrop').classList.add('hidden');
    activeAdminLogContactId = null;
    showToast('Response updated by Admin.');
    await loadDashboard();
  } catch (err) {
    showToast(err.message);
  }
});

$('disregardAdminLogBtn').addEventListener('click', async () => {
  if (!activeAdminLogContactId) return;
  if (!confirm('Disregard (delete) the latest response for this contact in the selected event?')) return;
  const eventId = $('filterEvent').value || dashboard?.selectedEvent?.id || '';
  const qs = eventId ? `?eventId=${encodeURIComponent(eventId)}` : '';
  try {
    await adminApi(`/api/admin/contacts/${activeAdminLogContactId}/latest-log${qs}`, {
      method: 'DELETE',
    });
    $('adminLogModalBackdrop').classList.add('hidden');
    activeAdminLogContactId = null;
    showToast('Latest response disregarded.');
    await loadDashboard();
  } catch (err) {
    showToast(err.message);
  }
});
