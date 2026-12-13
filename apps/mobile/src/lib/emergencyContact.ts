/**
 * Emergency contact form rules for the mobile Safety screen. They mirror safety-service's
 * PUT /safety/preferences schema so most mistakes are caught before a round trip; the server
 * remains the authority. Empty fields are sent as null (the contact is cleared).
 *
 * shareTrips is the opt-in to email the contact when a trip starts and when it is completed; it
 * needs a contact email, as on the server (400 CONTACT_EMAIL_REQUIRED).
 */

export interface EmergencyContactDraft {
  name: string;
  phone: string;
  email: string;
  shareTrips: boolean;
}

export interface EmergencyContactPayload {
  emergencyContactName: string | null;
  emergencyContactPhone: string | null;
  emergencyContactEmail: string | null;
  shareTripsWithContact: boolean;
}

export type EmergencyContactErrors = Partial<Record<'name' | 'phone' | 'email', string>>;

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
  if (!email && draft.shareTrips) errors.email = 'Add an email to share your trips with this contact';

  if (Object.keys(errors).length > 0) return { errors, payload: null };
  return {
    errors,
    payload: {
      emergencyContactName: name || null,
      emergencyContactPhone: phone || null,
      emergencyContactEmail: email || null,
      shareTripsWithContact: draft.shareTrips,
    },
  };
}

/** SOS alerts reach the contact by email only, so a contact without one is never notified. */
export function contactWillBeNotified(payload: Pick<EmergencyContactPayload, 'emergencyContactEmail'> | null): boolean {
  return Boolean(payload?.emergencyContactEmail);
}

export function draftFromPreferences(prefs: {
  emergencyContactName: string | null;
  emergencyContactPhone: string | null;
  emergencyContactEmail: string | null;
  shareTripsWithContact?: boolean;
} | null): EmergencyContactDraft {
  return {
    name: prefs?.emergencyContactName ?? '',
    phone: prefs?.emergencyContactPhone ?? '',
    email: prefs?.emergencyContactEmail ?? '',
    shareTrips: prefs?.shareTripsWithContact ?? false,
  };
}
