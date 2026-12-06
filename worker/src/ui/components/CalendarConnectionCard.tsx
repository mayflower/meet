import { useState } from 'react';
import { Link2, RefreshCw, Trash2 } from 'lucide-react';
import { AlertDialog } from '@astryxdesign/core/AlertDialog';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { HStack } from '@astryxdesign/core/HStack';
import { MoreMenu } from '@astryxdesign/core/MoreMenu';
import { Switch } from '@astryxdesign/core/Switch';
import { Text } from '@astryxdesign/core/Text';
import { VStack } from '@astryxdesign/core/VStack';
import { useI18n } from '../i18n';
import type { CalendarConnectionInfo } from '../types';
import { StatusIndicator } from './ui/primitives';

export interface CalendarConnectionCardProps {
  provider: 'google' | 'microsoft';
  titleLabel: string;
  conn: CalendarConnectionInfo | undefined;
  enabled: boolean | undefined;
  needsWriteUpgrade: boolean;
  oauthBusy: string | null;
  onConnect: (provider: 'google' | 'microsoft') => void;
  onSync: (connectionId: string) => void;
  onDisconnect: (connectionId: string) => void;
  onUpdateSetting: (
    conn: CalendarConnectionInfo,
    patch: { skip_private_events?: boolean; skip_one_on_one?: boolean }
  ) => void;
}

export function CalendarConnectionCard({
  provider,
  titleLabel,
  conn,
  enabled,
  needsWriteUpgrade,
  oauthBusy,
  onConnect,
  onSync,
  onDisconnect,
  onUpdateSetting,
}: CalendarConnectionCardProps) {
  const { localeTag, tr } = useI18n();
  const [confirmDisconnectOpen, setConfirmDisconnectOpen] = useState(false);

  return (
    <>
    <Card>
      <VStack gap={2}>
        <HStack justify="between" vAlign="center" gap={2}>
          <Text type="body" weight="semibold" color="primary">
            {titleLabel}
          </Text>
          {conn ? (
            needsWriteUpgrade ? (
              <StatusIndicator
                variant="warning"
                weight="medium"
                label={tr(
                  'Nur Lesen · Schreibzugriff erneuern',
                  'Read-only · Reconnect for write access'
                )}
              />
            ) : (
              <StatusIndicator
                variant="success"
                weight="medium"
                label={tr('Verbunden', 'Connected')}
              />
            )
          ) : null}
        </HStack>

        {conn ? (
          <VStack gap={2}>
            <HStack justify="between" vAlign="center" wrap="wrap" gap={2}>
              <VStack gap={0.5}>
                <Text type="supporting" weight="semibold" color="primary">
                  {conn.account_email}
                </Text>
                {conn.sync_error ? (
                  <Text type="supporting" color="secondary">
                    {conn.sync_error}
                  </Text>
                ) : conn.last_synced_at ? (
                  <Text type="supporting" color="secondary" hasTabularNumbers>
                    {tr('Sync', 'Synced')}:{' '}
                    {new Date(conn.last_synced_at).toLocaleTimeString(
                      localeTag,
                      {
                        hour: '2-digit',
                        minute: '2-digit',
                      }
                    )}
                  </Text>
                ) : null}
              </VStack>

              <HStack gap={1.5} vAlign="center">
                {needsWriteUpgrade && (
                  <Button
                    variant="primary"
                    size="sm"
                    isLoading={oauthBusy === `connect-${provider}`}
                    isDisabled={oauthBusy !== null}
                    icon={<Link2 className="h-3.5 w-3.5" />}
                    label={tr(
                      'Schreibzugriff aktivieren',
                      'Enable write access'
                    )}
                    onClick={() => onConnect(provider)}
                  />
                )}
                <Button
                  variant="secondary"
                  size="sm"
                  isLoading={oauthBusy === `sync-${conn.id}`}
                  isDisabled={oauthBusy !== null}
                  icon={<RefreshCw className="h-3.5 w-3.5" />}
                  label={tr('Synchronisieren', 'Sync')}
                  onClick={() => onSync(conn.id)}
                />
                <MoreMenu
                  size="sm"
                  variant="ghost"
                  alignment="end"
                  label={tr('Konto-Aktionen', 'Account actions')}
                  items={[
                    {
                      id: 'reconnect',
                      label: tr(
                        'Berechtigung erneuern',
                        'Reconnect permissions'
                      ),
                      icon: <Link2 className="h-3.5 w-3.5" />,
                      onClick: () => onConnect(provider),
                    },
                    {
                      id: 'disconnect',
                      label: tr('Verbindung trennen', 'Disconnect'),
                      variant: 'destructive',
                      icon: <Trash2 className="h-3.5 w-3.5" />,
                      onClick: () => setConfirmDisconnectOpen(true),
                    },
                  ]}
                />
              </HStack>
            </HStack>

            <div className="pt-2 border-t border-[var(--color-border)]">
              <HStack gap={4} wrap="wrap" vAlign="center">
                <div data-testid={`skip-private-switch-${provider}`}>
                  <Switch
                    size="sm"
                    value={Boolean(conn.skip_private_events)}
                    isLoading={oauthBusy === `settings-${conn.id}-private`}
                    isDisabled={oauthBusy !== null}
                    label={tr(
                      'Private Termine überspringen',
                      'Skip private events'
                    )}
                    onChange={(checked) =>
                      onUpdateSetting(conn, {
                        skip_private_events: checked,
                      })
                    }
                  />
                </div>
                <div data-testid={`skip-1on1-switch-${provider}`}>
                  <Switch
                    size="sm"
                    value={Boolean(conn.skip_one_on_one)}
                    isLoading={oauthBusy === `settings-${conn.id}-1on1`}
                    isDisabled={oauthBusy !== null}
                    label={tr('1:1-Termine überspringen', 'Skip 1:1 meetings')}
                    onChange={(checked) =>
                      onUpdateSetting(conn, {
                        skip_one_on_one: checked,
                      })
                    }
                  />
                </div>
              </HStack>
            </div>
          </VStack>
        ) : (
          <HStack justify="between" vAlign="center" wrap="wrap" gap={2}>
            <Text type="supporting" color="secondary">
              {tr(
                'Termine synchronisieren & Protokoll-Link automatisch hinterlegen.',
                'Sync meetings & write protocol link back into calendar.'
              )}
            </Text>
            <Button
              variant="secondary"
              size="sm"
              isLoading={oauthBusy === `connect-${provider}`}
              isDisabled={oauthBusy !== null || !enabled}
              icon={<Link2 className="h-3.5 w-3.5" />}
              label={
                enabled
                  ? tr('Verbinden', 'Connect')
                  : tr('Nicht konfiguriert', 'Not configured')
              }
              onClick={() => onConnect(provider)}
            />
          </HStack>
        )}
      </VStack>
    </Card>
    {conn && (
      <AlertDialog
        isOpen={confirmDisconnectOpen}
        onOpenChange={setConfirmDisconnectOpen}
        title={tr('{provider} wirklich trennen?', 'Disconnect {provider}?', {
          provider: titleLabel,
        })}
        description={tr(
          'Die automatische Terminsynchronisation für {email} wird beendet und gespeicherte Zugangs-Tokens werden gelöscht. Bereits aufgezeichnete Protokolle bleiben erhalten.',
          'Automatic calendar sync for {email} will stop and stored access tokens will be removed. Existing meeting protocols remain intact.',
          { email: conn.account_email }
        )}
        actionLabel={tr('Verbindung trennen', 'Disconnect')}
        cancelLabel={tr('Abbrechen', 'Cancel')}
        actionVariant="destructive"
        isActionLoading={oauthBusy === `disconnect-${conn.id}`}
        onAction={() => {
          setConfirmDisconnectOpen(false);
          onDisconnect(conn.id);
        }}
      />
    )}
    </>
  );
}
