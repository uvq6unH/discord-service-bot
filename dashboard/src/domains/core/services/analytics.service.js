import { analyticsRepository } from './analytics.repository.js';

export const analyticsService = {
  fetchAnalytics: async (guildId, range) => {
    return analyticsRepository.getAnalytics(guildId, range);
  }
};
