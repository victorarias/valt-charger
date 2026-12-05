// When to press start, from one status reading of the charger card.
export const NO_CABLE = 'No cable connected';
// Seen for 45 seconds with no car present: says nothing about the car.
export const CHARGER_OFFLINE = 'Not connected';

export interface Episode {
  connectedSince: number | null;
  absentSince: number | null;
  startAttempted: boolean;
  nextAttemptAt: number;
  failureNotified: boolean;
}

export const newEpisode = (): Episode => ({ connectedSince: null, absentSince: null, startAttempted: false, nextAttemptAt: 0, failureNotified: false });

export type Action = 'idle' | 'start' | 'unplugged';

// Times are in seconds. Mutates the episode.
export function decide(status: string, ep: Episode, now: number, stability: number, unplugClear: number): Action {
  if (status === CHARGER_OFFLINE) return 'idle';
  if (status === NO_CABLE) {
    if (ep.connectedSince === null) {
      // A start saved from a plug-in that ended while we were not looking.
      ep.startAttempted = false;
      return 'idle';
    }
    ep.absentSince ??= now;
    if (now - ep.absentSince < unplugClear) return 'idle';
    Object.assign(ep, newEpisode());
    return 'unplugged';
  }
  ep.absentSince = null;
  ep.connectedSince ??= now;
  if (ep.startAttempted || now < ep.nextAttemptAt) return 'idle';
  if (now - ep.connectedSince < stability) return 'idle';
  return 'start';
}
