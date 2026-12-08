import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, Fingerprint, Mail, RefreshCw, ShieldCheck } from 'lucide-react';
import { Button } from '@astryxdesign/core/Button';
import { FormLayout } from '@astryxdesign/core/FormLayout';
import { HStack } from '@astryxdesign/core/HStack';
import { Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { VStack } from '@astryxdesign/core/VStack';
import {
  isConditionalPasskeySupported,
  isPasskeySupported,
  loginWithPasskey,
  startEmailAuth,
  verifyEmailAuth,
} from '../api';
import { useI18n } from '../i18n';
import type { PasswordlessAuthResult } from '../types';

const PENDING_EMAIL_AUTH_KEY = 'meet_email_auth_pending';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

interface PendingEmailAuth {
  email: string;
  challengeId: string;
  expiresAt: number;
  expiresMinutes: number;
}

function loadPendingEmailAuth(): PendingEmailAuth | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.sessionStorage.getItem(PENDING_EMAIL_AUTH_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PendingEmailAuth>;
    if (
      typeof parsed.email === 'string' &&
      typeof parsed.challengeId === 'string' &&
      typeof parsed.expiresAt === 'number' &&
      parsed.expiresAt > Date.now() + 5000
    ) {
      return {
        email: parsed.email,
        challengeId: parsed.challengeId,
        expiresAt: parsed.expiresAt,
        expiresMinutes:
          typeof parsed.expiresMinutes === 'number' && parsed.expiresMinutes > 0
            ? parsed.expiresMinutes
            : Math.max(1, Math.round((parsed.expiresAt - Date.now()) / 60000)),
      };
    }
    window.sessionStorage.removeItem(PENDING_EMAIL_AUTH_KEY);
  } catch {
    // ignore storage access issues
  }
  return null;
}

function savePendingEmailAuth(data: PendingEmailAuth | null): void {
  if (typeof window === 'undefined') return;
  try {
    if (!data) {
      window.sessionStorage.removeItem(PENDING_EMAIL_AUTH_KEY);
    } else {
      window.sessionStorage.setItem(PENDING_EMAIL_AUTH_KEY, JSON.stringify(data));
    }
  } catch {
    // ignore storage access issues
  }
}

export function hasPendingEmailAuthChallenge(): boolean {
  return loadPendingEmailAuth() !== null;
}

function localizeAuthError(
  err: unknown,
  fallback: string,
  tr: (de: string, en: string, vars?: Record<string, string | number>) => string
): string {
  const msg = err instanceof Error ? err.message : '';
  const lower = msg.toLowerCase();
  if (lower.includes('invalid or expired sign-in code')) {
    return tr(
      'Der Code ist ungültig oder abgelaufen. Prüfen Sie die 6 Ziffern oder fordern Sie einen neuen Code an.',
      'This code is invalid or expired. Check the 6 digits or request a new code.'
    );
  }
  if (lower.includes('please wait') && lower.includes('seconds')) {
    const match = /\d+/.exec(msg);
    const seconds = match ? Number(match[0]) : 60;
    return tr(
      'Bitte warten Sie noch {seconds} Sekunden, bevor Sie einen neuen Code anfordern.',
      'Please wait {seconds} seconds before requesting another code.',
      { seconds }
    );
  }
  if (lower.includes('too many')) {
    return tr(
      'Zu viele Anmeldeversuche. Bitte warten Sie kurz und versuchen Sie es erneut.',
      'Too many sign-in attempts. Please wait a moment and try again.'
    );
  }
  if (lower.includes('could not be delivered')) {
    return tr(
      'Die Anmelde-E-Mail konnte gerade nicht zugestellt werden. Bitte versuchen Sie es gleich erneut.',
      'The sign-in email could not be delivered right now. Please try again shortly.'
    );
  }
  if (lower.includes('passkey not recognized')) {
    return tr(
      'Dieser Passkey ist hier nicht hinterlegt. Melden Sie sich per E-Mail an und speichern Sie ihn neu.',
      'This passkey is not registered here. Sign in with email and save it again.'
    );
  }
  if (lower.includes('passkey verification failed') || lower.includes('invalid or expired passkey')) {
    return tr(
      'Passkey-Prüfung fehlgeschlagen. Bitte versuchen Sie es erneut oder melden Sie sich per E-Mail an.',
      'Passkey verification failed. Please try again or sign in with email.'
    );
  }
  if (lower.includes('no longer permitted')) {
    return tr(
      'Dieses Konto ist für die Anmeldung nicht mehr freigeschaltet.',
      'This account is no longer permitted to sign in.'
    );
  }
  return msg || fallback;
}

export interface PasswordlessSignInPanelProps {
  emailEnabled: boolean;
  passkeysEnabled: boolean;
  primary?: boolean;
  onAuthenticated: (result: PasswordlessAuthResult) => void;
}

export function PasswordlessSignInPanel({
  emailEnabled,
  passkeysEnabled,
  primary = true,
  onAuthenticated,
}: PasswordlessSignInPanelProps) {
  const { lang, tr } = useI18n();
  const initialPending = useRef<PendingEmailAuth | null>(loadPendingEmailAuth());
  const [step, setStep] = useState<'email' | 'code'>(() =>
    initialPending.current ? 'code' : 'email'
  );
  const [email, setEmail] = useState(() => initialPending.current?.email || '');
  const [challengeId, setChallengeId] = useState(
    () => initialPending.current?.challengeId || ''
  );
  const [expiresMinutes, setExpiresMinutes] = useState(
    () => initialPending.current?.expiresMinutes || 10
  );
  const [code, setCode] = useState('');
  const [cooldown, setCooldown] = useState(0);
  const [busy, setBusy] = useState(false);
  const [passkeyBusy, setPasskeyBusy] = useState(false);
  const [emailError, setEmailError] = useState<string | null>(null);
  const [codeError, setCodeError] = useState<string | null>(null);
  const [passkeyNotice, setPasskeyNotice] = useState<string | null>(null);

  const conditionalAbortRef = useRef<AbortController | null>(null);
  const sendingRef = useRef(false);
  const verifyingRef = useRef(false);
  const passkeyRef = useRef(false);
  const codeInputRef = useRef<HTMLInputElement | null>(null);

  const canPasskey = passkeysEnabled && isPasskeySupported();
  const isValidEmail = EMAIL_RE.test(email.trim());

  // Auto-focus OTP input whenever Step 2 becomes active
  useEffect(() => {
    if (step === 'code') {
      window.requestAnimationFrame(() => {
        codeInputRef.current?.focus();
      });
    }
  }, [step]);

  // Resend cooldown timer
  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = window.setInterval(() => {
      setCooldown((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [cooldown]);

  // Background Conditional UI autofill for saved passkeys
  useEffect(() => {
    if (!canPasskey || step !== 'email') return;
    let active = true;
    const controller = new AbortController();
    conditionalAbortRef.current = controller;

    void isConditionalPasskeySupported().then(async (supported) => {
      if (!active || !supported) return;
      try {
        const res = await loginWithPasskey({
          conditional: true,
          signal: controller.signal,
        });
        if (active) {
          savePendingEmailAuth(null);
          onAuthenticated(res);
        }
      } catch {
        // Ignore silent abort or user dismissal of conditional autofill
      }
    });

    return () => {
      active = false;
      controller.abort();
      if (conditionalAbortRef.current === controller) {
        conditionalAbortRef.current = null;
      }
    };
  }, [canPasskey, onAuthenticated, step]);

  const handleSendCode = useCallback(
    async (e?: React.FormEvent) => {
      e?.preventDefault();
      const trimmed = email.trim();
      if (!EMAIL_RE.test(trimmed)) {
        setEmailError(
          tr(
            'Bitte geben Sie eine gültige E-Mail-Adresse ein.',
            'Please enter a valid email address.'
          )
        );
        return;
      }
      if (sendingRef.current) return;
      sendingRef.current = true;
      setBusy(true);
      setEmailError(null);
      setCodeError(null);
      setPasskeyNotice(null);
      try {
        const res = await startEmailAuth(trimmed, lang);
        const mins = Math.max(1, Math.round((res.expires_in || 600) / 60));
        setChallengeId(res.challenge_id);
        setExpiresMinutes(mins);
        setCode('');
        setCooldown(res.cooldown_seconds || 60);
        setStep('code');
        savePendingEmailAuth({
          email: trimmed,
          challengeId: res.challenge_id,
          expiresAt: Date.now() + (res.expires_in || 600) * 1000,
          expiresMinutes: mins,
        });
      } catch (err) {
        const msg = localizeAuthError(
          err,
          tr(
            'Anmeldecode konnte nicht gesendet werden.',
            'Could not send sign-in code.'
          ),
          tr
        );
        if (step === 'code') {
          setCodeError(msg);
        } else {
          setEmailError(msg);
        }
      } finally {
        sendingRef.current = false;
        setBusy(false);
      }
    },
    [email, lang, step, tr]
  );

  const submitCode = useCallback(
    async (rawCode: string) => {
      const digits = rawCode.replace(/\D+/g, '').slice(0, 6);
      if (!challengeId || digits.length !== 6 || verifyingRef.current) return;
      verifyingRef.current = true;
      setBusy(true);
      setCodeError(null);
      try {
        const res = await verifyEmailAuth({ challengeId, code: digits });
        savePendingEmailAuth(null);
        onAuthenticated(res);
      } catch (err) {
        setCodeError(
          localizeAuthError(
            err,
            tr(
              'Ungültiger oder abgelaufener Code.',
              'Invalid or expired code.'
            ),
            tr
          )
        );
        window.requestAnimationFrame(() => {
          codeInputRef.current?.focus();
          codeInputRef.current?.select();
        });
      } finally {
        verifyingRef.current = false;
        setBusy(false);
      }
    },
    [challengeId, onAuthenticated, tr]
  );

  const handleCodeChange = (nextVal: string) => {
    const digits = nextVal.replace(/\D+/g, '').slice(0, 6);
    const formatted =
      digits.length > 3 ? `${digits.slice(0, 3)} ${digits.slice(3)}` : digits;
    setCode(formatted);
    setCodeError(null);
    if (digits.length === 6) {
      void submitCode(digits);
    }
  };

  const handlePasskeySignIn = async () => {
    if (passkeyRef.current) return;
    passkeyRef.current = true;
    conditionalAbortRef.current?.abort();
    conditionalAbortRef.current = null;
    setPasskeyBusy(true);
    setEmailError(null);
    setPasskeyNotice(null);
    try {
      const res = await loginWithPasskey();
      savePendingEmailAuth(null);
      onAuthenticated(res);
    } catch (err) {
      const name = (err as { name?: string })?.name;
      if (name === 'NotAllowedError') {
        setPasskeyNotice(
          tr(
            'Passkey-Abfrage abgebrochen oder kein passender Passkey auf diesem Gerät gefunden.',
            'Passkey prompt cancelled or no matching passkey found on this device.'
          )
        );
      } else if (name !== 'AbortError') {
        setPasskeyNotice(
          localizeAuthError(
            err,
            tr('Passkey-Anmeldung fehlgeschlagen.', 'Passkey sign-in failed.'),
            tr
          )
        );
      }
    } finally {
      passkeyRef.current = false;
      setPasskeyBusy(false);
    }
  };

  if (!emailEnabled && !canPasskey) {
    return null;
  }

  return (
    <VStack gap={3} data-testid="passwordless-signin-panel">
      {emailEnabled && step === 'email' && (
        <form onSubmit={handleSendCode} noValidate>
          <FormLayout direction="vertical">
            <div data-testid="email-auth-input">
              <TextInput
                type="email"
                label={tr('Per E-Mail anmelden', 'Sign in with email')}
                description={tr(
                  'Wir senden Ihnen einen 6-stelligen Einmalcode und Anmeldelink.',
                  'We will send you a 6-digit one-time code and sign-in link.'
                )}
                value={email}
                onChange={(val) => {
                  setEmail(val);
                  if (emailError) setEmailError(null);
                }}
                status={
                  emailError ? { type: 'error', message: emailError } : undefined
                }
                placeholder={tr('name@firma.de', 'name@company.com')}
                autoComplete="email webauthn"
                startIcon={<Mail className="h-4 w-4" />}
              />
            </div>
            <span data-testid="email-auth-send-btn" className="contents">
              <Button
                type="submit"
                variant={primary ? 'primary' : 'secondary'}
                size="md"
                width="fill"
                isLoading={busy}
                isDisabled={busy || !isValidEmail}
                icon={<Mail className="h-4 w-4" />}
                label={
                  busy
                    ? tr('Code wird gesendet…', 'Sending code…')
                    : tr('Anmeldecode senden', 'Send sign-in code')
                }
              />
            </span>
          </FormLayout>
        </form>
      )}

      {emailEnabled && step === 'code' && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void submitCode(code);
          }}
        >
          <FormLayout direction="vertical">
            <div
              role="status"
              aria-live="polite"
              className="border-b border-[var(--color-border)] pb-3"
            >
              <VStack gap={1}>
                <Text
                  type="body"
                  weight="semibold"
                  color="primary"
                  dir="auto"
                  className="wl-break-anywhere"
                >
                  {tr('Code gesendet an {email}', 'Code sent to {email}', {
                    email,
                  })}
                </Text>
                <Text type="supporting" color="secondary">
                  {tr(
                    'Geben Sie den 6-stelligen Code ein oder klicken Sie auf den Link in der E-Mail. Gültig für {minutes} Min. (ggf. Spam-Ordner prüfen).',
                    'Enter the 6-digit code or click the sign-in link in your email. Valid for {minutes} min (check spam if needed).',
                    { minutes: expiresMinutes }
                  )}
                </Text>
              </VStack>
            </div>
            <div data-testid="email-auth-code-input">
              <TextInput
                ref={codeInputRef}
                hasAutoFocus
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                label={tr('6-stelliger Anmeldecode', '6-digit sign-in code')}
                value={code}
                onChange={handleCodeChange}
                status={
                  codeError ? { type: 'error', message: codeError } : undefined
                }
                placeholder="123 456"
                startIcon={<ShieldCheck className="h-4 w-4" />}
              />
            </div>
            {codeError && (
              <span role="alert" className="sr-only">
                {codeError}
              </span>
            )}
            <span data-testid="email-auth-verify-btn" className="contents">
              <Button
                type="submit"
                variant="primary"
                size="md"
                width="fill"
                isLoading={busy}
                isDisabled={busy || code.replace(/\D+/g, '').length !== 6}
                label={
                  busy
                    ? tr('Wird geprüft…', 'Verifying…')
                    : tr('Anmelden', 'Sign in')
                }
              />
            </span>
            <HStack justify="between" vAlign="center" gap={2} wrap="wrap">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                icon={<ArrowLeft className="h-3.5 w-3.5" />}
                label={tr('Andere E-Mail', 'Different email')}
                onClick={() => {
                  savePendingEmailAuth(null);
                  setStep('email');
                  setCode('');
                  setCodeError(null);
                  setEmailError(null);
                }}
              />
              <Button
                type="button"
                variant="ghost"
                size="sm"
                isDisabled={busy || cooldown > 0}
                icon={<RefreshCw className="h-3.5 w-3.5" />}
                label={
                  cooldown > 0
                    ? tr('Erneut senden ({seconds}s)', 'Resend ({seconds}s)', {
                        seconds: cooldown,
                      })
                    : tr('Code erneut senden', 'Resend code')
                }
                onClick={() => void handleSendCode()}
              />
            </HStack>
          </FormLayout>
        </form>
      )}

      {canPasskey && step === 'email' && (
        <VStack gap={2}>
          {emailEnabled && (
            <div
              className="flex items-center gap-3 text-[12px] text-[var(--color-text-secondary)]"
              aria-hidden="true"
            >
              <span className="h-px flex-1 bg-[var(--color-border)]" />
              <span>{tr('oder', 'or')}</span>
              <span className="h-px flex-1 bg-[var(--color-border)]" />
            </div>
          )}
          <span data-testid="passkey-login-btn" className="contents">
            <Button
              type="button"
              variant={emailEnabled || !primary ? 'secondary' : 'primary'}
              size="md"
              width="fill"
              isLoading={passkeyBusy}
              isDisabled={passkeyBusy}
              icon={<Fingerprint className="h-4 w-4" />}
              label={
                passkeyBusy
                  ? tr('Passkey wird geprüft…', 'Checking passkey…')
                  : tr('Mit Passkey anmelden', 'Sign in with passkey')
              }
              onClick={() => void handlePasskeySignIn()}
            />
          </span>
          {passkeyNotice ? (
            <div role="alert" className="text-[12.5px] text-[var(--color-text-danger,#f87171)]">
              {passkeyNotice}
            </div>
          ) : (
            <Text type="supporting" color="secondary">
              {tr(
                'Ohne Code per Touch ID, Face ID, Windows Hello oder Sicherheitsschlüssel — bleibt lokal auf Ihrem Gerät.',
                'No code needed with Touch ID, Face ID, Windows Hello, or security key — stays local to your device.'
              )}
            </Text>
          )}
        </VStack>
      )}

      {emailEnabled && !canPasskey && step === 'email' && (
        <Text type="supporting" color="secondary">
          {tr('Kein Passwort erforderlich.', 'No password required.')}
        </Text>
      )}
    </VStack>
  );
}
