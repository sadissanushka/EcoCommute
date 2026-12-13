import React from 'react';
import { View, Text, StyleSheet, ActivityIndicator } from 'react-native';
import { Card } from './Card';
import { Button } from './Button';
import { Colors, Spacing, Typography, Radius } from '../theme';
import { MyBooking, describeAlert } from '../lib/tracking';
import { useTrackingStore } from '../services/liveTracking';

interface Props {
  /** Booking whose trip window contains now (null: nothing to track). */
  trackable: MyBooking | null;
  loadingBookings: boolean;
  bookingsError: string | null;
  onStart: (booking: MyBooking) => void;
  onStop: () => void;
  onRetryBookings: () => void;
}

const STATUS_TEXT: Record<string, string> = {
  idle: 'Not tracking',
  connecting: 'Connecting to safety service…',
  joined: 'Live: sharing your location with this trip',
  reconnecting: 'Connection lost, reconnecting…',
  refused: 'Tracking stopped',
  ended: 'Trip ended',
};

/** Module 4 live trip tracking card for the Safety screen. */
export const LiveTrackingCard = ({ trackable, loadingBookings, bookingsError, onStart, onStop, onRetryBookings }: Props) => {
  const { status, detail, booking, lastFix, lastAlert, gpsError } = useTrackingStore();
  const active = status === 'connecting' || status === 'joined' || status === 'reconnecting';
  const shown = active ? booking : trackable;
  const alertText = describeAlert(lastAlert as any);

  return (
    <Card>
      <Text style={styles.title}>Live Trip Tracking</Text>

      {loadingBookings && !shown ? (
        <ActivityIndicator color={Colors.primaryLight} />
      ) : bookingsError && !shown ? (
        <>
          <Text style={styles.error}>{bookingsError}</Text>
          <Button title="Retry" variant="outline" onPress={onRetryBookings} style={styles.action} />
        </>
      ) : !shown ? (
        <Text style={Typography.caption}>
          No booked shuttle trip right now. Tracking becomes available from 30 minutes before departure.
        </Text>
      ) : (
        <>
          <Text style={Typography.body}>{shown.route_name || `Shuttle trip #${shown.trip_id}`}</Text>
          <Text style={Typography.caption}>
            {shown.origin_name && shown.destination_name ? `${shown.origin_name} → ${shown.destination_name} • ` : ''}
            Departs {new Date(shown.depart_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
            {shown.plate_no ? ` • ${shown.plate_no}` : ''}
          </Text>

          <View style={[styles.statusPill, status === 'joined' ? styles.live : status === 'refused' ? styles.bad : null]}>
            <Text style={styles.statusText}>{STATUS_TEXT[status] ?? status}</Text>
          </View>
          {detail && status !== 'joined' && <Text style={Typography.caption}>{detail}</Text>}
          {gpsError && <Text style={styles.error}>GPS: {gpsError}</Text>}
          {lastFix && active && (
            <Text style={Typography.caption}>
              Last fix {new Date(lastFix.recordedAt).toLocaleTimeString()}
              {typeof lastFix.accuracy === 'number' ? ` • ±${Math.round(lastFix.accuracy)} m` : ''}
            </Text>
          )}
          {alertText && <Text style={styles.alert}>{alertText}</Text>}

          {active ? (
            <Button title="Stop tracking" variant="outline" onPress={onStop} style={styles.action} />
          ) : (
            trackable && <Button title="Start live tracking" onPress={() => onStart(trackable)} style={styles.action} />
          )}
          <Text style={[Typography.caption, styles.note]}>
            Keep the app open during the trip: location is shared only while it is in the foreground.
          </Text>
        </>
      )}
    </Card>
  );
};

const styles = StyleSheet.create({
  title: { fontSize: 14, fontWeight: '700', color: Colors.textPrimary, marginBottom: Spacing.xs },
  statusPill: {
    alignSelf: 'flex-start',
    marginTop: Spacing.sm,
    marginBottom: Spacing.xs,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: Radius.sm,
    backgroundColor: 'rgba(100, 116, 139, 0.2)',
  },
  live: { backgroundColor: 'rgba(16, 185, 129, 0.2)' },
  bad: { backgroundColor: 'rgba(220, 38, 38, 0.2)' },
  statusText: { color: Colors.textPrimary, fontSize: 12, fontWeight: '700' },
  alert: { color: Colors.warning, fontSize: 12, fontWeight: '600', marginTop: Spacing.xs },
  error: { color: '#F87171', fontSize: 12, marginTop: Spacing.xs },
  action: { marginTop: Spacing.sm },
  note: { marginTop: Spacing.sm },
});
