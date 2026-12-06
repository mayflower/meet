import { Trash2 } from 'lucide-react';
import { AlertDialog } from '@astryxdesign/core/AlertDialog';
import { Button } from '@astryxdesign/core/Button';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { HStack } from '@astryxdesign/core/HStack';
import { Layout, LayoutContent } from '@astryxdesign/core/Layout';
import { Text } from '@astryxdesign/core/Text';
import { Token } from '@astryxdesign/core/Token';
import { formatWallClockTime } from '../api';
import { getKeyframeStrings, useI18n } from '../i18n';
import type { RecordingKeyframe } from '../types';

export interface KeyframePreviewModalProps {
  previewKeyframe: RecordingKeyframe | null;
  confirmDeleteKeyframe: RecordingKeyframe | null;
  deletingKeyframeId: string | null;
  keyframeBlobUrls: Record<string, string>;
  keyframeErrors: Record<string, boolean>;
  timeOriginUtc?: string | null;
  isOperator: boolean;
  onClosePreview: () => void;
  onRequestDelete: (kf: RecordingKeyframe) => void;
  onCancelDelete: () => void;
  onConfirmDelete: () => void;
}

export function KeyframePreviewModal({
  previewKeyframe,
  confirmDeleteKeyframe,
  deletingKeyframeId,
  keyframeBlobUrls,
  keyframeErrors,
  timeOriginUtc,
  isOperator,
  onClosePreview,
  onRequestDelete,
  onCancelDelete,
  onConfirmDelete,
}: KeyframePreviewModalProps) {
  const { lang, tr } = useI18n();
  const kStr = getKeyframeStrings(lang);

  return (
    <>
      <Dialog
        isOpen={Boolean(previewKeyframe)}
        onOpenChange={(open) => {
          if (!open) onClosePreview();
        }}
        width={960}
      >
        {previewKeyframe && (
          <Layout
            height="auto"
            header={
              <DialogHeader
                title={previewKeyframe.presenter}
                subtitle={`${formatWallClockTime(previewKeyframe.offset_seconds, timeOriginUtc)} · ${kStr.screenShareBadge}`}
                onOpenChange={(open) => {
                  if (!open) onClosePreview();
                }}
              />
            }
            content={
              <LayoutContent>
                <div className="flex flex-col gap-3">
                  <div className="overflow-auto rounded-lg border border-[var(--color-border)] bg-black/90 p-2 flex items-center justify-center">
                    {keyframeBlobUrls[previewKeyframe.id] ? (
                      <img
                        src={keyframeBlobUrls[previewKeyframe.id]}
                        alt={`${kStr.slideSnapshotAlt} — ${previewKeyframe.presenter}`}
                        decoding="async"
                        className="max-h-[72vh] max-w-full object-contain"
                      />
                    ) : (
                      <div className="p-8 text-[14px] text-white/80">
                        {keyframeErrors[previewKeyframe.id]
                          ? kStr.slideUnavailable
                          : kStr.loadingSlide}
                      </div>
                    )}
                  </div>
                  <HStack justify="between" vAlign="center" wrap="wrap" gap={2}>
                    <HStack gap={2} vAlign="center">
                      <Token
                        size="sm"
                        color="gray"
                        label={kStr.screenShareBadge}
                      />
                      <Text
                        type="supporting"
                        color="secondary"
                        hasTabularNumbers
                      >
                        {formatWallClockTime(
                          previewKeyframe.offset_seconds,
                          timeOriginUtc
                        )}
                      </Text>
                    </HStack>
                    {isOperator && (
                      <Button
                        variant="ghost"
                        size="sm"
                        icon={<Trash2 className="h-3.5 w-3.5" />}
                        label={kStr.deleteSlide}
                        onClick={() => onRequestDelete(previewKeyframe)}
                      />
                    )}
                  </HStack>
                </div>
              </LayoutContent>
            }
          />
        )}
      </Dialog>

      <AlertDialog
        isOpen={Boolean(confirmDeleteKeyframe)}
        onOpenChange={(open) => {
          if (!open) onCancelDelete();
        }}
        title={kStr.deleteSlide}
        description={kStr.confirmDeleteSlide}
        actionLabel={tr('Dauerhaft löschen', 'Delete permanently')}
        cancelLabel={tr('Abbrechen', 'Cancel')}
        actionVariant="destructive"
        isActionLoading={Boolean(deletingKeyframeId)}
        onAction={onConfirmDelete}
      />
    </>
  );
}
