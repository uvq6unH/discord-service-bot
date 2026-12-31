export const DEFAULT_PREFIX = '/';
export const PREFIX_PRESETS = ['/', '!', '?', '.', '$', '>'];

export const commandService = {
  validateCommandName: (name) => {
    return (name || '')
      .toLowerCase()
      .replace(/\s+/g, '-')
      .replace(/[^a-z0-9_-]/g, '');
  },
  validateKeyword: (kw) => {
    return (kw || '').trim().toLowerCase();
  },
  validatePrefix: (prefix) => {
    return String(prefix ?? '').replace(/\s+/g, '').slice(0, 5);
  }
};
