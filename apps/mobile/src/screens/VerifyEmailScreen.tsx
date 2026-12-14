import React, { useEffect, useState } from 'react';
import { View, Text, StyleSheet, SafeAreaView, ScrollView, Alert } from 'react-native';
import { StackScreenProps } from '@react-navigation/stack';
import { Button, Card, ErrorBanner, Input } from '../components';
import { Colors, Spacing, Typography, Radius } from '../theme';
import { apiClient } from '../api/client';
import { useAuthStore } from '../store/authStore';
import { saveSession } from '../utils/secureStorage';
import { MainStackParamList } from '../navigation/types';
import {
  cooldownFromError,
  isCompleteOtp,
  normaliseOtpInput,
  otpErrorMessage,
  shouldAutoRequestCode,
  verificationIntro,
} from '../lib/verification';

type Props = StackScreenProps<MainStackParamList, 'VerifyEmail'>;

interface OtpRequestResponse {
  status: 'sent';
  message: string;
  company: string;
  expiresInMinutes: number;
  resendAfterSec: number;
}

/**
 * Corporate email OTP verification (Module 4). The code goes to the signed-in employee's own
 * account email via safety-service; confirming it sets core.users.corporate_verified, which
 * booking-service checks before any seat can be booked.
 */
export const VerifyEmailScreen = ({ navigation, route }: Props) => {
  const user = useAuthStore((s) => s.user);
  const email = user?.email ?? '';

  const [sentInfo, setSentInfo] = useState<OtpRequestResponse | null>(null);
  const [code, setCode] = useState('');
  const [requesting, setRequesting] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [resendAt, setResendAt] = useState<number | null>(null);
  const reason = route.params?.reason;

  // Leaves the screen: back to where the user came from, or into the app after sign-up.
  const done = () => {
    useAuthStore.getState().setVerifyAfterSignUp(false);
    if (navigation.canGoBack()) navigation.goBack();
    else navigation.replace('Tabs');
  };

  // Re-enable "Resend" once the server-side cooldown has passed (one timeout, no ticking).
  useEffect(() => {
    if (resendAt === null) return;
    const wait = resendAt - Date.now();
    if (wait <= 0) {
      setResendAt(null);
      return;
    }
    const t = setTimeout(() => setResendAt(null), wait);
    return () => clearTimeout(t);
  }, [resendAt]);

  const requestCode = async () => {
    if (!email) return;
    setRequesting(true);
    setError(null);
    try {
      const res = await apiClient.post<OtpRequestResponse>('/otp/request', { email });
      setSentInfo(res.data);
      setCode('');
      setResendAt(Date.now() + res.data.resendAfterSec * 1000);
    } catch (err: any) {
      const wait = cooldownFromError(err);
      if (wait > 0) setResendAt(Date.now() + wait * 1000);
      setError(otpErrorMessage(err));
    } finally {
      setRequesting(false);
    }
  };

  // Right after sign-up the code is sent without an extra tap (once per screen visit).
  useEffect(() => {
    if (shouldAutoRequestCode(reason) && !user?.corporateVerified) requestCode();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const confirmCode = async (value: string) => {
    if (!isCompleteOtp(value) || confirming) return;
    setConfirming(true);
    setError(null);
    try {
      await apiClient.post('/otp/confirm', { email, otp: value });
      const { user: current, accessToken, refreshToken } = useAuthStore.getState();
      if (current) {
        const updated = { ...current, corporateVerified: true };
        useAuthStore.getState().setUser(updated);
        if (accessToken && refreshToken) {
          await saveSession({ accessToken, refreshToken }, updated).catch(() => undefined);
        }
      }
      Alert.alert('Email verified', 'Your corporate email is verified. You can now book rides and shuttles.', [
        { text: 'OK', onPress: done },
      ]);
    } catch (err: any) {
      // A spent guess budget burns the code; keep "Resend" locked until the server will issue one.
      const wait = cooldownFromError(err);
      if (wait > 0) setResendAt(Date.now() + wait * 1000);
      setError(otpErrorMessage(err));
      setCode('');
    } finally {
      setConfirming(false);
    }
  };

  const onCodeChange = (text: string) => {
    const next = normaliseOtpInput(text);
    setCode(next);
    if (isCompleteOtp(next)) confirmCode(next);
  };

  if (user?.corporateVerified) {
    return (
      <SafeAreaView style={styles.safeArea}>
        <View style={styles.container}>
          <Text style={Typography.titleLarge}>Email verified</Text>
          <Text style={[Typography.subtitle, styles.gap]}>{email} is already verified.</Text>
          <Button title="Continue" onPress={done} style={styles.gap} />
        </View>
      </SafeAreaView>
    );
  }

  const resendLocked = resendAt !== null;

  return (
    <SafeAreaView style={styles.safeArea}>
      <ScrollView contentContainerStyle={styles.container} keyboardShouldPersistTaps="handled">
        <Text style={Typography.titleLarge}>Verify your corporate email</Text>
        <Text style={[Typography.subtitle, styles.gap]}>
          {verificationIntro(reason)} We'll email a 6-digit code to your account address.
        </Text>

        <Card style={styles.gap}>
          <Text style={Typography.caption}>Account email</Text>
          <Text style={styles.email}>{email || 'No email on this account'}</Text>
          {sentInfo && (
            <Text style={[Typography.caption, styles.sentNote]}>
              Code sent ({sentInfo.company}). It expires in {sentInfo.expiresInMinutes} minutes.
            </Text>
          )}
        </Card>

        {error && <ErrorBanner message={error} />}

        {sentInfo ? (
          <>
            <Input
              label="6-digit code"
              value={code}
              onChangeText={onCodeChange}
              keyboardType="number-pad"
              textContentType="oneTimeCode"
              autoComplete="sms-otp"
              maxLength={6}
              editable={!confirming}
              placeholder="000000"
              style={styles.codeInput}
              accessibilityLabel="Verification code"
            />
            <Button
              title="Verify"
              onPress={() => confirmCode(code)}
              isLoading={confirming}
              disabled={!isCompleteOtp(code)}
            />
            <Button
              title={resendLocked ? 'Resend available shortly' : 'Resend code'}
              variant="outline"
              onPress={requestCode}
              isLoading={requesting}
              disabled={resendLocked}
              style={styles.gap}
            />
          </>
        ) : (
          <Button
            title={resendLocked ? 'Please wait before requesting' : 'Send code'}
            onPress={requestCode}
            isLoading={requesting}
            disabled={!email || resendLocked}
          />
        )}

        <Button title="Verify later" variant="outline" onPress={done} disabled={confirming} style={styles.gap} />
      </ScrollView>
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  safeArea: { flex: 1, backgroundColor: Colors.bgDark },
  container: { padding: Spacing.lg, gap: Spacing.md },
  gap: { marginTop: Spacing.sm },
  email: { ...Typography.body, fontWeight: '600', marginTop: Spacing.xs },
  sentNote: { marginTop: Spacing.sm, color: Colors.success },
  codeInput: { fontSize: 22, letterSpacing: 8, textAlign: 'center', borderRadius: Radius.md },
});
