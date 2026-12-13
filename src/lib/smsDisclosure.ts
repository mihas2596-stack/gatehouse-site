// Retain the original collect-only disclosure for older forms and retry evidence.
export const QUOTE_SMS = {
  version: "2026-12-10",
  label: "Yes, I agree to receive automated service texts from Gatehouse Home Cleaning at the number I provided about my cleaning request, appointment, assigned cleaner, schedule changes, cleaning report, payment status, and customer support.",
  details: "Consent is optional. You can book without agreeing to texts. Message frequency varies. Message and data rates may apply. Reply STOP to opt out or HELP for help.",
  privacy: "Privacy Policy",
  terms: "Terms of Service",
} as const;

export const QUOTE_SMS_TEXT = `${QUOTE_SMS.label} ${QUOTE_SMS.details} ${QUOTE_SMS.privacy} and ${QUOTE_SMS.terms}.`;

export const QUO_QUOTE_SMS = {
  ...QUOTE_SMS,
  version: "2026-12-11",
  label: "Yes, I agree to receive automated service texts from Gatehouse Home Cleaning about my cleaning appointment, reminders, cleaner or schedule changes, cleaning report, and payment issues at the number I provided.",
} as const;

export const QUO_QUOTE_SMS_TEXT = `${QUO_QUOTE_SMS.label} ${QUO_QUOTE_SMS.details} ${QUO_QUOTE_SMS.privacy} and ${QUO_QUOTE_SMS.terms}.`;

export const SMS_VERSION = "2026-11-23";
export const SMS_CLEANER = "I agree to receive automated texts from Gatehouse Home Cleaning at my roster phone number about assignments, schedule changes, cancellations and issues requiring my action.";
export const SMS_DETAILS = "Optional. Frequency varies. Message and data rates may apply. Reply STOP to opt out or HELP for help.";
