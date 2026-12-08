/**
 * The three tickets of a prototype's first version: fixed text filled with the brief Kevin approved. Kevin's tap
 * covers exactly this text, so a first-version ticket starts only while it still reads like this.
 */
import type { PrototypeBrief } from './brief.js';
import type { PrototypeStep } from '../store/prototypes.js';

export interface PrototypeTicketText {
  step: PrototypeStep;
  title: string;
  description: string;
  acceptance: string;
}

function approvedBrief(name: string, brief: PrototypeBrief): string {
  return [
    `Prototype "${name}". Kevin approved this brief in keg-stamper. It bounds the work: you may detail it, never widen it.`,
    `Does: ${brief.does}`,
    `Leaves out: ${brief.leaves_out}`,
    `Stack: ${brief.stack} (the template already in the repo; do not edit keg.json)`,
    `Effort: ${brief.effort}`,
    'No secrets, API keys or logins: fake what would need one. The only network the app has is the public internet.',
  ].join('\n');
}

export function prototypeTickets(name: string, brief: PrototypeBrief): PrototypeTicketText[] {
  const context = approvedBrief(name, brief);
  return [
    {
      step: 'plan',
      title: `Research and plan ${name}`,
      description: `${context}\n\nLook at how others solve this, then write PLAN.md: data model, screens, what to try, known gaps.`,
      acceptance: '- PLAN.md stays inside the brief.\n- Your result says in a few plain words what the first version will do.',
    },
    {
      step: 'build',
      title: `Build ${name}`,
      description: `${context}\n\nImplement PLAN.md, test it and deploy it. Pages must work on a phone.`,
      acceptance: '- Tests pass and the release is deployed.\n- Your result says in plain words what Kevin can try.',
    },
    {
      step: 'smoke',
      title: `Check ${name}`,
      description: `${context}\n\nCheck PLAN.md against the brief, then walk its "what to try" steps against a local build and fix what fails. Redeploy if you changed anything.`,
      acceptance: '- Every "what to try" step works.\n- Your result says, in plain words and no file names, what to try and one known gap.',
    },
  ];
}
