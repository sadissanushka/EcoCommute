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
import { Card, Button, Input } from '../components';
import { Colors, Spacing, Typography, Radius } from '../theme';
import { apiClient } from '../api/client';

let topupSeq = 0;
function buildTopupIdempotencyKey(): string {
  const cryptoObj = (globalThis as any)?.crypto;
  if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
    return `topup-${cryptoObj.randomUUID()}`;
  }
  topupSeq += 1;
  return `topup-${Date.now()}-${topupSeq}`;
}

export const WalletScreen = () => {
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [balanceMinor, setBalanceMinor] = useState(0);
  const [currency, setCurrency] = useState('LKR');
  const [co2SavedKg, setCo2SavedKg] = useState(0);
  const [transactions, setTransactions] = useState<any[]>([]);

  // Top Up Modal State
  const [showTopUpModal, setShowTopUpModal] = useState(false);
  const [topUpAmountLkr, setTopUpAmountLkr] = useState('1000');
  const [isSubmittingTopUp, setIsSubmittingTopUp] = useState(false);

  const loadData = useCallback(async () => {
    setIsRefreshing(true);
    setErrorMsg(null);
    try {
      const [balRes, txRes] = await Promise.all([
        apiClient.get('/wallet/balance'),
        apiClient.get('/wallet/transactions?limit=20'),
      ]);

      const balData = balRes.data?.data;
      if (balData) {
        setBalanceMinor(Number(balData.balanceMinor ?? balData.balance_minor ?? 0));
        setCurrency(balData.currency || 'LKR');
        setCo2SavedKg(Number(balData.co2SavedKg ?? 0));
      }

      const rawEntries = txRes.data?.data?.entries;
      if (Array.isArray(rawEntries)) {
        setTransactions(
          rawEntries.map((tx: any) => ({
            id: tx.id,
            reason: tx.reason || 'adjustment',
            direction: tx.direction,
            amount_minor: Math.abs(Number(tx.amountMinor ?? tx.amount_minor ?? 0)),
            title:
              tx.reason === 'topup'
                ? 'Corporate Transit Allowance Top-Up'
                : tx.reason === 'trip_share'
                  ? 'Carpool Fair-Share Settlement'
                  : tx.reason === 'fuel_reimbursement'
                    ? 'Fuel Reimbursement'
                    : 'Ledger Adjustment',
            date: tx.createdAt || tx.created_at
              ? new Date(tx.createdAt || tx.created_at).toLocaleDateString()
              : 'Recorded',
          }))
        );
      } else {
        setTransactions([]);
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Unable to sync wallet ledger from backend.');
    } finally {
      setIsRefreshing(false);
    }
  }, []);

  useEffect(() => {
    loadData();
  }, [loadData]);

  // Execute atomic top-up to double-entry ledger (/wallet/topup)
  const handleExecuteTopUp = async () => {
    const amountNum = parseFloat(topUpAmountLkr);
    if (isNaN(amountNum) || amountNum <= 0 || amountNum > 100000) {
      Alert.alert('Invalid Amount', 'Please enter a valid top-up amount between 1 and 100,000 LKR.');
      return;
    }

    const amountMinor = Math.round(amountNum * 100);
    const idempotencyKey = buildTopupIdempotencyKey();

    setIsSubmittingTopUp(true);
    try {
      const res = await apiClient.post('/wallet/topup', {
        amountMinor,
        idempotencyKey,
      });

      if (!res.data?.data) {
        throw new Error('Invalid top-up response received from server.');
      }

      setShowTopUpModal(false);
      await loadData();
      Alert.alert('Top Up Successful', `Successfully credited LKR ${amountNum.toFixed(2)} to your commute wallet.`);
    } catch (err: any) {
      Alert.alert('Top Up Failed', err?.message || 'Could not process ledger top-up.');
    } finally {
      setIsSubmittingTopUp(false);
    }
  };

  const formatLkr = (minor: number) => {
    const lkr = (minor / 100).toFixed(2);
    return `${currency} ${Number(lkr).toLocaleString('en-US', { minimumFractionDigits: 2 })}`;
  };

  const derivedBaselineKm = co2SavedKg > 0 ? Math.round(co2SavedKg / 0.171) : 0;

  return (
    <SafeAreaView style={styles.safeArea}>
      <ScrollView
        contentContainerStyle={styles.container}
        refreshControl={
          <RefreshControl refreshing={isRefreshing} onRefresh={loadData} tintColor={Colors.primary} />
        }
      >
        <View style={styles.header}>
          <Text style={Typography.titleLarge}>Wallet &amp; Carbon</Text>
          <Text style={Typography.subtitle}>Double-Entry Ledger &amp; Verified CO₂ Savings</Text>
        </View>

        {errorMsg && (
          <Card style={styles.errorCard}>
            <Text style={styles.errorText}>{errorMsg}</Text>
          </Card>
        )}

        {/* Balance Card */}
        <Card style={styles.balanceCard}>
          <Text style={styles.balanceLabel}>Available Balance</Text>
          <Text style={styles.balanceValue}>{formatLkr(balanceMinor)}</Text>
          <View style={styles.balanceActions}>
            <Button
              title="+ Top Up Balance"
              onPress={() => setShowTopUpModal(true)}
              style={styles.topupBtn}
            />
          </View>
        </Card>

        {/* Carbon Impact Card */}
        <Card style={styles.carbonCard}>
          <View style={styles.carbonHeader}>
            <View>
              <Text style={styles.carbonTitle}>Verified CO₂ Avoided</Text>
              <Text style={Typography.caption}>0.171 kg CO₂/km Solo Baseline</Text>
            </View>
            <View style={styles.leafBadge}>
              <Text style={styles.leafText}>Active</Text>
            </View>
          </View>

          <View style={styles.metricsRow}>
            <View style={styles.metricItem}>
              <Text style={styles.metricVal}>{co2SavedKg.toFixed(2)} kg</Text>
              <Text style={Typography.caption}>CO₂e Avoided</Text>
            </View>
            <View style={styles.metricDivider} />
            <View style={styles.metricItem}>
              <Text style={styles.metricVal}>{derivedBaselineKm} km</Text>
              <Text style={Typography.caption}>Commute Distance</Text>
            </View>
          </View>
        </Card>

        {/* Append-Only Ledger Activity */}
        <View style={styles.sectionHeader}>
          <Text style={Typography.titleMedium}>Recent Ledger Entries</Text>
          <Text style={Typography.caption}>Append-Only Audit Trail ({transactions.length})</Text>
        </View>

        {!isRefreshing && transactions.length === 0 ? (
          <Card>
            <Text style={styles.emptyTitle}>No Ledger Entries Yet</Text>
            <Text style={Typography.caption}>
              Top up your commute wallet or settle a shared trip to record transactions.
            </Text>
          </Card>
        ) : (
          transactions.map((tx) => (
            <Card key={tx.id} style={styles.txCard}>
              <View style={styles.txRow}>
                <View style={styles.txInfo}>
                  <Text style={styles.txTitle}>{tx.title}</Text>
                  <Text style={Typography.caption}>{tx.date}</Text>
                </View>
                <Text
                  style={[
                    styles.txAmount,
                    tx.direction === 'CREDIT' ? styles.txCredit : styles.txDebit,
                  ]}
                >
                  {tx.direction === 'CREDIT' ? '+' : '-'} {formatLkr(tx.amount_minor)}
                </Text>
              </View>
            </Card>
          ))
        )}
      </ScrollView>

      {/* Top-Up Modal */}
      <Modal
        visible={showTopUpModal}
        transparent
        animationType="slide"
        onRequestClose={() => setShowTopUpModal(false)}
      >
        <View style={styles.modalOverlay}>
          <View style={styles.modalContent}>
            <Text style={styles.modalTitle}>Top Up Transit Wallet</Text>
            <Text style={styles.modalSub}>Enter amount in LKR to credit your corporate transit wallet.</Text>

            <Input
              label="Amount (LKR)"
              value={topUpAmountLkr}
              onChangeText={setTopUpAmountLkr}
              keyboardType="numeric"
              placeholder="1000"
            />

            <View style={styles.quickPresetRow}>
              {[500, 1000, 2500, 5000].map((amt) => (
                <TouchableOpacity
                  key={amt}
                  style={styles.presetChip}
                  onPress={() => setTopUpAmountLkr(amt.toString())}
                >
                  <Text style={styles.presetChipText}>+{amt}</Text>
                </TouchableOpacity>
              ))}
            </View>

            <View style={styles.modalActions}>
              <Button
                title="Cancel"
                variant="outline"
                onPress={() => setShowTopUpModal(false)}
                style={styles.modalBtn}
              />
              <Button
                title="Confirm Top Up"
                onPress={handleExecuteTopUp}
                isLoading={isSubmittingTopUp}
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
  errorCard: { borderColor: Colors.danger, marginBottom: Spacing.sm },
  errorText: { color: Colors.danger, fontSize: 13 },
  emptyTitle: { fontSize: 15, fontWeight: '700', color: Colors.textPrimary, marginBottom: 4 },
  balanceCard: { backgroundColor: 'rgba(16, 185, 129, 0.1)', borderColor: 'rgba(16, 185, 129, 0.3)' },
  balanceLabel: { fontSize: 13, color: Colors.textSecondary, fontWeight: '600' },
  balanceValue: { fontSize: 30, fontWeight: '800', color: '#FFFFFF', marginVertical: Spacing.sm },
  balanceActions: { flexDirection: 'row', gap: Spacing.sm, marginTop: Spacing.xs },
  topupBtn: { flex: 1, height: 42 },
  carbonCard: { backgroundColor: Colors.bgCard },
  carbonHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: Spacing.md },
  carbonTitle: { fontSize: 16, fontWeight: '700', color: Colors.textPrimary },
  leafBadge: { backgroundColor: 'rgba(16, 185, 129, 0.2)', paddingHorizontal: 8, paddingVertical: 4, borderRadius: Radius.sm },
  leafText: { fontSize: 12, fontWeight: '700', color: Colors.primaryLight },
  metricsRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingVertical: Spacing.xs },
  metricItem: { flex: 1, alignItems: 'center' },
  metricVal: { fontSize: 18, fontWeight: '800', color: Colors.textPrimary, marginBottom: 2 },
  metricDivider: { width: 1, height: 32, backgroundColor: Colors.border },
  sectionHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginTop: Spacing.lg, marginBottom: Spacing.xs },
  txCard: { marginVertical: 4, paddingVertical: Spacing.sm },
  txRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  txInfo: { flex: 1, marginRight: Spacing.sm },
  txTitle: { fontSize: 14, fontWeight: '600', color: Colors.textPrimary, marginBottom: 2 },
  txAmount: { fontSize: 14, fontWeight: '700' },
  txCredit: { color: Colors.primaryLight },
  txDebit: { color: Colors.textPrimary },
  modalOverlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.7)', justifyContent: 'center', padding: Spacing.lg },
  modalContent: { backgroundColor: Colors.bgCard, borderRadius: Radius.lg, padding: Spacing.lg, borderWidth: 1, borderColor: Colors.border },
  modalTitle: { fontSize: 18, fontWeight: '700', color: Colors.textPrimary, marginBottom: 4 },
  modalSub: { fontSize: 13, color: Colors.textSecondary, marginBottom: Spacing.md },
  quickPresetRow: { flexDirection: 'row', gap: Spacing.xs, marginBottom: Spacing.md },
  presetChip: { flex: 1, paddingVertical: 6, backgroundColor: Colors.bgInput, borderRadius: Radius.sm, alignItems: 'center', borderWidth: 1, borderColor: Colors.border },
  presetChipText: { color: Colors.primaryLight, fontSize: 12, fontWeight: '600' },
  modalActions: { flexDirection: 'row', gap: Spacing.sm, marginTop: Spacing.xs },
  modalBtn: { flex: 1, height: 42 },
});
