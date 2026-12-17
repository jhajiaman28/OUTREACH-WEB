const STORAGE_KEY = 'outreach_caller_id';

let callers = [];
let activeCallerId = null;
let queueData = { todayCalls: [], doneToday: [], callbacks: [], teamToday: [], completedTodayCount: 0 };
let lookupResults = [];
let activeTab = 'pending';
let loggingContact = null;
let editingContact = null;
let transferringContact = null;
let selectedOutcome = '';

const $ = (id) => document.getElementById(id);

function showToast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => t.classList.add('hidden'), 2600);
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatIST(iso) {
  if (!iso) return '';
  return new Date(iso).toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
}

async function api(url, opts = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 503 && data.paused) {
    $('pickerSection').classList.add('hidden');
    $('workspaceSection').classList.add('hidden');
    $('pausedSection').classList.remove('hidden');
    $('eventBadge').textContent = 'Paused';
    throw new Error(data.error || 'Calling is paused.');
  }
  if (!res.ok) throw new Error(data.error || 'Request failed');
  return data;
}

function findContactById(id) {
  const pool = [
    ...queueData.todayCalls,
    ...queueData.doneToday,
    ...queueData.callbacks,
    ...lookupResults,
  ];
  return pool.find((x) => x.id === Number(id)) || null;
}

async function init() {
  try {
    const boot = await api('/api/bootstrap');
    $('eventBadge').textContent = boot.activeEvent?.name || 'Active Event';
    callers = boot.callers || [];

    const sel = $('callerSelect');
    sel.innerHTML = callers.length
      ? callers.map((c) => `<option value="${c.id}">${escapeHtml(c.name)} (${c.gender})</option>`).join('')
      : '<option value="">No active callers — add in /admin</option>';

    const savedId = Number(localStorage.getItem(STORAGE_KEY));
    const found = callers.find((c) => c.id === savedId);
    if (found) {
      selectCaller(found.id);
    } else {
      $('pickerSection').classList.remove('hidden');
    }
  } catch (err) {
    showToast(err.message);
  }
}

async function selectCaller(id) {
  const caller = callers.find((c) => c.id === Number(id));
  if (!caller) return;
  activeCallerId = caller.id;
  localStorage.setItem(STORAGE_KEY, String(caller.id));

  $('callerNameLabel').textContent = caller.name;
  $('callerPill').classList.remove('hidden');
  $('pickerSection').classList.add('hidden');
  $('workspaceSection').classList.remove('hidden');
  await loadQueue();
}

async function loadQueue() {
  if (!activeCallerId) return;
  if (!$('cardsList').innerHTML.trim()) {
    $('cardsList').innerHTML = '<div class="card center-box muted">Loading contacts...</div>';
  }
  try {
    queueData = await api(`/api/caller/${activeCallerId}/queue`);
    $('eventBadge').textContent = queueData.activeEvent?.name || 'Active Event';
    $('pendingCount').textContent = queueData.todayCalls.length;
    $('doneCount').textContent = queueData.doneToday.length;
    $('cbCount').textContent = queueData.callbacks.length;
    $('teamCount').textContent = queueData.teamToday.length;

    if (queueData.callbacks.length > 0) {
      $('tabCallbacks').classList.remove('hidden');
    } else {
      $('tabCallbacks').classList.add('hidden');
      if (activeTab === 'callbacks') activeTab = 'pending';
    }

    // Populate Team caller filter
    const teamCallers = [...new Set(queueData.teamToday.map((t) => t.caller_name))].sort();
    const prevFilter = $('teamCallerFilter').value || 'ALL';
    $('teamCallerFilter').innerHTML =
      `<option value="ALL">All Callers (${queueData.teamToday.length})</option>` +
      teamCallers.map((name) => `<option value="${escapeHtml(name)}">${escapeHtml(name)}</option>`).join('');
    $('teamCallerFilter').value = teamCallers.includes(prevFilter) ? prevFilter : 'ALL';

    $('returnRemainingBtn').classList.toggle('hidden', activeTab !== 'pending' || queueData.todayCalls.length === 0);
    renderTabs();
    renderCards();
  } catch (err) {
    showToast(err.message);
  }
}

function renderTabs() {
  $('tabPending').classList.toggle('active', activeTab === 'pending');
  $('tabDone').classList.toggle('active', activeTab === 'done');
  $('tabCallbacks').classList.toggle('active', activeTab === 'callbacks');
  $('tabTeam').classList.toggle('active', activeTab === 'team');
  $('pullRow').classList.toggle('hidden', activeTab !== 'pending');
  $('teamFilterWrap').classList.toggle('hidden', activeTab !== 'team');
  $('returnRemainingBtn').classList.toggle('hidden', activeTab !== 'pending' || queueData.todayCalls.length === 0);
}

function formatCounts(counts) {
  const entries = Object.entries(counts || {}).filter(([, v]) => v > 0);
  if (!entries.length) return '';
  return entries.map(([k, v]) => `${v}× ${k}`).join(' • ');
}

function segmentBadgeHtml(seg, batch) {
  const s = String(seg || 'General').trim();
  const b = String(batch || '').trim();
  const isGsvm = s.toLowerCase() === 'gsvm';
  const label = b ? `${s} · ${b}` : s;
  return `<span class="badge ${isGsvm ? 'badge-gsvm' : ''}">${escapeHtml(label)}</span>`;
}

function renderContactCard(c, { isDoneCard = false, isLookup = false } = {}) {
  const countsStr = formatCounts(c.historyCounts);
  const last = c.lastCall;
  const lastLine = last
    ? `<strong>${isDoneCard ? 'Your Log' : `Last (${escapeHtml(last.event_name || 'Prev')})`}:</strong> ${escapeHtml(last.outcome)}${last.is_interested ? ' • Interested' : ''}${last.not_interested && last.outcome !== 'Not Interested' ? ' • Not Interested' : ''}${last.remove_from_group ? ' • Remove from group' : ''}`
    : c.imported_history
      ? `<strong>Previous History:</strong>`
      : `<span class="muted">No previous calls yet</span>`;
  const rawNote = last ? last.note : c.imported_history;
  const hasHistory = (c.fullHistory && c.fullHistory.length > 0) || Boolean(c.imported_history);
  const cbBadge = c.pendingCallback
    ? `<span class="badge badge-red">Call back${c.pendingCallback.callback_time ? ` at ${escapeHtml(c.pendingCallback.callback_time)}` : ' today'}</span>`
    : '';
  const doneBorder = isDoneCard ? 'style="border-left:4px solid #15803d;"' : '';
  const ctxMode = isDoneCard ? 'done' : isLookup ? 'lookup' : activeTab;

  return `
    <div class="card" ${doneBorder}>
      <div class="contact-header">
        <div style="min-width:0;">
          <div class="contact-name">${escapeHtml(c.name)}</div>
          <div class="contact-phone">+91 ${escapeHtml(c.phone)}</div>
        </div>
        <div class="card-head-right">
          ${isDoneCard ? '<span class="badge badge-green">✓ Done</span>' : ''}
          ${c.is_priority ? '<span class="badge badge-priority">★ Priority</span>' : ''}
          <button class="icon-menu-btn" aria-label="More options" onclick="openCardMenu(${c.id}, '${ctxMode}')">⋯</button>
        </div>
      </div>
      <div class="badges-row">
        ${segmentBadgeHtml(c.segment, c.batch)}
        <span class="badge">${escapeHtml(c.gender)}</span>
        ${isLookup && c.last_caller_name ? `<span class="badge badge-blue">Last: ${escapeHtml(c.last_caller_name)}</span>` : ''}
        ${cbBadge}
      </div>
      <div class="history-box">
        <div>${lastLine}</div>
        ${
          rawNote
            ? `<div class="note-preview" id="note_${c.id}_${isLookup ? 'l' : 'q'}">${escapeHtml(rawNote)}</div>
               ${rawNote.length > 90 ? `<button class="link-btn" style="font-size:12px;" onclick="toggleNote('${c.id}_${isLookup ? 'l' : 'q'}', this)">Read more</button>` : ''}`
            : ''
        }
        <div class="history-footer">
          <span>${escapeHtml(countsStr)}</span>
          ${hasHistory ? `<button class="link-btn" style="font-size:12px;" onclick="openHistory(${c.id})">View all</button>` : ''}
        </div>
      </div>
      <div class="actions-row">
        <a class="btn btn-call" href="tel:+91${encodeURIComponent(c.phone)}">Call</a>
        <a class="btn btn-whatsapp" href="https://wa.me/91${encodeURIComponent(c.phone)}" target="_blank" rel="noopener">WhatsApp</a>
        <button class="btn ${isDoneCard ? 'btn-outline-blue' : 'btn-ink'}" onclick="openLogModal(${c.id})">${isDoneCard ? 'Update Response' : 'Response'}</button>
      </div>
    </div>
  `;
}

function renderTeamCards() {
  const selectedCaller = $('teamCallerFilter').value || 'ALL';
  const ts = queueData.teamSummary || { doneToday: 0, pendingToday: 0, openCallbacks: 0, perCaller: [] };
  const rows = (queueData.teamToday || []).filter(
    (t) => selectedCaller === 'ALL' || t.caller_name === selectedCaller
  );

  let doneCount = ts.doneToday;
  let pendCount = ts.pendingToday;
  let cbCount = ts.openCallbacks;
  if (selectedCaller !== 'ALL') {
    const match = (ts.perCaller || []).find((p) => p.name === selectedCaller);
    doneCount = match ? match.done : rows.filter((r) => r.status === 'Done').length;
    pendCount = match ? match.pending : rows.filter((r) => r.status === 'Pending').length;
    cbCount = match ? match.callbacks : 0;
  }

  const chipsHtml =
    selectedCaller === 'ALL' && (ts.perCaller || []).length
      ? `<div class="team-caller-chips">${ts.perCaller
          .map(
            (p) =>
              `<span class="team-caller-chip"><strong>${escapeHtml(p.name)}</strong>: ${p.done}✓ · ${p.pending}⏳${p.callbacks ? ` · ${p.callbacks}📞` : ''}</span>`
          )
          .join('')}</div>`
      : '';

  const summaryHtml = `
    <div class="team-summary-card">
      <div class="team-kpi-row">
        <div class="team-kpi kpi-done">
          <div class="team-kpi-num">${doneCount}</div>
          <div class="team-kpi-lbl">Done Today</div>
        </div>
        <div class="team-kpi kpi-pend">
          <div class="team-kpi-num">${pendCount}</div>
          <div class="team-kpi-lbl">Pending</div>
        </div>
        <div class="team-kpi kpi-cb">
          <div class="team-kpi-num">${cbCount}</div>
          <div class="team-kpi-lbl">Callbacks</div>
        </div>
      </div>
      ${chipsHtml}
    </div>
  `;

  if (!rows.length) {
    return summaryHtml + '<div class="card center-box muted">No team calls recorded today yet.</div>';
  }

  const cardsHtml = rows
    .map((t) => {
      const isDone = t.status === 'Done';
      const canPull = !isDone && Number(t.caller_id) !== Number(activeCallerId);
      const safeName = escapeHtml(t.name).replace(/'/g, "\'");
      const safeHolder = escapeHtml(t.caller_name).replace(/'/g, "\'");
      return `
        <div class="card" style="${isDone ? 'border-left:4px solid #15803d;' : ''}">
          <div class="contact-header">
            <div>
              <div class="contact-name">${escapeHtml(t.name)}</div>
              <div class="contact-phone">+91 ${escapeHtml(t.phone)}</div>
            </div>
            <div style="display:flex; align-items:center; gap:6px;">
              ${canPull ? `<button class="btn btn-sm btn-outline-blue" onclick="takeSpecificContact(${t.contact_id}, '${safeName}', '${safeHolder}')">Pull</button>` : ''}
              <span class="badge ${isDone ? 'badge-green' : 'badge-priority'}">${isDone ? '✓ Done' : '⏳ Pending'}</span>
            </div>
          </div>
          <div class="badges-row">
            <span class="badge badge-blue">${escapeHtml(t.caller_name)}</span>
            ${segmentBadgeHtml(t.segment, t.batch)}
            ${t.outcome ? `<span class="badge">${escapeHtml(t.outcome)}</span>` : ''}
            ${t.is_interested ? '<span class="badge badge-green">Interested</span>' : ''}
            ${t.not_interested && t.outcome !== 'Not Interested' ? '<span class="badge badge-muted-red">Not Interested</span>' : ''}
            ${t.remove_from_group ? '<span class="badge badge-red">Remove from group</span>' : ''}
          </div>
          ${t.note ? `<div class="history-box" style="margin-bottom:0;">${escapeHtml(t.note)}</div>` : ''}
        </div>
      `;
    })
    .join('');

  return summaryHtml + cardsHtml;
}

function renderCards() {
  const wrap = $('cardsList');
  if (activeTab === 'team') {
    wrap.innerHTML = renderTeamCards();
    return;
  }

  const list =
    activeTab === 'done'
      ? queueData.doneToday
      : activeTab === 'callbacks'
        ? queueData.callbacks
        : queueData.todayCalls;

  if (!list.length) {
    const emptyMsg =
      activeTab === 'done'
        ? 'No calls logged by you today yet.'
        : activeTab === 'callbacks'
          ? 'No pending callbacks.'
          : 'Tap <strong>+ Take 5 Contacts</strong> above when you are ready to call.';
    wrap.innerHTML = `<div class="card center-box muted">${emptyMsg}</div>`;
    return;
  }

  wrap.innerHTML = list
    .map((c) => renderContactCard(c, { isDoneCard: activeTab === 'done' }))
    .join('');
}

window.toggleNote = function (key, btn) {
  const el = document.getElementById(`note_${key}`);
  if (!el) return;
  const expanded = el.classList.toggle('expanded');
  btn.textContent = expanded ? 'Show less' : 'Read more';
};

window.openHistory = function (contactId) {
  const c = findContactById(contactId);
  if (!c) return;
  $('historyModalTitle').textContent = `${c.name} — History`;
  const parts = [];
  for (const h of c.fullHistory || []) {
    parts.push(`
      <div class="card" style="padding:10px; margin-bottom:8px;">
        <div style="display:flex; justify-content:space-between; gap:6px; font-size:13px;">
          <strong>${escapeHtml(h.outcome)}</strong>
          <span class="muted">${escapeHtml(formatIST(h.created_at))}</span>
        </div>
        <div class="muted" style="font-size:12px;">${escapeHtml(h.event_name || '')} • ${escapeHtml(h.caller_name || '')}${h.is_interested ? ' • Interested' : ''}${h.remove_from_group ? ' • Remove from group' : ''}</div>
        ${h.note ? `<div style="margin-top:4px; font-size:13px;">${escapeHtml(h.note)}</div>` : ''}
      </div>
    `);
  }
  if (c.imported_history) {
    parts.push(`
      <div class="card" style="padding:10px; background:#f9fafb;">
        <div style="font-size:12px; font-weight:700; color:#6b7280;">Imported Previous History</div>
        <div style="margin-top:4px; font-size:13px;">${escapeHtml(c.imported_history)}</div>
      </div>
    `);
  }
  $('historyModalBody').innerHTML = parts.join('') || '<p class="muted">No history found.</p>';
  $('historyModalBackdrop').classList.remove('hidden');
};

window.openEditModal = function (contactId) {
  const c = findContactById(contactId);
  if (!c) return;
  editingContact = c;
  $('editContactNameInput').value = c.name;
  $('editContactGenderInput').value = c.gender || 'Unknown';
  $('editModalBackdrop').classList.remove('hidden');
};

window.openLogModal = function (contactId) {
  const c = findContactById(contactId);
  if (!c) return;
  loggingContact = c;
  selectedOutcome = '';
  $('logContactName').textContent = c.name;
  $('logContactPhone').textContent = `+91 ${c.phone}`;
  document.querySelectorAll('.outcome-btn').forEach((b) => b.classList.remove('selected'));
  $('chkInterested').checked = false;
  $('chkNotInterested').checked = false;
  $('chkRemoveGroup').checked = false;
  $('chkCallback').checked = false;
  $('callbackTimeWrap').classList.add('hidden');
  $('callbackTimeInput').value = '';
  $('logNoteInput').value = '';
  $('logModalBackdrop').classList.remove('hidden');
};

// Mutual exclusivity: Interested vs Not Interested & Remove from group (can pair with No Answer, Busy, etc.)
$('chkInterested').addEventListener('change', (e) => {
  if (e.target.checked) {
    $('chkNotInterested').checked = false;
    $('chkRemoveGroup').checked = false;
  }
});
$('chkNotInterested').addEventListener('change', (e) => {
  if (e.target.checked) {
    $('chkInterested').checked = false;
    $('chkCallback').checked = false;
    $('callbackTimeWrap').classList.add('hidden');
  } else {
    $('chkRemoveGroup').checked = false;
  }
});
$('chkRemoveGroup').addEventListener('change', (e) => {
  if (e.target.checked) {
    $('chkInterested').checked = false;
    $('chkNotInterested').checked = true;
    $('chkCallback').checked = false;
    $('callbackTimeWrap').classList.add('hidden');
  }
});

// Instant phone / name lookup
let lookupTimer = null;
$('quickLookupInput').addEventListener('input', (e) => {
  const q = e.target.value.trim();
  $('clearLookupBtn').classList.toggle('hidden', !q);
  clearTimeout(lookupTimer);
  if (q.length < 3) {
    lookupResults = [];
    $('lookupResultsBox').classList.add('hidden');
    $('lookupResultsBox').innerHTML = '';
    return;
  }
  lookupTimer = setTimeout(async () => {
    try {
      const data = await api(`/api/lookup?q=${encodeURIComponent(q)}`);
      lookupResults = data.results || [];
      $('lookupResultsBox').classList.remove('hidden');
      $('lookupResultsBox').innerHTML = lookupResults.length
        ? `<div class="muted" style="margin-bottom:6px; font-weight:600;">Lookup Matches (${lookupResults.length})</div>` +
          lookupResults.map((c) => renderContactCard(c, { isLookup: true })).join('')
        : '<div class="card muted">No contact found matching that number or name.</div>';
    } catch (err) {
      showToast(err.message);
    }
  }, 250);
});

$('clearLookupBtn').addEventListener('click', () => {
  $('quickLookupInput').value = '';
  $('clearLookupBtn').classList.add('hidden');
  lookupResults = [];
  $('lookupResultsBox').classList.add('hidden');
  $('lookupResultsBox').innerHTML = '';
});

$('confirmCallerBtn').addEventListener('click', () => {
  const val = $('callerSelect').value;
  if (!val) return showToast('Please select a caller first.');
  selectCaller(val);
});

$('switchCallerBtn').addEventListener('click', () => {
  $('workspaceSection').classList.add('hidden');
  $('pickerSection').classList.remove('hidden');
});

$('tabPending').addEventListener('click', () => { activeTab = 'pending'; renderTabs(); renderCards(); });
$('tabDone').addEventListener('click', () => { activeTab = 'done'; renderTabs(); renderCards(); });
$('tabCallbacks').addEventListener('click', () => { activeTab = 'callbacks'; renderTabs(); renderCards(); });
$('tabTeam').addEventListener('click', () => { activeTab = 'team'; renderTabs(); renderCards(); });
$('teamCallerFilter').addEventListener('change', renderCards);

$('pullBtn').addEventListener('click', async () => {
  if (!activeCallerId) return;
  const rawCount = Number($('pullCountInput').value);
  const count = Math.min(Math.max(Number.isFinite(rawCount) ? Math.floor(rawCount) : 5, 1), 20);
  $('pullCountInput').value = String(count);
  if (!confirm(`Take ${count} new contact${count > 1 ? 's' : ''} into your Pending queue?`)) return;
  const btn = $('pullBtn');
  btn.disabled = true;
  btn.textContent = `Pulling ${count}...`;
  try {
    const res = await api(`/api/caller/${activeCallerId}/pull`, {
      method: 'POST',
      body: JSON.stringify({ count }),
    });
    if (res.pulledCount === 0) {
      showToast('No more eligible contacts available right now.');
    } else {
      showToast(`Added ${res.pulledCount} contact${res.pulledCount > 1 ? 's' : ''}.`);
    }
    activeTab = 'pending';
    await loadQueue();
  } catch (err) {
    showToast(err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = '+ Take Contacts';
  }
});

window.returnSingleContact = async function (contactId, name) {
  if (!confirm(`Return "${name}" back to the unassigned pool?`)) return;
  try {
    const res = await api(`/api/caller/${activeCallerId}/release`, {
      method: 'POST',
      body: JSON.stringify({ contactId }),
    });
    if (res.releasedCount > 0) showToast(`Returned ${name} to the pool.`);
    await loadQueue();
  } catch (err) {
    showToast(err.message);
  }
};

$('returnRemainingBtn').addEventListener('click', async () => {
  const total = queueData.todayCalls.length;
  const raw = prompt(
    `How many latest pending calls do you want to return? (1 to ${total}, leave ${total} for all):`,
    String(total)
  );
  if (raw === null) return;
  const count = Math.min(Math.max(Math.floor(Number(raw)) || total, 1), total);
  try {
    const res = await api(`/api/caller/${activeCallerId}/release`, {
      method: 'POST',
      body: JSON.stringify({ count }),
    });
    showToast(`Returned ${res.releasedCount} latest contact(s) to the pool.`);
    await loadQueue();
  } catch (err) {
    showToast(err.message);
  }
});

document.querySelectorAll('.outcome-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    selectedOutcome = btn.dataset.outcome;
    document.querySelectorAll('.outcome-btn').forEach((b) => b.classList.remove('selected'));
    btn.classList.add('selected');
  });
});

$('chkCallback').addEventListener('change', (e) => {
  if (e.target.checked) $('chkRemoveGroup').checked = false;
  $('callbackTimeWrap').classList.toggle('hidden', !e.target.checked);
});

$('closeLogModal').addEventListener('click', () => $('logModalBackdrop').classList.add('hidden'));
$('closeEditModal').addEventListener('click', () => $('editModalBackdrop').classList.add('hidden'));
$('closeHistoryModal').addEventListener('click', () => $('historyModalBackdrop').classList.add('hidden'));
$('closeTransferModal').addEventListener('click', () => $('transferModalBackdrop').classList.add('hidden'));

window.openTransferModal = function (contactId) {
  const c = findContactById(contactId);
  if (!c) return;
  transferringContact = c;
  const cSeg = String(c.segment || 'General').trim().toLowerCase();
  const eligible = callers.filter((ca) => {
    if (ca.id === activeCallerId) return false;
    const segs = (ca.segments || ['General']).map((s) => String(s).trim().toLowerCase());
    return segs.includes('any') || segs.includes('all') || segs.includes('*') || segs.includes(cSeg);
  });
  $('transferModalTitle').textContent = `Transfer: ${c.name}`;
  const sel = $('transferCallerSelect');
  if (!eligible.length) {
    sel.innerHTML = '<option value="">No eligible callers available</option>';
  } else {
    sel.innerHTML = eligible
      .map((ca) => `<option value="${ca.id}">${escapeHtml(ca.name)} (${ca.gender})</option>`)
      .join('');
  }
  $('transferModalBackdrop').classList.remove('hidden');
};

$('confirmTransferBtn').addEventListener('click', async () => {
  if (!transferringContact) return;
  const targetCallerId = Number($('transferCallerSelect').value);
  if (!targetCallerId) return showToast('Select an eligible caller.');
  const btn = $('confirmTransferBtn');
  btn.disabled = true;
  try {
    const res = await api(`/api/caller/${activeCallerId}/transfer`, {
      method: 'POST',
      body: JSON.stringify({ contactId: transferringContact.id, targetCallerId }),
    });
    $('transferModalBackdrop').classList.add('hidden');
    showToast(`Transferred ${transferringContact.name} to ${res.targetName}.`);
    transferringContact = null;
    await loadQueue();
  } catch (err) {
    showToast(err.message);
  } finally {
    btn.disabled = false;
  }
});

$('saveEditContactBtn').addEventListener('click', async () => {
  if (!editingContact) return;
  const name = $('editContactNameInput').value.trim();
  const gender = $('editContactGenderInput').value;
  if (!name) return showToast('Name cannot be empty.');
  try {
    await api(`/api/contacts/${editingContact.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ name, gender }),
    });
    $('editModalBackdrop').classList.add('hidden');
    showToast('Contact updated.');
    await loadQueue();
    if ($('quickLookupInput').value.trim().length >= 3) {
      $('quickLookupInput').dispatchEvent(new Event('input'));
    }
  } catch (err) {
    showToast(err.message);
  }
});

$('saveLogBtn').addEventListener('click', async () => {
  if (!loggingContact) return;
  if (!selectedOutcome) return showToast('Please tap a call outcome first.');
  const btn = $('saveLogBtn');
  btn.disabled = true;
  try {
    const cbChecked = $('chkCallback').checked;
    const cbTime = cbChecked ? ($('callbackTimeInput').value || 'Later Today') : null;
    await api(`/api/caller/${activeCallerId}/log`, {
      method: 'POST',
      body: JSON.stringify({
        contactId: loggingContact.id,
        outcome: selectedOutcome,
        isInterested: $('chkInterested').checked,
        notInterested: $('chkNotInterested').checked,
        removeFromGroup: $('chkRemoveGroup').checked,
        callbackTime: cbTime,
        note: $('logNoteInput').value,
      }),
    });
    $('logModalBackdrop').classList.add('hidden');
    showToast('Call logged.');
    await loadQueue();
    if ($('quickLookupInput').value.trim().length >= 3) {
      $('quickLookupInput').dispatchEvent(new Event('input'));
    }
  } catch (err) {
    showToast(err.message);
  } finally {
    btn.disabled = false;
  }
});

init();

$('closeCardMenu').addEventListener('click', () => $('cardMenuBackdrop').classList.add('hidden'));

window.openCardMenu = function (contactId, mode) {
  const c = findContactById(contactId);
  if (!c) return;
  $('cardMenuTitle').textContent = c.name;
  const safeName = escapeHtml(c.name).replace(/'/g, "\\'");
  const items = [];
  items.push(`<button class="action-sheet-btn" onclick="closeMenuAnd(() => openEditModal(${c.id}))">Edit Name / Gender</button>`);
  if (mode === 'pending') {
    items.push(`<button class="action-sheet-btn" onclick="closeMenuAnd(() => openTransferModal(${c.id}))">Transfer to Another Caller</button>`);
    items.push(`<button class="action-sheet-btn danger" onclick="closeMenuAnd(() => returnSingleContact(${c.id}, '${safeName}'))">Return to Unassigned Pool</button>`);
  }
  if (mode === 'done') {
    items.push(`<button class="action-sheet-btn danger" onclick="closeMenuAnd(() => undoMyResponse(${c.id}, '${safeName}'))">Undo My Response (Move back to Pending)</button>`);
  }
  if (mode === 'lookup') {
    items.push(`<button class="action-sheet-btn" onclick="closeMenuAnd(() => takeSpecificContact(${c.id}, '${safeName}'))">Pull into My Pending</button>`);
  }
  $('cardMenuBody').innerHTML = items.join('');
  $('cardMenuBackdrop').classList.remove('hidden');
};

window.closeMenuAnd = function (fn) {
  $('cardMenuBackdrop').classList.add('hidden');
  fn();
};

window.undoMyResponse = async function (contactId, name) {
  if (!confirm(`Remove your response for "${name}" and move them back to your Pending tab?`)) return;
  try {
    await api(`/api/caller/${activeCallerId}/undo-log`, {
      method: 'POST',
      body: JSON.stringify({ contactId }),
    });
    showToast(`Response removed. ${name} moved back to Pending.`);
    await loadQueue();
  } catch (err) {
    showToast(err.message);
  }
};

window.takeSpecificContact = async function (contactId, name, currentHolder) {
  const msg = currentHolder
    ? `Pull "${name}" from ${currentHolder} into your Pending queue?`
    : `Pull "${name}" into your Pending queue?`;
  if (!confirm(msg)) return;
  try {
    const res = await api(`/api/caller/${activeCallerId}/take-specific`, {
      method: 'POST',
      body: JSON.stringify({ contactId }),
    });
    if (res.alreadyYours) {
      showToast(`${name} is already in your Pending queue.`);
    } else if (res.pulledFrom) {
      showToast(`Pulled ${name} from ${res.pulledFrom} into your Pending queue.`);
    } else {
      showToast(`Added ${name} to your Pending queue.`);
    }
    activeTab = 'pending';
    await loadQueue();
  } catch (err) {
    showToast(err.message);
  }
};
