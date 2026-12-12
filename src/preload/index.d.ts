import type { CthApi } from './index';

// Includes getGamingMode and onGamingMode via CthApi.
declare global {
  interface Window {
    cth: CthApi;
  }
}

export {};
