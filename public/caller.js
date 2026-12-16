const STORAGE_KEY = 'outreach_caller_id';

let callers = [];
let activeCallerId = null;
let queueData = { todayCalls: [], callbacks: [], completedTodayCount: 0 };
let activeTab = 'today';
let loggingContact = null;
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
  const d = new Date(iso);
  return d.toLocaleString('en-IN', {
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
  if (!res.ok) throw new Error(data.error || 'Request failed');
  return data;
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
  try {
    queueData = await api(`/api/caller/${activeCallerId}/queue`);
    $('eventBadge').textContent = queueData.activeEvent?.name || 'Active Event';
    $('todayCount').textContent = queueData.todayCalls.length;
    $('cbCount').textContent = queueData.callbacks.length;
    $('doneTodayCount').textContent = queueData.completedTodayCount;

    if (queueData.callbacks.length > 0) {
      $('tabCallbacks').classList.remove('hidden');
    } else {
      $('tabCallbacks').classList.add('hidden');
      activeTab = 'today';
    }

    $('returnFooter').classList.toggle('hidden', queueData.todayCalls.length === 0);
    renderTabs();
    renderCards();
  } catch (err) {
    showToast(err.message);
  }
}

function renderTabs() {
  $('tabToday').classList.toggle('active', activeTab === 'today');
  $('tabCallbacks').classList.toggle('active', activeTab === 'callbacks');
}

function formatCounts(counts) {
  const entries = Object.entries(counts || {}).filter(([, v]) => v > 0);
  if (!entries.length) return '';
  return entries.map(([k, v]) => `${v}× ${k}`).join(' • ');
}

function renderCards() {
  const list = activeTab === 'callbacks' ? queueData.callbacks : queueData.todayCalls;
  const wrap = $('cardsList');

  if (!list.length) {
    wrap.innerHTML = `
      <div class="card center-box">
        <div style="font-weight:700; margin-bottom:4px;">
          ${activeTab === 'callbacks' ? 'No pending callbacks' : 'No pending calls right now'}
        </div>
        <div class="muted">Tap <strong>+ Take 5 Contacts</strong> above when you are ready to call.</div>
      </div>
    `;
    return;
  }

  wrap.innerHTML = list
    .map((c) => {
      const countsStr = formatCounts(c.historyCounts);
      const last = c.lastCall;
      const lastLine = last
        ? `<strong>Last (${escapeHtml(last.event_name || 'Prev')}):</strong> ${escapeHtml(last.outcome)}${last.is_interested ? ' • Interested' : ''}`
        : c.imported_history
          ? `<strong>Previous History:</strong>`
          : `<span class="muted">No previous calls yet</span>`;
      const rawNote = last ? last.note : c.imported_history;
      const hasHistory = (c.fullHistory && c.fullHistory.length > 0) || Boolean(c.imported_history);
      const cbBadge = c.pendingCallback
        ? `<span class="badge badge-red">Call back${c.pendingCallback.callback_time ? ` at ${escapeHtml(c.pendingCallback.callback_time)}` : ' today'}</span>`
        : '';

      return `
        <div class="card">
          <div class="contact-header">
            <div>
              <div class="contact-name">${escapeHtml(c.name)}</div>
              <div class="contact-phone">+91 ${escapeHtml(c.phone)}</div>
            </div>
            ${c.is_priority ? '<span class="badge badge-priority">★ Priority</span>' : ''}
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
                ? `<div class="note-preview" id="note_${c.id}">${escapeHtml(rawNote)}</div>
                   ${rawNote.length > 90 ? `<button class="link-btn" style="font-size:12px;" onclick="toggleNote(${c.id}, this)">Read more</button>` : ''}`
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
            <button class="btn btn-primary" onclick="openLogModal(${c.id})">Log Call</button>
          </div>
        </div>
      `;
    })
    .join('');
}

window.toggleNote = function (id, btn) {
  const el = document.getElementById(`note_${id}`);
  if (!el) return;
  const expanded = el.classList.toggle('expanded');
  btn.textContent = expanded ? 'Show less' : 'Read more';
};

window.openHistory = function (contactId) {
  const all = [...queueData.todayCalls, ...queueData.callbacks];
  const c = all.find((x) => x.id === contactId);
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
        <div class="muted" style="font-size:12px;">${escapeHtml(h.event_name || '')} • ${escapeHtml(h.caller_name || '')}${h.is_interested ? ' • Interested' : ''}</div>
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

window.openLogModal = function (contactId) {
  const all = [...queueData.todayCalls, ...queueData.callbacks];
  const c = all.find((x) => x.id === contactId);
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

// Event Listeners
$('confirmCallerBtn').addEventListener('click', () => {
  const val = $('callerSelect').value;
  if (!val) return showToast('Please select a caller first.');
  selectCaller(val);
});

$('switchCallerBtn').addEventListener('click', () => {
  $('workspaceSection').classList.add('hidden');
  $('pickerSection').classList.remove('hidden');
});

$('tabToday').addEventListener('click', () => {
  activeTab = 'today';
  renderTabs();
  renderCards();
});

$('tabCallbacks').addEventListener('click', () => {
  activeTab = 'callbacks';
  renderTabs();
  renderCards();
});

$('pullBtn').addEventListener('click', async () => {
  if (!activeCallerId) return;
  const btn = $('pullBtn');
  btn.disabled = true;
  btn.textContent = 'Pulling contacts...';
  try {
    const res = await api(`/api/caller/${activeCallerId}/pull`, {
      method: 'POST',
      body: JSON.stringify({ count: 5 }),
    });
    if (res.pulledCount === 0) {
      showToast('No more eligible contacts available right now.');
    } else {
      showToast(`Added ${res.pulledCount} contact${res.pulledCount > 1 ? 's' : ''}.`);
    }
    activeTab = 'today';
    await loadQueue();
  } catch (err) {
    showToast(err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = '+ Take 5 Contacts';
  }
});

$('returnRemainingBtn').addEventListener('click', async () => {
  if (!confirm('Return your remaining uncalled contacts back to the pool for others?')) return;
  try {
    const res = await api(`/api/caller/${activeCallerId}/release`, { method: 'POST' });
    showToast(`Returned ${res.releasedCount} contact(s) to the pool.`);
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
  $('callbackTimeWrap').classList.toggle('hidden', !e.target.checked);
});

$('closeLogModal').addEventListener('click', () => $('logModalBackdrop').classList.add('hidden'));
$('closeHistoryModal').addEventListener('click', () => $('historyModalBackdrop').classList.add('hidden'));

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
  } catch (err) {
    showToast(err.message);
  } finally {
    btn.disabled = false;
  }
});

init();
