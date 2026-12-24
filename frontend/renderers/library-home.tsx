import { beforePatch } from '@steambrew/client';
import { Steam, NON_STEAM_APP_APPID_MASK } from 'steambrew-utils';
import { logger } from '..';
import rpc from '../rpc';

interface Playtime {
  minutesForever: number;
  minutesLastTwoWeeks: number;
  lastPlayedAt: Date | null;
}

interface CachedPlaytime {
  playtime: Playtime;
  fetchedAt: number;
}

const PLAYTIME_CACHE_TTL_MS = 60_000;
const playtimes = new Map<string, CachedPlaytime>();
const playtimeGenerations = new Map<string, number>();
const inFlightRefreshes = new Map<string, number>();

function applyPlaytime(app: Steam.AppOverview, playtime: Playtime) {
  app.minutes_playtime_forever = playtime.minutesForever;
  app.minutes_playtime_last_two_weeks = playtime.minutesLastTwoWeeks;
  app.rt_last_time_played = (playtime.lastPlayedAt?.getTime() ?? 0) / 1000;
}

export function invalidatePlaytime(appName: string) {
  playtimeGenerations.set(appName, (playtimeGenerations.get(appName) ?? 0) + 1);
  playtimes.delete(appName);
}

export async function refreshPlaytimes(apps: Steam.AppOverview[]) {
  if (apps.length === 0) return;

  const requests = apps.flatMap((app) => {
    const generation = playtimeGenerations.get(app.display_name) ?? 0;
    if (inFlightRefreshes.get(app.display_name) === generation) return [];

    inFlightRefreshes.set(app.display_name, generation);
    return [{ app, generation }];
  });
  if (requests.length === 0) return;

  try {
    const timings = await rpc.GetPlaytimes(requests.map(({ app }) => app.display_name));
    const refreshedApps: Steam.AppOverview[] = [];
    for (let i = 0; i < requests.length; i++) {
      const { app, generation } = requests[i]!;
      if ((playtimeGenerations.get(app.display_name) ?? 0) !== generation) continue;

      const playtime = timings[i]!;
      playtimes.set(app.display_name, { playtime, fetchedAt: Date.now() });
      applyPlaytime(app, playtime);
      refreshedApps.push(app);
    }

    if (refreshedApps.length > 0) {
      // Re-submit restored totals so Steam recalculates library sorting with them.
      Steam.CollectionStore.OnAppOverviewChange(refreshedApps);
    }
  } finally {
    for (const { app, generation } of requests) {
      if (inFlightRefreshes.get(app.display_name) === generation) {
        inFlightRefreshes.delete(app.display_name);
      }
    }
  }
}

export function register() {
  const patch = beforePatch(
    Steam.CollectionStore,
    'OnAppOverviewChange',
    function (this: Steam.CollectionStore, [apps]: [Steam.AppOverview[]]) {
      const nonSteamApps = apps //
        .filter((a) => a.appid >= NON_STEAM_APP_APPID_MASK);

      const missingPlaytimes: Steam.AppOverview[] = [];
      for (const app of nonSteamApps) {
        const cached = playtimes.get(app.display_name);
        if (cached) applyPlaytime(app, cached.playtime);

        if (!cached || Date.now() - cached.fetchedAt >= PLAYTIME_CACHE_TTL_MS) {
          missingPlaytimes.push(app);
        }
      }

      if (missingPlaytimes.length > 0) {
        void refreshPlaytimes(missingPlaytimes).catch((e) => {
          logger.debug('Failed to restore library playtimes', e);
        });
      }
    },
  );

  logger.debug('Registered library home patch', { patch });

  const nonSteamApps = Steam.AppStore.allApps.filter(
    (app) => app.appid >= NON_STEAM_APP_APPID_MASK,
  );
  void refreshPlaytimes(nonSteamApps).catch((e) => {
    logger.debug('Failed to load saved library playtimes', e);
  });

  return patch.unpatch;
}
