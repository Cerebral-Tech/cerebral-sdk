/**
 * Whose turn it is to ask a gateway. A gateway counts the requests of an
 * address, whichever part of an app makes them, so a follower that catches up
 * could leave a payment's lookups none. Internal.
 */

import { aborted } from './gateway.js';

const SECOND = 1_000;
/** How often one that waits looks whether it is its turn. */
const LOOK_MS = 25;

/** The requests to one gateway in the last second, from every client in the app. */
export class Pace {
  private static readonly all = new Map<string, { own: number[]; inTurn: number[] }>();

  /** The pace of the clients of `baseUrl`, for a gateway that takes `perSecond` requests of one address. */
  static of(baseUrl: string, perSecond: number): Pace {
    const recent = Pace.all.get(baseUrl) ?? { own: [], inTurn: [] };
    Pace.all.set(baseUrl, recent);
    return new Pace(recent, perSecond);
  }

  private constructor(
    private readonly recent: { own: number[]; inTurn: number[] },
    private readonly perSecond: number,
  ) {}

  /**
   * Count a request, and make one of a follower wait for its turn first: until
   * followers have made fewer than half of what an address may in a second, and
   * the app's own calls leave room. Once a second it has a turn in any case, so
   * that it falls behind and never stands still.
   */
  async take(inTurn: boolean, signal?: AbortSignal): Promise<void> {
    while (inTurn && !this.isFree()) {
      if (signal?.aborted) {
        throw aborted();
      }
      await new Promise((done) => setTimeout(done, LOOK_MS));
    }
    this.recent[inTurn ? 'inTurn' : 'own'].push(Date.now());
    this.drop();
  }

  private isFree(): boolean {
    this.drop();
    const { own, inTurn } = this.recent;
    return inTurn.length === 0 || (inTurn.length < Math.floor(this.perSecond / 2) && own.length + inTurn.length < this.perSecond * 0.8);
  }

  /** Forget what is older than a second. The clock of a device may be set back, and what then lies ahead is forgotten too. */
  private drop(): void {
    const now = Date.now();
    for (const times of [this.recent.own, this.recent.inTurn]) {
      const kept = times.filter((time) => time > now - SECOND && time <= now);
      times.splice(0, times.length, ...kept);
    }
  }
}
