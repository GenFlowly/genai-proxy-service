/** This Mac, as the connectors list and the bridge name it (contract v1 "Device"). */
export interface Device {
  /** The runner's id (runnerId.ts). */
  id: string;
  /** The Mac's name: its host name without ".local". */
  name: string;
}

export function thisDevice(runnerId: string, hostname: string): Device {
  return { id: runnerId, name: hostname.replace(/\.local\.?$/i, '') || hostname };
}
