const express = require('express');
const ExcelJS = require('exceljs');
const { getPool } = require('../lib/db');
const {
  VALID_OUTCOMES,
  TERMINAL_OUTCOMES,
  getTodayIST,
  normalizePhone,
  normalizeGender,
  normalizeSegment,
  parseSegmentsInput,
  buildImportPreview,
  parsePastedContacts,
} = require('../lib/helpers');

const app = express();
app.use(express.json({ limit: '6mb' }));

function requireAdmin(req, res, next) {
  const configuredPin = String(process.env.ADMIN_PIN || '').trim();
  if (!configuredPin) {
    return res.status(500).json({ error: 'ADMIN_PIN is not configured on the server.' });
  }
  const suppliedPin = String(req.headers['x-admin-pin'] || req.query.pin || '').trim();
  if (!suppliedPin || suppliedPin !== configuredPin) {
    return res.status(401).json({ error: 'Invalid Admin PIN.' });
  }
  return next();
}

async function getActiveEvent(client) {
  const res = await client.query(
    'SELECT id, name, is_active, created_at FROM events WHERE is_active = TRUE ORDER BY id DESC LIMIT 1'
  );
  if (res.rows.length) return res.rows[0];
  const created = await client.query(
    "INSERT INTO events (name, is_active) VALUES ('Default Event', TRUE) RETURNING id, name, is_active, created_at"
  );
  return created.rows[0];
}

async function getUrgentMode(client) {
  const res = await client.query("SELECT value FROM settings WHERE key = 'urgent_mode'");
  return res.rows[0]?.value === 'true';
}

async function isSitePaused(client) {
  const res = await client.query("SELECT value FROM settings WHERE key = 'site_paused'");
  return res.rows[0]?.value === 'true';
}

async function getPriorityOrder(client) {
  const res = await client.query("SELECT value FROM settings WHERE key = 'priority_order'");
  if (!res.rows[0]?.value) return [];
  try {
    const arr = JSON.parse(res.rows[0].value);
    return Array.isArray(arr) ? arr.map((s) => String(s || '').trim()).filter(Boolean) : [];
  } catch {
    return [];
  }
}

async function runDailyResetIfNeeded(pool, activeEventId, todayIST) {
  try {
    const res = await pool.query("SELECT value FROM settings WHERE key = 'last_daily_reset_ist'");
    if (res.rows[0]?.value === todayIST) return;
    await pool.query(
      `UPDATE contacts
       SET is_priority = FALSE, updated_at = NOW()
       WHERE is_priority = TRUE
         AND EXISTS (
           SELECT 1 FROM call_logs l
           WHERE l.contact_id = contacts.id
             AND l.event_id = $1
             AND (l.created_at AT TIME ZONE 'Asia/Kolkata')::date < $2::date
         )`,
      [activeEventId, todayIST]
    );
    await pool.query(
      `UPDATE contacts
       SET assigned_caller_id = NULL, assigned_date = NULL, updated_at = NOW()
       WHERE assigned_caller_id IS NOT NULL AND assigned_date < $1::date`,
      [todayIST]
    );
    await pool.query(
      `INSERT INTO settings (key, value) VALUES ('last_daily_reset_ist', $1)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [todayIST]
    );
  } catch {
    // Non-fatal; will retry on next request
  }
}

function getPriorityRankForContact(contact, priorityOrder) {
  if (!priorityOrder || !priorityOrder.length) return 99;
  const b = String(contact.batch || '').trim().toLowerCase();
  const seg = String(contact.segment || '').trim().toLowerCase();
  const out = contact.latest_outcome ? String(contact.latest_outcome).trim().toLowerCase() : 'not called';
  for (let i = 0; i < priorityOrder.length; i += 1) {
    const token = String(priorityOrder[i] || '').trim().toLowerCase();
    if (!token) continue;
    if (out === token) return i + 1;
    if (b && b === token) return i + 1;
    if (seg && seg === token) return i + 1;
  }
  return 99;
}

async function requireSiteOpen(_req, res, next) {
  try {
    const pool = getPool();
    if (await isSitePaused(pool)) {
      return res.status(503).json({ paused: true, error: 'Outreach calling is currently paused by Admin.' });
    }
    return next();
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}

async function hydrateContacts(client, contactIds, activeEventId) {
  if (!contactIds.length) return [];

  const contactsRes = await client.query(
    `SELECT c.id, c.name, c.phone, c.gender, c.segment, COALESCE(c.batch, '') AS batch, c.is_priority, c.is_archived,
            c.imported_history, c.last_caller_id, lc.name AS last_caller_name,
            c.assigned_caller_id, c.assigned_date
     FROM contacts c
     LEFT JOIN callers lc ON lc.id = c.last_caller_id
     WHERE c.id = ANY($1::int[])`,
    [contactIds]
  );

  const logsRes = await client.query(
    `SELECT l.id, l.contact_id, l.event_id, e.name AS event_name,
            l.caller_id, ca.name AS caller_name,
            l.outcome, l.is_interested, l.not_interested, l.remove_from_group,
            l.callback_time, l.callback_done, l.note, l.created_at
     FROM call_logs l
     LEFT JOIN events e ON e.id = l.event_id
     LEFT JOIN callers ca ON ca.id = l.caller_id
     WHERE l.contact_id = ANY($1::int[])
     ORDER BY l.created_at DESC`,
    [contactIds]
  );

  const logsByContact = new Map();
  for (const log of logsRes.rows) {
    if (!logsByContact.has(log.contact_id)) logsByContact.set(log.contact_id, []);
    logsByContact.get(log.contact_id).push(log);
  }

  const byId = new Map();
  for (const c of contactsRes.rows) {
    const logs = logsByContact.get(c.id) || [];
    const counts = {};
    for (const l of logs) {
      counts[l.outcome] = (counts[l.outcome] || 0) + 1;
    }
    const activeEventLog = logs.find((l) => l.event_id === activeEventId) || null;
    byId.set(c.id, {
      ...c,
      lastCall: logs[0] || null,
      activeEventLog,
      historyCounts: counts,
      fullHistory: logs,
    });
  }

  return contactIds.map((id) => byId.get(id)).filter(Boolean);
}

// Health check for UptimeRobot (keeps Supabase free tier awake)
app.get('/health', async (_req, res) => {
  try {
    const pool = getPool();
    await pool.query('SELECT 1');
    res.json({ ok: true, todayIST: getTodayIST() });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Caller bootstrap
app.get('/api/bootstrap', requireSiteOpen, async (_req, res) => {
  try {
    const pool = getPool();
    const todayIST = getTodayIST();
    const [activeEvent, callersRes] = await Promise.all([
      getActiveEvent(pool),
      pool.query('SELECT id, name, gender, segments FROM callers WHERE is_active = TRUE ORDER BY name ASC'),
    ]);
    await runDailyResetIfNeeded(pool, activeEvent.id, todayIST);
    res.json({
      activeEvent,
      callers: callersRes.rows,
      todayIST,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Instant phone / name lookup (for incoming callbacks)
app.get('/api/lookup', requireSiteOpen, async (req, res) => {
  try {
    const raw = String(req.query.q || '').trim();
    if (raw.length < 3) return res.json({ results: [] });

    const pool = getPool();
    const activeEvent = await getActiveEvent(pool);
    const digits = raw.replace(/\D/g, '');
    const textPattern = `%${raw.toLowerCase()}%`;
    const phonePattern = digits.length >= 3 ? `%${digits}%` : null;

    const matchRes = await pool.query(
      `SELECT id FROM contacts
       WHERE LOWER(name) LIKE $1
          OR ($2::text IS NOT NULL AND phone LIKE $2)
       ORDER BY is_archived ASC, id ASC
       LIMIT 10`,
      [textPattern, phonePattern]
    );

    const results = await hydrateContacts(
      pool,
      matchRes.rows.map((r) => r.id),
      activeEvent.id
    );
    res.json({ results });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Quick edit contact name / gender (accessible from Caller card or Admin)
app.patch('/api/contacts/:id', requireSiteOpen, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid contact ID.' });

    const pool = getPool();
    const cur = await pool.query("SELECT id, name, gender, segment, COALESCE(batch, '') AS batch, is_priority FROM contacts WHERE id = $1", [id]);
    if (!cur.rows.length) return res.status(404).json({ error: 'Contact not found.' });

    const existing = cur.rows[0];
    const nextName =
      req.body?.name !== undefined && String(req.body.name).trim()
        ? String(req.body.name).trim()
        : existing.name;
    const nextGender =
      req.body?.gender !== undefined ? normalizeGender(req.body.gender) : existing.gender;
    const nextSegment =
      req.body?.segment !== undefined && String(req.body.segment).trim()
        ? normalizeSegment(req.body.segment)
        : existing.segment;
    const nextBatch =
      req.body?.batch !== undefined ? String(req.body.batch || '').trim().toUpperCase() : existing.batch;
    const nextPriority =
      req.body?.isPriority !== undefined ? Boolean(req.body.isPriority) : existing.is_priority;

    const updated = await pool.query(
      `UPDATE contacts
       SET name = $1, gender = $2, segment = $3, batch = $4, is_priority = $5, updated_at = NOW()
       WHERE id = $6
       RETURNING id, name, phone, gender, segment, batch, is_priority`,
      [nextName, nextGender, nextSegment, nextBatch, nextPriority, id]
    );
    res.json({ ok: true, contact: updated.rows[0] });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Caller queue (Pending Today + Done Today + Callbacks + Team Today)
app.get('/api/caller/:callerId/queue', requireSiteOpen, async (req, res) => {
  try {
    const callerId = Number(req.params.callerId);
    if (!Number.isInteger(callerId)) return res.status(400).json({ error: 'Invalid caller ID.' });

    const pool = getPool();
    const todayIST = getTodayIST();
    const activeEvent = await getActiveEvent(pool);

    const [assignedRes, doneTodayRes, callbackRes, teamRes, teamCbRes] = await Promise.all([
      pool.query(
        `SELECT id FROM contacts
         WHERE assigned_caller_id = $1 AND assigned_date = $2 AND is_archived = FALSE
         ORDER BY is_priority DESC, id ASC`,
        [callerId, todayIST]
      ),
      pool.query(
        `SELECT DISTINCT ON (l.contact_id) l.contact_id, l.created_at
         FROM call_logs l
         WHERE l.caller_id = $1
           AND (l.created_at AT TIME ZONE 'Asia/Kolkata')::date = $2::date
         ORDER BY l.contact_id, l.created_at DESC`,
        [callerId, todayIST]
      ),
      pool.query(
        `SELECT DISTINCT ON (l.contact_id) l.id AS log_id, l.contact_id, l.callback_time, l.note, l.created_at
         FROM call_logs l
         JOIN contacts c ON c.id = l.contact_id
         WHERE l.caller_id = $1
           AND l.event_id = $2
           AND l.callback_time IS NOT NULL
           AND l.callback_done = FALSE
           AND c.is_archived = FALSE
         ORDER BY l.contact_id, l.created_at DESC`,
        [callerId, activeEvent.id]
      ),
      pool.query(
        `SELECT * FROM (
           SELECT c.id AS contact_id, c.name, c.phone, c.gender, c.segment, COALESCE(c.batch, '') AS batch, c.is_priority,
                  ca.id AS caller_id, ca.name AS caller_name,
                  'Pending' AS status,
                  NULL::text AS outcome,
                  FALSE AS is_interested,
                  FALSE AS not_interested,
                  FALSE AS remove_from_group,
                  ''::text AS note,
                  c.updated_at AS sort_time
           FROM contacts c
           JOIN callers ca ON ca.id = c.assigned_caller_id
           WHERE c.assigned_date = $1 AND c.is_archived = FALSE

           UNION ALL

           (SELECT DISTINCT ON (l.contact_id, l.caller_id)
                  c.id AS contact_id, c.name, c.phone, c.gender, c.segment, COALESCE(c.batch, '') AS batch, c.is_priority,
                  ca.id AS caller_id, ca.name AS caller_name,
                  'Done' AS status,
                  l.outcome,
                  l.is_interested,
                  l.not_interested,
                  l.remove_from_group,
                  l.note,
                  l.created_at AS sort_time
           FROM call_logs l
           JOIN contacts c ON c.id = l.contact_id
           JOIN callers ca ON ca.id = l.caller_id
           WHERE (l.created_at AT TIME ZONE 'Asia/Kolkata')::date = $1::date
           ORDER BY l.contact_id, l.caller_id, l.created_at DESC)
         ) t
         ORDER BY (t.status = 'Pending') DESC, t.sort_time DESC`,
        [todayIST]
      ),
      pool.query(
        `SELECT ca.name AS caller_name, COUNT(DISTINCT l.contact_id)::int AS open_callbacks
         FROM call_logs l
         JOIN contacts c ON c.id = l.contact_id
         JOIN callers ca ON ca.id = l.caller_id
         WHERE l.event_id = $1
           AND l.callback_time IS NOT NULL
           AND l.callback_done = FALSE
           AND c.is_archived = FALSE
         GROUP BY ca.name`,
        [activeEvent.id]
      ),
    ]);

    const assignedIds = assignedRes.rows.map((r) => r.id);
    const doneIds = doneTodayRes.rows
      .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
      .map((r) => r.contact_id);
    const callbackIds = callbackRes.rows.map((r) => r.contact_id);
    const callbackMeta = new Map(callbackRes.rows.map((r) => [r.contact_id, r]));

    const [todayCalls, doneToday, callbacksRaw] = await Promise.all([
      hydrateContacts(pool, assignedIds, activeEvent.id),
      hydrateContacts(pool, doneIds, activeEvent.id),
      hydrateContacts(pool, callbackIds, activeEvent.id),
    ]);

    const callbacks = callbacksRaw.map((c) => ({
      ...c,
      pendingCallback: callbackMeta.get(c.id),
    }));

    const teamRows = teamRes.rows || [];
    const cbByCaller = new Map((teamCbRes.rows || []).map((r) => [r.caller_name, Number(r.open_callbacks || 0)]));
    const callerMap = new Map();
    for (const r of teamRows) {
      if (!callerMap.has(r.caller_name)) {
        callerMap.set(r.caller_name, { name: r.caller_name, done: 0, pending: 0, callbacks: cbByCaller.get(r.caller_name) || 0 });
      }
      const entry = callerMap.get(r.caller_name);
      if (r.status === 'Done') entry.done += 1;
      else entry.pending += 1;
    }
    for (const [name, cbCount] of cbByCaller.entries()) {
      if (!callerMap.has(name)) {
        callerMap.set(name, { name, done: 0, pending: 0, callbacks: cbCount });
      }
    }
    const perCaller = [...callerMap.values()].sort((a, b) => (b.done + b.pending) - (a.done + a.pending));
    const teamSummary = {
      doneToday: teamRows.filter((r) => r.status === 'Done').length,
      pendingToday: teamRows.filter((r) => r.status === 'Pending').length,
      openCallbacks: [...cbByCaller.values()].reduce((acc, n) => acc + n, 0),
      perCaller,
    };

    res.json({
      activeEvent,
      todayIST,
      completedTodayCount: doneToday.length,
      todayCalls,
      doneToday,
      callbacks,
      teamToday: teamRows,
      teamSummary,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

async function pullContactsForCaller(pool, callerId, count) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const todayIST = getTodayIST();
    const activeEvent = await getActiveEvent(client);
    const urgentMode = await getUrgentMode(client);
    const priorityOrder = await getPriorityOrder(client);
    const prioLower = priorityOrder.map((x) => x.toLowerCase());

    const callerRes = await client.query(
      'SELECT id, name, gender, segments, is_active FROM callers WHERE id = $1',
      [callerId]
    );
    const caller = callerRes.rows[0];
    if (!caller || !caller.is_active) {
      await client.query('ROLLBACK');
      return { errorStatus: 404, error: 'Caller not found or inactive.' };
    }

    const lowerSegments = (caller.segments || ['General']).map((s) => String(s).trim().toLowerCase());
    const allowAnySegment =
      lowerSegments.includes('any') || lowerSegments.includes('all') || lowerSegments.includes('*');

    const pickRes = await client.query(
      `WITH candidate_contacts AS (
         SELECT c.id,
                CASE
                  WHEN $2 = 'Female' THEN
                    CASE c.gender WHEN 'Female' THEN 1 WHEN 'Unknown' THEN 2 ELSE 3 END
                  ELSE
                    CASE c.gender WHEN 'Male' THEN 1 WHEN 'Unknown' THEN 2 ELSE 3 END
                END AS gender_rank,
                c.is_priority,
                CASE
                  WHEN array_length($10::text[], 1) IS NULL THEN 99
                  ELSE LEAST(
                    COALESCE(array_position($10::text[], COALESCE(LOWER(ll.outcome), 'not called')), 99),
                    CASE WHEN LOWER(COALESCE(c.batch, '')) <> '' THEN COALESCE(array_position($10::text[], LOWER(c.batch)), 99) ELSE 99 END,
                    COALESCE(array_position($10::text[], LOWER(c.segment)), 99)
                  )
                END AS prio_rank,
                (c.last_caller_id = $1) AS is_same_caller,
                (ll.outcome IS NOT NULL) AS called_in_event
         FROM contacts c
         LEFT JOIN callers lc ON lc.id = c.last_caller_id
         LEFT JOIN LATERAL (
           SELECT outcome
           FROM call_logs
           WHERE contact_id = c.id AND event_id = $3
           ORDER BY created_at DESC
           LIMIT 1
         ) ll ON TRUE
         WHERE c.is_archived = FALSE
           AND (c.assigned_caller_id IS NULL OR c.assigned_date < $4::date)
           AND ($5::boolean = TRUE OR LOWER(c.segment) = ANY($6::text[]))
           AND NOT EXISTS (
             SELECT 1 FROM call_logs lt
             WHERE lt.contact_id = c.id
               AND lt.event_id = $3
               AND (lt.outcome = ANY($7::text[]) OR lt.remove_from_group = TRUE OR lt.not_interested = TRUE)
           )
           AND NOT EXISTS (
             SELECT 1 FROM call_logs ltoday
             WHERE ltoday.contact_id = c.id
               AND ltoday.event_id = $3
               AND (ltoday.created_at AT TIME ZONE 'Asia/Kolkata')::date = $4::date
           )
           AND (
             $8::boolean = TRUE
             OR c.last_caller_id IS NULL
             OR c.last_caller_id = $1
             OR lc.id IS NULL
             OR lc.is_active = FALSE
             OR lc.last_active_at < NOW() - INTERVAL '7 days'
           )
         ORDER BY c.is_priority DESC, is_same_caller DESC, prio_rank ASC, gender_rank ASC, called_in_event ASC, c.id ASC
         LIMIT $9
         FOR UPDATE OF c SKIP LOCKED
       )
       UPDATE contacts c
       SET assigned_caller_id = $1,
           assigned_date = $4::date,
           updated_at = NOW()
       FROM candidate_contacts cc
       WHERE c.id = cc.id
       RETURNING c.id`,
      [
        caller.id,
        caller.gender,
        activeEvent.id,
        todayIST,
        allowAnySegment,
        lowerSegments,
        TERMINAL_OUTCOMES,
        urgentMode,
        count,
        prioLower,
      ]
    );

    await client.query('UPDATE callers SET last_active_at = NOW() WHERE id = $1', [caller.id]);
    await client.query('COMMIT');

    return { pulledCount: pickRes.rows.length, pulledIds: pickRes.rows.map((r) => r.id) };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// Atomic pull ("Take N Contacts", 1..20) with strict Gender Priority Order + Segment + Same-Caller logic
app.post('/api/caller/:callerId/pull', requireSiteOpen, async (req, res) => {
  const callerId = Number(req.params.callerId);
  const count = Math.min(Math.max(Number(req.body?.count) || 5, 1), 20);
  if (!Number.isInteger(callerId)) return res.status(400).json({ error: 'Invalid caller ID.' });

  try {
    const result = await pullContactsForCaller(getPool(), callerId, count);
    if (result.errorStatus) return res.status(result.errorStatus).json({ error: result.error });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Log call outcome (Interested & Remove from group are mutually exclusive; Remove from group does NOT auto-archive)
app.post('/api/caller/:callerId/log', requireSiteOpen, async (req, res) => {
  const callerId = Number(req.params.callerId);
  const { contactId, outcome, isInterested, notInterested, removeFromGroup, callbackTime, note } = req.body || {};

  if (!Number.isInteger(callerId) || !Number.isInteger(Number(contactId))) {
    return res.status(400).json({ error: 'Invalid callerId or contactId.' });
  }
  if (!VALID_OUTCOMES.includes(outcome)) {
    return res.status(400).json({ error: 'Please select a valid call outcome.' });
  }

  const removeFlag = Boolean(removeFromGroup);
  const notInterestedFlag = removeFlag || Boolean(notInterested) || outcome === 'Not Interested';
  const finalOutcome = outcome;
  const interestedFlag = notInterestedFlag ? false : Boolean(isInterested);

  const pool = getPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const activeEvent = await getActiveEvent(client);

    await client.query(
      `UPDATE call_logs
       SET callback_done = TRUE
       WHERE contact_id = $1 AND event_id = $2 AND callback_done = FALSE`,
      [Number(contactId), activeEvent.id]
    );

    const cleanCallback =
      !removeFlag && !notInterestedFlag && callbackTime && String(callbackTime).trim()
        ? String(callbackTime).trim()
        : null;

    await client.query(
      `INSERT INTO call_logs
         (event_id, contact_id, caller_id, outcome, is_interested, not_interested, remove_from_group, callback_time, callback_done, note)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        activeEvent.id,
        Number(contactId),
        callerId,
        finalOutcome,
        interestedFlag,
        notInterestedFlag,
        removeFlag,
        cleanCallback,
        !cleanCallback,
        String(note || '').trim(),
      ]
    );

    await client.query(
      `UPDATE contacts
       SET last_caller_id = $1,
           assigned_caller_id = NULL,
           assigned_date = NULL,
           updated_at = NOW()
       WHERE id = $2`,
      [callerId, Number(contactId)]
    );

    await client.query('UPDATE callers SET last_active_at = NOW() WHERE id = $1', [callerId]);
    await client.query('COMMIT');
    res.json({ ok: true });
  } catch (err) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});

// Caller returns specific contact, latest N contacts, or all remaining calls
app.post('/api/caller/:callerId/release', requireSiteOpen, async (req, res) => {
  try {
    const callerId = Number(req.params.callerId);
    const contactId = Number(req.body?.contactId);
    const count = Number(req.body?.count);
    const pool = getPool();
    const todayIST = getTodayIST();

    let result;
    if (Number.isInteger(contactId) && contactId > 0) {
      result = await pool.query(
        `UPDATE contacts
         SET assigned_caller_id = NULL, assigned_date = NULL, updated_at = NOW()
         WHERE id = $1 AND assigned_caller_id = $2 AND assigned_date = $3`,
        [contactId, callerId, todayIST]
      );
    } else if (Number.isInteger(count) && count > 0) {
      result = await pool.query(
        `WITH to_release AS (
           SELECT id FROM contacts
           WHERE assigned_caller_id = $1 AND assigned_date = $2
           ORDER BY updated_at DESC, id DESC
           LIMIT $3
         )
         UPDATE contacts c
         SET assigned_caller_id = NULL, assigned_date = NULL, updated_at = NOW()
         FROM to_release tr
         WHERE c.id = tr.id`,
        [callerId, todayIST, count]
      );
    } else {
      result = await pool.query(
        `UPDATE contacts
         SET assigned_caller_id = NULL, assigned_date = NULL, updated_at = NOW()
         WHERE assigned_caller_id = $1 AND assigned_date = $2`,
        [callerId, todayIST]
      );
    }
    res.json({ ok: true, releasedCount: result.rowCount });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Caller transfers a single pending contact to another eligible active caller
app.post('/api/caller/:callerId/transfer', requireSiteOpen, async (req, res) => {
  try {
    const callerId = Number(req.params.callerId);
    const contactId = Number(req.body?.contactId);
    const targetCallerId = Number(req.body?.targetCallerId);
    if (!Number.isInteger(callerId) || !Number.isInteger(contactId) || !Number.isInteger(targetCallerId)) {
      return res.status(400).json({ error: 'Invalid transfer parameters.' });
    }
    if (callerId === targetCallerId) {
      return res.status(400).json({ error: 'Select a different caller.' });
    }

    const pool = getPool();
    const todayIST = getTodayIST();

    const [contactRes, targetRes] = await Promise.all([
      pool.query(
        'SELECT id, name, segment FROM contacts WHERE id = $1 AND assigned_caller_id = $2 AND assigned_date = $3 AND is_archived = FALSE',
        [contactId, callerId, todayIST]
      ),
      pool.query(
        'SELECT id, name, segments, is_active FROM callers WHERE id = $1 AND is_active = TRUE',
        [targetCallerId]
      ),
    ]);

    const contact = contactRes.rows[0];
    if (!contact) return res.status(404).json({ error: 'Contact is not in your pending list today.' });
    const target = targetRes.rows[0];
    if (!target) return res.status(404).json({ error: 'Target caller not found or inactive.' });

    const lowerSegs = (target.segments || ['General']).map((s) => String(s).trim().toLowerCase());
    const allowAny = lowerSegs.includes('any') || lowerSegs.includes('all') || lowerSegs.includes('*');
    const cSeg = String(contact.segment || 'General').trim().toLowerCase();
    if (!allowAny && !lowerSegs.includes(cSeg)) {
      return res.status(400).json({ error: `${target.name} is not allowed to receive ${contact.segment} contacts.` });
    }

    await pool.query(
      `UPDATE contacts
       SET assigned_caller_id = $1, assigned_date = $2::date, updated_at = NOW()
       WHERE id = $3`,
      [targetCallerId, todayIST, contactId]
    );
    res.json({ ok: true, targetName: target.name });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Caller undoes their own latest response from today (puts contact back in Pending)
app.post('/api/caller/:callerId/undo-log', requireSiteOpen, async (req, res) => {
  const callerId = Number(req.params.callerId);
  const contactId = Number(req.body?.contactId);
  if (!Number.isInteger(callerId) || !Number.isInteger(contactId)) {
    return res.status(400).json({ error: 'Invalid callerId or contactId.' });
  }
  const pool = getPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const todayIST = getTodayIST();
    const delRes = await client.query(
      `DELETE FROM call_logs
       WHERE id = (
         SELECT id FROM call_logs
         WHERE contact_id = $1 AND caller_id = $2
           AND (created_at AT TIME ZONE 'Asia/Kolkata')::date = $3::date
         ORDER BY created_at DESC
         LIMIT 1
       )
       RETURNING id`,
      [contactId, callerId, todayIST]
    );
    if (!delRes.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'No response logged by you today for this contact.' });
    }
    await client.query(
      `UPDATE contacts
       SET assigned_caller_id = $1, assigned_date = $2::date, updated_at = NOW()
       WHERE id = $3`,
      [callerId, todayIST, contactId]
    );
    await client.query('COMMIT');
    res.json({ ok: true });
  } catch (err) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});

// Caller pulls a specific UNASSIGNED contact from Quick Lookup (never steals from another caller)
app.post('/api/caller/:callerId/take-specific', requireSiteOpen, async (req, res) => {
  try {
    const callerId = Number(req.params.callerId);
    const contactId = Number(req.body?.contactId);
    if (!Number.isInteger(callerId) || !Number.isInteger(contactId)) {
      return res.status(400).json({ error: 'Invalid parameters.' });
    }
    const pool = getPool();
    const todayIST = getTodayIST();
    const [callerRes, contactRes] = await Promise.all([
      pool.query('SELECT id, name, segments, is_active FROM callers WHERE id = $1 AND is_active = TRUE', [callerId]),
      pool.query(
        `SELECT c.id, c.name, c.segment, c.is_archived, c.assigned_caller_id, c.assigned_date, ac.name AS assigned_name
         FROM contacts c
         LEFT JOIN callers ac ON ac.id = c.assigned_caller_id
         WHERE c.id = $1`,
        [contactId]
      ),
    ]);
    const caller = callerRes.rows[0];
    const contact = contactRes.rows[0];
    if (!caller) return res.status(404).json({ error: 'Caller not found or inactive.' });
    if (!contact || contact.is_archived) return res.status(404).json({ error: 'Contact not available.' });
    if (contact.assigned_caller_id === callerId && String(contact.assigned_date || '').slice(0, 10) === todayIST) {
      return res.json({ ok: true, alreadyYours: true });
    }
    const lowerSegs = (caller.segments || ['General']).map((s) => String(s).trim().toLowerCase());
    const allowAny = lowerSegs.includes('any') || lowerSegs.includes('all') || lowerSegs.includes('*');
    if (!allowAny && !lowerSegs.includes(String(contact.segment || 'General').trim().toLowerCase())) {
      return res.status(403).json({ error: `You are not allowed to pull ${contact.segment} contacts.` });
    }
    const pulledFrom =
      contact.assigned_caller_id && String(contact.assigned_date || '').slice(0, 10) === todayIST
        ? contact.assigned_name || 'another caller'
        : null;
    await pool.query(
      `UPDATE contacts SET assigned_caller_id = $1, assigned_date = $2::date, updated_at = NOW() WHERE id = $3`,
      [callerId, todayIST, contactId]
    );
    res.json({ ok: true, pulledFrom });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ================= ADMIN ROUTES =================

app.post('/api/admin/verify', requireAdmin, (_req, res) => {
  res.json({ ok: true });
});

app.get('/api/admin/dashboard', requireAdmin, async (req, res) => {
  try {
    const pool = getPool();
    const todayIST = getTodayIST();
    const activeEvent = await getActiveEvent(pool);
    await runDailyResetIfNeeded(pool, activeEvent.id, todayIST);
    const urgentMode = await getUrgentMode(pool);
    const sitePaused = await isSitePaused(pool);
    const priorityOrder = await getPriorityOrder(pool);

    const eventsRes = await pool.query(
      'SELECT id, name, is_active, created_at FROM events ORDER BY is_active DESC, id DESC'
    );
    const selectedEventId = Number(req.query.eventId) || activeEvent.id;

    const callersRes = await pool.query(
      `SELECT ca.id, ca.name, ca.gender, ca.segments, ca.is_active, ca.last_active_at,
              (SELECT COUNT(*)::int FROM contacts c
               WHERE c.assigned_caller_id = ca.id AND c.assigned_date = $1 AND c.is_archived = FALSE) AS pending_today,
              (SELECT COUNT(*)::int FROM call_logs l
               WHERE l.caller_id = ca.id AND (l.created_at AT TIME ZONE 'Asia/Kolkata')::date = $1::date) AS done_today
       FROM callers ca
       ORDER BY ca.is_active DESC, ca.name ASC`,
      [todayIST]
    );

    const segmentsRes = await pool.query(
      'SELECT DISTINCT segment FROM contacts ORDER BY segment ASC'
    );

    const contactsRes = await pool.query(
      `SELECT c.id, c.name, c.phone, c.gender, c.segment, COALESCE(c.batch, '') AS batch, c.is_priority, c.is_archived,
              c.imported_history, c.last_caller_id, lc.name AS last_caller_name,
              c.assigned_caller_id, ac.name AS assigned_caller_name, c.assigned_date,
              ll.outcome AS event_outcome,
              ll.is_interested AS event_interested,
              ll.not_interested AS event_not_interested,
              ll.remove_from_group AS event_remove_group,
              ll.note AS event_note,
              ll.created_at AS event_logged_at,
              lca.name AS event_caller_name
       FROM contacts c
       LEFT JOIN callers lc ON lc.id = c.last_caller_id
       LEFT JOIN callers ac ON ac.id = c.assigned_caller_id AND c.assigned_date = $2::date
       LEFT JOIN LATERAL (
         SELECT outcome, is_interested, not_interested, remove_from_group, note, created_at, caller_id
         FROM call_logs
         WHERE contact_id = c.id AND event_id = $1
         ORDER BY created_at DESC
         LIMIT 1
       ) ll ON TRUE
       LEFT JOIN callers lca ON lca.id = ll.caller_id
       ORDER BY c.is_priority DESC, c.id ASC`,
      [selectedEventId, todayIST]
    );

    const allContacts = contactsRes.rows;

    const stats = {
      totalActive: 0,
      notCalled: 0,
      Confirmed: 0,
      Maybe: 0,
      'Busy/Outstation': 0,
      'No Answer': 0,
      'Not Interested': 0,
      interestedTag: 0,
      removeGroupTag: 0,
    };

    for (const c of allContacts) {
      if (c.event_remove_group) stats.removeGroupTag++;
      if (c.is_archived) continue;
      stats.totalActive++;
      if (!c.event_outcome) {
        stats.notCalled++;
      } else if (stats[c.event_outcome] !== undefined) {
        stats[c.event_outcome]++;
      }
      if (c.event_interested) stats.interestedTag++;
    }

    const {
      outcome = 'ALL',
      segment = 'ALL',
      batch = 'ALL',
      gender = 'ALL',
      interested = 'false',
      removeGroup = 'false',
      priority = 'false',
      assignedOnly = 'false',
      showArchived = 'false',
      search = '',
      selectedIds = '',
    } = req.query;

    const defaultBatches = ['P2', 'Q2', 'R2', 'S2', 'T2', 'U2', 'HBTU', 'LAW', 'PHARMA'];
    const dbBatches = [...new Set(allContacts.map((c) => String(c.batch || '').trim().toUpperCase()).filter(Boolean))];
    const extraBatches = dbBatches.filter((b) => !defaultBatches.includes(b)).sort();
    const batches = [...defaultBatches, ...extraBatches];

    const selectedIdSet = new Set(
      String(selectedIds || '')
        .split(',')
        .map((x) => Number(x.trim()))
        .filter((n) => Number.isInteger(n) && n > 0)
    );

    const q = String(search || '').trim().toLowerCase();
    const filtered = selectedIdSet.size
      ? allContacts.filter((c) => selectedIdSet.has(c.id))
      : allContacts.filter((c) => {
          if (showArchived !== 'true' && c.is_archived) return false;
          if (segment !== 'ALL' && c.segment.toLowerCase() !== String(segment).toLowerCase()) return false;
          if (batch === 'NONE' && c.batch) return false;
          if (batch !== 'ALL' && batch !== 'NONE' && String(c.batch || '').toLowerCase() !== String(batch).toLowerCase()) return false;
          if (gender !== 'ALL' && String(c.gender || '').toLowerCase() !== String(gender).toLowerCase()) return false;
          const outcomeTokens =
            outcome && outcome !== 'ALL'
              ? String(outcome).split(',').map((s) => s.trim()).filter(Boolean)
              : [];
          if (outcomeTokens.length > 0) {
            const matchedOutcome = outcomeTokens.some((tok) => {
              if (tok === 'NOT_CALLED') return !c.event_outcome;
              if (tok === 'Not Interested') return c.event_outcome === 'Not Interested' || Boolean(c.event_not_interested);
              return c.event_outcome === tok;
            });
            if (!matchedOutcome) return false;
          }
          if (interested === 'true' && !c.event_interested) return false;
          if (removeGroup === 'true' && !c.event_remove_group) return false;
          if (priority === 'true' && !c.is_priority) return false;
          if (assignedOnly === 'true' && !c.assigned_caller_name) return false;
          if (q) {
            const hay = `${c.name} ${c.phone} ${c.segment} ${c.batch || ''} ${c.event_note || ''} ${c.imported_history || ''}`.toLowerCase();
            if (!hay.includes(q)) return false;
          }
          return true;
        });

    res.json({
      activeEvent,
      selectedEventId,
      events: eventsRes.rows,
      urgentMode,
      sitePaused,
      priorityOrder,
      todayIST,
      stats,
      callers: callersRes.rows,
      segments: segmentsRes.rows.map((r) => r.segment),
      batches,
      contacts: filtered,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/settings/urgent-mode', requireAdmin, async (req, res) => {
  try {
    const enabled = Boolean(req.body?.enabled);
    const pool = getPool();
    await pool.query(
      `INSERT INTO settings (key, value, updated_at)
       VALUES ('urgent_mode', $1, NOW())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [enabled ? 'true' : 'false']
    );
    res.json({ ok: true, urgentMode: enabled });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/settings/priority-order', requireAdmin, async (req, res) => {
  try {
    const raw = Array.isArray(req.body?.priorityOrder) ? req.body.priorityOrder : [];
    const cleaned = [...new Set(raw.map((s) => String(s || '').trim()).filter(Boolean))].slice(0, 12);
    const pool = getPool();
    await pool.query(
      `INSERT INTO settings (key, value) VALUES ('priority_order', $1)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [JSON.stringify(cleaned)]
    );
    res.json({ ok: true, priorityOrder: cleaned });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/settings/site-paused', requireAdmin, async (req, res) => {
  try {
    const paused = Boolean(req.body?.paused);
    const pool = getPool();
    await pool.query(
      `INSERT INTO settings (key, value, updated_at)
       VALUES ('site_paused', $1, NOW())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [paused ? 'true' : 'false']
    );
    res.json({ ok: true, sitePaused: paused });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/callers', requireAdmin, async (req, res) => {
  try {
    const name = String(req.body?.name || '').trim();
    const gender = req.body?.gender === 'Female' ? 'Female' : 'Male';
    const segments = parseSegmentsInput(req.body?.segments);
    if (!name) return res.status(400).json({ error: 'Caller name is required.' });

    const pool = getPool();
    const result = await pool.query(
      `INSERT INTO callers (name, gender, segments, is_active)
       VALUES ($1, $2, $3, TRUE)
       RETURNING *`,
      [name, gender, segments]
    );
    res.json({ ok: true, caller: result.rows[0] });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.put('/api/admin/callers/:id', requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const { name, gender, segments, is_active } = req.body || {};
    const pool = getPool();
    const cur = await pool.query('SELECT * FROM callers WHERE id = $1', [id]);
    if (!cur.rows.length) return res.status(404).json({ error: 'Caller not found.' });

    const existing = cur.rows[0];
    const nextName = name !== undefined ? String(name).trim() : existing.name;
    const nextGender = gender !== undefined ? (gender === 'Female' ? 'Female' : 'Male') : existing.gender;
    const nextSegments = segments !== undefined ? parseSegmentsInput(segments) : existing.segments;
    const nextActive = is_active !== undefined ? Boolean(is_active) : existing.is_active;

    const result = await pool.query(
      `UPDATE callers
       SET name = $1, gender = $2, segments = $3, is_active = $4
       WHERE id = $5
       RETURNING *`,
      [nextName, nextGender, nextSegments, nextActive, id]
    );
    res.json({ ok: true, caller: result.rows[0] });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/admin/callers/distribute', requireAdmin, async (req, res) => {
  const rawIds = Array.isArray(req.body?.callerIds) ? req.body.callerIds : [];
  const callerIds = [...new Set(rawIds.map(Number).filter(Number.isInteger))];
  const rawOutcomes = Array.isArray(req.body?.outcomes) ? req.body.outcomes.map((x) => String(x || '').trim()).filter(Boolean) : null;
  const poolMode = req.body?.poolMode === 'all_eligible' ? 'all_eligible' : 'no_answer_only';
  const selectedOutcomes =
    rawOutcomes && rawOutcomes.length
      ? rawOutcomes
      : poolMode === 'all_eligible'
        ? ['Not Called', 'No Answer', 'Maybe', 'Busy/Outstation']
        : ['Not Called', 'No Answer'];
  const includeNotCalled = selectedOutcomes.includes('Not Called');
  const outcomeList = selectedOutcomes.filter((o) => o !== 'Not Called');
  const rawRules = Array.isArray(req.body?.rules) ? req.body.rules : [];
  const rules = rawRules
    .map((r) => ({
      batch: String(r?.batch || 'ALL').trim().toUpperCase(),
      gender: String(r?.gender || 'All').trim(),
    }))
    .filter((r) => r.batch !== 'ALL' || r.gender !== 'All');

  if (!callerIds.length) {
    return res.status(400).json({ error: 'Select at least one active caller.' });
  }

  const pool = getPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const todayIST = getTodayIST();
    const activeEvent = await getActiveEvent(client);
    const priorityOrder = await getPriorityOrder(client);

    const callersRes = await client.query(
      `SELECT id, name, gender, segments
       FROM callers
       WHERE id = ANY($1::int[]) AND is_active = TRUE
       ORDER BY id ASC`,
      [callerIds]
    );
    const selectedCallers = callersRes.rows.map((ca) => {
      const lowerSegs = (ca.segments || ['General']).map((s) => String(s).trim().toLowerCase());
      const allowAny = lowerSegs.includes('any') || lowerSegs.includes('all') || lowerSegs.includes('*');
      return { ...ca, lowerSegs, allowAny, assignedCount: 0 };
    });
    if (!selectedCallers.length) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'No active callers matched your selection.' });
    }

    // Lock and fetch all eligible unassigned contacts in 1 query
    const poolRes = await client.query(
      `SELECT c.id, c.gender, c.segment, COALESCE(c.batch, '') AS batch, c.is_priority, c.last_caller_id,
              ll.outcome AS latest_outcome
       FROM contacts c
       LEFT JOIN LATERAL (
         SELECT outcome, remove_from_group
         FROM call_logs
         WHERE contact_id = c.id AND event_id = $1
         ORDER BY created_at DESC
         LIMIT 1
       ) ll ON TRUE
       WHERE c.is_archived = FALSE
         AND (c.assigned_caller_id IS NULL OR c.assigned_date < $2::date)
         AND NOT EXISTS (
           SELECT 1 FROM call_logs lt
           WHERE lt.contact_id = c.id
             AND lt.event_id = $1
             AND (lt.outcome = ANY($3::text[]) OR lt.remove_from_group = TRUE OR lt.not_interested = TRUE)
         )
         AND NOT EXISTS (
           SELECT 1 FROM call_logs ltoday
           WHERE ltoday.contact_id = c.id
             AND ltoday.event_id = $1
             AND (ltoday.created_at AT TIME ZONE 'Asia/Kolkata')::date = $2::date
         )
         AND (
           ($4::boolean = TRUE AND ll.outcome IS NULL)
           OR (ll.outcome = ANY($5::text[]))
         )
       ORDER BY c.id ASC
       FOR UPDATE OF c SKIP LOCKED`,
      [activeEvent.id, todayIST, TERMINAL_OUTCOMES, includeNotCalled, outcomeList]
    );

    const matchesRule = (c, rule) => {
      if (rule.batch !== 'ALL') {
        const cb = String(c.batch || '').trim().toUpperCase();
        const cs = String(c.segment || '').trim().toUpperCase();
        if (rule.batch === 'GENERAL' && cs !== 'GENERAL') return false;
        if (rule.batch === 'GSVM' && cs !== 'GSVM') return false;
        if (rule.batch !== 'GENERAL' && rule.batch !== 'GSVM' && cb !== rule.batch) return false;
      }
      if (rule.gender !== 'All' && String(c.gender || '').toLowerCase() !== rule.gender.toLowerCase()) {
        return false;
      }
      return true;
    };

    const remaining = poolRes.rows
      .filter((r) => !rules.length || rules.some((rule) => matchesRule(r, rule)))
      .map((r) => ({
        ...r,
        segLower: String(r.segment || 'General').trim().toLowerCase(),
        prioRank: getPriorityRankForContact(r, priorityOrder),
        calledInEvent: r.latest_outcome ? 1 : 0,
      }));

    const genderRank = (callerGender, contactGender) => {
      if (callerGender === 'Female') {
        return contactGender === 'Female' ? 1 : contactGender === 'Unknown' ? 2 : 3;
      }
      return contactGender === 'Male' ? 1 : contactGender === 'Unknown' ? 2 : 3;
    };

    const assignedContactIds = [];
    const assignedCallerIds = [];

    // Pass 1: Give each ticked caller their own previous contacts first (Same-Caller priority)
    const callerById = new Map(selectedCallers.map((ca) => [ca.id, ca]));
    remaining.sort((a, b) => {
      const pa = (a.is_priority ? 0 : 100) + (a.prioRank || 99);
      const pb = (b.is_priority ? 0 : 100) + (b.prioRank || 99);
      return pa - pb || a.id - b.id;
    });
    for (let i = remaining.length - 1; i >= 0; i -= 1) {
      const c = remaining[i];
      const prevCaller = c.last_caller_id ? callerById.get(c.last_caller_id) : null;
      if (prevCaller && (prevCaller.allowAny || prevCaller.lowerSegs.includes(c.segLower))) {
        assignedContactIds.push(c.id);
        assignedCallerIds.push(prevCaller.id);
        prevCaller.assignedCount += 1;
        remaining.splice(i, 1);
      }
    }

    // Pass 2: Balanced round-robin for remaining pool (lowest assignedCount picks next)
    let progress = true;
    while (progress && remaining.length > 0) {
      progress = false;
      const orderedCallers = [...selectedCallers].sort((a, b) => a.assignedCount - b.assignedCount || a.id - b.id);
      for (const ca of orderedCallers) {
        let bestIdx = -1;
        let bestKey = null;
        for (let i = 0; i < remaining.length; i += 1) {
          const c = remaining[i];
          if (!ca.allowAny && !ca.lowerSegs.includes(c.segLower)) continue;
          const prio = (c.is_priority ? 0 : 100) + (c.prioRank || 99);
          const gRank = genderRank(ca.gender, c.gender);
          const called = c.calledInEvent;
          const key = [prio, gRank, called, c.id];
          if (
            !bestKey ||
            key[0] < bestKey[0] ||
            (key[0] === bestKey[0] && key[1] < bestKey[1]) ||
            (key[0] === bestKey[0] && key[1] === bestKey[1] && key[2] < bestKey[2]) ||
            (key[0] === bestKey[0] && key[1] === bestKey[1] && key[2] === bestKey[2] && key[3] < bestKey[3])
          ) {
            bestKey = key;
            bestIdx = i;
          }
        }
        if (bestIdx !== -1) {
          const picked = remaining.splice(bestIdx, 1)[0];
          assignedContactIds.push(picked.id);
          assignedCallerIds.push(ca.id);
          ca.assignedCount += 1;
          progress = true;
          break;
        }
      }
    }

    if (assignedContactIds.length > 0) {
      await client.query(
        `UPDATE contacts c
         SET assigned_caller_id = a.caller_id,
             assigned_date = $3::date,
             updated_at = NOW()
         FROM UNNEST($1::int[], $2::int[]) AS a(contact_id, caller_id)
         WHERE c.id = a.contact_id`,
        [assignedContactIds, assignedCallerIds, todayIST]
      );
    }

    await client.query('COMMIT');
    res.json({
      ok: true,
      totalAssigned: assignedContactIds.length,
      breakdown: selectedCallers.map((ca) => ({ id: ca.id, name: ca.name, count: ca.assignedCount })),
    });
  } catch (err) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});

app.post('/api/admin/callers/rearrange', requireAdmin, async (req, res) => {
  const callerIds = Array.isArray(req.body?.callerIds)
    ? [...new Set(req.body.callerIds.map(Number).filter((n) => Number.isInteger(n) && n > 0))]
    : [];
  if (!callerIds.length) {
    return res.status(400).json({ error: 'Tick at least one present caller to rearrange.' });
  }
  const pool = getPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const todayIST = getTodayIST();
    const activeEvent = await getActiveEvent(client);

    const callersRes = await client.query(
      'SELECT id, name, segments FROM callers WHERE id = ANY($1::int[]) AND is_active = TRUE',
      [callerIds]
    );
    const callerMap = new Map();
    for (const ca of callersRes.rows) {
      const lowerSegs = (ca.segments || ['General']).map((s) => String(s).trim().toLowerCase());
      const allowAny = lowerSegs.includes('any') || lowerSegs.includes('all') || lowerSegs.includes('*');
      callerMap.set(ca.id, { id: ca.id, name: ca.name, lowerSegs, allowAny, received: 0 });
    }
    if (!callerMap.size) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'No active callers selected.' });
    }

    const pendingRes = await client.query(
      `SELECT c.id, c.segment, c.last_caller_id, c.assigned_caller_id
       FROM contacts c
       WHERE c.is_archived = FALSE
         AND c.assigned_date = $1::date
         AND c.assigned_caller_id IS NOT NULL
         AND c.last_caller_id = ANY($2::int[])
         AND c.assigned_caller_id <> c.last_caller_id
         AND NOT EXISTS (
           SELECT 1 FROM call_logs ltoday
           WHERE ltoday.contact_id = c.id
             AND ltoday.event_id = $3
             AND (ltoday.created_at AT TIME ZONE 'Asia/Kolkata')::date = $1::date
         )
       FOR UPDATE OF c SKIP LOCKED`,
      [todayIST, [...callerMap.keys()], activeEvent.id]
    );

    const moveContactIds = [];
    const moveTargetIds = [];
    for (const row of pendingRes.rows) {
      const target = callerMap.get(row.last_caller_id);
      if (!target) continue;
      const segLower = String(row.segment || 'General').trim().toLowerCase();
      if (!target.allowAny && !target.lowerSegs.includes(segLower)) continue;
      moveContactIds.push(row.id);
      moveTargetIds.push(target.id);
      target.received += 1;
    }

    if (moveContactIds.length > 0) {
      await client.query(
        `UPDATE contacts c
         SET assigned_caller_id = m.target_id,
             updated_at = NOW()
         FROM UNNEST($1::int[], $2::int[]) AS m(contact_id, target_id)
         WHERE c.id = m.contact_id`,
        [moveContactIds, moveTargetIds]
      );
    }

    await client.query('COMMIT');
    res.json({
      ok: true,
      movedCount: moveContactIds.length,
      breakdown: [...callerMap.values()].filter((c) => c.received > 0).map((c) => ({ name: c.name, count: c.received })),
    });
  } catch (err) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});

app.post('/api/admin/callers/:id/assign-auto', requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  const count = Math.min(Math.max(Number(req.body?.count) || 10, 1), 100);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid caller ID.' });
  try {
    const result = await pullContactsForCaller(getPool(), id, count);
    if (result.errorStatus) return res.status(result.errorStatus).json({ error: result.error });
    res.json({ ok: true, assignedCount: result.pulledCount });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/callers/:id/release', requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const count = Number(req.body?.count);
    const pool = getPool();
    let result;
    if (Number.isInteger(count) && count > 0) {
      result = await pool.query(
        `WITH to_release AS (
           SELECT id FROM contacts
           WHERE assigned_caller_id = $1
           ORDER BY updated_at DESC, id DESC
           LIMIT $2
         )
         UPDATE contacts c
         SET assigned_caller_id = NULL, assigned_date = NULL, updated_at = NOW()
         FROM to_release tr
         WHERE c.id = tr.id`,
        [id, count]
      );
    } else {
      result = await pool.query(
        `UPDATE contacts
         SET assigned_caller_id = NULL, assigned_date = NULL, updated_at = NOW()
         WHERE assigned_caller_id = $1`,
        [id]
      );
    }
    res.json({ ok: true, releasedCount: result.rowCount });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/contacts', requireAdmin, async (req, res) => {
  try {
    const name = String(req.body?.name || '').trim() || 'Unnamed Contact';
    const phone = normalizePhone(req.body?.phone);
    if (!phone) return res.status(400).json({ error: 'Valid 10-digit phone number is required.' });
    const gender = normalizeGender(req.body?.gender);
    const segment = normalizeSegment(req.body?.segment);
    const isPriority = Boolean(req.body?.isPriority);
    const importedHistory = String(req.body?.importedHistory || '').trim();

    const pool = getPool();
    const result = await pool.query(
      `INSERT INTO contacts (name, phone, gender, segment, is_priority, imported_history)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING *`,
      [name, phone, gender, segment, isPriority, importedHistory]
    );
    res.json({ ok: true, contact: result.rows[0] });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/admin/contacts/bulk', requireAdmin, async (req, res) => {
  try {
    const { contactIds = [], action, callerId, batch } = req.body || {};
    const ids = contactIds.map(Number).filter(Number.isInteger);
    if (!ids.length) return res.status(400).json({ error: 'Select at least one contact.' });

    const pool = getPool();
    const todayIST = getTodayIST();

    if (action === 'mark_priority') {
      await pool.query('UPDATE contacts SET is_priority = TRUE, updated_at = NOW() WHERE id = ANY($1::int[])', [ids]);
    } else if (action === 'unmark_priority') {
      await pool.query('UPDATE contacts SET is_priority = FALSE, updated_at = NOW() WHERE id = ANY($1::int[])', [ids]);
    } else if (action === 'archive') {
      await pool.query(
        'UPDATE contacts SET is_archived = TRUE, assigned_caller_id = NULL, assigned_date = NULL, updated_at = NOW() WHERE id = ANY($1::int[])',
        [ids]
      );
    } else if (action === 'unarchive') {
      await pool.query('UPDATE contacts SET is_archived = FALSE, updated_at = NOW() WHERE id = ANY($1::int[])', [ids]);
    } else if (action === 'assign_caller') {
      const cId = Number(callerId);
      if (!Number.isInteger(cId)) return res.status(400).json({ error: 'Select a valid caller.' });
      await pool.query(
        'UPDATE contacts SET assigned_caller_id = $1, assigned_date = $2::date, updated_at = NOW() WHERE id = ANY($3::int[]) AND is_archived = FALSE',
        [cId, todayIST, ids]
      );
    } else if (action === 'unassign') {
      await pool.query(
        'UPDATE contacts SET assigned_caller_id = NULL, assigned_date = NULL, updated_at = NOW() WHERE id = ANY($1::int[])',
        [ids]
      );
    } else if (action === 'set_batch') {
      const nextBatch = String(batch || '').trim().toUpperCase().slice(0, 28);
      await pool.query(
        'UPDATE contacts SET batch = $1, updated_at = NOW() WHERE id = ANY($2::int[])',
        [nextBatch, ids]
      );
    } else if (action === 'delete_permanent') {
      await pool.query('DELETE FROM call_logs WHERE contact_id = ANY($1::int[])', [ids]);
      await pool.query('DELETE FROM contacts WHERE id = ANY($1::int[])', [ids]);
    } else {
      return res.status(400).json({ error: 'Unknown bulk action.' });
    }

    res.json({ ok: true, affected: ids.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Admin overrides or updates a contact's latest response for the selected/active event
app.post('/api/admin/contacts/:id/override-log', requireAdmin, async (req, res) => {
  try {
    const contactId = Number(req.params.id);
    if (!Number.isInteger(contactId)) return res.status(400).json({ error: 'Invalid contact ID.' });
    const { eventId, outcome, isInterested, notInterested, removeFromGroup, note } = req.body || {};
    if (!VALID_OUTCOMES.includes(outcome)) {
      return res.status(400).json({ error: 'Select a valid outcome.' });
    }
    const pool = getPool();
    const activeEvent = await getActiveEvent(pool);
    const targetEventId = Number(eventId) || activeEvent.id;
    const removeFlag = Boolean(removeFromGroup);
    const notIntFlag = removeFlag || Boolean(notInterested) || outcome === 'Not Interested';
    const intFlag = notIntFlag ? false : Boolean(isInterested);

    const latestRes = await pool.query(
      `SELECT id FROM call_logs WHERE contact_id = $1 AND event_id = $2 ORDER BY created_at DESC LIMIT 1`,
      [contactId, targetEventId]
    );
    if (latestRes.rows.length) {
      await pool.query(
        `UPDATE call_logs
         SET outcome = $1, is_interested = $2, not_interested = $3, remove_from_group = $4, note = $5
         WHERE id = $6`,
        [outcome, intFlag, notIntFlag, removeFlag, String(note || '').trim(), latestRes.rows[0].id]
      );
    } else {
      await pool.query(
        `INSERT INTO call_logs
           (event_id, contact_id, caller_id, outcome, is_interested, not_interested, remove_from_group, callback_done, note)
         VALUES ($1, $2, NULL, $3, $4, $5, $6, TRUE, $7)`,
        [targetEventId, contactId, outcome, intFlag, notIntFlag, removeFlag, String(note || '').trim()]
      );
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Admin disregards / deletes a contact's latest response for the selected/active event
app.delete('/api/admin/contacts/:id/latest-log', requireAdmin, async (req, res) => {
  try {
    const contactId = Number(req.params.id);
    if (!Number.isInteger(contactId)) return res.status(400).json({ error: 'Invalid contact ID.' });
    const pool = getPool();
    const activeEvent = await getActiveEvent(pool);
    const targetEventId = Number(req.query.eventId) || activeEvent.id;
    const delRes = await pool.query(
      `DELETE FROM call_logs
       WHERE id = (
         SELECT id FROM call_logs
         WHERE contact_id = $1 AND event_id = $2
         ORDER BY created_at DESC
         LIMIT 1
       )
       RETURNING id`,
      [contactId, targetEventId]
    );
    res.json({ ok: true, deleted: delRes.rowCount });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/admin/events/:id', requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const name = String(req.body?.name || '').trim();
    if (!Number.isInteger(id) || !name) {
      return res.status(400).json({ error: 'Valid event ID and name are required.' });
    }
    const pool = getPool();
    const upd = await pool.query('UPDATE events SET name = $1 WHERE id = $2 RETURNING *', [name, id]);
    if (!upd.rows.length) return res.status(404).json({ error: 'Event not found.' });
    res.json({ event: upd.rows[0] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/events/start', requireAdmin, async (req, res) => {
  const name = String(req.body?.name || '').trim();
  if (!name) return res.status(400).json({ error: 'Please enter a new Event Name.' });

  const pool = getPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('UPDATE events SET is_active = FALSE WHERE is_active = TRUE');
    const created = await client.query(
      'INSERT INTO events (name, is_active) VALUES ($1, TRUE) RETURNING *',
      [name]
    );
    await client.query('UPDATE contacts SET assigned_caller_id = NULL, assigned_date = NULL');
    await client.query('COMMIT');
    res.json({ ok: true, event: created.rows[0] });
  } catch (err) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});

async function parseUploadPayload(body) {
  if (body?.xlsxBase64) {
    const buffer = Buffer.from(body.xlsxBase64, 'base64');
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buffer);
    const ws = wb.worksheets[0];
    if (!ws) return [];
    const rows = [];
    ws.eachRow((row, rowNumber) => {
      const vals = row.values.slice(1).map((v) => (v && typeof v === 'object' && v.text ? v.text : v));
      if (rowNumber === 1) {
        const joined = vals.join(' ').toLowerCase();
        if (joined.includes('phone') || joined.includes('mobile') || joined.includes('name')) return;
      }
      const name = String(vals[0] || '').trim() || 'Unnamed Contact';
      const rawPhone = String(vals[1] || '').trim();
      const phone = normalizePhone(rawPhone);
      const gender = normalizeGender(vals[2]);
      const segment = normalizeSegment(vals[3]);
      const importedHistory = String(vals[4] || '').trim();
      if (!name && !rawPhone) return;
      rows.push({ rowNumber, name, rawPhone, phone, gender, segment, importedHistory });
    });
    return rows;
  }
  return parsePastedContacts(body?.text || '');
}

app.post('/api/admin/import/preview', requireAdmin, async (req, res) => {
  try {
    const rows = await parseUploadPayload(req.body);
    const pool = getPool();
    const existingRes = await pool.query('SELECT phone FROM contacts');
    const existingSet = new Set(existingRes.rows.map((r) => r.phone));
    const preview = buildImportPreview(rows, existingSet);
    res.json({
      totalRows: preview.totalRows,
      validCount: preview.validCount,
      duplicatesSkipped: preview.duplicatesSkipped,
      invalidPhones: preview.invalidPhones,
      missingGender: preview.missingGender,
      sampleValid: preview.sampleValid,
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/admin/import/commit', requireAdmin, async (req, res) => {
  try {
    const rows = await parseUploadPayload(req.body);
    const pool = getPool();
    const existingRes = await pool.query('SELECT phone FROM contacts');
    const existingSet = new Set(existingRes.rows.map((r) => r.phone));
    const preview = buildImportPreview(rows, existingSet);

    if (!preview.validRows.length) {
      return res.json({ ok: true, inserted: 0, duplicatesSkipped: preview.duplicatesSkipped });
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const names = preview.validRows.map((r) => r.name);
      const phones = preview.validRows.map((r) => r.phone);
      const genders = preview.validRows.map((r) => r.gender);
      const segments = preview.validRows.map((r) => r.segment);
      const histories = preview.validRows.map((r) => r.importedHistory);

      const ins = await client.query(
        `INSERT INTO contacts (name, phone, gender, segment, imported_history)
         SELECT * FROM UNNEST($1::text[], $2::text[], $3::text[], $4::text[], $5::text[])
         ON CONFLICT (phone) DO NOTHING`,
        [names, phones, genders, segments, histories]
      );
      const inserted = ins.rowCount;
      await client.query('COMMIT');
      res.json({
        ok: true,
        inserted,
        duplicatesSkipped: preview.duplicatesSkipped,
        invalidPhones: preview.invalidPhones,
        missingGender: preview.missingGender,
      });
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

const APP_LAUNCH_DATE = '2026-12-16';

function sanitizeDateParam(val, fallback) {
  const s = String(val || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return fallback;
  return s < APP_LAUNCH_DATE ? APP_LAUNCH_DATE : s;
}

const OUTCOME_SORT_RANK = {
  Confirmed: 1,
  Maybe: 2,
  'Busy/Outstation': 3,
  'No Answer': 4,
  'Pending (Not Called)': 5,
  'Not Called': 5,
  'Not Interested': 6,
};

function getContactSortRank(row) {
  if (row.not_interested || row.remove_from_group || row.outcome === 'Not Interested') return 6;
  return OUTCOME_SORT_RANK[row.outcome || 'Not Called'] || 5;
}

async function buildScopedReport(pool, { eventId, mode, fromDate, toDate }) {
  const todayIST = getTodayIST();
  const safeMode = ['today', 'range', 'pre_app', 'all'].includes(mode) ? mode : 'today';
  const from = safeMode === 'today' ? todayIST : sanitizeDateParam(fromDate, todayIST);
  let to = safeMode === 'today' ? todayIST : sanitizeDateParam(toDate, todayIST);
  if (to < from) to = from;

  const evRes = await pool.query('SELECT id, name FROM events WHERE id = $1', [eventId]);
  const eventName = evRes.rows[0]?.name || 'Outreach Event';

  if (safeMode === 'today' || safeMode === 'range') {
    const [logsRes, pendingRes] = await Promise.all([
      pool.query(
        `SELECT l.contact_id, c.name, c.phone, c.gender, c.segment, c.is_priority, c.is_archived,
                ca.id AS caller_id, COALESCE(ca.name, 'Admin') AS caller_name,
                l.outcome, l.is_interested, l.not_interested, l.remove_from_group,
                l.callback_time, l.callback_done, l.note, c.imported_history, l.created_at
         FROM call_logs l
         JOIN contacts c ON c.id = l.contact_id
         LEFT JOIN callers ca ON ca.id = l.caller_id
         WHERE l.event_id = $1
           AND (l.created_at AT TIME ZONE 'Asia/Kolkata')::date BETWEEN $2::date AND $3::date
         ORDER BY l.created_at DESC`,
        [eventId, from, to]
      ),
      pool.query(
        `SELECT c.id AS contact_id, c.name, c.phone, c.gender, c.segment, COALESCE(c.batch, '') AS batch, c.is_priority, c.is_archived,
                ca.id AS caller_id, ca.name AS caller_name, c.assigned_date, c.imported_history
         FROM contacts c
         JOIN callers ca ON ca.id = c.assigned_caller_id
         WHERE c.assigned_caller_id IS NOT NULL
           AND c.assigned_date BETWEEN $1::date AND $2::date
           AND c.is_archived = FALSE
         ORDER BY ca.name ASC, c.is_priority DESC, c.id ASC`,
        [from, to]
      ),
    ]);

    const logs = logsRes.rows;
    const pending = pendingRes.rows;

    const latestByContact = new Map();
    const callerMap = new Map();
    const ensureCaller = (name) => {
      if (!callerMap.has(name)) {
        callerMap.set(name, {
          caller: name,
          calledSet: new Set(),
          pendingCount: 0,
          Confirmed: 0,
          Maybe: 0,
          'Busy/Outstation': 0,
          'No Answer': 0,
          notInterested: 0,
          removeGroup: 0,
          callbacks: 0,
        });
      }
      return callerMap.get(name);
    };

    for (const l of logs) {
      if (!latestByContact.has(l.contact_id)) {
        latestByContact.set(l.contact_id, l);
      }
      const st = ensureCaller(l.caller_name);
      if (!st.calledSet.has(l.contact_id)) {
        st.calledSet.add(l.contact_id);
        if (l.not_interested || l.outcome === 'Not Interested') {
          st.notInterested += 1;
        } else if (st[l.outcome] !== undefined) {
          st[l.outcome] += 1;
        }
        if (l.remove_from_group) st.removeGroup += 1;
        if (l.callback_time && !l.callback_done) st.callbacks += 1;
      }
    }

    for (const p of pending) {
      const st = ensureCaller(p.caller_name);
      st.pendingCount += 1;
    }

    const perCaller = [...callerMap.values()]
      .map((st) => {
        const called = st.calledSet.size;
        const pend = st.pendingCount;
        const netAssigned = called + pend;
        return {
          caller: st.caller,
          netAssigned,
          called,
          pending: pend,
          pct: netAssigned ? Number(((called / netAssigned) * 100).toFixed(1)) : 0,
          Confirmed: st.Confirmed,
          Maybe: st.Maybe,
          'Busy/Outstation': st['Busy/Outstation'],
          'No Answer': st['No Answer'],
          notInterested: st.notInterested,
          removeGroup: st.removeGroup,
          callbacks: st.callbacks,
        };
      })
      .sort((a, b) => b.netAssigned - a.netAssigned);

    const uniqueCalled = latestByContact.size;
    const totalPending = pending.length;
    const totalNetAssigned = uniqueCalled + totalPending;
    const outcomes = { Confirmed: 0, Maybe: 0, 'Busy/Outstation': 0, 'No Answer': 0, notInterested: 0, removeGroup: 0, callbacks: 0 };
    for (const l of latestByContact.values()) {
      if (l.not_interested || l.outcome === 'Not Interested') {
        outcomes.notInterested += 1;
      } else if (outcomes[l.outcome] !== undefined) {
        outcomes[l.outcome] += 1;
      }
      if (l.remove_from_group) outcomes.removeGroup += 1;
      if (l.callback_time && !l.callback_done) outcomes.callbacks += 1;
    }

    // Build unified auto-sorted contacts list (Called + Pending)
    const unifiedRows = [];
    for (const l of latestByContact.values()) {
      const istTime = new Date(new Date(l.created_at).getTime() + 5.5 * 3600 * 1000)
        .toISOString()
        .replace('T', ' ')
        .slice(0, 16);
      unifiedRows.push({
        name: l.name,
        phone: l.phone,
        gender: l.gender,
        segment: l.segment,
        is_priority: l.is_priority,
        caller: l.caller_name,
        outcome: (l.not_interested || l.outcome === 'Not Interested') ? 'Not Interested' : l.outcome,
        is_interested: l.is_interested,
        not_interested: l.not_interested || l.outcome === 'Not Interested',
        remove_from_group: l.remove_from_group,
        note: l.note || '',
        imported_history: l.imported_history || '',
        date_str: istTime,
      });
    }
    for (const p of pending) {
      if (latestByContact.has(p.contact_id)) continue;
      unifiedRows.push({
        name: p.name,
        phone: p.phone,
        gender: p.gender,
        segment: p.segment,
        is_priority: p.is_priority,
        caller: p.caller_name,
        outcome: 'Pending (Not Called)',
        is_interested: false,
        not_interested: false,
        remove_from_group: false,
        note: '',
        imported_history: p.imported_history || '',
        date_str: String(p.assigned_date || '').slice(0, 10),
      });
    }
    unifiedRows.sort((a, b) => {
      const ra = getContactSortRank(a);
      const rb = getContactSortRank(b);
      if (ra !== rb) return ra - rb;
      return (b.is_priority ? 1 : 0) - (a.is_priority ? 1 : 0);
    });

    const label = safeMode === 'today' || from === to ? from : `${from} to ${to}`;
    const pctDone = totalNetAssigned ? ((uniqueCalled / totalNetAssigned) * 100).toFixed(1) : '0.0';

    const waLines = [
      `*${eventName} — Calling Summary (${label})*`,
      '',
      `Net Assigned: *${totalNetAssigned}*`,
      `Called (Done): *${uniqueCalled}* (${pctDone}%)`,
      `Pending (Not Called): *${totalPending}*`,
      '',
      `Confirmed: ${outcomes.Confirmed} | Maybe: ${outcomes.Maybe}`,
      `Busy: ${outcomes['Busy/Outstation']} | No Answer: ${outcomes['No Answer']}`,
      `Not Interested: ${outcomes.notInterested} | Remove Group: ${outcomes.removeGroup}`,
    ];
    if (perCaller.length) {
      waLines.push('', '*Caller Breakdown (Done / Net Assigned):*');
      for (const c of perCaller) {
        waLines.push(`• ${c.caller}: ${c.called}/${c.netAssigned} (${c.pending} pending, ${c.Confirmed} conf)`);
      }
    }

    return {
      mode: safeMode,
      eventName,
      label,
      from,
      to,
      totals: { netAssigned: totalNetAssigned, called: uniqueCalled, pending: totalPending, pctDone, ...outcomes },
      perCaller,
      unifiedRows,
      whatsappText: waLines.join('\n'),
    };
  }

  // 'pre_app' or 'all'
  const isPreApp = safeMode === 'pre_app';
  const dateFilterSql = isPreApp
    ? `AND (created_at AT TIME ZONE 'Asia/Kolkata')::date < '${APP_LAUNCH_DATE}'::date`
    : '';

  const contactsRes = await pool.query(
    `SELECT c.name, c.phone, c.gender, c.segment, c.is_priority, c.is_archived,
            COALESCE(ll_ca.name, lc.name, 'Unassigned') AS caller_name,
            ll.outcome, ll.is_interested, ll.not_interested, ll.remove_from_group,
            ll.note, ll.created_at, c.imported_history
     FROM contacts c
     LEFT JOIN callers lc ON lc.id = c.last_caller_id
     LEFT JOIN LATERAL (
       SELECT caller_id, outcome, is_interested, not_interested, remove_from_group, note, created_at
       FROM call_logs
       WHERE contact_id = c.id AND event_id = $1 ${dateFilterSql}
       ORDER BY created_at DESC
       LIMIT 1
     ) ll ON TRUE
     LEFT JOIN callers ll_ca ON ll_ca.id = ll.caller_id
     WHERE c.is_archived = FALSE
     ORDER BY c.is_priority DESC, c.id ASC`,
    [eventId]
  );

  const summaryCounts = {
    Confirmed: 0,
    Maybe: 0,
    'Busy/Outstation': 0,
    'No Answer': 0,
    'Not Interested': 0,
    'Not Called': 0,
  };
  let interestedTotal = 0;
  let notInterestedTotal = 0;
  let removeGroupTotal = 0;
  const activeTotal = contactsRes.rows.length;

  const callerMap = new Map();
  const ensureCaller = (name) => {
    if (!callerMap.has(name)) {
      callerMap.set(name, {
        caller: name,
        netAssigned: 0,
        called: 0,
        pending: 0,
        Confirmed: 0,
        Maybe: 0,
        'Busy/Outstation': 0,
        'No Answer': 0,
        notInterested: 0,
      });
    }
    return callerMap.get(name);
  };

  const unifiedRows = contactsRes.rows.map((c) => {
    const isNI = Boolean(c.not_interested || c.outcome === 'Not Interested');
    const displayOutcome = isNI ? 'Not Interested' : (c.outcome || 'Not Called');
    if (summaryCounts[displayOutcome] !== undefined) summaryCounts[displayOutcome] += 1;
    if (c.is_interested) interestedTotal += 1;
    if (isNI) notInterestedTotal += 1;
    if (c.remove_from_group) removeGroupTotal += 1;

    const st = ensureCaller(c.caller_name || 'Unassigned');
    st.netAssigned += 1;
    if (c.outcome) {
      st.called += 1;
      if (isNI) st.notInterested += 1;
      else if (st[displayOutcome] !== undefined) st[displayOutcome] += 1;
    } else {
      st.pending += 1;
    }

    const istTime = c.created_at
      ? new Date(new Date(c.created_at).getTime() + 5.5 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 16)
      : '';

    return {
      name: c.name,
      phone: c.phone,
      gender: c.gender,
      segment: c.segment,
      is_priority: c.is_priority,
      caller: c.caller_name || '',
      outcome: displayOutcome,
      is_interested: c.is_interested,
      not_interested: isNI,
      remove_from_group: c.remove_from_group,
      note: c.note || '',
      imported_history: c.imported_history || '',
      date_str: istTime,
    };
  });

  unifiedRows.sort((a, b) => {
    const ra = getContactSortRank(a);
    const rb = getContactSortRank(b);
    if (ra !== rb) return ra - rb;
    return (b.is_priority ? 1 : 0) - (a.is_priority ? 1 : 0);
  });

  const perCaller = [...callerMap.values()]
    .map((st) => ({
      ...st,
      pct: st.netAssigned ? Number(((st.called / st.netAssigned) * 100).toFixed(1)) : 0,
    }))
    .sort((a, b) => b.netAssigned - a.netAssigned);

  const label = isPreApp ? `Pre-App Baseline (Before ${APP_LAUNCH_DATE})` : 'Full Event Master';
  const waLines = [
    `*${eventName} — ${label}*`,
    '',
    `Active Contacts: *${activeTotal}*`,
    `Confirmed: *${summaryCounts.Confirmed}* | Maybe: *${summaryCounts.Maybe}*`,
    `Busy: ${summaryCounts['Busy/Outstation']} | No Answer: ${summaryCounts['No Answer']} | Not Called: ${summaryCounts['Not Called']}`,
    `Not Interested: ${notInterestedTotal} | Remove Group: ${removeGroupTotal}`,
  ];

  return {
    mode: safeMode,
    eventName,
    label,
    summaryCounts,
    activeTotal,
    interestedTotal,
    notInterestedTotal,
    removeGroupTotal,
    perCaller,
    unifiedRows,
    whatsappText: waLines.join('\n'),
  };
}

app.get('/api/admin/report-summary', requireAdmin, async (req, res) => {
  try {
    const pool = getPool();
    const activeEvent = await getActiveEvent(pool);
    const eventId = Number(req.query.eventId) || activeEvent.id;
    const report = await buildScopedReport(pool, {
      eventId,
      mode: req.query.mode || 'today',
      fromDate: req.query.from,
      toDate: req.query.to,
    });
    res.json({
      mode: report.mode,
      label: report.label,
      whatsappText: report.whatsappText,
      totals: report.totals || null,
      perCaller: report.perCaller || null,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/admin/export', requireAdmin, async (req, res) => {
  try {
    const pool = getPool();
    const activeEvent = await getActiveEvent(pool);
    const eventId = Number(req.query.eventId) || activeEvent.id;
    const report = await buildScopedReport(pool, {
      eventId,
      mode: req.query.mode || 'today',
      fromDate: req.query.from,
      toDate: req.query.to,
    });

    const wb = new ExcelJS.Workbook();
    const HEADER_FILL = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF4B5B91' } };
    const SUB_FILL = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEDEFF8' } };
    const HEADER_FONT = { bold: true, color: { argb: 'FFFFFFFF' }, size: 11 };
    const THIN_BORDER = {
      top: { style: 'thin', color: { argb: 'FFE5E7EB' } },
      bottom: { style: 'thin', color: { argb: 'FFE5E7EB' } },
      left: { style: 'thin', color: { argb: 'FFE5E7EB' } },
      right: { style: 'thin', color: { argb: 'FFE5E7EB' } },
    };
    const OUTCOME_COLORS = {
      Confirmed: 'FFE6F4EA',
      Maybe: 'FFFEF7E0',
      'Busy/Outstation': 'FFE8F0FE',
      'No Answer': 'FFFDEBD0',
      'Not Interested': 'FFFCE8E6',
      'Pending (Not Called)': 'FFF3E8FD',
      'Not Called': 'FFF3E8FD',
    };

    const styleHeaderRow = (ws, rowNum, colCount, applyFilter = false) => {
      const hr = ws.getRow(rowNum);
      hr.height = 25;
      for (let i = 1; i <= colCount; i += 1) {
        const cell = hr.getCell(i);
        cell.fill = HEADER_FILL;
        cell.font = HEADER_FONT;
        cell.alignment = { vertical: 'middle', horizontal: 'left' };
      }
      if (applyFilter) {
        ws.views = [{ state: 'frozen', ySplit: rowNum }];
        ws.autoFilter = { from: { row: rowNum, column: 1 }, to: { row: rowNum, column: colCount } };
      }
    };

    // ===== TAB 1: SUMMARY (Executive Summary + Caller-wise Summary Below) =====
    const wsSum = wb.addWorksheet('Summary');
    wsSum.columns = [
      { key: 'c1', width: 32 },
      { key: 'c2', width: 14 },
      { key: 'c3', width: 14 },
      { key: 'c4', width: 14 },
      { key: 'c5', width: 14 },
      { key: 'c6', width: 12 },
      { key: 'c7', width: 10 },
      { key: 'c8', width: 10 },
      { key: 'c9', width: 12 },
      { key: 'c10', width: 14 },
    ];

    const titleRow = wsSum.addRow([`${report.eventName} — Outreach Summary (${report.label})`]);
    titleRow.font = { bold: true, size: 13, color: { argb: 'FF1E3A5F' } };
    titleRow.height = 24;
    wsSum.addRow([]);

    const catHead = wsSum.addRow(['Category', 'Count', '% of Total']);
    styleHeaderRow(wsSum, catHead.number, 3, false);

    if (report.mode === 'today' || report.mode === 'range') {
      const t = report.totals;
      const denom = t.netAssigned || 1;
      const pctStr = (n) => `${((n / denom) * 100).toFixed(1)}%`;
      const catRows = [
        ['1. Confirmed', t.Confirmed, pctStr(t.Confirmed), OUTCOME_COLORS.Confirmed],
        ['2. Maybe', t.Maybe, pctStr(t.Maybe), OUTCOME_COLORS.Maybe],
        ['3. Busy / Outstation', t['Busy/Outstation'], pctStr(t['Busy/Outstation']), OUTCOME_COLORS['Busy/Outstation']],
        ['4. No Answer', t['No Answer'], pctStr(t['No Answer']), OUTCOME_COLORS['No Answer']],
        ['5. Not Interested', t.notInterested, pctStr(t.notInterested), OUTCOME_COLORS['Not Interested']],
        ['6. Pending (Not Called)', t.pending, pctStr(t.pending), OUTCOME_COLORS['Pending (Not Called)']],
      ];
      for (const [label, count, pct, fillArgb] of catRows) {
        const r = wsSum.addRow([label, count, pct]);
        r.height = 22;
        for (let i = 1; i <= 3; i += 1) {
          const cell = r.getCell(i);
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: fillArgb } };
          cell.border = THIN_BORDER;
          cell.alignment = { vertical: 'middle' };
        }
      }
      const totR = wsSum.addRow(['Total Net Assigned (Called + Pending)', t.netAssigned, '100.0%']);
      totR.height = 24;
      totR.font = { bold: true };
      for (let i = 1; i <= 3; i += 1) {
        totR.getCell(i).fill = SUB_FILL;
        totR.getCell(i).border = THIN_BORDER;
        totR.getCell(i).alignment = { vertical: 'middle' };
      }
      const remR = wsSum.addRow(['Flagged: Remove from Group', t.removeGroup, pctStr(t.removeGroup)]);
      remR.height = 21;
      for (let i = 1; i <= 3; i += 1) remR.getCell(i).border = THIN_BORDER;
    } else {
      const denom = report.activeTotal || 1;
      const pctStr = (n) => `${((n / denom) * 100).toFixed(1)}%`;
      const sc = report.summaryCounts;
      const catRows = [
        ['1. Confirmed', sc.Confirmed, pctStr(sc.Confirmed), OUTCOME_COLORS.Confirmed],
        ['2. Maybe', sc.Maybe, pctStr(sc.Maybe), OUTCOME_COLORS.Maybe],
        ['3. Busy / Outstation', sc['Busy/Outstation'], pctStr(sc['Busy/Outstation']), OUTCOME_COLORS['Busy/Outstation']],
        ['4. No Answer', sc['No Answer'], pctStr(sc['No Answer']), OUTCOME_COLORS['No Answer']],
        ['5. Not Interested', sc['Not Interested'], pctStr(sc['Not Interested']), OUTCOME_COLORS['Not Interested']],
        ['6. Not Called', sc['Not Called'], pctStr(sc['Not Called']), OUTCOME_COLORS['Not Called']],
      ];
      for (const [label, count, pct, fillArgb] of catRows) {
        const r = wsSum.addRow([label, count, pct]);
        r.height = 22;
        for (let i = 1; i <= 3; i += 1) {
          const cell = r.getCell(i);
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: fillArgb } };
          cell.border = THIN_BORDER;
          cell.alignment = { vertical: 'middle' };
        }
      }
      const totR = wsSum.addRow(['Total Active Contacts', report.activeTotal, '100.0%']);
      totR.height = 24;
      totR.font = { bold: true };
      for (let i = 1; i <= 3; i += 1) {
        totR.getCell(i).fill = SUB_FILL;
        totR.getCell(i).border = THIN_BORDER;
        totR.getCell(i).alignment = { vertical: 'middle' };
      }
      const intR = wsSum.addRow(['Interested in Future Events', report.interestedTotal, pctStr(report.interestedTotal)]);
      const remR = wsSum.addRow(['Flagged: Remove from Group', report.removeGroupTotal, pctStr(report.removeGroupTotal)]);
      [intR, remR].forEach((r) => {
        r.height = 21;
        for (let i = 1; i <= 3; i += 1) r.getCell(i).border = THIN_BORDER;
      });
    }

    // Caller-wise Summary right below on Tab 1
    wsSum.addRow([]);
    const callerSec = wsSum.addRow(['Caller-wise Breakdown']);
    callerSec.font = { bold: true, size: 12, color: { argb: 'FF1E3A5F' } };
    const ch = wsSum.addRow([
      'Caller',
      'Net Assigned',
      'Called',
      'Pending',
      'Done %',
      'Confirmed',
      'Maybe',
      'Busy',
      'No Answer',
      'Not Interested',
    ]);
    styleHeaderRow(wsSum, ch.number, 10, false);

    for (const p of report.perCaller || []) {
      const r = wsSum.addRow([
        p.caller,
        p.netAssigned,
        p.called,
        p.pending,
        `${p.pct}%`,
        p.Confirmed,
        p.Maybe,
        p['Busy/Outstation'],
        p['No Answer'],
        p.notInterested,
      ]);
      r.height = 21;
      for (let i = 1; i <= 10; i += 1) {
        r.getCell(i).border = THIN_BORDER;
        r.getCell(i).alignment = { vertical: 'middle' };
      }
    }

    // ===== TAB 2: CONTACTS (Single Auto-Sorted, Color-Coded View) =====
    const ws2 = wb.addWorksheet('Contacts');
    ws2.columns = [
      { header: 'S. No.', key: 'sno', width: 8 },
      { header: 'Name', key: 'name', width: 24 },
      { header: 'Phone', key: 'phone', width: 15 },
      { header: 'Gender', key: 'gender', width: 10 },
      { header: 'Segment', key: 'segment', width: 12 },
      { header: 'Priority', key: 'priority', width: 10 },
      { header: 'Caller', key: 'caller', width: 16 },
      { header: 'Outcome', key: 'outcome', width: 20 },
      { header: 'Interested', key: 'interested', width: 11 },
      { header: 'Remove Group', key: 'remove', width: 13 },
      { header: 'Updated (IST)', key: 'date', width: 18 },
      { header: 'Latest Note / History', key: 'note', width: 44 },
    ];
    styleHeaderRow(ws2, 1, 12, true);
    ws2.getColumn('phone').numFmt = '@';

    (report.unifiedRows || []).forEach((c, i) => {
      const displayNote = c.note || c.imported_history || '';
      const row = ws2.addRow({
        sno: i + 1,
        name: c.name,
        phone: String(c.phone),
        gender: c.gender,
        segment: c.segment,
        priority: c.is_priority ? 'Yes' : '',
        caller: c.caller || '',
        outcome: c.outcome,
        interested: c.is_interested ? 'Yes' : '',
        remove: c.remove_from_group ? 'Yes' : '',
        date: c.date_str || '',
        note: displayNote,
      });
      row.height = displayNote.length > 100 ? 40 : displayNote.length > 50 ? 28 : 22;
      const fillArgb = (c.remove_from_group || c.not_interested)
        ? OUTCOME_COLORS['Not Interested']
        : (OUTCOME_COLORS[c.outcome] || 'FFFFFFFF');
      row.eachCell({ includeEmpty: true }, (cell, colNum) => {
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: fillArgb } };
        cell.border = THIN_BORDER;
        cell.alignment = { vertical: 'middle', wrapText: colNum === 12 };
      });
    });

    const fileSuffix =
      report.mode === 'today'
        ? `Today_${report.from}`
        : report.mode === 'range'
          ? `${report.from}_to_${report.to}`
          : report.mode === 'pre_app'
            ? 'PreApp_Baseline'
            : `Full_Master_${getTodayIST()}`;

    const buf = await wb.xlsx.writeBuffer();
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="Outreach_${fileSuffix}.xlsx"`
    );
    res.send(Buffer.from(buf));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = app;
