// The popup CPT and checkbox decide eligibility; bubble wording never does.
const { APPOINTMENT_RULES } = require('../config');

function matchRule(appointment, rules = APPOINTMENT_RULES, { ignoreModality = false } = {}) {
  if (!appointment?.patientId) return null;
  return rules.find(rule => {
    if (!rule.enabled) return false;
    const codeMatches = appointment.cpt
      ? String(appointment.cpt).toUpperCase() === String(rule.cpt).toUpperCase()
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

module.exports = { matchRule, missingDocuments, reminderKey };
