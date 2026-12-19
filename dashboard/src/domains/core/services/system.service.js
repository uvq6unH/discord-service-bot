import { systemRepository } from './system.repository.js';

export const systemService = {
  fetchSystemStatus: async () => {
    const data = await systemRepository.getSystemStatus();
    return data ?? null;
  },
  saveBotPresence: async (payload) => {
    return systemRepository.updateBotPresence(payload);
  },
  fetchBotProfilePresets: async () => {
    const data = await systemRepository.getBotProfilePresets();
    return Array.isArray(data?.presets) ? data.presets : [];
  },
  saveBotProfile: async (payload) => {
    return systemRepository.updateBotProfile(payload);
  },
  fetchBotProfileJob: async (jobId) => {
    return systemRepository.getBotProfileJob(jobId);
  }
};
