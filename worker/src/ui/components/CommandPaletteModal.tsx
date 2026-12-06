import { useMemo } from 'react';
import { CommandPalette } from '@astryxdesign/core/CommandPalette';
import {
  createStaticSource,
  type SearchableItem,
} from '@astryxdesign/core/Typeahead';
import { PROVIDER_LABELS, formatRecordingTitle } from '../api';
import { useI18n } from '../i18n';
import type { RecordingSummary } from '../types';
import type { NavSection } from './HeaderBar';
import type { ThemeMode } from './ui/primitives';

interface CommandItem
  extends SearchableItem<{
    group: string;
    action: () => void;
    keywords?: string[];
  }> {}

export interface CommandPaletteModalProps {
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  recordings: RecordingSummary[];
  mode: ThemeMode;
  onSetMode: (mode: ThemeMode) => void;
  onOpenNewModal: (tab: 'link' | 'ics') => void;
  onOpenRecording: (id: string) => void;
  onNavigate: (nav: NavSection) => void;
}

export function CommandPaletteModal({
  isOpen,
  onOpenChange,
  recordings,
  mode,
  onSetMode,
  onOpenNewModal,
  onOpenRecording,
  onNavigate,
}: CommandPaletteModalProps) {
  const { tr } = useI18n();

  const commandItems = useMemo<CommandItem[]>(() => {
    const baseCommands: CommandItem[] = [
      {
        id: 'act:new-link',
        label: tr(
          'Neues Meeting per Link aufzeichnen…',
          'Record a new meeting via URL…'
        ),
        auxiliaryData: {
          group: tr('Aktionen', 'Actions'),
          keywords: ['start', 'bot', 'link', 'meet', 'teams', 'webex', 'zoom'],
          action: () => onOpenNewModal('link'),
        },
      },
      {
        id: 'act:new-ics',
        label: tr(
          'Kalendereinladung (.ics / .eml) importieren…',
          'Import calendar invitation (.ics / .eml)…'
        ),
        auxiliaryData: {
          group: tr('Aktionen', 'Actions'),
          keywords: ['ics', 'eml', 'kalender', 'calendar', 'import'],
          action: () => onOpenNewModal('ics'),
        },
      },
      {
        id: 'nav:meetings',
        label: tr('Zu Aufnahmen wechseln', 'Go to Recordings'),
        auxiliaryData: {
          group: 'Navigation',
          keywords: ['aufnahmen', 'meetings', 'archiv', 'recordings', 'startseite', 'home'],
          action: () => onNavigate('meetings'),
        },
      },
      {
        id: 'nav:calendar',
        label: tr(
          'Zu Kalender & Synchronisation wechseln',
          'Go to Calendar & Sync'
        ),
        auxiliaryData: {
          group: 'Navigation',
          keywords: [
            'kalender',
            'calendar',
            'google',
            'outlook',
            'microsoft',
            'oauth',
          ],
          action: () => onNavigate('calendar'),
        },
      },
      {
        id: 'nav:glossary',
        label: tr(
          'Zu Glossar & Fachbegriffen wechseln',
          'Go to Glossary & Domain Terms'
        ),
        auxiliaryData: {
          group: 'Navigation',
          keywords: [
            'glossar',
            'glossary',
            'fachbegriffe',
            'wörterbuch',
            'vokabular',
            'asr',
            'korrektur',
          ],
          action: () => onNavigate('glossary'),
        },
      },
      {
        id: 'nav:templates',
        label: tr(
          'Zu Protokoll-Vorlagen wechseln',
          'Go to Protocol Templates'
        ),
        auxiliaryData: {
          group: 'Navigation',
          keywords: [
            'vorlagen',
            'templates',
            'protokoll',
            'zusammenfassung',
            'summary',
            'scrum',
            'retrospektive',
          ],
          action: () => onNavigate('templates'),
        },
      },
      {
        id: 'nav:mcp',
        label: tr('Zu MCP & KI-Clients wechseln', 'Go to MCP & AI Clients'),
        auxiliaryData: {
          group: 'Navigation',
          keywords: ['mcp', 'oauth', 'claude', 'cursor', 'agent', 'ai', 'ki'],
          action: () => onNavigate('mcp'),
        },
      },
      {
        id: 'nav:system',
        label: tr('Zu System & Diagnose wechseln', 'Go to System & Diagnostics'),
        auxiliaryData: {
          group: 'Navigation',
          keywords: ['system', 'diagnose', 'status', 'gpu', 'asr', 'qwen'],
          action: () => onNavigate('system'),
        },
      },
      {
        id: 'theme:toggle',
        label: tr(
          'Darstellung wechseln (aktuell: {mode})',
          'Toggle theme (current: {mode})',
          {
            mode:
              mode === 'light'
                ? tr('Hell', 'Light')
                : mode === 'dark'
                  ? tr('Dunkel', 'Dark')
                  : tr('Auto', 'Auto'),
          }
        ),
        auxiliaryData: {
          group: tr('Einstellungen', 'Settings'),
          keywords: ['dark', 'light', 'theme', 'hell', 'dunkel'],
          action: () => onSetMode(mode === 'dark' ? 'light' : 'dark'),
        },
      },
    ];

    const recordingCommands: CommandItem[] = recordings
      .slice(0, 30)
      .map((r) => ({
        id: `rec:${r.id}`,
        label: `${formatRecordingTitle(r)} (${PROVIDER_LABELS[r.provider] || r.provider})`,
        auxiliaryData: {
          group: tr('Aufnahmen', 'Recordings'),
          keywords: [r.provider, r.participation, r.id],
          action: () => onOpenRecording(r.id),
        },
      }));

    return [...baseCommands, ...recordingCommands];
  }, [recordings, mode, onSetMode, tr, onOpenNewModal, onOpenRecording, onNavigate]);

  const commandSearchSource = useMemo(
    () =>
      createStaticSource(commandItems, {
        keywords: (item) => item.auxiliaryData?.keywords || [],
      }),
    [commandItems]
  );

  return (
    <CommandPalette<CommandItem>
      isOpen={isOpen}
      onOpenChange={onOpenChange}
      searchSource={commandSearchSource}
      label={tr('Schnellsuche & Befehle', 'Quick Search & Commands')}
      emptySearchText={tr(
        'Keine passenden Aufnahmen oder Befehle gefunden.',
        'No matching recordings or commands found.'
      )}
      onValueChange={(id) => {
        const match = commandItems.find((item) => item.id === id);
        if (match?.auxiliaryData?.action) {
          onOpenChange(false);
          match.auxiliaryData.action();
        }
      }}
    />
  );
}
