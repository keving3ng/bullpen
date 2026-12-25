import type { DatabaseSync } from 'node:sqlite';
import { loadStoredState } from '../scheduler/heartbeat.js';
import type { HeartbeatSnapshot } from '../scheduler/heartbeat.js';

const SERVICE_CHECK_PREFIX = 'keg:';

export type ServiceStatus = 'ok' | 'unhealthy' | 'check_failing' | 'unknown';

export interface QueueView {
  at: string | null;
  ready: HeartbeatSnapshot['ready'];
  stuck: string[];
  endedBad: HeartbeatSnapshot['endedBad'];
}

export interface ServiceView {
  service: string;
  status: ServiceStatus;
  consecutiveFailures: number;
}

export interface ServicesView {
  at: string | null;
  services: ServiceView[];
}

export function queueView(db: DatabaseSync): QueueView {
  const state = loadStoredState(db);
  if (state === undefined) return { at: null, ready: [], stuck: [], endedBad: [] };
  const { ready, stuck, endedBad } = state.snapshot;
  return { at: state.at, ready, stuck, endedBad };
}

function serviceStatus(snapshot: HeartbeatSnapshot, service: string): ServiceStatus {
  if (snapshot.unhealthy.includes(service)) return 'unhealthy';
  if (snapshot.failingChecks.includes(`${SERVICE_CHECK_PREFIX}${service}`)) return 'check_failing';
  return 'ok';
}

export function servicesView(db: DatabaseSync, serviceKeys: readonly string[]): ServicesView {
  const state = loadStoredState(db);
  if (state === undefined) {
    return { at: null, services: serviceKeys.map((service) => ({ service, status: 'unknown', consecutiveFailures: 0 })) };
  }
  const services = serviceKeys.map((service) => ({
    service,
    status: serviceStatus(state.snapshot, service),
    consecutiveFailures: state.failures[`${SERVICE_CHECK_PREFIX}${service}`] ?? 0,
  }));
  return { at: state.at, services };
}
