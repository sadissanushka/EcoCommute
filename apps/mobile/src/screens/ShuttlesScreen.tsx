import React, { useState, useEffect, useCallback } from 'react';
import {
  View,
  Text,
  StyleSheet,
  SafeAreaView,
  ScrollView,
  RefreshControl,
  TouchableOpacity,
  Modal,
  Alert,
} from 'react-native';
import { Card, Button } from '../components';
import { Colors, Spacing, Typography, Radius } from '../theme';
import { apiClient } from '../api/client';

interface SeatItem {
  id: number;
  label: string;
  isAvailable: boolean;
}

export const ShuttlesScreen = () => {
  const [trips, setTrips] = useState<any[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [selectedTrip, setSelectedTrip] = useState<any | null>(null);
  const [tripSeats, setTripSeats] = useState<SeatItem[]>([]);
  const [loadingSeats, setLoadingSeats] = useState(false);
  const [showSeatModal, setShowSeatModal] = useState(false);
  const [selectedSeat, setSelectedSeat] = useState<SeatItem | null>(null);
  const [isBooking, setIsBooking] = useState(false);
  const [myBookings, setMyBookings] = useState<any[]>([]);

  const fetchData = useCallback(async () => {
    setIsLoading(true);
    setErrorMsg(null);
    try {
      const [tripsRes, bookingsRes] = await Promise.all([
        apiClient.get('/trips'),
        apiClient.get('/bookings/me').catch(() => ({ data: { bookings: [] } })),
      ]);
      setTrips(Array.isArray(tripsRes.data?.trips) ? tripsRes.data.trips : []);
      setMyBookings(Array.isArray(bookingsRes.data?.bookings) ? bookingsRes.data.bookings : []);
    } catch (err: any) {
      setErrorMsg(err?.response?.data?.error?.message || 'Unable to load shuttle schedules from server.');
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  const handleOpenSeatModal = async (trip: any) => {
    setSelectedTrip(trip);
    setSelectedSeat(null);
    setTripSeats([]);
    setShowSeatModal(true);
    setLoadingSeats(true);
    try {
      const res = await apiClient.get(`/trips/${trip.id}`);
      const seats: SeatItem[] = Array.isArray(res.data?.trip?.seats) ? res.data.trip.seats : [];
      setTripSeats(seats);
      const firstOpen = seats.find((s) => s.isAvailable);
      if (firstOpen) {
        setSelectedSeat(firstOpen);
      }
    } catch (err: any) {
      Alert.alert('Error', err?.response?.data?.error?.message || 'Unable to load vehicle seat map.');
      setShowSeatModal(false);
    } finally {
      setLoadingSeats(false);
    }
  };

  const handleConfirmBooking = async () => {
    if (!selectedTrip || !selectedSeat) return;

    setIsBooking(true);
    try {
      const res = await apiClient.post(`/trips/${selectedTrip.id}/bookings`, {
        partySize: 1,
        seatIds: [selectedSeat.id],
      });

      const created = res.data?.booking;
      if (!created) {
        throw new Error('Invalid booking response received from server.');
      }

      setShowSeatModal(false);
      await fetchData();
      Alert.alert(
        'Seat Reserved',
        `Your seat ${selectedSeat.label} on "${selectedTrip.routeName}" is confirmed (Booking #${created.id}).`
      );
    } catch (err: any) {
      Alert.alert(
        'Booking Failed',
        err?.response?.data?.error?.message || err?.message || 'Could not complete reservation.'
      );
    } finally {
      setIsBooking(false);
    }
  };

  return (
    <SafeAreaView style={styles.safeArea}>
      <ScrollView
        contentContainerStyle={styles.container}
        refreshControl={<RefreshControl refreshing={isLoading} onRefresh={fetchData} tintColor={Colors.primary} />}
      >
        <View style={styles.header}>
          <Text style={Typography.titleLarge}>Corporate Shuttles</Text>
          <Text style={Typography.subtitle}>Live Fleet &amp; Seat Booking</Text>
        </View>

        {errorMsg && (
          <Card style={styles.errorCard}>
            <Text style={styles.errorText}>{errorMsg}</Text>
          </Card>
        )}

        {/* Confirmed Bookings Section */}
        {myBookings.length > 0 && (
          <View style={styles.activeBookingsContainer}>
            <View style={styles.sectionHeader}>
              <Text style={Typography.titleMedium}>Your Bookings</Text>
              <Text style={Typography.caption}>{myBookings.length} Total</Text>
            </View>

            {myBookings.map((b) => (
              <Card key={b.id} style={styles.activeBookingCard}>
                <View style={styles.bookingRow}>
                  <View>
                    <Text style={styles.bookingRoute}>{b.route_name || b.routeName || `Trip #${b.trip_id ?? b.tripId}`}</Text>
                    <Text style={Typography.caption}>
                      {Array.isArray(b.seats) && b.seats.length > 0
                        ? `Seat ${b.seats.map((s: any) => s.label).join(', ')}`
                        : 'Seat Assigned'}{' '}
                      • {b.depart_at || b.departAt ? new Date(b.depart_at || b.departAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : ''}
                    </Text>
                  </View>
                  <View style={styles.confirmedPill}>
                    <Text style={styles.confirmedText}>{String(b.status || '').toUpperCase()}</Text>
                  </View>
                </View>
              </Card>
            ))}
          </View>
        )}

        <View style={styles.sectionHeader}>
          <Text style={Typography.titleMedium}>Upcoming Shuttle Runs</Text>
          <Text style={Typography.caption}>Live Seat Inventory</Text>
        </View>

        {!isLoading && trips.length === 0 ? (
          <Card>
            <Text style={styles.emptyTitle}>No Upcoming Shuttles</Text>
            <Text style={Typography.caption}>Pull down to refresh scheduled corporate shuttle runs.</Text>
          </Card>
        ) : (
          trips.map((t) => (
            <Card key={t.id}>
              <View style={styles.tripHeader}>
                <Text style={styles.routeName}>{t.routeName}</Text>
                <View style={styles.seatBadge}>
                  <Text style={styles.seatText}>{t.availableSeats} Seats Left</Text>
                </View>
              </View>

              <Text style={styles.routeStops}>{t.originName} → {t.destinationName}</Text>
              <Text style={Typography.caption}>Vehicle: {t.vehicle?.plateNo} ({t.vehicle?.type})</Text>

              <Button
                title="Select Seats & Book"
                onPress={() => handleOpenSeatModal(t)}
                style={styles.bookBtn}
              />
            </Card>
          ))
        )}
      </ScrollView>

      {/* Seat Selection & Booking Modal */}
      <Modal
        visible={showSeatModal}
        transparent
        animationType="slide"
        onRequestClose={() => setShowSeatModal(false)}
      >
        <View style={styles.modalOverlay}>
          <View style={styles.modalContent}>
            <Text style={styles.modalTitle}>Select Your Shuttle Seat</Text>
            <Text style={styles.modalSub}>
              {selectedTrip?.routeName} • {selectedTrip?.vehicle?.type} ({selectedTrip?.vehicle?.plateNo})
            </Text>

            <Text style={styles.layoutHeader}>Live Vehicle Seat Layout:</Text>
            {loadingSeats ? (
              <Text style={styles.loadingSeatsText}>Loading seat map...</Text>
            ) : (
              <View style={styles.gridContainer}>
                {tripSeats.map((seat) => {
                  const isSelected = selectedSeat?.id === seat.id;
                  return (
                    <TouchableOpacity
                      key={seat.id}
                      disabled={!seat.isAvailable}
                      style={[
                        styles.seatBox,
                        !seat.isAvailable && styles.seatBoxOccupied,
                        isSelected && styles.seatBoxSelected,
                      ]}
                      onPress={() => setSelectedSeat(seat)}
                    >
                      <Text
                        style={[
                          styles.seatBoxText,
                          !seat.isAvailable && styles.seatBoxTextOccupied,
                          isSelected && styles.seatBoxTextSelected,
                        ]}
                      >
                        {seat.label}
                      </Text>
                    </TouchableOpacity>
                  );
                })}
              </View>
            )}

            <View style={styles.modalActions}>
              <Button
                title="Cancel"
                variant="outline"
                onPress={() => setShowSeatModal(false)}
                style={styles.modalBtn}
              />
              <Button
                title={selectedSeat ? `Book Seat ${selectedSeat.label}` : 'Select a Seat'}
                onPress={handleConfirmBooking}
                isLoading={isBooking}
                disabled={!selectedSeat || loadingSeats}
                style={styles.modalBtn}
              />
            </View>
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
  sectionHeader: { marginTop: Spacing.sm, marginBottom: Spacing.xs },
  errorCard: { borderColor: Colors.danger, marginBottom: Spacing.sm },
  errorText: { color: Colors.danger, fontSize: 13 },
  emptyTitle: { fontSize: 15, fontWeight: '700', color: Colors.textPrimary, marginBottom: 4 },
  tripHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 },
  routeName: { fontSize: 16, fontWeight: '700', color: Colors.textPrimary },
  seatBadge: { backgroundColor: 'rgba(16, 185, 129, 0.2)', paddingHorizontal: 8, paddingVertical: 4, borderRadius: Radius.sm },
  seatText: { color: Colors.primaryLight, fontSize: 12, fontWeight: '700' },
  routeStops: { fontSize: 13, color: Colors.textSecondary, marginBottom: 4 },
  bookBtn: { marginTop: Spacing.sm, height: 40 },
  activeBookingsContainer: { marginBottom: Spacing.md },
  activeBookingCard: { backgroundColor: 'rgba(16, 185, 129, 0.1)', borderColor: 'rgba(16, 185, 129, 0.3)', marginVertical: 4 },
  bookingRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  bookingRoute: { fontSize: 15, fontWeight: '700', color: Colors.textPrimary, marginBottom: 2 },
  confirmedPill: { backgroundColor: 'rgba(16, 185, 129, 0.25)', paddingHorizontal: 8, paddingVertical: 4, borderRadius: Radius.sm },
  confirmedText: { color: Colors.primaryLight, fontSize: 11, fontWeight: '700' },
  modalOverlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.7)', justifyContent: 'center', padding: Spacing.lg },
  modalContent: { backgroundColor: Colors.bgCard, borderRadius: Radius.lg, padding: Spacing.lg, borderWidth: 1, borderColor: Colors.border },
  modalTitle: { fontSize: 18, fontWeight: '700', color: Colors.textPrimary, marginBottom: 4 },
  modalSub: { fontSize: 13, color: Colors.textSecondary, marginBottom: Spacing.md },
  layoutHeader: { fontSize: 12, fontWeight: '600', color: Colors.textSecondary, marginBottom: Spacing.sm },
  loadingSeatsText: { fontSize: 13, color: Colors.textSecondary, marginBottom: Spacing.md },
  gridContainer: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.sm, marginBottom: Spacing.lg, justifyContent: 'center' },
  seatBox: { width: 54, height: 48, borderRadius: Radius.md, backgroundColor: Colors.bgInput, borderWidth: 1, borderColor: Colors.border, alignItems: 'center', justifyContent: 'center' },
  seatBoxOccupied: { opacity: 0.35 },
  seatBoxSelected: { backgroundColor: Colors.primary, borderColor: Colors.primaryLight },
  seatBoxText: { fontSize: 13, fontWeight: '700', color: Colors.textSecondary },
  seatBoxTextOccupied: { color: Colors.textSecondary },
  seatBoxTextSelected: { color: '#FFFFFF' },
  modalActions: { flexDirection: 'row', gap: Spacing.sm },
  modalBtn: { flex: 1, height: 42 },
});
