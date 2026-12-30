/** Pastel pink "20% OFF" pill. */
export default function DiscountBadge({ percent, className = "text-xs" }: { percent: number; className?: string }) {
  return <span className={`inline-block whitespace-nowrap rounded-full bg-[#FFD6E5] px-2.5 py-0.5 font-extrabold text-[#B4235A] shadow-soft ${className}`}>{percent}% OFF</span>;
}
