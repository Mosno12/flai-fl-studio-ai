// Public surface of the CDP package. Contracts: docs/CONTRACTS.md.
export { Cdp, FL_URL_MARKER, fetchTargets, waitTarget } from './cdp.js';
export { SerialQueue, deferred } from './queue.js';
export type { Deferred } from './queue.js';
export { Supervisor } from './supervisor.js';
export type { SupervisorOptions } from './supervisor.js';
export type { Target } from '../../../shared/protocol';
