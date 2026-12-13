import React, { useState, useEffect } from 'react';
import {
  View,
  Text,
  StyleSheet,
  SafeAreaView,
  ScrollView,
  RefreshControl,
  Modal,
  Alert,
} from 'react-native';
import { Card, Button, ErrorBanner } from '../components';
import { Colors, Spacing, Typography, Radius } from '../theme';
import { apiClient } from '../api/client';
import { useAuthStore } from '../store/authStore';
import { useNavigation } from '@react-navigation/native';
import { StackNavigationProp } from '@react-navigation/stack';
import { MainStackParamList } from '../navigation/types';
import { isUnverifiedError } from '../lib/verification';

export const ShuttlesScreen = () => {
  const [trips, setTrips] = useState<any[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [selectedTrip, setSelectedTrip] = useState<any | null>(null);
  const [showSeatModal, setShowSeatModal] = useState(false);
  const [isBooking, setIsBooking] = useState(false);
  const [myBookings, setMyBookings] = useState<any[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);

  const user = useAuthStore((state) => state.user);
  const navigation = useNavigation<StackNavigationProp<MainStackParamList>>();

  const fetchTrips = async () => {
    setIsLoading(true);
    setLoadError(null);
    try {
      const res = await apiClient.get('/trips');
      setTrips(res.data?.trips ?? []);
    } catch (err: any) {
      setTrips([]);
      setLoadError(err?.message || 'Could not load shuttle trips.');
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    fetchTrips();
  }, []);

  const handleOpenSeatModal = (trip: any) => {
    setSelectedTrip(trip);
    setShowSeatModal(true);
  };

  const handleConfirmBooking = async () => {
    if (!selectedTrip) return;

    setIsBooking(true);
    try {
      // Seats are allocated server-side (booking-service seat allocation engine).
      const res = await apiClient.post(`/trips/${selectedTrip.id}/bookings`, { partySize: 1 });
      const booking = res.data.booking;

      setMyBookings((prev) => [
        {
          id: booking.id,
          tripId: booking.tripId,
          seatLabel: (booking.assignedSeatIds ?? []).join(', ') || 'assigned at boarding',
          status: booking.status,
          departAt: selectedTrip.departAt,
          routeName: selectedTrip.routeName,
        },
        ...prev,
      ]);
      setShowSeatModal(false);
      Alert.alert('Seat booked', `Booking #${booking.id} on "${selectedTrip.routeName}" is ${booking.status}.`);
      fetchTrips();
    } catch (err: any) {
      if (isUnverifiedError(err)) {
        setShowSeatModal(false);
        navigation.navigate('VerifyEmail', { reason: 'booking' });
        return;
      }
      Alert.alert('Booking failed', err?.message || 'The booking could not be completed. Please try again.');
    } finally {
      setIsBooking(false);
    }
  };

  return (
    <SafeAreaView style={styles.safeArea}>
      <ScrollView
        contentContainerStyle={styles.container}
        refreshControl={<RefreshControl refreshing={isLoading} onRefresh={fetchTrips} tintColor={Colors.primary} />}
      >
        <View style={styles.header}>
          <Text style={Typography.titleLarge}>Corporate Shuttles</Text>
          <Text style={Typography.subtitle}>Module 2 — Fleet & Intelligent Seat Booking</Text>
        </View>

        {user && !user.corporateVerified && (
          <Card style={styles.verifyCard}>
            <Text style={Typography.body}>Verify your corporate email to book a seat.</Text>
            <Button
              title="Verify now"
              onPress={() => navigation.navigate('VerifyEmail')}
              style={styles.verifyButton}
            />
          </Card>
        )}

        {/* Confirmed Bookings Section */}
        {myBookings.length > 0 && (
          <View style={styles.activeBookingsContainer}>
            <View style={styles.sectionHeader}>
              <Text style={Typography.titleMedium}>Your Active Boarding Passes</Text>
              <Text style={Typography.caption}>{myBookings.length} Confirmed</Text>
            </View>

            {myBookings.map((b) => (
              <Card key={b.id} style={styles.activeBookingCard}>
                <View style={styles.bookingRow}>
                  <View>
                    <Text style={styles.bookingRoute}>{b.routeName || 'Corporate Shuttle'}</Text>
                    <Text style={Typography.caption}>
                      Seat {b.seatLabel} • {new Date(b.departAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                    </Text>
                  </View>
                  <View style={styles.confirmedPill}>
                    <Text style={styles.confirmedText}>✔ Confirmed</Text>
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

        <ErrorBanner message={loadError} />
        {!isLoading && !loadError && trips.length === 0 && (
          <Card>
            <Text style={Typography.body}>No upcoming shuttle runs are open for booking.</Text>
            <Text style={Typography.caption}>Pull down to refresh.</Text>
          </Card>
        )}

        {trips.map((t) => (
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
        ))}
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
            <Text style={styles.modalTitle}>Book a Shuttle Seat</Text>
            <Text style={styles.modalSub}>
              {selectedTrip?.routeName} • {selectedTrip?.vehicle?.type} ({selectedTrip?.vehicle?.plateNo})
            </Text>

            <Text style={styles.layoutHeader}>
              Your seat is assigned automatically by the seat allocation engine when you book.
            </Text>

            <View style={styles.modalActions}>
              <Button
                title="Cancel"
                variant="outline"
                onPress={() => setShowSeatModal(false)}
                style={styles.modalBtn}
              />
              <Button
                title="Book Seat"
                onPress={handleConfirmBooking}
                isLoading={isBooking}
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
  verifyCard: { marginBottom: Spacing.md, borderColor: Colors.warning, borderWidth: 1 },
  verifyButton: { marginTop: Spacing.sm },
  sectionHeader: { marginTop: Spacing.sm, marginBottom: Spacing.xs },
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
  modalActions: { flexDirection: 'row', gap: Spacing.sm },
  modalBtn: { flex: 1, height: 42 },
});
