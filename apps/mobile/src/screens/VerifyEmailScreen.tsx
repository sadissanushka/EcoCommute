import React, { useEffect, useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  SafeAreaView,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  TouchableOpacity,
} from 'react-native';
import { Button, Input, ErrorBanner } from '../components';
import { Colors, Radius, Spacing, Typography } from '../theme';
import { apiClient, parseApiError, refreshSessionTokens } from '../api/client';
import { useAuthStore } from '../store/authStore';

const RESEND_COOLDOWN_SECONDS = 60;

export function describeOtpError(parsed: { code?: string; message?: string; details?: Record<string, any> }): string {
  switch (parsed.code) {
    case 'INVALID_OTP': {
      const left = parsed.details?.attemptsRemaining;
      if (left === 0) {
        return 'Incorrect code. No attempts left — please send a new code.';
      }
      return typeof left === 'number'
        ? `Incorrect code. ${left} attempt${left === 1 ? '' : 's'} left.`
        : 'Incorrect code. Please try again.';
    }
    case 'EXPIRED_OTP':
      return 'This code has expired. Please send a new code.';
    case 'MAX_ATTEMPTS_EXCEEDED':
      return 'Too many incorrect attempts. This code is no longer valid — please send a new code.';
    case 'RATE_LIMIT_EXCEEDED':
      return 'Please wait 60 seconds before requesting another code.';
    case 'INVALID_OR_EXPIRED_OTP':
      return 'No active code found for your email. Please send a new code.';
    case 'EMAIL_SEND_FAILED':
      return 'We could not send the email right now. Please try again in a moment.';
    case 'INVALID_DOMAIN':
      return 'Your email domain is not registered for the corporate commuter program.';
    default:
      return parsed.message || 'Something went wrong. Please try again.';
  }
}

export const VerifyEmailScreen = () => {
  const user = useAuthStore((state) => state.user);
  const applyVerification = useAuthStore((state) => state.applyVerification);
  const logout = useAuthStore((state) => state.logout);
  const email = user?.email ?? '';

  const [code, setCode] = useState('');
  const [codeSent, setCodeSent] = useState(false);
  const [isSending, setIsSending] = useState(false);
  const [isVerifying, setIsVerifying] = useState(false);
  const [cooldown, setCooldown] = useState(0);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = setTimeout(() => setCooldown((s) => s - 1), 1000);
    return () => clearTimeout(timer);
  }, [cooldown]);

  const handleSendCode = async () => {
    if (isSending || cooldown > 0 || !email) return;
    setErrorMessage(null);
    setNotice(null);
    setIsSending(true);
    try {
      const res = await apiClient.post('/otp/request', { email });
      if (res.data?.alreadyVerified) {
        // Verified elsewhere (e.g. another device): pick up the flag and continue.
        const tokens = await refreshSessionTokens();
        await applyVerification(tokens, true);
        return;
      }
      setCodeSent(true);
      setCode('');
      setCooldown(RESEND_COOLDOWN_SECONDS);
      setNotice(`We sent a 6-digit code to ${email}. It expires in 10 minutes.`);
    } catch (err: any) {
      const parsed = parseApiError(err);
      if (parsed.code === 'RATE_LIMIT_EXCEEDED') {
        setCodeSent(true);
        setCooldown(RESEND_COOLDOWN_SECONDS);
      }
      setErrorMessage(describeOtpError(parsed));
    } finally {
      setIsSending(false);
    }
  };

  const handleVerify = async () => {
    if (isVerifying) return;
    if (!/^\d{6}$/.test(code)) {
      setErrorMessage('Enter the 6-digit code from your email.');
      return;
    }
    setErrorMessage(null);
    setNotice(null);
    setIsVerifying(true);
    try {
      await apiClient.post('/otp/confirm', { email, otp: code });

      // The current access token still says unverified; rotate it so the new one carries the flag.
      const tokens = await refreshSessionTokens();
      const me = await apiClient.get('/auth/me', {
        headers: { Authorization: `Bearer ${tokens.accessToken}` },
      });
      // /otp/confirm already succeeded, so fall back to true if the profile omits the flag.
      const verified =
        me.data?.user?.corporate_verified ?? me.data?.user?.corporateVerified ?? true;
      await applyVerification(tokens, verified === true);
    } catch (err: any) {
      const parsed = parseApiError(err);
      if (['MAX_ATTEMPTS_EXCEEDED', 'EXPIRED_OTP', 'INVALID_OR_EXPIRED_OTP'].includes(parsed.code)) {
        setCode('');
      }
      setErrorMessage(describeOtpError(parsed));
    } finally {
      setIsVerifying(false);
    }
  };

  return (
    <SafeAreaView style={styles.safeArea}>
      <KeyboardAvoidingView
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        style={styles.keyboardView}
      >
        <ScrollView contentContainerStyle={styles.container} keyboardShouldPersistTaps="handled">
          <View style={styles.header}>
            <Text style={styles.brand}>EcoCommute</Text>
            <Text style={Typography.titleLarge}>Verify your email</Text>
            <Text style={Typography.subtitle}>
              Confirm your corporate email to book shuttles, join carpools and use your wallet.
            </Text>
            <View style={styles.emailPill}>
              <Text style={styles.emailText}>{email}</Text>
            </View>
          </View>

          {notice ? (
            <View style={styles.notice}>
              <Text style={styles.noticeText}>{notice}</Text>
            </View>
          ) : null}

          <ErrorBanner message={errorMessage} />

          {!codeSent ? (
            <Button
              title="Send code"
              onPress={handleSendCode}
              isLoading={isSending}
              disabled={isSending}
            />
          ) : (
            <>
              <Input
                label="6-digit code"
                placeholder="123456"
                value={code}
                onChangeText={(text) => {
                  setCode(text.replace(/\D/g, '').slice(0, 6));
                  if (errorMessage) setErrorMessage(null);
                }}
                keyboardType="number-pad"
                textContentType="oneTimeCode"
                autoComplete="sms-otp"
                maxLength={6}
                returnKeyType="done"
                onSubmitEditing={() => {
                  void handleVerify();
                }}
                editable={!isVerifying}
              />

              <Button
                title="Verify"
                onPress={handleVerify}
                isLoading={isVerifying}
                disabled={isVerifying || code.length !== 6}
              />

              <View style={styles.resendRow}>
                <Text style={Typography.caption}>Didn't get it? </Text>
                {cooldown > 0 ? (
                  <Text style={Typography.caption}>Resend in {cooldown}s</Text>
                ) : (
                  <TouchableOpacity onPress={handleSendCode} disabled={isSending}>
                    <Text style={styles.linkText}>{isSending ? 'Sending...' : 'Resend code'}</Text>
                  </TouchableOpacity>
                )}
              </View>
            </>
          )}

          <View style={styles.footer}>
            <Text style={Typography.caption}>Wrong account? </Text>
            <TouchableOpacity onPress={() => void logout()} disabled={isVerifying}>
              <Text style={styles.linkText}>Sign out</Text>
            </TouchableOpacity>
          </View>
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  safeArea: {
    flex: 1,
    backgroundColor: Colors.bgDark,
  },
  keyboardView: {
    flex: 1,
  },
  container: {
    flexGrow: 1,
    justifyContent: 'flex-start',
    paddingHorizontal: Spacing.lg,
    paddingVertical: Spacing.xl,
  },
  header: {
    marginBottom: Spacing.lg,
  },
  brand: {
    fontSize: 14,
    fontWeight: '800',
    color: Colors.primary,
    letterSpacing: 1,
    marginBottom: Spacing.xs,
    textTransform: 'uppercase',
  },
  emailPill: {
    alignSelf: 'flex-start',
    marginTop: Spacing.md,
    paddingHorizontal: Spacing.md,
    paddingVertical: Spacing.xs,
    borderRadius: Radius.full,
    backgroundColor: Colors.bgInput,
    borderWidth: 1,
    borderColor: Colors.border,
  },
  emailText: {
    color: Colors.textPrimary,
    fontSize: 13,
    fontWeight: '600',
  },
  notice: {
    backgroundColor: 'rgba(16, 185, 129, 0.15)',
    borderWidth: 1,
    borderColor: Colors.borderActive,
    borderRadius: Radius.md,
    padding: Spacing.sm,
    marginBottom: Spacing.md,
  },
  noticeText: {
    color: Colors.primaryLight,
    fontSize: 13,
  },
  resendRow: {
    flexDirection: 'row',
    justifyContent: 'center',
    marginTop: Spacing.md,
  },
  footer: {
    flexDirection: 'row',
    justifyContent: 'center',
    marginTop: Spacing.xl,
  },
  linkText: {
    color: Colors.primary,
    fontSize: 12,
    fontWeight: '700',
  },
});
