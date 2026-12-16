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
    `SELECT c.id, c.name, c.phone, c.gender, c.segment, c.is_priority, c.is_archived,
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
    const [activeEvent, callersRes] = await Promise.all([
      getActiveEvent(pool),
      pool.query('SELECT id, name, gender, segments FROM callers WHERE is_active = TRUE ORDER BY name ASC'),
    ]);
    res.json({
      activeEvent,
      callers: callersRes.rows,
      todayIST: getTodayIST(),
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
    const cur = await pool.query('SELECT id, name, gender, segment FROM contacts WHERE id = $1', [id]);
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

    const updated = await pool.query(
      `UPDATE contacts
       SET name = $1, gender = $2, segment = $3, updated_at = NOW()
       WHERE id = $4
       RETURNING id, name, phone, gender, segment`,
      [nextName, nextGender, nextSegment, id]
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
           SELECT c.id AS contact_id, c.name, c.phone, c.gender, c.segment, c.is_priority,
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
                  c.id AS contact_id, c.name, c.phone, c.gender, c.segment, c.is_priority,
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
                (c.last_caller_id = $1) AS is_same_caller,
                EXISTS (
                  SELECT 1 FROM call_logs l0
                  WHERE l0.contact_id = c.id AND l0.event_id = $3
                ) AS called_in_event
         FROM contacts c
         LEFT JOIN callers lc ON lc.id = c.last_caller_id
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
         ORDER BY gender_rank ASC, c.is_priority DESC, is_same_caller DESC, called_in_event ASC, c.id ASC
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
    const urgentMode = await getUrgentMode(pool);
    const sitePaused = await isSitePaused(pool);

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
      `SELECT c.id, c.name, c.phone, c.gender, c.segment, c.is_priority, c.is_archived,
              c.imported_history, c.last_caller_id, lc.name AS last_caller_name,
              c.assigned_caller_id, ac.name AS assigned_caller_name, c.assigned_date,
              ll.outcome AS event_outcome,
              ll.is_interested AS event_interested,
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
      interested = 'false',
      removeGroup = 'false',
      priority = 'false',
      assignedOnly = 'false',
      showArchived = 'false',
      search = '',
    } = req.query;

    const q = String(search || '').trim().toLowerCase();
    const filtered = allContacts.filter((c) => {
      if (showArchived !== 'true' && c.is_archived) return false;
      if (segment !== 'ALL' && c.segment.toLowerCase() !== String(segment).toLowerCase()) return false;
      if (outcome === 'NOT_CALLED' && c.event_outcome) return false;
      if (outcome === 'Not Interested' && c.event_outcome !== 'Not Interested' && !c.event_not_interested) return false;
      if (outcome !== 'ALL' && outcome !== 'NOT_CALLED' && outcome !== 'Not Interested' && c.event_outcome !== outcome) return false;
      if (interested === 'true' && !c.event_interested) return false;
      if (removeGroup === 'true' && !c.event_remove_group) return false;
      if (priority === 'true' && !c.is_priority) return false;
      if (assignedOnly === 'true' && !c.assigned_caller_name) return false;
      if (q) {
        const hay = `${c.name} ${c.phone} ${c.segment} ${c.event_note || ''}`.toLowerCase();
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
      todayIST,
      stats,
      callers: callersRes.rows,
      segments: segmentsRes.rows.map((r) => r.segment),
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
  const poolMode = req.body?.poolMode === 'all_eligible' ? 'all_eligible' : 'no_answer_only';
  if (!callerIds.length) {
    return res.status(400).json({ error: 'Select at least one active caller.' });
  }

  const pool = getPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const todayIST = getTodayIST();
    const activeEvent = await getActiveEvent(client);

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
      `SELECT c.id, c.gender, c.segment, c.is_priority, c.last_caller_id,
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
           $4::text = 'all_eligible'
           OR ll.outcome IS NULL
           OR ll.outcome = 'No Answer'
         )
       ORDER BY c.id ASC
       FOR UPDATE OF c SKIP LOCKED`,
      [activeEvent.id, todayIST, TERMINAL_OUTCOMES, poolMode]
    );

    const remaining = poolRes.rows.map((r) => ({
      ...r,
      segLower: String(r.segment || 'General').trim().toLowerCase(),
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

    // Round-robin distribution obeying GSVM segment lock, Gender Priority & Same-Caller preference
    let progress = true;
    while (progress && remaining.length > 0) {
      progress = false;
      for (const ca of selectedCallers) {
        let bestIdx = -1;
        let bestKey = null;
        for (let i = 0; i < remaining.length; i += 1) {
          const c = remaining[i];
          if (!ca.allowAny && !ca.lowerSegs.includes(c.segLower)) continue;
          const gRank = genderRank(ca.gender, c.gender);
          const prio = c.is_priority ? 0 : 1;
          const same = c.last_caller_id === ca.id ? 0 : 1;
          const called = c.calledInEvent;
          const key = [gRank, prio, same, called, c.id];
          if (
            !bestKey ||
            key[0] < bestKey[0] ||
            (key[0] === bestKey[0] && key[1] < bestKey[1]) ||
            (key[0] === bestKey[0] && key[1] === bestKey[1] && key[2] < bestKey[2]) ||
            (key[0] === bestKey[0] && key[1] === bestKey[1] && key[2] === bestKey[2] && key[3] < bestKey[3]) ||
            (key[0] === bestKey[0] && key[1] === bestKey[1] && key[2] === bestKey[2] && key[3] === bestKey[3] && key[4] < bestKey[4])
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
    const { contactIds = [], action, callerId } = req.body || {};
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
        `SELECT e.name AS event_name, l.contact_id, c.name AS contact_name, c.phone, c.gender, c.segment,
                ca.id AS caller_id, COALESCE(ca.name, 'Admin') AS caller_name,
                l.outcome, l.is_interested, l.not_interested, l.remove_from_group, l.callback_time, l.callback_done, l.note, l.created_at
         FROM call_logs l
         JOIN events e ON e.id = l.event_id
         JOIN contacts c ON c.id = l.contact_id
         LEFT JOIN callers ca ON ca.id = l.caller_id
         WHERE l.event_id = $1
           AND (l.created_at AT TIME ZONE 'Asia/Kolkata')::date BETWEEN $2::date AND $3::date
         ORDER BY l.created_at DESC`,
        [eventId, from, to]
      ),
      pool.query(
        `SELECT c.id AS contact_id, c.name, c.phone, c.gender, c.segment, c.is_priority,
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

    // Deduplicate latest log per (contact_id, caller_name) in this window for accurate unique-contact counts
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
        if (st[l.outcome] !== undefined) st[l.outcome] += 1;
        if (l.not_interested || l.outcome === 'Not Interested') st.notInterested += 1;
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
      if (outcomes[l.outcome] !== undefined) outcomes[l.outcome] += 1;
      if (l.not_interested || l.outcome === 'Not Interested') outcomes.notInterested += 1;
      if (l.remove_from_group) outcomes.removeGroup += 1;
      if (l.callback_time && !l.callback_done) outcomes.callbacks += 1;
    }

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
      pending,
      logs,
      whatsappText: waLines.join('\n'),
    };
  }

  // 'pre_app' or 'all'
  const isPreApp = safeMode === 'pre_app';
  const dateFilterSql = isPreApp
    ? `AND (created_at AT TIME ZONE 'Asia/Kolkata')::date < '${APP_LAUNCH_DATE}'::date`
    : '';
  const logsDateFilterSql = isPreApp
    ? `AND (l.created_at AT TIME ZONE 'Asia/Kolkata')::date < '${APP_LAUNCH_DATE}'::date`
    : '';

  const [contactsRes, logsRes] = await Promise.all([
    pool.query(
      `SELECT c.name, c.phone, c.gender, c.segment, c.is_priority, c.is_archived,
              lc.name AS last_caller, ll.outcome, ll.is_interested, ll.not_interested, ll.remove_from_group,
              ll.note, c.imported_history
       FROM contacts c
       LEFT JOIN callers lc ON lc.id = c.last_caller_id
       LEFT JOIN LATERAL (
         SELECT outcome, is_interested, not_interested, remove_from_group, note
         FROM call_logs
         WHERE contact_id = c.id AND event_id = $1 ${dateFilterSql}
         ORDER BY created_at DESC
         LIMIT 1
       ) ll ON TRUE
       ORDER BY c.is_archived ASC, c.is_priority DESC, c.id ASC`,
      [eventId]
    ),
    pool.query(
      `SELECT e.name AS event_name, c.name AS contact_name, c.phone, ca.name AS caller_name,
              l.outcome, l.is_interested, l.not_interested, l.remove_from_group, l.callback_time, l.note, l.created_at
       FROM call_logs l
       JOIN events e ON e.id = l.event_id
       JOIN contacts c ON c.id = l.contact_id
       LEFT JOIN callers ca ON ca.id = l.caller_id
       WHERE l.event_id = $1 ${logsDateFilterSql}
       ORDER BY l.created_at DESC`,
      [eventId]
    ),
  ]);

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
  let activeTotal = 0;
  for (const c of contactsRes.rows) {
    if (c.is_archived) continue;
    activeTotal += 1;
    const key = c.outcome || 'Not Called';
    if (summaryCounts[key] !== undefined) summaryCounts[key] += 1;
    if (c.is_interested) interestedTotal += 1;
    if (c.not_interested || c.outcome === 'Not Interested') notInterestedTotal += 1;
    if (c.remove_from_group) removeGroupTotal += 1;
  }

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
    contacts: contactsRes.rows,
    logs: logsRes.rows,
    summaryCounts,
    activeTotal,
    interestedTotal,
    notInterestedTotal,
    removeGroupTotal,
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
    const NAVY_FILL = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E3A5F' } };
    const SUB_FILL = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE2E8F0' } };
    const HEADER_FONT = { bold: true, color: { argb: 'FFFFFFFF' }, size: 11 };
    const THIN_BORDER = {
      top: { style: 'thin', color: { argb: 'FFE5E7EB' } },
      bottom: { style: 'thin', color: { argb: 'FFE5E7EB' } },
      left: { style: 'thin', color: { argb: 'FFE5E7EB' } },
      right: { style: 'thin', color: { argb: 'FFE5E7EB' } },
    };
    const OUTCOME_COLORS = {
      Confirmed: 'FFDCFCE7',
      Maybe: 'FFFEF3C7',
      'Busy/Outstation': 'FFDBEAFE',
      'No Answer': 'FFF3F4F6',
      'Not Interested': 'FFFEE2E2',
      'Not Called': 'FFFFFFFF',
    };

    const styleHeaderRow = (ws, colCount, rowNum = 1, applyFilter = true) => {
      const hr = ws.getRow(rowNum);
      hr.height = 26;
      for (let i = 1; i <= colCount; i += 1) {
        const cell = hr.getCell(i);
        cell.fill = NAVY_FILL;
        cell.font = HEADER_FONT;
        cell.alignment = { vertical: 'middle', horizontal: 'left' };
      }
      if (rowNum === 1) {
        ws.views = [{ state: 'frozen', ySplit: 1 }];
        if (applyFilter) {
          ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: colCount } };
        }
      }
    };

    if (report.mode === 'today' || report.mode === 'range') {
      // Tab 1: Daily / Range Summary (Net Assigned vs Called vs Pending + Per-Caller Breakdown)
      const wsSum = wb.addWorksheet('Summary');
      wsSum.columns = [
        { header: 'Caller / Metric', key: 'c1', width: 26 },
        { header: 'Net Assigned', key: 'c2', width: 14 },
        { header: 'Called (Done)', key: 'c3', width: 14 },
        { header: 'Pending (Not Called)', key: 'c4', width: 18 },
        { header: 'Completion %', key: 'c5', width: 14 },
        { header: 'Confirmed', key: 'c6', width: 12 },
        { header: 'Maybe', key: 'c7', width: 10 },
        { header: 'Busy', key: 'c8', width: 10 },
        { header: 'No Answer', key: 'c9', width: 12 },
        { header: 'Not Int.', key: 'c10', width: 10 },
        { header: 'Remove Group', key: 'c11', width: 14 },
      ];
      styleHeaderRow(wsSum, 11, 1, false);

      const t = report.totals;
      const totRow = wsSum.addRow({
        c1: `TEAM TOTAL (${report.label})`,
        c2: t.netAssigned,
        c3: t.called,
        c4: t.pending,
        c5: `${t.pctDone}%`,
        c6: t.Confirmed,
        c7: t.Maybe,
        c8: t['Busy/Outstation'],
        c9: t['No Answer'],
        c10: t.notInterested,
        c11: t.removeGroup,
      });
      totRow.height = 24;
      totRow.font = { bold: true };
      totRow.eachCell({ includeEmpty: true }, (cell) => {
        cell.fill = SUB_FILL;
        cell.border = THIN_BORDER;
        cell.alignment = { vertical: 'middle' };
      });

      for (const p of report.perCaller) {
        const r = wsSum.addRow({
          c1: p.caller,
          c2: p.netAssigned,
          c3: p.called,
          c4: p.pending,
          c5: `${p.pct}%`,
          c6: p.Confirmed,
          c7: p.Maybe,
          c8: p['Busy/Outstation'],
          c9: p['No Answer'],
          c10: p.notInterested,
          c11: p.removeGroup,
        });
        r.height = 22;
        r.eachCell({ includeEmpty: true }, (cell) => {
          cell.border = THIN_BORDER;
          cell.alignment = { vertical: 'middle' };
        });
      }

      // Tab 2: Pending (Not Called Yet)
      const wsPend = wb.addWorksheet('Pending (Not Called)');
      wsPend.columns = [
        { header: 'Name', key: 'name', width: 24 },
        { header: 'Phone', key: 'phone', width: 15 },
        { header: 'Gender', key: 'gender', width: 11 },
        { header: 'Segment', key: 'segment', width: 13 },
        { header: 'Priority', key: 'priority', width: 10 },
        { header: 'Assigned To', key: 'caller', width: 18 },
        { header: 'Assigned Date', key: 'date', width: 15 },
        { header: 'Imported History', key: 'history', width: 42 },
      ];
      styleHeaderRow(wsPend, 8);
      wsPend.getColumn('phone').numFmt = '@';
      for (const p of report.pending) {
        const r = wsPend.addRow({
          name: p.name,
          phone: String(p.phone),
          gender: p.gender,
          segment: p.segment,
          priority: p.is_priority ? 'Yes' : 'No',
          caller: p.caller_name,
          date: String(p.assigned_date || '').slice(0, 10),
          history: p.imported_history || '',
        });
        r.height = 22;
        r.eachCell({ includeEmpty: true }, (cell, colNum) => {
          cell.border = THIN_BORDER;
          cell.alignment = { vertical: 'middle', wrapText: colNum === 8 };
        });
      }
    } else {
      // Tab 1: Executive Summary (Full Master or Pre-App Baseline)
      const wsSum = wb.addWorksheet(report.mode === 'pre_app' ? 'Baseline Summary' : 'Summary');
      wsSum.columns = [
        { header: 'Category', key: 'cat', width: 28 },
        { header: 'Count', key: 'count', width: 12 },
        { header: '% of Active', key: 'pct', width: 14 },
      ];
      styleHeaderRow(wsSum, 3);
      const pctStr = (n) => (report.activeTotal ? `${((n / report.activeTotal) * 100).toFixed(1)}%` : '0.0%');
      for (const [label, count] of Object.entries(report.summaryCounts)) {
        const r = wsSum.addRow({ cat: label, count, pct: pctStr(count) });
        r.height = 22;
        const fillArgb = OUTCOME_COLORS[label] || 'FFFFFFFF';
        r.eachCell((cell) => {
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: fillArgb } };
          cell.border = THIN_BORDER;
          cell.alignment = { vertical: 'middle' };
        });
      }
      const totRow = wsSum.addRow({ cat: 'Total Active Contacts', count: report.activeTotal, pct: '100.0%' });
      totRow.height = 24;
      totRow.font = { bold: true };
      totRow.eachCell((cell) => {
        cell.fill = SUB_FILL;
        cell.border = THIN_BORDER;
        cell.alignment = { vertical: 'middle' };
      });
      wsSum.addRow({});
      const intRow = wsSum.addRow({ cat: 'Interested in Future Events', count: report.interestedTotal, pct: pctStr(report.interestedTotal) });
      const niRow = wsSum.addRow({ cat: 'Flagged: Not Interested', count: report.notInterestedTotal, pct: pctStr(report.notInterestedTotal) });
      const remRow = wsSum.addRow({ cat: 'Flagged: Remove from Group', count: report.removeGroupTotal, pct: pctStr(report.removeGroupTotal) });
      [intRow, niRow, remRow].forEach((r) => {
        r.height = 22;
        r.eachCell((cell) => {
          cell.border = THIN_BORDER;
          cell.alignment = { vertical: 'middle' };
        });
      });

      // Tab 2: Contacts
      const ws1 = wb.addWorksheet('Contacts');
      ws1.columns = [
        { header: 'Name', key: 'name', width: 24 },
        { header: 'Phone', key: 'phone', width: 15 },
        { header: 'Gender', key: 'gender', width: 11 },
        { header: 'Segment', key: 'segment', width: 14 },
        { header: 'Priority', key: 'priority', width: 10 },
        { header: 'Archived', key: 'archived', width: 10 },
        { header: 'Outcome', key: 'outcome', width: 17 },
        { header: 'Interested', key: 'interested', width: 12 },
        { header: 'Not Interested', key: 'notInt', width: 14 },
        { header: 'Remove Group', key: 'remove', width: 14 },
        { header: 'Last Caller', key: 'lastCaller', width: 18 },
        { header: 'Latest Note', key: 'note', width: 38 },
        { header: 'Imported History', key: 'imported', width: 42 },
      ];
      styleHeaderRow(ws1, 13);
      ws1.getColumn('phone').numFmt = '@';

      for (const c of report.contacts) {
        const outcomeLabel = c.outcome || 'Not Called';
        const row = ws1.addRow({
          name: c.name,
          phone: String(c.phone),
          gender: c.gender,
          segment: c.segment,
          priority: c.is_priority ? 'Yes' : 'No',
          archived: c.is_archived ? 'Yes' : 'No',
          outcome: outcomeLabel,
          interested: c.is_interested ? 'Yes' : '',
          notInt: (c.not_interested || c.outcome === 'Not Interested') ? 'Yes' : '',
          remove: c.remove_from_group ? 'Yes' : '',
          lastCaller: c.last_caller || '',
          note: c.note || '',
          imported: c.imported_history || '',
        });
        const longestText = Math.max(String(c.note || '').length, String(c.imported_history || '').length);
        row.height = longestText > 120 ? 44 : longestText > 55 ? 30 : 22;
        const fillArgb = (c.remove_from_group || c.not_interested)
          ? 'FFFEE2E2'
          : (OUTCOME_COLORS[outcomeLabel] || 'FFFFFFFF');
        row.eachCell({ includeEmpty: true }, (cell, colNum) => {
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: fillArgb } };
          cell.border = THIN_BORDER;
          cell.alignment = { vertical: 'middle', wrapText: colNum >= 12 };
        });
      }
    }

    // Final Tab: Call Logs (for all 4 modes)
    const ws2 = wb.addWorksheet('Call Logs');
    ws2.columns = [
      { header: 'Event', key: 'event', width: 22 },
      { header: 'Contact', key: 'contact', width: 24 },
      { header: 'Phone', key: 'phone', width: 15 },
      { header: 'Caller', key: 'caller', width: 18 },
      { header: 'Outcome', key: 'outcome', width: 17 },
      { header: 'Interested', key: 'interested', width: 12 },
      { header: 'Not Interested', key: 'notInt', width: 14 },
      { header: 'Remove Group', key: 'remove', width: 14 },
      { header: 'Callback Time', key: 'callback', width: 15 },
      { header: 'Note', key: 'note', width: 42 },
      { header: 'Logged At (IST)', key: 'createdAt', width: 20 },
    ];
    styleHeaderRow(ws2, 11);
    ws2.getColumn('phone').numFmt = '@';

    for (const l of report.logs) {
      const istStr = new Date(new Date(l.created_at).getTime() + 5.5 * 3600 * 1000)
        .toISOString()
        .replace('T', ' ')
        .slice(0, 16);
      const row = ws2.addRow({
        event: l.event_name,
        contact: l.contact_name,
        phone: String(l.phone),
        caller: l.caller_name || '',
        outcome: l.outcome,
        interested: l.is_interested ? 'Yes' : '',
        notInt: (l.not_interested || l.outcome === 'Not Interested') ? 'Yes' : '',
        remove: l.remove_from_group ? 'Yes' : '',
        callback: l.callback_time || '',
        note: l.note || '',
        createdAt: istStr,
      });
      row.height = String(l.note || '').length > 60 ? 32 : 22;
      const fillArgb = (l.remove_from_group || l.not_interested)
        ? 'FFFEE2E2'
        : (OUTCOME_COLORS[l.outcome] || 'FFFFFFFF');
      row.eachCell({ includeEmpty: true }, (cell, colNum) => {
        if (colNum === 5 || l.remove_from_group || l.not_interested) {
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: fillArgb } };
        }
        cell.border = THIN_BORDER;
        cell.alignment = { vertical: 'middle', wrapText: colNum === 10 };
      });
    }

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
