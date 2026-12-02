'use strict';

class LiveGraphTracks {
  names = [];

  add({ time, values, latencyMs }) {
    if (!Number.isFinite(time) || !Array.isArray(values)) return;
    const selected = new Map();
    for (const [name, value] of values) {
      if (typeof name !== 'string' || name.length > 240 || !name || !Number.isFinite(value)) continue;
      if (!this.names.includes(name) && this.names.length < 128) this.names.push(name);
      selected.set(name, value);
    }
    if (!selected.size) return;
    this.first ??= time;
    const elapsedMs = Math.max(this.elapsedMs ?? 0, time - this.first);
    this.elapsedMs = elapsedMs;
    return {
      names: this.names, values: this.names.map(name => selected.get(name)), elapsedMs,
      latencyMs: Number.isFinite(latencyMs) ? latencyMs : 0,
    };
  }
}

module.exports = { LiveGraphTracks };
