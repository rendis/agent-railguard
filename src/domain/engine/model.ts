export interface LatestRelease {
  /** The newest published engine version, or null when it cannot be determined. */
  latest(): Promise<string | null>;
}

/** An engine release a launcher downloaded into the machine's cache. */
export interface CachedEngine {
  readonly version: string;
  readonly bytes: number;
}
