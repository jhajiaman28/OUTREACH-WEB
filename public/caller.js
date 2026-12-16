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

    $('returnFooter').classList.toggle('hidden', activeTab !== 'pending' || queueData.todayCalls.length === 0);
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
  $('returnFooter').classList.toggle('hidden', activeTab !== 'pending' || queueData.todayCalls.length === 0);
}

function formatCounts(counts) {
  const entries = Object.entries(counts || {}).filter(([, v]) => v > 0);
  if (!entries.length) return '';
  return entries.map(([k, v]) => `${v}× ${k}`).join(' • ');
}

function renderContactCard(c, { isDoneCard = false, isLookup = false } = {}) {
  const countsStr = formatCounts(c.historyCounts);
  const last = c.lastCall;
  const lastLine = last
    ? `<strong>${isDoneCard ? 'Your Log' : `Last (${escapeHtml(last.event_name || 'Prev')})`}:</strong> ${escapeHtml(last.outcome)}${last.is_interested ? ' • Interested' : ''}${last.remove_from_group ? ' • Remove from group' : ''}`
    : c.imported_history
      ? `<strong>Previous History:</strong>`
      : `<span class="muted">No previous calls yet</span>`;
  const rawNote = last ? last.note : c.imported_history;
  const hasHistory = (c.fullHistory && c.fullHistory.length > 0) || Boolean(c.imported_history);
  const cbBadge = c.pendingCallback
    ? `<span class="badge badge-red">Call back${c.pendingCallback.callback_time ? ` at ${escapeHtml(c.pendingCallback.callback_time)}` : ' today'}</span>`
    : '';
  const doneBorder = isDoneCard ? 'style="border-left:4px solid #15803d;"' : '';

  return `
    <div class="card" ${doneBorder}>
      <div class="contact-header">
        <div>
          <div class="contact-name">
            ${escapeHtml(c.name)}
            <button class="link-btn" style="font-size:12px; margin-left:6px; font-weight:500;" onclick="openEditModal(${c.id})">Edit</button>
            ${!isDoneCard && !isLookup && activeTab === 'pending' ? `<button class="link-btn" style="font-size:12px; margin-left:8px; font-weight:500; color:#1d4ed8;" onclick="openTransferModal(${c.id})">Transfer</button><button class="link-btn" style="font-size:12px; margin-left:8px; font-weight:500; color:#6b7280;" onclick="returnSingleContact(${c.id}, '${escapeHtml(c.name).replace(/'/g, "\\'")}')">Return</button>` : ''}
          </div>
          <div class="contact-phone">+91 ${escapeHtml(c.phone)}</div>
        </div>
        <div>
          ${isDoneCard ? '<span class="badge badge-green">✓ Done</span>' : ''}
          ${c.is_priority ? '<span class="badge badge-priority">★ Priority</span>' : ''}
          ${isLookup && c.last_caller_name ? `<span class="badge badge-blue">Last: ${escapeHtml(c.last_caller_name)}</span>` : ''}
        </div>
      </div>
      <div class="badges-row">
        <span class="badge">${escapeHtml(c.segment)}</span>
        <span class="badge">${escapeHtml(c.gender)}</span>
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
        <a class="btn btn-green" href="tel:+91${encodeURIComponent(c.phone)}">Call</a>
        <a class="btn" href="https://wa.me/91${encodeURIComponent(c.phone)}" target="_blank" rel="noopener">WhatsApp</a>
        <button class="btn btn-primary" onclick="openLogModal(${c.id})">${isDoneCard ? 'Update Response' : 'Response'}</button>
      </div>
    </div>
  `;
}

function renderTeamCards() {
  const selectedCaller = $('teamCallerFilter').value || 'ALL';
  const rows = (queueData.teamToday || []).filter(
    (t) => selectedCaller === 'ALL' || t.caller_name === selectedCaller
  );
  if (!rows.length) {
    return '<div class="card center-box muted">No team calls recorded today yet.</div>';
  }
  return rows
    .map((t) => {
      const isDone = t.status === 'Done';
      return `
        <div class="card" style="${isDone ? 'border-left:4px solid #15803d;' : ''}">
          <div class="contact-header">
            <div>
              <div class="contact-name">${escapeHtml(t.name)}</div>
              <div class="contact-phone">+91 ${escapeHtml(t.phone)}</div>
            </div>
            <span class="badge ${isDone ? 'badge-green' : 'badge-priority'}">${isDone ? '✓ Done' : '⏳ Pending'}</span>
          </div>
          <div class="badges-row">
            <span class="badge badge-blue">${escapeHtml(t.caller_name)}</span>
            <span class="badge">${escapeHtml(t.segment)}</span>
            ${t.outcome ? `<span class="badge">${escapeHtml(t.outcome)}</span>` : ''}
            ${t.is_interested ? '<span class="badge badge-green">Interested</span>' : ''}
            ${t.remove_from_group ? '<span class="badge badge-red">Remove from group</span>' : ''}
          </div>
          ${t.note ? `<div class="history-box" style="margin-bottom:0;">${escapeHtml(t.note)}</div>` : ''}
        </div>
      `;
    })
    .join('');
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
  $('chkRemoveGroup').checked = false;
  $('chkCallback').checked = false;
  $('callbackTimeWrap').classList.add('hidden');
  $('callbackTimeInput').value = '';
  $('logNoteInput').value = '';
  $('logModalBackdrop').classList.remove('hidden');
};

// Mutual exclusivity: Interested vs Not Interested & Remove from group
$('chkInterested').addEventListener('change', (e) => {
  if (e.target.checked) {
    $('chkRemoveGroup').checked = false;
    if (selectedOutcome === 'Not Interested') {
      selectedOutcome = '';
      document.querySelectorAll('.outcome-btn').forEach((b) => b.classList.remove('selected'));
    }
  }
});
$('chkRemoveGroup').addEventListener('change', (e) => {
  if (e.target.checked) {
    $('chkInterested').checked = false;
    $('chkCallback').checked = false;
    $('callbackTimeWrap').classList.add('hidden');
    selectedOutcome = 'Not Interested';
    document.querySelectorAll('.outcome-btn').forEach((b) => {
      b.classList.toggle('selected', b.dataset.outcome === 'Not Interested');
    });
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
    if (selectedOutcome !== 'Not Interested') $('chkRemoveGroup').checked = false;
    if (selectedOutcome === 'Not Interested') $('chkInterested').checked = false;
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
