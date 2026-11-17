import cliProgress from 'cli-progress';

type CreateBarOptions = {
  showMbps?: boolean;
  extra?: string; // e.g., 'Missing:{missing}'
};

export function createProgressBar(label: string, options: CreateBarOptions = {}) {
  const parts = [
    `${label} [{bar}] {percentage}%`,
    `{value}/{total}`,
    `ETA {eta_formatted}`,
  ];
  if (options.extra) parts.push(options.extra);
  if (options.showMbps) parts.push(`{mbps} MB/s`);

  const format = parts.join(' | ');

  return new cliProgress.SingleBar(
    {
      format,
      hideCursor: true,
      clearOnComplete: true,
      fps: 30,
      etaBuffer: 100,
    },
    cliProgress.Presets.shades_classic
  );
}

export function averageMbps(bytesSoFar: number, startedAtMs: number): string {
  const elapsed = Math.max(0.1, (Date.now() - startedAtMs) / 1000);
  const mbps = (bytesSoFar / 1024 / 1024) / elapsed;
  return mbps.toFixed(2);
}
