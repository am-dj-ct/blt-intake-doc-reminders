// config.js — central config for blt-intake-doc-reminders.
//
// Edit this file (not the source) to change recipients, the clinician email
// map, detection patterns, or timing. Everything PHI-adjacent (patient names,
// appointment times) only ever leaves this machine via Microsoft Graph to
// @balancedlivingtherapy.com mailboxes — inside BLT's M365 tenant, covered by
// the Microsoft BAA. Do not add non-BAA recipients here.

// ---- Mail ----
const SENDER = 'jesse@balancedlivingtherapy.com';
const FRONTDESK = 'frontdesk@balancedlivingtherapy.com'; // Armaan / front desk
const ESCALATION_CC = ['jesse@balancedlivingtherapy.com']; // CC'd on the 3h "still missing" escalation
// Routine oversight is count-only in the existing Weekly Hours digest.
// Actual escalations and Jesse's own clinician confirmations stay immediate.
const ALWAYS_CC = [];

// Daily digest: once a day, on the first hourly run at or after this local
// hour, write the PHI detail (client names, times, per-client doc status) to a
// local report file under data/digests/ inside the protected boundary. It is
// never emailed. The daily status email that used to go to the sentinel@
// mailbox was removed 2026-10-07 (Jesse): nobody read it, and the job's one
// watcher (scripts/watch-intake-doc.sh) emails jesse@ when runs fail.
const DIGEST_HOUR = 8;

// Clinician display name (exactly as it appears in the TN schedule grid header)
// -> work email. Copied from therapy-hours/config.js. Used to address the
// "docs are in" confirmation to the treating therapist. If a clinician is not
// found here, the confirmation is skipped and logged rather than guessed.
const CLINICIAN_EMAILS = {
  'Brad Corcoran': 'brad@balancedlivingtherapy.com',
  'Stacy Gardea': 'stacyg@balancedlivingtherapy.com',
  'Maggie (Gigi) Ishaq': 'gigi@balancedlivingtherapy.com',
  'Taylor Likes': 'taylorl@balancedlivingtherapy.com',
  'Kristi Lyn Reddy': 'kristilyn@balancedlivingtherapy.com',
  'Thomas Matysik': 'thomas@balancedlivingtherapy.com',
  'Beth Wareing': 'beth@balancedlivingtherapy.com',
  'Ash Campbell': 'ash@balancedlivingtherapy.com',
  'Ray Power': 'ray@balancedlivingtherapy.com',
  'Brynnen Bailey-Lewis': 'brynnen@balancedlivingtherapy.com',
  'Ann Bredin': 'ann@balancedlivingtherapy.com',
  'Josephine Edmondson': 'josephine@balancedlivingtherapy.com',
  'Yusuf Rahmani': 'yusuf@balancedlivingtherapy.com',
  'Joshua Forman': 'joshua@balancedlivingtherapy.com',
  'Jesse Dunn': 'jesse@balancedlivingtherapy.com',
  'Laura Cain': 'laura@balancedlivingtherapy.com',
};

// ---- TherapyNotes ----
const TN_LOGIN_URL = 'https://www.therapynotes.com/app/login/BALANCED5/';
const TN_SCHEDULING_URL = 'https://www.therapynotes.com/app/scheduling/';
// Patient chart edit page; append "<patientId>/#tab=Documents".
const TN_PATIENTS_EDIT_URL = 'https://www.therapynotes.com/app/patients/edit/';

// Intake appointments are CPT 90791 ("Therapy Intake"). Authoritative signal,
// read from the appointment popup's Service Code <select>.
const INTAKE_CPT = '90791';

// ---- Appointment rules ----
// CPT comes from the popup, clinicians from the schedule header. null means any clinician.
const LAURA_PSYCH_RULE = { id: 'psych-eval', enabled: true, cpt: '90792', clinicians: ['Laura Cain'],
    telehealthOnly: false, label: 'psychiatric evaluation', requiredDocs: ['SOD'],
    sodClinician: 'Laura Cain',
    // Future telehealth/medication consent (config only): add 'MedicationConsent'
    // to requiredDocs and uncomment its definition after the title is confirmed.
    // documentDefinitions: { MedicationConsent: 'Signed telehealth/medication consent' },
  };

const APPOINTMENT_RULES = [
  { id: 'intake', enabled: true, cpt: INTAKE_CPT, clinicians: null,
    telehealthOnly: true, label: 'virtual intake', requiredDocs: ['SOD', 'GAINSS'] },
  LAURA_PSYCH_RULE,
  { id: 'sud-assessment', enabled: true, cpt: 'H0001', serviceWord: 'assessment', clinicians: ['Stacy Gardea'],
    telehealthOnly: false, label: 'SUD assessment', requiredDocs: ['SOD', 'GAINSS'] },
  // Billie, Hub Office Ally copy, 2026-12-11: Stacy billed h0001. TN's code is
  // unknown; insurance claims have no H-code and Part 2 visits may be withheld.
  // Match H0001 OR the popup service/type word assessment; never grid bubbles.
  // Share the ledger namespace so a corrected service code cannot resend a stage.
  ...['99204', '99205'].map(cpt => ({
    ...LAURA_PSYCH_RULE, cpt, label: 'new patient visit',
  })),
];

// ---- Document detection ----
// A chart "has" a form when any document/note title on the Documents tab
// matches. Observed titles: "<Client Name> SOD" (DOCX) and "GAINSS" (PDF).
// Patterns tolerate spacing/hyphen variants. Tune here if BLT renames.
const DOC_PATTERNS = {
  SOD: /\bSOD\b/i,
  GAINSS: /GAIN[\s-]?SS/i,
};

// ---- Timing ----
// How far ahead to look for intakes each run. 30h so an hourly run the day
// before always covers tomorrow's full day regardless of the run hour.
const WINDOW_HOURS = 30;
// "Within 3 hours of the session" — escalation re-nag threshold.
const ESCALATION_HOURS = 3;

// Alert after six distinct service dates with candidates and no intake of any
// format. Nov 12–22 all-format run history had a normal five-service-date gap
// (Nov 13–17, including working weekend appointments); older video-only logs
// cannot establish all-format gaps. Hourly repeats must not advance this count.
const ZERO_INTAKE_ALERT_DAYS = 6;

module.exports = {
  SENDER,
  FRONTDESK,
  ESCALATION_CC,
  ALWAYS_CC,
  CLINICIAN_EMAILS,
  TN_LOGIN_URL,
  TN_SCHEDULING_URL,
  TN_PATIENTS_EDIT_URL,
  INTAKE_CPT,
  APPOINTMENT_RULES,
  DOC_PATTERNS,
  WINDOW_HOURS,
  ESCALATION_HOURS,
  ZERO_INTAKE_ALERT_DAYS,
  DIGEST_HOUR,
};
