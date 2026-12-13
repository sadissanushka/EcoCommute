import React, { useCallback, useEffect, useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  SafeAreaView,
  ScrollView,
  Alert,
  Pressable,
  TouchableOpacity,
  ActivityIndicator,
} from 'react-native';
import { Card } from '../components';
import { Colors, Spacing, Typography, Radius } from '../theme';
import { apiClient } from '../api/client';
import { EmergencyContactCard } from '../components/EmergencyContactCard';
import { LiveTrackingCard } from '../components/LiveTrackingCard';
import { MyBooking, buildSosRequest, pickTrackableBooking } from '../lib/tracking';
import { startTracking, stopTracking, useTrackingStore } from '../services/liveTracking';
import { EmergencyContactPayload } from '../lib/emergencyContact';

/** Shapes returned by services/safety (GET /safety/sos/mine, GET|PUT /safety/preferences). */
interface SosEvent {
  id: number;
  tripId: number | null;
  trigger: 'manual' | 'auto_anomaly';
  status: 'open' | 'acknowledged' | 'resolved';
  createdAt: string;
  note: string | null;
}

interface SafetyPreferences {
  womenOnly: boolean;
  emergencyContactName: string | null;
  emergencyContactPhone: string | null;
  emergencyContactEmail: string | null;
  shareTripsWithContact?: boolean;
  corporateVerified?: boolean;
  womenOnlyEligible?: boolean;
}

/** Hold duration required before an SOS is sent (proposal: SOS screen with 3-second confirmation). */
const SOS_HOLD_MS = 3000;

function errorMessage(err: any, fallback: string): string {
  return err?.response?.data?.message || err?.response?.data?.error?.message || err?.message || fallback;
}

export const SafetyScreen = () => {
  const [activeSos, setActiveSos] = useState<SosEvent | null>(null);
  const [prefs, setPrefs] = useState<SafetyPreferences | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [holding, setHolding] = useState(false);
  const [isSubmittingSos, setIsSubmittingSos] = useState(false);
  const [sosError, setSosError] = useState<string | null>(null);
  const [savingPrefs, setSavingPrefs] = useState(false);
  const [bookings, setBookings] = useState<MyBooking[]>([]);
  const [loadingBookings, setLoadingBookings] = useState(true);
  const [bookingsError, setBookingsError] = useState<string | null>(null);
  const trackedTripId = useTrackingStore((s) => s.coreTripId);

  const loadBookings = useCallback(async () => {
    setLoadingBookings(true);
    setBookingsError(null);
    try {
      const res = await apiClient.get<{ bookings: MyBooking[] }>('/bookings/me');
      setBookings(res.data.bookings ?? []);
    } catch (err) {
      setBookingsError(errorMessage(err, 'Could not load your bookings'));
    } finally {
      setLoadingBookings(false);
    }
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const [sosRes, prefRes] = await Promise.all([
        apiClient.get<{ count: number; events: SosEvent[] }>('/safety/sos/mine'),
        apiClient.get<SafetyPreferences>('/safety/preferences'),
      ]);
      setActiveSos(sosRes.data.events[0] ?? null);
      setPrefs(prefRes.data);
    } catch (err) {
      setLoadError(errorMessage(err, 'Could not reach the safety service'));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
    loadBookings();
  }, [load, loadBookings]);

  // Manual SOS. While live tracking is joined to a trip the SOS is bound to that trip (the room
  // and admins are alerted with the trip) and carries the last GPS fix if it is under 2 minutes old.
  // Without tracking it is a trip-less SOS that still alerts the company's safety coordinators.
  const triggerSos = async () => {
    setHolding(false);
    setIsSubmittingSos(true);
    setSosError(null);
    try {
      const { coreTripId, lastFix } = useTrackingStore.getState();
      const res = await apiClient.post<{ status: 'created' | 'already_open'; event: SosEvent }>(
        '/safety/sos',
        buildSosRequest(coreTripId, lastFix, Date.now(), 'Manual SOS raised from the mobile Safety screen')
      );
      setActiveSos(res.data.event);
      Alert.alert(
        'SOS sent',
        `Incident #${res.data.event.id} is ${res.data.status === 'created' ? 'open' : 'already open'}` +
          `${res.data.event.tripId ? ` on trip #${res.data.event.tripId}` : ''}. ` +
          'Your company safety coordinators have been alerted.'
      );
    } catch (err) {
      setSosError(errorMessage(err, 'Network error'));
    } finally {
      setIsSubmittingSos(false);
    }
  };

  const toggleWomenOnly = async () => {
    if (!prefs) return;
    if (!prefs.womenOnly && prefs.womenOnlyEligible === false) {
      Alert.alert('Not available', 'Women-only matching is available to female employees only.');
      return;
    }
    setSavingPrefs(true);
    try {
      // PUT replaces the whole preference row, so the existing emergency contact is sent back unchanged.
      const res = await apiClient.put<SafetyPreferences>('/safety/preferences', {
        womenOnly: !prefs.womenOnly,
        emergencyContactName: prefs.emergencyContactName,
        emergencyContactPhone: prefs.emergencyContactPhone,
        emergencyContactEmail: prefs.emergencyContactEmail,
      });
      setPrefs({ ...prefs, ...res.data });
    } catch (err) {
      Alert.alert('Could not update', errorMessage(err, 'Preference was not saved'));
    } finally {
      setSavingPrefs(false);
    }
  };

  const saveEmergencyContact = async (contact: EmergencyContactPayload) => {
    if (!prefs) throw new Error('Preferences are still loading');
    // PUT replaces the whole preference row, so the current women-only setting is sent back unchanged.
    const res = await apiClient.put<SafetyPreferences>('/safety/preferences', {
      womenOnly: prefs.womenOnly,
      ...contact,
    });
    setPrefs({ ...prefs, ...res.data });
  };

  return (
    <SafeAreaView style={styles.safeArea}>
      <ScrollView contentContainerStyle={styles.container}>
        <View style={styles.header}>
          <Text style={Typography.titleLarge}>Safety & Live Tracking</Text>
          <Text style={Typography.subtitle}>Module 4 — Real-time Anomaly Detection & SOS</Text>
        </View>

        {loadError && (
          <Card style={styles.errorCard}>
            <Text style={styles.errorText}>{loadError}</Text>
            <TouchableOpacity onPress={load}>
              <Text style={styles.retryText}>Retry</Text>
            </TouchableOpacity>
          </Card>
        )}

        {activeSos && (
          <View style={styles.emergencyBanner}>
            <Text style={styles.emergencyBannerTitle}>
              SOS #{activeSos.id} — {activeSos.status === 'acknowledged' ? 'ACKNOWLEDGED' : 'OPEN'}
            </Text>
            <Text style={styles.emergencyBannerDesc}>
              Raised {new Date(activeSos.createdAt).toLocaleTimeString()}
              {activeSos.tripId ? ` on trip #${activeSos.tripId}` : ''}
              {activeSos.trigger === 'auto_anomaly' ? ' (automatic: severe route deviation)' : ''}.{' '}
              {activeSos.status === 'acknowledged'
                ? 'A safety coordinator is handling it.'
                : 'Waiting for a safety coordinator to acknowledge.'}{' '}
              The coordinator closes the incident once you are confirmed safe.
            </Text>
            <TouchableOpacity onPress={load} style={styles.resolveBtn}>
              <Text style={styles.resolveBtnText}>Refresh status</Text>
            </TouchableOpacity>
          </View>
        )}

        <Card style={styles.sosCard}>
          <Text style={styles.sosTitle}>Emergency Assistance</Text>
          <Text style={styles.sosDesc}>
            Press and hold for 3 seconds to alert your company safety coordinators and your emergency contact.
            In immediate danger, call 119.
          </Text>
          <Pressable
            onPressIn={() => setHolding(true)}
            onPressOut={() => setHolding(false)}
            onLongPress={triggerSos}
            delayLongPress={SOS_HOLD_MS}
            disabled={isSubmittingSos || !!activeSos}
            style={[styles.sosBtn, holding && styles.sosBtnHolding, (isSubmittingSos || !!activeSos) && styles.sosBtnDisabled]}
          >
            {isSubmittingSos ? (
              <ActivityIndicator color="#ffffff" />
            ) : (
              <Text style={styles.sosBtnText}>
                {activeSos ? 'SOS ACTIVE' : holding ? 'KEEP HOLDING…' : 'HOLD 3s FOR SOS'}
              </Text>
            )}
          </Pressable>
          {sosError && <Text style={styles.errorText}>SOS NOT SENT: {sosError}. Hold again to retry, or call 119.</Text>}
        </Card>

        <LiveTrackingCard
          trackable={pickTrackableBooking(bookings, Date.now())}
          loadingBookings={loadingBookings}
          bookingsError={bookingsError}
          onStart={(b) => {
            startTracking(b).catch((err) => Alert.alert('Tracking not started', errorMessage(err, 'Could not start tracking')));
          }}
          onStop={stopTracking}
          onRetryBookings={loadBookings}
        />
        {trackedTripId !== null && (
          <Text style={styles.sosBinding}>An SOS raised now is linked to trip #{trackedTripId} with your last location.</Text>
        )}

        <View style={styles.sectionHeader}>
          <Text style={Typography.titleMedium}>Safety Protection Services</Text>
        </View>

        {loading && !prefs ? (
          <ActivityIndicator color={Colors.primaryLight} />
        ) : (
          <>
            <Card>
              <View style={styles.featureRow}>
                <View style={styles.featureInfo}>
                  <Text style={styles.featureTitle}>Route Deviation Detection</Text>
                  <Text style={Typography.caption}>
                    During a tracked trip, the driver's position is checked against the planned route corridor.
                    Sustained deviation escalates to a warning, an admin alert, then an automatic SOS.
                  </Text>
                </View>
              </View>
            </Card>

            <TouchableOpacity onPress={toggleWomenOnly} disabled={!prefs || savingPrefs}>
              <Card>
                <View style={styles.featureRow}>
                  <View style={styles.featureInfo}>
                    <Text style={styles.featureTitle}>Women-Only Matching</Text>
                    <Text style={Typography.caption}>Limits carpool matches to verified female colleagues</Text>
                  </View>
                  {savingPrefs ? (
                    <ActivityIndicator color={Colors.primaryLight} />
                  ) : (
                    <View style={[styles.activePill, !prefs?.womenOnly && styles.disabledPill]}>
                      <Text style={[styles.activeText, !prefs?.womenOnly && styles.disabledText]}>
                        {prefs?.womenOnly ? 'Enabled' : 'Disabled'}
                      </Text>
                    </View>
                  )}
                </View>
              </Card>
            </TouchableOpacity>

            <EmergencyContactCard contact={prefs} onSave={saveEmergencyContact} disabled={!prefs || savingPrefs} />

            <Card>
              <View style={styles.featureRow}>
                <View style={styles.featureInfo}>
                  <Text style={styles.featureTitle}>Corporate Email Verification</Text>
                  <Text style={Typography.caption}>One-time code sent to your corporate address</Text>
                </View>
                <View style={[styles.activePill, !prefs?.corporateVerified && styles.disabledPill]}>
                  <Text style={[styles.activeText, !prefs?.corporateVerified && styles.disabledText]}>
                    {prefs?.corporateVerified ? 'Verified' : 'Not verified'}
                  </Text>
                </View>
              </View>
            </Card>
          </>
        )}
      </ScrollView>
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  safeArea: { flex: 1, backgroundColor: Colors.bgDark },
  container: { padding: Spacing.md },
  header: { marginBottom: Spacing.md },
  errorCard: { borderColor: '#dc2626' },
  errorText: { color: '#F87171', fontSize: 12, marginTop: Spacing.xs },
  retryText: { color: Colors.primaryLight, fontWeight: '700', fontSize: 12, marginTop: Spacing.xs },
  emergencyBanner: { backgroundColor: '#7f1d1d', borderWidth: 1.5, borderColor: '#dc2626', borderRadius: Radius.lg, padding: Spacing.md, marginBottom: Spacing.md },
  emergencyBannerTitle: { color: '#fca5a5', fontWeight: '800', fontSize: 15, marginBottom: 2 },
  emergencyBannerDesc: { color: '#fecaca', fontSize: 12, marginBottom: Spacing.sm },
  resolveBtn: { alignSelf: 'flex-start', backgroundColor: '#991b1b', paddingHorizontal: 12, paddingVertical: 6, borderRadius: Radius.sm },
  resolveBtnText: { color: '#ffffff', fontWeight: '700', fontSize: 11 },
  sosCard: { borderColor: '#dc2626' },
  sosTitle: { fontSize: 18, fontWeight: '800', color: '#F87171', marginBottom: 4 },
  sosDesc: { fontSize: 13, color: Colors.textSecondary, marginBottom: Spacing.md },
  sosBtn: { height: 50, borderRadius: Radius.md, backgroundColor: '#dc2626', alignItems: 'center', justifyContent: 'center' },
  sosBtnHolding: { backgroundColor: '#991b1b' },
  sosBtnDisabled: { opacity: 0.6 },
  sosBtnText: { color: '#ffffff', fontWeight: '800', fontSize: 15, letterSpacing: 0.5 },
  sosBinding: { color: Colors.textSecondary, fontSize: 12, marginTop: Spacing.xs },
  sectionHeader: { marginTop: Spacing.lg, marginBottom: Spacing.xs },
  featureRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  featureInfo: { flex: 1, marginRight: Spacing.sm },
  featureTitle: { fontSize: 14, fontWeight: '700', color: Colors.textPrimary, marginBottom: 2 },
  activePill: { backgroundColor: 'rgba(16, 185, 129, 0.2)', paddingHorizontal: 8, paddingVertical: 4, borderRadius: Radius.sm },
  activeText: { color: Colors.primaryLight, fontSize: 11, fontWeight: '700' },
  disabledPill: { backgroundColor: 'rgba(100, 116, 139, 0.2)' },
  disabledText: { color: Colors.textMuted },
});
