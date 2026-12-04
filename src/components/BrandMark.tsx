export function BrandMark({ compact = false }: { compact?: boolean }) {
  return (
    <div className="flex items-center gap-2.5 shrink-0">
      <svg
        width="28"
        height="28"
        viewBox="0 0 28 28"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        aria-hidden="true"
        className="shrink-0"
      >
        <rect width="28" height="28" rx="6" fill="#171C26" stroke="rgba(255,255,255,0.12)" />
        <rect x="6" y="7" width="7" height="14" rx="1.5" stroke="#60A5FA" strokeWidth="1.6" />
        <path d="M16 9.5L22 14L16 18.5V9.5Z" fill="#3B82F6" />
      </svg>
      {!compact && (
        <span className="font-display text-[15px] font-semibold tracking-tight text-white whitespace-nowrap">
          CLIPFORGE AI
        </span>
      )}
    </div>
  );
}
