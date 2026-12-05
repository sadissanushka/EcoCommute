import React, { useState, useEffect, useCallback } from 'react';
import {
  View,
  Text,
  StyleSheet,
  SafeAreaView,
  ScrollView,
  TouchableOpacity,
  Modal,
  Alert,
  RefreshControl,
} from 'react-native';
import { Card, Button, ErrorBanner } from '../components';
import { Colors, Spacing, Typography, Radius } from '../theme';
import { apiClient } from '../api/client';
import { useAuthStore } from '../store/authStore';

interface PublicOffer {
  id: string;
  userId: string;
  userName?: string;
  vehicle?: string;
  seatsAvailable?: number;
  timeWindowStart?: string;
  womenOnly?: boolean;
}

export const RidesScreen = () => {
  const [selectedCorridor, setSelectedCorridor] = useState<string>('malabe_fort');
  const [showMatchModal, setShowMatchModal] = useState(false);
  const [isCalculating, setIsCalculating] = useState(false);
  const [isPublishing, setIsPublishing] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [activeOffers, setActiveOffers] = useState<PublicOffer[]>([]);
  const [matchResult, setMatchResult] = useState<{
    distanceKm: number;
    etaMinutes: number;
    co2SavedKg: number;
    corridorName: string;
  } | null>(null);
  const [mode, setMode] = useState<'rider' | 'driver'>('rider');

  const user = useAuthStore((state) => state.user);

  const CORRIDORS = [
    {
      id: 'malabe_fort',
      name: 'Malabe Tech Horizon -> Colombo Fort CBD',
      origin: { lat: 6.904, lng: 79.954 },
      destination: { lat: 6.9344, lng: 79.8428 },
    },
    {
      id: 'fort_uom',
      name: 'Colombo Fort -> Moratuwa UoM',
      origin: { lat: 6.9344, lng: 79.8428 },
      destination: { lat: 6.7969, lng: 79.9018 },
    },
    {
      id: 'kottawa_fort',
      name: 'Kottawa Interchange -> Colombo Fort CBD',
      origin: { lat: 6.841, lng: 79.965 },
      destination: { lat: 6.9344, lng: 79.8428 },
    },
  ];

  const loadRides = useCallback(async () => {
    try {
      setErrorMsg(null);
      const res = await apiClient.get('/rides');
      setActiveOffers(Array.isArray(res.data?.offers) ? res.data.offers : []);
    } catch (err: any) {
      setErrorMsg(err.message || 'Unable to load active carpool offers.');
      setActiveOffers([]);
    }
  }, []);

  useEffect(() => {
    loadRides();
  }, [loadRides]);

  const onRefresh = async () => {
    setRefreshing(true);
    await loadRides();
    setRefreshing(false);
  };

  const handleOpenPlanModal = (targetMode: 'rider' | 'driver') => {
    setMode(targetMode);
    setMatchResult(null);
    setErrorMsg(null);
    setShowMatchModal(true);
  };

  const handleCalculateRouteMatch = async () => {
    setIsCalculating(true);
    setErrorMsg(null);
    const activeCorridor = CORRIDORS.find((c) => c.id === selectedCorridor) || CORRIDORS[0];

    try {
      const res = await apiClient.post('/route', {
        origin: activeCorridor.origin,
        destination: activeCorridor.destination,
        algorithm: 'astar',
      });

      const distanceKm = Number(((res.data?.distanceM ?? 0) / 1000).toFixed(2));
      const etaMinutes = Math.max(1, Math.round((res.data?.etaSeconds ?? 0) / 60));
      // DEFRA 0.171 kg CO2/km carpool saving vs solo driving
      const co2SavedKg = Number((distanceKm * 0.171 * 0.5).toFixed(2));

      setMatchResult({
        distanceKm,
        etaMinutes,
        co2SavedKg,
        corridorName: activeCorridor.name,
      });
    } catch (err: any) {
      setErrorMsg(err.message || 'Failed to compute route via routing engine.');
    } finally {
      setIsCalculating(false);
    }
  };

  const handleConfirmRide = async () => {
    const activeCorridor = CORRIDORS.find((c) => c.id === selectedCorridor) || CORRIDORS[0];
    try {
      setIsPublishing(true);
      setErrorMsg(null);
      const res = await apiClient.post('/rides', {
        type: mode === 'driver' ? 'offer' : 'request',
        userId: String(user?.id || ''),
        userName: user?.fullName || undefined,
        origin: activeCorridor.origin,
        destination: activeCorridor.destination,
        seats: mode === 'driver' ? 3 : 1,
      });

      const rideId = res.data?.data?.id;
      let matchCountMsg = '';
      if (mode === 'rider' && rideId) {
        try {
          const matchRes = await apiClient.get(`/matches?rideId=${encodeURIComponent(rideId)}`);
          const matches = matchRes.data?.matches || [];
          matchCountMsg =
            matches.length > 0
              ? ` Found ${matches.length} compatible driver offer(s).`
              : ' Waiting for compatible drivers along this corridor.';
        } catch {
          // Ride request already persisted
        }
      }

      await loadRides();
      setShowMatchModal(false);
      Alert.alert(
        mode === 'rider' ? 'Carpool Request Published' : 'Carpool Offer Published',
        `${activeCorridor.name}${matchCountMsg}`
      );
    } catch (err: any) {
      setErrorMsg(err.message || 'Could not publish carpool entry.');
    } finally {
      setIsPublishing(false);
    }
  };

  return (
    <SafeAreaView style={styles.safeArea}>
      <ScrollView
        contentContainerStyle={styles.container}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} />}
      >
        <View style={styles.header}>
          <Text style={Typography.titleLarge}>Ride Matching</Text>
          <Text style={Typography.subtitle}>Module 1 — Dijkstra & A* Navigation Engine</Text>
        </View>

        {errorMsg ? <ErrorBanner message={errorMsg} onRetry={loadRides} /> : null}

        <Card style={styles.planCard}>
          <Text style={styles.cardHeader}>Plan a Carpool</Text>
          <Text style={styles.cardDesc}>
            Find optimized route matches with colleagues along your daily commute corridor.
          </Text>
          <Button
            title="Request a Ride"
            onPress={() => handleOpenPlanModal('rider')}
            style={styles.actionBtn}
          />
          <Button
            title="Offer a Ride (Driver)"
            variant="outline"
            onPress={() => handleOpenPlanModal('driver')}
            style={styles.actionBtn}
          />
        </Card>

        <View style={styles.sectionHeader}>
          <Text style={Typography.titleMedium}>Active Driver Offers</Text>
          <Text style={Typography.caption}>Live from Routing Engine</Text>
        </View>

        {activeOffers.length === 0 ? (
          <Card>
            <Text style={styles.matchTitle}>No active carpool offers right now</Text>
            <Text style={Typography.caption}>
              Tap Offer a Ride above or pull to refresh as colleagues publish routes.
            </Text>
          </Card>
        ) : (
          activeOffers.map((offer) => (
            <Card key={offer.id}>
              <View style={styles.matchRow}>
                <View style={styles.matchInfo}>
                  <Text style={styles.matchTitle}>{offer.userName || 'Corporate Driver'}</Text>
                  <Text style={Typography.caption}>
                    {offer.vehicle || 'Corporate Carpool'} • {offer.timeWindowStart || 'Scheduled'}
                  </Text>
                </View>
                <View style={styles.overlapBadge}>
                  <Text style={styles.overlapText}>
                    {offer.seatsAvailable ?? 1} seats
                  </Text>
                </View>
              </View>
            </Card>
          ))
        )}
      </ScrollView>

      {/* Plan & Route Match Modal */}
      <Modal
        visible={showMatchModal}
        transparent
        animationType="slide"
        onRequestClose={() => setShowMatchModal(false)}
      >
        <View style={styles.modalOverlay}>
          <View style={styles.modalContent}>
            <Text style={styles.modalTitle}>
              {mode === 'rider' ? 'Request Carpool Match' : 'Offer Driver Route'}
            </Text>
            <Text style={styles.modalSub}>Select your commute corridor in Colombo:</Text>

            <View style={styles.corridorList}>
              {CORRIDORS.map((c) => {
                const isSelected = selectedCorridor === c.id;
                return (
                  <TouchableOpacity
                    key={c.id}
                    style={[styles.corridorItem, isSelected && styles.corridorItemSelected]}
                    onPress={() => {
                      setSelectedCorridor(c.id);
                      setMatchResult(null);
                    }}
                  >
                    <Text style={[styles.corridorName, isSelected && styles.corridorNameSelected]}>
                      {c.name}
                    </Text>
                  </TouchableOpacity>
                );
              })}
            </View>

            {matchResult ? (
              <View style={styles.resultBox}>
                <View style={styles.resultRow}>
                  <Text style={styles.resultLabel}>Distance / ETA:</Text>
                  <Text style={styles.resultVal}>
                    {matchResult.distanceKm} km (~{matchResult.etaMinutes} min)
                  </Text>
                </View>
                <View style={styles.resultRow}>
                  <Text style={styles.resultLabel}>CO2 Avoided (est.):</Text>
                  <Text style={styles.resultHighlight}>{matchResult.co2SavedKg} kg CO2e</Text>
                </View>

                <Button
                  title={mode === 'rider' ? 'Publish Ride Request' : 'Publish Driver Offer'}
                  onPress={handleConfirmRide}
                  isLoading={isPublishing}
                  style={styles.confirmBtn}
                />
              </View>
            ) : (
              <Button
                title="Calculate Route (A* Engine)"
                onPress={handleCalculateRouteMatch}
                isLoading={isCalculating}
                style={styles.calcBtn}
              />
            )}

            <Button
              title="Close"
              variant="outline"
              onPress={() => setShowMatchModal(false)}
              style={styles.closeBtn}
            />
          </View>
        </View>
      </Modal>
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  safeArea: { flex: 1, backgroundColor: Colors.bgDark },
  container: { padding: Spacing.md },
  header: { marginBottom: Spacing.md },
  planCard: { backgroundColor: 'rgba(59, 130, 246, 0.1)', borderColor: 'rgba(59, 130, 246, 0.3)' },
  cardHeader: { fontSize: 18, fontWeight: '700', color: Colors.textPrimary, marginBottom: 4 },
  cardDesc: { fontSize: 13, color: Colors.textSecondary, marginBottom: Spacing.md },
  actionBtn: { marginVertical: 4 },
  sectionHeader: { marginTop: Spacing.lg, marginBottom: Spacing.xs },
  matchRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  matchInfo: { flex: 1, marginRight: Spacing.sm },
  matchTitle: { fontSize: 15, fontWeight: '700', color: Colors.textPrimary, marginBottom: 2 },
  overlapBadge: { backgroundColor: 'rgba(16, 185, 129, 0.2)', paddingHorizontal: 8, paddingVertical: 4, borderRadius: Radius.sm },
  overlapText: { color: Colors.primaryLight, fontSize: 11, fontWeight: '700' },
  modalOverlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.7)', justifyContent: 'center', padding: Spacing.lg },
  modalContent: { backgroundColor: Colors.bgCard, borderRadius: Radius.lg, padding: Spacing.lg, borderWidth: 1, borderColor: Colors.border },
  modalTitle: { fontSize: 18, fontWeight: '700', color: Colors.textPrimary, marginBottom: 4 },
  modalSub: { fontSize: 13, color: Colors.textSecondary, marginBottom: Spacing.md },
  corridorList: { gap: Spacing.xs, marginBottom: Spacing.md },
  corridorItem: { padding: Spacing.sm, borderRadius: Radius.md, backgroundColor: Colors.bgInput, borderWidth: 1, borderColor: Colors.border },
  corridorItemSelected: { borderColor: Colors.primary, backgroundColor: 'rgba(16, 185, 129, 0.1)' },
  corridorName: { fontSize: 13, fontWeight: '600', color: Colors.textPrimary, marginBottom: 2 },
  corridorNameSelected: { color: Colors.primaryLight },
  calcBtn: { marginTop: Spacing.xs },
  closeBtn: { marginTop: Spacing.sm },
  resultBox: { backgroundColor: Colors.bgInput, borderRadius: Radius.md, padding: Spacing.md, borderWidth: 1, borderColor: Colors.border, marginVertical: Spacing.xs },
  resultRow: { flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 4 },
  resultLabel: { fontSize: 12, color: Colors.textSecondary },
  resultVal: { fontSize: 12, fontWeight: '700', color: Colors.textPrimary },
  resultHighlight: { fontSize: 12, fontWeight: '800', color: Colors.primaryLight },
  confirmBtn: { marginTop: Spacing.md },
});
