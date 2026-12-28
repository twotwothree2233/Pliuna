export function ProgressRing({ value, size = 22 }: { value: number; size?: number }) {
  if (!Number.isFinite(value) || !Number.isFinite(size) || size <= 0) return null
  const percent = Math.min(1, Math.max(0, value)) * 100
  return <svg className="pl-ring" width={size} height={size} viewBox="0 0 120 120" aria-hidden="true">
    <circle cx="60" cy="60" r="50" />
    <circle cx="60" cy="60" r="50" pathLength="100" strokeDasharray={`${percent} 100`} />
  </svg>
}
