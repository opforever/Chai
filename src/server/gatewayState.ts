export interface GatewayStatusSnapshot {
  connected: boolean;
  tag: string | null;
  lastError: string | null;
}

let gatewayStatus: GatewayStatusSnapshot = {
  connected: false,
  tag: null,
  lastError: null,
};

export function getGatewayStatus(): GatewayStatusSnapshot {
  return { ...gatewayStatus };
}

export function setGatewayStatus(next: GatewayStatusSnapshot): void {
  gatewayStatus = { ...next };
}
