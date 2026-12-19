import { api } from '../../../app/services/api/index.js';

export const systemRepository = {
  getSystemStatus: async () => {
    return api.status();
  },
  updateBotPresence: async (payload) => {
    return api.updatePresence(payload);
  },
  getBotProfilePresets: async () => {
    return api.botProfilePresets();
  },
  updateBotProfile: async (payload) => {
    return api.updateBotProfile(payload);
  },
  getBotProfileJob: async (jobId) => {
    return api.botProfileJob(jobId);
  }
};
