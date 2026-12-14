// Holds the server-issued Bearer session token strictly in JS memory
// (never written to localStorage or sessionStorage).
let memoryAuthToken: string | null = null;
let onUnauthorizedCallback: (() => void) | null = null;

export function setAuthToken(token: string | null): void {
  memoryAuthToken = token;
}

export function getAuthToken(): string | null {
  return memoryAuthToken;
}

export function setOnUnauthorized(cb: (() => void) | null): void {
  onUnauthorizedCallback = cb;
}

export async function apiFetch(
  input: RequestInfo | URL,
  init: RequestInit = {}
): Promise<Response> {
  const headers = new Headers(init.headers);
  if (memoryAuthToken) {
    headers.set('Authorization', `Bearer ${memoryAuthToken}`);
  }
  const response = await fetch(input, { ...init, headers });
  if (response.status === 401 && onUnauthorizedCallback) {
    memoryAuthToken = null;
    onUnauthorizedCallback();
  }
  return response;
}
