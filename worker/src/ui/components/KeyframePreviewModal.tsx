import { Trash2, X } from 'lucide-react';
import { AlertDialog } from '@astryxdesign/core/AlertDialog';
import { HStack } from '@astryxdesign/core/HStack';
import { IconButton } from '@astryxdesign/core/IconButton';
import { Text } from '@astryxdesign/core/Text';
import { Token } from '@astryxdesign/core/Token';
import { formatWallClockTime } from '../api';
import { KEYFRAME_STRINGS, useI18n } from '../i18n';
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
  const kStr = KEYFRAME_STRINGS[lang];

  return (
    <>
      {previewKeyframe && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={`${kStr.slideSnapshotAlt} — ${previewKeyframe.presenter}`}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
          onClick={onClosePreview}
        >
          <div
            className="relative max-h-[92vh] max-w-[92vw] overflow-hidden rounded-xl border border-[var(--color-border)] bg-[var(--color-background-surface)] shadow-2xl flex flex-col"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-3 border-b border-[var(--color-border)] px-4 py-2.5">
              <HStack gap={2} vAlign="center" wrap="wrap">
                <Text type="body" weight="semibold" color="primary">
                  {previewKeyframe.presenter}
                </Text>
                <Text type="supporting" color="secondary" hasTabularNumbers>
                  {formatWallClockTime(
                    previewKeyframe.offset_seconds,
                    timeOriginUtc
                  )}
                </Text>
                <Token size="sm" color="blue" label={kStr.screenShareBadge} />
              </HStack>
              <HStack gap={1} vAlign="center">
                {isOperator && (
                  <IconButton
                    variant="ghost"
                    size="sm"
                    label={kStr.deleteSlide}
                    tooltip={kStr.deleteSlide}
                    icon={<Trash2 className="h-4 w-4" />}
                    onClick={() => onRequestDelete(previewKeyframe)}
                  />
                )}
                <IconButton
                  variant="ghost"
                  size="sm"
                  label={kStr.closePreview}
                  tooltip={kStr.closePreview}
                  icon={<X className="h-4 w-4" />}
                  onClick={onClosePreview}
                />
              </HStack>
            </div>
            <div className="overflow-auto bg-black/90 p-2 flex items-center justify-center">
              {keyframeBlobUrls[previewKeyframe.id] ? (
                <img
                  src={keyframeBlobUrls[previewKeyframe.id]}
                  alt={`${kStr.slideSnapshotAlt} — ${previewKeyframe.presenter}`}
                  className="max-h-[82vh] max-w-[88vw] object-contain"
                />
              ) : (
                <div className="p-8 text-[14px] text-white/80">
                  {keyframeErrors[previewKeyframe.id]
                    ? kStr.slideUnavailable
                    : kStr.loadingSlide}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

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
