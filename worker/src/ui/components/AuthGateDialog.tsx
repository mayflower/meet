import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Fingerprint,
  KeyRound,
  LogIn,
  LogOut,
  Mail,
  Plus,
  Trash2,
} from 'lucide-react';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { Layout, LayoutContent } from '@astryxdesign/core/Layout';
import { FormLayout } from '@astryxdesign/core/FormLayout';
import { TextInput } from '@astryxdesign/core/TextInput';
import { Button } from '@astryxdesign/core/Button';
import { Banner } from '@astryxdesign/core/Banner';
import { Avatar } from '@astryxdesign/core/Avatar';
import { Divider } from '@astryxdesign/core/Divider';
import { HStack } from '@astryxdesign/core/HStack';
import { VStack } from '@astryxdesign/core/VStack';
import { Text } from '@astryxdesign/core/Text';
import {
  deletePasskey,
  getConfiguredAuthProviders,
  getInstanceInfo,
  isPasskeySupported,
  listPasskeys,
  registerPasskey,
} from '../api';
import { formatShortDate, useI18n } from '../i18n';
import type {
  AuthMode,
  AuthProviderId,
  AuthProviderOption,
  PasskeyItem,
  PasswordlessAuthResult,
} from '../types';
import {
  hasPendingEmailAuthChallenge,
  PasswordlessSignInPanel,
} from './PasswordlessSignInPanel';

export function AuthProviderIcon({ provider }: { provider: AuthProviderId }) {
  if (provider === 'google') {
    return (
      <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-white p-0.5">
        <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" aria-hidden="true">
          <path
            fill="#4285F4"
            d="M23.49 12.27c0-.79-.07-1.54-.2-2.27H12v4.3h6.45a5.52 5.52 0 0 1-2.39 3.62v3h3.87c2.26-2.08 3.56-5.15 3.56-8.65Z"
          />
          <path
            fill="#34A853"
            d="M12 24c3.24 0 5.96-1.07 7.95-2.91l-3.87-3c-1.07.72-2.45 1.15-4.08 1.15-3.14 0-5.8-2.12-6.75-4.97H1.25v3.1A12 12 0 0 0 12 24Z"
          />
          <path
            fill="#FBBC05"
            d="M5.25 14.27a7.2 7.2 0 0 1 0-4.54v-3.1H1.25a12 12 0 0 0 0 10.74l4-3.1Z"
          />
          <path
            fill="#EA4335"
            d="M12 4.76c1.76 0 3.35.61 4.6 1.8l3.45-3.45C17.95 1.18 15.23 0 12 0 7.31 0 3.25 2.69 1.25 6.63l4 3.1C6.2 6.88 8.86 4.76 12 4.76Z"
          />
        </svg>
      </span>
    );
  }
  if (provider === 'entra') {
    return (
      <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-sm bg-white p-0.5">
        <svg className="h-3.5 w-3.5" viewBox="0 0 21 21" aria-hidden="true">
          <rect x="1" y="1" width="9" height="9" fill="#F25022" />
          <rect x="11" y="1" width="9" height="9" fill="#7FBA00" />
          <rect x="1" y="11" width="9" height="9" fill="#00A4EF" />
          <rect x="11" y="11" width="9" height="9" fill="#FFB900" />
        </svg>
      </span>
    );
  }
  return <LogIn className="h-4 w-4" />;
}

export function formatAuthProviderLabel(
  provider: AuthProviderOption,
  tr: (de: string, en: string, vars?: Record<string, string | number>) => string,
  renew = false
): string {
  if (renew) {
    if (provider.id === 'google') {
      return tr('Mit Google neu anmelden', 'Switch / renew Google account');
    }
    if (provider.id === 'entra') {
      return tr(
        'Mit Microsoft (Entra ID) neu anmelden',
        'Switch / renew Microsoft (Entra ID) account'
      );
    }
    return tr(
      'SSO-Sitzung erneuern / Konto wechseln',
      'Renew SSO session / switch account'
    );
  }
  if (provider.id === 'google') {
    return tr('Mit Google anmelden', 'Sign in with Google');
  }
  if (provider.id === 'entra') {
    return tr(
      'Mit Microsoft (Entra ID) anmelden',
      'Sign in with Microsoft (Entra ID)'
    );
  }
  if (provider.label && provider.label !== 'SSO (OIDC)') {
    return tr('Mit {provider} anmelden', 'Sign in with {provider}', {
      provider: provider.label,
    });
  }
  return tr('Mit SSO anmelden', 'Sign in with SSO');
}

export interface AuthGateDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  currentToken: string;
  authMode: AuthMode;
  authError: string | null;
  onSaveToken: (token: string) => void;
  onPasswordlessAuth?: (result: PasswordlessAuthResult) => void;
  onPasskeyRegistered?: () => void;
  onStartOidcLogin: (providerId?: AuthProviderId) => void;
}

export function AuthGateDialog({
  open,
  onOpenChange,
  currentToken,
  authMode,
  authError,
  onSaveToken,
  onPasswordlessAuth,
  onPasskeyRegistered,
  onStartOidcLogin,
}: AuthGateDialogProps) {
  const { lang, tr } = useI18n();
  const instance = getInstanceInfo();
  const authProviders = getConfiguredAuthProviders(instance);
  const oidcEnabled = authProviders.length > 0;
  const emailAuthEnabled = Boolean(instance.emailAuth?.enabled);
  const passkeysEnabled = Boolean(instance.emailAuth?.passkeysEnabled);
  const canManagePasskeys = Boolean(passkeysEnabled && isPasskeySupported());
  const currentUser = authMode.kind === 'operator' ? authMode.user : undefined;
  const isReaderSession = authMode.kind === 'reader';
  const hasInteractiveAuth =
    oidcEnabled || (!currentUser && (emailAuthEnabled || passkeysEnabled));

  const [value, setValue] = useState('');
  const [showTokenForm, setShowTokenForm] = useState(false);
  const [showSsoSwitch, setShowSsoSwitch] = useState(false);
  const [showHybridPasswordless, setShowHybridPasswordless] = useState(false);
  const [passkeys, setPasskeys] = useState<PasskeyItem[]>([]);
  const [passkeysLoading, setPasskeysLoading] = useState(false);
  const [passkeysError, setPasskeysError] = useState<string | null>(null);
  const [passkeyBusy, setPasskeyBusy] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [passkeyNotice, setPasskeyNotice] = useState<{
    status: 'success' | 'error';
    text: string;
  } | null>(null);

  const registeringRef = useRef(false);
  const deletingRef = useRef(false);

  const loadPasskeys = useCallback(async () => {
    if (!currentUser || !currentToken || !passkeysEnabled) {
      setPasskeys([]);
      setPasskeysLoading(false);
      setPasskeysError(null);
      return;
    }
    setPasskeysLoading(true);
    setPasskeysError(null);
    try {
      const items = await listPasskeys(currentToken);
      setPasskeys(items);
    } catch {
      setPasskeysError(
        tr(
          'Passkeys konnten gerade nicht geladen werden.',
          'Could not load passkeys right now.'
        )
      );
    } finally {
      setPasskeysLoading(false);
    }
  }, [currentToken, currentUser, passkeysEnabled, tr]);

  useEffect(() => {
    if (open) {
      setValue(currentUser || isReaderSession ? '' : currentToken);
      setShowTokenForm(!hasInteractiveAuth && !currentUser);
      setShowSsoSwitch(false);
      setShowHybridPasswordless(hasPendingEmailAuthChallenge());
      setConfirmDeleteId(null);
      setPasskeyNotice(null);
      void loadPasskeys();
    }
  }, [
    currentToken,
    currentUser,
    hasInteractiveAuth,
    isReaderSession,
    loadPasskeys,
    open,
  ]);

  const handleRegisterPasskey = async () => {
    if (!currentToken || registeringRef.current) return;
    registeringRef.current = true;
    setPasskeyBusy(true);
    setPasskeyNotice(null);
    setConfirmDeleteId(null);
    try {
      const created = await registerPasskey(currentToken);
      setPasskeys((prev) => [created, ...prev]);
      setPasskeysError(null);
      onPasskeyRegistered?.();
      setPasskeyNotice({
        status: 'success',
        text: tr(
          'Passkey gespeichert. Nächstes Mal genügt ein Klick ohne E-Mail.',
          'Passkey saved. Next time you can sign in with one click and no email.'
        ),
      });
    } catch (err) {
      const name = (err as { name?: string })?.name;
      if (name === 'NotAllowedError') {
        setPasskeyNotice({
          status: 'error',
          text: tr(
            'Passkey-Abfrage abgebrochen oder abgelaufen. Bitte erneut versuchen.',
            'Passkey prompt was cancelled or timed out. Please try again.'
          ),
        });
      } else if (name !== 'AbortError') {
        setPasskeyNotice({
          status: 'error',
          text:
            err instanceof Error
              ? err.message
              : tr(
                  'Passkey konnte nicht gespeichert werden.',
                  'Could not save passkey.'
                ),
        });
      }
    } finally {
      registeringRef.current = false;
      setPasskeyBusy(false);
    }
  };

  const handleDeletePasskey = async (id: string) => {
    if (!currentToken || deletingRef.current) return;
    deletingRef.current = true;
    setDeletingId(id);
    setPasskeyNotice(null);
    try {
      await deletePasskey(currentToken, id);
      setPasskeys((prev) => prev.filter((item) => item.id !== id));
      setConfirmDeleteId(null);
    } catch (err) {
      setPasskeyNotice({
        status: 'error',
        text:
          err instanceof Error
            ? err.message
            : tr(
                'Passkey konnte nicht entfernt werden.',
                'Could not remove passkey.'
              ),
      });
    } finally {
      deletingRef.current = false;
      setDeletingId(null);
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    onSaveToken(value.trim());
    if (value.trim()) {
      onOpenChange(false);
    }
  };

  return (
    <Dialog
      isOpen={open}
      onOpenChange={onOpenChange}
      width={480}
      purpose="form"
    >
      <Layout
        height="auto"
        header={
          <DialogHeader
            title={
              currentUser
                ? tr('Konto & Zugang', 'Account & Access')
                : tr('Anmelden', 'Sign in')
            }
            subtitle={
              currentUser
                ? tr(
                    'Verwalten Sie Ihr Konto, Ihre Passkeys und Ihren Zugang.',
                    'Manage your account, passkeys, and access.'
                  )
                : tr(
                    'Melden Sie sich mit Ihrem Konto an oder verwenden Sie einen Zugangs-Token.',
                    'Sign in with your account or use an access token.'
                  )
            }
            onOpenChange={onOpenChange}
          />
        }
        content={
          <LayoutContent>
            <VStack gap={4} className="wl-auth-surface">
              {authError && (
                <Banner
                  status="error"
                  container="card"
                  role="alert"
                  title={authError}
                />
              )}

              {currentUser && (
                <HStack justify="between" vAlign="center" gap={3}>
                  <HStack gap={2} vAlign="center" className="min-w-0">
                    <Avatar
                      size="sm"
                      shape="circle"
                      name={currentUser.name}
                      tabIndex={-1}
                      aria-hidden="true"
                    />
                    <VStack gap={0} className="min-w-0">
                      <Text
                        type="body"
                        weight="semibold"
                        color="primary"
                        dir="auto"
                        className="wl-break-anywhere"
                      >
                        {currentUser.name}
                      </Text>
                      <Text
                        type="supporting"
                        color="secondary"
                        dir="auto"
                        className="wl-break-anywhere"
                      >
                        {currentUser.email}
                      </Text>
                    </VStack>
                  </HStack>

                  <Button
                    type="button"
                    variant="destructive"
                    size="sm"
                    icon={<LogOut className="h-3.5 w-3.5" />}
                    label={tr('Abmelden', 'Sign out')}
                    onClick={() => {
                      setValue('');
                      onSaveToken('');
                      onOpenChange(false);
                    }}
                  />
                </HStack>
              )}

              {currentUser && passkeysEnabled && (
                <>
                  <Divider variant="subtle" />
                  <VStack gap={2} data-testid="passkeys-manager">
                    <HStack justify="between" vAlign="center" gap={2} wrap="wrap">
                      <HStack gap={1.5} vAlign="center">
                        <Fingerprint className="h-4 w-4 text-[var(--color-text-secondary)]" />
                        <Text type="body" weight="semibold" color="primary">
                          {tr('Passkeys', 'Passkeys')}
                        </Text>
                      </HStack>
                      {canManagePasskeys && (
                        <span
                          data-testid="passkey-register-btn"
                          className="contents"
                        >
                          <Button
                            type="button"
                            variant="primary"
                            size="sm"
                            isLoading={passkeyBusy}
                            isDisabled={passkeyBusy || deletingId !== null}
                            icon={<Plus className="h-3.5 w-3.5" />}
                            label={
                              passkeyBusy
                                ? tr('Wird gespeichert…', 'Saving…')
                                : tr('Passkey speichern', 'Save passkey')
                            }
                            onClick={() => void handleRegisterPasskey()}
                          />
                        </span>
                      )}
                    </HStack>

                    <Text type="supporting" color="secondary">
                      {tr(
                        'Passkeys bleiben lokal auf Ihrem Gerät und gelten ausschließlich für diese Instanz.',
                        'Passkeys stay local to your device and apply exclusively to this instance.'
                      )}
                    </Text>

                    {passkeyNotice && (
                      <Banner
                        status={passkeyNotice.status}
                        container="card"
                        role={
                          passkeyNotice.status === 'error' ? 'alert' : 'status'
                        }
                        title={passkeyNotice.text}
                      />
                    )}

                    {passkeysLoading ? (
                      <Text
                        type="supporting"
                        color="secondary"
                        role="status"
                        aria-live="polite"
                      >
                        {tr('Passkeys werden geladen…', 'Loading passkeys…')}
                      </Text>
                    ) : passkeysError ? (
                      <HStack justify="between" vAlign="center" gap={2}>
                        <Text
                          type="supporting"
                          color="secondary"
                          role="alert"
                        >
                          {passkeysError}
                        </Text>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          label={tr('Erneut laden', 'Retry')}
                          onClick={() => void loadPasskeys()}
                        />
                      </HStack>
                    ) : passkeys.length === 0 ? (
                      <Text type="supporting" color="secondary">
                        {tr(
                          'Noch kein Passkey gespeichert. Speichern Sie einen Passkey für 1-Klick-Anmeldung ohne E-Mail.',
                          'No passkey saved yet. Save a passkey for one-click sign-in without email.'
                        )}
                      </Text>
                    ) : (
                      <div className="divide-y divide-[var(--color-border)] border-t border-[var(--color-border)]">
                        {passkeys.map((pk) => {
                          const createdLabel = formatShortDate(
                            pk.created_at,
                            lang
                          );
                          const lastUsedLabel = formatShortDate(
                            pk.last_used_at,
                            lang
                          );
                          const isConfirming = confirmDeleteId === pk.id;
                          const isDeletingThis = deletingId === pk.id;
                          return (
                            <div
                              key={pk.id}
                              data-testid={`passkey-item-${pk.id}`}
                              className="py-2.5"
                            >
                              <HStack
                                justify="between"
                                vAlign="center"
                                gap={2}
                                wrap="wrap"
                              >
                                <VStack gap={0} className="min-w-0 flex-1">
                                  <Text
                                    type="supporting"
                                    weight="semibold"
                                    color="primary"
                                    dir="auto"
                                    className="wl-break-anywhere"
                                  >
                                    {pk.device_label}
                                  </Text>
                                  <Text type="supporting" color="secondary">
                                    {[
                                      createdLabel
                                        ? tr(
                                            'Erstellt am {date}',
                                            'Created {date}',
                                            { date: createdLabel }
                                          )
                                        : null,
                                      lastUsedLabel
                                        ? tr(
                                            'Zuletzt genutzt {date}',
                                            'Last used {date}',
                                            { date: lastUsedLabel }
                                          )
                                        : null,
                                    ]
                                      .filter(Boolean)
                                      .join(' · ')}
                                  </Text>
                                </VStack>

                                {isConfirming ? (
                                  <HStack gap={1.5} vAlign="center">
                                    <Button
                                      type="button"
                                      variant="ghost"
                                      size="sm"
                                      isDisabled={isDeletingThis}
                                      label={tr('Abbrechen', 'Cancel')}
                                      onClick={() => setConfirmDeleteId(null)}
                                    />
                                    <Button
                                      type="button"
                                      variant="destructive"
                                      size="sm"
                                      isLoading={isDeletingThis}
                                      isDisabled={
                                        passkeyBusy || deletingId !== null
                                      }
                                      label={
                                        isDeletingThis
                                          ? tr('Entfernt…', 'Removing…')
                                          : tr(
                                              'Wirklich entfernen',
                                              'Confirm remove'
                                            )
                                      }
                                      onClick={() =>
                                        void handleDeletePasskey(pk.id)
                                      }
                                    />
                                  </HStack>
                                ) : (
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="sm"
                                    isDisabled={
                                      passkeyBusy || deletingId !== null
                                    }
                                    icon={<Trash2 className="h-3.5 w-3.5" />}
                                    label={tr('Entfernen', 'Remove')}
                                    onClick={() => setConfirmDeleteId(pk.id)}
                                  />
                                )}
                              </HStack>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </VStack>
                </>
              )}

              {!currentUser && oidcEnabled && (
                <VStack gap={2}>
                  {authProviders.map((provider, idx) => (
                    <span
                      key={provider.id}
                      data-testid={`auth-dialog-provider-${provider.id}`}
                      className="contents"
                    >
                      <Button
                        type="button"
                        variant={idx === 0 ? 'primary' : 'secondary'}
                        size="md"
                        width="fill"
                        icon={<AuthProviderIcon provider={provider.id} />}
                        label={formatAuthProviderLabel(provider, tr, false)}
                        onClick={() => onStartOidcLogin(provider.id)}
                      />
                    </span>
                  ))}
                </VStack>
              )}

              {!currentUser &&
                oidcEnabled &&
                (emailAuthEnabled || passkeysEnabled) && (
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
                      <PasswordlessSignInPanel
                        emailEnabled={emailAuthEnabled}
                        passkeysEnabled={passkeysEnabled}
                        primary={false}
                        onAuthenticated={(result) => {
                          if (onPasswordlessAuth) {
                            onPasswordlessAuth(result);
                          } else {
                            onSaveToken(result.token);
                          }
                          onOpenChange(false);
                        }}
                      />
                    )}
                  </>
                )}

              {!currentUser &&
                !oidcEnabled &&
                (emailAuthEnabled || passkeysEnabled) && (
                  <PasswordlessSignInPanel
                    emailEnabled={emailAuthEnabled}
                    passkeysEnabled={passkeysEnabled}
                    primary
                    onAuthenticated={(result) => {
                      if (onPasswordlessAuth) {
                        onPasswordlessAuth(result);
                      } else {
                        onSaveToken(result.token);
                      }
                      onOpenChange(false);
                    }}
                  />
                )}

              {currentUser && oidcEnabled && (
                <>
                  <Divider variant="subtle" />
                  {!showSsoSwitch ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      width="fill"
                      icon={<LogIn className="h-3.5 w-3.5" />}
                      label={tr(
                        'Konto über SSO wechseln',
                        'Switch account via SSO'
                      )}
                      onClick={() => setShowSsoSwitch(true)}
                    />
                  ) : (
                    <VStack gap={2}>
                      {authProviders.map((provider) => (
                        <span
                          key={provider.id}
                          data-testid={`auth-dialog-provider-${provider.id}`}
                          className="contents"
                        >
                          <Button
                            type="button"
                            variant="secondary"
                            size="md"
                            width="fill"
                            icon={<AuthProviderIcon provider={provider.id} />}
                            label={formatAuthProviderLabel(provider, tr, true)}
                            onClick={() => onStartOidcLogin(provider.id)}
                          />
                        </span>
                      ))}
                    </VStack>
                  )}
                </>
              )}

              {isReaderSession && (
                <>
                  <Divider variant="subtle" />
                  <HStack justify="between" vAlign="center" gap={2} wrap="wrap">
                    <Text type="supporting" color="secondary">
                      {tr(
                        'Geteiltes Protokoll im Lese-Modus geöffnet — nach der Anmeldung wird es Ihrem Konto zugeordnet.',
                        'Viewing a shared protocol — signing in will add it to your account.'
                      )}
                    </Text>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      icon={<LogOut className="h-3.5 w-3.5" />}
                      label={tr('Lese-Ansicht schließen', 'Leave shared view')}
                      onClick={() => {
                        setValue('');
                        onSaveToken('');
                        onOpenChange(false);
                      }}
                    />
                  </HStack>
                </>
              )}

              {(hasInteractiveAuth || currentUser) && !showTokenForm ? (
                <div className="pt-1 border-t border-[var(--color-border)]">
                  <HStack justify="between" vAlign="center" gap={2}>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      icon={<KeyRound className="h-3.5 w-3.5" />}
                      label={tr(
                        'Zugangs-Token oder API-Schlüssel verwenden',
                        'Use access token or API key'
                      )}
                      onClick={() => setShowTokenForm(true)}
                    />
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      label={tr('Schließen', 'Close')}
                      onClick={() => onOpenChange(false)}
                    />
                  </HStack>
                </div>
              ) : (
                <>
                  {(hasInteractiveAuth || currentUser) && (
                    <Divider variant="subtle" />
                  )}
                  <form onSubmit={handleSubmit}>
                    <FormLayout direction="vertical">
                      <div id="api-token-field">
                        <TextInput
                          type="password"
                          label={tr(
                            'Zugangs-Token oder API-Schlüssel',
                            'Access token or API key'
                          )}
                          description={tr(
                            'Wird ausschließlich lokal in Ihrem Browser gespeichert.',
                            'Stored exclusively in your local browser storage.'
                          )}
                          value={value}
                          onChange={setValue}
                          placeholder={tr(
                            'Token hier einfügen…',
                            'Paste token here…'
                          )}
                          startIcon={<KeyRound className="h-4 w-4" />}
                        />
                      </div>

                      <HStack justify="between" vAlign="center" gap={2}>
                        {currentToken && !currentUser && !isReaderSession ? (
                          <Button
                            type="button"
                            variant="destructive"
                            size="sm"
                            icon={<Trash2 className="h-3.5 w-3.5" />}
                            label={tr('Abmelden / Löschen', 'Sign out / Clear')}
                            onClick={() => {
                              setValue('');
                              onSaveToken('');
                            }}
                          />
                        ) : (
                          <div />
                        )}

                        <HStack gap={2}>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            label={
                              hasInteractiveAuth || currentUser
                                ? tr('Abbrechen', 'Cancel')
                                : tr('Schließen', 'Close')
                            }
                            onClick={() => {
                              if (hasInteractiveAuth || currentUser) {
                                setShowTokenForm(false);
                                setValue('');
                              } else {
                                onOpenChange(false);
                              }
                            }}
                          />
                          <span id="save-token">
                            <Button
                              type="submit"
                              variant={
                                hasInteractiveAuth || currentUser
                                  ? 'secondary'
                                  : 'primary'
                              }
                              size="sm"
                              isDisabled={!value.trim()}
                              label={tr('Token übernehmen', 'Apply token')}
                            />
                          </span>
                        </HStack>
                      </HStack>
                    </FormLayout>
                  </form>
                </>
              )}
            </VStack>
          </LayoutContent>
        }
      />
    </Dialog>
  );
}
