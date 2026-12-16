const VALID_OUTCOMES = [
  'Confirmed',
  'Maybe',
  'Busy/Outstation',
  'No Answer',
  'Not Interested',
];

const TERMINAL_OUTCOMES = ['Confirmed', 'Busy/Outstation', 'Not Interested'];

function getTodayIST() {
  const now = new Date();
  const ist = new Date(now.getTime() + 5.5 * 60 * 60 * 1000);
  return ist.toISOString().slice(0, 10);
}

function normalizePhone(raw) {
  if (raw === null || raw === undefined) return '';
  const digits = String(raw).replace(/\D/g, '');
  if (digits.length === 10) return digits;
  if (digits.length === 12 && digits.startsWith('91')) return digits.slice(2);
  if (digits.length === 11 && digits.startsWith('0')) return digits.slice(1);
  if (digits.length > 10 && digits.slice(-10).match(/^[6-9]\d{9}$/)) {
    return digits.slice(-10);
  }
  return '';
}

function normalizeGender(raw) {
  const v = String(raw || '').trim().toLowerCase();
  if (['m', 'male', 'boy', 'man'].includes(v)) return 'Male';
  if (['f', 'female', 'girl', 'woman'].includes(v)) return 'Female';
  return 'Unknown';
}

function normalizeSegment(raw) {
  const v = String(raw || '').trim();
  return v || 'General';
}

function parseSegmentsInput(raw) {
  if (Array.isArray(raw)) {
    const cleaned = raw.map((s) => String(s || '').trim()).filter(Boolean);
    return cleaned.length ? [...new Set(cleaned)] : ['General'];
  }
  const cleaned = String(raw || '')
    .split(/[,;/]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  return cleaned.length ? [...new Set(cleaned)] : ['General'];
}

function genderPriorityRank(callerGender, contactGender) {
  if (callerGender === 'Female') {
    if (contactGender === 'Female') return 1;
    if (contactGender === 'Unknown') return 2;
    return 3;
  }
  if (contactGender === 'Male') return 1;
  if (contactGender === 'Unknown') return 2;
  return 3;
}

function callerCanAccessSegment(callerSegments, contactSegment) {
  const segs = (callerSegments || []).map((s) => String(s).trim().toLowerCase());
  if (segs.includes('any') || segs.includes('all') || segs.includes('*')) return true;
  return segs.includes(String(contactSegment || 'General').trim().toLowerCase());
}

function parseCSVLine(line) {
  const result = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if ((ch === ',' || ch === '\t') && !inQuotes) {
      result.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  result.push(current.trim());
  return result;
}

function parsePastedContacts(text) {
  const lines = String(text || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const rows = [];
  for (let idx = 0; idx < lines.length; idx++) {
    const cols = parseCSVLine(lines[idx]);
    if (idx === 0) {
      const joined = cols.join(' ').toLowerCase();
      if (joined.includes('phone') || joined.includes('mobile') || joined.includes('name')) {
        continue;
      }
    }
    const name = (cols[0] || '').trim() || 'Unnamed Contact';
    const phone = normalizePhone(cols[1] || '');
    const gender = normalizeGender(cols[2] || '');
    const segment = normalizeSegment(cols[3] || '');
    const importedHistory = (cols[4] || '').trim();
    rows.push({
      rowNumber: idx + 1,
      name,
      rawPhone: cols[1] || '',
      phone,
      gender,
      segment,
      importedHistory,
    });
  }
  return rows;
}

function buildImportPreview(rows, existingPhonesSet) {
  const seenInUpload = new Set();
  const valid = [];
  let duplicatesSkipped = 0;
  let invalidPhones = 0;
  let missingGender = 0;

  for (const row of rows) {
    if (!row.phone) {
      invalidPhones++;
      continue;
    }
    if (existingPhonesSet.has(row.phone) || seenInUpload.has(row.phone)) {
      duplicatesSkipped++;
      continue;
    }
    seenInUpload.add(row.phone);
    if (row.gender === 'Unknown') {
      missingGender++;
    }
    valid.push(row);
  }

  return {
    totalRows: rows.length,
    validCount: valid.length,
    duplicatesSkipped,
    invalidPhones,
    missingGender,
    sampleValid: valid.slice(0, 10),
    validRows: valid,
  };
}

module.exports = {
  VALID_OUTCOMES,
  TERMINAL_OUTCOMES,
  getTodayIST,
  normalizePhone,
  normalizeGender,
  normalizeSegment,
  parseSegmentsInput,
  genderPriorityRank,
  callerCanAccessSegment,
  parsePastedContacts,
  buildImportPreview,
};
