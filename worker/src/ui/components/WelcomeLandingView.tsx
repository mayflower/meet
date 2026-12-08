import React, { useState } from 'react';
import { Check, Copy, KeyRound, Mail } from 'lucide-react';
import { Center } from '@astryxdesign/core/Center';
import { Card } from '@astryxdesign/core/Card';
import { Heading } from '@astryxdesign/core/Heading';
import { Text } from '@astryxdesign/core/Text';
import { HStack } from '@astryxdesign/core/HStack';
import { VStack } from '@astryxdesign/core/VStack';
import { FormLayout } from '@astryxdesign/core/FormLayout';
import { TextInput } from '@astryxdesign/core/TextInput';
import { Button } from '@astryxdesign/core/Button';
import { Banner } from '@astryxdesign/core/Banner';
import { Divider } from '@astryxdesign/core/Divider';
import { Avatar } from '@astryxdesign/core/Avatar';
import { getConfiguredAuthProviders, getInstanceInfo } from '../api';
import { formatPercent, useI18n } from '../i18n';
import type { AuthProviderId, PasswordlessAuthResult } from '../types';
import {
  AuthProviderIcon,
  formatAuthProviderLabel,
} from './AuthGateDialog';
import {
  hasPendingEmailAuthChallenge,
  PasswordlessSignInPanel,
} from './PasswordlessSignInPanel';
import { LiveWaveform, ProviderBadge, ProviderIcon } from './ui/primitives';

export interface WelcomeLandingViewProps {
  healthy: boolean;
  authError: string | null;
  onConnectToken: (token: string) => void;
  onPasswordlessAuth?: (result: PasswordlessAuthResult) => void;
  onStartOidcLogin: (providerId?: AuthProviderId) => void;
  onOpenAuthDialog: () => void;
}

function extractTokenInput(raw: string): string {
  const trimmed = raw.trim();
  const hashIdx = trimmed.indexOf('#token=');
  if (hashIdx >= 0) {
    return decodeURIComponent(trimmed.slice(hashIdx + '#token='.length).trim());
  }
  return trimmed;
}

export function WelcomeLandingView({
  authError,
  onConnectToken,
  onPasswordlessAuth,
  onStartOidcLogin,
}: WelcomeLandingViewProps) {
  const { lang, tr } = useI18n();
  const instance = getInstanceInfo();
  const authProviders = getConfiguredAuthProviders(instance);
  const oidcEnabled = authProviders.length > 0;
  const emailAuthEnabled = Boolean(instance.emailAuth?.enabled);
  const passkeysEnabled = Boolean(instance.emailAuth?.passkeysEnabled);
  const hasInteractiveAuth = oidcEnabled || emailAuthEnabled || passkeysEnabled;
  const [tokenInput, setTokenInput] = useState('');
  const [showTokenForm, setShowTokenForm] = useState(!hasInteractiveAuth);
  const [showHybridPasswordless, setShowHybridPasswordless] = useState(() =>
    hasPendingEmailAuthChallenge()
  );
  const [copiedMail, setCopiedMail] = useState(false);

  const exampleLines = [
    {
      time: '00:00:14',
      speaker: 'Anna Lindner',
      share: formatPercent(46, lang),
      text: tr(
        'Lass uns kurz die offenen Punkte für das Release am Donnerstag durchgehen.',
        'Let us walk through the open items for Thursday’s release.'
      ),
    },
    {
      time: '00:00:23',
      speaker: 'Markus Berg',
      share: formatPercent(34, lang),
      text: tr(
        'Die Migration auf dem Datenbank-Cluster ist abgeschlossen, es fehlt nur noch der gemeinsame Abnahmetest.',
        'The database cluster migration is complete—we only need the joint acceptance test.'
      ),
    },
    {
      time: '00:00:35',
      speaker: 'Julia Vogt',
      share: formatPercent(20, lang),
      text: tr(
        'Perfekt, dann planen wir den Testlauf für morgen um zehn Uhr ein und teilen danach direkt das Protokoll.',
        'Great, let us schedule the test run for tomorrow at 10:00 and share the meeting protocol right after.'
      ),
    },
  ];

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = extractTokenInput(tokenInput);
    if (!cleaned) return;
    onConnectToken(cleaned);
  };

  const handleCopyBotMail = async () => {
    if (!instance.botEmail || !navigator.clipboard) return;
    await navigator.clipboard.writeText(instance.botEmail).catch(() => {});
    setCopiedMail(true);
    setTimeout(() => setCopiedMail(false), 1800);
  };

  return (
    <Center axis="horizontal" paddingBlock={10} paddingInline={4}>
      <div className="w-full max-w-5xl grid grid-cols-1 gap-10 lg:grid-cols-12 lg:items-center">
        {/* Left column: Focal value proposition + Sign-in */}
        <VStack gap={5} className="lg:col-span-5">
          <VStack gap={2}>
            <Heading level={1}>
              {tr(
                'Wortprotokolle auf eigener Infrastruktur',
                'Self-Hosted Meeting Protocols'
              )}
            </Heading>
            <Text type="body" color="secondary" className="max-w-[54ch]">
              {tr(
                'Stiller Konferenz-Zuhörer mit isolierter Sprecherzuordnung vor dem Audio-Mix — ohne Cloud-Weitergabe und ohne Stimmprofile.',
                'Silent meeting participant with isolated pre-mix speaker attribution — zero cloud sharing and zero voiceprints.'
              )}
            </Text>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 pt-0.5 text-[13px] text-[var(--color-text-secondary)]">
              {instance.providers.google_meet && (
                <span className="inline-flex items-center gap-1.5">
                  <ProviderIcon provider="google_meet" size={13} />
                  <span>Google Meet</span>
                </span>
              )}
              {instance.providers.teams && (
                <span className="inline-flex items-center gap-1.5">
                  <ProviderIcon provider="teams" size={13} />
                  <span>Microsoft Teams</span>
                </span>
              )}
              {instance.providers.webex && (
                <span className="inline-flex items-center gap-1.5">
                  <ProviderIcon provider="webex" size={13} />
                  <span>Webex</span>
                </span>
              )}
              {instance.providers.zoom && (
                <span className="inline-flex items-center gap-1.5">
                  <ProviderIcon provider="zoom" size={13} />
                  <span>Zoom</span>
                </span>
              )}
            </div>
          </VStack>

          <Card className="wl-auth-surface">
            <VStack gap={3}>
              <Heading level={2}>{tr('Anmelden', 'Sign in')}</Heading>

              {authError && (
                <Banner
                  status="error"
                  container="card"
                  role="alert"
                  title={authError}
                />
              )}

              {oidcEnabled && (
                <VStack gap={2}>
                  {authProviders.map((provider, idx) => (
                    <span
                      key={provider.id}
                      id={idx === 0 ? 'oidc-login-btn' : undefined}
                      data-testid={`auth-provider-btn-${provider.id}`}
                      className="contents"
                    >
                      <Button
                        type="button"
                        variant={idx === 0 ? 'primary' : 'secondary'}
                        size="md"
                        width="fill"
                        icon={<AuthProviderIcon provider={provider.id} />}
                        label={formatAuthProviderLabel(provider, tr)}
                        onClick={() => onStartOidcLogin(provider.id)}
                      />
                    </span>
                  ))}
                </VStack>
              )}

              {oidcEnabled && (emailAuthEnabled || passkeysEnabled) && (
                <>
                  <Divider variant="subtle" />
                  {!showHybridPasswordless ? (
                    <Button
                      type="button"
                      variant="secondary"
                      size="md"
                      width="fill"
                      icon={<Mail className="h-4 w-4" />}
                      label={tr(
                        'Mit E-Mail oder Passkey anmelden',
                        'Sign in with email or passkey'
                      )}
                      onClick={() => setShowHybridPasswordless(true)}
                    />
                  ) : (
                    <VStack gap={2}>
                      <PasswordlessSignInPanel
                        emailEnabled={emailAuthEnabled}
                        passkeysEnabled={passkeysEnabled}
                        primary={false}
                        onAuthenticated={(result) => {
                          if (onPasswordlessAuth) {
                            onPasswordlessAuth(result);
                          } else {
                            onConnectToken(result.token);
                          }
                        }}
                      />
                      <Text type="supporting" color="secondary">
                        {tr(
                          'Gleiche E-Mail-Adresse greift auf dasselbe Konto zu.',
                          'Using the same email address accesses the same account.'
                        )}
                      </Text>
                    </VStack>
                  )}
                </>
              )}

              {!oidcEnabled && (emailAuthEnabled || passkeysEnabled) && (
                <PasswordlessSignInPanel
                  emailEnabled={emailAuthEnabled}
                  passkeysEnabled={passkeysEnabled}
                  primary
                  onAuthenticated={(result) => {
                    if (onPasswordlessAuth) {
                      onPasswordlessAuth(result);
                    } else {
                      onConnectToken(result.token);
                    }
                  }}
                />
              )}

              {hasInteractiveAuth && !showTokenForm ? (
                <div className="pt-1 border-t border-[var(--color-border)]">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    width="fill"
                    label={tr(
                      'Zugangs-Token oder API-Schlüssel verwenden',
                      'Use access token or API key'
                    )}
                    onClick={() => setShowTokenForm(true)}
                  />
                </div>
              ) : (
                <form onSubmit={handleSubmit}>
                  <FormLayout direction="vertical">
                    {hasInteractiveAuth && <Divider variant="subtle" />}
                    <div id="landing-token-input">
                      <TextInput
                        type="password"
                        label={tr(
                          'Zugangs-Token oder API-Schlüssel',
                          'Access token or API key'
                        )}
                        value={tokenInput}
                        onChange={setTokenInput}
                        placeholder={tr(
                          'Token oder API-Schlüssel einfügen…',
                          'Paste token or API key…'
                        )}
                      />
                    </div>
                    <HStack gap={2} vAlign="center">
                      {hasInteractiveAuth && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          label={tr('Abbrechen', 'Cancel')}
                          onClick={() => {
                            setShowTokenForm(false);
                            setTokenInput('');
                          }}
                        />
                      )}
                      <Button
                        type="submit"
                        variant={hasInteractiveAuth ? 'secondary' : 'primary'}
                        size="sm"
                        width="fill"
                        isDisabled={!tokenInput.trim()}
                        icon={<KeyRound className="h-3.5 w-3.5" />}
                        label={tr('Mit Token öffnen', 'Open with token')}
                      />
                    </HStack>
                  </FormLayout>
                </form>
              )}
            </VStack>
          </Card>

          <VStack gap={1} hAlign="start">
            {instance.botEmail && (
              <button
                type="button"
                onClick={handleCopyBotMail}
                className="inline-flex min-h-[44px] sm:min-h-[28px] items-center gap-1.5 rounded-md text-[13px] text-[var(--color-text-secondary)] hover:text-[var(--color-text-primary)] cursor-pointer transition-colors"
              >
                {copiedMail ? (
                  <Check className="h-3.5 w-3.5 shrink-0 wl-copy-pop wl-text-accent" />
                ) : (
                  <Copy className="h-3.5 w-3.5 shrink-0" />
                )}
                <span>
                  {copiedMail
                    ? tr('Kopiert', 'Copied')
                    : `${tr('Per E-Mail einladen:', 'Invite via email:')} ${instance.botEmail}`}
                </span>
              </button>
            )}
            <a
              href={`/privacy?lang=${lang}`}
              className="inline-flex min-h-[44px] sm:min-h-[28px] items-center text-[13px] text-[var(--color-text-secondary)] hover:text-[var(--color-text-primary)] underline"
            >
              {tr('Datenschutz & Löschfristen', 'Privacy & retention')}
            </a>
          </VStack>
        </VStack>

        {/* Right column: Clean editorial transcript specimen */}
        <div className="lg:col-span-7 rounded-xl border border-[var(--color-border)] bg-[var(--color-background-surface)] p-6">
          <VStack gap={3}>
            <HStack justify="between" vAlign="center" wrap="wrap" gap={2}>
              <HStack gap={2} vAlign="center">
                <LiveWaveform />
                <Text type="supporting" weight="semibold" color="primary">
                  {tr('Beispiel-Protokoll', 'Sample Protocol')}
                </Text>
              </HStack>
              <ProviderBadge provider="teams" size="sm" />
            </HStack>

            <Divider variant="subtle" />

            <div className="divide-y divide-[var(--color-border)]">
              {exampleLines.map((line, idx) => (
                <React.Fragment key={line.time}>
                  <div className="py-3">
                    <HStack gap={3} vAlign="start">
                      <Avatar
                        size="sm"
                        shape="circle"
                        name={line.speaker}
                        tabIndex={-1}
                        aria-hidden="true"
                      />
                      <VStack gap={0.5} className="flex-1 min-w-0">
                        <HStack justify="between" vAlign="center" gap={2}>
                          <Text
                            type="supporting"
                            weight="semibold"
                            color="primary"
                          >
                            {line.speaker}
                          </Text>
                          <Text
                            type="supporting"
                            color="secondary"
                            hasTabularNumbers
                          >
                            {line.share} · {line.time}
                          </Text>
                        </HStack>
                        <Text
                          type="body"
                          color="primary"
                          className="max-w-[65ch]"
                        >
                          {line.text}
                        </Text>
                      </VStack>
                    </HStack>
                  </div>
                  {idx === 1 && (
                    <div className="py-2.5 flex items-center justify-between gap-2 text-[12px] wl-warn-text">
                      <span className="font-medium">
                        {tr(
                          'Off-the-Record-Pause (#pause) — nichts aufgezeichnet',
                          'Off-the-Record Pause (#pause) — nothing recorded'
                        )}
                      </span>
                      <span className="tabular-nums opacity-80">
                        00:00:29 – 00:00:33
                      </span>
                    </div>
                  )}
                </React.Fragment>
              ))}
            </div>

            <Divider variant="subtle" />

            <HStack justify="between" vAlign="center" wrap="wrap" gap={2}>
              <Text type="supporting" color="secondary">
                {tr(
                  'Lokale Spracherkennung · Im Chat steuerbar („no“, „#pause“)',
                  'Local speech recognition · In-call chat controls (“no”, “#pause”)'
                )}
              </Text>
              <Text type="supporting" color="secondary" hasTabularNumbers>
                {tr(
                  'Roh-Audio nach {hours}h gelöscht',
                  'Raw audio deleted after {hours}h',
                  { hours: instance.retention.audioHours }
                )}
              </Text>
            </HStack>
          </VStack>
        </div>
      </div>
    </Center>
  );
}
