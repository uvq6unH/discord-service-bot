export {};

declare global {
  interface Window {
    __BOT_CLIENT_ID__?: string;
    __MASONRY_DEVTOOLS__?: {
      version: string;
      getInstances: () => unknown[];
    };
  }

  interface Error {
    status?: number;
  }
}
