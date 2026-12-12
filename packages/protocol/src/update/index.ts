export namespace UpdateProtocol {
  export type UpdateChannel = 'stable' | 'beta';

  export type UpdateStatus =
    | 'idle'
    | 'checking'
    | 'available'
    | 'not_available'
    | 'no_published_release'
    | 'downloading'
    | 'verifying'
    | 'ready'
    | 'installing'
    | 'error'
    | 'cancelled';

  export interface ActiveWorkSummary {
    hasActiveWork: boolean;
    activeAgentTasks: number;
    activeTerminals: number;
    activeDebugSessions: number;
    reasons: string[];
  }

  export interface SignatureVerificationResult {
    checked: boolean;
    signed: boolean;
    trustedPublisher: boolean;
    publisherSubject?: string;
    statusMessage: string;
  }

  export interface UpdateReleaseInfo {
    version: string;
    channel: UpdateChannel;
    releaseDate?: string;
    releaseNotes: string[];
    downloadUrl: string;
    sha512: string;
    sizeBytes?: number;
    requiresRestart: boolean;
    isPrerelease: boolean;
    blockmapUrl?: string;
  }

  export interface UpdateDownloadProgress {
    percent: number;
    transferredBytes: number;
    totalBytes: number;
    bytesPerSecond?: number;
    etaSeconds?: number;
  }

  export interface UpdatePreferences {
    autoCheckEnabled: boolean;
    channel: UpdateChannel;
    dismissedVersion?: string;
    dismissedAt?: number;
  }

  export interface UpdateStateSnapshot {
    currentVersion: string;
    channel: UpdateChannel;
    status: UpdateStatus;
    autoCheckEnabled: boolean;
    lastCheckedAt?: number;
    availableRelease?: UpdateReleaseInfo;
    progress?: UpdateDownloadProgress;
    signatureVerification?: SignatureVerificationResult;
    downloadedFilePath?: string;
    activeWork?: ActiveWorkSummary;
    error?: string;
    recoveryHint?: string;
    popupVisible: boolean;
  }
}
