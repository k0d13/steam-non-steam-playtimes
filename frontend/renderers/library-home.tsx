import { beforePatch } from '@steambrew/client';
import { Steam, NON_STEAM_APP_APPID_MASK } from 'steambrew-utils';
import { logger } from '..';
import rpc from '../rpc';

interface Playtime {
  minutesForever: number;
  minutesLastTwoWeeks: number;
  lastPlayedAt: Date | null;
}

const playtimes = new Map<string, Playtime>();

function applyPlaytime(app: Steam.AppOverview, playtime: Playtime) {
  app.minutes_playtime_forever = playtime.minutesForever;
  app.minutes_playtime_last_two_weeks = playtime.minutesLastTwoWeeks;
  app.rt_last_time_played = (playtime.lastPlayedAt?.getTime() ?? 0) / 1000;
}

export async function refreshPlaytimes(apps: Steam.AppOverview[]) {
  if (apps.length === 0) return;

  const timings = await rpc.GetPlaytimes(apps.map((app) => app.display_name));
  for (let i = 0; i < apps.length; i++) {
    const app = apps[i]!;
    const playtime = timings[i]!;
    playtimes.set(app.display_name, playtime);
    applyPlaytime(app, playtime);
  }

  // Re-submit restored totals so Steam recalculates library sorting with them.
  Steam.CollectionStore.OnAppOverviewChange(apps);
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
        const playtime = playtimes.get(app.display_name);
        if (playtime) applyPlaytime(app, playtime);
        else missingPlaytimes.push(app);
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
