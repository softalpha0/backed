export function Progress({ value, max, label }: { value: bigint; max: bigint; label: string }) {
  const percent = max > 0n ? Math.min(100, Number((value * 1000n) / max) / 10) : 0;
  return (
    <div>
      <div className="progress" role="progressbar" aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100}>
        <div style={{ width: `${percent}%` }} />
      </div>
      <span className="hint">
        {percent}% {label}
      </span>
    </div>
  );
}
