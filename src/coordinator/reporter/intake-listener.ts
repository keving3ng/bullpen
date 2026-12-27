import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AgentIntake } from './intake.js';

export function createIntakeListener(intake: Pick<AgentIntake, 'handle'>): Server {
  return createServer((request, response) => intake.handle(request, response));
}
