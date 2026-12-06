import { apiFetch } from '../../../api.js';

export const analyticsRepository = {
  getAnalytics: async (guildId, range) => {
    const res = await apiFetch(
      `/api/analytics?guildId=${encodeURIComponent(guildId)}&range=${encodeURIComponent(range)}`
    );
    return res.json();
  }
};
