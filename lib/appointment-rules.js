// The popup CPT and checkbox decide eligibility; bubble wording never does.
const { APPOINTMENT_RULES } = require('../config');

// The code as lib/tn.js's popup reader reads it (five digits or one letter plus
// four digits, upper case). That reader runs inside the page and cannot call this.
function codeFromService(service) {
  const match = String(service || '').match(/\b(\d{5}|[a-z]\d{4})\b/i);
  return match ? match[1].toUpperCase() : null;
}

function matchRule(appointment, rules = APPOINTMENT_RULES, { ignoreModality = false } = {}) {
  if (!appointment?.patientId) return null;
  // A classification cached before the reader learned letter codes (H0001) has
  // cpt null but keeps the service text; read the code from that text so a
  // cached appointment is judged the same as a freshly opened one.
  const cpt = appointment.cpt || codeFromService(appointment.service);
  return rules.find(rule => {
    if (!rule.enabled) return false;
    const codeMatches = cpt
      ? String(cpt).toUpperCase() === String(rule.cpt).toUpperCase()
      : rule.id === 'intake' && (appointment.isIntake || /\bintake\b/i.test(appointment.type || ''));
    const serviceMatches = rule.serviceWord && new RegExp(`\\b${rule.serviceWord}\\b`, 'i')
      .test(`${appointment.service || ''} ${appointment.type || ''}`);
    return (codeMatches || serviceMatches) && (!rule.clinicians || rule.clinicians.includes(appointment.clinician))
      && (ignoreModality || !rule.telehealthOnly || appointment.isTelehealth === true);
  }) || null;
}

function missingDocuments(classification, rule = APPOINTMENT_RULES[0]) {
  return rule.requiredDocs.filter(doc => classification[`has${doc}`] !== true);
}

// Keep all existing intake keys byte-for-byte. Other kinds have their own stage namespace.
function reminderKey(ledger, client, iso, stage, rule = APPOINTMENT_RULES[0]) {
  return ledger.key(client, iso, rule.id === 'intake' ? stage : `${rule.id}:${stage}`);
}

module.exports = { matchRule, missingDocuments, reminderKey, codeFromService };
