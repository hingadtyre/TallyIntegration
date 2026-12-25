import type { TallyCompany } from '../adapters/tally.js';
export const connectorProtocol = 1;
export class ConnectorUnavailableError extends Error {}
export const registrationEnded = 'This computer is not registered.';
export type TallyRead =
  | { kind: 'companies' }
  | { kind: 'stock'; company: TallyCompany; asOf?: string }
  | { kind: 'ledgers'; company: TallyCompany }
  | { kind: 'bills'; company: TallyCompany; ledgerId: string; from: string; to: string };
export interface ConnectorJob {
  id: string;
  read: TallyRead;
  endpoint: string;
}
export interface Computer {
  id: string;
  label: string;
  companies: TallyCompany[];
}
export interface ConnectorStatus {
  active: Computer | null;
  candidate: Computer | null;
  online: boolean;
  needsUpdate: boolean;
  lastSeen: number | null;
}
