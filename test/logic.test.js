const test = require('node:test');
const assert = require('node:assert/strict');
const {
  normalizePhone,
  normalizeGender,
  parseSegmentsInput,
  genderPriorityRank,
  callerCanAccessSegment,
  parsePastedContacts,
  buildImportPreview,
} = require('../lib/helpers');

test('normalizePhone handles 10-digit, +91, 0-prefix, and spaces', () => {
  assert.equal(normalizePhone('9876543210'), '9876543210');
  assert.equal(normalizePhone('+91 98765-43210'), '9876543210');
  assert.equal(normalizePhone('09876543210'), '9876543210');
  assert.equal(normalizePhone('12345'), '');
});

test('genderPriorityRank puts same gender first, unknown second, opposite last', () => {
  assert.equal(genderPriorityRank('Female', 'Female'), 1);
  assert.equal(genderPriorityRank('Female', 'Unknown'), 2);
  assert.equal(genderPriorityRank('Female', 'Male'), 3);

  assert.equal(genderPriorityRank('Male', 'Male'), 1);
  assert.equal(genderPriorityRank('Male', 'Unknown'), 2);
  assert.equal(genderPriorityRank('Male', 'Female'), 3);
});

test('dynamic segments support ANY and case-insensitive matching', () => {
  assert.deepEqual(parseSegmentsInput('GSVM, General, GSVM'), ['GSVM', 'General']);
  assert.equal(callerCanAccessSegment(['GSVM'], 'gsvm'), true);
  assert.equal(callerCanAccessSegment(['GSVM'], 'General'), false);
  assert.equal(callerCanAccessSegment(['ANY'], 'IITK'), true);
});

test('import preview catches duplicates, invalid phones, and missing gender', () => {
  const csv = [
    'Name,Phone,Gender,Segment,History',
    'Ananya,+91 9876543210,Female,GSVM,Attended Oct',
    'Duplicate Guy,9876543210,Male,GSVM,',
    'Existing Contact,9000000001,Male,General,',
    'No Gender Person,9123456789,,IITK,',
    'Bad Phone,1234,Male,General,',
  ].join('\n');

  const rows = parsePastedContacts(csv);
  const preview = buildImportPreview(rows, new Set(['9000000001']));
  assert.equal(preview.totalRows, 5);
  assert.equal(preview.validCount, 2);
  assert.equal(preview.duplicatesSkipped, 2);
  assert.equal(preview.invalidPhones, 1);
  assert.equal(preview.missingGender, 1);
  assert.equal(normalizeGender('F'), 'Female');
});
