export interface GatewayStatusSnapshot {
  connected: boolean;
  tag: string | null;
  lastError: string | null;
  lastStage?: string | null;
  eventsReceived?: number;
  eventsForwarded?: number;
  lastForwardError?: string | null;
}

let gatewayStatus: GatewayStatusSnapshot = {
  connected: false,
  tag: null,
  lastError: null,
  lastStage: 'idle',
  eventsReceived: 0,
  eventsForwarded: 0,
  lastForwardError: null,
};

export function getGatewayStatus(): GatewayStatusSnapshot {
  return { ...gatewayStatus };
}

export function setGatewayStatus(next: Partial<GatewayStatusSnapshot>): void {
  gatewayStatus = { ...gatewayStatus, ...next };
}
