import { Avatar } from '@astryxdesign/core/Avatar';
import { IconButton } from '@astryxdesign/core/IconButton';
import { HStack } from '@astryxdesign/core/Stack';
import { Text } from '@astryxdesign/core/Text';
import { Token } from '@astryxdesign/core/Token';
import { Maximize2, MonitorUp, Trash2 } from 'lucide-react';
import { useEffect, useRef } from 'react';
import type { RecordingKeyframe } from '../types';

export interface KeyframeTimelineCardProps {
  keyframe: RecordingKeyframe;
  blobUrl?: string;
  hasError?: boolean;
  timeLabel: string;
  badgeLabel: string;
  altLabel: string;
  loadingLabel: string;
  unavailableLabel: string;
  openPreviewLabel: string;
  deleteLabel: string;
  isOperator: boolean;
  isActiveFilter: boolean;
  isCited?: boolean;
  onToggleFilter: () => void;
  onRequestLoad: (kf: RecordingKeyframe) => void;
  onOpenPreview: (kf: RecordingKeyframe) => void;
  onRequestDelete: (kf: RecordingKeyframe) => void;
}

export function KeyframeTimelineCard({
  keyframe,
  blobUrl,
  hasError,
  timeLabel,
  badgeLabel,
  altLabel,
  loadingLabel,
  unavailableLabel,
  openPreviewLabel,
  deleteLabel,
  isOperator,
  isActiveFilter,
  isCited = false,
  onToggleFilter,
  onRequestLoad,
  onOpenPreview,
  onRequestDelete,
}: KeyframeTimelineCardProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (blobUrl || hasError) return;
    const node = containerRef.current;
    if (!node || typeof IntersectionObserver === 'undefined') {
      onRequestLoad(keyframe);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          onRequestLoad(keyframe);
          observer.disconnect();
        }
      },
      { rootMargin: '240px' }
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [keyframe, blobUrl, hasError, onRequestLoad]);

  return (
    <div
      ref={containerRef}
      id={`keyframe-${keyframe.id}`}
      tabIndex={-1}
      className={`group wl-turn-row ${isCited ? 'wl-turn-cited' : ''}`}
    >
      <HStack gap={3} vAlign="start">
        <Avatar size="sm" shape="circle" name={keyframe.presenter} />
        <div className="min-w-0 flex-1">
          <HStack justify="between" vAlign="center" wrap="wrap" gap={2}>
            <HStack gap={2} vAlign="center" wrap="wrap">
              <button
                type="button"
                dir="auto"
                onClick={onToggleFilter}
                className={`text-start font-semibold text-[14px] leading-snug cursor-pointer wl-break-anywhere ${
                  isActiveFilter
                    ? 'wl-text-accent'
                    : 'text-[var(--color-text-primary)] wl-hover-accent'
                }`}
              >
                {keyframe.presenter}
              </button>
              <Text type="supporting" color="secondary" hasTabularNumbers>
                {timeLabel}
              </Text>
              <Token size="sm" color="gray" label={badgeLabel} />
            </HStack>

            <HStack
              gap={1}
              vAlign="center"
              className="wl-row-actions"
            >
              {blobUrl && (
                <IconButton
                  variant="ghost"
                  size="sm"
                  label={openPreviewLabel}
                  tooltip={openPreviewLabel}
                  icon={<Maximize2 className="h-3.5 w-3.5" />}
                  onClick={() => onOpenPreview(keyframe)}
                />
              )}
              {isOperator && (
                <IconButton
                  variant="ghost"
                  size="sm"
                  label={deleteLabel}
                  tooltip={deleteLabel}
                  icon={<Trash2 className="h-3.5 w-3.5" />}
                  onClick={() => onRequestDelete(keyframe)}
                />
              )}
            </HStack>
          </HStack>

          <div className="mt-2">
            {blobUrl ? (
              <button
                type="button"
                onClick={() => onOpenPreview(keyframe)}
                className="block overflow-hidden rounded-lg border border-[var(--color-border)] bg-[var(--color-background-muted)] hover:border-[var(--color-border-accent,var(--color-text-accent))] transition-colors cursor-zoom-in max-w-md"
                title={openPreviewLabel}
              >
                <img
                  src={blobUrl}
                  alt={`${altLabel} — ${keyframe.presenter} (${timeLabel})`}
                  width={keyframe.width}
                  height={keyframe.height}
                  loading="lazy"
                  decoding="async"
                  className="max-h-56 w-auto object-contain block"
                />
              </button>
            ) : (
              <div className="inline-flex items-center gap-2 rounded-lg border border-[var(--color-border)] bg-[var(--color-background-muted)] px-3.5 py-2.5 text-[13px] text-[var(--color-text-secondary)]">
                <MonitorUp className="h-4 w-4 shrink-0" />
                <span>{hasError ? unavailableLabel : loadingLabel}</span>
              </div>
            )}
          </div>
        </div>
      </HStack>
    </div>
  );
}
