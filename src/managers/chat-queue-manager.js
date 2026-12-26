'use strict';

const { AbortController } = require('../utils/compat');

const {
  TRANSLATION_TASK_TIMEOUT_MS,
  TRANSLATION_TASK_TIMEOUT_CODE,
  createTaskTimeoutError,
  createCancelledError,
  getRemainingTime,
  assertActiveControl,
  isCancelledError
} = require('../utils/request-timeout');

class ChatQueueManager {
  constructor({
    timeoutMs = TRANSLATION_TASK_TIMEOUT_MS,
    now = Date.now,
    setTimeout = globalThis.setTimeout,
    clearTimeout = globalThis.clearTimeout,
    onError = () => {}
  } = {}) {
    this.timeoutMs = Number.isFinite(timeoutMs) && timeoutMs >= 0
      ? timeoutMs
      : TRANSLATION_TASK_TIMEOUT_MS;
    this.now = now;
    this.setTimer = setTimeout;
    this.clearTimer = clearTimeout;
    this.onError = onError;
    this._lanes = { receive: new Map(), send: new Map() };
    this._disposed = false;
    this._cancelDepth = 0;
    this._deferredLanes = new Set();
    this._drainingDeferred = false;
    this._disposeCallbacks = [];
    this._disposeFinishing = false;
    this._disposeComplete = false;
  }

  _getLane(direction, channelKey) {
    const lanes = this._lanes[direction];
    let lane = lanes.get(channelKey);
    if (!lane) {
      lane = { direction, channelKey, jobs: [], flushing: false, flushDeferred: false };
      lanes.set(channelKey, lane);
    }
    return lane;
  }

  enqueue(direction, channelKey, task) {
    if (this._disposed) return null;
    const lanes = this._lanes[direction];
    if (!lanes) throw new TypeError('Invalid chat queue direction');
    if (!task || typeof task.run !== 'function') {
      throw new TypeError('A chat task function is required');
    }

    const lane = this._getLane(direction, channelKey);
    const job = {
      lane,
      task,
      startedAt: null,
      deadlineAt: null,
      status: 'pending',
      started: false,
      settled: false,
      controller: new AbortController(),
      timer: null,
      success: false,
      result: null,
      error: null,
      meta: task.meta || {},
      originalAttempted: false,
      admitting: true,
      admissionFailed: false
    };
    job.control = {
      signal: job.controller.signal,
      timeoutMs: this.timeoutMs,
      timeoutCode: TRANSLATION_TASK_TIMEOUT_CODE,
      now: this.now,
      setTimeout: this.setTimer,
      clearTimeout: this.clearTimer,
      isCurrent: () => this._isJobCurrent(job)
    };
    lane.jobs.push(job);
    if (direction === 'receive') {
      // The first original must be delivered before starting its API request.
      this._flush(lane);
      if (!job.admissionFailed) this._startJob(job);
    }
    this._flush(lane);
    job.admitting = false;
    return job.admissionFailed ? null : true;
  }

  /** True while the channel lane still has messages waiting to be shown or sent. */
  hasPending(direction, channelKey) {
    const lane = this._lanes[direction]?.get(channelKey);
    return !!lane && lane.jobs.length > 0;
  }

  cancelWhere(predicate, reason) {
    const counts = { receive: 0, send: 0 };
    const jobs = [];
    for (const lanes of Object.values(this._lanes)) {
      for (const lane of lanes.values()) {
        for (const job of lane.jobs) jobs.push(job);
      }
    }

    this._cancelDepth++;
    try {
      for (const job of jobs) {
        if (job.status !== 'pending' && job.status !== 'ready') continue;
        const lane = job.lane;
        let matches;
        try {
          matches = predicate(lane.direction, lane.channelKey, job.task);
        } catch (error) {
          this._reportError(error);
          continue;
        }
        if (matches && this._cancelJob(job, reason)) counts[lane.direction]++;
      }
    } finally {
      this._cancelDepth--;
      this._drainDeferredLanes();
    }
    return counts;
  }

  cancelAll(reason) {
    return this.cancelWhere(() => true, reason);
  }

  dispose(onReleased) {
    if (typeof onReleased === 'function') {
      if (this._disposeComplete) this._call(onReleased);
      else this._disposeCallbacks.push(onReleased);
    }
    this._disposed = true;
    this._cancelDepth++;
    try {
      return this.cancelAll(createCancelledError('Translation queue disposed'));
    } finally {
      this._cancelDepth--;
      this._drainDeferredLanes();
      this._finishDispose();
    }
  }

  _finishDispose() {
    if (!this._disposed || this._disposeComplete || this._disposeFinishing ||
        this._cancelDepth || this._drainingDeferred || this._hasActiveFlush()) return;
    this._disposeFinishing = true;
    try {
      // A display callback may dispose the queue. Its current packet must finish
      // before releasing successors or invalidating the hook's replay session.
      for (const lanes of Object.values(this._lanes)) {
        for (const lane of [...lanes.values()]) this._flush(lane);
      }
      this._drainDeferredLanes();
      if (this._hasActiveFlush()) return;
      this._disposeComplete = true;
      const callbacks = this._disposeCallbacks.splice(0);
      for (const callback of callbacks) this._call(callback);
    } finally {
      this._disposeFinishing = false;
    }
  }

  _hasActiveFlush() {
    for (const lanes of Object.values(this._lanes)) {
      for (const lane of lanes.values()) {
        if (lane.flushing || lane.flushDeferred) return true;
      }
    }
    return false;
  }

  _isLaneCurrent(lane) {
    return !!lane && this._lanes[lane.direction].get(lane.channelKey) === lane;
  }

  _isJobCurrent(job) {
    return !this._disposed && job.status === 'pending' &&
      !job.settled && this._isLaneCurrent(job.lane);
  }

  _startJob(job) {
    if (job.started || !this._isJobCurrent(job)) return;
    job.startedAt = this.now();
    job.deadlineAt = job.startedAt + this.timeoutMs;
    job.control.deadlineAt = job.deadlineAt;
    const remainingTime = getRemainingTime(job.control, this.timeoutMs);
    if (remainingTime <= 0) {
      this._timeoutJob(job);
      return;
    }
    job.timer = this.setTimer(() => this._timeoutJob(job), remainingTime);

    let result;
    try {
      assertActiveControl(job.control);
      job.started = true;
      result = job.task.run(job.control);
    } catch (error) {
      this._settleJob(job, false, error);
      return;
    }
    Promise.resolve(result).then(
      value => this._settleJob(job, true, value),
      error => this._settleJob(job, false, error)
    );
  }

  _timeoutJob(job) {
    this._settleJob(job, false, createTaskTimeoutError(this.timeoutMs));
  }

  _closeJob(job, error) {
    // Invalidate before abort listeners or late promises can settle the job again.
    job.settled = true;
    if (job.timer !== null) this.clearTimer(job.timer);
    job.timer = null;
    if (error) {
      job.control.error = error;
      job.controller.abort(error);
    }
  }

  _settleJob(job, success, value) {
    if (!this._isJobCurrent(job)) return;
    if (!success && isCancelledError(value)) {
      this._cancelJob(job, value);
      return;
    }
    if (getRemainingTime(job.control, this.timeoutMs) <= 0) {
      success = false;
      value = createTaskTimeoutError(this.timeoutMs);
    }
    const lane = job.lane;
    this._closeJob(job, success ? null : value);
    if (job.status !== 'pending' || !this._isLaneCurrent(lane)) return;

    job.status = 'ready';
    job.success = success;
    job.result = success ? value : null;
    job.error = success ? null : value;
    this._flush(lane);
  }

  _cancelJob(job, reason) {
    if (job.status !== 'pending' && job.status !== 'ready') return false;
    const lane = job.lane;
    const task = job.task;
    const error = reason instanceof Error
      ? reason
      : createCancelledError(reason == null ? undefined : String(reason));
    job.status = 'cancelled';
    this._cancelDepth++;
    try {
      if (!job.settled) this._closeJob(job, error);
      // Abort immediately, but retain the original's FIFO display position.
      job.result = null;
      job.success = false;
      this._call(task.onCancel, error);
    } finally {
      this._cancelDepth--;
      this._flush(lane);
      this._drainDeferredLanes();
    }
    return true;
  }

  _flush(lane) {
    if (!this._isLaneCurrent(lane)) return;
    if (lane.flushDeferred) return;
    if (this._cancelDepth) {
      this._deferredLanes.add(lane);
      return;
    }
    if (lane.flushing) return;
    lane.flushing = true;
    try {
      while (this._isLaneCurrent(lane) && lane.jobs.length) {
        const job = lane.jobs[0];
        if (lane.direction === 'receive' && !job.originalAttempted) {
          const originalError = this._showJobOriginal(job);
          if (originalError && job.admitting && !job.started) {
            job.admissionFailed = true;
            this._deferFlush(lane);
            if (!job.settled) this._closeJob(job, originalError);
            const index = lane.jobs.indexOf(job);
            if (index !== -1) lane.jobs.splice(index, 1);
            job.status = 'cancelled';
            this._releaseJob(job);
            break;
          }
          if (!this._isLaneCurrent(lane) || lane.jobs[0] !== job) continue;
          if (originalError && job.status === 'pending') {
            this._cancelJob(job, originalError);
            continue;
          }
        }
        if (job.status === 'cancelled') {
          lane.jobs.shift();
          this._releaseJob(job);
          continue;
        }
        if (job.status === 'ready') {
          lane.jobs.shift();
          job.status = 'committed';
          const { task, success, result, error, meta } = job;
          this._releaseJob(job);
          this._call(success ? task.onSuccess : task.onFailure, success ? result : error, meta);
          continue;
        }
        if (lane.direction === 'send' && !job.started) {
          this._startJob(job);
          if (job.status !== 'pending') continue;
        }
        break;
      }
    } finally {
      lane.flushing = false;
    }
    this._deleteEmptyLane(lane);
    this._finishDispose();
  }

  _showJobOriginal(job) {
    job.originalAttempted = true;
    return this._callDisplay(job.task.onOriginal, 'Original chat message could not be delivered');
  }

  _callDisplay(callback, message, ...args) {
    if (typeof callback !== 'function') return null;
    try {
      if (callback(...args) === false) throw new Error(message);
      return null;
    } catch (error) {
      this._reportError(error);
      return error;
    }
  }

  _deferFlush(lane) {
    if (lane.flushDeferred) return;
    lane.flushDeferred = true;
    Promise.resolve().then(() => {
      lane.flushDeferred = false;
      this._flush(lane);
      this._finishDispose();
    });
  }

  _deleteEmptyLane(lane) {
    if (this._isLaneCurrent(lane) && !lane.jobs.length && !lane.flushing && !lane.flushDeferred) {
      this._lanes[lane.direction].delete(lane.channelKey);
    }
  }

  _releaseJob(job) {
    job.task = null;
    job.control = null;
    job.controller = null;
    job.success = false;
    job.result = null;
    job.error = null;
    job.meta = null;
    job.lane = null;
  }

  _drainDeferredLanes() {
    if (this._cancelDepth || this._drainingDeferred) return;
    this._drainingDeferred = true;
    try {
      while (this._deferredLanes.size) {
        const lanes = [...this._deferredLanes];
        this._deferredLanes.clear();
        for (const lane of lanes) this._flush(lane);
      }
    } finally {
      this._drainingDeferred = false;
    }
    this._finishDispose();
  }

  _call(callback, ...args) {
    if (typeof callback !== 'function') return;
    try {
      callback(...args);
    } catch (error) {
      this._reportError(error);
    }
  }

  _reportError(error) {
    try {
      this.onError(error);
    } catch (_) {
      // Error reporting must not block another chat message.
    }
  }
}

module.exports = { ChatQueueManager };
