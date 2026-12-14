import { Injectable } from '@nestjs/common';
import { latencyStats } from './latency-stats';

@Injectable()
export class LatencyTracker {
  private readonly latencies = new Map<string, number[]>();
  // Invalid readings still count toward the legacy average, but must not evict valid samples.
  private readonly validLatencies = new Map<string, number[]>();
  private readonly WINDOW_SIZE = 10;

  record(provider: string, latencyMs: number): void {
    this.append(this.latencies, provider, latencyMs);
    if (Number.isFinite(latencyMs) && latencyMs >= 0) {
      this.append(this.validLatencies, provider, latencyMs);
    }
  }

  private append(windows: Map<string, number[]>, provider: string, latencyMs: number): void {
    const history = windows.get(provider) ?? [];
    history.push(latencyMs);
    if (history.length > this.WINDOW_SIZE) {
      history.shift();
    }
    windows.set(provider, history);
  }

  getLatencyStats(provider: string): ReturnType<typeof latencyStats> {
    return latencyStats(this.validLatencies.get(provider) ?? []);
  }

  getAverageLatency(provider: string): number | undefined {
    const history = this.latencies.get(provider);
    if (!history || history.length === 0) return undefined;
    const sum = history.reduce((a, b) => a + b, 0);
    return sum / history.length;
  }

  getAllAverages(): Record<string, number> {
    const averages: Record<string, number> = {};
    for (const provider of this.latencies.keys()) {
      const avg = this.getAverageLatency(provider);
      if (avg !== undefined) averages[provider] = avg;
    }
    return averages;
  }
}
