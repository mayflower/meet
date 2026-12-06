import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Check,
  Copy,
  Edit3,
  LayoutTemplate,
  Plus,
  Sparkles,
  Trash2,
} from 'lucide-react';
import { AlertDialog } from '@astryxdesign/core/AlertDialog';
import { Layout, LayoutContent, LayoutHeader } from '@astryxdesign/core/Layout';
import { Heading } from '@astryxdesign/core/Heading';
import { Text } from '@astryxdesign/core/Text';
import { HStack } from '@astryxdesign/core/HStack';
import { VStack } from '@astryxdesign/core/VStack';
import { Card } from '@astryxdesign/core/Card';
import { Button } from '@astryxdesign/core/Button';
import { IconButton } from '@astryxdesign/core/IconButton';
import { TextInput } from '@astryxdesign/core/TextInput';
import { Switch } from '@astryxdesign/core/Switch';
import { Selector } from '@astryxdesign/core/Selector';
import { Token } from '@astryxdesign/core/Token';
import { Banner } from '@astryxdesign/core/Banner';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import {
  createSummaryTemplate,
  deleteSummaryTemplate,
  formatRecordingTitle,
  getInstanceInfo,
  previewSummaryTemplate,
  updateSummaryTemplate,
} from '../api';
import { useI18n } from '../i18n';
import type {
  ProtocolSummary,
  RecordingSummary,
  SummaryTemplateItem,
  SummaryTemplateSection,
} from '../types';

export interface TemplatesWorkspaceProps {
  token: string;
  templates: SummaryTemplateItem[];
  recordings: RecordingSummary[];
  isLoading?: boolean;
  loadError?: string | null;
  onRefresh: () => void;
}

interface DraftState {
  editingId: string | null;
  name: string;
  whenToUse: string;
  autoSelect: boolean;
  summaryGuidance: string;
  sections: SummaryTemplateSection[];
}

function emptyDraft(): DraftState {
  return {
    editingId: null,
    name: '',
    whenToUse: '',
    autoSelect: false,
    summaryGuidance: '',
    sections: [{ title: '', instruction: '' }],
  };
}

export function TemplatesWorkspace({
  token,
  templates,
  recordings,
  loadError = null,
  onRefresh,
}: TemplatesWorkspaceProps) {
  const { tr } = useI18n();
  const instance = getInstanceInfo();
  const llmEnabled = Boolean(instance.llmSummaryEnabled);

  const [draft, setDraft] = useState<DraftState | null>(null);
  const [saving, setSaving] = useState(false);
  const saveLockRef = useRef(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [confirmDeleteTpl, setConfirmDeleteTpl] =
    useState<SummaryTemplateItem | null>(null);
  const deleteLockRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [previewRecId, setPreviewRecId] = useState<string>('');
  const [previewing, setPreviewing] = useState(false);
  const previewSeqRef = useRef(0);
  const [previewResult, setPreviewResult] = useState<ProtocolSummary | null>(
    null
  );
  const editorRef = useRef<HTMLElement | null>(null);

  const completedRecordings = useMemo(
    () =>
      recordings
        .filter((r) => r.processing === 'completed' && !r.cancelled_at)
        .slice(0, 25),
    [recordings]
  );

  useEffect(() => {
    if (completedRecordings.length === 0) {
      if (previewRecId) setPreviewRecId('');
      return;
    }
    if (
      !previewRecId ||
      !completedRecordings.some((r) => r.id === previewRecId)
    ) {
      setPreviewRecId(completedRecordings[0].id);
    }
  }, [completedRecordings, previewRecId]);

  useEffect(() => {
    if (!draft) return;
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [draft]);

  const builtinTemplates = useMemo(
    () => templates.filter((t) => t.is_builtin),
    [templates]
  );
  const customTemplates = useMemo(
    () => templates.filter((t) => !t.is_builtin),
    [templates]
  );

  const openNewDraft = () => {
    previewSeqRef.current += 1;
    setPreviewing(false);
    setError(null);
    setNotice(null);
    setConfirmDeleteTpl(null);
    setPreviewResult(null);
    setDraft(emptyDraft());
    window.requestAnimationFrame(() =>
      editorRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
    );
  };

  const openDuplicateDraft = (tpl: SummaryTemplateItem) => {
    previewSeqRef.current += 1;
    setPreviewing(false);
    setError(null);
    setNotice(null);
    setConfirmDeleteTpl(null);
    setPreviewResult(null);
    setDraft({
      editingId: null,
      name: `${tpl.name} (${tr('Kopie', 'Copy')})`.slice(0, 80),
      whenToUse: tpl.when_to_use,
      autoSelect: tpl.auto_select,
      summaryGuidance: tpl.summary_guidance,
      sections:
        tpl.sections.length > 0
          ? tpl.sections.map((s) => ({ ...s }))
          : [{ title: '', instruction: '' }],
    });
    window.requestAnimationFrame(() =>
      editorRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
    );
  };

  const openEditDraft = (tpl: SummaryTemplateItem) => {
    previewSeqRef.current += 1;
    setPreviewing(false);
    setError(null);
    setNotice(null);
    setConfirmDeleteTpl(null);
    setPreviewResult(null);
    setDraft({
      editingId: tpl.id,
      name: tpl.name,
      whenToUse: tpl.when_to_use,
      autoSelect: tpl.auto_select,
      summaryGuidance: tpl.summary_guidance,
      sections:
        tpl.sections.length > 0
          ? tpl.sections.map((s) => ({ ...s }))
          : [{ title: '', instruction: '' }],
    });
    window.requestAnimationFrame(() =>
      editorRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
    );
  };

  const getValidatedDraftPayload = (d: DraftState) => {
    const cleanName = d.name.trim();
    if (!cleanName) {
      throw new Error(
        tr('Bitte einen Vorlagennamen eingeben.', 'Please enter a template name.')
      );
    }
    const cleanSections = d.sections
      .map((s) => ({
        title: s.title.trim(),
        instruction: s.instruction.trim(),
      }))
      .filter((s) => s.title.length > 0 || s.instruction.length > 0);
    if (cleanSections.length === 0) {
      throw new Error(
        tr(
          'Mindestens ein Abschnitt mit Titel und Anweisung ist erforderlich.',
          'At least one section with a title and instruction is required.'
        )
      );
    }
    for (const sec of cleanSections) {
      if (!sec.title || !sec.instruction) {
        throw new Error(
          tr(
            'Jeder Abschnitt benötigt sowohl einen Titel als auch eine Anweisung.',
            'Every section requires both a title and an instruction.'
          )
        );
      }
    }
    return {
      name: cleanName,
      when_to_use: d.whenToUse.trim(),
      auto_select: d.autoSelect,
      summary_guidance: d.summaryGuidance.trim(),
      sections: cleanSections,
    };
  };

  const handleSaveDraft = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!draft || saveLockRef.current) return;
    setError(null);
    setNotice(null);
    let payload: ReturnType<typeof getValidatedDraftPayload>;
    try {
      payload = getValidatedDraftPayload(draft);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return;
    }
    saveLockRef.current = true;
    setSaving(true);
    try {
      if (draft.editingId) {
        await updateSummaryTemplate(token, draft.editingId, payload);
        setNotice(
          tr(
            `Vorlage „${payload.name}“ gespeichert.`,
            `Saved template “${payload.name}”.`
          )
        );
      } else {
        await createSummaryTemplate(token, payload);
        setNotice(
          tr(
            `Vorlage „${payload.name}“ erstellt.`,
            `Created template “${payload.name}”.`
          )
        );
      }
      setDraft(null);
      setPreviewResult(null);
      onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      saveLockRef.current = false;
      setSaving(false);
    }
  };

  const handleRunPreview = async () => {
    if (!draft || !previewRecId || previewing) return;
    setError(null);
    let payload: ReturnType<typeof getValidatedDraftPayload>;
    try {
      payload = getValidatedDraftPayload(draft);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return;
    }
    const seq = ++previewSeqRef.current;
    setPreviewing(true);
    try {
      const res = await previewSummaryTemplate(token, {
        recording_id: previewRecId,
        ...payload,
      });
      if (seq !== previewSeqRef.current) return;
      setPreviewResult(res.summary);
    } catch (err) {
      if (seq !== previewSeqRef.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === previewSeqRef.current) {
        setPreviewing(false);
      }
    }
  };

  const handleDeleteTemplate = async (tpl: SummaryTemplateItem) => {
    if (deleteLockRef.current) return;
    deleteLockRef.current = true;
    setDeletingId(tpl.id);
    setConfirmDeleteTpl(null);
    setError(null);
    setNotice(null);
    try {
      await deleteSummaryTemplate(token, tpl.id);
      if (draft?.editingId === tpl.id) {
        previewSeqRef.current += 1;
        setPreviewing(false);
        setDraft(null);
        setPreviewResult(null);
      }
      setNotice(
        tr(`Vorlage „${tpl.name}“ gelöscht.`, `Deleted template “${tpl.name}”.`)
      );
      onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      deleteLockRef.current = false;
      setDeletingId(null);
    }
  };

  const moveSection = (idx: number, delta: -1 | 1) => {
    setDraft((prev) => {
      if (!prev) return prev;
      const target = idx + delta;
      if (target < 0 || target >= prev.sections.length) return prev;
      const next = [...prev.sections];
      const [item] = next.splice(idx, 1);
      next.splice(target, 0, item);
      return { ...prev, sections: next };
    });
  };

  const renderTemplateCard = (tpl: SummaryTemplateItem) => (
    <Card key={tpl.id}>
      <VStack gap={2}>
        <HStack justify="between" vAlign="start" wrap="wrap" gap={2}>
          <VStack gap={0.5} className="min-w-0 flex-1">
            <HStack gap={1.5} vAlign="center" wrap="wrap">
              <span dir="auto" className="wl-break-anywhere">
                <Text type="body" weight="semibold" color="primary">
                  {tpl.name}
                </Text>
              </span>
              {tpl.is_builtin && (
                <Token
                  size="sm"
                  color="gray"
                  label={tr('Standard', 'Built-in')}
                />
              )}
              {tpl.auto_select && (
                <Token
                  size="sm"
                  color="gray"
                  icon={<Sparkles className="h-3 w-3" />}
                  label={tr('Auto-Auswahl', 'Auto-select')}
                />
              )}
            </HStack>
            {tpl.when_to_use && (
              <span dir="auto" className="wl-break-anywhere">
                <Text type="supporting" color="secondary">
                  {tpl.when_to_use}
                </Text>
              </span>
            )}
          </VStack>

          <HStack gap={1} vAlign="center">
            <div data-testid={`duplicate-template-btn-${tpl.slug}`}>
              <Button
                variant="secondary"
                size="sm"
                icon={<Copy className="h-3.5 w-3.5" />}
                label={tr('Duplizieren', 'Duplicate')}
                onClick={() => openDuplicateDraft(tpl)}
              />
            </div>
            {tpl.can_edit && (
              <>
                <IconButton
                  variant="ghost"
                  size="sm"
                  label={tr('Bearbeiten', 'Edit')}
                  icon={<Edit3 className="h-3.5 w-3.5" />}
                  onClick={() => openEditDraft(tpl)}
                />
                <IconButton
                  variant="ghost"
                  size="sm"
                  isLoading={deletingId === tpl.id}
                  label={tr('Löschen', 'Delete')}
                  icon={<Trash2 className="h-3.5 w-3.5" />}
                  onClick={() => setConfirmDeleteTpl(tpl)}
                />
              </>
            )}
          </HStack>
        </HStack>

        {tpl.sections.length > 0 && (
          <Text type="supporting" color="secondary">
            {tpl.sections
              .map((sec, idx) => `${idx + 1}. ${sec.title}`)
              .join(' · ')}
          </Text>
        )}

        {!tpl.is_builtin && tpl.created_by_email && (
          <Text type="supporting" color="secondary">
            {tr('Erstellt von', 'Created by')} {tpl.created_by_email}
          </Text>
        )}
      </VStack>
    </Card>
  );

  return (
    <>
    <Layout
      height="fill"
      header={
        <LayoutHeader hasDivider>
          <div className="wl-page-container">
            <HStack justify="between" vAlign="center" wrap="wrap" gap={3}>
              <HStack gap={2} vAlign="center">
                <Heading level={1}>
                  {tr('Protokoll-Vorlagen', 'Protocol Templates')}
                </Heading>
                <Token size="sm" color="gray" label={String(templates.length)} />
              </HStack>
              <div data-testid="new-template-btn">
                <Button
                  variant="primary"
                  size="sm"
                  icon={<Plus className="h-3.5 w-3.5" />}
                  label={tr('Neue Vorlage', 'New template')}
                  onClick={openNewDraft}
                />
              </div>
            </HStack>
          </div>
        </LayoutHeader>
      }
      content={
        <LayoutContent>
          <div className="wl-page-container">
            <VStack gap={6} id="templates-workspace">
              {(error || loadError) && (
                <Banner
                  status="error"
                  container="card"
                  title={error || loadError || ''}
                  isDismissable={Boolean(error)}
                  onDismiss={error ? () => setError(null) : undefined}
                />
              )}

              {notice && (
                <Banner
                  status="success"
                  container="card"
                  title={notice}
                  isDismissable
                  onDismiss={() => setNotice(null)}
                />
              )}

              {draft && (
                <section
                  ref={editorRef}
                  data-testid="template-editor-form"
                  aria-label={tr('Vorlagen-Editor', 'Template editor')}
                >
                  <Card>
                    <form onSubmit={handleSaveDraft}>
                      <VStack gap={4}>
                        <Heading level={2}>
                          {draft.editingId
                            ? tr('Vorlage bearbeiten', 'Edit template')
                            : tr('Neue Team-Vorlage', 'New team template')}
                        </Heading>

                        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                          <div data-testid="template-name-input">
                            <TextInput
                              size="sm"
                              label={tr('Name', 'Name')}
                              value={draft.name}
                              onChange={(val) =>
                                setDraft((prev) =>
                                  prev ? { ...prev, name: val } : prev
                                )
                              }
                              placeholder={tr(
                                'z. B. Scrum Daily, Kundengespräch…',
                                'e.g. Scrum Daily, Customer Discovery…'
                              )}
                            />
                          </div>
                          <div data-testid="template-when-input">
                            <TextInput
                              size="sm"
                              label={tr('Wann verwenden?', 'When to use')}
                              value={draft.whenToUse}
                              onChange={(val) =>
                                setDraft((prev) =>
                                  prev ? { ...prev, whenToUse: val } : prev
                                )
                              }
                              placeholder={tr(
                                'Kurze Beschreibung für Team & KI-Auto-Auswahl',
                                'Short description for team & LLM auto-select'
                              )}
                            />
                          </div>
                        </div>

                        <TextInput
                          size="sm"
                          label={tr(
                            'Fokus für Zusammenfassung (optional)',
                            'Executive summary guidance (optional)'
                          )}
                          value={draft.summaryGuidance}
                          onChange={(val) =>
                            setDraft((prev) =>
                              prev ? { ...prev, summaryGuidance: val } : prev
                            )
                          }
                          placeholder={tr(
                            'z. B. Fokus auf Sprint-Fortschritt und kritische Blocker',
                            'e.g. Focus on sprint progress and critical blockers'
                          )}
                        />

                        <div data-testid="template-autoselect-switch">
                          <Switch
                            size="sm"
                            value={draft.autoSelect}
                            label={tr(
                              'Automatisch per KI auswählen (wenn keine Vorlage angepinnt ist)',
                              'Allow semantic LLM auto-select when no template is pinned'
                            )}
                            onChange={(checked) =>
                              setDraft((prev) =>
                                prev ? { ...prev, autoSelect: checked } : prev
                              )
                            }
                          />
                        </div>

                        <VStack gap={2}>
                          <HStack justify="between" vAlign="center">
                            <Text
                              type="supporting"
                              weight="semibold"
                              color="primary"
                            >
                              {tr(
                                `Abschnitte (${draft.sections.length}/8)`,
                                `Sections (${draft.sections.length}/8)`
                              )}
                            </Text>
                            {draft.sections.length < 8 && (
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                icon={<Plus className="h-3.5 w-3.5" />}
                                label={tr(
                                  'Abschnitt hinzufügen',
                                  'Add section'
                                )}
                                onClick={() =>
                                  setDraft((prev) =>
                                    prev
                                      ? {
                                          ...prev,
                                          sections: [
                                            ...prev.sections,
                                            { title: '', instruction: '' },
                                          ],
                                        }
                                      : prev
                                  )
                                }
                              />
                            )}
                          </HStack>

                          <div className="divide-y divide-[var(--color-border)] border-t border-[var(--color-border)]">
                          {draft.sections.map((sec, idx) => (
                            <div
                              key={idx}
                              className="grid grid-cols-1 gap-2 py-2.5 sm:grid-cols-12 items-end"
                            >
                              <div
                                className="sm:col-span-4"
                                data-testid={`template-section-title-${idx}`}
                              >
                                <TextInput
                                  size="sm"
                                  label={tr(
                                    `Abschnitt ${idx + 1}`,
                                    `Section ${idx + 1}`
                                  )}
                                  value={sec.title}
                                  onChange={(val) =>
                                    setDraft((prev) =>
                                      prev
                                        ? {
                                            ...prev,
                                            sections: prev.sections.map(
                                              (s, i) =>
                                                i === idx
                                                  ? { ...s, title: val }
                                                  : s
                                            ),
                                          }
                                        : prev
                                    )
                                  }
                                  placeholder={tr(
                                    'Überschrift (z. B. Blocker)',
                                    'Heading (e.g. Blockers)'
                                  )}
                                />
                              </div>
                              <div
                                className="sm:col-span-6"
                                data-testid={`template-section-instruction-${idx}`}
                              >
                                <TextInput
                                  size="sm"
                                  label={tr('Anweisung', 'Instruction')}
                                  value={sec.instruction}
                                  onChange={(val) =>
                                    setDraft((prev) =>
                                      prev
                                        ? {
                                            ...prev,
                                            sections: prev.sections.map(
                                              (s, i) =>
                                                i === idx
                                                  ? { ...s, instruction: val }
                                                  : s
                                            ),
                                          }
                                        : prev
                                    )
                                  }
                                  placeholder={tr(
                                    'Was soll die KI hier extrahieren?',
                                    'What should the AI extract here?'
                                  )}
                                />
                              </div>
                              <div className="sm:col-span-2 flex justify-end gap-1">
                                <IconButton
                                  variant="ghost"
                                  size="sm"
                                  isDisabled={idx === 0}
                                  label={tr('Nach oben', 'Move up')}
                                  icon={<ArrowUp className="h-3.5 w-3.5" />}
                                  onClick={() => moveSection(idx, -1)}
                                />
                                <IconButton
                                  variant="ghost"
                                  size="sm"
                                  isDisabled={idx === draft.sections.length - 1}
                                  label={tr('Nach unten', 'Move down')}
                                  icon={<ArrowDown className="h-3.5 w-3.5" />}
                                  onClick={() => moveSection(idx, 1)}
                                />
                                <IconButton
                                  variant="ghost"
                                  size="sm"
                                  isDisabled={draft.sections.length <= 1}
                                  label={tr('Entfernen', 'Remove')}
                                  icon={<Trash2 className="h-3.5 w-3.5" />}
                                  onClick={() =>
                                    setDraft((prev) =>
                                      prev && prev.sections.length > 1
                                        ? {
                                            ...prev,
                                            sections: prev.sections.filter(
                                              (_, i) => i !== idx
                                            ),
                                          }
                                        : prev
                                    )
                                  }
                                />
                              </div>
                            </div>
                          ))}
                          </div>
                        </VStack>

                        {llmEnabled && completedRecordings.length > 0 && (
                          <div className="pt-3 border-t border-[var(--color-border)]">
                            <VStack gap={2}>
                              <HStack
                                justify="between"
                                vAlign="end"
                                wrap="wrap"
                                gap={2}
                              >
                                <div className="min-w-[240px] flex-1">
                                  <Selector
                                    size="sm"
                                    label={tr(
                                      'Entwurf an Aufnahme testen (ohne zu speichern)',
                                      'Test draft on a recording (dry-run)'
                                    )}
                                    value={previewRecId}
                                    onChange={setPreviewRecId}
                                    options={completedRecordings.map((r) => ({
                                      value: r.id,
                                      label: formatRecordingTitle(r),
                                    }))}
                                  />
                                </div>
                                <div data-testid="template-preview-btn">
                                  <Button
                                    type="button"
                                    variant="secondary"
                                    size="sm"
                                    isLoading={previewing}
                                    isDisabled={!previewRecId}
                                    icon={<Sparkles className="h-3.5 w-3.5" />}
                                    label={tr(
                                      'Vorschau testen',
                                      'Test preview'
                                    )}
                                    onClick={handleRunPreview}
                                  />
                                </div>
                              </HStack>

                              {previewResult && (
                                <div
                                  data-testid="template-preview-result"
                                  className="rounded-lg bg-[var(--color-background-muted)] p-3.5"
                                >
                                  <VStack gap={2}>
                                    <HStack gap={1.5} vAlign="center">
                                      <Token
                                        size="sm"
                                        color="gray"
                                        label={tr('Vorschau', 'Preview')}
                                      />
                                      <Text
                                        type="supporting"
                                        color="secondary"
                                      >
                                        {tr(
                                          'Aufnahme wurde nicht verändert.',
                                          'Recording was not modified.'
                                        )}
                                      </Text>
                                    </HStack>
                                    {previewResult.summary && (
                                      <p
                                        dir="auto"
                                        className="m-0 text-[13px] leading-relaxed text-[var(--color-text-primary)] wl-break-anywhere"
                                      >
                                        {previewResult.summary}
                                      </p>
                                    )}
                                    {previewResult.topics.length > 0 && (
                                      <VStack gap={2}>
                                        {previewResult.topics.map((t, i) => (
                                          <VStack key={i} gap={0.5}>
                                            <span
                                              dir="auto"
                                              className="text-[13px] font-semibold text-[var(--color-text-primary)] wl-break-anywhere"
                                            >
                                              {t.title}
                                            </span>
                                            <span
                                              dir="auto"
                                              className="text-[13px] leading-relaxed text-[var(--color-text-secondary)] wl-break-anywhere"
                                            >
                                              {t.details}
                                            </span>
                                          </VStack>
                                        ))}
                                      </VStack>
                                    )}
                                    {(previewResult.decisions?.length ?? 0) > 0 && (
                                      <VStack gap={1}>
                                        <Text
                                          type="supporting"
                                          weight="semibold"
                                          color="primary"
                                        >
                                          {tr('Entscheidungen', 'Decisions')}
                                        </Text>
                                        <ul className="list-disc pl-5 space-y-0.5 text-[13px] text-[var(--color-text-secondary)]">
                                          {(previewResult.decisions || []).map(
                                            (d, i) => (
                                              <li key={i}>{d.text}</li>
                                            )
                                          )}
                                        </ul>
                                      </VStack>
                                    )}
                                    {(previewResult.action_items?.length ?? 0) >
                                      0 && (
                                      <VStack gap={1}>
                                        <Text
                                          type="supporting"
                                          weight="semibold"
                                          color="primary"
                                        >
                                          {tr('Aufgaben', 'Action items')}
                                        </Text>
                                        <ul className="list-disc pl-5 space-y-0.5 text-[13px] text-[var(--color-text-secondary)]">
                                          {(
                                            previewResult.action_items || []
                                          ).map((a, i) => (
                                            <li key={i}>
                                              {a.owner ? (
                                                <strong className="font-semibold text-[var(--color-text-primary)]">
                                                  {a.owner}:{' '}
                                                </strong>
                                              ) : null}
                                              {a.task}
                                              {a.due ? ` (${a.due})` : ''}
                                            </li>
                                          ))}
                                        </ul>
                                      </VStack>
                                    )}
                                  </VStack>
                                </div>
                              )}
                            </VStack>
                          </div>
                        )}

                        <HStack justify="end" gap={2}>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            label={tr('Abbrechen', 'Cancel')}
                            onClick={() => {
                              previewSeqRef.current += 1;
                              setPreviewing(false);
                              setDraft(null);
                              setPreviewResult(null);
                            }}
                          />
                          <div data-testid="save-template-btn">
                            <Button
                              type="submit"
                              variant="primary"
                              size="sm"
                              isLoading={saving}
                              icon={<Check className="h-3.5 w-3.5" />}
                              label={
                                draft.editingId
                                  ? tr('Änderungen speichern', 'Save changes')
                                  : tr('Vorlage erstellen', 'Create template')
                              }
                            />
                          </div>
                        </HStack>
                      </VStack>
                    </form>
                  </Card>
                </section>
              )}

              <VStack gap={3}>
                <Heading level={2}>
                  {tr('Team-Vorlagen', 'Team Templates')}
                </Heading>
                {customTemplates.length === 0 ? (
                  <EmptyState
                    isCompact
                    icon={<LayoutTemplate className="h-6 w-6" />}
                    title={tr(
                      'Noch keine eigenen Team-Vorlagen',
                      'No custom team templates yet'
                    )}
                    description={tr(
                      'Duplizieren Sie eine Standard-Vorlage oder legen Sie oben eine eigene Struktur für Ihr Team an.',
                      'Duplicate a starter template below or create a custom structure for your team.'
                    )}
                  />
                ) : (
                  <div
                    className={
                      customTemplates.length === 1
                        ? 'grid grid-cols-1 gap-3'
                        : 'grid grid-cols-1 gap-3 md:grid-cols-2'
                    }
                  >
                    {customTemplates.map(renderTemplateCard)}
                  </div>
                )}
              </VStack>

              <VStack gap={3}>
                <Heading level={2}>
                  {tr('Standard-Vorlagen', 'Starter Templates')}
                </Heading>
                <div
                  className={
                    builtinTemplates.length === 1
                      ? 'grid grid-cols-1 gap-3'
                      : 'grid grid-cols-1 gap-3 md:grid-cols-2'
                  }
                >
                  {builtinTemplates.map(renderTemplateCard)}
                </div>
              </VStack>
            </VStack>
          </div>
        </LayoutContent>
      }
    />
    <AlertDialog
      isOpen={Boolean(confirmDeleteTpl)}
      onOpenChange={(open) => {
        if (!open) setConfirmDeleteTpl(null);
      }}
      title={tr('Vorlage dauerhaft löschen?', 'Permanently delete template?')}
      description={
        confirmDeleteTpl
          ? tr(
              `Möchten Sie die Vorlage „${confirmDeleteTpl.name}“ wirklich löschen? Bestehende Protokolle bleiben unverändert.`,
              `Are you sure you want to permanently delete the template “${confirmDeleteTpl.name}”? Existing protocols remain unchanged.`
            )
          : ''
      }
      actionLabel={tr('Dauerhaft löschen', 'Delete permanently')}
      cancelLabel={tr('Abbrechen', 'Cancel')}
      actionVariant="destructive"
      isActionLoading={Boolean(
        confirmDeleteTpl && deletingId === confirmDeleteTpl.id
      )}
      onAction={() => {
        if (!confirmDeleteTpl) return;
        void handleDeleteTemplate(confirmDeleteTpl);
      }}
    />
    </>
  );
}
