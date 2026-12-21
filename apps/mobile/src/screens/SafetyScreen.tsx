import React, { useState, useEffect, useCallback } from 'react';
import {
  View,
  Text,
  StyleSheet,
  SafeAreaView,
  ScrollView,
  Alert,
  TouchableOpacity,
} from 'react-native';
import { Card, Button } from '../components';
import { Colors, Spacing, Typography, Radius } from '../theme';
import { apiClient } from '../api/client';

export const SafetyScreen = () => {
  const [isSosTriggered, setIsSosTriggered] = useState(false);
  const [isSubmittingSos, setIsSubmittingSos] = useState(false);
  const [sosIncidentId, setSosIncidentId] = useState<number | null>(null);
  const [activeTripId, setActiveTripId] = useState<number | undefined>(undefined);
  const [routeShieldEnabled, setRouteShieldEnabled] = useState(true);
  const [womenOnlyMatching, setWomenOnlyMatching] = useState(false);

  const loadSafetyState = useCallback(async () => {
    try {
      const [activeSosRes, bookingsRes] = await Promise.all([
        apiClient.get('/safety/sos/active').catch(() => ({ data: { events: [] } })),
        apiClient.get('/bookings/me').catch(() => ({ data: { bookings: [] } })),
      ]);

      const activeEvents = Array.isArray(activeSosRes.data?.events) ? activeSosRes.data.events : [];
      if (activeEvents.length > 0) {
        setIsSosTriggered(true);
        setSosIncidentId(Number(activeEvents[0].id));
      } else {
        setIsSosTriggered(false);
        setSosIncidentId(null);
      }

      const bookings = Array.isArray(bookingsRes.data?.bookings) ? bookingsRes.data.bookings : [];
      const activeBooking = bookings.find((b: any) => b.status === 'confirmed' || b.status === 'boarded');
      if (activeBooking) {
        setActiveTripId(Number(activeBooking.trip_id ?? activeBooking.tripId));
      }
    } catch {
      // Initial sync failure leaves idle state without synthetic data
    }
  }, []);

  useEffect(() => {
    loadSafetyState();
  }, [loadSafetyState]);

  const confirmAndTriggerSos = () => {
    Alert.alert(
      'Confirm Emergency SOS',
      'Send an emergency alert to the 24/7 corporate safety desk?',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Dispatch SOS',
          style: 'destructive',
          onPress: async () => {
            setIsSubmittingSos(true);
            try {
              const payload: Record<string, any> = {
                note: 'Manual commuter SOS triggered from mobile client',
              };
              if (activeTripId) {
                payload.tripId = activeTripId;
              }
              const res = await apiClient.post('/safety/sos', payload);
              const event = res.data?.event;
              if (!event?.id) {
                throw new Error('Unexpected response from safety service.');
              }
              setSosIncidentId(Number(event.id));
              setIsSosTriggered(true);
              Alert.alert(
                'Emergency Alert Dispatched',
                `Incident Ref: #${event.id}\nAlert transmitted to Corporate Security Desk.`
              );
            } catch (err: any) {
              Alert.alert(
                'SOS Dispatch Failed',
                err?.message || 'Unable to reach safety service. Please dial 119 immediately in an emergency.'
              );
            } finally {
              setIsSubmittingSos(false);
            }
          },
        },
      ]
    );
  };

  const handleResolveSos = () => {
    if (!sosIncidentId) return;
    Alert.alert(
      'Resolve Emergency?',
      'Stand down this active emergency alert and notify the crisis desk you are safe?',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'I Am Safe (Resolve)',
          style: 'destructive',
          onPress: async () => {
            setIsSubmittingSos(true);
            try {
              await apiClient.post(`/safety/sos/${sosIncidentId}/resolve`, {
                note: 'Resolved by commuter from mobile app',
              });
              setIsSosTriggered(false);
              setSosIncidentId(null);
              Alert.alert('Status Updated', 'Emergency alert resolved on safety server.');
            } catch (err: any) {
              Alert.alert('Resolution Failed', err?.message || 'Unable to resolve SOS event.');
            } finally {
              setIsSubmittingSos(false);
            }
          },
        },
      ]
    );
  };

  return (
    <SafeAreaView style={styles.safeArea}>
      <ScrollView contentContainerStyle={styles.container}>
        <View style={styles.header}>
          <Text style={Typography.titleLarge}>Safety &amp; Live Tracking</Text>
          <Text style={Typography.subtitle}>Real-time Anomaly Detection &amp; SOS</Text>
        </View>

        {/* Active Emergency Banner */}
        {isSosTriggered && sosIncidentId !== null && (
          <View style={styles.emergencyBanner}>
            <Text style={styles.emergencyBannerTitle}>ACTIVE SOS EMERGENCY</Text>
            <Text style={styles.emergencyBannerDesc}>
              Incident #{sosIncidentId} • Active on Corporate Safety Desk.
            </Text>
            <TouchableOpacity onPress={handleResolveSos} style={styles.resolveBtn}>
              <Text style={styles.resolveBtnText}>Mark As Safe (Resolve)</Text>
            </TouchableOpacity>
          </View>
        )}

        {/* SOS Emergency Trigger Card */}
        <Card style={styles.sosCard}>
          <Text style={styles.sosTitle}>Emergency Assistance</Text>
          <Text style={styles.sosDesc}>
            Dispatches an authenticated emergency alert and notifies the 24/7 corporate safety desk and emergency contacts.
          </Text>
          <Button
            title={isSosTriggered ? 'RESOLVE ACTIVE SOS' : 'TRIGGER SOS EMERGENCY'}
            variant="danger"
            onPress={isSosTriggered ? handleResolveSos : confirmAndTriggerSos}
            isLoading={isSubmittingSos}
            style={styles.sosBtn}
          />
        </Card>

        {/* Safety Preferences & Anomaly Monitor */}
        <View style={styles.sectionHeader}>
          <Text style={Typography.titleMedium}>Safety Protection Services</Text>
          <Text style={Typography.caption}>Server-Enforced Telemetry</Text>
        </View>

        <TouchableOpacity onPress={() => setRouteShieldEnabled(!routeShieldEnabled)}>
          <Card>
            <View style={styles.featureRow}>
              <View style={styles.featureInfo}>
                <Text style={styles.featureTitle}>Route Deviation Shield</Text>
                <Text style={Typography.caption}>Monitors off-route deviations against PostGIS corridor</Text>
              </View>
              <View style={[styles.activePill, !routeShieldEnabled && styles.disabledPill]}>
                <Text style={[styles.activeText, !routeShieldEnabled && styles.disabledText]}>
                  {routeShieldEnabled ? 'Active' : 'Disabled'}
                </Text>
              </View>
            </View>
          </Card>
        </TouchableOpacity>

        <TouchableOpacity onPress={() => setWomenOnlyMatching(!womenOnlyMatching)}>
          <Card>
            <View style={styles.featureRow}>
              <View style={styles.featureInfo}>
                <Text style={styles.featureTitle}>Women-Only Matching</Text>
                <Text style={Typography.caption}>Filters carpools to verified female colleagues only</Text>
              </View>
              <View style={[styles.activePill, !womenOnlyMatching && styles.disabledPill]}>
                <Text style={[styles.activeText, !womenOnlyMatching && styles.disabledText]}>
                  {womenOnlyMatching ? 'Enabled' : 'Disabled'}
                </Text>
              </View>
            </View>
          </Card>
        </TouchableOpacity>

        <Card>
          <View style={styles.featureRow}>
            <View style={styles.featureInfo}>
              <Text style={styles.featureTitle}>Corporate Domain Verification</Text>
              <Text style={Typography.caption}>HMAC-SHA256 one-time passcodes for onboarding</Text>
            </View>
            <View style={styles.activePill}>
              <Text style={styles.activeText}>Enforced</Text>
            </View>
          </View>
        </Card>
      </ScrollView>
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  safeArea: { flex: 1, backgroundColor: Colors.bgDark },
  container: { padding: Spacing.md },
  header: { marginBottom: Spacing.md },
  emergencyBanner: { backgroundColor: '#7f1d1d', borderWidth: 1.5, borderColor: '#ef4444', borderRadius: Radius.lg, padding: Spacing.md, marginBottom: Spacing.md },
  emergencyBannerTitle: { color: '#fca5a5', fontWeight: '800', fontSize: 15, marginBottom: 2 },
  emergencyBannerDesc: { color: '#fecaca', fontSize: 12, marginBottom: Spacing.sm },
  resolveBtn: { alignSelf: 'flex-start', backgroundColor: '#991b1b', paddingHorizontal: 12, paddingVertical: 6, borderRadius: Radius.sm },
  resolveBtnText: { color: '#ffffff', fontWeight: '700', fontSize: 11 },
  sosCard: { backgroundColor: 'rgba(239, 68, 68, 0.1)', borderColor: 'rgba(239, 68, 68, 0.4)' },
  sosTitle: { fontSize: 18, fontWeight: '800', color: '#F87171', marginBottom: 4 },
  sosDesc: { fontSize: 13, color: Colors.textSecondary, marginBottom: Spacing.md },
  sosBtn: { height: 50 },
  sectionHeader: { marginTop: Spacing.lg, marginBottom: Spacing.xs },
  featureRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  featureInfo: { flex: 1, marginRight: Spacing.sm },
  featureTitle: { fontSize: 14, fontWeight: '700', color: Colors.textPrimary, marginBottom: 2 },
  activePill: { backgroundColor: 'rgba(16, 185, 129, 0.2)', paddingHorizontal: 8, paddingVertical: 4, borderRadius: Radius.sm },
  activeText: { color: Colors.primaryLight, fontSize: 11, fontWeight: '700' },
  disabledPill: { backgroundColor: 'rgba(100, 116, 139, 0.2)' },
  disabledText: { color: Colors.textMuted },
});
