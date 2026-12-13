import { contactWillBeNotified, draftFromPreferences, validateEmergencyContact } from '../lib/emergencyContact';

describe('Module 4: emergency contact form rules', () => {
  test('accepts a full contact, trimming and lower-casing the email', () => {
    const { errors, payload } = validateEmergencyContact({
      name: '  Nimal Perera ',
      phone: ' +94 77 123 4567 ',
      email: ' Nimal.Perera@Example.COM ',
    });
    expect(errors).toEqual({});
    expect(payload).toEqual({
      emergencyContactName: 'Nimal Perera',
      emergencyContactPhone: '+94 77 123 4567',
      emergencyContactEmail: 'nimal.perera@example.com',
    });
  });

  test('empty fields clear the contact (sent as null)', () => {
    const { errors, payload } = validateEmergencyContact({ name: ' ', phone: '', email: '' });
    expect(errors).toEqual({});
    expect(payload).toEqual({ emergencyContactName: null, emergencyContactPhone: null, emergencyContactEmail: null });
  });

  test('rejects phone numbers the safety service would reject', () => {
    expect(validateEmergencyContact({ name: '', phone: '12ab', email: '' }).errors.phone).toBeDefined();
    expect(validateEmergencyContact({ name: '', phone: '123', email: '' }).errors.phone).toBeDefined();
    expect(validateEmergencyContact({ name: '', phone: '(011) 234-5678', email: '' }).errors.phone).toBeUndefined();
  });

  test('rejects an invalid email and an over-long name', () => {
    const { errors, payload } = validateEmergencyContact({ name: 'x'.repeat(121), phone: '', email: 'not-an-email' });
    expect(payload).toBeNull();
    expect(errors.name).toBeDefined();
    expect(errors.email).toBeDefined();
  });

  test('a contact without an email is saved but flagged as not notified', () => {
    const { payload } = validateEmergencyContact({ name: 'Nimal', phone: '0771234567', email: '' });
    expect(payload?.emergencyContactEmail).toBeNull();
    expect(contactWillBeNotified(payload)).toBe(false);
    expect(contactWillBeNotified({ emergencyContactName: null, emergencyContactPhone: null, emergencyContactEmail: 'a@b.co' })).toBe(true);
    expect(contactWillBeNotified(null)).toBe(false);
  });

  test('builds an editable draft from stored preferences', () => {
    expect(draftFromPreferences(null)).toEqual({ name: '', phone: '', email: '' });
    expect(
      draftFromPreferences({ emergencyContactName: 'A', emergencyContactPhone: null, emergencyContactEmail: 'a@b.co' })
    ).toEqual({ name: 'A', phone: '', email: 'a@b.co' });
  });
});
