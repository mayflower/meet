export interface MeetMarkProps {
  size?: number;
  className?: string;
}

/**
 * Official mAIstack Meet (M2 "Protokoll") isometric mark.
 * Uses the simplified small-format paths (16–64px) with transparent background.
 */
export function MeetMark({ size = 28, className = '' }: MeetMarkProps) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="0 0 400 400"
      aria-hidden="true"
      className={className}
    >
      <path d="M28,260L200,346L200,364L28,278Z" fill="#1b4183" />
      <path d="M200,346L372,260L372,278L200,364Z" fill="#112c5c" />
      <path d="M200,174L372,260L200,346L28,260Z" fill="#12264a" />
      <path d="M100,39L116,31L300,123L284,131Z" fill="#5ab4ff" />
      <path d="M284,131L300,123L300,293L284,301Z" fill="#2a7fd6" />
      <path d="M226,272L242,264L190,294L174,302Z" fill="#205ea5" />
      <path
        d="M100,39L284,131L284,301L226,272L174,302L174,246L100,209Z"
        fill="#bfe0f7"
      />
      <path d="M122,96L262,166L262,192L122,122Z" fill="#112c5c" />
      <path d="M122,141L210,185L210,211L122,167Z" fill="#112c5c" />
    </svg>
  );
}
