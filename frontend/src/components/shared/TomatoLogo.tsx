export function TomatoLogo({ compact = false }: { compact?: boolean }) {
  return (
    <div className="flex items-center gap-2.5 select-none">
      <div className="h-8 w-8 rounded-lg bg-[#E23744] flex items-center justify-center shrink-0 shadow-xs">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <circle cx="12" cy="13.5" r="7" fill="#FFFFFF" />
          <path
            d="M12 4.2c1.8 0 3.2 1 3.6 2.6-1.5.4-2.8.1-3.6-.9-.8 1-2.1 1.3-3.6.9.4-1.6 1.8-2.6 3.6-2.6z"
            fill="#FFFFFF"
          />
          <circle cx="9.6" cy="12.2" r="1.2" fill="#E23744" fillOpacity="0.28" />
        </svg>
      </div>
      {!compact && (
        <div className="leading-none">
          <span className="text-[15px] font-bold tracking-tight text-gray-900 dark:text-white">
            Tomato
          </span>
          <span className="block text-[10px] font-medium text-gray-500 dark:text-gray-400 mt-0.5">
            Live Delivery
          </span>
        </div>
      )}
    </div>
  );
}
