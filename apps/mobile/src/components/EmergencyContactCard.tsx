import React, { useState } from 'react';
import { View, Text, StyleSheet, Switch } from 'react-native';
import { Card } from './Card';
import { Input } from './Input';
import { Button } from './Button';
import { Colors, Spacing, Typography } from '../theme';
import {
  EmergencyContactErrors,
  EmergencyContactPayload,
  contactWillBeNotified,
  draftFromPreferences,
  validateEmergencyContact,
} from '../lib/emergencyContact';

interface Props {
  contact: (Omit<EmergencyContactPayload, 'shareTripsWithContact'> & { shareTripsWithContact?: boolean }) | null;
  /** Persists the contact (PUT /safety/preferences); rejects with a user-facing message on failure. */
  onSave: (payload: EmergencyContactPayload) => Promise<void>;
  disabled?: boolean;
}

/**
 * Emergency contact for SOS (Module 4). safety-service emails this contact when the user raises a
 * manual SOS or an automatic one is triggered on their trip, and, if the user opts in, when a
 * tracked trip starts and when it is completed.
 */
export const EmergencyContactCard = ({ contact, onSave, disabled }: Props) => {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(draftFromPreferences(contact));
  const [errors, setErrors] = useState<EmergencyContactErrors>({});
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const startEditing = () => {
    setDraft(draftFromPreferences(contact));
    setErrors({});
    setSaveError(null);
    setEditing(true);
  };

  const save = async () => {
    const result = validateEmergencyContact(draft);
    setErrors(result.errors);
    if (!result.payload) return;
    setSaving(true);
    setSaveError(null);
    try {
      await onSave(result.payload);
      setEditing(false);
    } catch (err: any) {
      setSaveError(err?.message || 'Emergency contact was not saved');
    } finally {
      setSaving(false);
    }
  };

  if (!editing) {
    return (
      <Card>
        <Text style={styles.title}>Emergency Contact</Text>
        {contact?.emergencyContactName || contact?.emergencyContactEmail || contact?.emergencyContactPhone ? (
          <>
            <Text style={Typography.body}>{contact.emergencyContactName || 'Unnamed contact'}</Text>
            {contact.emergencyContactEmail && <Text style={Typography.caption}>{contact.emergencyContactEmail}</Text>}
            {contact.emergencyContactPhone && <Text style={Typography.caption}>{contact.emergencyContactPhone}</Text>}
            <Text style={[Typography.caption, styles.note, !contactWillBeNotified(contact) && styles.warn]}>
              {contactWillBeNotified(contact)
                ? 'Emailed automatically when you raise an SOS.'
                : 'No email set: this contact will not be alerted on SOS. Alerts are sent by email only.'}
            </Text>
            {contactWillBeNotified(contact) && (
              <Text style={[Typography.caption, styles.note]}>
                {contact.shareTripsWithContact
                  ? 'Trip sharing on: also emailed when a tracked trip starts and when it is completed.'
                  : 'Trip sharing off: not emailed about ordinary trips.'}
              </Text>
            )}
          </>
        ) : (
          <Text style={[Typography.caption, styles.warn]}>
            Not set. Add someone to be emailed when you raise an SOS.
          </Text>
        )}
        <Button
          title={contact?.emergencyContactEmail ? 'Edit contact' : 'Add contact'}
          variant="outline"
          onPress={startEditing}
          disabled={disabled}
          style={styles.action}
        />
      </Card>
    );
  }

  return (
    <Card>
      <Text style={styles.title}>Emergency Contact</Text>
      <Input
        label="Name"
        value={draft.name}
        onChangeText={(name) => setDraft((d) => ({ ...d, name }))}
        error={errors.name}
        autoCapitalize="words"
        maxLength={120}
        placeholder="Who should we alert?"
      />
      <Input
        label="Email (alerted on SOS)"
        value={draft.email}
        onChangeText={(email) => setDraft((d) => ({ ...d, email }))}
        error={errors.email}
        keyboardType="email-address"
        autoCapitalize="none"
        autoComplete="email"
        placeholder="name@example.com"
      />
      <Input
        label="Phone (optional)"
        value={draft.phone}
        onChangeText={(phone) => setDraft((d) => ({ ...d, phone }))}
        error={errors.phone}
        keyboardType="phone-pad"
        autoComplete="tel"
        maxLength={20}
        placeholder="+94 77 123 4567"
      />
      <View style={styles.switchRow}>
        <View style={styles.switchText}>
          <Text style={Typography.body}>Share my trips</Text>
          <Text style={Typography.caption}>Email this contact when a tracked trip starts and when it is completed.</Text>
        </View>
        <Switch
          value={draft.shareTrips}
          onValueChange={(shareTrips) => setDraft((d) => ({ ...d, shareTrips }))}
          trackColor={{ true: Colors.primaryLight, false: undefined }}
          accessibilityLabel="Share my trips with my emergency contact"
        />
      </View>
      {saveError && <Text style={styles.error}>{saveError}</Text>}
      <View style={styles.row}>
        <Button title="Cancel" variant="outline" onPress={() => setEditing(false)} disabled={saving} style={styles.rowBtn} />
        <Button title="Save" onPress={save} isLoading={saving} style={styles.rowBtn} />
      </View>
    </Card>
  );
};

const styles = StyleSheet.create({
  title: { fontSize: 14, fontWeight: '700', color: Colors.textPrimary, marginBottom: Spacing.xs },
  note: { marginTop: Spacing.xs },
  warn: { color: Colors.warning },
  error: { color: '#F87171', fontSize: 12, marginBottom: Spacing.sm },
  action: { marginTop: Spacing.sm },
  row: { flexDirection: 'row', gap: Spacing.sm, marginTop: Spacing.xs },
  rowBtn: { flex: 1 },
  switchRow: { flexDirection: 'row', alignItems: 'center', marginBottom: Spacing.sm },
  switchText: { flex: 1, paddingRight: Spacing.sm },
});
