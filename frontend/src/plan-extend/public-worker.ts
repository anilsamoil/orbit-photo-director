import { devicePasses, type DevicePlan } from './index';

self.onmessage = ({ data }: MessageEvent<DevicePlan>) => {
  try {
    self.postMessage(devicePasses({ ...data, validatedAgeHours: null }));
  } catch {
    self.postMessage(null);
  }
};
