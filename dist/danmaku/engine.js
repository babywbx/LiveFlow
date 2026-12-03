import { createSystemFrameClock } from '../shared/clock.js';
import { CONTRACT_VERSION } from '../shared/contract.js';
import { ContractVersionMismatchError } from '../shared/errors.js';
import { insertSorted } from '../shared/insert-sorted.js';
import { DanmakuRendererError, InvalidDanmakuConfigurationError, InvalidDanmakuMessageError, NonMonotonicDanmakuClockError, } from './errors.js';
import { resolveLimits, resolvePolicy, sanitizeMessage, validateRequiredMessageFields, validateViewport, } from './validation.js';
const MAX_DIAGNOSTIC_CODES = 16;
const DROP_COUNT_KEYS = {
    duplicate: 'duplicate',
    expired: 'expired',
    'input-rate': 'inputRate',
    'pending-capacity': 'pendingCapacity',
    'display-rate': 'displayRate',
    'visible-capacity': 'visibleCapacity',
    'no-lane': 'noLane',
    'text-too-long': 'textTooLong',
    'measurement-failed': 'measurementFailed',
};
const DIAGNOSTIC_COOLDOWN_MS = 1_000;
export function createDanmakuEngine(options) {
    if (options.contractVersion !== CONTRACT_VERSION) {
        throw new ContractVersionMismatchError(CONTRACT_VERSION, options.contractVersion);
    }
    validateViewport(options.viewport);
    if (options.layout !== undefined && options.layout !== 'lanes' && options.layout !== 'stack') {
        throw new InvalidDanmakuConfigurationError('layout');
    }
    const stack = options.layout === 'stack';
    const limits = resolveLimits(options.limits);
    let policy = resolvePolicy(options.policy);
    const clock = options.clock ?? createSystemFrameClock();
    const renderer = options.renderer;
    let viewport = { ...options.viewport };
    let laneCount = calculateLaneCount(viewport, policy);
    let lastNow = clock.now();
    if (!Number.isFinite(lastNow)) {
        throw new InvalidDanmakuConfigurationError('clock.now');
    }
    let nextSequence = 1;
    let measurementFrame = 0;
    let frameHandle = null;
    let pausedAt = null;
    let destroyed = false;
    let rendererDestroyed = false;
    let fatalError = null;
    let stackEnd = 0;
    let glideFrom = 0;
    let glideAt = 0;
    const pending = [];
    const visible = [];
    const intakeTimes = [];
    const displayTimes = [];
    const diagnosticTimes = new Map();
    const metrics = {
        received: 0,
        displayed: 0,
        dropped: 0,
        frameBudgetOverruns: 0,
        metadataDiscarded: 0,
        droppedByReason: {
            duplicate: 0,
            expired: 0,
            inputRate: 0,
            pendingCapacity: 0,
            displayRate: 0,
            visibleCapacity: 0,
            noLane: 0,
            textTooLong: 0,
            measurementFailed: 0,
        },
    };
    return {
        push(input, options) {
            ensureActive();
            const elapsed = options?.elapsedMs ?? 0;
            if (!(elapsed >= 0)) {
                throw new InvalidDanmakuMessageError('elapsedMs');
            }
            const clockNow = readNow();
            const now = pausedAt ?? clockNow;
            let required;
            try {
                required = validateRequiredMessageFields(input);
            }
            catch (error) {
                throw normalizeInvalidMessageError(error);
            }
            metrics.received += 1;
            pruneRateWindow(intakeTimes, now);
            if (intakeTimes.length >= limits.maxIntakePerSecond) {
                recordDrop('input-rate');
                return { accepted: false, reason: 'input-rate' };
            }
            intakeTimes.push(now);
            if (required.text.length > limits.maxTextLength) {
                recordDrop('text-too-long');
                return { accepted: false, reason: 'text-too-long' };
            }
            let sanitized;
            try {
                sanitized = sanitizeMessage(input, required, limits);
            }
            catch (error) {
                throw normalizeInvalidMessageError(error);
            }
            if (sanitized.metadataDiscarded) {
                metrics.metadataDiscarded += 1;
                emitDiagnostic('metadata-discarded', required.id);
            }
            if (sanitized.identitiesTruncated)
                emitDiagnostic('identities-truncated', required.id);
            if (sanitized.colorDiscarded)
                emitDiagnostic('color-discarded', required.id);
            if (isRecentDuplicate(sanitized.message, now)) {
                recordDrop('duplicate');
                return { accepted: false, reason: 'duplicate' };
            }
            const item = {
                message: sanitized.message,
                elapsed: stack ? 0 : elapsed,
                enqueuedAt: now,
                expiresAt: now + policy.maxPendingAgeMs,
                sequence: nextSequence,
                sampleRank: stableSampleRank(sanitized.message.id),
                measurement: null,
                measuredAtFrame: 0,
            };
            nextSequence += 1;
            const retained = retainWithinCapacity(item);
            if (!retained) {
                recordDrop('pending-capacity');
                return { accepted: false, reason: 'pending-capacity' };
            }
            insertSorted(pending, item, isBetterForDisplay);
            scheduleFrame();
            return { accepted: true };
        },
        getMetrics() {
            ensureActive();
            return snapshotMetrics();
        },
        pause() {
            ensureActive();
            if (pausedAt !== null) {
                return;
            }
            const now = readNow();
            cancelFrame();
            pausedAt = now;
            callRenderer('pause', () => {
                renderer.setPaused(true);
            });
        },
        resume() {
            ensureActive();
            if (pausedAt === null) {
                return;
            }
            const now = readNow();
            const pausedDuration = now - pausedAt;
            pausedAt = null;
            for (const item of visible) {
                item.startAt += pausedDuration;
                item.endAt += pausedDuration;
            }
            for (const item of pending) {
                item.enqueuedAt += pausedDuration;
                item.expiresAt += pausedDuration;
            }
            shiftTimes(intakeTimes, pausedDuration);
            shiftTimes(displayTimes, pausedDuration);
            glideAt += pausedDuration;
            callRenderer('resume', () => {
                renderer.setPaused(false);
            });
            scheduleFrame();
        },
        clear() {
            ensureActive();
            const now = pausedAt ?? readNow();
            const unmounts = visible.map((item) => item.message.id);
            cancelFrame();
            pending.length = 0;
            visible.length = 0;
            glideFrom = 0;
            if (unmounts.length > 0) {
                callRenderer('clear', () => {
                    renderer.render({ timestamp: now, mounts: [], updates: [], unmounts });
                });
            }
        },
        resize(nextViewport, nextPolicy, options) {
            ensureActive();
            validateViewport(nextViewport);
            const resolvedPolicy = nextPolicy === undefined ? policy : resolvePolicy({ ...policy, ...nextPolicy });
            const clockNow = readNow();
            const now = pausedAt ?? clockNow;
            const previousWidth = viewport.width;
            const previousLaneHeight = policy.laneHeight;
            policy = resolvedPolicy;
            viewport = { ...nextViewport };
            laneCount = calculateLaneCount(viewport, policy);
            for (const item of pending) {
                item.measurement = null;
                item.measuredAtFrame = 0;
            }
            callRenderer('resize', () => {
                renderer.resize(viewport);
            });
            const sizes = options?.remeasure === true && new Map();
            if (sizes) {
                const messages = visible.map((item) => item.message);
                const step = limits.maxMountsPerFrame;
                callRenderer('measure', () => {
                    for (let start = 0; start < messages.length;) {
                        start += measureInto(messages.slice(start, start + step), sizes) || step;
                    }
                });
                let top = visible[0]?.top ?? 0;
                for (const item of visible) {
                    const size = sizes.get(item.message.id);
                    if (size !== undefined) {
                        item.width = size.width;
                        item.height = size.height;
                    }
                    if (stack) {
                        item.top = top;
                        stackEnd = top + item.height;
                        top = stackEnd + (policy.stackGap ?? 0);
                    }
                }
            }
            const unmounts = [];
            if (!stack) {
                for (const item of visible) {
                    if (item.message.mode === 'scroll') {
                        const elapsed = scrollElapsed(item, now);
                        const previousX = previousWidth - elapsed * item.scrollPixelsPerMs;
                        const progress = sizes || (policy.scrollDurationMs ?? null) === null
                            ? (viewport.width - previousX) / (viewport.width + item.width)
                            : elapsed / (item.endAt - item.startAt);
                        setScrollProgress(item, progress, now);
                    }
                    item.laneSpan = lanesForHeight(item.height, policy.laneHeight);
                }
                reflowScrollOverlap(now);
                const retained = [];
                for (const item of visible) {
                    if (item.lane + item.laneSpan > laneCount ||
                        retained.some((existing) => visibleItemsConflict(item, existing, now, !sizes && previousLaneHeight))) {
                        unmounts.push(item.message.id);
                        recordDrop('no-lane');
                    }
                    else {
                        retained.push(item);
                    }
                }
                visible.length = 0;
                visible.push(...retained);
            }
            const updates = collectPositions(now, !!sizes);
            if (updates.length > 0 || unmounts.length > 0) {
                callRenderer('render', () => {
                    renderer.render({ timestamp: now, mounts: [], updates, unmounts });
                });
            }
            scheduleFrame();
        },
        destroy() {
            if (destroyed && frameHandle === null && rendererDestroyed) {
                return;
            }
            destroyed = true;
            let cleanupFailed = false;
            try {
                cancelFrame();
            }
            catch {
                cleanupFailed = true;
            }
            pending.length = 0;
            visible.length = 0;
            intakeTimes.length = 0;
            displayTimes.length = 0;
            diagnosticTimes.clear();
            try {
                if (!rendererDestroyed) {
                    renderer.destroy();
                    rendererDestroyed = true;
                }
            }
            catch {
                cleanupFailed = true;
            }
            if (cleanupFailed) {
                throw new DanmakuRendererError('destroy');
            }
        },
    };
    function ensureActive() {
        if (fatalError !== null) {
            throw fatalError;
        }
        if (destroyed) {
            throw new InvalidDanmakuConfigurationError('engine.destroyed');
        }
    }
    function readNow() {
        const now = clock.now();
        if (!Number.isFinite(now) || now < lastNow) {
            throw new NonMonotonicDanmakuClockError();
        }
        lastNow = now;
        return now;
    }
    function retainWithinCapacity(candidate) {
        if (pending.length < limits.maxPending) {
            return true;
        }
        let victimIndex = 0;
        for (let index = 1; index < pending.length; index += 1) {
            const current = pending[index];
            const victim = pending[victimIndex];
            if (current !== undefined && victim !== undefined && isWorseCandidate(current, victim)) {
                victimIndex = index;
            }
        }
        const victim = pending[victimIndex];
        if (victim === undefined || !isBetterCandidate(candidate, victim)) {
            return false;
        }
        pending.splice(victimIndex, 1);
        recordDrop('pending-capacity');
        return true;
    }
    function isRecentDuplicate(message, now) {
        if (pending.some((item) => item.message.id === message.id) ||
            visible.some((item) => item.message.id === message.id)) {
            return true;
        }
        if (message.priority > 0 || message.text.length > 80) {
            return false;
        }
        for (let index = pending.length - 1; index >= 0; index -= 1) {
            const item = pending[index];
            if (item === undefined || now - item.enqueuedAt > policy.duplicateWindowMs) {
                continue;
            }
            if (item.message.mode === message.mode &&
                item.message.text === message.text &&
                item.message.sender?.displayName === message.sender?.displayName) {
                return true;
            }
        }
        return false;
    }
    function scheduleFrame() {
        if (destroyed ||
            pausedAt !== null ||
            fatalError !== null ||
            frameHandle !== null ||
            (pending.length === 0 && (stack ? stackOffset(lastNow) === 0 : visible.length === 0))) {
            return;
        }
        frameHandle = clock.requestFrame(runFrame);
    }
    function cancelFrame() {
        if (frameHandle === null) {
            return;
        }
        const handle = frameHandle;
        clock.cancelFrame(handle);
        frameHandle = null;
    }
    function runFrame() {
        frameHandle = null;
        if (destroyed || pausedAt !== null || fatalError !== null) {
            return;
        }
        let now;
        try {
            now = readNow();
        }
        catch {
            fatalError = new NonMonotonicDanmakuClockError();
            emitDiagnostic('clock-failed');
            return;
        }
        const frameStartedAt = now;
        const rest = stackRest();
        const unmounts = expireVisible(now);
        expirePending(now);
        pruneRateWindow(displayTimes, now);
        const mounted = mountPending(now);
        if (stack) {
            while (visible.length > limits.maxVisible) {
                const oldest = visible.shift();
                if (oldest !== undefined)
                    unmounts.push(oldest.message.id);
            }
            const shift = stackRest() - rest;
            if (shift !== 0) {
                glideFrom = stackOffset(now) + shift;
                glideAt = now;
            }
        }
        const mounts = mounted.map((item) => ({
            message: item.message,
            lane: item.lane,
            ...positionAt(item, now),
            width: item.width,
            height: item.height,
        }));
        const updates = collectPositions(now);
        if (mounts.length > 0 || updates.length > 0 || unmounts.length > 0) {
            callRendererFromFrame('render', () => {
                const frame = {
                    timestamp: now,
                    mounts,
                    updates,
                    unmounts,
                };
                renderer.render(frame);
            });
        }
        let frameElapsed;
        try {
            frameElapsed = readNow() - frameStartedAt;
        }
        catch {
            fatalError = new NonMonotonicDanmakuClockError();
            emitDiagnostic('clock-failed');
            return;
        }
        if (frameElapsed > policy.frameBudgetMs) {
            metrics.frameBudgetOverruns += 1;
            emitDiagnostic('frame-budget-exceeded');
        }
        scheduleFrame();
    }
    function expireVisible(now) {
        const unmounts = [];
        if (stack) {
            const edge = stackRest() - stackOffset(now) - (policy.stackGap ?? 0);
            for (let first = visible[0]; first !== undefined && first.top + first.height <= edge; first = visible[0]) {
                visible.shift();
                unmounts.push(first.message.id);
            }
            return unmounts;
        }
        for (let index = visible.length - 1; index >= 0; index -= 1) {
            const item = visible[index];
            if (item !== undefined && item.endAt <= now) {
                visible.splice(index, 1);
                unmounts.push(item.message.id);
            }
        }
        return unmounts;
    }
    function expirePending(now) {
        for (let index = pending.length - 1; index >= 0; index -= 1) {
            const item = pending[index];
            if (item !== undefined && item.expiresAt <= now) {
                pending.splice(index, 1);
                recordDrop('expired');
            }
        }
    }
    function mountPending(now) {
        if (pending.length === 0) {
            return [];
        }
        if (displayTimes.length >= limits.maxDisplayPerSecond) {
            dropTimedOutLaneWaiters(now, 'display-rate');
            return [];
        }
        if (!stack && visible.length >= limits.maxVisible) {
            dropTimedOutLaneWaiters(now, 'visible-capacity');
            return [];
        }
        const mountCapacity = Math.min(limits.maxMountsPerFrame, stack ? limits.maxVisible : limits.maxVisible - visible.length, limits.maxDisplayPerSecond - displayTimes.length);
        measurementFrame += 1;
        const unmeasured = [];
        for (const item of pending) {
            if (item.measurement === null && item.measuredAtFrame <= measurementFrame)
                unmeasured.push(item);
            if (unmeasured.length >= limits.maxMountsPerFrame)
                break;
        }
        const retryFrame = measurementFrame + Math.ceil(pending.length / limits.maxMountsPerFrame);
        for (const item of unmeasured)
            item.measuredAtFrame = retryFrame;
        const measuredById = new Map();
        try {
            if (unmeasured.length > 0) {
                measureInto(unmeasured.map((item) => item.message), measuredById);
            }
        }
        catch {
            failRenderer('measure');
            return [];
        }
        for (const candidate of unmeasured) {
            const measurement = measuredById.get(candidate.message.id);
            if (measurement !== undefined)
                candidate.measurement = measurement;
        }
        const mounted = [];
        let blockedMode;
        let blockedSpan = 0;
        let blockedSpeed = 0;
        let pendingIndex = 0;
        while (pendingIndex < pending.length && mounted.length < mountCapacity) {
            const candidate = pending[pendingIndex];
            if (candidate === undefined)
                break;
            const measurement = candidate.measurement;
            if (measurement === null) {
                pendingIndex += 1;
                continue;
            }
            const laneSpan = lanesForHeight(measurement.height, policy.laneHeight);
            const scrolls = !stack && candidate.message.mode === 'scroll';
            const duration = stack
                ? Number.POSITIVE_INFINITY
                : scrolls
                    ? scrollDuration(measurement.width, candidate.sampleRank)
                    : policy.fixedDurationMs;
            const scrollSpeed = scrolls ? (viewport.width + measurement.width) / duration : 0;
            const mode = candidate.message.mode;
            const elapsed = candidate.elapsed && candidate.elapsed + now - candidate.enqueuedAt;
            if (elapsed >= duration) {
                pending.splice(pendingIndex, 1);
                recordDrop('expired');
                continue;
            }
            const blocked = !elapsed && mode === blockedMode && laneSpan === blockedSpan && scrollSpeed === blockedSpeed;
            const lane = stack
                ? 0
                : blocked
                    ? null
                    : findLane(mode, laneSpan, scrollSpeed, now, viewport.width - elapsed * scrollSpeed, measurement.width);
            if (lane === null) {
                if (elapsed || now - candidate.enqueuedAt >= policy.maxLaneWaitMs) {
                    pending.splice(pendingIndex, 1);
                    recordDrop('no-lane');
                }
                else {
                    blockedMode = mode;
                    blockedSpan = laneSpan;
                    blockedSpeed = scrollSpeed;
                    pendingIndex += 1;
                }
                continue;
            }
            pending.splice(pendingIndex, 1);
            const top = stack ? stackEnd + (visible.length > 0 ? (policy.stackGap ?? 0) : 0) : 0;
            if (stack)
                stackEnd = top + measurement.height;
            const item = {
                message: candidate.message,
                sampleRank: candidate.sampleRank,
                lane,
                laneSpan,
                width: measurement.width,
                height: measurement.height,
                top,
                scrollPixelsPerMs: scrollSpeed,
                startAt: now - elapsed,
                endAt: now - elapsed + duration,
            };
            insertSorted(visible, item, startsEarlier);
            mounted.push(item);
            displayTimes.push(now);
            metrics.displayed += 1;
        }
        return mounted;
    }
    function stackRest() {
        const bottom = stackEnd - viewport.height;
        return policy.stackAnchor?.startsWith('top') === true
            ? Math.max(visible[0]?.top ?? stackEnd, bottom)
            : bottom;
    }
    function stackOffset(now) {
        const duration = policy.stackGlideMs ?? 0;
        const elapsed = now - glideAt;
        return elapsed < duration ? glideFrom * (1 - elapsed / duration) ** 3 : 0;
    }
    function dropTimedOutLaneWaiters(now, reason) {
        for (let index = pending.length - 1; index >= 0; index -= 1) {
            const item = pending[index];
            if (item !== undefined && now - item.enqueuedAt >= policy.maxLaneWaitMs) {
                pending.splice(index, 1);
                recordDrop(reason);
            }
        }
    }
    function findLane(mode, span, scrollSpeed, now, x, width) {
        if (span > laneCount) {
            return null;
        }
        if (mode === 'bottom') {
            for (let lane = laneCount - span; lane >= 0; lane -= 1) {
                if (laneSlack(lane, span, mode, scrollSpeed, now, x, width) >= 0) {
                    return lane;
                }
            }
            return null;
        }
        const freest = mode === 'scroll' && policy.scrollLaneSelection === 'freest';
        let bestLane = null;
        let bestSlack = -1;
        for (let lane = 0; lane <= laneCount - span; lane += 1) {
            const slack = laneSlack(lane, span, mode, scrollSpeed, now, x, width);
            if (slack < 0)
                continue;
            if (!freest || slack === Number.POSITIVE_INFINITY)
                return lane;
            if (slack > bestSlack) {
                bestLane = lane;
                bestSlack = slack;
            }
        }
        return bestLane;
    }
    function laneSlack(lane, span, mode, scrollSpeed, now, x, width) {
        let slack = Number.POSITIVE_INFINITY;
        for (const item of visible) {
            if (!spansOverlap(lane, span, item.lane, item.laneSpan)) {
                continue;
            }
            if (mode !== 'scroll' || item.message.mode !== 'scroll') {
                return -1;
            }
            const itemX = scrollX(item, now);
            slack = Math.min(slack, itemX <= x
                ? scrollSlack(x, scrollSpeed, itemX, item.width, item.scrollPixelsPerMs)
                : scrollSlack(itemX, item.scrollPixelsPerMs, x, width, scrollSpeed));
            if (slack < 0)
                return slack;
        }
        return slack;
    }
    function visibleItemsConflict(candidate, existing, now, previousLaneHeight) {
        if (!spansOverlap(candidate.lane, candidate.laneSpan, existing.lane, existing.laneSpan)) {
            return false;
        }
        if (candidate.message.mode !== 'scroll' || existing.message.mode !== 'scroll') {
            return true;
        }
        if (previousLaneHeight &&
            spansOverlap(candidate.lane, lanesForHeight(candidate.height, previousLaneHeight), existing.lane, lanesForHeight(existing.height, previousLaneHeight))) {
            return false;
        }
        const candidateX = scrollX(candidate, now);
        const existingX = scrollX(existing, now);
        return (candidateX < existingX + existing.width + policy.laneGap &&
            existingX < candidateX + candidate.width + policy.laneGap);
    }
    function collectPositions(now, sized) {
        return visible.map((item) => ({
            id: item.message.id,
            ...positionAt(item, now),
            ...(sized && { width: item.width }),
        }));
    }
    function measureInto(messages, measuredById) {
        const measurements = renderer.measure(messages);
        if (!Array.isArray(measurements)) {
            throw new Error('measurement collection');
        }
        const measurementCount = measurements.length;
        if (!Number.isSafeInteger(measurementCount) || measurementCount < 0) {
            throw new Error('measurement collection');
        }
        const retainedCount = Math.min(measurementCount, messages.length);
        for (let index = 0; index < retainedCount; index += 1) {
            const measurement = measurements[index];
            if (typeof measurement !== 'object' || measurement === null) {
                continue;
            }
            const id = Reflect.get(measurement, 'id');
            const width = Reflect.get(measurement, 'width');
            const height = Reflect.get(measurement, 'height');
            if (typeof id === 'string' &&
                typeof width === 'number' &&
                Number.isFinite(width) &&
                width > 0 &&
                typeof height === 'number' &&
                Number.isFinite(height) &&
                height > 0) {
                measuredById.set(id, { id, width, height });
            }
        }
        return retainedCount;
    }
    function positionAt(item, now) {
        if (stack) {
            const restY = item.top - stackRest();
            return {
                x: policy.stackAnchor?.endsWith('right') === true ? viewport.width - item.width : 0,
                y: restY + stackOffset(now),
                restY,
            };
        }
        const y = item.lane * policy.laneHeight;
        if (item.message.mode !== 'scroll') {
            return {
                x: Math.max(0, (viewport.width - item.width) / 2),
                y,
            };
        }
        return { x: scrollX(item, now), y };
    }
    function scrollX(item, now) {
        return viewport.width - scrollElapsed(item, now) * item.scrollPixelsPerMs;
    }
    function scrollDuration(width, sampleRank) {
        return ((policy.scrollDurationMs ??
            ((viewport.width + width) / policy.scrollPixelsPerSecond) * 1_000) +
            (policy.scrollDurationJitterMs ?? 0) * (sampleRank / 0x1_0000_0000));
    }
    function reflowScrollOverlap(now) {
        if (policy.scrollOverlapStartRatio <= 0)
            return;
        const guardX = viewport.width * (1 - policy.scrollOverlapStartRatio);
        for (let trailingIndex = visible.length - 1; trailingIndex >= 0; trailingIndex -= 1) {
            const trailing = visible[trailingIndex];
            if (trailing === undefined ||
                trailing.message.mode !== 'scroll' ||
                trailing.lane + trailing.laneSpan > laneCount) {
                continue;
            }
            const trailingX = scrollX(trailing, now);
            if (trailingX < guardX)
                continue;
            for (let leadingIndex = trailingIndex - 1; leadingIndex >= 0; leadingIndex -= 1) {
                const leading = visible[leadingIndex];
                if (leading === undefined ||
                    leading.message.mode !== 'scroll' ||
                    leading.lane + leading.laneSpan > laneCount ||
                    !spansOverlap(trailing.lane, trailing.laneSpan, leading.lane, leading.laneSpan)) {
                    continue;
                }
                const leadingX = scrollX(leading, now);
                const slack = scrollSlack(trailingX, trailing.scrollPixelsPerMs, leadingX, leading.width, leading.scrollPixelsPerMs);
                if (slack >= 0 || leadingX > trailingX)
                    continue;
                const progress = (viewport.width - leadingX - slack) / (viewport.width + leading.width);
                setScrollProgress(leading, progress, now);
            }
        }
    }
    function scrollSlack(trailingX, trailingSpeed, leadingX, leadingWidth, leadingSpeed) {
        const closingSpeed = trailingSpeed - leadingSpeed;
        const protectedDistance = Math.max(0, trailingX - viewport.width * (1 - policy.scrollOverlapStartRatio));
        return (trailingX -
            leadingX -
            leadingWidth -
            policy.laneGap -
            (closingSpeed > 0 ? (protectedDistance * closingSpeed) / trailingSpeed : 0));
    }
    function setScrollProgress(item, progress, now) {
        const duration = scrollDuration(item.width, item.sampleRank);
        const boundedProgress = Math.min(1, Math.max(0, progress));
        item.startAt = now - boundedProgress * duration;
        item.endAt = item.startAt + duration;
        item.scrollPixelsPerMs = (viewport.width + item.width) / duration;
    }
    function callRenderer(phase, operation) {
        try {
            operation();
        }
        catch {
            throw failRenderer(phase);
        }
    }
    function callRendererFromFrame(phase, operation) {
        try {
            operation();
        }
        catch {
            failRenderer(phase);
        }
    }
    function failRenderer(phase) {
        const error = new DanmakuRendererError(phase);
        fatalError = error;
        try {
            cancelFrame();
        }
        catch {
        }
        emitDiagnostic('renderer-failed');
        return error;
    }
    function emitDiagnostic(code, messageId) {
        if (options.onDiagnostic === undefined) {
            return;
        }
        const now = lastNow;
        const previous = diagnosticTimes.get(code);
        if (previous !== undefined && now - previous < DIAGNOSTIC_COOLDOWN_MS) {
            return;
        }
        if (previous === undefined && diagnosticTimes.size >= MAX_DIAGNOSTIC_CODES) {
            return;
        }
        diagnosticTimes.set(code, now);
        try {
            const event = { scope: 'danmaku', code, level: 'warn' };
            if (messageId !== undefined)
                event.detail = { messageId };
            options.onDiagnostic(event);
        }
        catch {
            return;
        }
    }
    function recordDrop(reason) {
        metrics.dropped += 1;
        metrics.droppedByReason[DROP_COUNT_KEYS[reason]] += 1;
    }
    function snapshotMetrics() {
        return {
            ...metrics,
            pendingDepth: pending.length,
            visible: visible.length,
            droppedByReason: { ...metrics.droppedByReason },
        };
    }
}
function scrollElapsed(item, now) {
    return Math.min(item.endAt, Math.max(item.startAt, now)) - item.startAt;
}
function lanesForHeight(height, laneHeight) {
    return Math.max(1, Math.ceil(height / laneHeight));
}
function calculateLaneCount(viewport, policy) {
    return Math.max(1, Math.floor(viewport.height / policy.laneHeight));
}
function pruneRateWindow(times, now) {
    let expired = 0;
    for (const time of times) {
        if (now - time < 1_000)
            break;
        expired += 1;
    }
    if (expired === times.length)
        times.length = 0;
    else if (expired > 0)
        times.splice(0, expired);
}
function shiftTimes(times, duration) {
    for (let index = 0; index < times.length; index += 1) {
        const time = times[index];
        if (time !== undefined) {
            times[index] = time + duration;
        }
    }
}
function stableSampleRank(id) {
    let hash = 2_166_136_261;
    for (let index = 0; index < id.length; index += 1) {
        hash ^= id.charCodeAt(index);
        hash = Math.imul(hash, 16_777_619);
    }
    return hash >>> 0;
}
function isBetterCandidate(candidate, existing) {
    if (candidate.message.priority !== existing.message.priority) {
        return candidate.message.priority > existing.message.priority;
    }
    if (candidate.sampleRank !== existing.sampleRank) {
        return candidate.sampleRank < existing.sampleRank;
    }
    return candidate.sequence < existing.sequence;
}
function isWorseCandidate(candidate, existing) {
    return isBetterCandidate(existing, candidate);
}
function startsEarlier(candidate, existing) {
    return candidate.startAt < existing.startAt;
}
function isBetterForDisplay(candidate, existing) {
    if (candidate.message.priority !== existing.message.priority) {
        return candidate.message.priority > existing.message.priority;
    }
    if (candidate.message.receivedAt !== existing.message.receivedAt) {
        return candidate.message.receivedAt < existing.message.receivedAt;
    }
    return candidate.sequence < existing.sequence;
}
function spansOverlap(firstLane, firstSpan, secondLane, secondSpan) {
    return firstLane < secondLane + secondSpan && secondLane < firstLane + firstSpan;
}
function normalizeInvalidMessageError(error) {
    try {
        if (error instanceof InvalidDanmakuMessageError) {
            return error;
        }
    }
    catch {
        return new InvalidDanmakuMessageError('message');
    }
    return new InvalidDanmakuMessageError('message');
}
