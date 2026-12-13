/**
 * Emergency contact form rules for the mobile Safety screen. They mirror safety-service's
 * PUT /safety/preferences schema so most mistakes are caught before a round trip; the server
 * remains the authority. Empty fields are sent as null (the contact is cleared).
 */

export interface EmergencyContactDraft {
  name: string;
  phone: string;
  email: string;
}

export interface EmergencyContactPayload {
  emergencyContactName: string | null;
  emergencyContactPhone: string | null;
  emergencyContactEmail: string | null;
}

export type EmergencyContactErrors = Partial<Record<keyof EmergencyContactDraft, string>>;

const PHONE_RE = /^\+?[0-9 ()-]{7,20}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function validateEmergencyContact(draft: EmergencyContactDraft): {
  errors: EmergencyContactErrors;
  payload: EmergencyContactPayload | null;
} {
  const name = draft.name.trim();
  const phone = draft.phone.trim();
  const email = draft.email.trim().toLowerCase();
  const errors: EmergencyContactErrors = {};

  if (name.length > 120) errors.name = 'Name must be 120 characters or fewer';
  if (phone && !PHONE_RE.test(phone)) errors.phone = 'Use digits, spaces, ( ) or -, optionally starting with +';
  if (email && !EMAIL_RE.test(email)) errors.email = 'Enter a valid email address';

  if (Object.keys(errors).length > 0) return { errors, payload: null };
  return {
    errors,
    payload: {
      emergencyContactName: name || null,
      emergencyContactPhone: phone || null,
      emergencyContactEmail: email || null,
    },
  };
}

/** SOS alerts reach the contact by email only, so a contact without one is never notified. */
export function contactWillBeNotified(payload: EmergencyContactPayload | null): boolean {
  return Boolean(payload?.emergencyContactEmail);
}

export function draftFromPreferences(prefs: {
  emergencyContactName: string | null;
  emergencyContactPhone: string | null;
  emergencyContactEmail: string | null;
} | null): EmergencyContactDraft {
  return {
    name: prefs?.emergencyContactName ?? '',
    phone: prefs?.emergencyContactPhone ?? '',
    email: prefs?.emergencyContactEmail ?? '',
  };
}
