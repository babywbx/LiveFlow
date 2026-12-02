import type { Clock } from '../shared/clock.js';
import type { EngineHooks } from '../shared/diagnostics.js';
export type DanmakuMode = 'scroll' | 'top' | 'bottom';
export type DanmakuLayout = 'lanes' | 'stack';
export type DanmakuStackAnchor = 'bottom-left' | 'bottom-right' | 'top-left' | 'top-right';
export interface DanmakuIdentity {
    kind: string;
    label: string;
    level?: number;
    variant?: string;
    assetKey?: string;
}
export interface DanmakuSender {
    displayName?: string;
    color?: string;
    avatarKey?: string;
}
export type DanmakuMetadataValue = string | number | boolean | null | readonly DanmakuMetadataValue[] | DanmakuMetadata;
export type DanmakuMetadataEntry = readonly [key: string, value: DanmakuMetadataValue];
export interface DanmakuMetadata {
    readonly entries: readonly DanmakuMetadataEntry[];
}
export interface DanmakuMessage {
    id: string;
    receivedAt: number;
    text: string;
    mode: DanmakuMode;
    priority: number;
    color?: string;
    sender?: DanmakuSender;
    identities?: readonly DanmakuIdentity[];
    metadata?: DanmakuMetadata;
}
export interface DanmakuLimits {
    maxPending: number;
    maxVisible: number;
    maxPoolSize: number;
    maxTextLength: number;
    maxBadgesPerMessage: number;
    maxMountsPerFrame: number;
    maxMetadataKeys: number;
    maxMetadataDepth: number;
    maxMetadataBytes: number;
    maxIntakePerSecond: number;
    maxDisplayPerSecond: number;
}
export type DanmakuDropReason = 'duplicate' | 'expired' | 'input-rate' | 'pending-capacity' | 'display-rate' | 'visible-capacity' | 'no-lane' | 'text-too-long' | 'measurement-failed';
export interface DanmakuDropCounts {
    duplicate: number;
    expired: number;
    inputRate: number;
    pendingCapacity: number;
    displayRate: number;
    visibleCapacity: number;
    noLane: number;
    textTooLong: number;
    measurementFailed: number;
}
export interface DanmakuMetrics {
    received: number;
    displayed: number;
    dropped: number;
    pendingDepth: number;
    visible: number;
    frameBudgetOverruns: number;
    metadataDiscarded: number;
    readonly droppedByReason: Readonly<DanmakuDropCounts>;
}
export interface DanmakuViewport {
    width: number;
    height: number;
}
export interface DanmakuMeasurement {
    readonly id: string;
    readonly width: number;
    readonly height: number;
}
export interface DanmakuRenderItem {
    readonly message: DanmakuMessage;
    readonly lane: number;
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
    readonly restY?: number;
}
export interface DanmakuRenderPosition {
    readonly id: string;
    readonly x: number;
    readonly y: number;
    readonly restY?: number;
    readonly width?: number;
}
export interface DanmakuRenderFrame {
    readonly timestamp: number;
    readonly mounts: readonly DanmakuRenderItem[];
    readonly updates: readonly DanmakuRenderPosition[];
    readonly unmounts: readonly string[];
}
export interface DanmakuRenderer {
    measure(messages: readonly DanmakuMessage[]): readonly DanmakuMeasurement[];
    render(frame: DanmakuRenderFrame): void;
    resize(viewport: DanmakuViewport): void;
    setPaused(paused: boolean): void;
    destroy(): void;
}
export type DanmakuDiagnosticCode = 'metadata-discarded' | 'identities-truncated' | 'color-discarded' | 'renderer-failed' | 'clock-failed' | 'measurement-failed' | 'frame-budget-exceeded';
export interface DanmakuPushOptions {
    readonly elapsedMs?: number;
}
export interface DanmakuResizeOptions {
    readonly remeasure?: boolean;
}
export interface DanmakuPushResult {
    readonly accepted: boolean;
    readonly reason?: DanmakuDropReason;
}
export type DanmakuLaneSelection = 'first-fit' | 'freest';
export interface DanmakuPolicy {
    readonly laneHeight: number;
    readonly laneGap: number;
    readonly scrollPixelsPerSecond: number;
    readonly scrollDurationMs?: number | null;
    readonly scrollDurationJitterMs?: number | null;
    readonly scrollOverlapStartRatio: number;
    readonly scrollLaneSelection?: DanmakuLaneSelection;
    readonly fixedDurationMs: number;
    readonly stackAnchor?: DanmakuStackAnchor;
    readonly stackGap?: number;
    readonly stackGlideMs?: number;
    readonly maxPendingAgeMs: number;
    readonly maxLaneWaitMs: number;
    readonly duplicateWindowMs: number;
    readonly frameBudgetMs: number;
}
export interface DanmakuEngineOptions extends EngineHooks {
    readonly contractVersion: number;
    readonly renderer: DanmakuRenderer;
    readonly viewport: DanmakuViewport;
    readonly layout?: DanmakuLayout;
    readonly clock?: Clock;
    readonly limits?: Partial<DanmakuLimits>;
    readonly policy?: Partial<DanmakuPolicy>;
}
export interface DanmakuEngine {
    push(message: DanmakuMessage, options?: DanmakuPushOptions): DanmakuPushResult;
    getMetrics(): DanmakuMetrics;
    pause(): void;
    resume(): void;
    clear(): void;
    resize(viewport: DanmakuViewport, policy?: Partial<DanmakuPolicy>, options?: DanmakuResizeOptions): void;
    destroy(): void;
}
